"""Extrait les voies de tram du Mans (OpenStreetMap) et les enregistre dans app/data/osm_tram_tracks.json.

Pourquoi : les tracés (shapes.txt) publiés par la SETRAM pour T1 et T2 relient les stations en ligne
droite (segments jusqu'à 700 m) ; sur la carte, les rames « traversent » les immeubles. Le backend
recale ces tracés sur les vraies voies grâce à ce fichier (voir app/tracks.py).

Source : tuiles vectorielles OpenFreeMap (schéma OpenMapTiles, couche transportation,
class=transit / subclass=tram), zoom 14 : précision ~0,5 m. À relancer seulement si le réseau de
tram change (prolongement, nouvelle branche) :

    pip install mapbox-vector-tile
    python scripts/build_tram_tracks.py

Données © contributeurs OpenStreetMap, licence ODbL.
"""

from __future__ import annotations

import json
import math
import sys
from pathlib import Path

import httpx
import mapbox_vector_tile

TILEJSON = "https://tiles.openfreemap.org/planet"
# Emprise des stations de tram (+ marge pour le dépôt et les terminus)
BBOX = (47.945, 0.140, 48.030, 0.245)  # sud, ouest, nord, est
Z = 14
OUT = Path(__file__).resolve().parents[1] / "app" / "data" / "osm_tram_tracks.json"


def tile_xy(lat: float, lon: float, z: int) -> tuple[int, int]:
    n = 2**z
    x = int((lon + 180) / 360 * n)
    y = int((1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n)
    return x, y


def to_lonlat(tx: int, ty: int, px: float, py: float, extent: int) -> tuple[float, float]:
    n = 2**Z
    lon = (tx + px / extent) / n * 360 - 180
    lat = math.degrees(math.atan(math.sinh(math.pi * (1 - 2 * (ty + py / extent) / n))))
    return round(lon, 7), round(lat, 7)


def main() -> int:
    client = httpx.Client(timeout=30, headers={"User-Agent": "setram-live-tracker/1.1"})
    url = client.get(TILEJSON).json()["tiles"][0]
    s, w, n, e = BBOX
    x0, y1 = tile_xy(s, w, Z)
    x1, y0 = tile_xy(n, e, Z)
    lines: list[list[tuple[float, float]]] = []
    for tx in range(x0, x1 + 1):
        for ty in range(y0, y1 + 1):
            resp = client.get(url.format(z=Z, x=tx, y=ty))
            if resp.status_code == 204 or not resp.content:
                continue
            resp.raise_for_status()
            layer = mapbox_vector_tile.decode(resp.content, default_options={"y_coord_down": True}).get("transportation")
            if not layer:
                continue
            ext = layer["extent"]
            for f in layer["features"]:
                p = f["properties"]
                if p.get("class") != "transit" or p.get("subclass") != "tram":
                    continue
                g = f["geometry"]
                parts = [g["coordinates"]] if g["type"] == "LineString" else g["coordinates"] if g["type"] == "MultiLineString" else []
                for part in parts:
                    # Tunnels inclus (passages souterrains du réseau). On garde la zone tampon : les morceaux de tuiles voisines se chevauchent et seront raccordés
                    pts = [to_lonlat(tx, ty, px, py, ext) for px, py in part]
                    if len(pts) >= 2:
                        lines.append(pts)
    data = {
        "source": "OpenStreetMap via tuiles OpenFreeMap (OpenMapTiles transportation, transit/tram), z14",
        "license": "ODbL — © contributeurs OpenStreetMap",
        "bbox": BBOX,
        "lines": lines,
    }
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(data, separators=(",", ":")))
    print(f"{len(lines)} tronçons, {sum(map(len, lines))} points → {OUT} ({OUT.stat().st_size // 1024} Ko)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
