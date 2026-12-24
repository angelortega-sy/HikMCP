# Contribuir — HikMCP

## Requisitos

Node >= 22.12, pnpm 10.34.6. Clon limpio: `pnpm -r --if-present build` primero
(los servers resuelven `@hikmcp/shared` desde `dist/`, no del fuente).

## Gates (en este orden)

`pnpm lint` → `pnpm typecheck` → `pnpm test`

Foco por paquete:

```sh
pnpm --filter @hikmcp/shared exec vitest run test/<file>.test.ts
```

## Reglas

- Secretos solo por env / `secrets/*.env`. Nada en prompts, logs ni snapshots.
  `pnpm lint` bloquea `.env`, `config.local.json`, `.pem`, `.key` trackeados.
- Solo lectura por defecto. Toda escritura = `confirmed` + `dry_run` + respeto
  a `*_READONLY=1`. El valor crudo del firmware se conserva pero siempre con
  su traducción al lado (ver `AGENTS.md`, regla "el agente nunca ve un código crudo").
- Añadir una tool = `TOOL_DEFS` → `switch` de `runTool` → línea de registro en
  `index.ts` → test de la lista → test del gate. Los cinco, en ese orden.
- Si añades una env var, añádela a `pnpm selfcheck`.
- Tras un build con la sesión MCP viva: `opencode service restart`.

## Release

1. Bumpea `VERSION` en `packages/shared/src/version.ts` (fuente única).
2. Sincroniza los 7 `package.json` a ese número.
3. `pnpm check-versions` (también corre en CI).
4. Tag `vX.Y.Z`. Regla: **1.1.0** funciones nuevas compatibles,
   **1.0.1** fixes/rendimiento/docs sin cambiar API, **2.0.0** solo si
   rompes compatibilidad.
