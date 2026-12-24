## Qué cambia

## Gates

- [ ] `pnpm lint`
- [ ] `pnpm typecheck`
- [ ] `pnpm test` (¿cuántos tests nuevos?)
- [ ] `pnpm verify-registration` (25 / 15 / 8)

## Si añade una tool

Patrón de 5 pasos (`AGENTS.md`, Convenciones MCP): `TOOL_DEFS` →
`switch` de `runTool` → registro en `index.ts` → test de la lista →
test del gate. Marcar los tocados.

## Verificación en vivo (si aplica)

¿Contra qué equipo/firmware se probó? Lo no probado en vivo se marca
`live: false` y no se afirma como verificado.
