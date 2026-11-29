# Engineering Platform — `edmarod.com`

Plataforma personal para desplegar, aislar, respaldar y monitorizar los 5 proyectos de `edmarod.com` sobre un VPS Ubuntu 26.04 (32 GB RAM / 500 GB SSD) + Cloudflare Edge.

## Arquitectura resumida

- **Capa pública sin SPOF (Cloudflare):**
  - `edmarod.com` — Portafolio (Cloudflare Pages)
  - `status.edmarod.com` — Status Page (Cloudflare Pages + Worker externo)
- **Plataforma de operación (VPS 32 GB / 500 GB):**
  - Coolify + Traefik + Docker (con rotación de logs)
  - Exposición segura vía Cloudflare Tunnel (`cloudflared`)
  - Administración privada exclusivamente vía Tailscale
  - Servicios compartidos aislados: PostgreSQL (1 DB/usuario por app) + Redis
  - Observabilidad interna: Beszel, Dozzle y Uptime Kuma (solo Tailscale)
  - Backups cifrados 3-2-1: `pg_dump` + Restic → Cloudflare R2

## Estructura del repositorio

```text
platform/
├── adr/                 # Architecture Decision Records
├── compose/             # Docker daemon config, servicios compartidos y monitoreo
├── docs/                # Plan maestro y runbooks operativos
├── scripts/             # Hardening VPS, backups Restic y pruebas de restore
├── worker-status/       # Cloudflare Worker de healthchecks externos + Telegram
└── .github/workflows/   # Validación automática en PRs
```

## Primeros pasos

1. Revisa el plan completo y el checklist ejecutable en [`docs/PLAN_INFRAESTRUCTURA_v2.2.md`](docs/PLAN_INFRAESTRUCTURA_v2.2.md).
2. Copia `.env.example` a `.env` localmente (o en el VPS bajo `/opt/edmarod-platform/.env`, con `chmod 600`) y nunca lo subas a Git.
3. Sigue las Fases 0 a 2 del checklist antes de desplegar el proyecto piloto (`excel-engine`).

