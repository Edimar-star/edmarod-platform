#!/usr/bin/env bash
# ==============================================================================
# Verificación mensual de Restore (Regla: un backup no restaurado no está validado)
# ==============================================================================
set -euo pipefail

PLATFORM_DIR="${PLATFORM_DIR:-/opt/edmarod-platform}"
ENV_FILE="${PLATFORM_DIR}/.env"
PG_CONTAINER="${PG_CONTAINER:-edmarod-postgres}"
RESTORE_TMP="/tmp/edmarod-restore-verify"

set -a
# shellcheck source=/dev/null
source "${ENV_FILE}"
set +a

cleanup() {
  rm -rf "${RESTORE_TMP}"
  docker exec "${PG_CONTAINER}" psql -U "${POSTGRES_SUPERUSER:-postgres}" \
    -c "DROP DATABASE IF EXISTS restore_verify_tmp;" >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "[1/4] Verificando integridad del repositorio Restic en R2..."
restic check

echo "[2/4] Descargando último snapshot en ${RESTORE_TMP}..."
rm -rf "${RESTORE_TMP}"
restic restore latest --target "${RESTORE_TMP}"

DUMP_FILE="$(find "${RESTORE_TMP}" -name '*.dump' | head -n 1 || true)"
if [[ -z "${DUMP_FILE}" ]]; then
  echo "AVISO: No se encontraron archivos .dump en el snapshot (esperable antes de crear DBs de proyectos)."
  exit 0
fi

echo "[3/4] Restaurando ${DUMP_FILE} en DB temporal 'restore_verify_tmp'..."
docker exec "${PG_CONTAINER}" psql -U "${POSTGRES_SUPERUSER:-postgres}" \
  -c "DROP DATABASE IF EXISTS restore_verify_tmp;"
docker exec "${PG_CONTAINER}" psql -U "${POSTGRES_SUPERUSER:-postgres}" \
  -c "CREATE DATABASE restore_verify_tmp;"
docker exec -i "${PG_CONTAINER}" pg_restore \
  -U "${POSTGRES_SUPERUSER:-postgres}" -d restore_verify_tmp --no-owner < "${DUMP_FILE}"

echo "[4/4] Verificando tablas restauradas..."
TABLE_COUNT=$(docker exec "${PG_CONTAINER}" psql -U "${POSTGRES_SUPERUSER:-postgres}" \
  -d restore_verify_tmp -Atc "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public';")

echo "OK: Restore validado exitosamente (${TABLE_COUNT} tablas en schema public)."
