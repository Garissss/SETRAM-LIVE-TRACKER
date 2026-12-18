@echo off
rem Serveur SETRAM Live sur un PC Windows (10 ou 11).
rem Prérequis (une seule fois) : Python 3.11+ (https://www.python.org, cocher « Add python.exe to PATH »)
rem et Tailscale (https://tailscale.com/download), connecté à votre compte gratuit.
rem Double-cliquer sur ce fichier démarre le serveur ; pour un démarrage automatique, placer un raccourci
rem vers ce fichier dans le dossier ouvert par Win+R puis « shell:startup ».
setlocal
cd /d "%~dp0..\..\backend"

if not exist ".venv\Scripts\python.exe" (
  echo Installation du serveur (premiere fois, quelques minutes^)...
  python -m venv .venv || goto :nopython
  ".venv\Scripts\python.exe" -m pip install -q --upgrade pip
  ".venv\Scripts\python.exe" -m pip install -q -r requirements.txt || goto :error
)

if not exist ".env" (
  > ".env" echo RATE_LIMIT=600/minute
  >> ".env" echo WS_MAX_PER_IP=50
  >> ".env" echo API_ACCESS_TOKEN=
)

rem Adresse publique https fixe et gratuite (Tailscale Funnel) ; la 1re fois, un lien peut s'afficher pour l'activer
tailscale funnel --bg 8000
echo.
echo Adresse a saisir dans l'appli Android :
tailscale funnel status
echo.
echo Serveur en marche. Laissez cette fenetre ouverte (fermer = arreter le serveur).
".venv\Scripts\python.exe" -m uvicorn --factory app.main:create_app --host 127.0.0.1 --port 8000 --no-access-log
goto :eof

:nopython
echo Python est introuvable : installez-le depuis https://www.python.org (cochez « Add python.exe to PATH »).
pause
goto :eof

:error
echo L'installation a echoue. Verifiez la connexion Internet puis relancez.
pause
