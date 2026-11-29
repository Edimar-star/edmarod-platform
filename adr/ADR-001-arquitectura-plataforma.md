# ADR-001: Arquitectura base de la Engineering Platform (`edmarod.com`)

- **Estado:** Aceptado
- **Fecha:** 2026-11-29
- **Contexto:** Se requiere operar 5 proyectos personales demostrables en producción, junto con un portafolio público y página de estado, manteniendo costos predecibles, seguridad estricta y baja fricción operativa.

## Decisión

1. **Separar la capa pública del VPS (eliminar SPOF):**
   - `edmarod.com` (portafolio) y `status.edmarod.com` (status page) se alojan en **Cloudflare Pages + Workers**, de forma que permanezcan disponibles incluso si el VPS entra en mantenimiento o sufre una caída.
2. **Operar los 5 proyectos 24/7 en un VPS Ubuntu 26.04 (32 GB RAM / 500 GB SSD):**
   - Con Coolify + Traefik + Docker, tags inmutables en GHCR (`sha-<commit>`) y builds ejecutados exclusivamente en GitHub Actions.
   - Con 32 GB de RAM se descarta el apagado programado para demos públicas, evitando falsos *downtimes* y mejorando la experiencia para visitantes en cualquier huso horario.
3. **Acceso administrativo privado y exposición controlada:**
   - Todos los paneles administrativos (SSH, Coolify, Beszel, Dozzle, Uptime Kuma) se acceden exclusivamente mediante **Tailscale**.
   - El tráfico público entra vía **Cloudflare Tunnel (`cloudflared`)** (0 puertos públicos en el VPS) o, alternativamente, `443` restringido únicamente a las IPs oficiales de Cloudflare.
4. **Simplicidad operativa en servicios de plataforma:**
   - Motor SQL unificado en **PostgreSQL** (un usuario y una base de datos aislada por proyecto) + **Redis**.
   - Se pospone NATS hasta que exista una necesidad real.
   - Monitoreo interno ligero con **Beszel + Dozzle + Uptime Kuma** (en lugar de Netdata).
   - Backups cifrados 3-2-1 con **Restic → Cloudflare R2** (sin egress) con prueba mensual de restore.

## Consecuencias

- **Positivas:** Alta disponibilidad de portafolio y status, baja complejidad de mantenimiento, costos mensuales casi nulos fuera del VPS, seguridad robusta por defecto.
- **Trade-offs:** Los 5 proyectos comparten el mismo VPS (mitigado mediante límites estrictos de CPU/RAM, redes Docker separadas, aislamiento de DBs y backups probados en R2).
