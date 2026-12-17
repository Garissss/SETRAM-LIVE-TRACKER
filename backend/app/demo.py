"""Mode démo : réseau fictif autour du Mans + simulateur GTFS-RT.

Permet de développer, tester et faire une démonstration de l'application sans
accès aux flux Open Data. Les données sont entièrement synthétiques (noms
d'arrêts génériques, couleurs neutres) et signalées comme telles dans l'UI.
"""

from __future__ import annotations

import csv
import hashlib
import io
import math
import time
import zipfile
from dataclasses import dataclass, field
from datetime import date, datetime, time as dtime, timedelta
from zoneinfo import ZoneInfo

from google.transit import gtfs_realtime_pb2 as rt

from .geo import Polyline, haversine_m

CENTER = (48.0072, 0.1985)

LINES = [
    # id, short, long, type(0 tram/3 bus), couleur, headway min, vitesse km/h, waypoints
    ("DT1", "T1", "Démo Tram Nord-Ouest ↔ Sud-Est", 0, "D4213D", 7, 23,
     [(48.0262, 0.1452), (48.0190, 0.1650), (48.0120, 0.1830), CENTER, (47.9990, 0.2060), (47.9880, 0.2150), (47.9720, 0.2290)]),
    ("DT2", "T2", "Démo Tram Ouest ↔ Nord-Est", 0, "1F7A8C", 8, 22,
     [(47.9985, 0.1430), (48.0020, 0.1640), (48.0050, 0.1860), CENTER, (48.0140, 0.2110), (48.0240, 0.2230), (48.0345, 0.2360)]),
    ("DB2", "2", "Démo Bus Nord ↔ Sud", 3, "E8A33D", 12, 18,
     [(48.0420, 0.2010), (48.0300, 0.1990), (48.0180, 0.2020), CENTER, (47.9950, 0.1930), (47.9830, 0.1880), (47.9700, 0.1940)]),
    ("DB5", "5", "Démo Bus Est ↔ Ouest", 3, "6C4BA3", 15, 17,
     [(48.0060, 0.2600), (48.0090, 0.2350), (48.0040, 0.2150), CENTER, (48.0110, 0.1750), (48.0080, 0.1530), (48.0120, 0.1320)]),
    ("DB12", "12", "Démo Bus Sud-Ouest ↔ Nord", 3, "2E8B57", 15, 18,
     [(47.9820, 0.1580), (47.9920, 0.1720), (48.0000, 0.1880), CENTER, (48.0160, 0.1930), (48.0260, 0.2120), (48.0330, 0.2230)]),
]

STOP_NAMES = [
    "Les Tilleuls", "Mairie", "Jean Jaurès", "Victor Hugo", "Les Saulnières", "Pasteur", "Gambetta",
    "Les Acacias", "Parc des Sports", "Lycée", "Médiathèque", "Les Glonnières", "Pont Neuf",
    "Hôpital", "Gare Sud", "Université", "Les Maillets", "Place d'Alger", "Église", "Clinique",
    "Saint-Martin", "Les Fontaines", "Marché", "Collège", "Bellevue", "Les Sablons", "Piscine",
    "La Pommeraie", "Préfecture", "Comtes du Maine", "Les Vergers", "Moulin", "Hauts de Gazonfier",
    "Les Bruyères", "Champ de Foire", "Rond-Point", "Croix de Pierre", "Plaine", "Charité", "Coulée Verte",
]

SERVICE_START_S = 5 * 3600 + 30 * 60
SERVICE_END_S = 24 * 3600 + 30 * 60
DWELL_S = 20
STOP_SPACING_M = 480


def _densify(waypoints: list[tuple[float, float]], step_m: float = 40.0) -> Polyline:
    lats, lons = [], []
    for seg, ((a_lat, a_lon), (b_lat, b_lon)) in enumerate(zip(waypoints, waypoints[1:])):
        n = max(1, int(haversine_m(a_lat, a_lon, b_lat, b_lon) / step_m))
        for k in range(n):
            t = k / n
            # légère sinuosité pour un tracé moins rectiligne
            bend = math.sin(t * math.pi) * 0.012 * (1 if seg % 2 else -1)
            lats.append(a_lat + t * (b_lat - a_lat) + bend * (b_lon - a_lon))
            lons.append(a_lon + t * (b_lon - a_lon) - bend * (b_lat - a_lat))
    lats.append(waypoints[-1][0])
    lons.append(waypoints[-1][1])
    return Polyline(lats, lons)


@dataclass
class DemoTrip:
    trip_id: str
    route_id: str
    direction: int
    shape: Polyline
    stop_ids: list[str]
    stop_dists: list[float]
    arr: list[int]
    dep: list[int]
    seed: int

    def position_at(self, tau: float) -> tuple[float, bool]:
        """Distance curviligne au temps de service `tau` (s) ; bool = à l'arrêt."""
        if tau <= self.dep[0]:
            return self.stop_dists[0], True
        for i in range(len(self.arr) - 1):
            if self.arr[i] <= tau <= self.dep[i]:
                return self.stop_dists[i], True
            if self.dep[i] < tau < self.arr[i + 1]:
                f = (tau - self.dep[i]) / (self.arr[i + 1] - self.dep[i])
                return self.stop_dists[i] + f * (self.stop_dists[i + 1] - self.stop_dists[i]), False
        return self.stop_dists[-1], True


@dataclass
class DemoNetwork:
    tz: ZoneInfo
    stops: dict[str, tuple[str, float, float]] = field(default_factory=dict)
    trips: list[DemoTrip] = field(default_factory=list)
    shapes: dict[str, Polyline] = field(default_factory=dict)

    @classmethod
    def build(cls, tz: ZoneInfo) -> "DemoNetwork":
        net = cls(tz=tz)
        name_i = 0
        for route_id, _short, _long, rtype, _color, headway, speed, wps in LINES:
            shape0 = _densify(wps)
            # Arrêts régulièrement espacés + arrêt commun « Centre »
            center_proj = shape0.project(*CENTER)
            assert center_proj is not None
            n = max(2, round(shape0.length_m / STOP_SPACING_M))
            dists = sorted({round(shape0.length_m * k / n, 1) for k in range(n + 1)} | {round(center_proj.dist_along_m, 1)})
            dists = [d for i, d in enumerate(dists) if i == 0 or d - dists[i - 1] > 150 or abs(d - center_proj.dist_along_m) < 1]
            stop_ids0 = []
            for d in dists:
                lat, lon, _ = shape0.point_at(d)
                if abs(d - center_proj.dist_along_m) < 1:
                    sid = "CENTRE_T" if rtype == 0 else "CENTRE_B"
                    net.stops[sid] = ("Centre République" if rtype == 0 else "Centre République (bus)", CENTER[0] + (0 if rtype == 0 else -0.0004), CENTER[1] + (0 if rtype == 0 else 0.0005))
                else:
                    sid = f"{route_id}_S{len(stop_ids0):02d}"
                    net.stops[sid] = (STOP_NAMES[name_i % len(STOP_NAMES)], lat, lon)
                    name_i += 1
                stop_ids0.append(sid)
            for direction in (0, 1):
                if direction == 0:
                    shape, sids = shape0, stop_ids0
                else:
                    shape = Polyline(list(reversed(shape0.lats)), list(reversed(shape0.lons)))
                    sids = list(reversed(stop_ids0))
                shape_id = f"{route_id}_{direction}"
                net.shapes[shape_id] = shape
                sdists = []
                last = 0.0
                for sid in sids:
                    _, la, lo = net.stops[sid]
                    p = shape.project(la, lo, min_dist_m=last)
                    last = p.dist_along_m if p else last
                    sdists.append(last)
                v = speed / 3.6
                k = 0
                t0 = SERVICE_START_S + (headway * 30 if direction else 0)
                while t0 <= SERVICE_END_S - 3600:
                    arr, dep = [], []
                    t = float(t0)
                    for i in range(len(sids)):
                        if i > 0:
                            t += (sdists[i] - sdists[i - 1]) / v
                        a = int(round(t))
                        d = a if i in (0, len(sids) - 1) else a + DWELL_S
                        arr.append(a)
                        dep.append(d)
                        t = d
                    trip_id = f"{route_id}_{direction}_{k:03d}"
                    seed = int(hashlib.sha256(trip_id.encode()).hexdigest()[:8], 16)
                    net.trips.append(DemoTrip(trip_id, route_id, direction, shape, sids, sdists, arr, dep, seed))
                    k += 1
                    t0 += headway * 60
        return net

    # ------------------------------------------------------------------ GTFS
    def gtfs_zip(self) -> bytes:
        def table(header: list[str], rows) -> str:
            buf = io.StringIO()
            w = csv.writer(buf, lineterminator="\n")
            w.writerow(header)
            w.writerows(rows)
            return buf.getvalue()

        files = {
            "agency.txt": table(["agency_id", "agency_name", "agency_url", "agency_timezone", "agency_lang"],
                                [["DEMO", "Réseau de démonstration", "https://example.org", "Europe/Paris", "fr"]]),
            "routes.txt": table(["route_id", "agency_id", "route_short_name", "route_long_name", "route_type", "route_color", "route_text_color", "route_sort_order"],
                                [[r[0], "DEMO", r[1], r[2], r[3], r[4], "FFFFFF", i] for i, r in enumerate(LINES)]),
            "stops.txt": table(["stop_id", "stop_name", "stop_lat", "stop_lon", "wheelchair_boarding", "location_type"],
                               [[sid, name, f"{lat:.6f}", f"{lon:.6f}", 1 if int(hashlib.sha256(sid.encode()).hexdigest(), 16) % 5 else 2, 0] for sid, (name, lat, lon) in self.stops.items()]),
            "calendar.txt": table(["service_id", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday", "start_date", "end_date"],
                                  [["ALL", 1, 1, 1, 1, 1, 1, 1, "20200101", "20991231"]]),
            "trips.txt": table(["route_id", "service_id", "trip_id", "trip_headsign", "direction_id", "shape_id", "wheelchair_accessible"],
                               [[t.route_id, "ALL", t.trip_id, self.stops[t.stop_ids[-1]][0], t.direction, f"{t.route_id}_{t.direction}", 1] for t in self.trips]),
            "stop_times.txt": table(["trip_id", "arrival_time", "departure_time", "stop_id", "stop_sequence"],
                                    [[t.trip_id, _fmt(t.arr[i]), _fmt(t.dep[i]), sid, i + 1] for t in self.trips for i, sid in enumerate(t.stop_ids)]),
            "shapes.txt": table(["shape_id", "shape_pt_lat", "shape_pt_lon", "shape_pt_sequence"],
                                [[sid, f"{la:.6f}", f"{lo:.6f}", i] for sid, s in self.shapes.items() for i, (la, lo) in enumerate(zip(s.lats, s.lons))]),
        }
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
            for name, content in files.items():
                zf.writestr(name, content)
        return buf.getvalue()

    # ------------------------------------------------------------ simulation
    def _service_base(self, d: date) -> float:
        return (datetime.combine(d, dtime(12), tzinfo=self.tz) - timedelta(hours=12)).timestamp()

    @staticmethod
    def delay_at(trip: DemoTrip, t: float) -> float:
        base = (trip.seed % 360) - 60  # -60 s … +300 s
        if trip.seed % 7 == 0:
            base = -75  # bus en avance
        wobble = 45 * math.sin(t / 420 + (trip.seed % 100))
        delay = base + wobble
        if trip.seed % 17 == 0:  # bouchon : retard qui s'accumule (véhicule immobilisé)
            phase = (t / 60) % 20  # cycle de 20 min
            if 8 <= phase < 11:
                delay += (phase - 8) * 60
            elif phase >= 11:
                delay += 180
        return delay

    def active(self, now: float):
        today = datetime.fromtimestamp(now, self.tz).date()
        for d in (today - timedelta(days=1), today):
            base = self._service_base(d)
            for trip in self.trips:
                if base + trip.dep[0] - 300 <= now <= base + trip.arr[-1] + 600:
                    yield trip, base, d

    def feeds(self, now: float | None = None) -> dict[str, bytes]:
        now = now or time.time()
        vp, tu = _feed(now), _feed(now)
        for trip, base, d in self.active(now):
            delay = self.delay_at(trip, now)
            tau = now - base - delay
            cancelled = trip.seed % 53 == 0
            ghost = trip.seed % 13 == 0
            if not cancelled and not ghost and trip.dep[0] <= tau <= trip.arr[-1]:
                dist, _at_stop = trip.position_at(tau)
                lat, lon, bearing = trip.shape.point_at(dist)
                e = vp.entity.add()
                e.id = f"veh-{trip.trip_id}"
                v = e.vehicle
                v.vehicle.id = f"{trip.route_id[1:]}-{100 + trip.seed % 900}"
                v.vehicle.label = v.vehicle.id
                v.trip.trip_id = trip.trip_id
                v.trip.route_id = trip.route_id
                v.trip.direction_id = trip.direction
                v.trip.start_date = d.strftime("%Y%m%d")
                v.position.latitude = lat + ((trip.seed >> 3) % 7 - 3) * 0.000015  # bruit GPS
                v.position.longitude = lon + ((trip.seed >> 6) % 7 - 3) * 0.000015
                if trip.route_id.startswith("DT"):  # trams : vitesse fournie ; bus : calculée (Haversine)
                    v.position.bearing = bearing
                    d2, _ = trip.position_at(tau + 5 - (self.delay_at(trip, now + 5) - delay))
                    v.position.speed = max(0.0, (d2 - dist) / 5)
                v.timestamp = int(now)
            if base + trip.dep[0] - 3600 <= now <= base + trip.arr[-1]:
                e = tu.entity.add()
                e.id = f"tu-{trip.trip_id}"
                u = e.trip_update
                u.trip.trip_id = trip.trip_id
                u.trip.route_id = trip.route_id
                u.trip.start_date = d.strftime("%Y%m%d")
                u.timestamp = int(now)
                if cancelled:
                    u.trip.schedule_relationship = rt.TripDescriptor.CANCELED
                    continue
                if ghost:
                    continue  # course fantôme : ni position ni prévision
                for i, sid in enumerate(trip.stop_ids):
                    if base + trip.dep[i] + delay < now - 60:
                        continue
                    s = u.stop_time_update.add()
                    s.stop_sequence = i + 1
                    s.stop_id = sid
                    s.arrival.time = int(base + trip.arr[i] + delay)
                    s.departure.time = int(base + trip.dep[i] + delay)
        al = _feed(now)
        e = al.entity.add()
        e.id = "demo-alert-1"
        a = e.alert
        a.header_text.translation.add(text="Ligne 5 : travaux rue de la Plaine", language="fr")
        a.description_text.translation.add(
            text="Données de démonstration. Arrêt « Plaine » non desservi en direction Ouest, report à l'arrêt suivant.",
            language="fr",
        )
        a.cause = rt.Alert.CONSTRUCTION
        a.effect = rt.Alert.DETOUR
        a.informed_entity.add(route_id="DB5")
        return {
            "vehicle_positions": vp.SerializeToString(),
            "trip_updates": tu.SerializeToString(),
            "alerts": al.SerializeToString(),
        }


def _fmt(s: int) -> str:
    return f"{s // 3600:02d}:{s % 3600 // 60:02d}:{s % 60:02d}"


def _feed(now: float) -> rt.FeedMessage:
    f = rt.FeedMessage()
    f.header.gtfs_realtime_version = "2.0"
    f.header.incrementality = rt.FeedHeader.FULL_DATASET
    f.header.timestamp = int(now)
    return f


class DemoFeedSource:
    """Source de flux simulée, compatible avec `FeedSource`."""

    def __init__(self, tz: ZoneInfo) -> None:
        self.net = DemoNetwork.build(tz)
        self._zip = self.net.gtfs_zip()
        self._etag = '"' + hashlib.sha256(self._zip).hexdigest()[:16] + '"'
        self._cache: tuple[float, dict[str, bytes]] | None = None
        self.fail = False  # pour simuler une coupure du flux

    async def fetch_realtime(self, kind: str) -> bytes | None:
        if self.fail:
            raise ConnectionError("Flux de démonstration coupé")
        now = time.time()
        if self._cache is None or now - self._cache[0] > 2:
            self._cache = (now, self.net.feeds(now))
        return self._cache[1][kind]

    async def fetch_static(self, etag: str | None) -> tuple[bytes | None, str | None]:
        if etag == self._etag:
            return None, etag
        return self._zip, self._etag

    async def aclose(self) -> None:
        return None
