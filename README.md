# SETRAM Live Tracker

Suivi en temps réel des bus et tramways SETRAM (Le Mans Métropole) : position exacte des véhicules, vitesse, ponctualité, prochains passages théoriques vs réels, correspondances et compte à rebours « Pars maintenant ».

- **Backend** : Python 3.12 · FastAPI · GTFS / GTFS-RT · SQLite (WAL) · WebSocket
- **Frontend** : React · TypeScript · Vite · Tailwind CSS · MapLibre GL JS · three.js (véhicules 3D) · PWA installable et utilisable hors ligne
- **Données** : flux officiels SETRAM en direct (GTFS + GTFS-RT, transport.data.gouv.fr) branchés par défaut, aucune clé à fournir
- **Déploiement** : Docker Compose · Caddy (HTTPS automatique, TLS 1.3)

---

## Démarrage rapide (données réelles SETRAM)

Les URLs des flux officiels sont configurées par défaut : au premier lancement, le backend télécharge le GTFS statique (~2,6 Mo, 65 lignes, ~1 550 arrêts) puis interroge les flux temps réel toutes les 15 s.

```bash
# Backend
cd backend
python -m venv .venv && . .venv/bin/activate
pip install -r requirements-dev.txt
uvicorn --factory app.main:create_app --reload --port 8000

# Frontend (autre terminal)
cd frontend
npm ci
npm run dev            # http://localhost:5173 (proxy /api et /ws vers :8000)
```

| Flux | Source |
| --- | --- |
| GTFS statique | `https://www.data.gouv.fr/api/1/datasets/r/dee9adc5-044c-4f68-9cd3-eefbdf7a6abd` (redirige vers l'export Mecatran `gtfs_setram_lmm_auto`) |
| Positions des véhicules | `https://proxy.transport.data.gouv.fr/resource/setram-lemans-gtfs-rt-vehicle-position` |
| Mises à jour des courses | `https://proxy.transport.data.gouv.fr/resource/setram-lemans-gtfs-rt-trip-update` |
| Alertes | `https://proxy.transport.data.gouv.fr/resource/setram-lemans-gtfs-rt-service-alert` |

Particularité du flux SETRAM : le champ `position.speed` est publié en **km/h** (la norme prévoit des m/s) ; `RT_SPEED_UNIT=kmh` (défaut) le prend en compte.

Autre particularité : dans `shapes.txt`, les tracés de **T1 et T2 relient les stations en ligne droite** (segments jusqu'à 700 m), si bien que les rames coupaient à travers les immeubles. Au chargement, le backend les recale sur les vraies voies de tram OpenStreetMap (`backend/app/data/osm_tram_tracks.json`, 27 Ko, ODbL) : plus court chemin sur le graphe des voies entre deux arrêts consécutifs, avec repli sur le segment d'origine si un tronçon ne peut être recalé. Le fichier se régénère avec `python scripts/build_tram_tracks.py` (à faire seulement si le réseau de tram change). Les tracés de bus publiés sont utilisés tels quels (simplifiés à 1 m près pour alléger la carte, écart invisible). Une ligne **sans tracé officiel** (ex. FLEXSOIR, transport à la demande) n'est pas dessinée : aucun tracé n'est inventé ; ses véhicules restent affichés à leur position GPS.

Contrôle de fidélité (décembre 2026, comparaison avec la voirie OpenStreetMap, un point tous les 10 m) : tracés de tram affichés 100 % sur les voies (contre 72–81 % pour les tracés officiels schématiques) ; 153 tracés de bus sur 155 sans aucun passage de plus de 50 m hors voirie. Seule exception dans les données SETRAM : la ligne 161 (tracés 1610007/1610008), dont le `shapes.txt` revient d'École Louise Labé par un segment droit de 983 m à travers le quartier du Cadran et fait passer l'aller par le Bd du Général Patton. Ce tracé est **corrigé d'après le plan de ligne officiel SETRAM** : Av. Henri-Pierre Klotz → Rue de Degré → Rue de Saint-Aubin → École Louise Labé, dans les deux sens, posé sur les rues OpenStreetMap (écart médian 0,1 m, max 3,4 m, aucun passage hors voirie). La correction est stockée dans `backend/app/data/shape_overrides.json` (générée par `python scripts/build_shape_overrides.py`) et ne s'applique que tant que le tracé publié contient le segment erroné : si la SETRAM corrige ses données, son tracé reprend automatiquement la main. Les deux sens de la 161 s'affichent « → École Louise Labé » / « → Foresterie » (girouette officielle), car les courses publiées font toutes deux l'aller-retour complet.

## Appli Android (APK) avec un serveur maison

L'appli Android contient toute l'interface (carte 3D, lignes, favoris…) et récupère le temps réel auprès d'**un serveur à vous** : un vieux PC qui fait tourner le backend. Tout est gratuit, sans nom de domaine ni abonnement.

**1. Le serveur (vieux PC, à faire une fois)**

- *Linux* (Debian 12+, Ubuntu 24.04+, Raspberry Pi OS 12+ ; conseillé, idéal pour un vieux PC) :
  ```bash
  git clone https://github.com/garissss/setram-live-tracker.git && cd setram-live-tracker
  sudo bash deploy/serveur-maison/installer-linux.sh
  ```
  Le script installe le backend comme service (il redémarre tout seul avec le PC), puis installe [Tailscale](https://tailscale.com) (compte gratuit) et active **Tailscale Funnel**, qui donne au PC une adresse https **fixe** du type `https://mon-pc.tail1234.ts.net`, joignable de partout, sans toucher à la box. La première fois, ouvrez les liens affichés (connexion du PC à Tailscale, activation de Funnel). À la fin, le script affiche l'adresse à saisir dans l'appli. Mise à jour : `git pull` puis relancer le script. Réglages : `/etc/setram-live.env` ; journal : `journalctl -u setram-live -f`.
- *Windows 10/11* : installer [Python 3.11+](https://www.python.org) (cocher « Add python.exe to PATH ») et [Tailscale](https://tailscale.com/download), télécharger le dépôt, puis double-cliquer sur `deploy\serveur-maison\demarrer-windows.bat` (laisser la fenêtre ouverte ; pour un démarrage automatique, raccourci dans `shell:startup`).

Le PC doit rester allumé et connecté. Le backend consomme peu (≈ 150 Mo de mémoire).

**2. L'appli sur le téléphone**

- Télécharger **`SETRAM-Live.apk`** depuis la page [Releases → android](https://github.com/garissss/setram-live-tracker/releases/tag/android) du dépôt (construit automatiquement par GitHub Actions à chaque modification du frontend), l'ouvrir et autoriser l'installation (« sources inconnues »).
- Au premier lancement, saisir l'adresse du serveur (celle affichée par le script). Elle reste modifiable dans *Favoris → Affichage → Serveur*.
- Facultatif : pour intégrer l'adresse dans l'APK, créer la variable de dépôt `SERVER_URL` (Settings → Secrets and variables → Actions → Variables) et relancer le workflow *Appli Android*.
- Les mises à jour de l'APK s'installent par-dessus la version précédente (même clé de signature, `frontend/android/app/setram-live.keystore`). Cette clé est publique dans le dépôt : elle convient à un usage personnel ; pour diffuser l'appli, signez avec votre propre clé (variables `ANDROID_KEYSTORE*`, voir `frontend/android/app/build.gradle`).

Construire l'APK soi-même : Node 24, JDK 21 et SDK Android, puis `cd frontend && npm ci && npm run build && npx cap sync android && cd android && ./gradlew assembleRelease`.

### Ouvrir la version web sur le téléphone (tunnel Cloudflare temporaire)

L'ordinateur sert de serveur et un **tunnel Cloudflare gratuit** (sans compte ni carte bancaire) lui donne une adresse `https://….trycloudflare.com` accessible depuis n'importe où, en 4G comprise. Le HTTPS permet aussi « Ma position » et l'installation sur l'écran d'accueil du téléphone.

1. Installer `cloudflared` (une seule fois) : Windows `winget install --id Cloudflare.cloudflared`, macOS `brew install cloudflared`, Linux : paquet sur https://github.com/cloudflare/cloudflared/releases.
2. Créer le fichier `backend/.env` avec ces deux lignes (adresses du tunnel acceptées, limite de débit relevée), puis lancer le backend comme dans le démarrage rapide, `uvicorn --factory app.main:create_app --port 8000` :
   ```
   CORS_ORIGIN_REGEX=https://[a-z0-9-]+\.trycloudflare\.com
   RATE_LIMIT=600/minute
   ```
3. Construire et servir le frontend (autre terminal) : `cd frontend && npm ci && npm run build && npm run preview` (port 4173).
4. Ouvrir le tunnel (troisième terminal) : `cloudflared tunnel --url http://localhost:4173`. L'adresse `https://….trycloudflare.com` affichée s'ouvre sur le téléphone.

Limites : l'appli n'est joignable que tant que l'ordinateur et les trois commandes tournent ; l'adresse change à chaque relance du tunnel ; tout le trafic arrivant par le tunnel compte comme un seul client (6 connexions temps réel simultanées au maximum, d'où `RATE_LIMIT` relevé). Pour un usage perso ou entre amis, c'est suffisant.

### Mode démo (sans accès aux flux)

Le mode démo génère un réseau **fictif** autour du Mans (2 trams, 3 bus) et simule les flux GTFS-RT : retards, avances, bouchons, courses supprimées et bus sans GPS. Un badge « DÉMO · données simulées » est affiché dans l'interface.

```bash
DEMO_MODE=true uvicorn --factory app.main:create_app --reload --port 8000
```

Documentation interactive de l'API : http://localhost:8000/api/docs

## Mise en production

1. Copier `.env.example` en `.env` puis renseigner `DOMAIN` (et `ACME_EMAIL`). Les URLs des flux SETRAM sont déjà renseignées ; une variable laissée vide garde la valeur par défaut.
2. `docker compose up -d --build`

Caddy obtient le certificat Let's Encrypt, n'accepte que TLS 1.3 et sert le frontend, `/api/*` et `/ws/*`. Le backend et le frontend ne sont pas exposés directement.

Option : `docker compose --profile redis up -d` avec `RATE_LIMIT_STORAGE_URI=redis://redis:6379` pour partager la limitation de débit entre plusieurs instances.

Supervision : `GET /api/health` (compatible Uptime Kuma) renvoie `status` = `ok` | `degraded` | `error`, l'âge du cache et la date d'import du GTFS statique.

## Architecture

```
navigateur (PWA) ──HTTPS/WSS──► Caddy ──► frontend (nginx, fichiers statiques)
                                    └───► backend FastAPI ──(timeout 5 s, cache 12 s)──► transport.data.gouv.fr
                                              │
                                              ├─ SQLite WAL : GTFS statique (import atomique, vérification quotidienne à 04:00 via ETag + SHA-256)
                                              └─ mémoire : positions, prévisions, alertes, historique court des véhicules
```

Le navigateur n'appelle jamais les serveurs Open Data : tout passe par le backend, qui interroge `VehiclePosition` et `TripUpdate` toutes les 15 s et `Alert` toutes les 60 s, puis pousse les mises à jour par WebSocket. Le client se replie automatiquement sur un polling REST si le WebSocket tombe.

### Moteur d'analyse (`backend/app/analysis.py`, `engine.py`)

| Fonction | Implémentation |
|---|---|
| Vitesse | champ `speed` × 3,6 sinon Haversine / Δt ; moyenne glissante des 3 derniers points ; sauts GPS > 110 km/h ignorés |
| État | `EN_MOUVEMENT` (> 5 km/h), `ARRET_COMMERCIAL` (≤ 5 km/h à moins de 40 m d'un arrêt), `RALENTI` (lent hors arrêt < 60 s), `IMMOBILISE_TRAFIC` (> 60 s) |
| Snapping | projection sur `shapes.txt` dans une fenêtre autour de la dernière position (évite les sauts de branche sur les boucles) ; hors tracé > 120 m = déviation |
| Retard | `TripUpdate` en priorité (retard propagé selon la sémantique GTFS-RT), sinon calcul par la position curviligne interpolée entre arrêts |
| ETA hybride | 70 % officiel / 30 % calcul « maison » (vitesse réelle + temps d'arrêt moyen) sur l'horizon proche ; sinon moyenne « théorique + retard » / calcul maison ; jamais dans le passé, toujours croissante |
| Couleurs | bleu < −30 s · vert −30 s à +1 min 30 · orange jusqu'à +4 min · rouge au-delà ou immobilisé |
| Bus fantômes | course théoriquement en cours sans position GPS → « Données GPS non reçues » ; `CANCELED` → « Course supprimée » |
| Correspondances | arrivée estimée + temps de marche (≥ 60 s) comparés au départ estimé : assurée (≥ 2 min), tendue, ratée (+ passage suivant proposé) |

### Mode dégradé

Si un flux échoue (timeout 5 s, erreur HTTP, protobuf invalide), la dernière donnée valide reste servie avec `last_updated`. Au-delà de 2 minutes, l'API bascule sur les horaires théoriques (`degraded: true`, statut GPS `theoretical`) et l'interface affiche un bandeau. Les coordonnées hors de la zone de Le Mans Métropole et les horodatages dans le futur sont filtrés.

## API

| Méthode | Endpoint | Description |
|---|---|---|
| GET | `/api/health` | État du serveur, âge du cache, date d'import du GTFS statique |
| GET | `/api/routes` | Lignes (couleurs officielles, mode, terminus par sens) |
| GET | `/api/routes/{route_id}/shape` | GeoJSON des tracés et arrêts ordonnés par sens |
| GET | `/api/network?routes=` | Tous les tracés en une requête (mis en cache hors ligne) |
| GET | `/api/vehicles?routes=T1,T2` | Véhicules actifs (position, cap, vitesse, état, retard, PMR, âge GPS) |
| GET | `/api/vehicles/{vehicle_id}` | Détail + 5 prochains arrêts (théorique, SETRAM, estimé, attente) |
| GET | `/api/stops?bbox=minLon,minLat,maxLon,maxLat` | Arrêts de la zone visible (PMR) |
| GET | `/api/stops/search?q=` · `/api/stops/{id}` | Recherche (insensible aux accents) et fiche d'arrêt |
| GET | `/api/stops/{stop_id}/departures` | Prochains passages groupés par ligne/sens, statut GPS / fantôme / supprimé |
| GET | `/api/transfers/check?from_trip_id=&to_stop_id=&to_route_id=` | Évaluation d'une correspondance |
| GET | `/api/alerts?routes=` | Perturbations actives (GTFS-RT Alert, texte FR) |
| GET | `/api/trips/ghosts?routes=` | Courses sans GPS ou supprimées |
| GET | `/api/geocode?q=` | Adresses (Base Adresse Nationale), limitées à la métropole |
| WS | `/ws/live?routes=T1,T2` | Positions poussées à chaque rafraîchissement ; `{"routes": [...]}` change le filtre sans reconnexion |

## Interface

- **Zone du pouce** : barre d'onglets (Lignes, Rechercher, Favoris, Ma position) et tiroir coulissant en bas ; rien de critique en haut. Sur ordinateur, panneau latéral.
- **Coup d'œil** : le tiroir replié affiche le compte à rebours du trajet actif ou du premier favori (« Pars maintenant », « Départ dans 03:15 », « Trop tard, vise le suivant dans 11 min »).
- **Carte 3D « néon »** : style vectoriel sur mesure (tuiles OpenFreeMap / OpenStreetMap, gratuites et sans clé), ambiance nuit cyan-violet ou jour nacré, bâtiments extrudés, ciel et brume, vue inclinée à 58° (bouton 2D/3D, boussole, rotation à deux doigts).
- **Véhicules 3D** (three.js, modèles procéduraux) : rames de tram articulées en 4 caisses qui épousent les courbes du tracé (pantographe, cabines aux deux bouts), bus à la couleur de leur ligne, vitrages éclairés la nuit, phares et feux arrière. Le bandeau lumineux du toit et le halo au sol prennent la couleur du retard (bleu avance · vert à l'heure · orange léger retard · rouge retard). Toutes les pièces sont instanciées : ~15 appels de dessin pour tout le réseau. Les véhicules glissent en continu le long du tracé et sont agrandis aux faibles zooms pour rester lisibles.
- **Suivi** : caméra de poursuite qui pivote dans le sens de la marche, anneau de sélection pulsé, étiquettes « hologramme » flottantes avec le numéro de ligne.
- Tracés aux couleurs des lignes avec halo néon (lignes non sélectionnées estompées), noms d'arrêts secondaires masqués aux faibles zooms.
- **Filtres** : multi-sélection de lignes, « Tout afficher / Tout masquer / Trams uniquement / Mes favoris », filtre par sens.
- **Domicile-travail** : profils (arrêt, lignes, direction, jours, plage horaire, temps de marche) qui ouvrent automatiquement la bonne fiche.
- **Alertes** : notification locale quand le bus suivi est à moins de 3 min ou 500 m de l'arrêt ; correspondances surveillées ; bandeau perturbations filtré sur les lignes affichées.
- Chiffres tabulaires partout, thème clair/sombre automatique (sélecteur manuel), respect de `prefers-reduced-motion`.

## Sécurité et confidentialité

- HTTPS obligatoire (TLS 1.3) et WSS via Caddy ; HSTS, CSP stricte (aucun script inline), `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`.
- CORS limité à l'origine exacte du frontend ; WebSocket refusé depuis toute autre origine.
- Limitation à 60 requêtes/min par IP sur l'API REST (configurable), 6 WebSocket simultanés par IP.
- Paramètres validés (Pydantic, motifs d'identifiants), requêtes SQL paramétrées, base ouverte en lecture seule.
- Mode privé : `API_ACCESS_TOKEN` protège l'API et le WebSocket (comparaison à temps constant).
- **Aucune donnée personnelle** : la position de l'utilisateur reste sur l'appareil (arrêts proches et temps de marche calculés localement), pas de journal d'accès (ni IP ni requête), pas de cookie ni d'analytics. Favoris et trajets sont stockés dans le `localStorage`.

## Tests

```bash
cd backend && pytest                 # 68 tests : analyse, API, mode dégradé, sécurité, WebSocket
cd frontend && npm test && npm run typecheck
```

## Licence des données

Données GTFS SETRAM issues de transport.data.gouv.fr (licence ODbL), créditées dans l’attribution de la carte. Fond de carte : tuiles OpenFreeMap, © OpenStreetMap contributors.
