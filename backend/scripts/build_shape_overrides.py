"""Corrige les tracés officiels manifestement faux, en les calquant sur le plan de ligne officiel SETRAM.

Résultat : app/data/shape_overrides.json, appliqué au chargement du GTFS (app/shape_overrides.py)
uniquement tant que le tracé publié contient encore le segment erroné : si la SETRAM corrige son
shapes.txt, la correction locale cesse d'elle-même de s'appliquer.

Ligne 161 (shapes 1610007 et 1610008, Foresterie ↔ École Louise Labé)
---------------------------------------------------------------------
Le shapes.txt relie École Louise Labé à Désiré Bourneville par une ligne droite de 983 m à travers
le quartier du Cadran, et fait passer l'aller par le Bd du Général Patton et le nord de la Rue de
Saint-Aubin. Le plan de ligne officiel (« Plan-ligne-161.pdf », SETRAM) montre un itinéraire unique
dans les deux sens : Av. Henri-Pierre Klotz → traversée du Bd du Général Patton → Rue de Degré →
Rue de Saint-Aubin (par le sud) → École Louise Labé, puis la boucle Claude Bernard / Xavier Bichat /
Désiré Bourneville au retour. On conserve le tracé officiel là où il suit déjà le plan (ouest de la
ligne, boucle) et on reconstruit le reste sur les rues OpenStreetMap en passant par les points de
passage relevés sur le plan.

    pip install mapbox-vector-tile
    python scripts/build_shape_overrides.py [chemin/vers/gtfs.zip]

Données routières © contributeurs OpenStreetMap (ODbL), via les tuiles OpenFreeMap.
"""

from __future__ import annotations

import csv
import io
import json
import math
import sys
import zipfile
from pathlib import Path

import httpx
import mapbox_vector_tile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from app.config import Settings  # noqa: E402
from app.geo import haversine_m, simplify  # noqa: E402
from app.tracks import TrackGraph  # noqa: E402

OUT = ROOT / "app" / "data" / "shape_overrides.json"
TILEJSON = "https://tiles.openfreemap.org/planet"
Z = 14
# Voies empruntables par un bus (pas de chemins, voies ferrées, ni voies rapides dénivelées qu'on croise)
BUS_CLASSES = {"primary", "secondary", "tertiary", "minor", "service", "busway"}

LatLon = tuple[float, float]

CORRECTIONS = [
    {
        "route": "161",
        "shape_ids": ["1610007", "1610008"],
        "source": "Plan de ligne officiel SETRAM 161 (Foresterie ↔ École Louise Labé)",
        # Segment erroné du shapes.txt officiel (École Louise Labé → Désiré Bourneville en ligne droite)
        "faulty_segment": [(48.02085876, 0.18005601), (48.02061462, 0.166844)],
        # Le tracé officiel est conservé jusqu'à ce point (Av. Henri-Pierre Klotz, avant le Bd Patton)…
        "keep_until": (48.01939774, 0.170287),
        # … puis suit les rues du plan : aller jusqu'au terminus, et retour jusqu'à la boucle
        "via": [
            (48.01875, 0.17300),  # Av. Henri-Pierre Klotz, après le Bd du Général Patton
            (48.01620, 0.17950),  # Rue de Degré
            (48.01530, 0.18530),  # Rue de Saint-Aubin, juste après l'angle avec la Rue de Degré
            (48.01850, 0.18330),  # Rue de Saint-Aubin
            (48.020819, 0.18),  # arrêt École Louise Labé (terminus)
            (48.01850, 0.18330),
            (48.01530, 0.18530),
            (48.01620, 0.17950),
            (48.01875, 0.17300),
            (48.01938, 0.16800),  # Av. Henri-Pierre Klotz
            (48.02070, 0.16113),  # giratoire, sortie nord
            (48.02116, 0.16110),  # carrefour Rue Claude Bernard (bifurcation du plan)
            (48.02122, 0.16290),  # Rue Claude Bernard
            (48.02065, 0.16320),  # Rue Xavier Bichat (entrée de la boucle par le sud)
        ],
        # … et reprend le tracé officiel ici (Désiré Bourneville, boucle)
        "resume_from": (48.02061462, 0.166844),
    }
]


def read_shapes(zip_path: Path, wanted: set[str]) -> dict[str, list[LatLon]]:
    with zipfile.ZipFile(zip_path) as z:
        rows = [r for r in csv.DictReader(io.TextIOWrapper(z.open("shapes.txt"), "utf-8-sig")) if r["shape_id"] in wanted]
    out: dict[str, list[tuple[int, LatLon]]] = {}
    for r in rows:
        out.setdefault(r["shape_id"], []).append((int(r["shape_pt_sequence"]), (float(r["shape_pt_lat"]), float(r["shape_pt_lon"]))))
    return {k: [p for _, p in sorted(v)] for k, v in out.items()}


def tile_xy(lat: float, lon: float) -> tuple[int, int]:
    n = 2**Z
    return int((lon + 180) / 360 * n), int((1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n)


def fetch_roads(client: httpx.Client, pts: list[LatLon], margin: float = 0.004) -> list[list[tuple[float, float]]]:
    url = client.get(TILEJSON).json()["tiles"][0]
    s, n = min(p[0] for p in pts) - margin, max(p[0] for p in pts) + margin
    w, e = min(p[1] for p in pts) - margin, max(p[1] for p in pts) + margin
    x0, y1 = tile_xy(s, w)
    x1, y0 = tile_xy(n, e)
    lines = []
    for tx in range(x0, x1 + 1):
        for ty in range(y0, y1 + 1):
            resp = client.get(url.format(z=Z, x=tx, y=ty))
            resp.raise_for_status()
            layer = mapbox_vector_tile.decode(resp.content, default_options={"y_coord_down": True}).get("transportation")
            if not layer:
                continue
            ext, k = layer["extent"], 2**Z
            for f in layer["features"]:
                if f["properties"].get("class") not in BUS_CLASSES:
                    continue
                g = f["geometry"]
                parts = [g["coordinates"]] if g["type"] == "LineString" else g["coordinates"] if g["type"] == "MultiLineString" else []
                for part in parts:
                    ln = [
                        ((tx + px / ext) / k * 360 - 180, math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * (ty + py / ext) / k)))))
                        for px, py in part
                    ]
                    if len(ln) >= 2:
                        lines.append(ln)
    return lines


def snap(graph: TrackGraph, p: LatLon, max_m: float = 25.0) -> LatLon:
    near = graph._near(p[0], p[1], max_m)
    if not near:
        raise SystemExit(f"point de passage {p} à plus de {max_m:.0f} m d'une rue")
    i = min(near, key=lambda k: haversine_m(graph.lat[k], graph.lon[k], *p))
    return graph.lat[i], graph.lon[i]


def nearest_index(shape: list[LatLon], p: LatLon, max_m: float = 5.0) -> int:
    d, i = min((haversine_m(q[0], q[1], p[0], p[1]), i) for i, q in enumerate(shape))
    if d > max_m:
        raise SystemExit(f"point {p} introuvable sur le tracé officiel (le plus proche à {d:.0f} m)")
    return i


def main() -> int:
    client = httpx.Client(timeout=60, follow_redirects=True, headers={"User-Agent": "setram-live-tracker/1.1"})
    if len(sys.argv) > 1:
        zip_path = Path(sys.argv[1])
    else:
        zip_path = Path("/tmp/setram-gtfs.zip")
        zip_path.write_bytes(client.get(Settings().gtfs_static_url).content)
    result = {
        "license": "Rues : ODbL — © contributeurs OpenStreetMap ; itinéraire : plans de ligne officiels SETRAM",
        "generated_by": "scripts/build_shape_overrides.py",
        "shapes": {},
    }
    for c in CORRECTIONS:
        shapes = read_shapes(zip_path, set(c["shape_ids"]))
        roads = fetch_roads(client, [c["keep_until"], *c["via"], c["resume_from"]])
        graph = TrackGraph(roads)
        # Chaque point de passage est posé sur la rue la plus proche (sinon le tracé fait un crochet vers lui)
        via = [snap(graph, p) for p in c["via"]]
        routed = graph.route_through([c["keep_until"], *via, c["resume_from"]])
        if routed is None or routed[1] != len(c["via"]) + 1:
            raise SystemExit(f"ligne {c['route']} : itinéraire du plan non trouvé sur les rues OSM ({routed and routed[1]})")
        mid = list(zip(routed[0].lats, routed[0].lons))
        for sid in c["shape_ids"]:
            official = shapes[sid]
            a, b = c["faulty_segment"]
            if not any(
                haversine_m(*p, *a) < 5 and haversine_m(*q, *b) < 5 for p, q in zip(official, official[1:])
            ):
                print(f"{sid} : segment erroné absent du tracé officiel, rien à corriger")
                continue
            i = nearest_index(official, c["keep_until"])
            j = nearest_index(official, c["resume_from"])
            pts = official[: i + 1] + mid[1:-1] + official[j:]
            lats, lons = simplify([p[0] for p in pts], [p[1] for p in pts], 1.0)
            longest = max(haversine_m(lats[k], lons[k], lats[k + 1], lons[k + 1]) for k in range(len(lats) - 1))
            length = sum(haversine_m(lats[k], lons[k], lats[k + 1], lons[k + 1]) for k in range(len(lats) - 1))
            result["shapes"][sid] = {
                "route": c["route"],
                "source": c["source"],
                "faulty_segment": [list(a), list(b)],
                "points": [[round(la, 7), round(lo, 7)] for la, lo in zip(lats, lons)],
            }
            print(f"{sid} : {len(official)} → {len(lats)} points, {length:.0f} m, plus long segment {longest:.0f} m")
    OUT.write_text(json.dumps(result, ensure_ascii=False, separators=(",", ":")))
    print(f"→ {OUT} ({OUT.stat().st_size // 1024} Ko)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
