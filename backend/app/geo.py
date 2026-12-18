"""Outils géospatiaux : Haversine, projection sur polyligne (snapping), cap."""

from __future__ import annotations

import math
from bisect import bisect_right
from dataclasses import dataclass, field

EARTH_RADIUS_M = 6_371_008.8


def haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Distance orthodromique en mètres."""
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = p2 - p1
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * EARTH_RADIUS_M * math.asin(min(1.0, math.sqrt(a)))


def bearing_deg(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Cap initial (0 = nord, sens horaire) en degrés."""
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dl = math.radians(lon2 - lon1)
    x = math.sin(dl) * math.cos(p2)
    y = math.cos(p1) * math.sin(p2) - math.sin(p1) * math.cos(p2) * math.cos(dl)
    return (math.degrees(math.atan2(x, y)) + 360.0) % 360.0


@dataclass(slots=True)
class Projection:
    dist_along_m: float  # distance curviligne depuis le début du tracé
    offset_m: float  # distance perpendiculaire entre le point et le tracé
    segment: int
    lat: float
    lon: float


@dataclass
class Polyline:
    """Polyligne (tracé shapes.txt) avec distances cumulées pré-calculées.

    La projection utilise une approximation équirectangulaire locale (erreur
    négligeable à l'échelle d'une agglomération).
    """

    lats: list[float]
    lons: list[float]
    cum: list[float] = field(default_factory=list)

    def __post_init__(self) -> None:
        if not self.cum:
            cum = [0.0]
            for i in range(1, len(self.lats)):
                cum.append(
                    cum[-1] + haversine_m(self.lats[i - 1], self.lons[i - 1], self.lats[i], self.lons[i])
                )
            self.cum = cum
        lat0 = math.radians(sum(self.lats) / max(1, len(self.lats)))
        self._kx = math.cos(lat0) * math.pi / 180 * EARTH_RADIUS_M
        self._ky = math.pi / 180 * EARTH_RADIUS_M

    @property
    def length_m(self) -> float:
        return self.cum[-1] if self.cum else 0.0

    def project(
        self, lat: float, lon: float, min_dist_m: float | None = None, max_dist_m: float | None = None
    ) -> Projection | None:
        """Projette un point sur le tracé (optionnellement restreint à une fenêtre de distance)."""
        n = len(self.lats)
        if n == 0:
            return None
        if n == 1:
            return Projection(0.0, haversine_m(lat, lon, self.lats[0], self.lons[0]), 0, self.lats[0], self.lons[0])
        kx, ky = self._kx, self._ky
        best: Projection | None = None
        best_d2 = math.inf
        start = 0
        if min_dist_m is not None:
            start = max(0, bisect_right(self.cum, min_dist_m) - 1)
        for i in range(start, n - 1):
            if max_dist_m is not None and self.cum[i] > max_dist_m:
                break
            ax, ay = self.lons[i] * kx, self.lats[i] * ky
            bx, by = self.lons[i + 1] * kx, self.lats[i + 1] * ky
            px, py = lon * kx, lat * ky
            dx, dy = bx - ax, by - ay
            seg2 = dx * dx + dy * dy
            t_min = 0.0
            if min_dist_m is not None and i == start and self.cum[i + 1] > self.cum[i]:
                t_min = max(0.0, min(1.0, (min_dist_m - self.cum[i]) / (self.cum[i + 1] - self.cum[i])))
            t = 0.0 if seg2 == 0 else max(t_min, min(1.0, ((px - ax) * dx + (py - ay) * dy) / seg2))
            qx, qy = ax + t * dx, ay + t * dy
            d2 = (px - qx) ** 2 + (py - qy) ** 2
            if d2 < best_d2:
                along = self.cum[i] + t * (self.cum[i + 1] - self.cum[i])
                best_d2 = d2
                best = Projection(along, math.sqrt(d2), i, qy / ky, qx / kx)
        return best

    def point_at(self, dist_m: float) -> tuple[float, float, float]:
        """Point (lat, lon, cap) à une distance curviligne donnée."""
        n = len(self.lats)
        if n == 1:
            return self.lats[0], self.lons[0], 0.0
        d = max(0.0, min(dist_m, self.length_m))
        i = max(0, min(n - 2, bisect_right(self.cum, d) - 1))
        seg = self.cum[i + 1] - self.cum[i]
        t = 0.0 if seg == 0 else (d - self.cum[i]) / seg
        lat = self.lats[i] + t * (self.lats[i + 1] - self.lats[i])
        lon = self.lons[i] + t * (self.lons[i + 1] - self.lons[i])
        return lat, lon, bearing_deg(self.lats[i], self.lons[i], self.lats[i + 1], self.lons[i + 1])


def simplify(lats: list[float], lons: list[float], tolerance_m: float = 1.0) -> tuple[list[float], list[float]]:
    """Douglas-Peucker (itératif) : retire les points à moins de `tolerance_m` de la ligne simplifiée.

    À 1 m, la géométrie est visuellement identique et la longueur quasi inchangée, mais les tracés
    denses (un point tous les 2–4 m en ligne droite) s'allègent fortement.
    """
    n = len(lats)
    if n < 3:
        return list(lats), list(lons)
    lat0 = math.radians(sum(lats) / n)
    ky = math.pi / 180 * EARTH_RADIUS_M
    kx = ky * math.cos(lat0)
    xs = [lo * kx for lo in lons]
    ys = [la * ky for la in lats]
    keep = [False] * n
    keep[0] = keep[-1] = True
    stack = [(0, n - 1)]
    while stack:
        i, j = stack.pop()
        dx, dy = xs[j] - xs[i], ys[j] - ys[i]
        seg2 = dx * dx + dy * dy
        best, idx = -1.0, -1
        for k in range(i + 1, j):
            if seg2 == 0:
                d = math.hypot(xs[k] - xs[i], ys[k] - ys[i])
            else:
                t = max(0.0, min(1.0, ((xs[k] - xs[i]) * dx + (ys[k] - ys[i]) * dy) / seg2))
                d = math.hypot(xs[k] - xs[i] - t * dx, ys[k] - ys[i] - t * dy)
            if d > best:
                best, idx = d, k
        if best > tolerance_m:
            keep[idx] = True
            stack.append((i, idx))
            stack.append((idx, j))
    return [la for la, k in zip(lats, keep) if k], [lo for lo, k in zip(lons, keep) if k]
