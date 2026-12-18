"""Recalage des tracés de tram sur les voies."""

import json

from app.geo import Polyline, haversine_m
from app.tracks import TrackGraph, is_coarse

# Voie en « L » : 600 m vers l'est puis 600 m vers le nord (≈ 0,00805° de longitude = 600 m à 48° N)
CORNER = (0.20805, 48.0)
EAST = [(0.2, 48.0), (0.204, 48.0), CORNER]
NORTH = [CORNER, (0.20805, 48.0027), (0.20805, 48.0054)]


def test_route_follows_track_instead_of_cutting_corner():
    # Les deux tronçons proviennent de tuiles différentes : raccord par proximité
    graph = TrackGraph([EAST, [(CORNER[0], CORNER[1] + 0.000005), *NORTH[1:]]])
    stops = [(48.0, 0.2), (48.0054, 0.20805)]
    shape, ok = graph.route_through(stops)
    assert ok == 1
    straight = haversine_m(*stops[0], *stops[1])
    assert shape.cum[-1] > straight * 1.3  # passe par l'angle (~1 200 m) et non en diagonale (~850 m)
    corner = shape.project(CORNER[1], CORNER[0])
    assert corner.offset_m < 2
    assert not is_coarse(shape)


def test_unreachable_leg_keeps_straight_segment():
    graph = TrackGraph([EAST])
    far = (48.03, 0.30)  # aucune voie à proximité
    shape, ok = graph.route_through([(48.0, 0.2), (48.0, 0.20805), far])
    assert ok == 1
    assert (shape.lats[-1], shape.lons[-1]) == far


def test_coarse_detection():
    assert is_coarse(Polyline([48.0, 48.01], [0.2, 0.2]))  # 1,1 km sans point intermédiaire
    assert not is_coarse(Polyline([48.0, 48.0005, 48.001], [0.2, 0.2, 0.2]))


def test_bundled_tracks_file_is_valid():
    from app.tracks import DEFAULT_TRACKS

    data = json.loads(DEFAULT_TRACKS.read_text())
    assert "OpenStreetMap" in data["license"]
    assert len(data["lines"]) > 50
    assert TrackGraph.load() is not None
