# Guion de demo — HikMCP en 15 minutos

**Objetivo:** que un integrador o cliente entienda, en una sola sesión, que HikMCP convierte un problema de un sitio en **diagnóstico + evidencia + aviso**, sin sacar las credenciales de la máquina.

**Audiencia:** dueño de integrador, jefe de soporte, técnico senior o cliente final técnico.

**Duración:** 15 minutos de demo + 5 de preguntas.

**Idea que debe quedar:** no es un dashboard ni un reemplazo de HikCentral. Es un **plano de control local** que habla con HikCentral, los NVR y la nube, y deja rastro de lo que hizo.

---

## 1. Antes de empezar (checklist)

### El día anterior

- [ ] `pnpm bootstrap` terminó sin errores.
- [ ] `pnpm selfcheck` da **0 errores**.
- [ ] `pnpm health --save` guardó una foto.
- [ ] `pnpm health baseline list` muestra el NVR con sus canales esperados.
- [ ] `pnpm health notify test --telegram` llegó al teléfono.
- [ ] La tarea diaria está activa: `pnpm health schedule status`.
- [ ] `pnpm inventory --probe` funciona con el sitio de demo.
- [ ] `pnpm evidence` genera un ZIP sin secretos.

### 30 minutos antes

- [ ] Cerrar sesiones que no se van a usar; dejar abierto el cliente MCP (OpenCode/Cursor) y Telegram.
- [ ] Abrir una terminal en la raíz del repo.
- [ ] Tener a mano el nombre del sitio y los alias (`acs1`, `nvr`).
- [ ] Confirmar que el NVR sigue con los canales esperados offline (si conectaron cámaras, ajustar el baseline antes).
- [ ] No mostrar `secrets/` ni el archivo `notifications.env` en pantalla.

### Regla de oro

**Nunca** mostrar tokens, contraseñas, `appSecret` ni el contenido de `secrets/`. Si hay que enseñar configuración, mostrar solo nombres de variables y rutas.

---

## 2. Datos de la demo (ejemplo real)

| Dato | Valor |
|---|---|
| Sitio | Chihuahua |
| Equipos | `acs1` (control de acceso) y `nvr` (grabador) |
| NVR | DS-7616NXI-K2/16P/VPro, firmware V4.90.310 |
| Canales | 1/16 online; 15 offline porque no hay cámaras conectadas |
| Baseline | 15 canales marcados como esperados offline |
| Canal de prueba | un canal offline, por ejemplo el 16 |
| Aviso | Telegram ya probado |

Si el cliente tiene otro sitio, sustituir estos valores; el guion no cambia.

---

## 3. Guion minuto a minuto

### 0:00–1:30 — Qué es y qué no es

**Decir:**

> “HikMCP es un servidor MCP local. Vive en la misma máquina donde están las credenciales y habla con HikCentral, los grabadores por ISAPI y las nubes de Hikvision. No es un dashboard: es el plano de control que usa un agente para diagnosticar y, si se autoriza, actuar.”

> “La regla es API primero; la UI web solo cuando la API no llega. Todo lo que puede escribir está detrás de `confirmed`, `dry_run`, política de escritura y auditoría.”

**Mostrar:** el catálogo del cliente MCP con **123 tools** (o `pnpm verify-registration`).

**No decir:** “reemplaza a HikCentral” ni “todo se puede hacer desde el celular”. El modo remoto todavía no está en el alcance.

---

### 1:30–3:30 — La instalación está sana

```sh
pnpm selfcheck
pnpm verify-registration
```

**Qué mirar:**

- `selfcheck`: **21 checks, 0 errores**; los 3 avisos son de modo lectura/escritura, no de configuración.
- `verify-registration`: los 4 servidores Node arrancan y exponen su catálogo.

**Decir:**

> “Antes de enseñar una tool, el instalador se revisa a sí mismo. Si algo falta, el doctor nombra la variable, nunca el valor. Este reporte se puede pegar en un ticket.”

**Plan B:** si `selfcheck` falla por credenciales, no improvisar; mostrar el mensaje y pasar al bloque de inventario con lo que sí esté configurado.

---

### 3:30–6:00 — Inventario y topología real

```sh
pnpm inventory --probe
```

**Qué mirar:**

- Sitio, alias, host, usuario, tipo.
- Modelo, firmware y serie del NVR y del ACS.
- Canales online/offline.
- Nota de que un ACS no expone canales (`PROBE_PARTIAL`) y **no** es un fallo.

**Decir:**

> “El inventario no guarda contraseñas: guarda la foto de qué hay, dónde está y qué versión corre. `--probe` es la única parte que toca la red; el resto es offline.”

**Si falla un equipo:** mostrar que el inventario sigue y marca el error; no se cae todo por un ACS.

---

### 6:00–8:30 — Salud, baseline y ruido cero

```sh
pnpm health
pnpm health --diff
```

**Qué mirar:**

- Estado de HikCentral y de la flota ISAPI.
- `Canales NVR: 1 online, 15 offline (15 esperados, 0 inesperados)`.
- Diff sin cambios: “Sin cambios.”

**Decir:**

> “El NVR no tiene cámaras conectadas; sin baseline, esos 15 canales sonarían como 15 alarmas. Con baseline, el sistema sabe que son esperados. Solo avisa de lo que cambia.”

**Punto clave:** el baseline no oculta un canal caído; lo **clasifica**. Si un canal esperado se recupera, el diff lo muestra.

---

### 8:30–11:30 — Una transición real (simulada sin tocar el equipo)

**Objetivo:** que llegue un mensaje real a Telegram en la demo.

**Antes de empezar:** confirmar que el canal elegido está offline y esperado. Usar el 16 si está offline; si no, elegir otro de los 15.

```sh
# 1) Quitar temporalmente el canal 16 del baseline
pnpm health baseline clear --device nvr --channels 16

# 2) La siguiente foto lo ve como inesperado y avisa
pnpm health alert --notify

# 3) Restaurar el baseline (siempre, aunque algo falle)
pnpm health baseline set --device nvr --channels 16 --note "Sin camaras conectadas"
```

**Qué debe pasar:** Telegram recibe un mensaje con el canal inesperado. No se toca el NVR ni se desconecta nada; solo se cambia la clasificación.

**Decir:**

> “Esto es una simulación controlada: no apagamos una cámara. Le decimos al sistema que ese canal ya no es esperado y vemos cómo detecta la transición, aplica cooldown y manda **un** mensaje, no quince.”

**Si Telegram no llega:** ejecutar `pnpm health notify test --telegram`; si ese falla, el problema es el canal, no el motor de alertas. Mostrar `pnpm health alert --dry-run --json` y explicar el payload.

**Restaurar siempre:** el paso 3. Si se olvida, el canal queda como inesperado y la tarea diaria avisará.

---

### 11:30–13:30 — Informe semanal y evidencia

```sh
pnpm health report --weekly
pnpm evidence
```

**Qué mirar:**

- HTML y CSV en `.cache/health/reports/`; abrir el HTML (sin secretos).
- ZIP de evidencia con inventario, doctor, salud, audit y manifiesto.
- `README.md` del bundle: qué se ejecutó, cuándo y qué se redactó.

**Decir:**

> “El informe semanal no es un adorno: es la foto que se manda al cliente. La evidencia es lo que se adjunta al ticket sin exponer credenciales. Todo queda en la máquina; nada se sube a un SaaS.”

**Si el reporte tiene pocas filas:** explicar que necesita snapshots; la tarea diaria los va acumulando. Para la demo, `pnpm health --save` dos veces crea historia.

---

### 13:30–15:00 — Cierre y siguientes pasos

**Decir:**

> “Lo que vieron es el ciclo completo: inventario, salud, baseline, transición, aviso y evidencia. La seguridad no es un extra: solo lectura por defecto, escritura con confirmación y presupuesto, y auditoría sin argumentos.”

> “Lo que sigue es el instalador para que un técnico lo deje en la PC del cliente en menos de 15 minutos, y el modo remoto para clientes que no quieran instalar nada. Eso va después de validar el demo.”

**Cerrar con una pregunta:**

> “¿Qué sitio o qué cliente les gustaría usar como piloto de 7 días?”

---

## 4. Frases para objeciones

| Objeción | Respuesta corta |
|---|---|
| “¿Reemplaza a HikCentral?” | No. HikCentral sigue siendo la plataforma; HikMCP es el plano de control para el agente. |
| “¿Se suben las credenciales a la nube?” | No. Viven en `secrets/`, en la máquina; el modo remoto es otra fase y no está en este demo. |
| “¿Puede abrir puertas o reiniciar un NVR?” | Solo si se habilita escritura y se confirma; por defecto es solo lectura y hay política/auditoría. |
| “¿Y si no hay internet?” | Las tools locales (ISAPI, inventario, salud, evidencia) funcionan en la LAN; las de nube requieren internet. |
| “¿Por qué no veo las 123 tools?” | El cliente MCP hay que reiniciarlo; `pnpm setup-clients --only <cliente> --yes` y `pnpm audit-clients`. |
| “¿Por qué no llegó el aviso?” | Sin transición no hay mensaje: es diseño anti-ruido. Probar con `pnpm health notify test --telegram`. |
| “¿Cuánto cuesta?” | El código es Apache-2.0; el costo es la instalación, el soporte y el tiempo del integrador. |

---

## 5. Limpieza después de la demo

```sh
# 1) Confirmar que el baseline quedó restaurado
pnpm health

# 2) Guardar una foto limpia
pnpm health --save

# 3) Borrar la tarea única de prueba si sigue existiendo
Unregister-ScheduledTask -TaskName "HikMCP Telegram test" -Confirm:$false

# 4) Confirmar la tarea diaria
pnpm health schedule status
```

No borrar `secrets/` ni `secrets/notifications.env`. No commitear nada de `.cache/`.

---

## 6. Criterios de éxito del demo

- [ ] El cliente entiende la diferencia entre “canal offline esperado” y “caído inesperado”.
- [ ] Llega **un** mensaje de Telegram durante la demo.
- [ ] Se abre el HTML semanal y el ZIP de evidencia sin mostrar secretos.
- [ ] Queda claro que el modo remoto y el instalador son fases posteriores.
- [ ] Se acuerda un piloto de 7 días o una siguiente reunión técnica.

---

## 7. Apéndice: comandos de emergencia

```sh
pnpm selfcheck
pnpm health
pnpm health --save --diff
pnpm health baseline list
pnpm inventory --probe
pnpm health report --weekly
pnpm evidence --json
pnpm health notify test --telegram
pnpm health schedule status
```

Si algo falla, el orden es: **selfcheck → canal de Telegram → baseline → tarea programada**. No reiniciar el cliente MCP hasta confirmar que el router arranca a mano con `pnpm verify-registration`.
