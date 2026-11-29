# Estándar de Git, Ramas y Commits Atómicos (`edmarod.com`)

## 1. Reglas de oro
1. **Nunca hacer cambios directos en los servidores `dev` o `prod`.**
2. **Nunca hacer push directo a `main`.** Todo cambio entra vía Pull Request (PR).
3. **Commits atómicos y pequeños:** evitar commits gigantes (miles de líneas). Dividir cada cambio lógico en su propio commit con mensaje corto y claro.

## 2. Convención de ramas
```text
feat/<descripcion-corta>      # nueva funcionalidad
fix/<descripcion-corta>       # corrección de bug
docs/<descripcion-corta>      # documentación, ADRs, build logs
chore/<descripcion-corta>     # configuración, CI/CD, dependencias
refactor/<descripcion-corta>  # refactor sin cambio funcional
```

Ejemplo:
```bash
git checkout -b feat/excel-yaml-validator
```

## 3. Convención de commits (Conventional Commits)
Formato: `<tipo>(<alcance>): <mensaje corto en imperativo (<= 72 caracteres)>`

Ejemplos buenos (enfocados y trazables):
```text
feat(excel): add yaml schema parser
feat(excel): add upload size limit middleware
test(excel): add unit tests for invalid columns
docs(excel): document demo endpoints and sample files
```

Ejemplos a evitar:
```text
update project (9,842 lines changed)
fix stuff
wip final final 2
```

## 4. Cómo dividir cambios antes de commitear
- Usar `git status` y `git diff --stat` antes de cada commit.
- Usar `git add -p` (patch mode) si editaste dos cosas distintas en el mismo archivo.
- Si un commit supera ~300 líneas de lógica o mezcla responsabilidades (ej. backend + docs + refactor), divídelo en commits consecutivos antes de abrir el PR.
- En GitHub, usar **Rebase and merge** o **Merge commit** cuando los commits son atómicos y limpios (usar Squash solo si la rama tuvo commits de prueba/ruido).

## 5. Activar la plantilla de mensaje en cualquier repo local
```powershell
git config commit.template C:\dev\edmarod\platform\docs\gitmessage.txt
```
