/**
 * ONVIF / WS-Discovery support for third-party cameras.
 *
 * Deliberately narrow: discovery, device info, media profiles, stream and
 * snapshot URIs and PTZ movement. No user management, no firmware, no
 * discovery outside the private LAN. SOAP is built by hand so the server
 * keeps zero new dependencies.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { lookup } from 'node:dns/promises';
import { envFlag } from '@hikmcp/shared';

export const ONVIF_DISCOVERY_PORT = 3702;
export const ONVIF_MULTICAST = '239.255.255.250';
export const ONVIF_DISCOVERY_TIMEOUT_MS = 3000;

const NS_DEVICE = 'http://www.onvif.org/ver10/device/wsdl';
const NS_MEDIA = 'http://www.onvif.org/ver10/media/wsdl';
const NS_PTZ = 'http://www.onvif.org/ver20/ptz/wsdl';
const NS_SCHEMA = 'http://www.onvif.org/ver10/schema';
const NS_WSSE =
  'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd';
const NS_WSU =
  'http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd';

export interface OnvifDevice {
  xaddr: string;
  ip: string;
  uuid: string | null;
  scopes: string[];
  types: string | null;
  name: string | null;
  hardware: string | null;
}

export interface OnvifCredentials {
  user?: string;
  pass?: string;
}

export interface OnvifProfile {
  token: string;
  name: string | null;
  width: number | null;
  height: number | null;
  encoding: string | null;
  fps: number | null;
  ptz: boolean;
}

export function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** First text content for a tag name, or null. */
export function tag(text: string, name: string): string | null {
  const re = new RegExp(`<[^>]*${name}[^>]*>([\\s\\S]*?)</[^>]*${name}>`, 'i');
  const match = re.exec(text);
  if (!match) return null;
  const value = match[1].replace(/<[^>]*>/g, '').trim();
  return value === '' ? null : unescapeXml(value);
}

/** Every text content for a tag name. */
export function tags(text: string, name: string): string[] {
  const re = new RegExp(`<[^>]*${name}[^>]*>([\\s\\S]*?)</[^>]*${name}>`, 'gi');
  const out: string[] = [];
  for (const match of text.matchAll(re)) {
    const value = match[1].replace(/<[^>]*>/g, '').trim();
    if (value !== '') out.push(unescapeXml(value));
  }
  return out;
}

function unescapeXml(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function envelope(body: string, creds?: OnvifCredentials): string {
  const security = creds?.user
    ? `<s:Header>${wsSecurity(creds.user, creds.pass ?? '')}</s:Header>`
    : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope">${security}<s:Body>${body}</s:Body></s:Envelope>`;
}

function wsSecurity(user: string, pass: string): string {
  const nonce = randomBytes(16);
  const created = new Date().toISOString();
  const digest = createHash('sha1')
    .update(Buffer.concat([nonce, Buffer.from(created, 'utf8'), Buffer.from(pass, 'utf8')]))
    .digest('base64');
  return `<wsse:Security xmlns:wsse="${NS_WSSE}" xmlns:wsu="${NS_WSU}"><wsse:UsernameToken><wsse:Username>${xmlEscape(
    user,
  )}</wsse:Username><wsse:Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest">${digest}</wsse:Password><wsse:Nonce EncodingType="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary">${nonce.toString(
    'base64',
  )}</wsse:Nonce><wsu:Created>${created}</wsu:Created></wsse:UsernameToken></wsse:Security>`;
}

function isPrivateV4(host: string): 'private' | 'blocked' {
  const parts = host.split('.');
  if (parts.length !== 4) return 'blocked';
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return 'blocked';
    const n = Number(part);
    if (n > 255) return 'blocked';
    octets.push(n);
  }
  const [a, b] = octets as [number, number, number, number];
  if (a === 10) return 'private';
  if (a === 172 && b >= 16 && b <= 31) return 'private';
  if (a === 192 && b === 168) return 'private';
  if (a === 127) return 'private'; // loopback local
  return 'blocked';
}

function isPrivateV6(host: string): 'private' | 'blocked' {
  // host llega sin corchetes (URL.hostname los quita) y sin zona.
  let h = host.split('%')[0]!.toLowerCase();
  if (h === '::1') return 'private'; // loopback local
  // IPv4-mapped (::ffff:192.168.1.10): clasifica la parte IPv4.
  const mapped = h.match(/^(?:::ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (mapped) return isPrivateV4(mapped[1]!);
  if (!h.includes(':')) return 'blocked';
  const first = h.split(':')[0]!;
  if (first === '' && (h === '::' || h.startsWith('::'))) return 'blocked'; // :: = ruta por defecto
  const firstGroup = Number.parseInt(first === '' ? '0' : first, 16);
  if (Number.isNaN(firstGroup)) return 'blocked';
  if (firstGroup >= 0xfe80 && firstGroup <= 0xfebf) return 'blocked'; // fe80::/10 link-local
  if (firstGroup >= 0xff00) return 'blocked'; // ff00::/8 multicast
  if (firstGroup >= 0xfc00 && firstGroup <= 0xfdff) return 'private'; // fc00::/7 ULA
  return 'blocked';
}

function isPrivateLiteral(host: string): boolean {
  const h = host.split('%')[0]!;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return isPrivateV4(h) === 'private';
  if (h.includes(':')) return isPrivateV6(h) === 'private';
  return false;
}

/**
 * Gate de destino para `onvifSoap`: solo permite objetivos privados
 * (RFC1918 + ULA `fc00::/7` + loopback). Lanza si el esquema no es
 * `http`/`https`, si el destino es link-local, metadata, multicast o
 * público, o si el hostname no resuelve a direcciones privadas.
 *
 * Salida explícita: `HIKDEVICE_ONVIF_ALLOW_PUBLIC` (vía `envFlag`) omite
 * el gate con aviso por stderr.
 */
export async function assertPrivateTarget(url: string): Promise<void> {
  if (envFlag(process.env.HIKDEVICE_ONVIF_ALLOW_PUBLIC)) {
    console.error(
      'HIKDEVICE_ONVIF_ALLOW_PUBLIC is set: ONVIF target check bypassed.',
    );
    return;
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Refused: ONVIF target is not a valid URL (${url}).`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Refused: ONVIF target scheme must be http or https (${parsed.protocol}).`,
    );
  }
  const host = parsed.hostname.replace(/^\[(.*)\]$/, '$1');
  if (host === '169.254.169.254' || host.toLowerCase().includes('metadata')) {
    throw new Error('Refused: ONVIF target is a cloud metadata endpoint.');
  }
  if (isPrivateLiteral(host)) return;
  // No es una IP literal privada (es pública, especial o un hostname):
  // los literales especiales se rechazan sin tocar la red.
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':')) {
    throw new Error('Refused: ONVIF target is not a private-LAN address.');
  }
  let resolved: Array<{ address: string }>;
  try {
    resolved = await lookup(host, { all: true });
  } catch {
    throw new Error(`Refused: ONVIF target hostname does not resolve (${host}).`);
  }
  if (resolved.length === 0 || !resolved.every((r) => isPrivateLiteral(r.address))) {
    throw new Error('Refused: ONVIF target does not resolve to a private-LAN address.');
  }
}

/** Send a SOAP request and return the raw response body. */
export async function onvifSoap(
  xaddr: string,
  action: string,
  body: string,
  creds?: OnvifCredentials,
  timeoutMs = 10000,
): Promise<string> {
  // Gate every target (xaddr, mediaXaddr, ptzXaddr all funnel through here).
  // NOTA TOCTOU: el DNS se resuelve aquí y el fetch abre su propia conexión
  // después; un nombre que cambie de IP entre ambas operaciones podría
  // eludir el gate. Se acepta porque el diseño ya asume red local de
  // confianza y el gate frena el SSRF oportunista, no un DNS adversario.
  await assertPrivateTarget(xaddr);
  const response = await fetch(xaddr, {
    method: 'POST',
    headers: {
      'content-type': `application/soap+xml; charset=utf-8; action="${action}"`,
    },
    body: envelope(body, creds),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  if (!response.ok) {
    const reason = tag(text, 'Text') ?? tag(text, 'faultstring') ?? '';
    throw new Error(
      `ONVIF ${action} failed: HTTP ${response.status}${reason ? ` (${reason})` : ''}`,
    );
  }
  return text;
}

function ipOf(xaddr: string): string {
  try {
    return new URL(xaddr).hostname;
  } catch {
    return xaddr;
  }
}

function friendlyName(scopes: string[]): string | null {
  for (const scope of scopes) {
    const match = /name\/[^/]+\/(.+)$/.exec(scope) ?? /hardware\/(.+)$/.exec(scope);
    if (match) return decodeURIComponent(match[1]);
  }
  return null;
}

/** WS-Discovery probe on UDP 3702, private LAN only. */
export function onvifDiscover(
  timeoutMs = ONVIF_DISCOVERY_TIMEOUT_MS,
): Promise<OnvifDevice[]> {
  return new Promise((resolve) => {
    const found = new Map<string, OnvifDevice>();
    const socket = createSocket({ type: 'udp4', reuseAddr: true });
    const message = `<?xml version="1.0" encoding="UTF-8"?>
<e:Envelope xmlns:e="http://www.w3.org/2003/05/soap-envelope" xmlns:w="http://schemas.xmlsoap.org/ws/2004/08/addressing" xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery" xmlns:dn="http://www.onvif.org/ver10/network/wsdl"><e:Header><w:MessageID>uuid:${randomBytes(
      16,
    )
      .toString('hex')
      .slice(0, 32)}</w:MessageID><w:To>urn:schemas-xmlsoap-org:ws:2005:04:discovery</w:To><w:Action>http://schemas.xmlsoap.org/ws/2005/04/discovery/Probe</w:Action></e:Header><e:Body><d:Probe><d:Types>dn:NetworkVideoTransmitter</d:Types></d:Probe></e:Body></e:Envelope>`;

    const finish = () => {
      try {
        socket.close();
      } catch {
        // already closed
      }
      resolve([...found.values()]);
    };

    socket.on('message', (buffer, remote) => {
      const text = buffer.toString('utf8');
      for (const addr of tags(text, 'XAddrs')) {
        for (const xaddr of addr.split(/\s+/).filter(Boolean)) {
          if (found.has(xaddr)) continue;
          const scopes = (tag(text, 'Scopes') ?? '')
            .split(/\s+/)
            .filter(Boolean);
          found.set(xaddr, {
            xaddr,
            ip: ipOf(xaddr) || remote.address,
            uuid: tag(text, 'Address'),
            scopes,
            types: tag(text, 'Types'),
            name: friendlyName(scopes),
            hardware: tag(text, 'Hardware'),
          });
        }
      }
    });
    socket.on('error', finish);
    socket.bind(() => {
      try {
        socket.setBroadcast(true);
        socket.setMulticastTTL(1);
        socket.addMembership(ONVIF_MULTICAST);
      } catch {
        // multicast may be unavailable; broadcast still works
      }
      const send = (host: string) =>
        socket.send(message, 0, message.length, 3702, host, () => {
          // ignore send errors, the timeout reports the outcome
        });
      send(ONVIF_MULTICAST);
      send('255.255.255.255');
      setTimeout(finish, Math.max(500, Math.min(timeoutMs, 15000)));
    });
  });
}

export async function onvifInfo(
  xaddr: string,
  creds?: OnvifCredentials,
): Promise<{ manufacturer: string | null; model: string | null; firmware: string | null; serialNumber: string | null; hardwareId: string | null; deviceXaddr: string; mediaXaddr: string | null; ptzXaddr: string | null }> {
  const [info, caps] = await Promise.all([
    onvifSoap(xaddr, `${NS_DEVICE}/GetDeviceInformation`, `<GetDeviceInformation xmlns="${NS_DEVICE}"/>`, creds),
    onvifSoap(xaddr, `${NS_DEVICE}/GetCapabilities`, `<GetCapabilities xmlns="${NS_DEVICE}"><Category>All</Category></GetCapabilities>`, creds).catch(() => ''),
  ]);
  const media = /<[^>]*Media[^>]*>[\s\S]*?<[^>]*XAddr>([^<]+)<\/[^>]*XAddr>/i.exec(caps);
  const ptz = /<[^>]*PTZ[^>]*>[\s\S]*?<[^>]*XAddr>([^<]+)<\/[^>]*XAddr>/i.exec(caps);
  const device = /<[^>]*Device[^>]*>[\s\S]*?<[^>]*XAddr>([^<]+)<\/[^>]*XAddr>/i.exec(caps);
  return {
    manufacturer: tag(info, 'Manufacturer'),
    model: tag(info, 'Model'),
    firmware: tag(info, 'FirmwareVersion'),
    serialNumber: tag(info, 'SerialNumber'),
    hardwareId: tag(info, 'HardwareId'),
    deviceXaddr: device?.[1]?.trim() ?? xaddr,
    mediaXaddr: media?.[1]?.trim() ?? null,
    ptzXaddr: ptz?.[1]?.trim() ?? null,
  };
}

export async function onvifProfiles(
  xaddr: string,
  creds?: OnvifCredentials,
): Promise<OnvifProfile[]> {
  const text = await onvifSoap(xaddr, `${NS_MEDIA}/GetProfiles`, `<GetProfiles xmlns="${NS_MEDIA}"/>`, creds);
  const out: OnvifProfile[] = [];
  const re = /<[^>]*Profiles\b[^>]*token="([^"]+)"[^>]*>([\s\S]*?)<\/[^>]*Profiles>/gi;
  for (const match of text.matchAll(re)) {
    const block = match[2];
    out.push({
      token: match[1],
      name: tag(block, 'Name'),
      width: num(tag(block, 'Width')),
      height: num(tag(block, 'Height')),
      encoding: tag(block, 'Encoding'),
      fps: num(tag(block, 'FrameRateLimit')),
      ptz: /<[^>]*PTZConfiguration\b/i.test(block),
    });
  }
  return out;
}

function num(value: string | null): number | null {
  if (value === null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export async function onvifStreamUri(
  mediaXaddr: string,
  profileToken: string,
  creds?: OnvifCredentials,
): Promise<string | null> {
  const text = await onvifSoap(
    mediaXaddr,
    `${NS_MEDIA}/GetStreamUri`,
    `<GetStreamUri xmlns="${NS_MEDIA}"><StreamSetup><Stream xmlns="${NS_SCHEMA}">RTP-Unicast</Stream><Transport xmlns="${NS_SCHEMA}"><Protocol>RTSP</Protocol></Transport></StreamSetup><ProfileToken>${xmlEscape(
      profileToken,
    )}</ProfileToken></GetStreamUri>`,
    creds,
  );
  return tag(text, 'Uri');
}

export async function onvifSnapshotUri(
  mediaXaddr: string,
  profileToken: string,
  creds?: OnvifCredentials,
): Promise<string | null> {
  const text = await onvifSoap(
    mediaXaddr,
    `${NS_MEDIA}/GetSnapshotUri`,
    `<GetSnapshotUri xmlns="${NS_MEDIA}"><ProfileToken>${xmlEscape(
      profileToken,
    )}</ProfileToken></GetSnapshotUri>`,
    creds,
  );
  return tag(text, 'Uri');
}

export interface OnvifPtzMove {
  action: 'status' | 'stop' | 'continuous' | 'absolute';
  profileToken: string;
  pan?: number;
  tilt?: number;
  zoom?: number;
  timeoutSeconds?: number;
}

export async function onvifPtz(
  ptzXaddr: string,
  move: OnvifPtzMove,
  creds?: OnvifCredentials,
): Promise<Record<string, unknown>> {
  const token = xmlEscape(move.profileToken);
  if (move.action === 'status') {
    const text = await onvifSoap(
      ptzXaddr,
      `${NS_PTZ}/GetStatus`,
      `<GetStatus xmlns="${NS_PTZ}"><ProfileToken>${token}</ProfileToken></GetStatus>`,
      creds,
    );
    const panTilt = /<[^>]*PanTilt\b[^>]*x="([^"]+)"[^>]*y="([^"]+)"/i.exec(text);
    return {
      pan: panTilt ? Number(panTilt[1]) : null,
      tilt: panTilt ? Number(panTilt[2]) : null,
      zoom: num(tag(text, 'ZoomPosition')),
      raw: text,
    };
  }
  if (move.action === 'stop') {
    const text = await onvifSoap(
      ptzXaddr,
      `${NS_PTZ}/Stop`,
      `<Stop xmlns="${NS_PTZ}"><ProfileToken>${token}</ProfileToken><PanTilt>true</PanTilt><Zoom>true</Zoom></Stop>`,
      creds,
    );
    return { stopped: true, raw: text };
  }
  const pan = (move.pan ?? 0).toFixed(3);
  const tilt = (move.tilt ?? 0).toFixed(3);
  const zoom = (move.zoom ?? 0).toFixed(3);
  if (move.action === 'continuous') {
    const text = await onvifSoap(
      ptzXaddr,
      `${NS_PTZ}/ContinuousMove`,
      `<ContinuousMove xmlns="${NS_PTZ}"><ProfileToken>${token}</ProfileToken><Velocity><PanTilt xmlns="${NS_SCHEMA}" x="${pan}" y="${tilt}"/><Zoom xmlns="${NS_SCHEMA}" x="${zoom}"/></Velocity>${move.timeoutSeconds ? `<Timeout>PT${Math.max(1, Math.round(move.timeoutSeconds))}S</Timeout>` : ''}</ContinuousMove>`,
      creds,
    );
    return { moved: 'continuous', pan: Number(pan), tilt: Number(tilt), zoom: Number(zoom), raw: text };
  }
  const text = await onvifSoap(
    ptzXaddr,
    `${NS_PTZ}/AbsoluteMove`,
    `<AbsoluteMove xmlns="${NS_PTZ}"><ProfileToken>${token}</ProfileToken><Position><PanTilt xmlns="${NS_SCHEMA}" x="${pan}" y="${tilt}"/><Zoom xmlns="${NS_SCHEMA}" x="${zoom}"/></Position></AbsoluteMove>`,
    creds,
  );
  return { moved: 'absolute', pan: Number(pan), tilt: Number(tilt), zoom: Number(zoom), raw: text };
}
