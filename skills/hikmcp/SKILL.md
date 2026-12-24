# HikMCP — instalar, configurar y dar de alta equipos

Usa este skill cuando alguien dice: "tengo este repo", "ajústalo", "instala
aquello", "configura el MCP", "agrega un sitio/dispositivo/cámara", o cuando
una tool falla con un error de configuración (`*_NOT_CONFIGURED`,
`HD_PROFILE_MISSING`, `Unknown gateway`, `Unknown device`).

## Flujo

1. **Instalar**: `pnpm bootstrap` (build + selfcheck, único comando).
   Si algo no aparece: `pnpm selfcheck` antes que nada. Su salida es pegable
   en un ticket (nombra variables, nunca valores). Si el problema es la vía UI:
   `pnpm hikui-check` (valida venv, Playwright y Chromium sin credenciales).
2. **Dar de alta secretos**: NUNCA pidas ni muestres credenciales en el chat.
   Todo secreto viaja solo al proceso local y termina en
   `secrets/devices/<alias>.env` (equipos) o en `secrets/hikcentral.env`,
   `secrets/hikpartnerpro.env` y `secrets/hikconnect.env` (plataformas), con
   permisos 600. Dos vías, el operador elige:
   - Panel local (recomendado): `pnpm setup-secrets`. Cubre plataformas y
     equipos, prueba sin reenviar el secreto guardado, permite editar/eliminar
     y se cierra con Finalizar o por inactividad. Solo `127.0.0.1` + token.
     "Probar todos" va en serie y aplica cooldown tras fallos para no bloquear
     la cuenta ISAPI; el badge muestra Verificado/Error y la fecha.
   - Terminal: `pnpm add-device` (ISAPI), `--central` (gateway HikCentral,
     `--alias default` o un alias extra), `--hpp` (nube Partner Pro),
     `--hkc` (nube Hik-Connect for Teams: AK/SK + host regional).
   Tú orquestas: di el comando exacto con alias y host ya puestos, sin ver
   jamás el secreto.
3. **Verificar**: `pnpm setup-secrets` (chips de estado) o
   `pnpm add-device --list`, luego `pnpm verify-registration`
   (35 `hc_*`, 47 `hd_*`, 18 `hpp_*`, 23 `hkc_*`; prompts 4 / 5 / 2 / 2) y `pnpm selfcheck`. Todo verde = listo.
   Si falla algo entre productos, llama `hik_doctor {}` antes de abrir cuatro
   doctores por separado; devuelve un informe único con `actions`.
   Topología: `pnpm inventory --probe` (modelo, serie, firmware y canales online).
   Para ver la flota: `pnpm inventory` (agrupado por `HIKDEVICE_SITE`, sin
   contraseñas).
   Si algo se cae después: `pnpm health` muestra el estado; `--save` guarda
   una foto y `--diff` dice qué cambió. `hik_doctor` añade "desde tu última visita".
   Canales offline esperados: `pnpm health baseline set --device <nvr> --all-offline`
   (o `--channels 1,3-16`); `list`/`clear` para revisarlos.
   Alertas: `pnpm health alert` avisa solo de transiciones (un canal nuevo
   inesperado, una cámara nueva offline, un equipo a critical); el baseline evita
   que los 15 canales del NVR suenen. Programa con `pnpm health schedule print`
   o `install --yes` (Windows); `pnpm health report --weekly` genera HTML+CSV;
   `--notify` envía por email/Telegram (config en `secrets/notifications.env`).
4. **"No tengo ese X, ¿lo agregamos?"**: ante `Unknown gateway 'y'`
   → ofrece `pnpm add-device --central --alias y --host <IP>`.
   Ante `Unknown device 'y'` / `HD_PROFILE_MISSING`
   → ofrece `pnpm add-device --alias y --host <IP>`.
   El error ya trae los nombres; solo rellena el host si lo sabes.

## Reglas duras

- La contraseña/appSecret NUNCA pasa por el chat, el modelo ni logs. Si el
  operador la pega igual, no la repitas ni la cites: redirígelo a
  `pnpm setup-secrets` (panel) o a `pnpm add-device` (terminal).
- Video = solo URLs. Nada de descargar binarios salvo `pnpm setup-player
  --install` ejecutado a mano por el operador.
- `pnpm doctor` y `pnpm setup` son builtins que tapan scripts: los comandos
  reales son `pnpm selfcheck` y `pnpm bootstrap`.
- Sin credenciales no hay fracaso: los servers arrancan sin ellas y fallan
  con `isError` nombrando variables. Un doctor que exige credenciales no
  puede reportar que ese es el problema.

## Referencia rápida

`pnpm bootstrap` · `pnpm selfcheck` · `pnpm verify-registration` ·
`pnpm setup-secrets` y `pnpm add-device [--central|--hpp|--hkc|--list]` · `pnpm setup-player`
(diagnóstico; solo `--install` descarga) · `pnpm hikui-check` · `pnpm inventory` · `pnpm listen-events`
(receptor push en `0.0.0.0:8899`, nunca `127.0.0.1`).
- Evidencia para un ticket: pnpm evidence (inventario, hik_doctor, health, audit y ZIP; redactado).\nDetalle técnico: `AGENTS.md` del repo.
