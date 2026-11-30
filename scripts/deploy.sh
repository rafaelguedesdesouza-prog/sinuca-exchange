#!/bin/sh
# Deploy automático. Roda dentro do container "deploy" (veja docker-compose.yml).
# A cada INTERVALO segundos confere se a branch main no GitHub tem código novo; se tiver:
#   1) baixa (git reset --hard origin/main)
#   2) grava VERSAO=<commit> no .env (aparece em /saude)
#   3) reconstrói e sobe todos os serviços do docker-compose.yml, menos este robô (o banco não é apagado)
#   4) se o próprio robô mudou (Dockerfile.deploy ou scripts/deploy.sh), pede a um container avulso para recriá-lo
# Se a reconstrução falhar, o que estava no ar continua. Tudo fica registrado em deploy.log na pasta do repositório.
REPO=/repo
HOST_REPO="${REPO_DIR:-/opt/sinuca-exchange}"   # a mesma pasta, vista pelo servidor (para montar em containers avulsos)
INTERVALO="${INTERVALO:-120}"
LOG="$REPO/deploy.log"
EU=deploy

cd "$REPO" || { echo "pasta $REPO não encontrada"; exit 1; }
git config --global --add safe.directory "$REPO" >/dev/null 2>&1

log() { echo "$(date -u +'%Y-%m-%d %H:%M:%S') $*" | tee -a "$LOG"; }

subir() {
  servicos=$(docker compose config --services 2>>"$LOG" | grep -v "^$EU\$" | tr '\n' ' ')
  # shellcheck disable=SC2086
  docker compose up -d --build --remove-orphans $servicos >>"$LOG" 2>&1
}

# Transição da versão anterior deste robô (container "atualizador"): espera ele terminar o que estiver fazendo e o remove.
if docker ps -a --format '{{.Names}}' | grep -q '^sinuca-exchange-atualizador-1$'; then
  log "atualizador antigo encontrado; aguardando 90s para ele terminar e removendo"
  sleep 90
  docker rm -f sinuca-exchange-atualizador-1 >>"$LOG" 2>&1 && log "atualizador antigo removido"
fi

log "deploy iniciado — versão no ar: $(git rev-parse --short HEAD 2>/dev/null || echo '?')"

while true; do
  if git fetch -q origin main 2>>"$LOG"; then
    atual=$(git rev-parse HEAD)
    novo=$(git rev-parse origin/main)
    if [ "$atual" != "$novo" ]; then
      log "código novo: $(echo "$atual" | cut -c1-7) -> $(echo "$novo" | cut -c1-7). Atualizando..."
      git reset -q --hard origin/main
      sha=$(git rev-parse --short HEAD)
      if grep -q '^VERSAO=' .env 2>/dev/null; then
        sed -i "s/^VERSAO=.*/VERSAO=$sha/" .env
      else
        echo "VERSAO=$sha" >> .env
      fi
      if subir; then
        log "no ar: $sha"
      else
        log "FALHA ao subir $sha — o que estava no ar continua"
      fi
      if git diff --name-only "$atual" "$novo" 2>/dev/null | grep -qE '^(Dockerfile\.deploy|scripts/deploy\.sh)$'; then
        log "o próprio robô de deploy mudou; recriando em segundo plano"
        docker run -d --rm \
          -v /var/run/docker.sock:/var/run/docker.sock \
          -v "$HOST_REPO:/repo" -w /repo \
          public.ecr.aws/docker/library/docker:cli \
          sh -c "sleep 5; docker compose up -d --build $EU" >>"$LOG" 2>&1
      fi
    fi
  else
    log "não consegui consultar o GitHub; tento de novo em ${INTERVALO}s"
  fi
  sleep "$INTERVALO"
done
