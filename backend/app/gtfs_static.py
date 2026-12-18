"""Ingestion et requêtage du GTFS statique (routes, stops, trips, stop_times, shapes, calendar).

L'archive ZIP est importée dans une base SQLite (mode WAL) reconstruite de
façon atomique ; les petites tables (lignes, arrêts, courses, tracés) sont en
plus gardées en mémoire pour des réponses en quelques millisecondes.
"""

from __future__ import annotations

import csv
import io
import logging
import math
import os
import sqlite3
import threading
import zipfile
from collections import defaultdict
from dataclasses import dataclass, field
from datetime import date, datetime, time, timedelta
from pathlib import Path
from typing import Iterable, Iterator
from zoneinfo import ZoneInfo

from .geo import Polyline, haversine_m, simplify
from .shape_overrides import DEFAULT_OVERRIDES, apply_shape_overrides
from .tracks import DEFAULT_TRACKS, TrackGraph, is_coarse

log = logging.getLogger(__name__)

TRAM_ROUTE_TYPES = {0, 900, 901, 902, 903, 904, 905, 906}


@dataclass(slots=True)
class Route:
    id: str
    short_name: str
    long_name: str
    color: str
    text_color: str
    type: int
    sort_order: int

    @property
    def is_tram(self) -> bool:
        return self.type in TRAM_ROUTE_TYPES

    @property
    def mode(self) -> str:
        return "tram" if self.is_tram else "bus"


@dataclass(slots=True)
class Stop:
    id: str
    name: str
    lat: float
    lon: float
    wheelchair: int  # 0 inconnu, 1 accessible, 2 non accessible
    parent_station: str | None
    location_type: int


@dataclass(slots=True)
class Trip:
    id: str
    route_id: str
    service_id: str
    headsign: str
    direction_id: int
    shape_id: str | None
    wheelchair: int
    block_id: str | None = None


@dataclass(slots=True)
class StopTime:
    stop_id: str
    sequence: int
    arrival: int  # secondes depuis le début de journée de service (peut dépasser 86400)
    departure: int


@dataclass
class TripPattern:
    """Arrêts d'une course positionnés sur leur tracé."""

    shape: Polyline
    stop_dists: list[float]


def _parse_time(value: str) -> int | None:
    value = (value or "").strip()
    if not value:
        return None
    try:
        h, m, s = value.split(":")
        return int(h) * 3600 + int(m) * 60 + int(s)
    except ValueError:
        return None


def _norm_color(value: str | None, default: str) -> str:
    v = (value or "").strip().lstrip("#")
    if len(v) == 6 and all(c in "0123456789abcdefABCDEF" for c in v):
        return "#" + v.upper()
    return default


def _int(value: str | None, default: int = 0) -> int:
    try:
        return int(float(value)) if value not in (None, "") else default
    except ValueError:
        return default


def _read_csv(zf: zipfile.ZipFile, name: str) -> Iterator[dict[str, str]]:
    # Certains producteurs placent les fichiers dans un sous-dossier de l'archive.
    member = next((n for n in zf.namelist() if n == name or n.endswith("/" + name)), None)
    if member is None:
        return
    with zf.open(member) as raw:
        text = io.TextIOWrapper(raw, encoding="utf-8-sig", newline="")
        for row in csv.DictReader(text):
            yield {k.strip(): (v or "").strip() for k, v in row.items() if k}


SCHEMA = """
PRAGMA journal_mode=WAL;
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE routes (route_id TEXT PRIMARY KEY, short_name TEXT, long_name TEXT, color TEXT,
                     text_color TEXT, route_type INTEGER, sort_order INTEGER);
CREATE TABLE stops (stop_id TEXT PRIMARY KEY, name TEXT, lat REAL, lon REAL, wheelchair INTEGER,
                    parent_station TEXT, location_type INTEGER);
CREATE TABLE trips (trip_id TEXT PRIMARY KEY, route_id TEXT, service_id TEXT, headsign TEXT,
                    direction_id INTEGER, shape_id TEXT, wheelchair INTEGER, block_id TEXT);
CREATE TABLE stop_times (trip_id TEXT, stop_sequence INTEGER, stop_id TEXT, arr INTEGER, dep INTEGER);
CREATE TABLE shapes (shape_id TEXT, seq INTEGER, lat REAL, lon REAL);
CREATE TABLE calendar (service_id TEXT PRIMARY KEY, mon INT, tue INT, wed INT, thu INT, fri INT,
                       sat INT, sun INT, start_date TEXT, end_date TEXT);
CREATE TABLE calendar_dates (service_id TEXT, date TEXT, exception_type INTEGER);
"""

INDEXES = """
CREATE INDEX ix_st_stop_dep ON stop_times(stop_id, dep);
CREATE INDEX ix_st_trip ON stop_times(trip_id, stop_sequence);
CREATE INDEX ix_shapes ON shapes(shape_id, seq);
CREATE INDEX ix_cd ON calendar_dates(date);
"""


def import_zip_to_sqlite(zip_bytes: bytes, db_path: Path, source_hash: str = "") -> None:
    """Importe une archive GTFS dans une nouvelle base puis remplace l'ancienne atomiquement."""
    db_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = db_path.with_suffix(".tmp")
    for p in (tmp_path, Path(str(tmp_path) + "-wal"), Path(str(tmp_path) + "-shm")):
        p.unlink(missing_ok=True)

    con = sqlite3.connect(tmp_path)
    try:
        con.executescript(SCHEMA)
        with zipfile.ZipFile(io.BytesIO(zip_bytes)) as zf:
            con.executemany(
                "INSERT OR REPLACE INTO routes VALUES (?,?,?,?,?,?,?)",
                (
                    (
                        r["route_id"],
                        r.get("route_short_name", ""),
                        r.get("route_long_name", ""),
                        _norm_color(r.get("route_color"), "#5B6B7F"),
                        _norm_color(r.get("route_text_color"), "#FFFFFF"),
                        _int(r.get("route_type"), 3),
                        _int(r.get("route_sort_order"), 9999),
                    )
                    for r in _read_csv(zf, "routes.txt")
                ),
            )
            con.executemany(
                "INSERT OR REPLACE INTO stops VALUES (?,?,?,?,?,?,?)",
                (
                    (
                        r["stop_id"],
                        r.get("stop_name", ""),
                        float(r["stop_lat"]),
                        float(r["stop_lon"]),
                        _int(r.get("wheelchair_boarding")),
                        r.get("parent_station") or None,
                        _int(r.get("location_type")),
                    )
                    for r in _read_csv(zf, "stops.txt")
                    if r.get("stop_lat") and r.get("stop_lon")
                ),
            )
            con.executemany(
                "INSERT OR REPLACE INTO trips VALUES (?,?,?,?,?,?,?,?)",
                (
                    (
                        r["trip_id"],
                        r["route_id"],
                        r["service_id"],
                        r.get("trip_headsign", ""),
                        _int(r.get("direction_id")),
                        r.get("shape_id") or None,
                        _int(r.get("wheelchair_accessible")),
                        r.get("block_id") or None,
                    )
                    for r in _read_csv(zf, "trips.txt")
                ),
            )

            def stop_times_rows() -> Iterable[tuple]:
                for r in _read_csv(zf, "stop_times.txt"):
                    arr = _parse_time(r.get("arrival_time", ""))
                    dep = _parse_time(r.get("departure_time", ""))
                    if arr is None and dep is None:
                        continue  # arrêts non horodatés : interpolés plus bas
                    yield (
                        r["trip_id"],
                        _int(r.get("stop_sequence")),
                        r["stop_id"],
                        arr if arr is not None else dep,
                        dep if dep is not None else arr,
                    )

            con.executemany("INSERT INTO stop_times VALUES (?,?,?,?,?)", stop_times_rows())
            con.executemany(
                "INSERT INTO shapes VALUES (?,?,?,?)",
                (
                    (
                        r["shape_id"],
                        _int(r.get("shape_pt_sequence")),
                        float(r["shape_pt_lat"]),
                        float(r["shape_pt_lon"]),
                    )
                    for r in _read_csv(zf, "shapes.txt")
                ),
            )
            con.executemany(
                "INSERT OR REPLACE INTO calendar VALUES (?,?,?,?,?,?,?,?,?,?)",
                (
                    (
                        r["service_id"],
                        *(_int(r.get(d)) for d in ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday")),
                        r.get("start_date", ""),
                        r.get("end_date", ""),
                    )
                    for r in _read_csv(zf, "calendar.txt")
                ),
            )
            con.executemany(
                "INSERT INTO calendar_dates VALUES (?,?,?)",
                (
                    (r["service_id"], r["date"], _int(r.get("exception_type")))
                    for r in _read_csv(zf, "calendar_dates.txt")
                ),
            )
        con.executescript(INDEXES)
        con.executemany(
            "INSERT INTO meta VALUES (?,?)",
            [("source_hash", source_hash), ("imported_at", datetime.now().astimezone().isoformat())],
        )
        con.commit()
        con.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    finally:
        con.close()
    os.replace(tmp_path, db_path)
    for suffix in ("-wal", "-shm"):
        Path(str(db_path) + suffix).unlink(missing_ok=True)
        Path(str(tmp_path) + suffix).unlink(missing_ok=True)


@dataclass
class StaticGTFS:
    """Vue mémoire + accès SQLite d'un jeu GTFS importé."""

    db_path: Path
    tz: ZoneInfo
    routes: dict[str, Route] = field(default_factory=dict)
    stops: dict[str, Stop] = field(default_factory=dict)
    trips: dict[str, Trip] = field(default_factory=dict)
    shapes: dict[str, Polyline] = field(default_factory=dict)
    trip_bounds: dict[str, tuple[int, int]] = field(default_factory=dict)
    route_stops: dict[str, dict[int, list[str]]] = field(default_factory=dict)
    route_shapes: dict[str, set[str]] = field(default_factory=dict)
    route_headsigns: dict[str, dict[int, str]] = field(default_factory=dict)
    meta: dict[str, str] = field(default_factory=dict)

    def __post_init__(self) -> None:
        self._local = threading.local()
        self._pattern_cache: dict[tuple, TripPattern] = {}
        self._services_cache: dict[date, frozenset[str]] = {}
        self._stop_times_cache: dict[str, list[StopTime]] = {}
        self._routes_at_stop: dict[str, tuple[str, ...]] = {}
        self._stop_grid: dict[tuple[int, int], list[str]] = defaultdict(list)

    # ------------------------------------------------------------------ load
    @classmethod
    def load(
        cls,
        db_path: Path,
        tz: ZoneInfo,
        tracks_path: Path | None = DEFAULT_TRACKS,
        overrides_path: Path | None = DEFAULT_OVERRIDES,
    ) -> "StaticGTFS":
        g = cls(db_path=db_path, tz=tz)
        con = g._con()
        g.meta = dict(con.execute("SELECT key, value FROM meta").fetchall())
        for row in con.execute("SELECT * FROM routes"):
            g.routes[row[0]] = Route(*row)
        for row in con.execute("SELECT * FROM stops"):
            g.stops[row[0]] = Stop(row[0], row[1], row[2], row[3], row[4] or 0, row[5], row[6] or 0)
        for row in con.execute("SELECT * FROM trips"):
            g.trips[row[0]] = Trip(*row)
        for trip_id, first, last in con.execute(
            "SELECT trip_id, MIN(dep), MAX(arr) FROM stop_times GROUP BY trip_id"
        ):
            g.trip_bounds[trip_id] = (first, last)

        pts: dict[str, tuple[list[float], list[float]]] = defaultdict(lambda: ([], []))
        for shape_id, _seq, lat, lon in con.execute("SELECT * FROM shapes ORDER BY shape_id, seq"):
            pts[shape_id][0].append(lat)
            pts[shape_id][1].append(lon)
        g.shapes = {sid: Polyline(lats, lons) for sid, (lats, lons) in pts.items() if len(lats) >= 2}

        # Arrêts ordonnés par ligne/sens (course la plus longue comme référence)
        best_trip: dict[tuple[str, int], tuple[int, str]] = {}
        counts = dict(con.execute("SELECT trip_id, COUNT(*) FROM stop_times GROUP BY trip_id").fetchall())
        for t in g.trips.values():
            key = (t.route_id, t.direction_id)
            c = counts.get(t.id, 0)
            if c and (key not in best_trip or c > best_trip[key][0]):
                best_trip[key] = (c, t.id)
        for (route_id, direction), (_c, trip_id) in best_trip.items():
            g.route_stops.setdefault(route_id, {})[direction] = [st.stop_id for st in g.stop_times(trip_id)]
            # Direction = nom du terminus. Course aller-retour (ex. 161, qui revient à son point de départ dans
            # les deux sens) : on prend la girouette officielle si elle désigne un arrêt desservi (terminus d'aller)
            stops = g.route_stops[route_id][direction]
            names = [g.stops[s].name for s in stops if s in g.stops]
            label = names[-1] if names else ""
            headsign = g.trips[trip_id].headsign
            if names and names[0] == names[-1] and headsign in names[1:-1]:
                label = headsign
            g.route_headsigns.setdefault(route_id, {})[direction] = label

        # Tracés officiels erronés (ex. ligne 161) : corrigés d'après le plan de ligne SETRAM
        apply_shape_overrides(g.shapes, overrides_path)
        if tracks_path is not None:
            g._refine_tram_shapes(tracks_path)
        # Simplification à 1 m : même géométrie pour le calcul (backend) et l'animation (carte), payload allégé
        for sid, sh in list(g.shapes.items()):
            lats, lons = simplify(sh.lats, sh.lons, 1.0)
            if len(lats) < len(sh.lats):
                g.shapes[sid] = Polyline(lats, lons)

        # Pas de tracé inventé : une course sans tracé officiel (ex. FLEXSOIR, transport à la demande)
        # n'est pas dessinée ; ses véhicules restent affichés à leur position GPS.
        for t in g.trips.values():
            if t.shape_id and t.shape_id not in g.shapes:
                t.shape_id = None
            if t.shape_id:
                g.route_shapes.setdefault(t.route_id, set()).add(t.shape_id)

        for s in g.stops.values():
            g._stop_grid[g._cell(s.lat, s.lon)].append(s.id)
        log.info(
            "GTFS statique chargé",
            extra={"routes": len(g.routes), "stops": len(g.stops), "trips": len(g.trips), "shapes": len(g.shapes)},
        )
        return g

    def _refine_tram_shapes(self, tracks_path: Path) -> None:
        """Recale sur les voies OpenStreetMap les tracés de tram schématiques (lignes droites entre stations)."""
        tram_shapes: dict[str, str] = {}
        for t in self.trips.values():
            r = self.routes.get(t.route_id)
            if r and r.is_tram and t.shape_id in self.shapes and t.shape_id not in tram_shapes:
                if is_coarse(self.shapes[t.shape_id]):
                    tram_shapes[t.shape_id] = t.id
        if not tram_shapes:
            return
        graph = TrackGraph.load(tracks_path)
        if graph is None:
            log.warning("Voies de tram OSM absentes : tracés de tram schématiques conservés")
            return
        for shape_id, trip_id in tram_shapes.items():
            stops = [(self.stops[st.stop_id].lat, self.stops[st.stop_id].lon) for st in self.stop_times(trip_id) if st.stop_id in self.stops]
            res = graph.route_through(stops)
            if res:
                self.shapes[shape_id] = res[0]
                log.info("Tracé de tram recalé sur les voies", extra={"shape_id": shape_id, "legs": f"{res[1]}/{len(stops) - 1}"})

    def _con(self) -> sqlite3.Connection:
        con = getattr(self._local, "con", None)
        if con is None:
            con = sqlite3.connect(f"file:{self.db_path}?mode=ro", uri=True, check_same_thread=False)
            self._local.con = con
        return con

    # ------------------------------------------------------------ calendrier
    def service_day_start(self, d: date) -> datetime:
        """Début de journée de service GTFS : midi heure locale moins 12 h (gère les changements d'heure)."""
        noon = datetime.combine(d, time(12, 0), tzinfo=self.tz)
        return noon - timedelta(hours=12)

    def active_services(self, d: date) -> frozenset[str]:
        cached = self._services_cache.get(d)
        if cached is not None:
            return cached
        con = self._con()
        ds = d.strftime("%Y%m%d")
        day_col = ("mon", "tue", "wed", "thu", "fri", "sat", "sun")[d.weekday()]
        active = {
            r[0]
            for r in con.execute(
                f"SELECT service_id FROM calendar WHERE {day_col}=1 AND start_date<=? AND end_date>=?", (ds, ds)
            )
        }
        for sid, exc in con.execute("SELECT service_id, exception_type FROM calendar_dates WHERE date=?", (ds,)):
            if exc == 1:
                active.add(sid)
            elif exc == 2:
                active.discard(sid)
        result = frozenset(active)
        if len(self._services_cache) > 16:
            self._services_cache.clear()
        self._services_cache[d] = result
        return result

    def service_dates_around(self, now: datetime) -> list[date]:
        """Journées de service pouvant contenir des courses en cours (veille pour les horaires > 24:00)."""
        today = now.astimezone(self.tz).date()
        return [today - timedelta(days=1), today]

    # -------------------------------------------------------------- requêtes
    def stop_times(self, trip_id: str) -> list[StopTime]:
        cached = self._stop_times_cache.get(trip_id)
        if cached is not None:
            return cached
        rows = self._con().execute(
            "SELECT stop_id, stop_sequence, arr, dep FROM stop_times WHERE trip_id=? ORDER BY stop_sequence",
            (trip_id,),
        ).fetchall()
        result = [StopTime(*r) for r in rows]
        if len(self._stop_times_cache) > 5000:
            self._stop_times_cache.clear()
        self._stop_times_cache[trip_id] = result
        return result

    def departures_at_stop(self, stop_ids: list[str], start: int, end: int) -> list[tuple[str, int, int, int, str]]:
        """(trip_id, seq, arr, dep, stop_id) dont le départ tombe dans [start, end] (secondes de journée de service)."""
        if not stop_ids:
            return []
        marks = ",".join("?" * len(stop_ids))
        return self._con().execute(
            f"SELECT trip_id, stop_sequence, arr, dep, stop_id FROM stop_times "
            f"WHERE stop_id IN ({marks}) AND dep BETWEEN ? AND ? ORDER BY dep",
            (*stop_ids, start, end),
        ).fetchall()

    def trip_pattern(self, trip_id: str) -> TripPattern | None:
        trip = self.trips.get(trip_id)
        if not trip or not trip.shape_id or trip.shape_id not in self.shapes:
            return None
        sts = self.stop_times(trip_id)
        key = (trip.shape_id, tuple(st.stop_id for st in sts))
        pattern = self._pattern_cache.get(key)
        if pattern is not None:
            return pattern
        shape = self.shapes[trip.shape_id]
        dists: list[float] = []
        last = 0.0
        for st in sts:
            stop = self.stops.get(st.stop_id)
            if stop is None:
                dists.append(last)
                continue
            proj = shape.project(stop.lat, stop.lon, min_dist_m=last)
            d = proj.dist_along_m if proj else last
            # Projection monotone pour les tracés en boucle / aller-retour
            last = max(last, d)
            dists.append(last)
        pattern = TripPattern(shape, dists)
        if len(self._pattern_cache) > 2000:
            self._pattern_cache.clear()
        self._pattern_cache[key] = pattern
        return pattern

    # ------------------------------------------------------- spatial / arrêts
    @staticmethod
    def _cell(lat: float, lon: float) -> tuple[int, int]:
        return (math.floor(lat / 0.005), math.floor(lon / 0.005))  # ~550 m x 370 m

    def stops_near(self, lat: float, lon: float, radius_m: float) -> list[tuple[float, Stop]]:
        cells = int(radius_m / 350) + 1
        ci, cj = self._cell(lat, lon)
        out = []
        for i in range(ci - cells, ci + cells + 1):
            for j in range(cj - cells, cj + cells + 1):
                for sid in self._stop_grid.get((i, j), ()):
                    s = self.stops[sid]
                    d = haversine_m(lat, lon, s.lat, s.lon)
                    if d <= radius_m:
                        out.append((d, s))
        out.sort(key=lambda x: x[0])
        return out

    def stops_in_bbox(self, min_lon: float, min_lat: float, max_lon: float, max_lat: float) -> list[Stop]:
        return [
            s
            for s in self.stops.values()
            if s.location_type == 0 and min_lat <= s.lat <= max_lat and min_lon <= s.lon <= max_lon
        ]

    def sibling_stops(self, stop_id: str) -> list[str]:
        """L'arrêt, ou tous les quais d'une zone d'arrêt (parent_station)."""
        stop = self.stops.get(stop_id)
        if stop is None:
            return []
        if stop.location_type == 1:
            return [s.id for s in self.stops.values() if s.parent_station == stop_id] or [stop_id]
        return [stop_id]

    def routes_at_stop(self, stop_id: str) -> tuple[str, ...]:
        cached = self._routes_at_stop.get(stop_id)
        if cached is not None:
            return cached
        rows = self._con().execute(
            "SELECT DISTINCT t.route_id FROM stop_times st JOIN trips t ON t.trip_id=st.trip_id WHERE st.stop_id=?",
            (stop_id,),
        ).fetchall()
        result = tuple(sorted(r[0] for r in rows))
        self._routes_at_stop[stop_id] = result
        return result

    def close(self) -> None:
        con = getattr(self._local, "con", None)
        if con is not None:
            con.close()
