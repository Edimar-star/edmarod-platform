# Contexto del Repositorio: `platform` (Ecosistema `edmarod.com`)

- **Rol:** Proyecto 2 — Engineering Platform de edmarod.com (VPS 32 GB RAM / 500 GB SSD + Cloudflare Edge).
- **Stack:** Ubuntu 26.04, Docker, Coolify, Traefik, Cloudflare Tunnel/Workers/R2, Tailscale, PostgreSQL, Redis, Restic, Beszel, Dozzle, Uptime Kuma.
- **Foco clave:** Hardening, compose aislados sin puertos de DB al host, backups Restic->R2 probados con restore, monitoreo dual y ADRs. Paneles admin SIEMPRE solo vía Tailscale.
- **Docs bajo demanda:** docs/PLAN_INFRAESTRUCTURA_v2.2.md, docs/GIT_WORKFLOW.md, docs/runbooks/backup-restore.md, adr/ADR-001-arquitectura-plataforma.md

## Reglas obligatorias (Gemini/Antigravity, Claude Code y OpenCode)
1. **Flujo Git estricto:** nunca trabajar directo sobre `main` ni modificar entornos `dev`/`prod` directamente. Crear rama (`feat/...`, `fix/...`, `docs/...`, `chore/...`) y abrir PR en GitHub.
2. **Commits atómicos y pequeños:** divide el trabajo en varios commits enfocados (< ~300 líneas de lógica por commit). Mensajes cortos en formato Conventional Commits (<=72 chars), ej.: `feat(platform): add health endpoint`.
3. **Seguridad:** jamás leer, imprimir ni commitear `.env`, secretos o datos reales de terceros.
4. **Ahorro de tokens:** lee solo los archivos necesarios para la tarea actual; ignora lockfiles, builds y datasets pesados.
5. **Trazabilidad:** al cerrar un hito o decisión importante, sugiere una breve actualización en `../docs-hub/content/build-log/`.
