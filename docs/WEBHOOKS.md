# Webhooks de salud (contrato v1)

`pnpm health alert` envía una sola vez por transición. El payload es JSON
estable, sin secretos ni argumentos de tools, y sirve para Slack, Teams, n8n o
un PSA.

## Contrato

```json
{
  "schema_version": 1,
  "id": "evt_3f6a1c2b9d40",
  "source": "hikmcp.health",
  "occurred_at": "2026-12-12T18:00:00.000Z",
  "severity": "critical",
  "sites": ["Chihuahua"],
  "report_url": "https://informes.local/hikmcp/2026-12-12",
  "text": "HikMCP: 1 alerta(s)\n...",
  "alerts": [
    {
      "event": "DEVICE_CRITICAL",
      "severity": "critical",
      "site": "Chihuahua",
      "device": "nvr",
      "message": "nvr (sitio Chihuahua) pasó de aviso a crítico.",
      "dedupe_key": "DEVICE_CRITICAL|nvr||nvr (sitio Chihuahua) pasó de aviso a crítico.",
      "alias": "nvr"
    }
  ],
  "summary": {
    "site": { "status": "ok" },
    "fleet": { "status": "critical" },
    "sites": { "Chihuahua": { "devices": 2, "ok": 1, "critical": 1 } },
    "channels": null
  },
  "generated_at": "2026-12-12T18:00:00.000Z"
}
```

| Campo | Uso |
|---|---|
| `schema_version` | Versión del contrato. Hoy `1`. |
| `id` | Id estable del lote para deduplicar reintentos. |
| `source` | Siempre `hikmcp.health`. |
| `occurred_at` | Fecha de la foto que originó la transición. |
| `severity` | `critical` si alguna alerta lo es; si no, `warning`. |
| `sites` | Sitios implicados, ordenados. |
| `report_url` | Opcional; sale de `HIKMCP_REPORT_URL`. |
| `alerts[]` | `event` (= código), `severity`, `site`, `device`, `message` y `dedupe_key`. Los campos originales (`code`, `alias`, `ids`, `count`) siguen ahí. |
| `summary` | Resumen de sitio, flota, sitios y canales. |
| `text` | Versión legible para chat o email. |

`id` y `dedupe_key` son deterministas para la misma transición: un reintento no
duplica el ticket si el receptor los usa como clave.

## Formatos

```sh
pnpm health alert --webhook https://hooks.slack.com/services/...   # auto -> slack
pnpm health alert --webhook https://outlook.office.com/webhook/... # auto -> teams
pnpm health alert --webhook https://n8n.local/webhook/hikmcp       # auto -> generic
pnpm health alert --webhook <url> --format generic                 # forzar contrato v1
```

- `auto` detecta Slack (`hooks.slack.com`) y Teams (`*.office.com`) por host.
- `slack` manda `text` + bloques (`header`, `section`, botón opcional al informe).
- `teams` manda un Adaptive Card con un `FactSet` por alerta.
- `generic` manda el contrato v1 completo, que es lo que conviene a n8n o a un
  PSA.

## Reintentos y cola local

El primer envío intenta hasta 3 veces (1 s y 5 s de espera). Solo reintenta
red, `408`, `429` y `5xx`; un `400`/`401`/`403` no se repite.

Si el destino sigue caído, la alerta queda en
`.cache/health/outbox.json` (600):

- reintento a los 5, 10, 20, 40 y 60 minutos (tope 1 h);
- máximo 20 intentos o 7 días;
- máximo 100 entradas y 3 entregas por ejecución;
- la URL del webhook vive en la cola y **nunca se imprime**.

La cola se intenta al inicio de cada `pnpm health alert` y también a mano:

```sh
pnpm health alert --flush
pnpm health alert --flush --json
pnpm health alert --flush --fail   # exit 1 si queda algo pendiente
```

`--dry-run --flush` solo cuenta pendientes, no envía.

## Ejemplo n8n

Nodo **Webhook** (POST, JSON) → nodo **IF** `{{$json.severity}} === "critical"`
→ nodo **HTTP Request** o **Slack/Teams**.

Expresión útil para el ticket:

```text
{{$json.sites.join(", ")}} · {{$json.alerts[0].event}} · {{$json.alerts[0].message}}
```

Si el flujo crea incidencias, usa `{{$json.id}}` como clave de idempotencia.
Para el adjunto, añade `report_url` en `HIKMCP_REPORT_URL`.

## Slack y Teams

Slack Incoming Webhook: pega la URL en `HIKMCP_ALERT_WEBHOOK` o pásala con
`--webhook`. Teams: usa la URL del conector y deja `--format auto` (o fuerza
`teams`). El mismo payload genérico puede ir a n8n sin adaptadores.

## Seguridad

- El payload no lleva usuarios, contraseñas, tokens ni argumentos de tools.
- El receptor `ev_webhook` **ya no acepta `?token=` en la URL**: el token va
  en la cabecera `x-hikmcp-token`, o se firma con HMAC (`HIKMCP_WEBHOOK_SECRET`,
  cabeceras `x-hikmcp-timestamp` y `x-hikmcp-signature`). Salida explícita
  solo para compatibilidad: `HIKMCP_WEBHOOK_ALLOW_QUERY_TOKEN=1` vuelve a
  aceptar `?token=` y deja un aviso en el log (la query queda en logs e
  historial: prefiere la cabecera o la firma).
- La URL del webhook es un secreto: no se imprime, no va en el informe y la
  cola se escribe con permisos 600.
- `pnpm evidence` incluye salud y audit, pero no la cola de webhooks.
- Si cambias de destino, vacía la cola con `--flush` antes de rotar la URL.
