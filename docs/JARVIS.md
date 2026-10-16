# Jarvis — monitor de estado (visión futura · Fase 4)

**Estado:** documento de visión. **Nada de esto está implementado.** Existe para fijar
la idea y para dejar claro que el trabajo real de Fase 4 no es "otro protocolo", sino
**componer tools que ya existen**. Cuando se implemente, esta página pasa a describir
lo que hay, no lo que podría haber.

Pilar 4 del roadmap (`docs/ROADMAP-UNIFICACION.md`).

---

## Qué es Jarvis

Un proceso que **vigila el estado de la instalación** (grabadores, cámaras, discos,
Recording Server, acceso) y avisa cuando algo se tuerce. Hoy eso es una consulta
manual: alguien pregunta y el modelo llama a las tools de salud. Jarvis le da a eso un
**reloj** y una **memoria** — mira solo, sin que se lo pidan, y recuerda qué vio la vez
anterior.

No es un modelo nuevo ni un agente autónomo que escribe. Es un **bucle de observación**
sobre las mismas tools read-only y los mismos gates que ya usa el usuario.

## Principio de diseño

1. **Jarvis compone, no reimplementa.** Cada veredicto que emite sale de una tool que
   ya existe y ya está probada. Jarvis no habla ISAPI ni Artemis por su cuenta.
2. **Vigila por defecto; escribe solo si alguien lo autoriza.** Observar es read-only.
   Cualquier paso que cambie algo pasa por el modelo unificado de confirmación
   (`confirmed:true` + `dry_run`, `docs/CONTRATO-TOOLS.md`).
3. **Un fallo parcial no es un fallo.** Igual que `hd_site_health`/`hc_site_health`: si
   un equipo no responde, se reporta como `unreachable` y la ronda sigue. Un equipo
   muerto no puede tumbar el vigilante (si no, Jarvis se queda ciego justo cuando más
   hace falta).
4. **Es un script, no una tool MCP.** Misma regla que `add-device` y `listen-events`:
   un server MCP lo arranca el cliente y vive dentro de su sesión stdio, y este repo no
   abre puertos de larga vida ahí dentro. Jarvis es explícito, visible en una terminal
   o como servicio, y muere con Ctrl-C.

## Las piezas que ya existen

Jarvis no parte de cero. Estas tools ya están hechas y probadas:

| Pieza | Qué aporta | Vista |
| --- | --- | --- |
| `hc_site_health` | versión de plataforma, grabadores, cámaras online/caídas; cada finding trae `drill_into`. **No ve el disco** (→ `NO_DISK_TELEMETRY` con las IPs). | HikCentral (gateway) |
| `hd_site_health` | disco real, SMART, causa de cada cámara caída, alarmas si se piden. | ISAPI (el equipo) |
| `hd_fleet_health` | la ronda del NOC: corre `hd_site_health` en **todos** los perfiles y devuelve veredicto por equipo + rollup de flota. Inalcanzable → `unreachable` y flota `critical` (sitio ciego). | multi-equipo |
| `hpp_site_health` | salud cloud agregada (conteos online/offline/unknown, seriales offline). Único server que necesita internet; sin telemetría de disco. | HikPartner Pro |
| `hik_diagnose_all` | barrido masivo: todos los equipos/cámaras vía API + sondeo ISAPI en paralelo → **un informe priorizado** (equipos inalcanzables, cámaras offline, Recording Server central ausente → code 140). | UI + API |
| `hik_repair_run` | **asesor puro**: dado un síntoma, el `kind` de un issue de `hik_diagnose_all` o un code (p. ej. 140), devuelve el plan **ejecutable** — cada paso con su tool MCP, argumentos y si está `gated`. No ejecuta nada. | puente UI/API |
| `hik_diagnose` | mismo cruce pero para **un** objetivo (HikCentral, una IP o un nombre), traduciendo códigos `SYS[...]`. | puente UI/API |
| `pnpm listen-events` | receptor **push** (ISAPI Listening Mode): escucha en `0.0.0.0:8899`, imprime cada alarma y opcionalmente guarda imágenes (`--json`, `--save-images`). | ISAPI entrante |
| `hd_event_http_set` / `hd_event_http_test` / `hd_event_subscribe` / `hd_event_watch` | configuran y prueban el envío de eventos del equipo hacia Jarvis, y el armado por streaming. Comparten el parser con el receptor (`packages/shared/src/eventHttp.ts`). | ISAPI |

Las tools de salud se **complementan** y Jarvis explota eso: el gateway sabe cuántas
cámaras hay y cuáles caen pero no ve el disco; ISAPI ve el disco y la causa de cada
caída pero solo si ya sabes la IP — y `hc_site_health` te da esa IP.

## El bucle de Jarvis

```
  observar ──► correlacionar ──► decidir ──► proponer (gated) ──► avisar
     ▲                                                              │
     └──────────────────────── reloj / intervalo ───────────────────┘
```

1. **Observar** — ronda periódica: `hd_fleet_health` (los grabadores) y, si hay
   gateway/cloud, `hc_site_health` / `hpp_site_health`. Ronda profunda menos frecuente:
   `hik_diagnose_all`.
2. **Correlacionar** — cruzar las tres vistas del mismo equipo (gateway, ISAPI, cloud) y
   comparar con la ronda anterior para distinguir *un equipo caído* de *un sitio ciego*
   y de *un parpadeo*.
3. **Decidir** — aplicar umbrales (ya existen: `diskWarnPercent`/`diskCriticalPercent`.
   en `hd_site_health`) y la severidad de los findings (`critical` gana).
4. **Proponer** — para cada problema, pedir a `hik_repair_run` el plan ejecutable; Jarvis
   lo presenta con los pasos `gated` marcados. **Jarvis no ejecuta nada por sí solo**: la
   reparación sigue siendo una decisión de una persona, con `dry_run` primero.
5. **Avisar** — emitir la alerta (ver abajo) con el veredicto, la evidencia y el plan.

Los eventos push (`pnpm listen-events`) alimentan el mismo bucle en tiempo real: en lugar
de esperar al reloj, el equipo avisa y Jarvis reacciona a ese evento concreto (una
cámara que cae, una puerta forzada).

## Alertas y ejecución

- **Alertas**: un destino de salida (fichero de log, webhook, correo o la propia
  conversación del cliente MCP). Formato: qué, dónde, severidad, evidencia y el plan de
  `hik_repair_run`. Texto claro, sin inventar: si un dato falta (`NO_DISK_TELEMETRY`), se
  dice que falta.
- **Ejecución**: nada automático. El paso más lejos que llega Jarvis es **pedir
  confirmación** para un plan de reparación. Ejecutarlo es del humano (o del modelo en la
  conversación), con el gate unificado: `dry_run: true` siempre primero.

## Cómo se arrancaría

Como un script del repo, hermano de `add-device` y `listen-events` (p. ej.
`pnpm jarvis`), con opciones de intervalo, perfiles a vigilar y destino de alertas.
Reutiliza el umbrella/router como cliente MCP para no duplicar lógica de enrutado, y los
parsers de `packages/shared`. Se puede correr en una terminal (visible) o como servicio
del sistema, pero **nunca dentro de la sesión stdio de un server MCP**.

## Qué queda por decidir (al implementar)

- **Persistencia de estado**: dónde guarda Jarvis la ronda anterior (fichero JSON
  local, git-ignored) para poder decir "esto ha cambiado desde ayer".
- **Estado de flota**: cómo resume muchos equipos en un veredicto único sin perder el
  detalle por equipo (el `rollup` de `hd_fleet_health` es el punto de partida).
- **Antirruido**: deduplicar alertas repetidas y silenciar parpadeos (N rondas
  consecutivas antes de escalar).
- **Destino de alertas**: cuál es el mínimo útil (¿log + webhook?) y cómo se configura
  sin meter secretos en el repo.

## No-objetivos

- No es otro agente que "toma el control": es un vigilante.
- No reimplementa ISAPI/Artemis ni el router: los usa.
- No escribe sin `confirmed:true` + `dry_run`, ni ejecuta planes de reparación solo.
- No abre puertos de larga vida dentro de un server MCP.
