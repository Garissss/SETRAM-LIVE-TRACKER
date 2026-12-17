"""En-têtes de sécurité, jeton d'accès optionnel et limitation de débit."""

from __future__ import annotations

import hmac
import time

from limits import parse as parse_limit
from limits.storage import storage_from_string
from limits.strategies import MovingWindowRateLimiter
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from starlette.types import ASGIApp

SECURITY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
    "Permissions-Policy": "geolocation=(self), camera=(), microphone=(), payment=()",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
    # L'API ne sert que du JSON : politique la plus stricte possible.
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
}

DOCS_CSP = (
    "default-src 'self'; script-src 'self' https://cdn.jsdelivr.net 'unsafe-inline'; "
    "style-src 'self' https://cdn.jsdelivr.net 'unsafe-inline'; img-src 'self' data: https://fastapi.tiangolo.com; "
    "frame-ancestors 'none'"
)


class SecurityHeadersMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next) -> Response:
        response = await call_next(request)
        for k, v in SECURITY_HEADERS.items():
            response.headers.setdefault(k, v)
        if request.url.path in ("/api/docs", "/api/redoc"):
            response.headers["Content-Security-Policy"] = DOCS_CSP
        if request.url.path.startswith("/api/"):
            response.headers.setdefault("Cache-Control", "no-store")
        return response


def token_matches(expected: str | None, provided: str | None) -> bool:
    if not expected:
        return True
    return provided is not None and hmac.compare_digest(expected.encode(), provided.encode())


def extract_token(request_headers, query_params) -> str | None:
    auth = request_headers.get("authorization", "")
    if auth.lower().startswith("bearer "):
        return auth[7:].strip()
    return request_headers.get("x-api-token") or query_params.get("token")


class AccessTokenMiddleware:
    """Mode privé : si API_ACCESS_TOKEN est défini, toutes les routes /api (sauf /api/health) l'exigent."""

    OPEN_PATHS = {"/api/health"}

    def __init__(self, app: ASGIApp, token: str | None) -> None:
        self.app = app
        self.token = token

    async def __call__(self, scope, receive, send) -> None:
        if not self.token or scope["type"] not in ("http", "websocket"):
            return await self.app(scope, receive, send)
        path = scope.get("path", "")
        if path in self.OPEN_PATHS or not (path.startswith("/api") or path.startswith("/ws")):
            return await self.app(scope, receive, send)
        from starlette.datastructures import Headers, QueryParams

        provided = extract_token(Headers(scope=scope), QueryParams(scope.get("query_string", b"")))
        if token_matches(self.token, provided):
            return await self.app(scope, receive, send)
        if scope["type"] == "websocket":
            await send({"type": "websocket.close", "code": 4401})
            return
        resp = JSONResponse({"detail": "Jeton d'accès requis"}, status_code=401, headers={"WWW-Authenticate": "Bearer"})
        await resp(scope, receive, send)


def client_ip(scope, trust_proxy: bool) -> str:
    """Clé de limitation : IP du client (X-Forwarded-For uniquement derrière un proxy de confiance).

    L'IP n'est conservée qu'en mémoire, le temps de la fenêtre de limitation, jamais journalisée.
    """
    if trust_proxy:
        for k, v in scope.get("headers", []):
            if k == b"x-forwarded-for":
                return v.decode("latin-1").split(",")[0].strip()
    client = scope.get("client")
    return client[0] if client else "unknown"


class RateLimitMiddleware:
    """Limitation de débit par IP sur l'API REST (fenêtre glissante, moteur `limits` de slowapi)."""

    EXEMPT = {"/api/health"}

    def __init__(self, app: ASGIApp, rate: str, trust_proxy: bool = False, storage_uri: str = "memory://") -> None:
        self.app = app
        self.item = parse_limit(rate)
        self.limiter = MovingWindowRateLimiter(storage_from_string(storage_uri))
        self.trust_proxy = trust_proxy

    async def __call__(self, scope, receive, send) -> None:
        path = scope.get("path", "")
        if scope["type"] != "http" or not path.startswith("/api/") or path in self.EXEMPT or scope.get("method") == "OPTIONS":
            return await self.app(scope, receive, send)
        key = client_ip(scope, self.trust_proxy)
        allowed = self.limiter.hit(self.item, "api", key)
        stats = self.limiter.get_window_stats(self.item, "api", key)
        extra = [
            (b"x-ratelimit-limit", str(self.item.amount).encode()),
            (b"x-ratelimit-remaining", str(max(0, stats.remaining)).encode()),
        ]
        if not allowed:
            retry = max(1, int(stats.reset_time - time.time()))
            resp = JSONResponse(
                {"detail": "Trop de requêtes, réessayez dans quelques instants"},
                status_code=429,
                headers={"Retry-After": str(retry)},
            )
            return await resp(scope, receive, send)

        async def send_with_headers(message) -> None:
            if message["type"] == "http.response.start":
                message.setdefault("headers", [])
                message["headers"] = list(message["headers"]) + extra
            await send(message)

        await self.app(scope, receive, send_with_headers)
