# HikUI + OCR y pendientes de infraestructura

Fecha: 2026-10-31

## 1. Veredicto sobre OCR en HikUI

**Sí es viable, pero como complemento, no como reemplazo del DOM.**

HikUI hoy es Playwright + DOM: usa roles, textos, labels, tablas y coordenadas reales.
Eso es más rápido, más estable y más barato que OCR cuando el texto existe en el DOM.
HikCentral casi siempre lo expone.

OCR conviene para las debilidades reales:

- canvas, mapas, timelines y visores de video;
- OSD dentro del video;
- paneles que no exponen texto accesible;
- DOM roto o cambiado por una actualización;
- verificación visual después de una acción;
- capturas, PDFs o evidencia.

### Modelo

`multi_pp-ocrv6_rec_small` (si es el nombre exacto disponible) es un modelo de
**reconocimiento** (rec). Para leer una pantalla completa hace falta también
**detección** (det), y opcionalmente clasificación de orientación.

Recomendación:

- detector + reconocedor local, CPU/ONNX;
- modelo multilingüe que cubra español e inglés;
- nada de nube para capturas de HikCentral;
- carga perezosa: si OCR no se usa, no consume memoria.

No conviene poner OCR en cada paso. El orden debe ser:

1. locator DOM por rol/texto/label;
2. si falla, screenshot + OCR;
3. click por coordenadas solo con confianza alta;
4. screenshot de verificación después del click.

### Herramientas propuestas para el server HikUI

- `hik_ui_ocr`: screenshot actual -> bloques `{text, confidence, bbox, center}`.
- `hik_ui_click_text_visual`: busca texto por OCR y hace click en el centro del
  bloque; exige confianza mínima y `confirmed`/`dry_run` para acciones sensibles.
- `hik_ui_wait_text_visual`: espera a que aparezca/desaparezca un texto visual.

### Criterios de aceptación

- >95% de acierto en las etiquetas objetivo del laboratorio;
- <1.5 s por screenshot 1080p en CPU (medir, no asumir);
- cero clicks con confianza baja;
- cache por hash de screenshot;
- ninguna imagen sale de la máquina;
- tests con capturas fijas y umbral de confianza.

### Riesgos

- fuentes pequeñas, bajo contraste y acentos;
- escalado y `devicePixelRatio` (mapear bbox -> coordenadas reales);
- licencias y tamaño del modelo;
- OCR no arregla una mala secuencia de navegación ni un modal mal cerrado.

## 2. Debilidades actuales del server HikUI

Además de OCR, faltan o hay que endurecer:

- esperas fijas (`page.wait_for_timeout`) en varios helpers (ya migradas las rutas de
  clic y navegación a `settle.py`; quedan las del backend de automatización);
- selectores de formularios y del panel de cámara que no están en `ui-map.json`;
- recuperación de modales que el mouse real no cierra;
- clicks por nombre que dependen de coordenadas reales;
- tests de regresión visual;
- diagnóstico automático de "por qué falló el click" (ya hay evidencia, falta usarla
  como fallback).

OCR debe ir después de estas mejoras, no antes.

## 3. Lo que se instaló y para qué es

### Caddy

- **Qué es:** reverse proxy local con TLS.
- **Para qué:** recibir webhooks de Hikvision por HTTPS y pasarlos al receptor
  local `http://127.0.0.1:8787`.
- **No tiene relación con HikUI ni con OCR.** Es infraestructura del bus de eventos.
- **Versión:** Caddy 2.11.7, instalado con winget.
- **Binario:** `caddy.exe` instalado con `winget` (ver `scripts/caddy-webhook.ps1`).
- **Config:** `scripts/caddy/Caddyfile`
- **Script:** `scripts/caddy-webhook.ps1`
- **Documentación:** `docs/WEBHOOK-HTTPS-CADDY.md`
- **Escucha:** `https://localhost:8443` -> `http://127.0.0.1:8787`
- **Certificado:** CA interna de Caddy, instalada en el almacén de confianza local.
- **Caveat:** la CA interna no publica CRL/OCSP; Windows puede pedir
  `curl --ssl-no-revoke`. Para callbacks reales de HikCentral conviene un
  certificado público o corporativo con revocación.

### OCR

- **Instalado:** `rapidocr_onnxruntime==1.4.4` en el venv del backend, con
  `onnxruntime 1.31.1`. Modelos det+rec incluidos en el wheel; inferencia local.
- **Módulo:** `servers/hikui/ocr.py` (carga perezosa, `HIKUI_OCR=0` lo desactiva).
- **Tools implementadas en HikUI:**
  - `hik_ui_ocr` (lectura): texto, confianza, bbox y centro en píxeles CSS.
  - `hik_ui_wait_text_visual` (lectura): espera por OCR para canvas.
  - `hik_ui_click_text_visual` (escritura gated): preview con `dry_run` por
    defecto, clic solo tras confirmación si el texto es sensible, y verificación
    posterior con otra captura.
- **Flujo:** DOM primero (`hik_ui_find`/`hik_ui_click`); OCR solo como fallback.
- **Estado:** motor en proceso hijo aislado (`ocr_worker.py`, timeout 20 s) y
  regresión con capturas fijas en `Hikui-mcp/tests/test_ocr_fixtures.py`
  (fixtures sintéticas `tests/ocr_fixtures.py`, sin capturas reales de clientes).
  Latencia medida con el worker aislado sobre captura fija 1280x720:
  **1,84-1,95 s (media 1,91 s)**; la primera llamada tras arrancar en frío ronda
  3,5 s porque carga ONNX. Umbral por defecto 0,5; con 0,99 solo se quedan las
  cajas de confianza alta. Sigue pendiente la regresión visual contra capturas
  reales de HikCentral (no se versionan).

## 4. Pendientes

- [x] Implementar el módulo OCR y las 3 tools en `Hikui-mcp`.
- [x] Medir latencia real y ajustar umbral de confianza (1,84-1,95 s, media
  1,91 s sobre fixture 1280x720; primera llamada en frío ~3,5 s).
- [x] Añadir tests con capturas fijas (`tests/test_ocr_fixtures.py`).
- [x] Endurecer esperas del server HikUI (`settle.py`, fallo rápido de sesión caducada).
- [x] Completar selectores de formularios y panel de cámara en `ui-map.json`.
- [ ] Abrir el puerto 8443 solo para la IP de HikCentral (firewall).
- [x] Probar un callback real con `hc_event_subscribe` (HikCentral empujó
  `OnEventNotify`, normalizado a type 131588 / cameraId 316 / título con cámara).
- [ ] Evaluar certificado público para producción.
- [ ] Definir token o HMAC en el entorno real del proceso MCP.

## 5. Seguridad

- No poner secretos en `opencode.jsonc` versionado.
- No exponer `127.0.0.1:8787` directamente.
- No mandar capturas de HikCentral a servicios OCR en la nube.
- No registrar credenciales, códigos de verificación ni claves de stream.
