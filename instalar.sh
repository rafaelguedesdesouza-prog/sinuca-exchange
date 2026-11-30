#!/usr/bin/env bash
# Instala (ou atualiza) o Sinuca Exchange neste servidor usando Docker, isolado do que já roda aqui.
# Uso:  bash instalar.sh
# - Não para nem mexe em nenhum outro serviço do servidor.
# - Só usa uma porta livre (3000 ou a próxima livre) e, por padrão, só em 127.0.0.1.
set -euo pipefail
cd "$(dirname "$0")"

SUDO=""; DOCKER="docker"
if [ "$(id -u)" -ne 0 ]; then SUDO="sudo"; DOCKER="sudo docker"; fi

echo "== Sinuca Exchange — instalação =="

# 1) memória livre (o banco + o app usam ~250 MB)
avail=$(awk '/MemAvailable/ {print int($2/1024)}' /proc/meminfo)
echo "Memória disponível agora: ${avail} MB"
if [ "$avail" -lt 350 ]; then
  echo "Pouca memória livre (precisa de uns 350 MB). Não vou instalar para não atrapalhar o que já roda aqui."
  exit 1
fi

# 2) Docker (instalar o Docker não para nada que já está rodando)
if ! command -v docker >/dev/null 2>&1; then
  echo "Instalando Docker..."
  $SUDO apt-get update -qq
  $SUDO apt-get install -y -qq docker.io docker-compose-v2
fi
if ! $DOCKER compose version >/dev/null 2>&1; then
  $SUDO apt-get install -y -qq docker-compose-v2
fi

# 3) configuração (.env) — só na primeira vez
if [ ! -f .env ]; then
  port=3000
  while ss -ltn 2>/dev/null | awk '{print $4}' | grep -q ":${port}$"; do port=$((port + 1)); done
  echo "Porta livre escolhida: $port"
  read -rp "CPF do dono (vai ser o login do painel): " cpf
  while :; do
    read -rsp "Senha do painel (mínimo 8 caracteres): " pw; echo
    [ "${#pw}" -ge 8 ] && break
    echo "Muito curta."
  done
  read -rp "Deixar aberto na internet agora, para testar pelo celular? (s/N) " expose
  bind=127.0.0.1
  case "${expose:-n}" in s|S) bind=0.0.0.0 ;; esac
  pgpw=$(head -c 48 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 32)
  cat > .env <<EOF
POSTGRES_PASSWORD=$pgpw
APP_PORT=$port
APP_BIND=$bind
ADMIN_NAME=Dono
ADMIN_CPF=$cpf
ADMIN_PASSWORD=$pw
REPO_DIR=$(pwd)
EOF
  chmod 600 .env
  echo ".env criado."
fi

# 4) subir banco + app e criar o admin (idempotente: rodar de novo só atualiza)
$DOCKER compose up -d --build
$DOCKER compose run --rm app node scripts/seed.js

# 5) endereço
# shellcheck disable=SC1091
set -a; . ./.env; set +a
ip=$(curl -s -4 --max-time 5 ifconfig.me || hostname -I | awk '{print $1}')
echo
echo "================================================"
if [ "${APP_BIND:-127.0.0.1}" = "0.0.0.0" ]; then
  echo "Pronto. Abra no celular:  http://${ip}:${APP_PORT}"
  echo "Painel do dono:           http://${ip}:${APP_PORT}/admin"
  echo "(se não abrir, libere a porta ${APP_PORT} no firewall da Hetzner)"
else
  echo "Pronto. O app está em 127.0.0.1:${APP_PORT} (só dentro do servidor)."
  echo "Para ver do seu computador: ssh -L ${APP_PORT}:127.0.0.1:${APP_PORT} root@${ip}  e abra http://localhost:${APP_PORT}"
  echo "Para abrir na internet: troque APP_BIND=0.0.0.0 no .env e rode  bash instalar.sh  de novo."
fi
echo "Logs: docker compose logs -f app"
echo "================================================"
