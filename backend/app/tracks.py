"""Recalage des tracés de tram sur les vraies voies (OpenStreetMap).

Le shapes.txt de la SETRAM décrit T1 et T2 par des segments droits de station à station : sur la carte,
les rames coupent à travers les immeubles et l'interpolation de position est fausse dans les courbes.
On reconstruit chaque tracé en enchaînant, entre deux arrêts consécutifs, le plus court chemin sur le
graphe des voies de tram (app/data/osm_tram_tracks.json, généré par scripts/build_tram_tracks.py).

Chaque tronçon est validé (arrêts à moins de 45 m d'une voie, chemin pas plus d'1,8× la ligne droite) ;
sinon on conserve le segment droit d'origine pour ce tronçon.
"""

from __future__ import annotations

import heapq
import json
import logging
import math
from collections import defaultdict
from pathlib import Path

from .geo import Polyline, haversine_m

log = logging.getLogger(__name__)

DEFAULT_TRACKS = Path(__file__).parent / "data" / "osm_tram_tracks.json"
STEP_M = 4.0  # densification des voies
JOIN_M = 2.5  # raccord des tronçons de tuiles voisines (voies parallèles : ~3,5 m d'entraxe)
SNAP_M = 45.0  # distance max arrêt ↔ voie
COARSE_SEGMENT_M = 150.0
OFFSET_WEIGHT = 3.0  # un tracé avec des segments plus longs est jugé schématique


class TrackGraph:
    def __init__(self, lines: list[list[tuple[float, float]]]) -> None:
        lat0 = sum(p[1] for ln in lines for p in ln) / max(1, sum(len(ln) for ln in lines))
        self._ky = math.pi / 180 * 6_371_008.8
        self._kx = self._ky * math.cos(math.radians(lat0))
        self.lat: list[float] = []
        self.lon: list[float] = []
        self.adj: list[list[tuple[int, float]]] = []
        line_of: list[int] = []
        for li, ln in enumerate(lines):
            prev = -1
            for (lo0, la0), (lo1, la1) in zip(ln, ln[1:]):
                seg = haversine_m(la0, lo0, la1, lo1)
                n = max(1, math.ceil(seg / STEP_M))
                start = 0 if prev < 0 else 1
                for k in range(start, n + 1):
                    t = k / n
                    i = self._add(la0 + (la1 - la0) * t, lo0 + (lo1 - lo0) * t)
                    line_of.append(li)
                    if prev >= 0:
                        self._link(prev, i)
                    prev = i
        # Raccords entre tronçons (découpage en tuiles, aiguillages)
        self.cell = 10.0
        self.grid: dict[tuple[int, int], list[int]] = defaultdict(list)
        for i in range(len(self.lat)):
            self.grid[self._key(self.lat[i], self.lon[i])].append(i)
        for i in range(len(self.lat)):
            for j in self._near(self.lat[i], self.lon[i], JOIN_M):
                if j > i and line_of[j] != line_of[i]:
                    self._link(i, j)

    @classmethod
    def load(cls, path: Path = DEFAULT_TRACKS) -> "TrackGraph | None":
        if not path.exists():
            return None
        data = json.loads(path.read_text())
        lines = [[(float(p[0]), float(p[1])) for p in ln] for ln in data.get("lines", []) if len(ln) >= 2]
        return cls(lines) if lines else None

    # ------------------------------------------------------------------ structure
    def _add(self, lat: float, lon: float) -> int:
        self.lat.append(lat)
        self.lon.append(lon)
        self.adj.append([])
        return len(self.lat) - 1

    def _dist(self, i: int, j: int) -> float:
        return math.hypot((self.lon[i] - self.lon[j]) * self._kx, (self.lat[i] - self.lat[j]) * self._ky)

    def _link(self, i: int, j: int) -> None:
        d = self._dist(i, j)
        self.adj[i].append((j, d))
        self.adj[j].append((i, d))

    def _key(self, lat: float, lon: float) -> tuple[int, int]:
        return int(lon * self._kx // self.cell), int(lat * self._ky // self.cell)

    def _near(self, lat: float, lon: float, radius: float) -> list[int]:
        cx, cy = self._key(lat, lon)
        r = math.ceil(radius / self.cell)
        out = []
        for gx in range(cx - r, cx + r + 1):
            for gy in range(cy - r, cy + r + 1):
                for i in self.grid.get((gx, gy), ()):
                    if math.hypot((self.lon[i] - lon) * self._kx, (self.lat[i] - lat) * self._ky) <= radius:
                        out.append(i)
        return out

    # ------------------------------------------------------------------ chemins
    def path(self, a: tuple[float, float], b: tuple[float, float], start: int | None = None) -> list[int] | None:
        """Plus court chemin sur les voies entre deux points (lat, lon), ou None.

        `start` impose le nœud de départ (fin du tronçon précédent) pour un tracé continu."""
        if start is not None:
            src = {start: 0.0}
        else:
            src = {i: OFFSET_WEIGHT * math.hypot((self.lon[i] - a[1]) * self._kx, (self.lat[i] - a[0]) * self._ky) for i in self._near(*a, SNAP_M)}
        # L'écart à l'arrêt est pénalisé : le tracé passe au plus près du quai plutôt que de « couper » au terminus
        dst = {i: OFFSET_WEIGHT * math.hypot((self.lon[i] - b[1]) * self._kx, (self.lat[i] - b[0]) * self._ky) for i in self._near(*b, SNAP_M)}
        if not src or not dst:
            return None
        straight = haversine_m(a[0], a[1], b[0], b[1])
        limit = straight * 1.8 + 120 + OFFSET_WEIGHT * 2 * SNAP_M
        dist = dict(src)
        prev: dict[int, int] = {}
        heap = [(d, i) for i, d in src.items()]
        heapq.heapify(heap)
        best, best_node = math.inf, -1
        while heap:
            d, u = heapq.heappop(heap)
            if d > dist.get(u, math.inf) or d >= best or d > limit:
                continue
            if u in dst and d + dst[u] < best:
                best, best_node = d + dst[u], u
            for v, w in self.adj[u]:
                nd = d + w
                if nd < dist.get(v, math.inf):
                    dist[v] = nd
                    prev[v] = u
                    heapq.heappush(heap, (nd, v))
        if best_node < 0 or best > limit:
            return None
        out = [best_node]
        while out[-1] in prev:
            out.append(prev[out[-1]])
        out.reverse()
        return out

    def route_through(self, stops: list[tuple[float, float]]) -> tuple[Polyline, int] | None:
        """Tracé passant par les arrêts successifs ; renvoie aussi le nombre de tronçons recalés."""
        lats: list[float] = []
        lons: list[float] = []
        ok = 0
        end: int | None = None
        for a, b in zip(stops, stops[1:]):
            p = self.path(a, b, end) if end is not None else None
            p = p or self.path(a, b)
            end = p[-1] if p else None
            if p:
                ok += 1
                pts = [(self.lat[i], self.lon[i]) for i in p]
            else:
                pts = [a, b]  # tronçon non recalé : segment droit d'origine
            for la, lo in pts:
                if lats and abs(lats[-1] - la) < 1e-7 and abs(lons[-1] - lo) < 1e-7:
                    continue
                lats.append(la)
                lons.append(lo)
        if ok == 0 or len(lats) < 2:
            return None
        return Polyline(lats, lons), ok


def is_coarse(shape: Polyline) -> bool:
    return any(b - a > COARSE_SEGMENT_M for a, b in zip(shape.cum, shape.cum[1:]))


__all__ = ["TrackGraph", "is_coarse", "DEFAULT_TRACKS"]
