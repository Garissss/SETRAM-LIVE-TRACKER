"""API FastAPI « SETRAM Live Tracker »."""

from __future__ import annotations

import asyncio
import json
import logging
import re
import unicodedata
from collections import Counter
from contextlib import asynccontextmanager
from typing import Annotated, Any, Callable

import httpx

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Path, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import Response

from .config import Settings, get_settings
from .engine import Engine
from .logging_setup import setup_logging
from .realtime import FeedSource, HttpFeedSource
from .security import (
    AccessTokenMiddleware,
    RateLimitMiddleware,
    SecurityHeadersMiddleware,
    client_ip,
    extract_token,
    token_matches,
)

log = logging.getLogger("setram")

# Origines de l'appli mobile (Capacitor : Android sert l'interface depuis https://localhost, iOS depuis
# capacitor://localhost). Toujours acceptées : l'appli installée parle directement au serveur.
APP_ORIGINS = ("https://localhost", "capacitor://localhost")

ID_RE = re.compile(r"^[A-Za-z0-9_\-:.]{1,64}$")
IdParam = Annotated[str, Path(min_length=1, max_length=64, pattern=r"^[A-Za-z0-9_\-:.]+$")]


def parse_routes(value: str | None) -> set[str] | None:
    """Liste de lignes « T1,T2,5 » validée (identifiants alphanumériques, 100 max)."""
    if value is None or value.strip() == "":
        return None
    items = [v.strip() for v in value.split(",") if v.strip()]
    if len(items) > 100 or not all(ID_RE.match(i) for i in items):
        raise HTTPException(status_code=422, detail="Paramètre routes invalide")
    return set(items)


def _fold(s: str) -> str:
    return "".join(c for c in unicodedata.normalize("NFD", s.lower()) if unicodedata.category(c) != "Mn")


def get_engine(request: Request) -> Engine:
    engine: Engine | None = getattr(request.app.state, "engine", None)
    if engine is None or engine.static is None:
        raise HTTPException(status_code=503, detail="Données GTFS en cours de chargement")
    return engine


EngineDep = Annotated[Engine, Depends(get_engine)]


def build_router() -> APIRouter:
    r = APIRouter(prefix="/api")

    @r.get("/health", tags=["supervision"])
    async def health(request: Request) -> dict[str, Any]:
        engine: Engine | None = getattr(request.app.state, "engine", None)
        if engine is None:
            return {"status": "starting"}
        return engine.health()

    @r.get("/routes", tags=["réseau"])
    async def routes(engine: EngineDep) -> list[dict[str, Any]]:
        g = engine.static
        out = []
        for rt_ in sorted(g.routes.values(), key=lambda x: engine._route_sort(x.id)):
            headsigns = {str(d): h for d, h in g.route_headsigns.get(rt_.id, {}).items()}
            out.append(
                {
                    "route_id": rt_.id,
                    "short_name": rt_.short_name or rt_.id,
                    "long_name": rt_.long_name,
                    "color": rt_.color,
                    "text_color": rt_.text_color,
                    "type": rt_.type,
                    "mode": rt_.mode,
                    "directions": headsigns,
                }
            )
        return out

    @r.get("/routes/{route_id}/shape", tags=["réseau"])
    async def route_shape(route_id: IdParam, engine: EngineDep) -> dict[str, Any]:
        g = engine.static
        if route_id not in g.routes:
            raise HTTPException(404, "Ligne inconnue")
        return _cached_json(g, ("shape", route_id), lambda: _route_geojson(engine, route_id))

    @r.get("/network", tags=["réseau"])
    async def network(engine: EngineDep, routes: str | None = Query(None, max_length=2000)) -> dict[str, Any]:
        """Tous les tracés en une seule requête (mis en cache hors-ligne par la PWA)."""
        wanted = parse_routes(routes)
        g = engine.static

        def build() -> dict[str, Any]:
            features = []
            for rid in g.routes:
                if wanted is None or rid in wanted:
                    features.extend(_route_geojson(engine, rid)["features"])
            return {"type": "FeatureCollection", "features": features, "static_hash": g.meta.get("source_hash", "")[:12]}

        return _cached_json(g, ("network", tuple(sorted(wanted)) if wanted else None), build)

    @r.get("/vehicles", tags=["temps réel"])
    async def vehicles(engine: EngineDep, routes: str | None = Query(None, max_length=2000)) -> dict[str, Any]:
        return engine.live_payload(parse_routes(routes))

    @r.get("/vehicles/{vehicle_id}", tags=["temps réel"])
    async def vehicle(vehicle_id: IdParam, engine: EngineDep) -> dict[str, Any]:
        detail = engine.vehicle_detail(vehicle_id)
        if detail is None:
            raise HTTPException(404, "Véhicule inconnu ou hors service")
        return detail

    @r.get("/stops", tags=["réseau"])
    async def stops(
        engine: EngineDep,
        bbox: str = Query(..., description="min_lon,min_lat,max_lon,max_lat", max_length=100),
    ) -> list[dict[str, Any]]:
        try:
            min_lon, min_lat, max_lon, max_lat = (float(x) for x in bbox.split(","))
        except ValueError:
            raise HTTPException(422, "bbox invalide") from None
        if not (-180 <= min_lon < max_lon <= 180 and -90 <= min_lat < max_lat <= 90):
            raise HTTPException(422, "bbox invalide")
        res = engine.static.stops_in_bbox(min_lon, min_lat, max_lon, max_lat)
        if len(res) > 3000:
            raise HTTPException(422, "Zone trop large, zoomez davantage")
        return [_stop_light(engine, s) for s in res]

    @r.get("/stops/search", tags=["réseau"])
    async def search_stops(engine: EngineDep, q: str = Query(..., min_length=1, max_length=80)) -> list[dict[str, Any]]:
        needle = _fold(q.strip())
        g = engine.static
        seen_names: Counter = Counter()
        hits = []
        for s in g.stops.values():
            if s.location_type != 0:
                continue
            name = _fold(s.name)
            if needle in name:
                score = 0 if name.startswith(needle) else 1
                hits.append((score, s.name, s))
        hits.sort(key=lambda h: (h[0], h[1]))
        out = []
        for _score, name, s in hits:
            seen_names[name] += 1
            if seen_names[name] > 2:
                continue
            out.append(_stop_light(engine, s))
            if len(out) >= 20:
                break
        return out

    @r.get("/stops/nearby", tags=["réseau"])
    async def nearby(
        engine: EngineDep,
        lat: float = Query(..., ge=-90, le=90),
        lon: float = Query(..., ge=-180, le=180),
        radius: float = Query(600, ge=50, le=2000),
    ) -> list[dict[str, Any]]:
        # Position utilisée pour le calcul puis oubliée : jamais stockée ni journalisée.
        return [
            {**_stop_light(engine, s), "distance_m": round(d)}
            for d, s in engine.static.stops_near(lat, lon, radius)[:15]
            if s.location_type == 0
        ]

    @r.get("/stops/{stop_id}", tags=["réseau"])
    async def stop(stop_id: IdParam, engine: EngineDep) -> dict[str, Any]:
        s = engine.static.stops.get(stop_id)
        if s is None:
            raise HTTPException(404, "Arrêt inconnu")
        return engine.stop_dict(s)

    @r.get("/stops/{stop_id}/departures", tags=["temps réel"])
    async def departures(
        stop_id: IdParam,
        engine: EngineDep,
        horizon_min: int = Query(90, ge=5, le=240),
        limit: int = Query(40, ge=1, le=100),
    ) -> dict[str, Any]:
        res = engine.departures(stop_id, horizon_s=horizon_min * 60, limit=limit)
        if res is None:
            raise HTTPException(404, "Arrêt inconnu")
        return res

    @r.get("/transfers/check", tags=["temps réel"])
    async def transfer(
        engine: EngineDep,
        from_trip_id: str = Query(..., min_length=1, max_length=64, pattern=r"^[A-Za-z0-9_\-:.]+$"),
        to_stop_id: str = Query(..., min_length=1, max_length=64, pattern=r"^[A-Za-z0-9_\-:.]+$"),
        to_route_id: str = Query(..., min_length=1, max_length=64, pattern=r"^[A-Za-z0-9_\-:.]+$"),
        min_transfer_s: int = Query(60, ge=0, le=900),
    ) -> dict[str, Any]:
        res = engine.transfer_check(from_trip_id, to_stop_id, to_route_id, float(min_transfer_s))
        if res is None:
            raise HTTPException(404, "Course, arrêt ou ligne inconnu")
        return res

    @r.get("/geocode", tags=["réseau"])
    async def geocode(request: Request, q: str = Query(..., min_length=3, max_length=100)) -> list[dict[str, Any]]:
        """Recherche d'adresse (BAN) limitée à Le Mans Métropole. Requêtes ni stockées ni journalisées."""
        settings: Settings = request.app.state.settings
        if not settings.geocoder_enabled:
            return []
        key = _fold(q.strip())
        cache: dict = request.app.state.geocode_cache
        if key in cache:
            return cache[key]
        client = request.app.state.http
        lat = (settings.bbox_min_lat + settings.bbox_max_lat) / 2
        lon = (settings.bbox_min_lon + settings.bbox_max_lon) / 2
        try:
            resp = await client.get(
                settings.geocoder_url,
                params={"q": q, "limit": 8, "lat": f"{lat:.4f}", "lon": f"{lon:.4f}", "index": "address"},
            )
            resp.raise_for_status()
            features = resp.json().get("features", [])
        except Exception:
            raise HTTPException(502, "Service d'adresses indisponible") from None
        out = []
        for f in features:
            try:
                f_lon, f_lat = f["geometry"]["coordinates"][:2]
                props = f.get("properties", {})
            except (KeyError, TypeError, ValueError):
                continue
            if settings.in_bbox(f_lat, f_lon):
                out.append({"label": str(props.get("label", ""))[:200], "lat": f_lat, "lon": f_lon, "kind": props.get("type")})
        if len(cache) > 500:
            cache.clear()
        cache[key] = out[:5]
        return out[:5]

    @r.get("/alerts", tags=["temps réel"])
    async def alerts(engine: EngineDep, routes: str | None = Query(None, max_length=2000)) -> list[dict[str, Any]]:
        return engine.alerts(parse_routes(routes))

    @r.get("/trips/ghosts", tags=["temps réel"])
    async def ghosts(engine: EngineDep, routes: str | None = Query(None, max_length=2000)) -> list[dict[str, Any]]:
        wanted = parse_routes(routes)
        return [g for g in engine.ghost_trips() if wanted is None or g["route_id"] in wanted or g["short_name"] in wanted]

    return r


def _stop_light(engine: Engine, s) -> dict[str, Any]:
    return {
        "stop_id": s.id,
        "name": s.name,
        "lat": s.lat,
        "lon": s.lon,
        "wheelchair": {1: True, 2: False}.get(s.wheelchair),
        "routes": list(engine.static.routes_at_stop(s.id)),
    }


# Réponses statiques (tracés) sérialisées une fois par version du GTFS : plusieurs centaines de Ko de JSON
# (cache rattaché à l'objet StaticGTFS : libéré avec lui lors de la mise à jour quotidienne)
def _cached_json(static: Any, key: Any, build: Callable[[], Any]) -> Response:
    per_version: dict[Any, bytes] = static.__dict__.setdefault("_api_json_cache", {})
    body = per_version.get(key)
    if body is None:
        if len(per_version) > 256:  # filtres de lignes arbitraires : borne mémoire
            per_version.clear()
        body = json.dumps(build(), separators=(",", ":"), ensure_ascii=False).encode()
        per_version[key] = body
    return Response(content=body, media_type="application/json")


def _route_geojson(engine: Engine, route_id: str) -> dict[str, Any]:
    g = engine.static
    route = engine.route_dict(route_id)
    features: list[dict[str, Any]] = []
    for shape_id in sorted(g.route_shapes.get(route_id, ())):
        shape = g.shapes[shape_id]
        features.append(
            {
                "type": "Feature",
                "id": shape_id,
                "properties": {"kind": "shape", "shape_id": shape_id, **route},
                "geometry": {
                    "type": "LineString",
                    "coordinates": [[round(lo, 6), round(la, 6)] for la, lo in zip(shape.lats, shape.lons)],
                },
            }
        )
    for direction, stop_ids in sorted(g.route_stops.get(route_id, {}).items()):
        features.append(
            {
                "type": "Feature",
                "properties": {
                    "kind": "direction",
                    "route_id": route_id,
                    "direction_id": direction,
                    "headsign": g.route_headsigns.get(route_id, {}).get(direction, ""),
                    "stops": [
                        {"stop_id": sid, "name": g.stops[sid].name, "lat": g.stops[sid].lat, "lon": g.stops[sid].lon}
                        for sid in stop_ids
                        if sid in g.stops
                    ],
                },
                "geometry": None,
            }
        )
    return {"type": "FeatureCollection", "features": features}


def create_app(
    settings: Settings | None = None,
    source: FeedSource | None = None,
    background: bool = True,
    http_client: httpx.AsyncClient | None = None,
) -> FastAPI:
    settings = settings or get_settings()
    setup_logging(settings.log_level, settings.log_file)

    if source is None:
        if settings.demo_mode:
            from zoneinfo import ZoneInfo

            from .demo import DemoFeedSource

            source = DemoFeedSource(ZoneInfo(settings.timezone))
        else:
            source = HttpFeedSource(
                {
                    "vehicle_positions": settings.gtfs_rt_vehicle_positions_url,
                    "trip_updates": settings.gtfs_rt_trip_updates_url,
                    "alerts": settings.gtfs_rt_alerts_url,
                },
                settings.gtfs_static_url,
                settings.http_timeout_s,
            )

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        engine = Engine(settings, source)
        try:
            await engine.start(background=background)
        except Exception:
            log.exception("Démarrage du moteur incomplet (mode dégradé)")
        app.state.engine = engine
        yield
        await engine.stop()
        await app.state.http.aclose()

    app = FastAPI(
        title="SETRAM Live Tracker API",
        version="1.1.0",
        description="Positions temps réel, ponctualité et prochains passages du réseau SETRAM (Le Mans Métropole).",
        docs_url="/api/docs",
        redoc_url=None,
        openapi_url="/api/openapi.json",
        lifespan=lifespan,
    )
    app.state.settings = settings
    app.state.http = http_client or httpx.AsyncClient(
        timeout=httpx.Timeout(settings.http_timeout_s), headers={"User-Agent": "setram-live-tracker/1.1"}
    )
    app.state.geocode_cache = {}
    app.include_router(build_router())

    ws_counts: Counter = Counter()
    origin_re = re.compile(settings.cors_origin_regex) if settings.cors_origin_regex else None

    def origin_allowed(origin: str) -> bool:
        return origin in settings.cors_origins or origin in APP_ORIGINS or bool(origin_re and origin_re.fullmatch(origin))

    @app.websocket("/ws/live")
    async def ws_live(websocket: WebSocket) -> None:
        origin = websocket.headers.get("origin")
        if origin and not origin_allowed(origin):
            await websocket.close(code=4403)
            return
        if not token_matches(settings.api_access_token, extract_token(websocket.headers, websocket.query_params)):
            await websocket.close(code=4401)
            return
        ip = client_ip(websocket.scope, settings.trust_proxy_headers)
        if ws_counts[ip] >= settings.ws_max_per_ip:
            await websocket.close(code=4429)
            return
        try:
            routes = parse_routes(websocket.query_params.get("routes"))
        except HTTPException:
            await websocket.close(code=4422)
            return
        engine: Engine | None = getattr(app.state, "engine", None)
        if engine is None or engine.static is None:
            await websocket.close(code=1013)
            return
        await websocket.accept()
        ws_counts[ip] += 1
        queue = engine.subscribe()

        async def reader() -> None:
            # Le client peut changer son filtre de lignes sans se reconnecter : {"routes": ["T1","T2"]}
            nonlocal routes
            while True:
                msg = await websocket.receive_json()
                if isinstance(msg, dict) and "routes" in msg:
                    val = msg["routes"]
                    if val is None:
                        routes = None
                    elif isinstance(val, list) and len(val) <= 100 and all(isinstance(x, str) and ID_RE.match(x) for x in val):
                        routes = set(val)
                    await websocket.send_json(engine.live_payload(routes))

        reader_task = asyncio.create_task(reader())
        try:
            await websocket.send_json(engine.live_payload(routes))
            while True:
                getter = asyncio.create_task(queue.get())
                done, _ = await asyncio.wait({getter, reader_task}, timeout=30, return_when=asyncio.FIRST_COMPLETED)
                if reader_task in done:
                    getter.cancel()
                    break
                if getter in done:
                    await websocket.send_json(engine.live_payload(routes))
                else:
                    getter.cancel()
                    await websocket.send_json({"type": "ping"})
        except (WebSocketDisconnect, RuntimeError):
            pass
        finally:
            reader_task.cancel()
            engine.unsubscribe(queue)
            ws_counts[ip] -= 1
            if ws_counts[ip] <= 0:
                del ws_counts[ip]

    # Ordre : le dernier ajouté est le plus externe.
    app.add_middleware(AccessTokenMiddleware, token=settings.api_access_token)
    app.add_middleware(
        RateLimitMiddleware,
        rate=settings.rate_limit,
        trust_proxy=settings.trust_proxy_headers,
        storage_uri=settings.rate_limit_storage_uri,
    )
    app.add_middleware(GZipMiddleware, minimum_size=1024)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=[*settings.cors_origins, *APP_ORIGINS],
        allow_origin_regex=settings.cors_origin_regex,
        allow_credentials=False,
        allow_methods=["GET"],
        allow_headers=["Authorization", "X-API-Token"],
        max_age=600,
    )
    app.add_middleware(SecurityHeadersMiddleware)
    return app

