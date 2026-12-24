/**
 * Guias de resolucion ISAPI: sintoma -> causa probable -> comprobacion segura ->
 * ruta en la UI -> ruta ISAPI -> tool gateada que lo arregla.
 *
 * Regla del repo: el agente nunca ve un codigo crudo solo. Los `statusCode` y
 * `subStatusCode` salen de `catalog/isapiErrors.ts` (manual); los HTTP y los
 * sintomas medidos viven aqui, con la fuente y si se vieron en hardware real.
 *
 * Cada `checks[].tool` es solo lectura y sin `confirmed`; `fix.tool` es una
 * escritura y por tanto exige `confirmed:true` + `dry_run:false`.
 */
import { ISAPI_STATUS_NAMES, ISAPI_SUBCODES } from '../catalog/isapiErrors.js';

export type GuideFixer = 'agent' | 'operator' | 'vendor';

export interface GuideStep {
  /** Que hacer, en una linea. */
  text: string;
  /** Tool MCP que lo comprueba (lectura) o lo arregla (escritura gateada). */
  tool?: string;
  /** Ruta web del equipo, si el instalador prefiere la UI. */
  ui?: string;
  /** Ruta ISAPI concreta, para passthrough o para leer el XML. */
  isapi?: string;
}

export interface Guide {
  id: string;
  title: string;
  /** Palabras que el instalador usaria (ES/EN), para buscar por sintoma. */
  keywords: string[];
  meaning: string;
  fix_by: GuideFixer;
  checks: GuideStep[];
  /** La escritura que resuelve, si existe. Siempre gateada. */
  fix?: GuideStep;
  /** Ruta de UI completa, como se ve en el menú del NVR. */
  ui_path?: string;
  isapi?: string[];
  /** Tool que produce evidencia pegable en un ticket. */
  evidence?: string;
  source: string;
  live: boolean;
}

/** Explicacion por codigo HTTP de transporte (no viene del manual de ResponseStatus). */
export const HTTP_GUIDES: Record<string, { meaning: string; advice: string }> = {
  '400': {
    meaning: 'El cuerpo no tiene la forma que el firmware espera (XML mal formado, campo obligatorio ausente o valor fuera de rango).',
    advice: 'No es permiso. Lee el statusCode/subStatusCode del cuerpo: 5 = XML/formato, 6 = contenido. Envia XML crudo (empieza por "<") si la ruta lo exige y conserva el nodo raiz completo.',
  },
  '401': {
    meaning: 'Credenciales rechazadas o challenge Digest/sesion no usable.',
    advice: 'Revisa HIKDEVICE_USER/HIKDEVICE_PASS del perfil y el nivel de la cuenta; no reintentes en bucle (bloqueo por intentos).',
  },
  '403': {
    meaning: 'El equipo acepto las credenciales y rechazo ESTA operacion. No dice por que (permiso, ruta inexistente o funcion deshabilitada).',
    advice: 'Comprueba primero el nivel de cuenta (Administrator desbloquea la mayoria de lecturas) y despues si la capability existe. Un 403 no es una contrasena mala.',
  },
  '404': {
    meaning: 'Ruta no encontrada. En este firmware casi nunca aparece: lo normal es 403.',
    advice: 'Verifica el prefijo /ISAPI/ y el id; si la ruta no esta en el catalogo, probablemente no existe en este modelo.',
  },
  '405': {
    meaning: 'Metodo HTTP no permitido para esa ruta.',
    advice: 'Usa el metodo del catalogo: muchas escrituras ISAPI son PUT (no POST) y muchos listados son GET.',
  },
  '409': {
    meaning: 'Conflicto con el estado actual (p. ej. recurso ya existe o equipo ocupado).',
    advice: 'Lee el cuerpo; si es "already exists", no reintentes: consulta el recurso.',
  },
  '429': {
    meaning: 'Demasiadas peticiones.',
    advice: 'Espacia las llamadas; el firmware puede bloquear la cuenta por fuerza bruta.',
  },
  '500': {
    meaning: 'Fallo interno del firmware al procesar la peticion (a menudo un id inexistente o un XML que paso la validacion formal pero no la semantica).',
    advice: 'No lo trates como caida: descubre ids reales (canales, hddId, users) y valida el nodo raiz contra la ruta.',
  },
  '502': {
    meaning: 'Respuesta invalida de un servicio interno del equipo.',
    advice: 'Reintenta una vez; si persiste, reinicia el servicio o el equipo con la tool gateada.',
  },
  '503': {
    meaning: 'No implementado en este firmware/modelo O recurso inexistente.',
    advice: 'No es permiso. Descubre el id real y comprueba la capability; si la capability tampoco existe, la funcion no esta en este equipo.',
  },
};

const GUIDES: Guide[] = [
  {
    id: 'channel-offline',
    title: 'Canal de camara offline',
    keywords: ['canal offline', 'camara offline', 'channel offline', 'sin video', 'no video', 'pantalla negra', 'camara caida', 'status 2', 'videoloss'],
    meaning: 'El NVR ve el slot pero la camara no responde. En gateway `status:2` es offline; en moviles 0/1 va invertido.',
    fix_by: 'operator',
    checks: [
      { text: 'Lee el estado con traduccion (gatewayState/channelState), no el numero crudo.', tool: 'hd_channel_status' },
      { text: 'Comprueba si el slot es plug&play o manual y si la IP/channel coincide.', tool: 'hd_input_channels' },
      { text: 'Prueba alcance de red desde el NVR al canal.', tool: 'hd_net_check', isapi: '/ISAPI/System/Network/interfaces' },
      { text: 'Busca la camara en la red y verifica que responde ISAPI.', tool: 'hd_lan_scan' },
    ],
    fix: { text: 'Si la camara responde pero el slot esta mal, muevelo/editalo con gate; un slot plug&play es de solo lectura (403) hasta pasarlo a manual.', tool: 'hd_channel_move' },
    ui_path: 'Device Access > Device > Video Device > Channel Management',
    isapi: ['/ISAPI/ContentMgmt/InputProxy/channels', '/ISAPI/ContentMgmt/InputProxy/channels/status'],
    evidence: 'hd_site_health',
    source: 'firmware V4.90.310 en vivo + LIMITACIONES-HIKVISION.md (canales)',
    live: true,
  },
  {
    id: 'no-recording',
    title: 'No hay grabacion o el calendario no graba',
    keywords: ['no graba', 'sin grabacion', 'no recording', 'record missing', 'calendario', 'schedule', 'no encuentra video', 'playback vacio'],
    meaning: 'Puede faltar el calendario, el track no corresponde al canal o el disco no esta listo. `hd_video_search` usa track = canal*100+1 y el firmware ignora el offset: compara contra su reloj local.',
    fix_by: 'operator',
    checks: [
      { text: 'Revisa calendario de grabacion por canal (continuo/movimiento/alarma).', tool: 'hd_record_tracks', isapi: '/ISAPI/ContentMgmt/record/tracks' },
      { text: 'Comprueba discos y estado de almacenamiento.', tool: 'hd_storage_checks' },
      { text: 'Busca video con la ventana y el track correctos; valida `start_local`/`start_utc`.', tool: 'hd_video_search' },
      { text: 'Si el gateway da code 140, quita storageLocation y usa recordType 0 (principal).', tool: 'hc_video_download' },
    ],
    fix: { text: 'Corrige el calendario por canal; es una escritura gateada (dry_run por defecto).', tool: 'hd_isapi_call', isapi: 'PUT /ISAPI/ContentMgmt/record/tracks/<id>' },
    ui_path: 'Storage Management > Storage Schedule > Record',
    isapi: ['/ISAPI/ContentMgmt/record/tracks', '/ISAPI/ContentMgmt/search'],
    evidence: 'hd_record_tracks',
    source: 'LIMITACIONES-HIKVISION.md (video/tracks) + V4.90.310 en vivo',
    live: true,
  },
  {
    id: 'disk-missing-full',
    title: 'Disco ausente, no listo o lleno',
    keywords: ['disco', 'hdd', 'disk', 'sin disco', 'disco lleno', 'storage', 'raid', 'no space', 'capacidad'],
    meaning: 'El NVR solo expone disco local en /ContentMgmt/Storage/hdd (MB). El gateway de HikCentral no da telemetria de disco: se complementan hd_site_health y hc_site_health.',
    fix_by: 'operator',
    checks: [
      { text: 'Lee discos, capacidad y estado (sin formatear nada).', tool: 'hd_storage_checks', isapi: '/ISAPI/ContentMgmt/Storage/hdd' },
      { text: 'Comprueba si el disco esta montado y con cuota.', tool: 'hd_storage_mounts' },
      { text: 'Mira el estado agregado del sitio y los avisos de disco.', tool: 'hd_site_health' },
    ],
    fix: { text: 'Formatear o reinicializar disco es destructivo y esta fuera del passthrough: hazlo en la UI con confirmacion fisica.', ui: 'Storage Management > Storage HDD > Format' },
    ui_path: 'Storage Management > Storage HDD',
    isapi: ['/ISAPI/ContentMgmt/Storage/hdd', '/ISAPI/ContentMgmt/Storage/capabilities'],
    evidence: 'hd_storage_checks',
    source: 'LIMITACIONES-HIKVISION.md (disco) + V4.90.310 en vivo',
    live: true,
  },
  {
    id: 'time-drift',
    title: 'Hora desfasada y busquedas que no cuadran',
    keywords: ['hora', 'time', 'ntp', 'desfase', 'zona horaria', 'timezone', 'reloj', 'timing diagnosis'],
    meaning: 'El firmware compara los digitos de las busquedas contra su reloj local e ignora la Z. Un desfase hace que el video "no exista" en la ventana pedida.',
    fix_by: 'operator',
    checks: [
      { text: 'Lee hora, zona y offset reales del equipo.', tool: 'hd_system_info', isapi: '/ISAPI/System/time' },
      { text: 'Si hay desfase, revisa NTP y servicio de hora en la UI.', ui: 'System Configuration > System Configuration > Time Settings', isapi: '/ISAPI/System/time/ntpServers' },
      { text: 'Repite la busqueda de video: la tool ya anota start_local/start_utc.', tool: 'hd_video_search' },
    ],
    fix: { text: 'Ajusta NTP/hora con gate (dry_run por defecto).', tool: 'hd_isapi_call', isapi: 'PUT /ISAPI/System/time' },
    ui_path: 'System Configuration > System Configuration > Time Settings',
    isapi: ['/ISAPI/System/time', '/ISAPI/System/time/ntpServers'],
    evidence: 'hd_system_info',
    source: 'LIMITACIONES-HIKVISION.md (fechas/reloj) + V4.90.310 en vivo',
    live: true,
  },
  {
    id: 'hevc-no-play',
    title: 'El navegador no reproduce (H.265/HEVC)',
    keywords: ['no reproduce', 'hevc', 'h265', 'h.265', 'codec', 'pantalla negra web', 'mse', 'stream', 'no se ve'],
    meaning: 'Edge/Chrome no decodifican HEVC por MSE. El stream existe, el navegador no lo abre. `hc_view_camera` avisa si el m3u8 trae hvc1/hev1.',
    fix_by: 'operator',
    checks: [
      { text: 'Lee el codec real del canal y del stream.', tool: 'hd_isapi_call', isapi: 'GET /ISAPI/Streaming/channels' },
      { text: 'Prueba una captura por ISAPI para separar "no hay video" de "no lo decodifica el navegador".', tool: 'hd_isapi_call' },
      { text: 'Comprueba el aviso del player antes de prometer reproduccion.', tool: 'hc_view_camera' },
    ],
    fix: { text: 'Cambia el codec a H.264 con gate; solo duplica vbrUpperCap, el resto no se toca.', tool: 'hd_isapi_call', isapi: 'PUT /ISAPI/Streaming/channels/<id>' },
    ui_path: 'Device Access > Device > Video Device > Channel Management > Video',
    isapi: ['/ISAPI/Streaming/channels', '/ISAPI/Streaming/channels/<id>'],
    source: 'LIMITACIONES-HIKVISION.md (codec) + V4.90.310 en vivo',
    live: true,
  },
  {
    id: 'event-push',
    title: 'Las alarmas no llegan al receptor HTTP',
    keywords: ['evento', 'alarma', 'push', 'http host', 'webhook', 'no llega', 'event', 'notificacion', 'listener'],
    meaning: 'El receptor debe escuchar en 0.0.0.0 y el slot ISAPI debe apuntar a la IP LAN del PC. Si el slot apunta a otra IP, el evento sale y no vuelve.',
    fix_by: 'operator',
    checks: [
      { text: 'Lee los hosts HTTP configurados y su estado.', tool: 'hd_event_http_hosts', isapi: '/ISAPI/Event/notification/httpHosts' },
      { text: 'Comprueba los triggers enlazados (motion, line, tamper...).', tool: 'hd_isapi_call', isapi: 'GET /ISAPI/Event/triggers' },
      { text: 'Escucha el puerto del slot y confirma `target_is_this_machine`.', tool: 'hd_event_watch' },
      { text: 'Recibe por webhook en el bus de eventos del router.', tool: 'ev_webhook' },
    ],
    fix: { text: 'Corrige el slot con el wrapper <HttpHostNotificationList> (PUT); un nodo pelado o JSON da 400.', tool: 'hd_event_http_set', isapi: 'PUT /ISAPI/Event/notification/httpHosts' },
    ui_path: 'Event Center > Event Configuration > Linkage Configuration > HTTP Host',
    isapi: ['/ISAPI/Event/notification/httpHosts', '/ISAPI/Event/triggers'],
    evidence: 'hd_event_capabilities',
    source: 'LIMITACIONES-HIKVISION.md (eventos push) + V4.90.310 en vivo',
    live: true,
  },
  {
    id: 'http-403-route',
    title: '403 al leer una ruta que el manual documenta',
    keywords: ['403', 'forbidden', 'permiso', 'permission', 'no autorizado', 'administrator', 'operator'],
    meaning: 'Un 403 solo prueba que las credenciales son validas y que ESTA operacion se rechazo. Puede ser nivel de cuenta, ruta inexistente en el firmware o funcion deshabilitada; el equipo no elige una causa.',
    fix_by: 'operator',
    checks: [
      { text: 'Comprueba el nivel de la cuenta usada por el perfil.', tool: 'hd_doctor' },
      { text: 'Sonda privilegios con la cuenta del perfil (script probe-privileges).', tool: 'hd_device_info' },
      { text: 'Comprueba que la capability hermana existe; si no, la funcion no esta.', tool: 'hd_isapi_call', isapi: 'GET /ISAPI/<familia>/capabilities' },
    ],
    fix: { text: 'Si la cuenta es Operator/Viewer, usa Administrator; crear/cambiar usuarios es escritura gateada.', tool: 'hd_isapi_call', isapi: 'PUT /ISAPI/Security/users/<id>' },
    ui_path: 'System Configuration > User Management',
    isapi: ['/ISAPI/Security/capabilities', '/ISAPI/Security/users'],
    evidence: 'hd_doctor',
    source: 'LIMITACIONES-HIKVISION.md + sonda de privilegios V4.90.310',
    live: true,
  },
  {
    id: 'invalid-xml',
    title: 'statusCode 5 / Invalid XML Format',
    keywords: ['invalid xml', 'xml', 'statuscode 5', 'formato', '400', 'bad request', 'body'],
    meaning: 'El firmware parsea por content-type y rechaza JSON donde espera XML (o al reves). Tambien pasa al omitir el nodo raiz o el namespace.',
    fix_by: 'agent',
    checks: [
      { text: 'Lee la ruta en el catalogo y su metodo (muchas son PUT, no POST).', tool: 'hd_isapi_call', isapi: 'GET /ISAPI/<ruta>/capabilities' },
      { text: 'Pide un GET del recurso para copiar el XML real y sus nodos.', tool: 'hd_isapi_call' },
    ],
    fix: { text: 'Reenvia XML crudo que empiece por "<", con el nodo raiz y namespace documentados; en `hd_isapi_call` un string XML se envia tal cual.', tool: 'hd_isapi_call' },
    isapi: ['/ISAPI/ContentMgmt/InputProxy/sourceCapability'],
    source: 'isapi.ts (POST sourceCapability, V4.90.310) + manual ISAPI',
    live: true,
  },
  {
    id: 'invalid-content',
    title: 'statusCode 6 / Invalid Content',
    keywords: ['invalid content', 'statuscode 6', 'contenido invalido', 'campo', 'id invalido', 'track'],
    meaning: 'El XML esta bien formado pero un valor no existe o no aplica: id de canal, track, hddId, usuario o un campo obligatorio con valor invalido.',
    fix_by: 'agent',
    checks: [
      { text: 'Descubre los ids reales del recurso antes de reintentar.', tool: 'hd_input_channels' },
      { text: 'Lee la tabla de subcodigos (`statusCode/subStatusCode`) para el significado exacto.', tool: 'hd_guide' },
      { text: 'Compara el body con el GET del mismo recurso y conserva los campos que no cambias (read-modify-write).', tool: 'hd_isapi_call' },
    ],
    fix: { text: 'Corrige el id/campo y reenvia; las escrituras exigen confirmed + dry_run:false.', tool: 'hd_isapi_call' },
    source: 'manual ISAPI (Error Codes in ResponseStatus) + V4.90.310 en vivo',
    live: true,
  },
  {
    id: 'unsupported-503',
    title: '503 / funcion no implementada o id inexistente',
    keywords: ['503', 'no implementado', 'not implemented', 'unsupported', 'no soportado', 'service unavailable'],
    meaning: 'En este firmware un 503 suele ser "esa ruta no existe" o "ese id no existe", no una caida del servicio. Tambien aparece en features que el modelo no trae.',
    fix_by: 'agent',
    checks: [
      { text: 'Comprueba la capability de la familia; si falta, la funcion no esta.', tool: 'hd_isapi_call', isapi: 'GET /ISAPI/<familia>/capabilities' },
      { text: 'Descubre el id real (hddId, canal, usuario) antes de repetir.', tool: 'hd_storage_checks' },
    ],
    fix: { text: 'No insistas con el mismo id: usa la ruta/feature que el catalogo marca como soportada para este modelo.', tool: 'hd_guide' },
    source: 'LIMITACIONES-HIKVISION.md + V4.90.310 en vivo',
    live: true,
  },
  {
    id: 'login-locked',
    title: 'No puedo entrar: contrasena, bloqueo o sesion',
    keywords: ['password', 'contrasena', 'login', 'no entra', 'bloqueado', 'locked', '401', 'sesion', 'web session'],
    meaning: 'ISAPI usa Digest MD5; si no hay challenge usable cae a login de sesion (SHA-256 con rondas + cookie WebSession). Varios intentos fallidos bloquean la cuenta.',
    fix_by: 'operator',
    checks: [
      { text: 'Verifica que el perfil define HIKDEVICE_USER/HIKDEVICE_PASS (sin imprimir valores).', tool: 'hd_doctor' },
      { text: 'Prueba una lectura minima y mira si es 401 o timeout.', tool: 'hd_device_info' },
      { text: 'Comprueba bloqueo por intentos en la UI de usuarios.', ui: 'System Configuration > User Management' },
    ],
    fix: { text: 'Corrige la contrasena o desbloquea la cuenta en la UI/consola; no reintentes en bucle.', tool: 'hd_doctor' },
    ui_path: 'System Configuration > User Management',
    isapi: ['/ISAPI/Security/sessionLogin', '/ISAPI/Security/users'],
    source: 'isapi.ts + LIMITACIONES-HIKVISION.md (auth)',
    live: true,
  },
  {
    id: 'network-unreachable',
    title: 'El equipo no responde (timeout, host equivocado)',
    keywords: ['timeout', 'no responde', 'unreachable', 'red', 'network', 'ip', 'ping', 'conexion'],
    meaning: 'O la IP/host del perfil no es la del equipo, o no hay ruta L3, o el puerto 80 esta cerrado. Un timeout nunca es un 403.',
    fix_by: 'operator',
    checks: [
      { text: 'Comprueba alcance y puertos desde el PC que ejecuta el MCP.', tool: 'hd_net_check' },
      { text: 'Escanea la LAN y compara MAC/serial con el perfil.', tool: 'hd_lan_scan' },
      { text: 'Si el equipo es nuevo o esta en otra subred, busca por SADP.', tool: 'hd_sadp_scan' },
    ],
    fix: { text: 'Corrige IP/DHCP o el cableado; si el equipo esta en otra subred, usa SADP para fijar la IP.', tool: 'hd_sadp_set_network' },
    ui_path: 'System Configuration > Network Configuration > Network Parameter',
    isapi: ['/ISAPI/System/Network/interfaces', '/ISAPI/System/deviceInfo'],
    evidence: 'hd_net_check',
    source: 'LIMITACIONES-HIKVISION.md + V4.90.310 en vivo',
    live: true,
  },
  {
    id: 'hikconnect-offline',
    title: 'Hik-Connect / plataforma dice offline',
    keywords: ['hik-connect', 'hikconnect', 'nube', 'cloud', 'platform access', 'offline en app', 'plataforma'],
    meaning: 'El equipo puede estar bien en LAN y sin salida a la nube: DNS, puerto 443, plataforma deshabilitada o cuenta mal vinculada.',
    fix_by: 'operator',
    checks: [
      { text: 'Lee el estado de plataforma/Hik-Connect y su modo.', tool: 'hd_hikconnect_info', isapi: '/ISAPI/System/Network/Integrate' },
      { text: 'Comprueba red, DNS y gateway del equipo.', tool: 'hd_net_check', isapi: '/ISAPI/System/Network/interfaces' },
      { text: 'Desde la nube, confirma que la cuenta ve el equipo.', tool: 'hkc_whoami' },
    ],
    fix: { text: 'Corrige DNS/salida o vuelve a habilitar la plataforma con gate; el alta en la nube se hace en la app/portal.', tool: 'hd_isapi_call', isapi: 'PUT /ISAPI/System/Network/Integrate' },
    ui_path: 'System Configuration > Network Configuration > Hik-Connect',
    isapi: ['/ISAPI/System/Network/Integrate', '/ISAPI/System/Network/Interfaces'],
    evidence: 'hd_hikconnect_info',
    source: 'LIMITACIONES-HIKVISION.md + V4.90.310 en vivo',
    live: true,
  },
  {
    id: 'poe-port',
    title: 'Puerto PoE sin camara o sin alimentacion',
    keywords: ['poe', 'puerto', 'alimentacion', 'power', 'camara no aparece', 'plug and play'],
    meaning: 'El NVR alimenta la camara por PoE y la adopta como plug&play. Un puerto sin link puede ser cable, presupuesto PoE o camara que no negocia.',
    fix_by: 'operator',
    checks: [
      { text: 'Lee capacidades y estado PoE del NVR.', tool: 'hd_isapi_call', isapi: '/ISAPI/System/Network/POE/capabilities' },
      { text: 'Comprueba el estado de los canales del NVR y su IP.', tool: 'hd_channel_status' },
      { text: 'Escanea la LAN para ver si la camara esta en otra IP.', tool: 'hd_lan_scan' },
    ],
    fix: { text: 'Corrige el cable o el puerto; el alta de canal es escritura gateada (y un slot plug&play es de solo lectura hasta pasarlo a manual).', tool: 'hd_channel_add' },
    ui_path: 'Device Access > Device > Video Device > Channel Management (PoE Settings)',
    isapi: ['/ISAPI/System/Network/POE/capabilities', '/ISAPI/ContentMgmt/InputProxy/channels'],
    source: 'LIMITACIONES-HIKVISION.md + V4.90.310 en vivo',
    live: true,
  },
  {
    id: 'playback-provisional',
    title: 'La descarga llega a 100% pero el archivo no reproduce',
    keywords: ['descarga', 'download', 'no reproduce', 'provisional', '100', 'video download', 'imkh'],
    meaning: 'Al llegar a percent:100 el archivo servido es provisional (cabecera IMKH). `saveDownload()` reintenta hasta que el contenedor es real (ftyp/RIFF + content-length).',
    fix_by: 'agent',
    checks: [
      { text: 'Consulta el estado de la descarga con wait:<segundos>; el primer poll siempre es 0.', tool: 'hc_video_download_status' },
      { text: 'Repite el guardado y mira `attempts`; no prometas el archivo en el primer 100%.', tool: 'hc_video_download' },
    ],
    fix: { text: 'Ajusta HIKCENTRAL_VIDEO_SETTLE_DELAY_MS si el servidor tarda mas en consolidar; no es un problema del video.', tool: 'hc_video_download_status' },
    ui_path: 'Playback > Download',
    isapi: ['/ISAPI/ContentMgmt/download'],
    source: 'LIMITACIONES.md (descarga) + V3.1.0.0 en vivo',
    live: true,
  },
  {
    id: 'email-alerts',
    title: 'Las alertas por correo no salen',
    keywords: ['email', 'correo', 'smtp', 'alerta', 'notification', 'mail'],
    meaning: 'El servidor SMTP, el remitente o el enlace de notificacion estan mal; el evento puede existir y no tener destinatario.',
    fix_by: 'operator',
    checks: [
      { text: 'Lee la configuracion de mailing y su capability.', tool: 'hd_isapi_call', isapi: '/ISAPI/System/Network/mailing' },
      { text: 'Comprueba que el evento tiene linkage a email (no solo el evento).', tool: 'hd_isapi_call' },
      { text: 'Prueba el envio desde la UI con el boton Test.', ui: 'Event Center > Event Configuration > Email' },
    ],
    fix: { text: 'Corrige SMTP/remitente/destinatario con gate y vuelve a probar.', tool: 'hd_isapi_call', isapi: 'PUT /ISAPI/System/Network/mailing' },
    ui_path: 'Event Center > Event Configuration > Email',
    isapi: ['/ISAPI/System/Network/mailing', '/ISAPI/Event/triggers'],
    source: 'V4.90.310 en vivo (mailing) + LIMITACIONES-HIKVISION.md',
    live: true,
  },
  {
    id: 'smart-test-403',
    title: 'Diagnostico SMART / test de disco da 403',
    keywords: ['smart', 'test disco', 'hd_smart_test', '403 smart', 'diagnostico'],
    meaning: 'El test SMART exige Administrator y aun asi algunos modelos lo rechazan; con Operator el 403 es de cuenta, no del disco.',
    fix_by: 'operator',
    checks: [
      { text: 'Confirma el nivel de cuenta usado.', tool: 'hd_doctor' },
      { text: 'Lee la salud de discos sin lanzar test.', tool: 'hd_storage_checks' },
    ],
    fix: { text: 'Usa Administrator o la UI de mantenimiento; no es un fallo del disco.', ui: 'Maintenance and Security > System Maintenance' },
    ui_path: 'Maintenance and Security > System Maintenance',
    isapi: ['/ISAPI/ContentMgmt/Storage/hdd'],
    source: 'LIMITACIONES-HIKVISION.md (permisos) + V4.90.310 en vivo',
    live: true,
  },
  {
    id: 'upgrade-failed',
    title: 'Actualizacion de firmware falla o no aparece',
    keywords: ['firmware', 'upgrade', 'actualizar', 'version', 'upgrade failed', 'reinicio'],
    meaning: 'La ruta de upgrade cambia por modelo; un fallo de red o un paquete de otro modelo deja el equipo igual. Nunca actualices a ciegas por passthrough.',
    fix_by: 'operator',
    checks: [
      { text: 'Lee modelo, firmware y build exactos.', tool: 'hd_device_info' },
      { text: 'Comprueba espacio libre y estado del equipo.', tool: 'hd_storage_checks' },
      { text: 'Valida que el paquete corresponde al modelo/serie.', ui: 'Maintenance and Security > System Maintenance > Upgrade' },
    ],
    fix: { text: 'Sube el firmware por la UI con alimentacion estable; es la unica escritura que no se hace por passthrough.', ui: 'Maintenance and Security > System Maintenance' },
    ui_path: 'Maintenance and Security > System Maintenance > Upgrade',
    isapi: ['/ISAPI/System/updateFirmware'],
    source: 'LIMITACIONES-HIKVISION.md + V4.90.310 en vivo',
    live: true,
  },
  {
    id: 'tls-cert',
    title: 'HTTPS/TLS: certificado no valido o conexion rechazada',
    keywords: ['tls', 'https', 'certificado', 'certificate', 'ssl', 'ca', 'handshake'],
    meaning: 'El cliente Node valida el certificado del equipo. NODE_TLS_REJECT_UNAUTHORIZED=0 solo vale en laboratorio; en produccion se usa el PEM del equipo.',
    fix_by: 'operator',
    checks: [
      { text: 'Lee el certificado del equipo y su caducidad.', tool: 'hd_isapi_call', isapi: '/ISAPI/Security/webCertificate' },
      { text: 'Confirma que NODE_EXTRA_CA_CERTS y HIKCENTRAL_CA_FILE apuntan al mismo PEM.', tool: 'hd_doctor' },
    ],
    fix: { text: 'Instala/renueva el certificado en la UI; no desactives la validacion TLS.', ui: 'Maintenance and Security > Security > TLS' },
    ui_path: 'Maintenance and Security > Security > TLS',
    isapi: ['/ISAPI/Security/webCertificate', '/ISAPI/Security/deviceCertificate/certificates'],
    source: 'AGENTS.md (TLS) + V4.90.310 en vivo',
    live: true,
  },
  {
    id: 'acs-user-card',
    title: 'ACS: usuario/tarjeta no abre o no existe',
    keywords: ['acs', 'tarjeta', 'card', 'huella', 'face', 'rostro', 'control de acceso', 'employee', 'puerta'],
    meaning: 'El terminal no crea plantillas de permiso, solo las configura. Los bodies de tarjeta no son los del manual y un 200 no prueba que el recurso exista.',
    fix_by: 'operator',
    checks: [
      { text: 'Lee capacidades reales del terminal (raiz plana isSupport*).', tool: 'hd_acs_capabilities' },
      { text: 'Comprueba estado de puerta/lector y eventos recientes.', tool: 'hd_acs_workstatus' },
      { text: 'Verifica usuario, tarjeta y nivel de acceso con ids reales.', tool: 'hd_acs_cards' },
    ],
    fix: { text: 'Alta de tarjeta con el body medido {CardInfo:{employeeNo,cardNo,cardType:"normalCard",checkCardNo:true,checkEmployeeNo:true}}.', tool: 'hd_acs_cards' },
    ui_path: 'Device Access > Access Control Device > Person Management',
    isapi: ['/ISAPI/AccessControl/CardInfo/SetUp', '/ISAPI/AccessControl/UserInfo/SetUp'],
    evidence: 'hd_acs_capabilities',
    source: 'LIMITACIONES-HIKVISION.md (ACS) + terminal DS-K1T342MFWX-E1 en vivo',
    live: true,
  },
  {
    id: 'wrong-device-404',
    title: '404 / ruta que este equipo no tiene',
    keywords: ['404', 'not found', 'no encontrado', 'ruta no existe', 'equipo equivocado', 'modelo no soporta', 'acs en nvr', 'funcion no existe'],
    meaning: 'En este firmware el 404 casi no se usa: lo normal es 403. Un 404 suele significar que la ruta no existe en ese modelo o que el perfil apunta al tipo de equipo equivocado (p. ej. una ruta ACS contra un NVR).',
    fix_by: 'operator',
    checks: [
      { text: 'Confirma modelo, firmware y tipo real del perfil.', tool: 'hd_device_info' },
      { text: 'Comprueba que la ruta esta en el catalogo y que su familia aplica a este equipo.', tool: 'hd_doctor' },
      { text: 'Lee la capability de la familia; si no existe, la funcion no esta en este firmware.', tool: 'hd_isapi_call', isapi: 'GET /ISAPI/System/capabilities' },
    ],
    fix: { text: 'Si el equipo no soporta la funcion, no hay escritura que la cree: usa el equipo correcto (p. ej. el terminal ACS) o la UI del modelo.', ui: 'Maintenance and Security > Hardware Information' },
    ui_path: 'Maintenance and Security > Hardware Information',
    isapi: ['/ISAPI/System/deviceInfo', '/ISAPI/System/capabilities'],
    evidence: 'hd_device_info',
    source: 'LIMITACIONES-HIKVISION.md (404 vs 403, ACS en NVR) + V4.90.310 en vivo',
    live: true,
  },
  {
    id: 'channel-password',
    title: 'Canal offline por usuario/contrasena de la camara',
    keywords: ['contrasena de la camara', 'password camara', '401 camara', 'canal no conecta', 'error de usuario o contrasena', 'credencial camara'],
    meaning: 'El NVR se conecta a la camara con las credenciales guardadas en el canal. Si la camara las cambio o se teclearon mal, el slot queda offline aunque la red este bien. La contrasena nunca se muestra en el chat.',
    fix_by: 'operator',
    checks: [
      { text: 'Lee el estado del canal y su traduccion (no el numero crudo).', tool: 'hd_channel_status' },
      { text: 'Comprueba que la IP del slot responde y que el canal no esta en conflicto con otro.', tool: 'hd_input_channels' },
      { text: 'Prueba alcance del NVR a la camara antes de tocar credenciales.', tool: 'hd_net_check' },
    ],
    fix: { text: 'Reescribe el canal reusando la contrasena del grabador (useRecorderPassword) o la correcta del usuario; es escritura gateada.', tool: 'hd_channel_move' },
    ui_path: 'Device Access > Device > Video Device > Channel Management',
    isapi: ['/ISAPI/ContentMgmt/InputProxy/channels', '/ISAPI/ContentMgmt/InputProxy/channels/status'],
    evidence: 'hd_channel_status',
    source: 'LIMITACIONES-HIKVISION.md (canales) + V4.90.310 en vivo',
    live: true,
  },
  {
    id: 'playback-hls-404',
    title: 'Reproduccion en navegador: el HLS grabado da 404',
    keywords: ['playback 404', 'm3u8', 'hls', 'no reproduce', 'reproduccion en navegador', 'pantalla negra playback', 'grabado no abre'],
    meaning: 'En esta instalacion el HLS EN VIVO del gateway funciona, pero el HLS GRABADO da 404 y devuelve la misma URL cacheada para ventanas distintas. go2rtc sirve el vivo, no el playback de este firmware. No prometas que ese m3u8 existe.',
    fix_by: 'vendor',
    checks: [
      { text: 'Separa vivo de grabado: comprueba el stream en vivo antes de culpar al playback.', tool: 'hd_isapi_call', isapi: 'GET /ISAPI/Streaming/channels' },
      { text: 'Verifica que SI hay grabacion en la ventana (track y hora local).', tool: 'hd_video_search' },
      { text: 'Para una descarga real, usa la via del gateway y espera el contenedor final (no el provisional).', tool: 'hc_video_download' },
    ],
    fix: { text: 'No hay arreglo por ISAPI en este firmware: entrega el video por descarga del gateway o pide la reproduccion en la UI local del NVR.', ui: 'Playback' },
    ui_path: 'Playback',
    isapi: ['/ISAPI/Streaming/channels', '/ISAPI/ContentMgmt/search'],
    evidence: 'hd_video_search',
    source: 'docs/GUIA-VISIONADO.md + V4.90.310 en vivo (HLS grabado 404)',
    live: true,
  },
  {
    id: 'capacity-limit',
    title: 'Limite de canales, usuarios o recursos',
    keywords: ['limite', 'limit', 'maximo', 'capacity', 'no cabe', 'sin espacio', 'canales maximos'],
    meaning: 'Cada modelo tiene un maximo de canales, usuarios, discos o reglas. No es un bug: la capability y el modelo lo marcan.',
    fix_by: 'operator',
    checks: [
      { text: 'Lee cuantos canales/usuarios hay y el maximo del modelo.', tool: 'hd_input_channels' },
      { text: 'Comprueba la capability de la familia antes de pedir mas.', tool: 'hd_isapi_call', isapi: 'GET /ISAPI/System/capabilities' },
    ],
    fix: { text: 'Amplia equipo o reduce configuracion; no hay tool que supere el limite fisico.', ui: 'Device Access > Device > Video Device' },
    isapi: ['/ISAPI/System/capabilities', '/ISAPI/Security/capabilities'],
    source: 'manual ISAPI + V4.90.310 (16 canales)',
    live: true,
  },
];

const norm = (s: string): string =>
  s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

const BY_ID = new Map(GUIDES.map((g) => [g.id, g]));
const BY_STATUS = new Map(Object.entries(ISAPI_STATUS_NAMES));
const BY_HEX = new Map(Object.entries(ISAPI_SUBCODES).map(([k, [hex, desc]]) => [hex.toLowerCase(), { key: k, desc }]));

/** Guias completas (copia defensiva para no mutar el modulo). */
export function listGuides(): Guide[] {
  return GUIDES.map((g) => ({ ...g }));
}

export function getGuide(id: string): Guide | undefined {
  const g = BY_ID.get(id);
  return g ? { ...g } : undefined;
}

/**
 * Busca guias por sintoma en texto libre. Puntua por coincidencia de keywords
 * (normalizadas) y devuelve las mejores, nunca una lista vacia de resultados
 * inventados: si no hay match, queda `[]` y el llamador puede pedir mas datos.
 */
export function matchGuides(symptom: string, limit = 3): Array<{ guide: Guide; score: number }> {
  const q = norm(symptom);
  if (!q.trim()) return [];
  const scored = GUIDES.map((g) => {
    let score = 0;
    for (const kw of g.keywords) {
      const k = norm(kw);
      const word = (w: string): boolean =>
        new RegExp(`(^|[^a-z0-9])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`).test(q);
      let hit = false;
      if (k.includes(' ')) {
        // Frase exacta, o todas sus palabras por separado ("camara ... offline").
        hit = q.includes(k) || k.split(/\s+/).every((w) => word(w));
      } else {
        hit = k.length <= 3 ? word(k) : q.includes(k);
      }
      if (hit) score += k.includes(' ') ? 3 : 2;
    }
    if (q.includes(norm(g.title))) score += 4;
    return { guide: g, score };
  }).filter((x) => x.score > 0);
  scored.sort((a, b) => b.score - a.score || a.guide.id.localeCompare(b.guide.id));
  return scored.slice(0, limit).map((x) => ({ guide: { ...x.guide }, score: x.score }));
}

/**
 * Traduce un ResponseStatus a una linea accionable. `null` si no hay ni codigo
 * ni HTTP que explicar (mejor no inventar).
 */
export function explainIsapiResponse(opts: {
  httpStatus?: number;
  statusCode?: string | number;
  subStatusCode?: string | number;
  statusString?: string;
}): string | null {
  const parts: string[] = [];
  const http = opts.httpStatus ? String(opts.httpStatus) : '';
  const status = opts.statusCode !== undefined ? String(opts.statusCode) : '';
  const sub = opts.subStatusCode !== undefined ? String(opts.subStatusCode) : '';

  if (http && HTTP_GUIDES[http]) {
    parts.push(`HTTP ${http}: ${HTTP_GUIDES[http].meaning}`);
  }
  if (status) {
    const name = BY_STATUS.get(status)?.replace(/\s+/g, ' ').trim() ?? opts.statusString?.trim();
    let subDesc = '';
    let hex = '';
    let subName = '';
    if (sub) {
      const hit = ISAPI_SUBCODES[`${status}/${sub}`];
      if (hit) {
        hex = hit[0];
        subDesc = hit[1];
      } else if (/^0x[0-9a-f]+$/i.test(sub)) {
        const byHex = BY_HEX.get(sub.toLowerCase());
        if (byHex) {
          const row = ISAPI_SUBCODES[byHex.key];
          hex = row[0];
          subDesc = row[1];
          subName = byHex.key.slice(byHex.key.indexOf('/') + 1);
        }
      }
    }
    let line = `statusCode ${status}${name ? ` ${name}` : ''}`;
    const subLabel = subName || sub;
    if (subLabel) line += ` / subStatusCode ${subLabel}${hex ? ` (${hex})` : ''}`;
    if (subDesc) line += `: ${subDesc}`;
    if (opts.statusString && !name) line += `: ${opts.statusString.trim()}`;
    parts.push(line);
  }
  if (http && HTTP_GUIDES[http]) parts.push(`Siguiente paso: ${HTTP_GUIDES[http].advice}`);
  return parts.length ? `${parts.map((p) => p.replace(/\.+$/, '')).join('. ')}.` : null;
}

/** Cuenta de filas utiles de la tabla generada (para selfcheck/tests). */
export const ISAPI_ERROR_ROWS = Object.keys(ISAPI_SUBCODES).length;
