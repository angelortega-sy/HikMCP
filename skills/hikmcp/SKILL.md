# HikMCP — instalar, configurar y dar de alta equipos

Usa este skill cuando alguien dice: "tengo este repo", "ajústalo", "instala
aquello", "configura el MCP", "agrega un sitio/dispositivo/cámara", o cuando
una tool falla con un error de configuración (`*_NOT_CONFIGURED`,
`HD_PROFILE_MISSING`, `Unknown gateway`, `Unknown device`).

## Flujo

1. **Instalar**: `pnpm bootstrap` (build + selfcheck, único comando).
   Si algo no aparece: `pnpm selfcheck` antes que nada. Su salida es pegable
   en un ticket (nombra variables, nunca valores).
2. **Dar de alta secretos**: NUNCA pidas ni muestres credenciales en el chat.
   Todo secreto viaja solo al proceso local y termina en `secrets/<alias>.env`
   (600) o en el `.env` del repo. Dos vías, el operador elige:
   - Terminal: `pnpm add-device` (ISAPI), `--central` (gateway HikCentral,
     `--alias default` o un alias extra), `--hpp` (nube).
   - Navegador local: `pnpm add-device --web` (solo `127.0.0.1` + token de
     un uso; hoy solo ISAPI, central/HPP por terminal).
   Tú orquestas: di el comando exacto con alias y host ya puestos, sin ver
   jamás el secreto.
3. **Verificar**: `pnpm add-device --list`, luego `pnpm verify-registration`
   (29 `hc_*`, 37 `hd_*`, 18 `hpp_*`; prompts 4 / 5 / 2) y `pnpm selfcheck`. Todo verde = listo.
4. **"No tengo ese X, ¿lo agregamos?"**: ante `Unknown gateway 'y'`
   → ofrece `pnpm add-device --central --alias y --host <IP>`.
   Ante `Unknown device 'y'` / `HD_PROFILE_MISSING`
   → ofrece `pnpm add-device --alias y --host <IP>`.
   El error ya trae los nombres; solo rellena el host si lo sabes.

## Reglas duras

- La contraseña/appSecret NUNCA pasa por el chat, el modelo ni logs. Si el
  operador la pega igual, no la repitas ni la cites: redirígelo a `add-device`.
- Video = solo URLs. Nada de descargar binarios salvo `pnpm setup-player
  --install` ejecutado a mano por el operador.
- `pnpm doctor` y `pnpm setup` son builtins que tapan scripts: los comandos
  reales son `pnpm selfcheck` y `pnpm bootstrap`.
- Sin credenciales no hay fracaso: los servers arrancan sin ellas y fallan
  con `isError` nombrando variables. Un doctor que exige credenciales no
  puede reportar que ese es el problema.

## Referencia rápida

`pnpm bootstrap` · `pnpm selfcheck` · `pnpm verify-registration` ·
`pnpm add-device [--central|--hpp|--web|--list]` · `pnpm setup-player`
(diagnóstico; solo `--install` descarga) · `pnpm listen-events`
(receptor push en `0.0.0.0:8899`, nunca `127.0.0.1`).
Detalle técnico: `AGENTS.md` del repo.
