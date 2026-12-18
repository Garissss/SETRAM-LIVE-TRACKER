"""Moteur temps réel : ingestion périodique, cache, analyse et diffusion WebSocket."""

from __future__ import annotations

import asyncio
import hashlib
import logging
import re
import time
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

from . import analysis as an
from .config import Settings
from .geo import bearing_deg, haversine_m
from .gtfs_static import StaticGTFS, Trip, import_zip_to_sqlite
from .realtime import (
    FeedSource,
    RawAlert,
    RawTripUpdate,
    RawVehicle,
    parse_alerts,
    parse_feed,
    parse_trip_updates,
    parse_vehicles,
)

log = logging.getLogger(__name__)

VEHICLE_DROP_AFTER_S = 300.0  # véhicule retiré de la carte s'il n'a plus émis depuis 5 min
OFF_ROUTE_M = 120.0  # au-delà : véhicule considéré hors tracé (déviation)
SNAP_DISPLAY_M = 50.0  # en deçà : position affichée accrochée au tracé
DEPARTURE_HORIZON_S = 90 * 60


@dataclass
class FeedStatus:
    last_ok: float | None = None
    last_attempt: float | None = None
    last_error: str | None = None
    entities: int = 0

    def age(self, now: float) -> float | None:
        return None if self.last_ok is None else now - self.last_ok


@dataclass
class VehicleView:
    """Véhicule enrichi par le moteur d'analyse."""

    raw: RawVehicle
    trip: Trip | None
    route_id: str | None
    service_base: float | None  # epoch du début de journée de service de la course
    lat: float
    lon: float
    bearing: float | None
    speed_kmh: float | None
    state: an.VehicleState
    delay_s: float | None
    delay_source: str
    dist_along_m: float | None
    off_route: bool
    next_index: int | None
    immobile_for_s: float
    cruise_kmh: float


@dataclass
class Snapshot:
    vehicles: dict[str, VehicleView] = field(default_factory=dict)
    trip_updates: dict[str, RawTripUpdate] = field(default_factory=dict)
    vehicle_by_trip: dict[str, str] = field(default_factory=dict)
    alerts: list[RawAlert] = field(default_factory=list)


class Engine:
    def __init__(self, settings: Settings, source: FeedSource) -> None:
        self.settings = settings
        self.source = source
        self.tz = ZoneInfo(settings.timezone)
        # Le simulateur de démo respecte la norme (m/s) ; le flux SETRAM réel publie des km/h.
        # Voies OSM pour recaler les tracés de tram schématiques (sans objet pour le réseau fictif de démo)
        self._tracks_path = None if settings.demo_mode else settings.tram_tracks_path
        self._overrides_path = None if settings.demo_mode else settings.shape_overrides_path
        self._speed_factor = 3.6 if (settings.rt_speed_unit == "ms" or settings.demo_mode) else 1.0
        self.static: StaticGTFS | None = None
        self.snap = Snapshot()
        self.tracks: dict[str, an.VehicleTrack] = {}
        self.status = {k: FeedStatus() for k in ("vehicle_positions", "trip_updates", "alerts", "static")}
        self._static_etag: str | None = None
        self._subscribers: set[asyncio.Queue] = set()
        self._tasks: list[asyncio.Task] = []
        self._rt_lock = asyncio.Lock()
        self._ghost_cache: tuple[float, list[dict]] | None = None
        self.started_at = time.time()

    # ================================================================ cycle de vie
    async def start(self, background: bool = True) -> None:
        db = self.settings.db_path
        if db.exists():
            try:
                self.static = await asyncio.to_thread(StaticGTFS.load, db, self.tz, self._tracks_path, self._overrides_path)
                self._static_etag = self.static.meta.get("etag") or None
            except Exception:  # base corrompue : on la reconstruit
                log.exception("Base GTFS locale illisible, réimport")
        if self.static is None:
            await self.refresh_static(force=True)
        await self.refresh_realtime()
        await self.refresh_alerts()
        if background:
            self._tasks = [
                asyncio.create_task(self._loop(self.refresh_realtime, self.settings.rt_poll_interval_s), name="rt"),
                asyncio.create_task(self._loop(self.refresh_alerts, self.settings.alerts_poll_interval_s), name="alerts"),
                asyncio.create_task(self._static_scheduler(), name="static"),
            ]

    async def stop(self) -> None:
        for t in self._tasks:
            t.cancel()
        await asyncio.gather(*self._tasks, return_exceptions=True)
        self._tasks.clear()
        await self.source.aclose()
        if self.static:
            self.static.close()

    async def _loop(self, fn, interval: float) -> None:
        while True:
            await asyncio.sleep(interval)
            try:
                await fn()
            except asyncio.CancelledError:
                raise
            except Exception:
                log.exception("Erreur de rafraîchissement")

    async def _static_scheduler(self) -> None:
        """Vérifie le GTFS statique chaque jour à l'heure configurée (04:00 par défaut)."""
        retry_s = 30.0
        while self.static is None:  # premier import raté : on réessaie avec un backoff (30 s → 15 min)
            await asyncio.sleep(retry_s)
            try:
                await self.refresh_static(force=True)
            except Exception:
                log.exception("Échec de l'import du GTFS statique")
            retry_s = min(retry_s * 2, 900.0)
        while True:
            now = datetime.now(self.tz)
            target = now.replace(hour=self.settings.static_refresh_hour, minute=0, second=0, microsecond=0)
            if target <= now:
                target += timedelta(days=1)
            await asyncio.sleep((target - now).total_seconds())
            try:
                await self.refresh_static()
            except Exception:
                log.exception("Échec de la mise à jour du GTFS statique")

    # ================================================================ ingestion
    async def refresh_static(self, force: bool = False) -> bool:
        st = self.status["static"]
        st.last_attempt = time.time()
        try:
            data, etag = await self.source.fetch_static(None if force else self._static_etag)
        except Exception as exc:
            st.last_error = f"{type(exc).__name__}: {exc}"
            log.warning("GTFS statique indisponible", extra={"error": st.last_error})
            return False
        if data is None:  # 304 Not Modified
            st.last_ok = time.time()
            return False
        digest = hashlib.sha256(data).hexdigest()
        if not force and self.static and self.static.meta.get("source_hash") == digest:
            st.last_ok = time.time()
            self._static_etag = etag
            return False
        db: Path = self.settings.db_path
        await asyncio.to_thread(import_zip_to_sqlite, data, db, digest)
        new_static = await asyncio.to_thread(StaticGTFS.load, db, self.tz, self._tracks_path, self._overrides_path)
        new_static.meta["etag"] = etag or ""
        old, self.static = self.static, new_static
        if old:
            old.close()
        self._static_etag = etag
        self._ghost_cache = None
        st.last_ok = time.time()
        st.last_error = None
        st.entities = len(new_static.trips)
        log.info("GTFS statique mis à jour", extra={"sha256": digest[:12]})
        return True

    async def _fetch_feed(self, kind: str):
        st = self.status[kind]
        st.last_attempt = time.time()
        try:
            data = await asyncio.wait_for(self.source.fetch_realtime(kind), timeout=self.settings.http_timeout_s + 1)
            if data is None:
                return None
            feed = parse_feed(data)
        except Exception as exc:
            st.last_error = f"{type(exc).__name__}: {exc}"[:300]
            log.warning("Flux GTFS-RT indisponible", extra={"feed": kind, "error": st.last_error})
            return None
        st.last_ok = time.time()
        st.last_error = None
        st.entities = len(feed.entity)
        return feed

    async def refresh_realtime(self, force: bool = False) -> None:
        async with self._rt_lock:
            last_vp = self.status["vehicle_positions"].last_ok
            if not force and last_vp and time.time() - last_vp < self.settings.cache_ttl_s:
                return  # cache encore chaud : on ne sollicite pas les serveurs Open Data
            vp_feed, tu_feed = await asyncio.gather(
                self._fetch_feed("vehicle_positions"), self._fetch_feed("trip_updates")
            )
            if tu_feed is not None:
                self.snap.trip_updates = {tu.trip_id: tu for tu in parse_trip_updates(tu_feed)}
            if vp_feed is not None:
                self._ingest_vehicles(parse_vehicles(vp_feed, speed_factor=self._speed_factor))
            else:
                self._prune_vehicles()
            self._ghost_cache = None
        await self.broadcast()

    async def refresh_alerts(self) -> None:
        feed = await self._fetch_feed("alerts")
        if feed is not None:
            self.snap.alerts = parse_alerts(feed)

    # ================================================================ analyse
    def _service_base_for(self, trip: Trip, start_date: str | None, now: float) -> float | None:
        g = self.static
        if g is None:
            return None
        if start_date:
            try:
                d = datetime.strptime(start_date, "%Y%m%d").date()
                return g.service_day_start(d).timestamp()
            except ValueError:
                pass
        bounds = g.trip_bounds.get(trip.id)
        best: tuple[float, float] | None = None
        for d in g.service_dates_around(datetime.fromtimestamp(now, self.tz)) + [
            datetime.fromtimestamp(now, self.tz).date() + timedelta(days=1)
        ]:
            if trip.service_id not in g.active_services(d):
                continue
            base = g.service_day_start(d).timestamp()
            if bounds is None:
                return base
            start, end = base + bounds[0], base + bounds[1]
            gap = 0.0 if start - 900 <= now <= end + 900 else min(abs(now - start), abs(now - end))
            if best is None or gap < best[0]:
                best = (gap, base)
        return best[1] if best else None

    def _ingest_vehicles(self, raws: list[RawVehicle]) -> None:
        now = time.time()
        s = self.settings
        views: dict[str, VehicleView] = {}
        by_trip: dict[str, str] = {}
        for raw in raws:
            if not s.in_bbox(raw.lat, raw.lon):
                continue  # coordonnée aberrante (hors Le Mans Métropole)
            if now - raw.timestamp > VEHICLE_DROP_AFTER_S:
                continue
            track = self.tracks.setdefault(raw.vehicle_id, an.VehicleTrack())
            if track.trip_id != raw.trip_id:
                track.slow_since = None
                track.trip_id = raw.trip_id
            track.add_fix(an.Fix(raw.timestamp, raw.lat, raw.lon, raw.speed_kmh))
            views[raw.vehicle_id] = self._analyse(raw, track, now)
            if raw.trip_id:
                by_trip[raw.trip_id] = raw.vehicle_id
        # Véhicules absents de ce flux mais encore récents : conservés (flux parfois partiels)
        for vid, view in self.snap.vehicles.items():
            if vid not in views and now - view.raw.timestamp <= VEHICLE_DROP_AFTER_S:
                views[vid] = view
                if view.raw.trip_id and view.raw.trip_id not in by_trip:
                    by_trip[view.raw.trip_id] = vid
        for vid in list(self.tracks):
            if vid not in views:
                del self.tracks[vid]
        self.snap.vehicles = views
        self.snap.vehicle_by_trip = by_trip

    def _prune_vehicles(self) -> None:
        now = time.time()
        self.snap.vehicles = {
            k: v for k, v in self.snap.vehicles.items() if now - v.raw.timestamp <= VEHICLE_DROP_AFTER_S
        }

    def _analyse(self, raw: RawVehicle, track: an.VehicleTrack, now: float) -> VehicleView:
        g = self.static
        trip = g.trips.get(raw.trip_id) if (g and raw.trip_id) else None
        route_id = trip.route_id if trip else raw.route_id
        mode = g.routes[route_id].mode if (g and route_id in g.routes) else "bus"
        speed = track.smoothed_kmh
        lat, lon, bearing = raw.lat, raw.lon, raw.bearing
        dist_along = None
        off_route = False
        next_idx = None
        near_stop_m: float | None = None
        delay: float | None = None
        delay_source = "none"
        base = self._service_base_for(trip, raw.start_date, now) if trip else None

        pattern = g.trip_pattern(trip.id) if (g and trip) else None
        sts = g.stop_times(trip.id) if (g and trip) else []
        if pattern is not None and sts:
            prev = self.snap.vehicles.get(raw.vehicle_id)
            hint = prev.dist_along_m if (prev and prev.dist_along_m is not None and prev.raw.trip_id == raw.trip_id) else None
            proj = None
            if hint is not None:  # fenêtre autour de la dernière position : évite de sauter sur l'autre branche d'une boucle
                proj = pattern.shape.project(raw.lat, raw.lon, min_dist_m=max(0.0, hint - 150), max_dist_m=hint + 3000)
            if proj is None or proj.offset_m > OFF_ROUTE_M:
                proj = pattern.shape.project(raw.lat, raw.lon)
            if proj is not None:
                off_route = proj.offset_m > OFF_ROUTE_M
                if not off_route:
                    dist_along = proj.dist_along_m
                    if proj.offset_m <= SNAP_DISPLAY_M:
                        lat, lon = proj.lat, proj.lon
                    if bearing is None:
                        bearing = pattern.shape.point_at(dist_along)[2]
                    next_idx = an.next_stop_index(dist_along, pattern.stop_dists)
                    near_stop_m = min(
                        (abs(d - dist_along) for d in pattern.stop_dists), default=None
                    )
        if near_stop_m is None and g:
            near = g.stops_near(raw.lat, raw.lon, an.STOP_RADIUS_M)
            near_stop_m = near[0][0] if near else None
        if bearing is None and len(track.fixes) >= 2:
            a, b = track.fixes[-2], track.fixes[-1]
            if (a.lat, a.lon) != (b.lat, b.lon):
                bearing = bearing_deg(a.lat, a.lon, b.lat, b.lon)

        # Détection d'immobilisation (≤ 5 km/h hors arrêt)
        if speed is not None and speed <= an.MOVING_THRESHOLD_KMH and not (
            near_stop_m is not None and near_stop_m <= an.STOP_RADIUS_M
        ):
            if track.slow_since is None:
                track.slow_since = raw.timestamp
        else:
            track.slow_since = None
        state = an.classify_state(speed, near_stop_m, track.slow_since, raw.timestamp)
        immobile_for = (raw.timestamp - track.slow_since) if track.slow_since else 0.0

        # Retard : flux officiel en priorité, sinon estimation par la position
        tu = self.snap.trip_updates.get(trip.id) if trip else None
        if trip and base is not None and sts:
            if tu and not tu.canceled and self._tu_fresh():
                official = self._official_delay_near(tu, sts, base, next_idx)
                if official is not None:
                    delay, delay_source = official, "realtime"
            if delay is None and dist_along is not None and pattern is not None:
                sched = [base + st.departure for st in sts]
                delay = an.delay_from_position(dist_along, pattern.stop_dists, sched, raw.timestamp)
                if delay is not None:
                    delay += now - raw.timestamp  # position vieillissante
                    delay_source = "computed"

        return VehicleView(
            raw=raw,
            trip=trip,
            route_id=route_id,
            service_base=base,
            lat=lat,
            lon=lon,
            bearing=bearing,
            speed_kmh=speed,
            state=state,
            delay_s=delay,
            delay_source=delay_source,
            dist_along_m=dist_along,
            off_route=off_route,
            next_index=next_idx,
            immobile_for_s=immobile_for,
            cruise_kmh=track.cruise_kmh(mode),
        )

    @staticmethod
    def _official_time(stu, st, base: float) -> float | None:
        """Heure estimée officielle à un arrêt (absolue ou via retard)."""
        if stu.skipped:
            return None
        for t in (stu.departure, stu.arrival):
            if t:
                return t
        if stu.departure_delay is not None:
            return base + st.departure + stu.departure_delay
        if stu.arrival_delay is not None:
            return base + st.arrival + stu.arrival_delay
        return None

    def _official_times(self, tu: RawTripUpdate, sts, base: float) -> list[float | None]:
        """Projection des estimations officielles sur tous les arrêts (propagation du retard GTFS-RT)."""
        by_seq = {u.stop_sequence: u for u in tu.updates if u.stop_sequence is not None}
        by_stop = {u.stop_id: u for u in tu.updates if u.stop_id}
        out: list[float | None] = []
        carry: float | None = float(tu.delay) if tu.delay is not None else None
        seen = tu.delay is not None
        for st in sts:
            stu = by_seq.get(st.sequence) or by_stop.get(st.stop_id)
            t = self._official_time(stu, st, base) if stu else None
            if t is not None:
                carry = t - (base + st.departure)
                seen = True
                out.append(t)
            elif stu is not None and stu.skipped:
                out.append(None)
            elif carry is not None and seen:
                out.append(base + st.departure + carry)
            else:
                out.append(None)
        return out

    def _official_delay_near(self, tu: RawTripUpdate, sts, base: float, next_idx: int | None) -> float | None:
        times = self._official_times(tu, sts, base)
        idx = min(next_idx if next_idx is not None else 0, len(sts) - 1)
        for i in range(idx, len(sts)):
            if times[i] is not None:
                return times[i] - (base + sts[i].departure)
        if tu.delay is not None:
            return float(tu.delay)
        return None

    def _tu_fresh(self) -> bool:
        age = self.status["trip_updates"].age(time.time())
        return age is not None and age <= self.settings.stale_after_s

    def _vp_fresh(self) -> bool:
        age = self.status["vehicle_positions"].age(time.time())
        return age is not None and age <= self.settings.stale_after_s

    @property
    def degraded(self) -> bool:
        return not (self._vp_fresh() and self._tu_fresh())

    def last_updated(self) -> float | None:
        vals = [self.status[k].last_ok for k in ("vehicle_positions", "trip_updates") if self.status[k].last_ok]
        return min(vals) if vals else None

    # ================================================================ vues API
    def route_dict(self, route_id: str | None) -> dict[str, Any]:
        g = self.static
        r = g.routes.get(route_id) if (g and route_id) else None
        if r is None:
            return {"route_id": route_id, "short_name": route_id or "?", "color": "#5B6B7F", "text_color": "#FFFFFF", "mode": "bus"}
        return {"route_id": r.id, "short_name": r.short_name or r.id, "color": r.color, "text_color": r.text_color, "mode": r.mode}

    def vehicle_summary(self, v: VehicleView, now: float | None = None) -> dict[str, Any]:
        now = now or time.time()
        g = self.static
        trip = v.trip
        next_stop = None
        if trip and g and v.next_index is not None:
            sts = g.stop_times(trip.id)
            if v.next_index < len(sts):
                sid = sts[v.next_index].stop_id
                next_stop = {"stop_id": sid, "name": g.stops[sid].name if sid in g.stops else sid}
        delay_cls = an.classify_delay(v.delay_s, v.state)
        mode = self.route_dict(v.route_id)["mode"]
        return {
            "vehicle_id": v.raw.vehicle_id,
            "label": v.raw.label,
            **self.route_dict(v.route_id),
            "trip_id": v.raw.trip_id,
            "headsign": trip.headsign if trip else None,
            "direction_id": trip.direction_id if trip else v.raw.direction_id,
            "shape_id": trip.shape_id if trip else None,
            "lat": round(v.lat, 6),
            "lon": round(v.lon, 6),
            "bearing": round(v.bearing, 1) if v.bearing is not None else None,
            "speed_kmh": round(v.speed_kmh, 1) if v.speed_kmh is not None else None,
            "state": v.state.value,
            "delay_s": round(v.delay_s) if v.delay_s is not None else None,
            "delay_class": delay_cls.value,
            "delay_label": an.format_delay(v.delay_s),
            "delay_source": v.delay_source,
            "dist_along_m": round(v.dist_along_m, 1) if v.dist_along_m is not None else None,
            "off_route": v.off_route,
            "next_stop": next_stop,
            "timestamp": v.raw.timestamp,
            "age_s": max(0, round(now - v.raw.timestamp)),
            "stale": not self._vp_fresh(),
            "vehicle_type": "tramway" if mode == "tram" else "bus",
            "wheelchair": self._vehicle_wheelchair(v),
            "occupancy": v.raw.occupancy,
        }

    @staticmethod
    def _vehicle_wheelchair(v: VehicleView) -> bool | None:
        if v.raw.wheelchair == "WHEELCHAIR_ACCESSIBLE":
            return True
        if v.raw.wheelchair == "WHEELCHAIR_INACCESSIBLE":
            return False
        if v.trip and v.trip.wheelchair in (1, 2):
            return v.trip.wheelchair == 1
        return None

    def vehicles(self, routes: set[str] | None = None) -> list[dict[str, Any]]:
        now = time.time()
        return [
            self.vehicle_summary(v, now)
            for v in self.snap.vehicles.values()
            if routes is None or v.route_id in routes or self.route_dict(v.route_id)["short_name"] in routes
        ]

    def _trip_etas(self, trip: Trip, base: float, view: VehicleView | None, now: float) -> list[an.EtaResult]:
        g = self.static
        assert g is not None
        sts = g.stop_times(trip.id)
        tu = self.snap.trip_updates.get(trip.id)
        official = self._official_times(tu, sts, base) if (tu and not tu.canceled and self._tu_fresh()) else [None] * len(sts)
        pattern = g.trip_pattern(trip.id)
        start = 0
        if view is not None and view.next_index is not None:
            start = view.next_index
        elif view is None:
            # Pas de GPS : on se base sur l'horaire (estimé si TripUpdate) pour savoir où en est la course
            start = next(
                (i for i, st in enumerate(sts) if (official[i] or base + st.departure) >= now - 30), len(sts)
            )
        inputs = []
        for i in range(start, len(sts)):
            remaining = None
            if view is not None and view.dist_along_m is not None and pattern is not None and self._vp_fresh():
                remaining = max(0.0, pattern.stop_dists[i] - view.dist_along_m)
            inputs.append(an.EtaInput(i, base + sts[i].departure, official[i], remaining))
        mode = self.route_dict(trip.route_id)["mode"]
        return an.hybrid_etas(
            inputs,
            now=now,
            cruise_kmh=view.cruise_kmh if view else an.DEFAULT_SPEED_KMH[mode],
            dwell_s=an.DEFAULT_DWELL_S[mode],
            current_delay_s=view.delay_s if view else None,
            immobile_for_s=view.immobile_for_s if view else 0.0,
        )

    def vehicle_detail(self, vehicle_id: str, n_stops: int = 5) -> dict[str, Any] | None:
        v = self.snap.vehicles.get(vehicle_id)
        if v is None:
            return None
        now = time.time()
        out = self.vehicle_summary(v, now)
        g = self.static
        next_stops = []
        if v.trip and g and v.service_base is not None:
            sts = g.stop_times(v.trip.id)
            for eta in self._trip_etas(v.trip, v.service_base, v, now)[:n_stops]:
                st = sts[eta.stop_index]
                stop = g.stops.get(st.stop_id)
                next_stops.append(self._eta_dict(eta, st.stop_id, stop.name if stop else st.stop_id, now))
            out["terminus"] = g.stops[sts[-1].stop_id].name if sts and sts[-1].stop_id in g.stops else None
        out["next_stops"] = next_stops
        out["immobile_for_s"] = round(v.immobile_for_s)
        out["cruise_kmh"] = round(v.cruise_kmh, 1)
        out["raw"] = {"lat": v.raw.lat, "lon": v.raw.lon, "bearing": v.raw.bearing, "speed_kmh": v.raw.speed_kmh}
        return out

    @staticmethod
    def _eta_dict(eta: an.EtaResult, stop_id: str, name: str, now: float) -> dict[str, Any]:
        return {
            "stop_id": stop_id,
            "stop_name": name,
            "scheduled": eta.sched_abs,
            "realtime": eta.official_abs,
            "computed": eta.computed_abs,
            "estimated": eta.hybrid_abs,
            "delay_s": round(eta.delay_s) if eta.delay_s is not None else None,
            "delay_class": an.classify_delay(eta.delay_s).value,
            "delay_label": an.format_delay(eta.delay_s),
            "wait_min": max(0, int((eta.hybrid_abs - now) // 60)),
            "source": eta.source,
        }

    # ---------------------------------------------------------------- départs
    def departures(self, stop_id: str, horizon_s: int = DEPARTURE_HORIZON_S, limit: int = 40) -> dict[str, Any] | None:
        g = self.static
        if g is None or stop_id not in g.stops:
            return None
        now = time.time()
        stop_ids = g.sibling_stops(stop_id)
        vp_ok, tu_ok = self._vp_fresh(), self._tu_fresh()
        items: list[dict[str, Any]] = []
        seen: set[str] = set()
        for d in g.service_dates_around(datetime.fromtimestamp(now, self.tz)):
            services = g.active_services(d)
            base = g.service_day_start(d).timestamp()
            # Fenêtre élargie vers le passé pour rattraper les véhicules en retard
            rows = g.departures_at_stop(stop_ids, int(now - base - 1800), int(now - base + horizon_s))
            for trip_id, seq, _arr, dep, sid in rows:
                trip = g.trips.get(trip_id)
                if trip is None or trip.service_id not in services or trip_id in seen:
                    continue
                sts = g.stop_times(trip_id)
                if sts and sts[-1].sequence == seq:
                    continue  # terminus : pas de montée possible
                seen.add(trip_id)
                item = self._departure_item(trip, base, seq, sid, dep, now, vp_ok, tu_ok)
                if item is not None:
                    items.append(item)
        items.sort(key=lambda x: x["estimated"])
        items = items[:limit]

        groups: dict[tuple, dict[str, Any]] = {}
        for it in items:
            key = (it["route_id"], it["direction_id"], it["headsign"])
            grp = groups.setdefault(
                key,
                {**self.route_dict(it["route_id"]), "direction_id": it["direction_id"], "headsign": it["headsign"], "departures": []},
            )
            grp["departures"].append(it)
        stop = g.stops[stop_id]
        return {
            "stop": self.stop_dict(stop),
            "generated_at": now,
            "degraded": not (vp_ok and tu_ok),
            "last_updated": self.last_updated(),
            "departures": items,
            "groups": sorted(groups.values(), key=lambda gr: (self._route_sort(gr["route_id"]), gr["direction_id"] or 0)),
        }

    def _route_sort(self, route_id: str) -> tuple:
        g = self.static
        r = g.routes.get(route_id) if g else None
        if r is None:
            return (2, 9999, route_id)
        return (0 if r.is_tram else 1, r.sort_order, _natural_key(r.short_name))

    def _departure_item(self, trip: Trip, base, seq, stop_id, dep, now, vp_ok, tu_ok) -> dict[str, Any] | None:
        g = self.static
        assert g is not None
        sched = base + dep
        tu = self.snap.trip_updates.get(trip.id) if tu_ok else None
        vid = self.snap.vehicle_by_trip.get(trip.id)
        view = self.snap.vehicles.get(vid) if vid else None
        if view is not None and view.service_base is not None and abs(view.service_base - base) > 3600:
            view = None  # véhicule rattaché à la même course un autre jour
        bounds = g.trip_bounds.get(trip.id, (dep, dep))
        started = base + bounds[0] <= now
        sts = g.stop_times(trip.id)
        idx = next((i for i, st in enumerate(sts) if st.sequence == seq), None)

        if tu is not None and tu.canceled:
            gps = "cancelled"
            estimated, official, delay, source = sched, None, None, "theoretical"
        else:
            eta = None
            if idx is not None and (view is not None or tu is not None):
                etas = self._trip_etas(trip, base, view if vp_ok else None, now)
                eta = next((e for e in etas if e.stop_index == idx), None)
                if eta is None and view is not None and view.next_index is not None and idx < view.next_index:
                    return None  # déjà passé à cet arrêt
            if eta is not None:
                estimated, official, delay, source = eta.hybrid_abs, eta.official_abs, eta.delay_s, eta.source
            else:
                estimated, official, delay, source = sched, None, None, "theoretical"
            if view is not None and vp_ok:
                gps = "live"
            elif not vp_ok:
                gps = "theoretical"  # flux indisponible : mode dégradé
            elif started and base + bounds[1] >= now:
                gps = "ghost"  # course en cours sans aucun signal GPS
            else:
                gps = "theoretical"
            if tu is not None and idx is not None:
                stu = next((u for u in tu.updates if u.stop_sequence == seq or (u.stop_sequence is None and u.stop_id == stop_id)), None)
                if stu is not None and stu.skipped:
                    gps = "skipped"
        if estimated < now - 30:
            return None
        terminus = sts[-1].stop_id if sts else None
        return {
            "trip_id": trip.id,
            "route_id": trip.route_id,
            **{k: v for k, v in self.route_dict(trip.route_id).items() if k != "route_id"},
            "direction_id": trip.direction_id,
            "headsign": trip.headsign or (g.stops[terminus].name if terminus in g.stops else ""),
            "stop_id": stop_id,
            "scheduled": sched,
            "realtime": official,
            "estimated": estimated,
            "delay_s": round(delay) if delay is not None else None,
            "delay_class": an.classify_delay(delay).value,
            "delay_label": an.format_delay(delay) if gps != "cancelled" else "Supprimée",
            "wait_s": max(0, round(estimated - now)),
            "approaching": estimated - now <= 60,
            "gps": gps,
            "source": source,
            "vehicle_id": view.raw.vehicle_id if view is not None else None,
            "wheelchair": trip.wheelchair == 1 if trip.wheelchair else None,
        }

    # ---------------------------------------------------------------- arrêts
    def stop_dict(self, s) -> dict[str, Any]:
        g = self.static
        return {
            "stop_id": s.id,
            "name": s.name,
            "lat": s.lat,
            "lon": s.lon,
            "wheelchair": {1: True, 2: False}.get(s.wheelchair),
            "parent_station": s.parent_station,
            "routes": list(g.routes_at_stop(s.id)) if g else [],
        }

    # ---------------------------------------------------------------- fantômes
    def ghost_trips(self) -> list[dict[str, Any]]:
        """Courses théoriquement en circulation sans signal GPS, ou supprimées."""
        now = time.time()
        if self._ghost_cache and now - self._ghost_cache[0] < 10:
            return self._ghost_cache[1]
        g = self.static
        out: list[dict[str, Any]] = []
        if g is None:
            return out
        vp_ok = self._vp_fresh()
        for d in g.service_dates_around(datetime.fromtimestamp(now, self.tz)):
            services = g.active_services(d)
            base = g.service_day_start(d).timestamp()
            for trip_id, (first, last) in g.trip_bounds.items():
                if not (base + first <= now <= base + last):
                    continue
                trip = g.trips.get(trip_id)
                if trip is None or trip.service_id not in services:
                    continue
                tu = self.snap.trip_updates.get(trip_id)
                if tu is not None and tu.canceled:
                    reason = "cancelled"
                elif vp_ok and trip_id not in self.snap.vehicle_by_trip:
                    reason = "no_gps"
                else:
                    continue
                out.append(
                    {
                        "trip_id": trip_id,
                        **self.route_dict(trip.route_id),
                        "headsign": trip.headsign,
                        "direction_id": trip.direction_id,
                        "scheduled_start": base + first,
                        "scheduled_end": base + last,
                        "reason": reason,
                        "message": "Course supprimée" if reason == "cancelled" else "Données GPS non reçues pour cette course",
                    }
                )
        self._ghost_cache = (now, out)
        return out

    # ---------------------------------------------------------------- correspondances
    def transfer_check(self, from_trip_id: str, to_stop_id: str, to_route_id: str, min_transfer_s: float = 60.0) -> dict[str, Any] | None:
        g = self.static
        if g is None:
            return None
        trip = g.trips.get(from_trip_id)
        to_stop = g.stops.get(to_stop_id)
        if trip is None or to_stop is None or to_route_id not in g.routes:
            return None
        now = time.time()
        vid = self.snap.vehicle_by_trip.get(trip.id)
        view = self.snap.vehicles.get(vid) if vid else None
        base = view.service_base if (view and view.service_base) else self._service_base_for(trip, None, now)
        if base is None:
            return None
        etas = self._trip_etas(trip, base, view if self._vp_fresh() else None, now)
        if not etas:
            return {"status": an.TransferStatus.INCONNUE.value, "message": "La course est terminée."}
        sts = g.stop_times(trip.id)
        target_ids = set(g.sibling_stops(to_stop_id))

        # Arrêt de descente : l'arrêt lui-même, sinon le plus proche à venir sur la course
        def dist_to_target(i: int) -> float:
            s = g.stops.get(sts[i].stop_id)
            if s is None:
                return float("inf")
            if s.id in target_ids:
                return 0.0
            return haversine_m(s.lat, s.lon, to_stop.lat, to_stop.lon)

        best = min(etas, key=lambda e: dist_to_target(e.stop_index))
        walk_m = dist_to_target(best.stop_index)
        if walk_m > 800:
            return {"status": an.TransferStatus.INCONNUE.value, "message": "Aucun arrêt de correspondance à proximité sur cette course."}
        walk_s = an.walking_time_s(walk_m, min_s=min_transfer_s) if walk_m > 0 else min_transfer_s
        arrival_sched = best.sched_abs
        arrival_est = best.hybrid_abs
        ready_at = arrival_est + walk_s

        deps = self.departures(to_stop_id, horizon_s=3 * 3600, limit=200) or {"departures": []}
        candidates = [d for d in deps["departures"] if d["route_id"] == to_route_id and d["gps"] not in ("cancelled", "skipped")]
        planned = next((d for d in candidates if d["scheduled"] >= arrival_sched + walk_s), None)
        if planned is None:
            return {"status": an.TransferStatus.INCONNUE.value, "message": "Aucun départ prévu dans les 3 prochaines heures."}
        margin = planned["estimated"] - ready_at
        status = an.transfer_status(margin)
        alternative = None
        if status == an.TransferStatus.RATEE:
            alternative = next((d for d in candidates if d["estimated"] >= ready_at and d["trip_id"] != planned["trip_id"]), None)
        alight = g.stops.get(sts[best.stop_index].stop_id)
        messages = {
            an.TransferStatus.ASSUREE: "Correspondance assurée",
            an.TransferStatus.TENDUE: "Correspondance tendue (moins de 2 min)",
            an.TransferStatus.RATEE: "Correspondance ratée",
        }
        return {
            "status": status.value,
            "message": messages.get(status, ""),
            "margin_s": round(margin),
            "from": {
                **self.route_dict(trip.route_id),
                "trip_id": trip.id,
                "headsign": trip.headsign,
                "alight_stop_id": alight.id if alight else None,
                "alight_stop_name": alight.name if alight else None,
                "arrival_scheduled": arrival_sched,
                "arrival_estimated": arrival_est,
                "delay_s": round(best.delay_s) if best.delay_s is not None else None,
                "live": view is not None,
            },
            "walk_s": round(walk_s),
            "walk_m": round(walk_m),
            "to": planned,
            "alternative": alternative,
        }

    # ---------------------------------------------------------------- alertes
    def alerts(self, routes: set[str] | None = None) -> list[dict[str, Any]]:
        now = time.time()
        g = self.static
        out = []
        for a in self.snap.alerts:
            if not a.is_active(now):
                continue
            route_ids = set(a.route_ids)
            if a.trip_ids and g:
                route_ids |= {g.trips[t].route_id for t in a.trip_ids if t in g.trips}
            if routes is not None and route_ids:
                short = {self.route_dict(r)["short_name"] for r in route_ids}
                if not (route_ids & routes or short & routes):
                    continue
            out.append(
                {
                    "id": a.id,
                    "header": a.header,
                    "description": a.description,
                    "url": a.url,
                    "cause": a.cause,
                    "effect": a.effect,
                    "severity": a.severity,
                    "active_periods": [{"start": s, "end": e} for s, e in a.active_periods],
                    "routes": [self.route_dict(r) for r in sorted(route_ids)],
                    "stop_ids": a.stop_ids,
                }
            )
        return out

    # ---------------------------------------------------------------- santé
    def health(self) -> dict[str, Any]:
        now = time.time()
        g = self.static
        feeds = {
            k: {
                "last_ok": st.last_ok,
                "age_s": round(st.age(now), 1) if st.last_ok else None,
                "last_error": st.last_error,
                "entities": st.entities,
            }
            for k, st in self.status.items()
        }
        ok = g is not None
        return {
            "status": "ok" if ok and not self.degraded else ("degraded" if ok else "error"),
            "degraded": self.degraded,
            "demo_mode": self.settings.demo_mode,
            "uptime_s": round(now - self.started_at),
            "server_time": now,
            "last_updated": self.last_updated(),
            "cache_age_s": round(now - self.last_updated(), 1) if self.last_updated() else None,
            "feeds": feeds,
            "static": {
                "imported_at": g.meta.get("imported_at") if g else None,
                "source_hash": (g.meta.get("source_hash") or "")[:12] if g else None,
                "routes": len(g.routes) if g else 0,
                "stops": len(g.stops) if g else 0,
                "trips": len(g.trips) if g else 0,
            },
            "vehicles": len(self.snap.vehicles),
            "ws_clients": len(self._subscribers),
        }

    # ---------------------------------------------------------------- diffusion
    def subscribe(self) -> asyncio.Queue:
        q: asyncio.Queue = asyncio.Queue(maxsize=2)
        self._subscribers.add(q)
        return q

    def unsubscribe(self, q: asyncio.Queue) -> None:
        self._subscribers.discard(q)

    async def broadcast(self) -> None:
        msg = {"type": "vehicles", "generated_at": time.time()}
        for q in list(self._subscribers):
            if q.full():  # client lent : on remplace l'ancien message par le plus récent
                try:
                    q.get_nowait()
                except asyncio.QueueEmpty:
                    pass
            q.put_nowait(msg)

    def live_payload(self, routes: set[str] | None) -> dict[str, Any]:
        return {
            "type": "vehicles",
            "generated_at": time.time(),
            "last_updated": self.last_updated(),
            "degraded": self.degraded,
            "poll_interval_s": self.settings.rt_poll_interval_s,
            "vehicles": self.vehicles(routes),
        }


def _natural_key(s: str) -> tuple:
    return tuple(int(p) if p.isdigit() else p.lower() for p in re.split(r"(\d+)", s or ""))
