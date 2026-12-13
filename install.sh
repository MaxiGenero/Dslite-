#!/usr/bin/env bash
# Instalación en una VM propia (Ubuntu/Debian): Docker + DSlite con datos persistentes.
set -euo pipefail
cd "$(dirname "$0")"

if ! command -v docker >/dev/null 2>&1; then
  echo ">> Instalando Docker..."
  sudo apt-get update
  sudo apt-get install -y docker.io docker-compose-v2 2>/dev/null || sudo apt-get install -y docker.io docker-compose
  sudo systemctl enable --now docker || true
fi

if docker compose version >/dev/null 2>&1; then
  COMPOSE="docker compose"
elif command -v docker-compose >/dev/null 2>&1; then
  COMPOSE="docker-compose"
else
  echo ">> Instalando el plugin de Compose..."
  sudo apt-get install -y docker-compose-v2 2>/dev/null || sudo apt-get install -y docker-compose
  COMPOSE="docker compose"
fi

if [ ! -f .env ]; then
  umask 077
  printf 'HOST=0.0.0.0\nDATABASE_PATH=data/app.db\nJWT_SECRET=%s\n' "$(openssl rand -hex 32)" > .env
  echo ">> .env creado con un JWT_SECRET nuevo (queda en este servidor)."
fi

mkdir -p data
echo ">> Construyendo y levantando DSlite..."
sudo $COMPOSE up -d --build

IP="$(curl -fsSL --max-time 5 ifconfig.me 2>/dev/null || hostname -I | awk '{print $1}')"
echo ""
echo "DSlite listo en: http://$IP"
echo "Datos persistentes en: $(pwd)/data/app.db"
echo "Para actualizar: git pull && sudo $COMPOSE up -d --build"
