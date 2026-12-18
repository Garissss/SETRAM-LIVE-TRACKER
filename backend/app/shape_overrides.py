"""Corrections de tracés officiels manifestement erronés, calquées sur les plans de ligne SETRAM.

Fichier : app/data/shape_overrides.json (généré par scripts/build_shape_overrides.py, qui documente
chaque correction et sa source). Une correction ne s'applique que si le tracé publié contient encore
le segment erroné qu'elle vise : dès que la SETRAM corrige son shapes.txt, le tracé officiel reprend
la main sans intervention.
"""

from __future__ import annotations

import json
import logging
from pathlib import Path

from .geo import Polyline, haversine_m

log = logging.getLogger(__name__)

DEFAULT_OVERRIDES = Path(__file__).parent / "data" / "shape_overrides.json"
MATCH_M = 5.0


def _has_segment(shape: Polyline, a: list[float], b: list[float]) -> bool:
    pts = list(zip(shape.lats, shape.lons))
    return any(
        haversine_m(p[0], p[1], a[0], a[1]) <= MATCH_M and haversine_m(q[0], q[1], b[0], b[1]) <= MATCH_M
        for p, q in zip(pts, pts[1:])
    )


def apply_shape_overrides(shapes: dict[str, Polyline], path: Path | None = DEFAULT_OVERRIDES) -> list[str]:
    """Remplace en place les tracés corrigés ; renvoie les shape_id effectivement remplacés."""
    if path is None or not path.exists():
        return []
    try:
        data = json.loads(path.read_text())
    except (OSError, ValueError):
        log.warning("Corrections de tracés illisibles", extra={"path": str(path)})
        return []
    done = []
    for sid, ov in data.get("shapes", {}).items():
        shape = shapes.get(sid)
        pts = ov.get("points") or []
        if shape is None or len(pts) < 2:
            continue
        a, b = ov["faulty_segment"]
        if not _has_segment(shape, a, b):
            log.info("Tracé officiel déjà corrigé à la source : correction locale ignorée", extra={"shape_id": sid})
            continue
        shapes[sid] = Polyline([float(p[0]) for p in pts], [float(p[1]) for p in pts])
        done.append(sid)
        log.info("Tracé officiel corrigé d'après le plan de ligne", extra={"shape_id": sid, "source": ov.get("source")})
    return done
