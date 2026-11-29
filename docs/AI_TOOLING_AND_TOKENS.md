# Guía de Multi-IA, Plugins, MCPs, Diseño y Ahorro de Tokens (`edmarod.com`)

## 1. Arquitectura de contexto para 3 IAs (sin duplicación)

| Herramienta | Archivo que lee automáticamente | Estrategia en `C:\dev\edmarod` |
|---|---|---|
| **Antigravity / Gemini CLI** | `AGENTS.md` (y `.agents/skills/*/SKILL.md`) | Lee `AGENTS.md` directo + skills bajo demanda (Progressive Disclosure). No duplicar en `GEMINI.md` para evitar carga doble. |
| **Claude Code** | `CLAUDE.md` | `CLAUDE.md` contiene solo `@AGENTS.md` (import nativo, cero desincronización). |
| **OpenCode** | `AGENTS.md` (y `opencode.json`) | Lee `AGENTS.md` de forma nativa. Copiar `opencode.example.json` al repo donde uses OpenCode. |

## 2. Estrategia real de ahorro de tokens

1. **Regla de los 2–3 MCPs máximo activos por sesión:** cada servidor MCP inyecta todos sus schemas de herramientas en el prompt del sistema en *cada* turno (puede costar 3k–10k tokens/turno sin usarse). Activa solo los MCPs relevantes para la tarea actual.
2. **Preferir CLIs sobre MCPs verbosos cuando sea posible:**
   - Usa **`gh` (GitHub CLI)** en terminal en lugar de un MCP de GitHub con 40+ herramientas.
   - Usa **`docker` / `wrangler` / `psql`** en terminal cuando necesites acciones puntuales.
3. **`AGENTS.md` corto (< 80 líneas) + lectura bajo demanda:** nunca pegar el plan completo dentro de `AGENTS.md`. Mantener solo reglas inviolables y enlaces a `docs/`.
4. **Exclusiones estrictas (`.geminiignore` y `.claudeignore`):** ya configuradas en raíz y en los 8 repos para excluir `node_modules/`, `.venv/`, lockfiles, `.parquet`, `.xlsx`, `.dump` y secretos.
5. **Salidas compactas de comandos:** usar `pytest -q --tb=short`, `git diff --stat` antes de diffs largos, y herramientas como **RTK (Rust Token Killer)** si trabajas mucho en CLI.
6. **Búsqueda semántica / por símbolos (para repos que crezcan):** considerar **Serena MCP** (basado en LSP) para leer solo funciones/símbolos puntuales en lugar de archivos completos de 1,000 líneas.
7. **Higiene de sesiones y selección de modelos:**
   - 1 rama / tarea = 1 sesión limpia; usar `/compact` tras cerrar subtareas.
   - Modelos rápidos/ligeros (Gemini Flash, Claude Haiku, modelos rápidos en OpenCode) para boilerplate, tests sencillos y formateo; modelos de razonamiento profundo solo para arquitectura, seguridad y debugging complejo.

## 3. MCPs y Plugins recomendados por área

### Documentación exacta y ahorro de errores (Imprescindible)
- **Context7 MCP:** inyecta documentación oficial y actualizada por versión exacta (Astro Starlight, Expo/React Native, Flask, SQLAlchemy, DuckDB, Traefik). Ahorra tokens evitando código desactualizado y ciclos de error.

### Infraestructura y nube (`edmarod.com`)
- **Cloudflare MCP / Plugin:** gestionar Workers (`status.edmarod.com`), Pages (`edmarod.com`, `docs.edmarod.com`), KV, D1 y R2 directamente.
- **PostgreSQL MCP (solo lectura en local/dev):** útil al desarrollar `wegotyou` y `support-platform` contra tu DB local (nunca con credenciales de escritura de producción).

### Diseño UI/UX, Portafolio y verificación visual
- **Figma MCP / Plugin:** convertir diseños y variables/tokens de Figma a código limpio y consistente.
- **Mobbin MCP / Plugin:** biblioteca de +600,000 pantallas reales de producción para inspirar flujos de **WeGotYou (móvil/web)**, **Support Platform** y **Portafolio**.
- **Chrome DevTools MCP / Playwright MCP:** permite a la IA abrir `localhost`, tomar capturas, inspeccionar CSS/responsive y leer errores de consola reales.
- **Diagramas en texto (Mermaid + Excalidraw):** versionables en Git dentro de `docs-hub/` y `platform/adr/` sin binarios pesados.
- **Sistema de diseño rápido:** Tailwind CSS + **shadcn/ui** (para `portfolio`, `support-platform`, `dev-console`) y **Astro Starlight** (para `docs-hub`).

### Revisión de repositorios para NotebookLM / AI Studio
- **Repomix:** empaqueta un repositorio limpio (respetando `.gitignore`) en un solo archivo Markdown/XML cuando quieras subir el contexto completo a NotebookLM para preparar entrevistas o documentación.
