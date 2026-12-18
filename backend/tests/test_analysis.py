import math

import pytest

from app import analysis as an
from app.geo import Polyline, bearing_deg, haversine_m


def test_haversine_known_distance():
    # Le Mans (gare) → Paris (Notre-Dame) ≈ 185 km
    d = haversine_m(47.9953, 0.1925, 48.8530, 2.3499)
    assert 180_000 < d < 190_000
    assert haversine_m(48.0, 0.2, 48.0, 0.2) == 0


def test_bearing():
    assert bearing_deg(48.0, 0.2, 48.1, 0.2) == pytest.approx(0, abs=0.5)
    assert bearing_deg(48.0, 0.2, 48.0, 0.3) == pytest.approx(90, abs=0.5)


def test_polyline_projection_and_point_at():
    line = Polyline([48.0, 48.0, 48.01], [0.17, 0.18, 0.18])
    assert line.length_m == pytest.approx(744 + 1112, rel=0.01)
    p = line.project(48.0003, 0.175)  # ~33 m au nord du premier segment
    assert p.offset_m == pytest.approx(33, abs=2)
    assert p.dist_along_m == pytest.approx(372, rel=0.02)
    lat, lon, brg = line.point_at(p.dist_along_m)
    assert lat == pytest.approx(48.0, abs=1e-6) and lon == pytest.approx(0.175, abs=1e-4)
    assert brg == pytest.approx(90, abs=1)
    # fenêtre de recherche : ne revient pas en arrière
    p2 = line.project(48.0, 0.171, min_dist_m=500)
    assert p2.dist_along_m >= 500


def test_speed_from_field_and_haversine():
    tr = an.VehicleTrack()
    assert tr.add_fix(an.Fix(0, 48.0, 0.2, 36.0)) == 36.0  # champ speed déjà converti en km/h
    tr2 = an.VehicleTrack()
    tr2.add_fix(an.Fix(0, 48.0, 0.2, None))
    v = tr2.add_fix(an.Fix(15, 48.0, 0.2 + 100 / (111_320 * math.cos(math.radians(48))), None))
    assert v == pytest.approx(24.0, rel=0.02)  # 100 m en 15 s


def test_speed_smoothing_and_gps_jump_rejected():
    tr = an.VehicleTrack()
    for t, kmh in [(0, 10), (15, 20), (30, 30), (45, 40)]:
        tr.add_fix(an.Fix(t, 48.0, 0.2, kmh))
    assert tr.smoothed_kmh == pytest.approx(30)  # moyenne des 3 derniers
    tr2 = an.VehicleTrack()
    tr2.add_fix(an.Fix(0, 48.0, 0.2, None))
    assert tr2.add_fix(an.Fix(10, 48.05, 0.2, None)) is None  # 5,5 km en 10 s : saut GPS
    assert tr2.add_fix(an.Fix(10, 48.05, 0.2, None)) is None  # horodatage dupliqué


@pytest.mark.parametrize(
    "speed,near,slow_since,now,expected",
    [
        (25, None, None, 100, an.VehicleState.EN_MOUVEMENT),
        (2, 20, 0, 100, an.VehicleState.ARRET_COMMERCIAL),
        (2, 300, 50, 100, an.VehicleState.RALENTI),
        (2, 300, 0, 100, an.VehicleState.IMMOBILISE_TRAFIC),
        (None, None, None, 0, an.VehicleState.INCONNU),
    ],
)
def test_classify_state(speed, near, slow_since, now, expected):
    assert an.classify_state(speed, near, slow_since, now) == expected


@pytest.mark.parametrize(
    "delay,expected",
    [
        (-31, an.DelayClass.AVANCE),
        (-30, an.DelayClass.A_L_HEURE),
        (90, an.DelayClass.A_L_HEURE),
        (91, an.DelayClass.LEGER_RETARD),
        (240, an.DelayClass.LEGER_RETARD),
        (241, an.DelayClass.RETARD),
        (None, an.DelayClass.INCONNU),
    ],
)
def test_classify_delay(delay, expected):
    assert an.classify_delay(delay) == expected


def test_immobilised_is_red():
    assert an.classify_delay(0, an.VehicleState.IMMOBILISE_TRAFIC) == an.DelayClass.RETARD


def test_format_delay():
    assert an.format_delay(10) == "À l'heure"
    assert an.format_delay(130) == "+2 min"
    assert an.format_delay(-70) == "-1 min"
    assert an.format_delay(None) == "Théorique"


def test_delay_from_position():
    dists = [0, 500, 1000]
    sched = [1000, 1100, 1200]
    # à mi-chemin entre arrêt 1 et 2 (théorique 1150) alors qu'il est 1270 : +120 s
    assert an.delay_from_position(750, dists, sched, 1270) == pytest.approx(120)
    assert an.delay_from_position(250, dists, sched, 1030) == pytest.approx(-20)


def test_hybrid_eta_prefers_official_and_stays_monotonic():
    now = 10_000
    inputs = [
        an.EtaInput(0, now + 60, now + 120, 400),
        an.EtaInput(1, now + 160, None, 900),
        an.EtaInput(2, now + 260, None, None),
    ]
    res = an.hybrid_etas(inputs, now=now, cruise_kmh=18, dwell_s=20, current_delay_s=60)
    assert res[0].source == "realtime"
    # 70 % officiel (120) + 30 % calculé (400 m à 5 m/s = 80) = 108
    assert res[0].hybrid_abs == pytest.approx(now + 108, abs=1)
    assert res[1].source == "computed"
    assert res[2].hybrid_abs == pytest.approx(now + 320)  # théorique + retard propagé
    assert [r.hybrid_abs for r in res] == sorted(r.hybrid_abs for r in res)
    assert all(r.hybrid_abs >= now for r in res)


def test_hybrid_eta_theoretical_without_data():
    res = an.hybrid_etas([an.EtaInput(0, 500, None, None)], now=100, cruise_kmh=18, dwell_s=20, current_delay_s=None)
    assert res[0].source == "theoretical" and res[0].delay_s is None


def test_transfer_status():
    assert an.transfer_status(300) == an.TransferStatus.ASSUREE
    assert an.transfer_status(60) == an.TransferStatus.TENDUE
    assert an.transfer_status(-5) == an.TransferStatus.RATEE
    assert an.transfer_status(None) == an.TransferStatus.INCONNUE
    assert an.walking_time_s(0) == 60
    assert an.walking_time_s(300) == pytest.approx(325)


def test_settings_parse_env_lists(monkeypatch):
    from app.config import Settings

    monkeypatch.setenv("CORS_ORIGINS", "https://a.example, https://b.example")
    monkeypatch.setenv("API_ACCESS_TOKEN", "")
    s = Settings(_env_file=None)
    assert s.cors_origins == ["https://a.example", "https://b.example"]
    assert s.api_access_token is None
    monkeypatch.setenv("CORS_ORIGINS", '["https://c.example"]')
    assert Settings(_env_file=None).cors_origins == ["https://c.example"]


def test_settings_default_to_official_setram_feeds(monkeypatch):
    from app.config import Settings

    monkeypatch.setenv("GTFS_STATIC_URL", "")  # variable vide dans .env : la valeur par défaut est conservée
    s = Settings(_env_file=None)
    assert s.gtfs_static_url.startswith("https://www.data.gouv.fr/")
    assert "setram-lemans-gtfs-rt-vehicle-position" in s.gtfs_rt_vehicle_positions_url
    assert s.rt_speed_unit == "kmh"


def test_parse_vehicles_speed_unit():
    from google.transit import gtfs_realtime_pb2 as rt

    from app.realtime import parse_vehicles

    feed = rt.FeedMessage()
    feed.header.gtfs_realtime_version = "2.0"
    e = feed.entity.add()
    e.id = "1"
    e.vehicle.vehicle.id = "1001"
    e.vehicle.position.latitude = 48.0
    e.vehicle.position.longitude = 0.2
    e.vehicle.position.speed = 30
    assert parse_vehicles(feed, speed_factor=1.0)[0].speed_kmh == 30  # flux SETRAM : km/h
    assert parse_vehicles(feed)[0].speed_kmh == pytest.approx(108)  # norme : m/s


def test_simplify_keeps_shape_and_length():
    from app.geo import simplify

    # Ligne droite très dense puis virage : les points alignés disparaissent, l'angle reste
    lats = [48.0] * 101 + [48.0 + 0.0001 * k for k in range(1, 51)]
    lons = [0.2 + 0.00004 * k for k in range(101)] + [0.204] * 50
    slat, slon = simplify(lats, lons, 1.0)
    assert len(slat) == 3
    assert (slat[1], slon[1]) == (48.0, 0.2 + 0.00004 * 100)
    assert Polyline(slat, slon).cum[-1] == pytest.approx(Polyline(lats, lons).cum[-1], rel=1e-6)


def test_no_invented_shape_without_official_one(scenario, tmp_path):
    """Une ligne sans tracé officiel (shapes.txt) n'est pas dessinée : aucun tracé « arrêt à arrêt » inventé."""
    import io
    import zipfile
    from zoneinfo import ZoneInfo

    from app.gtfs_static import StaticGTFS, import_zip_to_sqlite

    src = zipfile.ZipFile(io.BytesIO(scenario.gtfs_zip()))
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as out:
        for name in src.namelist():
            data = src.read(name).decode()
            if name == "shapes.txt":  # on retire le tracé officiel de la ligne B5
                data = "\n".join(l for l in data.splitlines() if not l.startswith("SH_B5"))
            out.writestr(name, data)
    db = tmp_path / "g.sqlite"
    import_zip_to_sqlite(buf.getvalue(), db)
    g = StaticGTFS.load(db, ZoneInfo("Europe/Paris"), tracks_path=None)
    assert "B5" not in g.route_shapes and "T1" in g.route_shapes
    assert all(t.shape_id is None for t in g.trips.values() if t.route_id == "B5")
    assert g.departures_at_stop  # la ligne reste exploitable (horaires, passages)
