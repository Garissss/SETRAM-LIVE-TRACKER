"""Corrections de tracés officiels erronés (ligne 161, d'après le plan de ligne SETRAM)."""

import json

from app.geo import Polyline, haversine_m
from app.shape_overrides import DEFAULT_OVERRIDES, apply_shape_overrides

FAULTY = [[48.02085876, 0.18005601], [48.02061462, 0.166844]]


def _write(tmp_path, points):
    p = tmp_path / "ov.json"
    p.write_text(json.dumps({"shapes": {"S1": {"faulty_segment": FAULTY, "points": points}}}))
    return p


def test_override_replaces_shape_with_faulty_segment(tmp_path):
    shapes = {"S1": Polyline([48.0, *[a for a, _ in FAULTY]], [0.17, *[b for _, b in FAULTY]])}
    new = [[48.0, 0.17], [48.01, 0.18], [48.02, 0.17]]
    assert apply_shape_overrides(shapes, _write(tmp_path, new)) == ["S1"]
    assert shapes["S1"].lats == [48.0, 48.01, 48.02]


def test_override_ignored_once_official_shape_is_fixed(tmp_path):
    fixed = Polyline([48.0, 48.01, 48.02], [0.17, 0.18, 0.17])
    shapes = {"S1": fixed}
    assert apply_shape_overrides(shapes, _write(tmp_path, [[48.0, 0.0], [48.1, 0.1]])) == []
    assert shapes["S1"] is fixed


def test_missing_or_disabled_overrides(tmp_path):
    shapes = {"S1": Polyline([48.0, 48.01], [0.17, 0.18])}
    assert apply_shape_overrides(shapes, None) == []
    assert apply_shape_overrides(shapes, tmp_path / "absent.json") == []


def test_bundled_line_161_follows_official_plan():
    """Ligne 161 : plus de ligne droite à travers le Cadran ; passage par Av. Klotz, Rue de Degré et Rue de Saint-Aubin."""
    data = json.loads(DEFAULT_OVERRIDES.read_text())
    assert set(data["shapes"]) == {"1610007", "1610008"}
    for ov in data["shapes"].values():
        pts = ov["points"]
        shape = Polyline([p[0] for p in pts], [p[1] for p in pts])
        segs = [haversine_m(*a, *b) for a, b in zip(pts, pts[1:])]
        assert max(segs) < 250  # le segment erroné faisait 983 m
        # Points relevés sur le plan, chacun à moins de 15 m du tracé
        for lat, lon in [
            (48.0194, 0.1690),  # Av. Henri-Pierre Klotz
            (48.0162, 0.1795),  # Rue de Degré
            (48.0150, 0.1840),  # Rue de Degré, partie est
            (48.0185, 0.1833),  # Rue de Saint-Aubin
            (48.020819, 0.18),  # École Louise Labé
            (48.022097, 0.16611),  # Xavier Bichat
            (48.020587, 0.166856),  # Désiré Bourneville
            (48.019941, 0.144406),  # Foresterie
        ]:
            assert shape.project(lat, lon).offset_m < 15, (lat, lon)
        # Plus de détour par le nord (Bd Patton / Rue Thomas Edison)
        assert max(p[0] for p in pts if p[1] > 0.169) < 48.0215
