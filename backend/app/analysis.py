"""Moteur d'analyse : vitesse, état du véhicule, retard, ETA hybride, correspondances.

Fonctions pures (sans I/O) pour être testables unitairement.
"""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field
from enum import StrEnum

from .geo import haversine_m

MOVING_THRESHOLD_KMH = 5.0
STOP_RADIUS_M = 40.0
TRAFFIC_IMMOBILE_S = 60.0
MAX_PLAUSIBLE_KMH = 110.0  # au-delà : saut GPS, point ignoré pour la vitesse

ON_TIME_EARLY_S = -30
ON_TIME_LATE_S = 90
SLIGHT_LATE_S = 240

DEFAULT_SPEED_KMH = {"tram": 20.0, "bus": 17.0}
DEFAULT_DWELL_S = {"tram": 25.0, "bus": 20.0}


class VehicleState(StrEnum):
    EN_MOUVEMENT = "EN_MOUVEMENT"
    ARRET_COMMERCIAL = "ARRET_COMMERCIAL"
    RALENTI = "RALENTI"  # lent hors arrêt depuis moins de 60 s
    IMMOBILISE_TRAFIC = "IMMOBILISE_TRAFIC"
    INCONNU = "INCONNU"


class DelayClass(StrEnum):
    AVANCE = "avance"  # bleu
    A_L_HEURE = "a_l_heure"  # vert
    LEGER_RETARD = "leger_retard"  # orange
    RETARD = "retard"  # rouge
    INCONNU = "inconnu"


class TransferStatus(StrEnum):
    ASSUREE = "assuree"
    TENDUE = "tendue"
    RATEE = "ratee"
    INCONNUE = "inconnue"


@dataclass(slots=True)
class Fix:
    ts: float
    lat: float
    lon: float
    raw_speed_kmh: float | None


@dataclass
class VehicleTrack:
    """Historique court d'un véhicule pour lisser la vitesse et détecter l'immobilisation."""

    fixes: deque[Fix] = field(default_factory=lambda: deque(maxlen=6))
    speeds: deque[float] = field(default_factory=lambda: deque(maxlen=3))
    moving_speeds: deque[float] = field(default_factory=lambda: deque(maxlen=20))
    slow_since: float | None = None
    trip_id: str | None = None

    def add_fix(self, fix: Fix) -> float | None:
        """Ajoute une position ; renvoie la vitesse instantanée (km/h) retenue, ou None."""
        prev = self.fixes[-1] if self.fixes else None
        if prev is not None and fix.ts <= prev.ts:
            return None  # horodatage identique ou incohérent : position déjà connue
        self.fixes.append(fix)
        inst = instant_speed_kmh(prev, fix)
        if inst is None:
            return None
        self.speeds.append(inst)
        if inst > MOVING_THRESHOLD_KMH:
            self.moving_speeds.append(inst)
        return inst

    @property
    def smoothed_kmh(self) -> float | None:
        if not self.speeds:
            return None
        return sum(self.speeds) / len(self.speeds)

    def cruise_kmh(self, mode: str) -> float:
        """Vitesse moyenne réelle en mouvement sur les derniers segments (fallback : défaut par mode)."""
        if len(self.moving_speeds) >= 2:
            return sum(self.moving_speeds) / len(self.moving_speeds)
        return DEFAULT_SPEED_KMH.get(mode, 17.0)


def instant_speed_kmh(prev: Fix | None, cur: Fix) -> float | None:
    """Vitesse instantanée : champ `speed` (m/s ×3.6) sinon Haversine / Δt."""
    if cur.raw_speed_kmh is not None and 0 <= cur.raw_speed_kmh <= MAX_PLAUSIBLE_KMH:
        return cur.raw_speed_kmh
    if prev is None:
        return None
    dt = cur.ts - prev.ts
    if dt <= 0:
        return None
    v = haversine_m(prev.lat, prev.lon, cur.lat, cur.lon) / dt * 3.6
    if v > MAX_PLAUSIBLE_KMH:
        return None
    return v


def classify_state(
    speed_kmh: float | None,
    near_stop_m: float | None,
    slow_since: float | None,
    now: float,
) -> VehicleState:
    if speed_kmh is None:
        return VehicleState.INCONNU
    if speed_kmh > MOVING_THRESHOLD_KMH:
        return VehicleState.EN_MOUVEMENT
    if near_stop_m is not None and near_stop_m <= STOP_RADIUS_M:
        return VehicleState.ARRET_COMMERCIAL
    if slow_since is not None and now - slow_since > TRAFFIC_IMMOBILE_S:
        return VehicleState.IMMOBILISE_TRAFIC
    return VehicleState.RALENTI


def classify_delay(delay_s: float | None, state: VehicleState | None = None) -> DelayClass:
    if state == VehicleState.IMMOBILISE_TRAFIC:
        return DelayClass.RETARD
    if delay_s is None:
        return DelayClass.INCONNU
    if delay_s < ON_TIME_EARLY_S:
        return DelayClass.AVANCE
    if delay_s <= ON_TIME_LATE_S:
        return DelayClass.A_L_HEURE
    if delay_s <= SLIGHT_LATE_S:
        return DelayClass.LEGER_RETARD
    return DelayClass.RETARD


def format_delay(delay_s: float | None) -> str:
    """Libellé court : « À l'heure », « +2 min », « -1 min »."""
    if delay_s is None:
        return "Théorique"
    if ON_TIME_EARLY_S <= delay_s <= ON_TIME_LATE_S:
        return "À l'heure"
    minutes = round(delay_s / 60)
    if minutes == 0:
        minutes = 1 if delay_s > 0 else -1
    return f"{minutes:+d} min"


def delay_from_position(
    dist_along_m: float,
    stop_dists: list[float],
    sched_times_abs: list[float],
    now: float,
) -> float | None:
    """Retard estimé à partir de la position curviligne : compare l'instant théorique où le
    véhicule devait être à cet endroit (interpolation entre arrêts) à l'instant présent."""
    n = len(stop_dists)
    if n < 2 or n != len(sched_times_abs):
        return None
    if dist_along_m <= stop_dists[0]:
        return now - sched_times_abs[0] if now > sched_times_abs[0] else None
    for i in range(n - 1):
        d0, d1 = stop_dists[i], stop_dists[i + 1]
        if d0 <= dist_along_m <= d1:
            t0, t1 = sched_times_abs[i], sched_times_abs[i + 1]
            frac = 0.0 if d1 == d0 else (dist_along_m - d0) / (d1 - d0)
            return now - (t0 + frac * (t1 - t0))
    return now - sched_times_abs[-1]


def next_stop_index(dist_along_m: float, stop_dists: list[float], tolerance_m: float = 15.0) -> int:
    """Indice du prochain arrêt non encore desservi (len(stop_dists) si terminus dépassé)."""
    for i, d in enumerate(stop_dists):
        if d > dist_along_m + tolerance_m:
            return i
    return len(stop_dists)


@dataclass(slots=True)
class EtaInput:
    stop_index: int
    sched_abs: float  # horaire théorique (epoch)
    official_abs: float | None  # estimation SETRAM (TripUpdate)
    dist_remaining_m: float | None  # distance curviligne depuis le véhicule


@dataclass(slots=True)
class EtaResult:
    stop_index: int
    sched_abs: float
    official_abs: float | None
    computed_abs: float | None
    hybrid_abs: float
    delay_s: float | None
    source: str  # "realtime" | "computed" | "theoretical"


def hybrid_etas(
    inputs: list[EtaInput],
    now: float,
    cruise_kmh: float,
    dwell_s: float,
    current_delay_s: float | None,
    immobile_for_s: float = 0.0,
    near_horizon_m: float = 1500.0,
) -> list[EtaResult]:
    """ETA hybride : croise estimation officielle, vitesse réelle et temps d'arrêt moyen.

    - ETA « maison » = maintenant + distance restante / vitesse de croisière réelle
      + temps d'arrêt moyen × arrêts intermédiaires + durée d'immobilisation en cours.
    - Avec TripUpdate : pondération 70 % officiel / 30 % maison sur l'horizon proche
      (< 1,5 km) où la mesure de vitesse est fiable, 100 % officiel au-delà.
    - Sans TripUpdate : moyenne entre « théorique + retard courant » (propagation) et ETA maison.
    - Jamais d'ETA dans le passé, et ordre des arrêts respecté.
    """
    v_ms = max(cruise_kmh, 5.0) / 3.6
    out: list[EtaResult] = []
    prev_eta = now
    for k, inp in enumerate(inputs):
        computed = None
        if inp.dist_remaining_m is not None:
            computed = now + inp.dist_remaining_m / v_ms + k * dwell_s + immobile_for_s * 0.5
        propagated = inp.sched_abs + current_delay_s if current_delay_s is not None else None

        if inp.official_abs is not None:
            if computed is not None and inp.dist_remaining_m is not None and inp.dist_remaining_m <= near_horizon_m:
                eta = 0.7 * inp.official_abs + 0.3 * computed
            else:
                eta = inp.official_abs
            source = "realtime"
        elif propagated is not None and computed is not None:
            eta = 0.5 * propagated + 0.5 * computed
            source = "computed"
        elif computed is not None:
            eta = computed
            source = "computed"
        elif propagated is not None:
            eta = propagated
            source = "computed"
        else:
            eta = inp.sched_abs
            source = "theoretical"
        eta = max(eta, prev_eta, now)
        prev_eta = eta
        delay = None if source == "theoretical" else eta - inp.sched_abs
        out.append(EtaResult(inp.stop_index, inp.sched_abs, inp.official_abs, computed, eta, delay, source))
    return out


def transfer_status(margin_s: float | None, tight_threshold_s: float = 120.0) -> TransferStatus:
    if margin_s is None:
        return TransferStatus.INCONNUE
    if margin_s < 0:
        return TransferStatus.RATEE
    if margin_s < tight_threshold_s:
        return TransferStatus.TENDUE
    return TransferStatus.ASSUREE


def walking_time_s(distance_m: float, speed_ms: float = 1.2, min_s: float = 60.0) -> float:
    """Temps de marche (1,2 m/s ≈ 4,3 km/h) avec un minimum incompressible pour changer de quai."""
    return max(min_s, distance_m * 1.3 / speed_ms)  # ×1,3 : détour du réseau piéton
