#!/bin/sh
# Atualizador automático. Roda dentro do container "atualizador" (veja docker-compose.yml).
# A cada INTERVALO segundos confere se a branch main no GitHub tem código novo; se tiver:
#   1) baixa (git reset --hard origin/main)
#   2) grava VERSAO=<commit> no .env (aparece em /saude)
#   3) reconstrói e reinicia só o container "app" (banco não é tocado)
# Se a reconstrução falhar, o app antigo continua no ar. Tudo fica registrado em deploy.log na pasta do repositório.
REPO=/repo
INTERVALO="${INTERVALO:-120}"
LOG="$REPO/deploy.log"

cd "$REPO" || { echo "pasta $REPO não encontrada"; exit 1; }
git config --global --add safe.directory "$REPO" >/dev/null 2>&1

log() { echo "$(date -u +'%Y-%m-%d %H:%M:%S') $*" | tee -a "$LOG"; }

log "atualizador iniciado — versão no ar: $(git rev-parse --short HEAD 2>/dev/null || echo '?')"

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
      if docker compose up -d --build app >>"$LOG" 2>&1; then
        log "app atualizado para $sha"
      else
        log "FALHA ao atualizar para $sha — o app antigo continua no ar"
      fi
    fi
  else
    log "não consegui consultar o GitHub; tento de novo em ${INTERVALO}s"
  fi
  sleep "$INTERVALO"
done
