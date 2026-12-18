#!/usr/bin/env bash
# Installe le serveur SETRAM Live sur un vieux PC sous Linux (Debian 12+, Ubuntu 24.04+, Raspberry Pi OS 12+)
# et lui donne une adresse https fixe et gratuite via Tailscale Funnel.
#
#   git clone https://github.com/garissss/setram-live-tracker.git && cd setram-live-tracker
#   sudo bash deploy/serveur-maison/installer-linux.sh
#
# Relancer la même commande après un « git pull » met le serveur à jour.
set -euo pipefail

if [[ $EUID -ne 0 ]]; then
  echo "Lancez ce script avec sudo : sudo bash $0" >&2
  exit 1
fi

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
APP=/opt/setram-live
DATA=/var/lib/setram-live
ENV_FILE=/etc/setram-live.env
PORT=8000

echo "==> Paquets système"
apt-get update -qq
apt-get install -y -qq python3 python3-venv curl ca-certificates >/dev/null
python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)' || {
  echo "Python 3.11 ou plus récent est nécessaire (Debian 12, Ubuntu 24.04…)." >&2
  exit 1
}

echo "==> Programme (dans $APP)"
id setram >/dev/null 2>&1 || useradd --system --home "$DATA" --shell /usr/sbin/nologin setram
mkdir -p "$APP" "$DATA"
rm -rf "$APP/backend"
cp -r "$REPO/backend" "$APP/backend"
rm -rf "$APP/backend/tests" "$APP/backend/.venv"
[[ -d "$APP/venv" ]] || python3 -m venv "$APP/venv"
"$APP/venv/bin/pip" install -q --upgrade pip
"$APP/venv/bin/pip" install -q -r "$APP/backend/requirements.txt"
chown -R setram:setram "$DATA"

if [[ ! -f "$ENV_FILE" ]]; then
  echo "==> Réglages ($ENV_FILE)"
  cat > "$ENV_FILE" <<CONF
# Réglages du serveur SETRAM Live (voir backend/app/config.py). Après modification :
#   sudo systemctl restart setram-live
DATA_DIR=$DATA
# Tous les téléphones arrivent par le tunnel Tailscale, donc par la même adresse locale
RATE_LIMIT=600/minute
WS_MAX_PER_IP=50
LOG_LEVEL=INFO
# Facultatif : réserver le serveur à ceux qui connaissent ce mot de passe (demandé une fois par l'appli)
API_ACCESS_TOKEN=
CONF
fi

echo "==> Service (démarre tout seul avec le PC)"
cat > /etc/systemd/system/setram-live.service <<UNIT
[Unit]
Description=SETRAM Live (backend temps réel)
After=network-online.target
Wants=network-online.target

[Service]
User=setram
WorkingDirectory=$APP/backend
EnvironmentFile=$ENV_FILE
ExecStart=$APP/venv/bin/uvicorn --factory app.main:create_app --host 127.0.0.1 --port $PORT --no-access-log
Restart=always
RestartSec=5
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=$DATA
PrivateTmp=true

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now setram-live
systemctl restart setram-live

echo "==> Attente du premier chargement des données SETRAM"
for _ in $(seq 1 60); do
  if curl -sf "http://127.0.0.1:$PORT/api/routes" >/dev/null; then ok=1; break; fi
  sleep 3
done
[[ "${ok:-}" == 1 ]] && echo "    Serveur prêt." || echo "    Le serveur démarre encore (voir : journalctl -u setram-live -f)."

echo "==> Adresse publique gratuite (Tailscale Funnel)"
command -v tailscale >/dev/null || curl -fsSL https://tailscale.com/install.sh | sh
if ! tailscale status >/dev/null 2>&1; then
  echo "    Connectez ce PC à votre compte Tailscale (gratuit) : ouvrez le lien qui s'affiche."
  tailscale up
fi
echo "    Si un lien s'affiche pour activer Funnel, ouvrez-le, acceptez, puis relancez ce script."
tailscale funnel --bg "$PORT"

HOST="$(tailscale status --json | python3 -c 'import json,sys; print(json.load(sys.stdin)["Self"]["DNSName"].rstrip("."))')"
echo
echo "=========================================================="
echo " Serveur installé. Adresse à saisir dans l'appli Android :"
echo
echo "     https://$HOST"
echo
echo " (vérification depuis n'importe où : https://$HOST/api/health)"
echo "=========================================================="
