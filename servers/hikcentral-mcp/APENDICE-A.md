# APÉNDICE-A — hikcentral-mcp: códigos de error

## Códigos del gateway (`code` en el body, siempre string)

| code | Significado | Acción |
| ---- | ----------- | ------ |
| `"0"` | Éxito. `data` trae el resultado. | — |
| `"68"` | `Signature authentication Failed`: la firma HMAC no coincide. Causas reales vistas: `Content-Type` enviado distinto al firmado (`application/json` vs `application/json;charset=UTF-8`), `appSecret` incorrecto o `appKey` no autorizado en la plataforma. | Revisar `HIKCENTRAL_APPKEY/APPSECRET`, no tocar el `Content-Type` del cliente. |

## Códigos propios del MCP (`HcError.code`)

| code | Origen | Significado |
| ---- | ------ | ----------- |
| `CONFIG` | `readConfig` | Falta una env obligatoria (`HIKCENTRAL_HOST/APPKEY/APPSECRET`). El mensaje lista NOMBRES, nunca valores. |
| `NETWORK` | `hcPost` | Gateway inalcanzable o timeout (`HIKCENTRAL_TIMEOUT_MS`, default 10000). Gateways on-prem lentos (>10s) son normales: subir el timeout antes de asumir caída. |
| `HTTP_<n>` | `hcPost` | El gateway respondió HTTP no-2xx (ej. `HTTP_502` tras un proxy). |
| `BAD_JSON` | `hcPost` | Respuesta no-JSON (portal cautivo, proxy, path equivocado). |
| `<code del gateway>` | `hcPost` | Cualquier `code != "0"` se propaga tal cual (ej. `68`). Si el mensaje huele a firma/auth, se añade pista de revisar keys y hora. |

## Rechazos de seguridad (no son del gateway)

| Mensaje | Cuándo |
| ------- | ------ |
| `Refused: retry with confirmed:true after explicit user approval.` | Tool write llamada sin `confirmed:true`. |
| `Refused: server runs with HIKCENTRAL_READONLY=1...` | Tool write con el servidor en modo solo-lectura. La tool ni siquiera se registra. |
