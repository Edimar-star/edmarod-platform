# Plan de infraestructura, documentación y portafolio (`edmarod.com`)

**Versión:** 2.2  
**Fecha:** 29 de noviembre de 2026  
**Dominio:** `edmarod.com`  
**VPS contratado:** Ubuntu 26.04 LTS · **32 GB RAM · 500 GB SSD**  
**Carpeta local de repositorios:** `C:\dev\edmarod` (multi-repo independiente para GitHub)

> **Cambios clave respecto a la v2.1:**
> - **Política estricta de Git, ramas y commits atómicos:** prohibidos los mega-commits y los cambios directos en entornos `dev`/`prod`. Todo cambio pasa por ramas, múltiples commits pequeños/enfocados y Pull Requests.
> - **Nuevo Proyecto 6 — Engineering Docs Hub (`docs.edmarod.com`):** plataforma dedicada a documentar continuamente lo que se construye (devlog, arquitectura, ADRs, guías y changelogs), alojada en Cloudflare Pages.
> - **Herramienta interna de desarrollo — Dev Console (`dev-console/`):** panel local exclusivamente para desarrollo que gestiona los proyectos, sus ramas/PRs y las sesiones de IA asociadas, con acceso de **solo lectura** hacia los entornos remotos (nunca realiza cambios directos en `dev`/`prod`).

---

## 1. Objetivo general

Construir una infraestructura personal que funcione como una **Engineering Platform** completa capaz de:

- alojar y operar **6 proyectos principales** (5 servicios/productos en VPS + plataforma viva de documentación en Cloudflare Pages) activos 24/7;
- desplegar de forma reproducible con imágenes inmutables (`sha-<commit>`) y CI/CD fuera del VPS;
- mantener trazabilidad impecable en Git mediante ramas, **commits atómicos pequeños** y Pull Requests;
- aislar cada proyecto a nivel de red Docker, límites CPU/RAM y base de datos;
- respaldar y probar restauraciones con Restic → Cloudflare R2;
- monitorizar cada proyecto interna y externamente sin punto único de fallo;
- gestionar localmente el desarrollo y las sesiones de IA desde un panel privado (`dev-console`);
- presentar el trabajo en un portafolio público (`edmarod.com`) con demos accesibles en máximo 2 clics.

### Principio central

> Los proyectos no solamente deben existir: deben estar bien versionados, documentados paso a paso, desplegados, observables y demostrables.

---

## 2. Separación conceptual del ecosistema `edmarod.com`

```text
┌──────────────────────────────────────────────────────────────────────┐
│              ENTORNO LOCAL DE DESARROLLO (Solo máquina local)        │
│                                                                      │
│   dev-console (localhost)                                            │
│   · Gestión de repos en C:\dev\edmarod · Ramas & PRs                 │
│   · Sesiones de IA por proyecto · Alerta de commits grandes          │
│   · Solo lectura sobre estado de dev/prod (cero cambios directos)    │
└──────────────────────────────────┬───────────────────────────────────┘
                                   │ git push (ramas) -> GitHub PRs
┌──────────────────────────────────▼───────────────────────────────────┐
│                 CAPA PÚBLICA EXTERNA (Cloudflare Edge)               │
│                                                                      │
│   edmarod.com (Portafolio) · status.edmarod.com (Live Status)        │
│   docs.edmarod.com (Proyecto 6: Docs & Build Log)                    │
│   Alojados en Cloudflare Pages / Workers (Sin SPOF)                  │
└──────────────────────────────────┬───────────────────────────────────┘
                                   │ Enlaces / Healthchecks / Tunnel
┌──────────────────────────────────▼───────────────────────────────────┐
│              ENGINEERING PLATFORM (VPS 32 GB RAM / 500 GB SSD)       │
│                                                                      │
│   Cloudflare Tunnel · Traefik · Coolify · Docker                     │
│   PostgreSQL · Redis · Restic (R2) · Beszel · Dozzle · Uptime Kuma   │
└──────────────────────────────────┬───────────────────────────────────┘
                                   │ Redes y DBs aisladas
      ┌──────────────┬─────────────┼─────────────┬──────────────┐
      ▼              ▼             ▼             ▼              ▼
  WeGotYou        Data/ML     Excel Engine  Support App   Platform Docs
```

---

## 3. Estándar de Git: Ramas, PRs y Commits Atómicos *(Obligatorio)*

Este estándar aplica a **todos los repositorios** de `C:\dev\edmarod`.

### Regla de oro de entornos
- **Nunca se modifican archivos ni configuraciones directamente sobre el VPS en `dev` o `prod`** (salvo aprovisionamiento inicial documentado o emergencia registrada en runbook y luego llevada a Git).
- **Rama `main` protegida:** prohibido hacer push directo a `main`. Todo cambio entra por **Pull Request**.
- **Flujo de ramas:**
  ```text
  feature/fix/docs branch  ──►  Commits atómicos  ──►  Pull Request  ──►  CI Checks  ──►  Merge (dev / main)  ──►  Deploy
  ```

### Regla de Commits Atómicos (cero mega-commits)
No se permiten commits masivos (ej. miles de líneas mezclando features, refactors y docs). En su lugar:

1. **Un cambio lógico = un commit:** si estás implementando un endpoint, agregando tests y actualizando documentación, se generan commits separados y ordenados para poder seguir la evolución paso a paso.
2. **Tamaño saludable:** apuntar a commits pequeños y revisables (idealmente **< 200–300 líneas** de lógica por commit, excluyendo archivos autogenerados como lockfiles).
3. **Mensajes cortos y enfocados (Conventional Commits):** título en imperativo de máximo **72 caracteres**, formato `<tipo>(<alcance>): <resumen corto>`.
   - `feat(excel): add yaml rule validation`
   - `fix(worker): handle healthcheck timeout`
   - `docs(adr): document atomic commit workflow`
   - `chore(docker): enable json log rotation`
   - `test(wegotyou): add auth middleware unit tests`
   - `refactor(support): switch sqlalchemy dialect to postgres`
4. **Beneficios directos:** historial limpio para entrevistas técnicas en GitHub, `git revert`/`git bisect` quirúrgicos, code reviews rápidos y trazabilidad clara de qué hizo cada sesión de desarrollo o IA.

*(Ver guía operativa y plantilla en `platform/docs/GIT_WORKFLOW.md`.)*

---

## 4. Los 6 proyectos principales

El portafolio (`edmarod.com`) y la herramienta interna local (`dev-console`) no cuentan dentro de estos seis proyectos públicos.

### Proyecto 1 — WeGotYou
- **Dominio:** `wegotyou.edmarod.com` (Demo web/Expo Web, `/api`, `/docs`)
- **Enfoque:** Marketplace de servicios (React Native/Expo, backend, auth, KYC, pagos, realtime, PostgreSQL, Redis, IA con rate limiting y tope de gasto).
- **Demo pública:** datos ficticios con reseteo diario + video real 30–90 s de la app móvil.

### Proyecto 2 — Engineering Platform
- **Dominio público (docs/showcase):** `platform.edmarod.com`
- **Paneles administrativos:** **nunca públicos**, acceso únicamente por Tailscale (Coolify, SSH, Beszel, Dozzle, Uptime Kuma).
- **Enfoque:** Docker, Coolify, Traefik, Cloudflare Tunnel/WAF/Workers/R2, GitHub Actions, GHCR con tags inmutables, Restic + pruebas de restore y observabilidad dual.

### Proyecto 3 — Data / ML Platform
- **Dominio:** `data.edmarod.com`
- **Enfoque:** Python, ETL, datos geoespaciales (incendios, clima, NDVI), Parquet, DuckDB (aprovechando los 500 GB SSD locales para datasets activos), AWS/R2 para datos fríos, ML y visualización interactiva.

### Proyecto 4 — Excel Automation Engine *(Proyecto Piloto)*
- **Dominio:** `excel.edmarod.com`
- **Enfoque:** Python modular, reglas YAML, validación y transformación de Excel, testing y Docker.
- **Rol en el plan:** proyecto piloto de Fase 4 para validar toda la tubería CI/CD → GHCR → Coolify → `/health` → rollback → Live Status en pocos días.

### Proyecto 5 — WhatsApp / Support Platform
- **Dominio:** `support.edmarod.com`
- **Enfoque:** React, TypeScript, Flask, SQLAlchemy, **PostgreSQL** *(recomendado migrar desde MySQL vía SQLAlchemy para unificar motor SQL y backups)*, Socket.IO y webhooks.
- **Demo pública:** modo simulado sin exponer cuentas reales de Meta/WhatsApp, con reseteo periódico.

### Proyecto 6 — Engineering Docs Hub *(Nuevo)*
- **Dominio:** `docs.edmarod.com`
- **Repositorio:** `docs-hub/`
- **Hosting:** **Cloudflare Pages** (fuera del VPS, $0/mes, siempre disponible).
- **Propósito:** documentar de forma continua y estructurada todo lo que se diseña, construye, rompe y resuelve en el ecosistema `edmarod.com`.
- **Qué contiene:**
  - **Build Log / Devlog:** bitácora cronológica de avances por proyecto y fase;
  - **Arquitectura y ADRs:** índice navegable de decisiones técnicas con diagramas Mermaid;
  - **Guías y Runbooks públicos:** cómo funciona el CI/CD, estrategia de backups, estándares de Git/PRs y operación;
  - **Changelogs:** resumen legible de los hitos y PRs relevantes de cada proyecto.
- **Stack recomendado:** **Astro Starlight** (o MkDocs Material / Docusaurus) con búsqueda estática integrada, Markdown/MDX y despliegue automático tras cada PR a `main`.

---

## 5. Herramienta interna (Solo desarrollo): Dev Console (`dev-console/`)

Herramienta privada que corre **exclusivamente en tu máquina local (`localhost`)** para centralizar la gestión de desarrollo sin romper el flujo de ramas y PRs.

### Principio de seguridad estricto
> **`dev-console` NUNCA modifica entornos `dev` o `prod` en el VPS.** Toda mutación de código ocurre localmente en una rama Git, se divide en commits atómicos y llega a `dev`/`prod` únicamente mediante Pull Requests en GitHub y pipelines de CI/CD.

### Capacidades clave
1. **Panel de estado de los repositorios locales (`C:\dev\edmarod/*`):**
   - Rama activa, archivos modificados y resumen de `git status` en los 8 repositorios;
   - **Indicador de higiene de commits:** alerta visual cuando el diff local crece demasiado (ej. >300 líneas o múltiples carpetas mezcladas) para sugerir dividir en commits atómicos antes de hacer commit;
   - Estado de PRs abiertos y pipelines de GitHub Actions (consultados vía GitHub CLI `gh` / API).
2. **Gestión de sesiones de IA por proyecto:**
   - Registro local (SQLite o JSON versionable localmente) de sesiones de IA (Antigravity, Gemini/AI Studio, NotebookLM, Colab) vinculadas a cada proyecto y rama;
   - Campos por sesión: proyecto, rama/PR asociado, herramienta de IA, objetivo, estado (`active`, `paused`, `completed`), notas/decisiones tomadas y enlace de referencia;
   - Generación rápida de borradores de entrada para el **Build Log** de `docs-hub/`.
3. **Asistente de flujo Git & PRs (solo local):**
   - Creación estandarizada de ramas (`feat/...`, `fix/...`, `docs/...`);
   - Seguimiento visual del checklist **Project Ready (Nivel 1 / Nivel 2)** por proyecto;
   - Acceso rápido para abrir el PR en GitHub.
4. **Vista de salud remota (estrictamente solo lectura):**
   - Consume el JSON público de `status.edmarod.com/api/status` para ver el estado en vivo de producción sin almacenar credenciales de administración del VPS.

### Stack y enfoque incremental
- Web local ligera (ej. React/TypeScript + pequeño backend local Node/Python con SQLite leyendo Git y `gh`).
- Se construye de forma **incremental** (MVP funcional cuando ya tengas 1–2 proyectos activos) para no violar el principio `Projects > Tooling complexity`.

---

## 6. Portafolio (`edmarod.com`) y Live Status (`status.edmarod.com`)

- **Portafolio (`edmarod.com`):** alojado en **Cloudflare Pages** (fuera del VPS). Presenta los 6 proyectos con plantilla consistente (Overview, Live Demo en ≤2 clics, Architecture, Tech, Key Features, Engineering Challenges, CI/CD, Observability, Repo, Docs y video 30–90 s).
- **Status Page (`status.edmarod.com`):** alimentada por un **Cloudflare Worker** (`platform/worker-status/`) que hace healthchecks cada 5 min a los proyectos, guarda historial en KV/D1, notifica cambios de estado a **Telegram** y expone JSON público para `status.edmarod.com` y las tarjetas del portafolio.
- **Cero exposición sensible:** nunca publicar IPs, CPU/RAM internas, nombres de contenedores privados ni endpoints de administración.

---

## 7. Infraestructura, VPS (32 GB / 500 GB) y Seguridad

### Presupuesto de recursos (VPS 32 GB RAM / 500 GB SSD)
- **RAM:** SO+Docker+Tailscale (2–3 GB) · Plataforma (4–6 GB) · 5 servicios activos 24/7 (8–12 GB) · Margen libre para picos, DuckDB/ML y pruebas de restore (11–18 GB).
- **Disco (500 GB SSD):** SO+Docker+logs rotados (40–60 GB) · DBs/volúmenes (50–100 GB) · Datasets activos Data/ML (50–100 GB) · Staging backups (30–50 GB) · Espacio libre reservado (>25% obligatorio).
- **Operación 24/7:** con 32 GB de RAM todos los proyectos públicos permanecen encendidos 24/7 (sin apagado programado que afecte el uptime).

### Seguridad y aislamiento
- **Exposición:** Cloudflare Tunnel (`cloudflared`, 0 puertos públicos en el VPS) o UFW restringido estrictamente a las IPs oficiales de Cloudflare en `443`.
- **Administración privada:** SSH, Coolify, Beszel, Dozzle y Uptime Kuma únicamente vía **Tailscale**.
- **Aislamiento:** 1 usuario y 1 base de datos dedicada por proyecto en PostgreSQL, redes Docker separadas, `mem_limit`/`cpus` obligatorios y rotación global de logs (`10m x 3`).
- **Backups 3-2-1:** `pg_dump` + config crítica → Restic cifrado → **Cloudflare R2** (retención 7d/4w/3m) + prueba mensual obligatoria de restore (`03-test-restore.sh`).
- **Demos públicas:** reseteo automático diario de datos de prueba + rate limiting + **tope duro mensual** en APIs de IA.

---

## 8. Mapa completo de repositorios (`C:\dev\edmarod`)

Cada carpeta es un repositorio Git independiente conectado a GitHub:

| Repositorio | Tipo | Dominio / Destino | Hosting |
|---|---|---|---|
| `platform/` | Proyecto 2 (Plataforma) | `platform.edmarod.com` (docs) · Admin Tailscale | VPS + Cloudflare Worker |
| `portfolio/` | Escaparate público | `edmarod.com` | Cloudflare Pages |
| `docs-hub/` | Proyecto 6 (Documentación) | `docs.edmarod.com` | Cloudflare Pages |
| `excel-engine/` | Proyecto 4 (**Piloto**) | `excel.edmarod.com` | VPS (Coolify) |
| `wegotyou/` | Proyecto 1 | `wegotyou.edmarod.com` | VPS (Coolify) |
| `data-platform/` | Proyecto 3 | `data.edmarod.com` | VPS (Coolify) |
| `support-platform/` | Proyecto 5 | `support.edmarod.com` | VPS (Coolify) |
| `dev-console/` | Herramienta interna (solo dev) | `http://localhost:<puerto>` (privado) | Solo máquina local |

---

## 9. Definición de "Project Ready" (en dos niveles)

- **Nivel 1 — Publicable (MVP Live):** Repo con `README.md`, `.env.example`, flujo por ramas + commits atómicos, `Dockerfile` con límites, GHCR con tag `sha-<commit>`, HTTPS, `/health`, monitoreado en `status.edmarod.com`, demo con datos ficticios, página en portafolio y primera entrada en `docs.edmarod.com`.
- **Nivel 2 — Production-grade:** Lint + tests + static analysis en PRs, smoke test + rollback validado, backup + prueba real de restore, reseteo diario de demo (si escribe datos), ADRs, runbook y video real de 30–90 s.

---

## 10. Fases de implementación

```text
Fase 0-2: VPS (32 GB / 500 GB) + Plataforma base + Estándar Git/PRs
      ↓
Fase 3:   Portafolio v1 (edmarod.com) + Status Page + Docs Hub v1 (docs.edmarod.com)
      ↓
Fase 4:   PILOTO → Excel Automation Engine (valida todo el flujo PR -> GHCR -> VPS)
      ↓
Fase 5:   WeGotYou + MVP local de dev-console (gestión de repos y sesiones IA)
      ↓
Fase 6:   Data/ML Platform + Support Platform (PostgreSQL)
      ↓
Fase 7:   Engineering Platform showcase + videos 30-90s + cierre Nivel 2
      ↓
Fase 8:   Evolución opcional (Sablier solo staging, asistente IA público, métricas)
```

---

## 11. Principio final

```text
Projects & Traceable Engineering > Infrastructure or Tooling Complexity
```

Cada herramienta (infraestructura, documentación o `dev-console`) existe para darte velocidad, orden y evidencia verificable de tu trabajo. Si una pieza no aporta a eso en la fase actual, se pospone.

---

## Apéndice A — Checklist ejecutable para Fases 0 a 2

### Fase 0 — Cuentas, GitHub y Cloudflare
- [ ] Dominio `edmarod.com` gestionado en Cloudflare.
- [ ] Bucket `edmarod-backups` en Cloudflare R2 + token con permisos mínimos.
- [ ] Bot de Telegram (`@BotFather`) + `chat_id` listos.
- [ ] 2FA activado en GitHub, Cloudflare, Tailscale y proveedor del VPS.
- [ ] Crear los repositorios en GitHub y activar **Branch Protection en `main`** (requerir PR, sin force push).

### Fase 1 — Hardening VPS (32 GB RAM / 500 GB SSD)
- [ ] Actualizar Ubuntu 26.04 y activar `unattended-upgrades`.
- [ ] Crear usuario `deploy`, copiar llave SSH Ed25519 y deshabilitar `root` y passwords.
- [ ] Instalar y autenticar **Tailscale**.
- [ ] Configurar **UFW** (`default deny incoming`, permitir `tailscale0`).
- [ ] Instalar Docker y aplicar `compose/docker-daemon.json` (rotación de logs).
- [ ] Verificar `df -h`, `free -h` y crear swap de 4 GB.

### Fase 2 — Plataforma base
- [ ] Instalar **Coolify** accesible solo vía Tailscale.
- [ ] Configurar **Cloudflare Tunnel (`cloudflared`)** hacia Traefik.
- [ ] Levantar `compose/shared-services.yml` (PostgreSQL + Redis) y `compose/monitoring.yml` (Beszel, Dozzle, Uptime Kuma).
- [ ] Inicializar Restic en R2 (`restic init`), programar `02-backup-restic-r2.sh` y validar `03-test-restore.sh`.
- [ ] Publicar `platform/worker-status/` en Cloudflare Workers y conectar alertas a Telegram.
