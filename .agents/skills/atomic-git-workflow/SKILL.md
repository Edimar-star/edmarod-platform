---
name: atomic-git-workflow
description: >-
  Ejecutar el flujo obligatorio de ramas, commits atómicos cortos (Conventional Commits),
  verificación de tamaño de diff, apertura de PRs con gh y registro de hitos en docs-hub
  para el ecosistema edmarod.com. Activar antes de commitear, crear ramas o abrir PRs.
---

# Flujo Git Atómico y PRs (`edmarod.com`)

## Pasos obligatorios
1. **Verificar rama actual:** nunca commitear nuevas features directo en `main`. Si estás en `main`, crear rama:
   `git checkout -b <feat|fix|docs|chore|refactor>/<tema-corto>`
2. **Auditar cambios antes de commitear:**
   - Ejecutar `git status -s` y `git diff --stat`.
   - Confirmar que no exista ningún `.env`, llave o secreto en los archivos modificados.
   - Si hay cambios mezclados (ej. código + tests + docs, o >300 líneas de lógica), dividir en commits separados usando `git add <archivo>` o `git add -p`.
3. **Crear commits atómicos con mensajes cortos (<=72 chars):**
   - Formato: `<tipo>(<alcance>): <resumen corto en imperativo>`
   - Ejemplo de secuencia limpia en una misma rama:
     1. `feat(excel): add yaml rule loader`
     2. `test(excel): add unit tests for schema errors`
     3. `docs(excel): update demo usage in README`
4. **Abrir Pull Request con GitHub CLI:**
   - `git push -u origin <rama>`
   - `gh pr create --fill` (resumen corto: qué cambia, cómo se probó, impacto en `dev`/`prod`).
5. **Registrar hito (solo si es relevante):**
   - Si el PR cierra una fase o decisión técnica, proponer una entrada breve en `C:\dev\edmarod\docs-hub\content\build-log\`.
