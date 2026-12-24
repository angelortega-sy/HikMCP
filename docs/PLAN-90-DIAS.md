# Plan de 90 días — HikMCP

**Ventana:** 28 de octubre de 2026 – 26 de enero de 2027  
**Estado:** aprobado; ejecución en sprints de dos semanas  
**Norte:** que un integrador pase de “hay un problema en este sitio” a “sé qué pasa, lo corregí con aprobación y dejé evidencia” en menos de 15 minutos.

## 1. Tesis

HikMCP no compite con HikCentral ni quiere ser un VMS. Es la **capa de operaciones local-first** que hace que un integrador Hikvision trabaje con agentes sin entregar credenciales a la nube:

- inventario real por sitio;
- salud con memoria y diff;
- diagnóstico agregado;
- evidencia redactada para el cliente;
- escrituras con política, confirmación y auditoría.

El cliente objetivo de estos 90 días es el **integrador pequeño (1–10 técnicos) con 5–50 sitios** y el MSP que ya vende soporte Hikvision. El trabajo que se le quita es el reporte manual, la visita innecesaria y el “¿esto estaba así ayer?”.

## 2. Estado de partida

- 4 servers MCP + umbrella: **143 tools** sin Hikui, **205** con Hikui.
- **1.137 tests** en HikMCP y **216** en Hikui; CI, lint, typecheck y selfcheck en verde.
- Panel único de credenciales con probar/editar/eliminar, cooldown y “Probar todos”.
- `hik_doctor`, política global de escritura (`HIKROUTER_READONLY`, allow-list, presupuesto), audit.
- `pnpm health --save/--diff`, `pnpm evidence`, `pnpm inventory --probe`.
- Hikui con annotations y los 24 `hik_api_*` marcados como deprecados.
- Limitaciones actuales: alertas manuales, sin instalador, sin informe de marca, sin multi-sitio formal, sin roles.

## 3. Principios

1. **Local-first:** las credenciales no salen de la máquina del operador. Nada de vault en la nube en estos 90 días.
2. **API-first, UI como fallback:** HikMCP resuelve por API; Hikui cubre lo que solo existe en la web.
3. **Solo lectura por defecto:** toda escritura exige `confirmed:true`, `dry_run:false` y pasa por la política del router.
4. **Evidencia reproducible:** cada informe se puede regenerar y no contiene secretos.
5. **Una cosa por sprint:** no añadir tools ni dashboards por añadir.

## 4. Fuera de alcance (90 días)

- Un VMS, videowall o dashboard permanente.
- Credenciales en la nube o multi-tenant SaaS.
- Soporte de Dahua, Axis u otras marcas.
- App móvil.
- Integración profunda con PSA (ConnectWise/Hudu) antes de tener clientes piloto.
- Añadir decenas de tools nuevas.

## 5. Líneas de trabajo

### A. Baseline operativo: distinguir “offline esperado” de “caído” (S1–S2)

**Estado:** implementado el 28 oct 2026 (`pnpm health baseline`, `.cache/health/baseline.json`, diff y `hik_doctor` con canales).

**Problema:** hoy un NVR sin cámaras conectadas reporta 15 canales offline como si fueran fallos. Eso destruye la confianza en las alertas.

**Entregables:**

- Metadatos por canal: `expected_offline`, `acknowledged_at`, `note`, `expected_since`.
- `pnpm health baseline` para marcar canales esperados (por alias y por `channel id`).
- `pnpm health` y `pnpm health --diff` separan `offline_expected` de `offline_unexpected`.
- `hik_doctor` y `evidence` muestran la misma distinción.
- Migración: los canales sin baseline siguen contando como inesperados, pero el informe explica cómo marcarlos.

**Aceptación:** un NVR sin cámaras muestra “15 esperados, 0 caídos”; al conectar una cámara y perderla, aparece como caída inesperada en el siguiente diff.

**Tests:** fixtures de canal esperado/inesperado, diff sin ruido, baseline persistido en `.cache/health/` (sin secretos).

### B. Salud programada y alertas (S2–S4)

**Entregables:**

- `pnpm health --save` programable desde Windows Task Scheduler y cron (`pnpm schedule install|remove|status`).
- Motor de transiciones: alerta solo cuando un estado empeora, no en cada ejecución.
- Canales de salida: webhook genérico JSON, Slack/Teams y Telegram; email SMTP como opción.
- Deduplicación y backoff; un sitio caído no genera 50 mensajes.
- Informe semanal HTML autocontenido + CSV.
- Configuración de alertas en `.env`/`config/alerts.json`; los webhooks y contraseñas SMTP nunca se imprimen.

**Aceptación:** siete días desatendidos, sin alertas duplicadas, con un mensaje claro por transición y un informe semanal que se pueda enviar tal cual.

**Estado (28 oct 2026):** motor de transiciones, `pnpm health alert`, cooldown/deduplicación, webhook Slack/Teams, `pnpm health schedule install|remove|status` e informe semanal HTML+CSV implementados. S3–S4 cerrado con Telegram (tarea diaria a las 10:30 y prueba real recibida); email/SMTP queda pendiente hasta tener credenciales y no bloquea el cierre. La observación de 7 días queda como seguimiento.

**Riesgo:** fatiga de alertas. Mitigación: baseline de A, severidad, agrupación por sitio y “silenciar hasta”.

### C. Instalación y onboarding (S4–S6)

**Entregables:**

- `pnpm onboard`: asistente que comprueba Node, build, secretos, clientes MCP y primer `health --save`.
- Paquete portable para Windows (ZIP + `install.ps1`) y, si el tiempo alcanza, MSI/winget.
- Servicio o tarea programada para salud, con logs en `.cache/logs/`.
- Guía de instalación en una máquina limpia y guion de desinstalación.
- `pnpm doctor --fix` solo para problemas seguros (build, `.env` vacío, `dist` viejo).

**Aceptación:** Windows limpio → primer `selfcheck` verde y primer health guardado en menos de 15 minutos, sin pedir credenciales por chat.

### D. Evidencia y reportes con marca (S6–S8)

**Entregables:**

- `pnpm evidence --brand <archivo>`: logo, nombre de empresa, color y pie de página.
- Informe HTML cliente-ready con portada, resumen ejecutivo, topología, salud, diff, acciones y anexo técnico.
- Exportación PDF opcional usando el navegador ya instalado; si no hay, HTML.
- `evidence` incluye baseline, salud y topología por defecto; capturas UI solo con opt-in.
- Manifest SHA-256 y garantía de que no se copian `secrets/`.

**Aceptación:** un ticket de cliente se genera en menos de 5 minutos, no contiene contraseñas y se puede enviar sin editarlo.

### E. Multi-sitio, topología y rotación (S8–S10)

**Entregables:**

- Modelo sitio → NVR → canales/cámaras → estado, modelo, serie y firmware.
- `pnpm inventory --probe --write` y exportación CSV/JSON sin secretos.
- Alertas y diffs por sitio, no solo por equipo.
- Recordatorio de rotación por edad de credencial y por última verificación.
- `pnpm inventory --rotate <alias>` que guía el cambio sin exponer el secreto.

**Aceptación:** tres sitios y treinta equipos gestionados desde el mismo panel/CLI, con rotación visible y exportación limpia.

### F. Gobernanza y aprobaciones (S10–S11)

**Entregables:**

- Presets de política: `readonly`, `operator`, `admin`, además de la allow-list actual.
- Registro de quién aprobó una escritura (operador/sesión) y por qué.
- Confirmación explícita en el cliente MCP para acciones destructivas.
- Prueba de que ninguna escritura puede saltarse la política del router.

**Aceptación:** una escritura denegada queda auditada; una aprobada queda atribuida; no hay ruta alternativa sin pasar por la política.

**Estado (12 dic 2026):** implementado. `HIKROUTER_POLICY=readonly|operator|admin`, `approval:{reason, by?}` anunciado en el `inputSchema` y exigido por el router en cada destructiva, y audit con `operator`/`session`/`approval_by`/`approval_reason`. Un preset desconocido cae a `readonly`.

### G. Integraciones (S11–S12)

**Entregables:**

- Webhook genérico documentado (evento, sitio, severidad, enlace al informe).
- Slack/Teams con formato legible; n8n como ejemplo.
- Reintentos con backoff y cola local si el destino está caído.
- Contrato JSON versionado para que un PSA lo consuma después.

**Aceptación:** una transición de salud llega una sola vez a Slack/Teams y el payload no contiene secretos.

**Estado (12 dic 2026):** implementado. Contrato v1 en `docs/WEBHOOKS.md` (`schema_version`, `id`, `occurred_at`, `site`, `severity`, `dedupe_key`), formatos `auto|slack|teams|generic` con n8n como ejemplo, reintentos 1 s/5 s y cola local `.cache/health/outbox.json` (backoff 5 min→1 h, 20 intentos/7 días, `--flush`). La URL del webhook nunca se imprime. Queda la prueba con un destino real y los pilotos.

### H. Piloto y hardening (S13)

**Entregables:**

- 3–5 integradores piloto con un sitio real cada uno.
- Corrección de los diez problemas más frecuentes del onboarding.
- Release candidate, changelog y guía de actualización.
- Retrospectiva y decisión: seguir con MSP multi-tenant o profundizar el kit.

**Aceptación:** el piloto completa una semana de salud programada y al menos un ticket con evidencia.

## 6. Calendario

| Sprint | Fechas | Foco | Demo al final |
|---|---|---|---|
| S1–S2 | 28 oct – 10 nov | Baseline de canales esperados (completado) | NVR sin cámaras = 0 falsos positivos |
| S3–S4 | 11 nov – 24 nov | Salud programada + alertas (cerrado con Telegram; email SMTP pendiente) | Transición real a Slack/Teams |
| S5–S6 | 25 nov – 8 dic | Instalador y onboarding | Windows limpio en <15 min |
| S7–S8 | 9 dic – 22 dic | Evidencia con marca | Informe cliente en <5 min |
| S9–S10 | 23 dic – 5 ene | Multi-sitio y rotación | 3 sitios / 30 equipos |
| S11–S12 | 6 ene – 19 ene | Gobernanza e integraciones | Escritura aprobada y auditada |
| S13 | 20 ene – 26 ene | Piloto y hardening | Release candidate |

El sprint S9–S10 cae en fiestas: se usa como colchón; si el equipo avanza, se adelanta E o F.

## 7. Métricas

| Métrica | Objetivo |
|---|---|
| Alta de un sitio nuevo | < 15 minutos |
| Primer health guardado | < 5 minutos |
| Tickets con evidencia generada | > 80% |
| Falsos positivos por canales esperados | 0 |
| Escrituras sin audit | 0 |
| Sitios/equipos gestionados | 3 sitios / 30 equipos en el piloto |
| Relación API/UI | 80/20 |
| Tiempo de diagnóstico de un sitio | -50% vs línea base |

Instrumentación: snapshots de `pnpm health`, bundles de `pnpm evidence`, audit del router y contadores del panel. Nada de telemetría externa.

## 8. Riesgos y mitigaciones

| Riesgo | Mitigación |
|---|---|
| Firmware Hikvision cambia y rompe supuestos | Contratos medidos + fixtures + `hik_doctor`; probar en un equipo real por release |
| Selectores de la UI cambian | Hikui queda como fallback; API-first y evidencia de fallo |
| Bloqueo de cuentas por reintentos | Cooldown del panel + backoff en health |
| Fatiga de alertas | Baseline, severidad, agrupación y silencio temporal |
| Permisos de Windows y antivirus | Instalador probado en máquina limpia; escritura atómica ya implementada |
| Pérdida de credenciales | `secrets/` 600, git-ignore, rotación guiada y backup explícito |
| Un solo mantenedor | Tests, docs y CI; no aceptar deuda sin test |

## 9. Decisiones pendientes

1. Nombres de 3–5 integradores piloto.
2. Canal de alertas principal: Teams, Slack, Telegram o email.
3. Marca para los informes (logo, nombre, color).
4. ¿Windows-only en este ciclo o también macOS/Linux?
5. ¿MSP multi-tenant después de los 90 días o seguir profundizando el kit?
6. ¿Versión 1.2.0 al cerrar el piloto? No se bumpea sin aprobación explícita.

## 10. Definición de “listo” del ciclo

- Instalación en Windows limpio en menos de 15 minutos.
- Siete días de salud programada sin intervención.
- Tres sitios y treinta equipos en el inventario.
- Un bundle de evidencia cliente-ready sin secretos.
- Baseline de canales esperados funcionando.
- CI completa en verde y selfcheck sin errores.
- Guía de actualización y rollback.
- Ningún cambio de versión ni push a producción sin revisión.

## 11. Primeros diez días (acción inmediata)

1. Añadir `expected_offline` por canal y el comando `health baseline`.
2. Hacer que `health --diff` ignore los canales esperados.
3. Implementar el motor de transiciones y el webhook genérico.
4. Añadir `pnpm schedule install` para Windows Task Scheduler.
5. Reclutar 3–5 pilotos y acordar el canal de alertas.
6. Medir el onboarding actual en una máquina limpia para fijar la línea base.

Este plan se revisa al final de cada sprint; lo que no se demuestre con un sitio real se recorta.
