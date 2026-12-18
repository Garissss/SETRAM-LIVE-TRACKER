import time

import pytest

ORIGIN = "https://tracker.example.org"


def test_health(client):
    h = client.get("/api/health").json()
    assert h["status"] == "ok"
    assert h["static"]["routes"] == 2
    assert h["feeds"]["vehicle_positions"]["age_s"] is not None
    assert h["vehicles"] == 1


def test_routes_and_shape(client):
    routes = client.get("/api/routes").json()
    assert [r["short_name"] for r in routes] == ["T1", "5"]  # tram d'abord
    t1 = routes[0]
    assert t1["color"] == "#C4161C" and t1["mode"] == "tram"
    shape = client.get("/api/routes/T1/shape").json()
    kinds = [f["properties"]["kind"] for f in shape["features"]]
    assert "shape" in kinds and "direction" in kinds
    line = next(f for f in shape["features"] if f["properties"]["kind"] == "shape")
    coords = line["geometry"]["coordinates"]
    assert line["geometry"]["type"] == "LineString" and coords[0] == [0.17, 48.0] and coords[-1] == [0.1968, 48.0]
    assert client.get("/api/routes/T1/shape").content == client.get("/api/routes/T1/shape").content  # réponse en cache
    assert client.get("/api/routes/NOPE/shape").status_code == 404
    assert len(client.get("/api/network").json()["features"]) == 4


def test_vehicles_and_filter(client):
    data = client.get("/api/vehicles").json()
    assert data["degraded"] is False
    (v,) = data["vehicles"]
    assert v["vehicle_id"] == "TRAM-01" and v["short_name"] == "T1"
    assert v["speed_kmh"] == pytest.approx(21.6)  # 6 m/s
    assert v["state"] == "EN_MOUVEMENT"
    assert v["bearing"] == pytest.approx(90, abs=2)
    assert v["delay_s"] == pytest.approx(120, abs=5)
    assert v["delay_class"] == "leger_retard"
    assert v["delay_source"] == "realtime"
    assert v["vehicle_type"] == "tramway" and v["wheelchair"] is True
    assert client.get("/api/vehicles?routes=B5").json()["vehicles"] == []
    assert len(client.get("/api/vehicles?routes=T1,B5").json()["vehicles"]) == 1


def test_vehicle_detail(client):
    d = client.get("/api/vehicles/TRAM-01").json()
    assert d["next_stops"], d
    assert len(d["next_stops"]) <= 5
    first = d["next_stops"][0]
    assert first["stop_id"] == "S2"  # parti il y a 150 s avec 120 s de retard : entre S1 et S2
    assert first["estimated"] - first["scheduled"] == pytest.approx(120, abs=40)
    assert d["terminus"] == "Est"
    assert client.get("/api/vehicles/INCONNU").status_code == 404


def test_out_of_bbox_vehicle_filtered(make_client, source):
    source.extra = [("FAR", 45.0, 5.0), ("NEAR", 48.0, 0.2)]
    c = make_client()
    ids = {v["vehicle_id"] for v in c.get("/api/vehicles").json()["vehicles"]}
    assert "FAR" not in ids and "NEAR" in ids


def test_departures_live_ghost_cancelled(client):
    dep = client.get("/api/stops/S3/departures").json()
    by_trip = {d["trip_id"]: d for d in dep["departures"]}
    assert by_trip["T1_LIVE"]["gps"] == "live"
    assert by_trip["T1_LIVE"]["delay_label"] == "+2 min"
    assert by_trip["T1_LIVE"]["realtime"] is not None
    assert by_trip["T1_GHOST"]["gps"] == "ghost"
    assert by_trip["T1_CANCEL"]["gps"] == "cancelled"
    assert by_trip["T1_CANCEL"]["delay_label"] == "Supprimée"
    assert by_trip["T1_NEXT"]["gps"] == "theoretical"
    assert by_trip["T1_NEXT"]["estimated"] == by_trip["T1_NEXT"]["scheduled"]
    assert dep["groups"][0]["short_name"] == "T1"
    # terminus exclu : pas de montée possible à S5
    assert all(d["stop_id"] != "S5" for d in client.get("/api/stops/S5/departures").json()["departures"])
    assert client.get("/api/stops/ZZZ/departures").status_code == 404


def test_ghost_endpoint(client):
    ghosts = {g["trip_id"]: g for g in client.get("/api/trips/ghosts").json()}
    assert ghosts["T1_GHOST"]["reason"] == "no_gps"
    assert "T1_LIVE" not in ghosts


def test_stops_bbox_search_nearby(client):
    stops = client.get("/api/stops", params={"bbox": "0.16,47.99,0.20,48.01"}).json()
    assert {s["stop_id"] for s in stops} >= {"S1", "S3", "B1"}
    s3 = next(s for s in stops if s["stop_id"] == "S3")
    assert s3["wheelchair"] is True and s3["routes"] == ["T1"]
    assert client.get("/api/stops", params={"bbox": "abc"}).status_code == 422
    assert client.get("/api/stops", params={"bbox": "1,1,0,0"}).status_code == 422
    res = client.get("/api/stops/search", params={"q": "centre"}).json()
    assert {r["stop_id"] for r in res} == {"S3", "S3B"}
    assert client.get("/api/stops/search", params={"q": "gambétta"}).json()[0]["stop_id"] == "S4"
    near = client.get("/api/stops/nearby", params={"lat": 48.0, "lon": 0.1834}).json()
    assert near[0]["stop_id"] == "S3" and near[0]["distance_m"] == 0


def test_transfer_check(make_client, source):
    c = make_client()
    res = c.get("/api/transfers/check", params={"from_trip_id": "T1_LIVE", "to_stop_id": "S3B", "to_route_id": "B5"}).json()
    # T1_LIVE arrive à S3 vers +170 s ; marche 60 s ; B5_A part de S3B à +380 s → assurée
    assert res["status"] == "assuree", res
    assert res["from"]["alight_stop_id"] == "S3"
    assert res["to"]["trip_id"] == "B5_A"
    assert res["margin_s"] > 120


def test_transfer_missed_proposes_next(make_client, source):
    source.live_delay_s = 600  # le tram a 10 min de retard
    c = make_client()
    res = c.get("/api/transfers/check", params={"from_trip_id": "T1_LIVE", "to_stop_id": "S3B", "to_route_id": "B5"}).json()
    assert res["status"] == "ratee", res
    assert res["alternative"]["trip_id"] == "B5_B"


def test_alerts(client):
    alerts = client.get("/api/alerts").json()
    assert [a["header"] for a in alerts] == ["Travaux"]  # alerte expirée filtrée, traduction FR
    assert client.get("/api/alerts?routes=T1").json() == []
    assert len(client.get("/api/alerts?routes=B5").json()) == 1


def test_degraded_mode_falls_back_to_theoretical(client, source):
    engine = client.app.state.engine
    source.fail = True
    # Flux coupé depuis plus de 2 minutes
    for k in ("vehicle_positions", "trip_updates"):
        engine.status[k].last_ok = time.time() - 200
    import asyncio

    asyncio.run(engine.refresh_realtime(force=True))
    h = client.get("/api/health").json()
    assert h["degraded"] is True and h["status"] == "degraded"
    assert h["feeds"]["vehicle_positions"]["last_error"].startswith("ConnectionError")
    v = client.get("/api/vehicles").json()
    assert v["degraded"] is True
    assert all(x["stale"] for x in v["vehicles"])  # dernière donnée valide conservée, signalée
    dep = client.get("/api/stops/S3/departures").json()
    assert dep["degraded"] is True
    assert all(d["gps"] in ("theoretical", "cancelled") for d in dep["departures"])
    assert all(d["source"] == "theoretical" for d in dep["departures"])


def test_startup_without_any_feed(make_client, source):
    source.fail = True
    c = make_client()
    assert c.get("/api/health").json()["status"] == "error"
    assert c.get("/api/routes").status_code == 503


def test_cache_prevents_hammering_upstream(make_client, source):
    c = make_client(cache_ttl_s=60)
    engine = c.app.state.engine
    import asyncio

    calls = source.calls
    asyncio.run(engine.refresh_realtime())
    assert source.calls == calls  # cache chaud : aucun appel externe


# ------------------------------------------------------------------ sécurité
def test_security_headers(client):
    r = client.get("/api/routes")
    assert r.headers["x-content-type-options"] == "nosniff"
    assert r.headers["x-frame-options"] == "DENY"
    assert "max-age" in r.headers["strict-transport-security"]
    assert "default-src 'none'" in r.headers["content-security-policy"]


def test_cors_strict(client):
    ok = client.get("/api/routes", headers={"Origin": ORIGIN})
    assert ok.headers.get("access-control-allow-origin") == ORIGIN
    bad = client.get("/api/routes", headers={"Origin": "https://evil.example.com"})
    assert "access-control-allow-origin" not in bad.headers
    pre = client.options("/api/routes", headers={"Origin": ORIGIN, "Access-Control-Request-Method": "DELETE"})
    assert pre.status_code == 400


def test_rate_limit(make_client):
    c = make_client(rate_limit="5/minute")
    codes = [c.get("/api/routes").status_code for _ in range(7)]
    assert codes[:5] == [200] * 5 and codes[-1] == 429
    assert c.get("/api/health").status_code == 200  # supervision exemptée


def test_access_token(make_client):
    c = make_client(api_access_token="s3cret")
    assert c.get("/api/routes").status_code == 401
    assert c.get("/api/routes", headers={"Authorization": "Bearer s3cret"}).status_code == 200
    assert c.get("/api/routes?token=s3cret").status_code == 200
    assert c.get("/api/routes", headers={"Authorization": "Bearer nope"}).status_code == 401
    assert c.get("/api/health").status_code == 200


@pytest.mark.parametrize(
    "url",
    [
        "/api/vehicles?routes=T1';DROP TABLE stops;--",
        "/api/stops/S3'%20OR%201=1/departures",
        "/api/transfers/check?from_trip_id=x&to_stop_id=<script>&to_route_id=B5",
        "/api/stops/search?q=" + "a" * 200,
        "/api/stops/nearby?lat=200&lon=0",
    ],
)
def test_input_validation(client, url):
    assert client.get(url).status_code in (404, 422)
    assert client.get("/api/health").json()["static"]["stops"] == 9  # base intacte


def test_websocket_live(client):
    with client.websocket_connect("/ws/live?routes=T1", headers={"Origin": ORIGIN}) as ws:
        msg = ws.receive_json()
        assert msg["type"] == "vehicles" and len(msg["vehicles"]) == 1
        ws.send_json({"routes": ["B5"]})
        assert ws.receive_json()["vehicles"] == []


def test_websocket_rejects_foreign_origin(client):
    from starlette.websockets import WebSocketDisconnect

    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect("/ws/live", headers={"Origin": "https://evil.example.com"}) as ws:
            ws.receive_json()


def test_tunnel_origin_pattern(make_client):
    """Partage via un tunnel Cloudflare gratuit : adresse aléatoire acceptée par motif, rien d'autre."""
    from starlette.websockets import WebSocketDisconnect

    c = make_client(cors_origin_regex=r"https://[a-z0-9-]+\.trycloudflare\.com")
    tunnel = "https://jolie-carte-du-mans.trycloudflare.com"
    assert c.get("/api/routes", headers={"Origin": tunnel}).headers.get("access-control-allow-origin") == tunnel
    with c.websocket_connect("/ws/live", headers={"Origin": tunnel}) as ws:
        assert ws.receive_json()["type"] == "vehicles"
    for bad in ("https://evil.trycloudflare.com.evil.example", "https://evil.example.com"):
        assert "access-control-allow-origin" not in c.get("/api/routes", headers={"Origin": bad}).headers
        with pytest.raises(WebSocketDisconnect):
            with c.websocket_connect("/ws/live", headers={"Origin": bad}) as ws:
                ws.receive_json()


def test_mobile_app_origin_allowed(client):
    """L'appli Android (Capacitor, origine https://localhost) appelle l'API et le WebSocket directement."""
    app = "https://localhost"
    assert client.get("/api/routes", headers={"Origin": app}).headers.get("access-control-allow-origin") == app
    with client.websocket_connect("/ws/live", headers={"Origin": app}) as ws:
        assert ws.receive_json()["type"] == "vehicles"


def test_websocket_limit_per_ip_is_configurable(make_client):
    from starlette.websockets import WebSocketDisconnect

    c = make_client(ws_max_per_ip=1)
    with c.websocket_connect("/ws/live", headers={"Origin": ORIGIN}) as ws1:
        assert ws1.receive_json()["type"] == "vehicles"
        with pytest.raises(WebSocketDisconnect):
            with c.websocket_connect("/ws/live", headers={"Origin": ORIGIN}) as ws2:
                ws2.receive_json()


def test_websocket_requires_token(make_client):
    from starlette.websockets import WebSocketDisconnect

    c = make_client(api_access_token="s3cret")
    with pytest.raises(WebSocketDisconnect):
        with c.websocket_connect("/ws/live") as ws:
            ws.receive_json()
    with c.websocket_connect("/ws/live?token=s3cret") as ws:
        assert ws.receive_json()["type"] == "vehicles"


def test_no_client_ip_or_position_in_logs(client, caplog):
    caplog.set_level("DEBUG")
    client.get("/api/stops/nearby", params={"lat": 48.0012345, "lon": 0.1834567})
    assert "48.0012345" not in caplog.text and "testclient" not in caplog.text


def test_static_reimport_is_idempotent(client, source):
    import asyncio

    engine = client.app.state.engine
    assert asyncio.run(engine.refresh_static()) is False  # même hash : pas de réimport
    assert asyncio.run(engine.refresh_static(force=True)) is True


def test_geocode_proxy(tmp_path, source):
    import httpx
    from fastapi.testclient import TestClient

    from app.main import create_app
    from tests.conftest import make_settings

    seen = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["q"] = request.url.params["q"]
        return httpx.Response(200, json={"features": [
            {"geometry": {"coordinates": [0.1985, 48.0072]}, "properties": {"label": "1 Place de la République 72000 Le Mans", "type": "housenumber"}},
            {"geometry": {"coordinates": [2.35, 48.85]}, "properties": {"label": "Paris", "type": "municipality"}},
        ]})

    http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    app = create_app(make_settings(tmp_path), source=source, background=False, http_client=http)
    with TestClient(app) as c:
        res = c.get("/api/geocode", params={"q": "place de la république"}).json()
        assert seen["q"] == "place de la république"
        assert [r["label"] for r in res] == ["1 Place de la République 72000 Le Mans"]  # hors zone filtré
        assert c.get("/api/geocode", params={"q": "ab"}).status_code == 422
