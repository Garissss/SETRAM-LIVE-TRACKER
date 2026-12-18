"""Configuration chargée depuis l'environnement (.env)."""

from __future__ import annotations

import json
from functools import lru_cache
from pathlib import Path

from pydantic import Field, field_validator
from typing import Annotated, Literal

from pydantic_settings import BaseSettings, NoDecode, SettingsConfigDict


class Settings(BaseSettings):
    # env_ignore_empty : une variable vide (ex. « GTFS_STATIC_URL= ») garde la valeur par défaut
    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore", env_ignore_empty=True)

    # --- Flux Open Data (transport.data.gouv.fr) ---
    # URLs à copier depuis la fiche du jeu de données SETRAM sur transport.data.gouv.fr
    # Valeurs par défaut : jeu de données officiel SETRAM (Le Mans Métropole), licence ODbL.
    # https://transport.data.gouv.fr/datasets/gtfs-du-reseau-des-transports-bus-et-tramway-setram-circulant-sur-le-territoire-le-mans-metropole
    gtfs_static_url: str = Field(
        default="https://www.data.gouv.fr/api/1/datasets/r/dee9adc5-044c-4f68-9cd3-eefbdf7a6abd",
        description="URL de l'archive GTFS statique (gtfs_setram_lmm_auto.zip)",
    )
    gtfs_rt_vehicle_positions_url: str = "https://proxy.transport.data.gouv.fr/resource/setram-lemans-gtfs-rt-vehicle-position"
    gtfs_rt_trip_updates_url: str = "https://proxy.transport.data.gouv.fr/resource/setram-lemans-gtfs-rt-trip-update"
    gtfs_rt_alerts_url: str = "https://proxy.transport.data.gouv.fr/resource/setram-lemans-gtfs-rt-service-alert"
    # Unité du champ `position.speed` : la norme dit m/s, mais le flux SETRAM publie des km/h.
    rt_speed_unit: Literal["kmh", "ms"] = "kmh"
    # Voies de tram OpenStreetMap (scripts/build_tram_tracks.py) ; vide = tracés SETRAM bruts
    tram_tracks_path: Path | None = Path(__file__).parent / "data" / "osm_tram_tracks.json"
    # Corrections de tracés officiels erronés, calquées sur les plans de ligne SETRAM (ex. ligne 161)
    shape_overrides_path: Path | None = Path(__file__).parent / "data" / "shape_overrides.json"

    # --- Ingestion ---
    rt_poll_interval_s: float = 15.0
    alerts_poll_interval_s: float = 60.0
    http_timeout_s: float = 5.0
    cache_ttl_s: float = 12.0
    stale_after_s: float = 120.0
    static_refresh_hour: int = 4  # heure locale de vérification quotidienne du GTFS statique
    timezone: str = "Europe/Paris"

    # --- Géocodage d'adresses (Base Adresse Nationale / Géoplateforme IGN) ---
    geocoder_url: str = "https://data.geopf.fr/geocodage/search"
    geocoder_enabled: bool = True

    # --- Stockage ---
    data_dir: Path = Path("./data")

    # --- Démo / développement ---
    demo_mode: bool = Field(
        default=False,
        description="Génère un réseau et des véhicules simulés (aucun appel externe)",
    )

    # --- Sécurité ---
    cors_origins: Annotated[list[str], NoDecode] = ["http://localhost:5173"]
    # Origines supplémentaires acceptées par motif (ex. adresse aléatoire d'un tunnel Cloudflare gratuit) :
    # CORS_ORIGIN_REGEX=https://[a-z0-9-]+\.trycloudflare\.com
    cors_origin_regex: str | None = None
    rate_limit: str = "60/minute"
    # Connexions temps réel simultanées par adresse IP. Derrière un tunnel (Tailscale Funnel, Cloudflare),
    # tous les téléphones arrivent par la même adresse locale : relever cette limite (ex. 50)
    ws_max_per_ip: int = Field(6, ge=1, le=1000)
    rate_limit_storage_uri: str = "memory://"  # ex. redis://redis:6379 pour plusieurs workers
    api_access_token: str | None = None
    trust_proxy_headers: bool = False

    # --- Logs ---
    log_level: str = "INFO"
    log_file: Path | None = None

    # --- Zone de validation : bounding box Le Mans Métropole (lat/lon) ---
    bbox_min_lat: float = 47.90
    bbox_max_lat: float = 48.12
    bbox_min_lon: float = 0.05
    bbox_max_lon: float = 0.35

    @field_validator("cors_origins", mode="before")
    @classmethod
    def _split_origins(cls, v: object) -> object:
        if isinstance(v, str):
            if v.strip().startswith("["):
                return json.loads(v)
            return [o.strip() for o in v.split(",") if o.strip()]
        return v

    @field_validator("api_access_token", mode="before")
    @classmethod
    def _empty_token(cls, v: object) -> object:
        return v or None

    @property
    def db_path(self) -> Path:
        return self.data_dir / "gtfs.sqlite"

    def in_bbox(self, lat: float, lon: float) -> bool:
        return (
            self.bbox_min_lat <= lat <= self.bbox_max_lat
            and self.bbox_min_lon <= lon <= self.bbox_max_lon
        )


@lru_cache
def get_settings() -> Settings:
    return Settings()
