#!/usr/bin/env bash
# ==============================================================================
# Fase 2 — Backup diario PostgreSQL + Config plataforma hacia Cloudflare R2 (Restic)
# ==============================================================================
set -euo pipefail

PLATFORM_DIR="${PLATFORM_DIR:-/opt/edmarod-platform}"
ENV_FILE="${PLATFORM_DIR}/.env"
BACKUP_STAGING="/var/backups/edmarod"
PG_CONTAINER="${PG_CONTAINER:-edmarod-postgres}"
TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"

if [[ ! -f "${ENV_FILE}" ]]; then
  echo "ERROR: No se encontró ${ENV_FILE}" >&2
  exit 1
fi

set -a
# shellcheck source=/dev/null
source "${ENV_FILE}"
set +a

mkdir -p "${BACKUP_STAGING}/postgres"

echo "[${TIMESTAMP}] Exportando bases de datos PostgreSQL..."
DBS=$(docker exec "${PG_CONTAINER}" psql -U "${POSTGRES_SUPERUSER:-postgres}" -Atc \
  "SELECT datname FROM pg_database WHERE datistemplate = false AND datname <> 'postgres';")

for db in ${DBS}; do
  echo "  -> Dumping DB: ${db}"
  docker exec "${PG_CONTAINER}" pg_dump -U "${POSTGRES_SUPERUSER:-postgres}" -Fc "${db}" \
    > "${BACKUP_STAGING}/postgres/${db}.dump"
done

echo "[${TIMESTAMP}] Subiendo snapshot cifrado con Restic a Cloudflare R2..."
restic backup \
  "${BACKUP_STAGING}/postgres" \
  "${PLATFORM_DIR}/compose" \
  /data/coolify/source/.env \
  --tag edmarod-platform \
  --tag daily

echo "[${TIMESTAMP}] Aplicando política de retención (7d / 4w / 3m)..."
restic forget \
  --keep-daily 7 \
  --keep-weekly 4 \
  --keep-monthly 3 \
  --prune

echo "[${TIMESTAMP}] Backup completado correctamente."
