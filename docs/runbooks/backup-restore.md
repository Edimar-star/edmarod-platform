# Runbook: Backups y Pruebas de Restore (Restic + Cloudflare R2)

## Objetivo
Garantizar la recuperación verificable de todas las bases de datos PostgreSQL y la configuración crítica de la plataforma (`edmarod.com`).

> Regla: un backup que nunca se ha restaurado no se considera validado.

## Ejecución automática (Cron en el VPS)

Programar en el usuario `root` o `deploy` (con acceso a Docker) todos los días a las `03:30 UTC`:

```bash
30 3 * * * /opt/edmarod-platform/scripts/02-backup-restic-r2.sh >> /var/log/edmarod-backup.log 2>&1
```

## Inicialización única del repositorio Restic

```bash
set -a && source /opt/edmarod-platform/.env && set +a
restic init
```

## Verificación mensual (Prueba de restore)

1. Ejecutar:
   ```bash
   /opt/edmarod-platform/scripts/03-test-restore.sh
   ```
2. Confirmar que:
   - `restic check` finaliza sin errores;
   - El último snapshot se descarga y descomprime correctamente en `/tmp/restic-restore-test`;
   - La restauración en una base de datos temporal de PostgreSQL (`restore_verify_tmp`) completa sin errores y se elimina al finalizar.
3. Registrar la fecha de la última prueba exitosa en el log de operación.

## Recuperación ante desastre (DRP)

1. Aprovisionar nuevo VPS Ubuntu 26.04 y ejecutar `01-hardening-vps.sh`.
2. Configurar `.env` con las credenciales de R2 y `RESTIC_PASSWORD`.
3. Listar snapshots: `restic snapshots`.
4. Restaurar último snapshot: `restic restore latest --target /tmp/dr-restore`.
5. Levantar `shared-services.yml` y restaurar cada `.sql.gz` con `gunzip -c <db>.sql.gz | docker exec -i edmarod-postgres psql -U postgres -d <db>`.
6. Re-desplegar cada app desde su último tag inmutable en GHCR mediante Coolify.
