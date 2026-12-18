"""Fixtures : mini-réseau GTFS généré autour de l'heure courante + flux GTFS-RT contrôlés."""

from __future__ import annotations

import csv
import io
import time
import zipfile
from datetime import datetime, time as dtime, timedelta
from zoneinfo import ZoneInfo

import pytest
from fastapi.testclient import TestClient
from google.transit import gtfs_realtime_pb2 as rt

from app.config import Settings
from app.geo import Polyline
from app.main import create_app

TZ = ZoneInfo("Europe/Paris")
# Ligne T1 : ouest → est le long d'une latitude ; ligne B5 : sud → nord, croisant T1 à l'arrêt S3.
T1_STOPS = [("S1", "Ouest", 48.0000, 0.1700), ("S2", "Pasteur", 48.0000, 0.1767), ("S3", "Centre", 48.0000, 0.1834),
            ("S4", "Gambetta", 48.0000, 0.1901), ("S5", "Est", 48.0000, 0.1968)]
B5_STOPS = [("B1", "Sud", 47.9910, 0.1836), ("B2", "Mairie", 47.9955, 0.1836), ("S3B", "Centre (bus)", 48.0003, 0.1836),
            ("B4", "Nord", 48.0050, 0.1836)]
SEG_S = 100  # 100 s entre deux arrêts T1 (≈ 500 m)


def service_base(now: float) -> float:
    d = datetime.fromtimestamp(now, TZ).date()
    return (datetime.combine(d, dtime(12), tzinfo=TZ) - timedelta(hours=12)).timestamp()


class Scenario:
    """Courses définies relativement à `now` (indépendant de l'heure d'exécution)."""

    def __init__(self) -> None:
        self.now = time.time()
        self.base = service_base(self.now)
        rel = int(self.now - self.base)
        # départ (s depuis début de journée de service) de chaque course
        self.trips = {
            "T1_LIVE": ("T1", rel - 150, T1_STOPS),  # partie il y a 2 min 30 : entre S2 et S3
            "T1_NEXT": ("T1", rel + 600, T1_STOPS),
            "T1_GHOST": ("T1", rel - 60, T1_STOPS),  # en cours mais sans GPS
            "T1_CANCEL": ("T1", rel + 300, T1_STOPS),
            "B5_A": ("B5", rel + 180, B5_STOPS),  # passe à S3B vers +380 s
            "B5_B": ("B5", rel + 900, B5_STOPS),
        }

    def stop_time(self, trip_id: str, idx: int) -> int:
        _r, start, _stops = self.trips[trip_id]
        return start + idx * SEG_S

    def gtfs_zip(self) -> bytes:
        def table(header, rows) -> str:
            buf = io.StringIO()
            w = csv.writer(buf, lineterminator="\n")
            w.writerow(header)
            w.writerows(rows)
            return buf.getvalue()

        def fmt(s: int) -> str:
            return f"{s // 3600:02d}:{s % 3600 // 60:02d}:{s % 60:02d}"

        stops = T1_STOPS + B5_STOPS
        st_rows, trip_rows = [], []
        for tid, (rid, _start, sts) in self.trips.items():
            trip_rows.append([rid, "ALL", tid, sts[-1][1], 0, f"SH_{rid}", 1])
            for i, s in enumerate(sts):
                t = self.stop_time(tid, i)
                st_rows.append([tid, fmt(t), fmt(t), s[0], i + 1])
        shape_rows = []
        for rid, sts in (("T1", T1_STOPS), ("B5", B5_STOPS)):
            for i, s in enumerate(sts):
                shape_rows.append([f"SH_{rid}", s[2], s[3], i])
        files = {
            "agency.txt": table(["agency_id", "agency_name", "agency_url", "agency_timezone"], [["A", "Test", "https://example.org", "Europe/Paris"]]),
            "routes.txt": table(["route_id", "route_short_name", "route_long_name", "route_type", "route_color", "route_text_color"],
                                [["T1", "T1", "Tram test", 0, "c4161c", "ffffff"], ["B5", "5", "Bus test", 3, "0070b8", "ffffff"]]),
            "stops.txt": table(["stop_id", "stop_name", "stop_lat", "stop_lon", "wheelchair_boarding"], [[s[0], s[1], s[2], s[3], 1] for s in stops]),
            "calendar.txt": table(["service_id", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday", "start_date", "end_date"],
                                  [["ALL", 1, 1, 1, 1, 1, 1, 1, "20200101", "20991231"]]),
            "trips.txt": table(["route_id", "service_id", "trip_id", "trip_headsign", "direction_id", "shape_id", "wheelchair_accessible"], trip_rows),
            "stop_times.txt": table(["trip_id", "arrival_time", "departure_time", "stop_id", "stop_sequence"], st_rows),
            "shapes.txt": table(["shape_id", "shape_pt_lat", "shape_pt_lon", "shape_pt_sequence"], shape_rows),
        }
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as zf:
            for k, v in files.items():
                zf.writestr(k, v)
        return buf.getvalue()

    def _feed(self) -> rt.FeedMessage:
        f = rt.FeedMessage()
        f.header.gtfs_realtime_version = "2.0"
        f.header.timestamp = int(time.time())
        return f

    def vehicle_positions(self, live_delay_s: int = 120, extra: list[tuple] | None = None) -> bytes:
        """T1_LIVE en retard de `live_delay_s` : position interpolée sur le tracé."""
        f = self._feed()
        now = time.time()
        tau = now - self.base - live_delay_s
        start = self.trips["T1_LIVE"][1]
        frac = max(0.0, min(4.0, (tau - start) / SEG_S))
        shape = Polyline([s[2] for s in T1_STOPS], [s[3] for s in T1_STOPS])
        lat, lon, bearing = shape.point_at(frac / 4 * shape.length_m)
        e = f.entity.add(id="v1")
        e.vehicle.vehicle.id = "TRAM-01"
        e.vehicle.trip.trip_id = "T1_LIVE"
        e.vehicle.position.latitude = lat
        e.vehicle.position.longitude = lon
        e.vehicle.position.speed = 6.0  # m/s
        e.vehicle.timestamp = int(now)
        for vid, la, lo in extra or []:
            e = f.entity.add(id=vid)
            e.vehicle.vehicle.id = vid
            e.vehicle.position.latitude = la
            e.vehicle.position.longitude = lo
            e.vehicle.timestamp = int(now)
        return f.SerializeToString()

    def trip_updates(self, live_delay_s: int = 120, bus_delay_s: int = 0) -> bytes:
        f = self._feed()
        e = f.entity.add(id="tu1")
        e.trip_update.trip.trip_id = "T1_LIVE"
        for i in range(2, 5):
            s = e.trip_update.stop_time_update.add(stop_sequence=i + 1, stop_id=T1_STOPS[i][0])
            s.arrival.delay = live_delay_s
        e = f.entity.add(id="tu2")
        e.trip_update.trip.trip_id = "T1_CANCEL"
        e.trip_update.trip.schedule_relationship = rt.TripDescriptor.CANCELED
        e = f.entity.add(id="tu3")
        e.trip_update.trip.trip_id = "B5_A"
        s = e.trip_update.stop_time_update.add(stop_sequence=1, stop_id="B1")
        s.departure.time = int(self.base + self.stop_time("B5_A", 0) + bus_delay_s)
        return f.SerializeToString()

    def alerts(self) -> bytes:
        f = self._feed()
        e = f.entity.add(id="al1")
        e.alert.header_text.translation.add(text="Travaux", language="fr")
        e.alert.header_text.translation.add(text="Works", language="en")
        e.alert.informed_entity.add(route_id="B5")
        e = f.entity.add(id="al_old")
        e.alert.header_text.translation.add(text="Ancienne alerte", language="fr")
        e.alert.active_period.add(start=1, end=2)
        return f.SerializeToString()


class FakeSource:
    def __init__(self, scenario: Scenario) -> None:
        self.sc = scenario
        self.fail = False
        self.live_delay_s = 120
        self.bus_delay_s = 0
        self.extra: list[tuple] = []
        self.calls = 0

    async def fetch_realtime(self, kind: str) -> bytes | None:
        self.calls += 1
        if self.fail:
            raise ConnectionError("SETRAM indisponible")
        if kind == "vehicle_positions":
            return self.sc.vehicle_positions(self.live_delay_s, self.extra)
        if kind == "trip_updates":
            return self.sc.trip_updates(self.live_delay_s, self.bus_delay_s)
        return self.sc.alerts()

    async def fetch_static(self, etag):
        if self.fail:
            raise ConnectionError("SETRAM indisponible")
        return self.sc.gtfs_zip(), '"v1"'

    async def aclose(self) -> None:
        return None


@pytest.fixture
def scenario() -> Scenario:
    return Scenario()


@pytest.fixture
def source(scenario) -> FakeSource:
    return FakeSource(scenario)


def make_settings(tmp_path, **kw) -> Settings:
    base = dict(
        data_dir=tmp_path,
        cors_origins=["https://tracker.example.org"],
        rate_limit="1000/minute",
        cache_ttl_s=0,
        log_level="WARNING",
        rt_speed_unit="ms",
        tram_tracks_path=None,  # réseau fictif : pas de recalage sur les voies du Mans
        shape_overrides_path=None,
    )
    base.update(kw)
    return Settings(**base)


@pytest.fixture
def make_client(tmp_path, source):
    clients = []

    def _make(**kw) -> TestClient:
        app = create_app(make_settings(tmp_path, **kw), source=source, background=False)
        c = TestClient(app)
        c.__enter__()
        clients.append(c)
        return c

    yield _make
    for c in clients:
        c.__exit__(None, None, None)


@pytest.fixture
def client(make_client) -> TestClient:
    return make_client()
