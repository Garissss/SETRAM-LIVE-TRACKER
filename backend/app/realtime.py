"""Récupération et décodage des flux GTFS-RT (VehiclePosition, TripUpdate, Alert)."""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass, field
from typing import Protocol

import httpx
from google.protobuf.message import DecodeError
from google.transit import gtfs_realtime_pb2 as rt

log = logging.getLogger(__name__)


# ------------------------------------------------------------------ modèles
@dataclass(slots=True)
class RawVehicle:
    vehicle_id: str
    label: str | None
    trip_id: str | None
    route_id: str | None
    direction_id: int | None
    start_date: str | None
    lat: float
    lon: float
    bearing: float | None
    speed_kmh: float | None
    timestamp: float
    current_stop_sequence: int | None
    stop_id: str | None
    occupancy: str | None
    wheelchair: str | None


@dataclass(slots=True)
class StopTimeUpdate:
    stop_sequence: int | None
    stop_id: str | None
    arrival: float | None  # epoch
    departure: float | None
    arrival_delay: int | None
    departure_delay: int | None
    skipped: bool


@dataclass(slots=True)
class RawTripUpdate:
    trip_id: str
    route_id: str | None
    start_date: str | None
    canceled: bool
    vehicle_id: str | None
    delay: int | None
    timestamp: float | None
    updates: list[StopTimeUpdate] = field(default_factory=list)


@dataclass(slots=True)
class RawAlert:
    id: str
    header: str
    description: str
    url: str | None
    cause: str
    effect: str
    severity: str
    active_periods: list[tuple[float | None, float | None]]
    route_ids: list[str]
    stop_ids: list[str]
    trip_ids: list[str]

    def is_active(self, now: float) -> bool:
        if not self.active_periods:
            return True
        return any((s is None or s <= now) and (e is None or now <= e) for s, e in self.active_periods)


# ------------------------------------------------------------------ parsing
def _translated(ts: rt.TranslatedString, preferred: str = "fr") -> str:
    if not ts.translation:
        return ""
    for t in ts.translation:
        if t.language and t.language.lower().startswith(preferred):
            return t.text
    for t in ts.translation:
        if not t.language:
            return t.text
    return ts.translation[0].text


def parse_feed(data: bytes) -> rt.FeedMessage:
    msg = rt.FeedMessage()
    msg.ParseFromString(data)
    return msg


def parse_vehicles(feed: rt.FeedMessage, max_future_s: float = 120.0, speed_factor: float = 3.6) -> list[RawVehicle]:
    header_ts = float(feed.header.timestamp or time.time())
    now = time.time()
    out: list[RawVehicle] = []
    for ent in feed.entity:
        if not ent.HasField("vehicle"):
            continue
        v = ent.vehicle
        if not v.HasField("position"):
            continue
        pos = v.position
        ts = float(v.timestamp or header_ts)
        if ts > now + max_future_s:  # horodatage incohérent
            continue
        vid = v.vehicle.id or v.vehicle.label or ent.id
        trip = v.trip if v.HasField("trip") else None
        out.append(
            RawVehicle(
                vehicle_id=vid,
                label=v.vehicle.label or None,
                trip_id=(trip.trip_id or None) if trip else None,
                route_id=(trip.route_id or None) if trip else None,
                direction_id=trip.direction_id if trip and trip.HasField("direction_id") else None,
                start_date=(trip.start_date or None) if trip else None,
                lat=pos.latitude,
                lon=pos.longitude,
                bearing=pos.bearing if pos.HasField("bearing") else None,
                speed_kmh=pos.speed * speed_factor if pos.HasField("speed") else None,
                timestamp=ts,
                current_stop_sequence=v.current_stop_sequence if v.HasField("current_stop_sequence") else None,
                stop_id=v.stop_id or None,
                occupancy=rt.VehiclePosition.OccupancyStatus.Name(v.occupancy_status)
                if v.HasField("occupancy_status")
                else None,
                wheelchair=rt.VehicleDescriptor.WheelchairAccessible.Name(v.vehicle.wheelchair_accessible)
                if v.vehicle.HasField("wheelchair_accessible")
                else None,
            )
        )
    return out


def parse_trip_updates(feed: rt.FeedMessage) -> list[RawTripUpdate]:
    out: list[RawTripUpdate] = []
    CANCELED = rt.TripDescriptor.ScheduleRelationship.Value("CANCELED")
    DELETED = getattr(rt.TripDescriptor, "DELETED", None)
    SKIPPED = rt.TripUpdate.StopTimeUpdate.ScheduleRelationship.Value("SKIPPED")
    for ent in feed.entity:
        if not ent.HasField("trip_update"):
            continue
        tu = ent.trip_update
        if not tu.trip.trip_id:
            continue
        rel = tu.trip.schedule_relationship
        updates = []
        for stu in tu.stop_time_update:
            arr = stu.arrival if stu.HasField("arrival") else None
            dep = stu.departure if stu.HasField("departure") else None
            updates.append(
                StopTimeUpdate(
                    stop_sequence=stu.stop_sequence if stu.HasField("stop_sequence") else None,
                    stop_id=stu.stop_id or None,
                    arrival=float(arr.time) if arr is not None and arr.HasField("time") else None,
                    departure=float(dep.time) if dep is not None and dep.HasField("time") else None,
                    arrival_delay=arr.delay if arr is not None and arr.HasField("delay") else None,
                    departure_delay=dep.delay if dep is not None and dep.HasField("delay") else None,
                    skipped=stu.schedule_relationship == SKIPPED,
                )
            )
        out.append(
            RawTripUpdate(
                trip_id=tu.trip.trip_id,
                route_id=tu.trip.route_id or None,
                start_date=tu.trip.start_date or None,
                canceled=rel == CANCELED or (DELETED is not None and rel == DELETED),
                vehicle_id=(tu.vehicle.id or None) if tu.HasField("vehicle") else None,
                delay=tu.delay if tu.HasField("delay") else None,
                timestamp=float(tu.timestamp) if tu.HasField("timestamp") else None,
                updates=updates,
            )
        )
    return out


def parse_alerts(feed: rt.FeedMessage) -> list[RawAlert]:
    out: list[RawAlert] = []
    for ent in feed.entity:
        if not ent.HasField("alert"):
            continue
        a = ent.alert
        out.append(
            RawAlert(
                id=ent.id,
                header=_translated(a.header_text),
                description=_translated(a.description_text),
                url=_translated(a.url) or None,
                cause=rt.Alert.Cause.Name(a.cause) if a.HasField("cause") else "UNKNOWN_CAUSE",
                effect=rt.Alert.Effect.Name(a.effect) if a.HasField("effect") else "UNKNOWN_EFFECT",
                severity=rt.Alert.SeverityLevel.Name(a.severity_level)
                if a.HasField("severity_level")
                else "UNKNOWN_SEVERITY",
                active_periods=[
                    (float(p.start) if p.HasField("start") else None, float(p.end) if p.HasField("end") else None)
                    for p in a.active_period
                ],
                route_ids=sorted({ie.route_id for ie in a.informed_entity if ie.route_id}),
                stop_ids=sorted({ie.stop_id for ie in a.informed_entity if ie.stop_id}),
                trip_ids=sorted({ie.trip.trip_id for ie in a.informed_entity if ie.HasField("trip") and ie.trip.trip_id}),
            )
        )
    return out


# ---------------------------------------------------------------- sources
class FeedSource(Protocol):
    async def fetch_realtime(self, kind: str) -> bytes | None:
        """kind ∈ {vehicle_positions, trip_updates, alerts}. Lève une exception en cas d'échec."""

    async def fetch_static(self, etag: str | None) -> tuple[bytes | None, str | None]:
        """Renvoie (archive ZIP ou None si inchangée, nouvel ETag)."""

    async def aclose(self) -> None: ...


class HttpFeedSource:
    """Client HTTP vers transport.data.gouv.fr / SETRAM avec timeout strict."""

    def __init__(self, urls: dict[str, str], static_url: str, timeout_s: float = 5.0) -> None:
        self.urls = urls
        self.static_url = static_url
        self._client = httpx.AsyncClient(
            timeout=httpx.Timeout(timeout_s),
            follow_redirects=True,
            headers={"User-Agent": "setram-live-tracker/1.1 (+open-data client)"},
        )
        # Le GTFS statique est volumineux : délai de lecture plus large, connexion toujours stricte.
        self._static_timeout = httpx.Timeout(60.0, connect=max(timeout_s, 20.0))

    async def fetch_realtime(self, kind: str) -> bytes | None:
        url = self.urls.get(kind)
        if not url:
            return None
        resp = await self._client.get(url)
        resp.raise_for_status()
        return resp.content

    async def fetch_static(self, etag: str | None) -> tuple[bytes | None, str | None]:
        if not self.static_url:
            raise RuntimeError("GTFS_STATIC_URL non configurée (ou activez DEMO_MODE=true)")
        headers = {"If-None-Match": etag} if etag else {}
        resp = await self._client.get(self.static_url, headers=headers, timeout=self._static_timeout)
        if resp.status_code == 304:
            return None, etag
        resp.raise_for_status()
        return resp.content, resp.headers.get("ETag")

    async def aclose(self) -> None:
        await self._client.aclose()


__all__ = [
    "DecodeError",
    "FeedSource",
    "HttpFeedSource",
    "RawAlert",
    "RawTripUpdate",
    "RawVehicle",
    "StopTimeUpdate",
    "parse_alerts",
    "parse_feed",
    "parse_trip_updates",
    "parse_vehicles",
]
