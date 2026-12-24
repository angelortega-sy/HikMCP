import dgram from 'node:dgram';
import { networkInterfaces } from 'node:os';
import { randomUUID } from 'node:crypto';
import { HcError } from '@hikmcp/shared';

// SADP (Search Active Devices Protocol) is the only Hikvision protocol that
// answers before a device has an IP you can reach: UDP/37020, XML, multicast
// and broadcast. It is deliberately separate from hd_lan_scan (TCP): a new
// recorder can be on 192.168.1.64 while your PC is on 192.168.10.x and SADP
// still sees it, which is exactly the onboarding case.
//
// Scope is intentionally narrow: discovery, activation, and network settings.
// Password reset, factory restore, firmware and user management stay out.
export const SADP_PORT = 37020;
export const SADP_MULTICAST = '239.255.255.250';
const SADP_DEFAULT_TIMEOUT_MS = 3_000;

export interface SadpDevice {
  ip: string | null;
  mac: string | null;
  serial: string | null;
  model: string | null;
  deviceType: string | null;
  description: string | null;
  firmware: string | null;
  dspVersion: string | null;
  bootTime: string | null;
  activated: boolean | null;
  dhcp: boolean | null;
  ipv4: { address: string | null; subnetMask: string | null; gateway: string | null };
  ports: { command: number | null; http: number | null; sdkOverTls: number | null };
  supportHcPlatform: boolean | null;
  hcPlatformEnable: boolean | null;
  oemInfo: string | null;
  analogChannels: number | null;
  digitalChannels: number | null;
  uuid: string | null;
}

export interface SadpScanResult {
  count: number;
  devices: SadpDevice[];
  probe_targets: string[];
  note: string;
}

export interface SadpCommandResult {
  sent: boolean;
  matched: boolean;
  device: SadpDevice | null;
  probe_targets: string[];
  note: string;
}

/** Escape a value for XML text content. Passwords must never break the probe. */
export function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function xmlUnescape(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function tag(xml: string, name: string): string | null {
  const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i').exec(xml);
  return m ? xmlUnescape(m[1].trim()) : null;
}

function boolOrNull(value: string | null): boolean | null {
  if (value === null) return null;
  if (/^(1|true|yes|on)$/i.test(value)) return true;
  if (/^(0|false|no|off)$/i.test(value)) return false;
  return null;
}

function numberOrNull(value: string | null): number | null {
  if (value === null || value.trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Uppercase colon-separated MAC; accepts 4C-BD-8F-61-CC-5C too. */
export function normalizeMac(value: string | null | undefined): string | null {
  if (!value) return null;
  const hex = value.replace(/[^0-9a-f]/gi, '').toUpperCase();
  if (hex.length !== 12) return value.trim().toUpperCase();
  return hex.match(/.{2}/g)!.join(':');
}

/** Parse one ProbeMatch XML; returns null for malformed or unrelated packets. */
export function parseProbeMatch(xml: string): SadpDevice | null {
  if (!/<ProbeMatch(?:\s|>)/i.test(xml)) return null;
  const ip = tag(xml, 'IPv4Address');
  const mac = normalizeMac(tag(xml, 'MAC'));
  if (!ip && !mac) return null;
  return {
    ip,
    mac,
    serial: tag(xml, 'DeviceSN'),
    model: tag(xml, 'DeviceDescription'),
    deviceType: tag(xml, 'DeviceType'),
    description: tag(xml, 'DeviceDescription'),
    firmware: tag(xml, 'SoftwareVersion'),
    dspVersion: tag(xml, 'DSPVersion'),
    bootTime: tag(xml, 'BootTime'),
    activated: boolOrNull(tag(xml, 'Activated')),
    dhcp: boolOrNull(tag(xml, 'DHCP')),
    ipv4: {
      address: ip,
      subnetMask: tag(xml, 'IPv4SubnetMask'),
      gateway: tag(xml, 'IPv4Gateway'),
    },
    ports: {
      command: numberOrNull(tag(xml, 'CommandPort')),
      http: numberOrNull(tag(xml, 'HttpPort')),
      sdkOverTls: numberOrNull(tag(xml, 'SDKOverTLSPort')),
    },
    supportHcPlatform: boolOrNull(tag(xml, 'SupportHCPlatform')),
    hcPlatformEnable: boolOrNull(tag(xml, 'HCPlatformEnable')),
    oemInfo: tag(xml, 'OEMInfo'),
    analogChannels: numberOrNull(tag(xml, 'AnalogChannelNum')),
    digitalChannels: numberOrNull(tag(xml, 'DigitalChannelNum')),
    uuid: tag(xml, 'Uuid'),
  };
}

/** Mask the three sensitive SADP XML tags. Used for dry-run and any log echo. */
export function redactSadpXml(xml: string): string {
  return xml.replace(
    /<(Password|Code|SecurityCode)(\s[^>]*)?>[\s\S]*?<\/\1>/gi,
    '<$1$2>***</$1>',
  );
}

export function buildActivateXml(mac: string, password: string, uuid = randomUUID()): string {
  return `<?xml version="1.0" encoding="utf-8"?><Probe><Uuid>${xmlEscape(uuid)}</Uuid><MAC>${xmlEscape(normalizeMac(mac) ?? mac)}</MAC><Types>activate</Types><Password>${xmlEscape(password)}</Password></Probe>`;
}

export function buildSetNetworkXml(input: {
  mac: string;
  password: string;
  ip: string;
  mask: string;
  gateway: string;
  dhcp: boolean;
  commandPort: number;
  httpPort: number;
  uuid?: string;
}): string {
  return `<?xml version="1.0" encoding="utf-8"?><Probe><Uuid>${xmlEscape(input.uuid ?? randomUUID())}</Uuid><Types>update</Types><PWErrorParse>true</PWErrorParse><MAC>${xmlEscape(normalizeMac(input.mac) ?? input.mac)}</MAC><Password>${xmlEscape(input.password)}</Password><IPv4Address>${xmlEscape(input.ip)}</IPv4Address><CommandPort>${input.commandPort}</CommandPort><HttpPort>${input.httpPort}</HttpPort><IPv4SubnetMask>${xmlEscape(input.mask)}</IPv4SubnetMask><IPv4Gateway>${xmlEscape(input.gateway)}</IPv4Gateway><DHCP>${input.dhcp ? 'true' : 'false'}</DHCP></Probe>`;
}

interface ProbeTarget {
  address: string;
  label: string;
}

function ipv4ToInt(ip: string): number {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    throw new HcError('BAD_ARG', `'${ip}' is not a valid IPv4 address.`);
  }
  return ((parts[0] * 256 + parts[1]) * 256 + parts[2]) * 256 + parts[3];
}

function intToIpv4(value: number): string {
  return [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255].join('.');
}

function maskToInt(mask: string): number {
  const parts = mask.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    throw new HcError('BAD_ARG', `'${mask}' is not a valid IPv4 netmask.`);
  }
  return ((parts[0] * 256 + parts[1]) * 256 + parts[2]) * 256 + parts[3];
}

function directedBroadcast(ip: string, mask: string): string {
  const host = ipv4ToInt(ip);
  const maskInt = maskToInt(mask);
  return intToIpv4((host & maskInt) | (~maskInt >>> 0));
}

function broadcastForCidr(cidr: string): string {
  const m = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(cidr.trim());
  if (!m) throw new HcError('BAD_ARG', `subnet must be CIDR like 192.168.10.0/24, got '${cidr}'.`);
  const prefix = Number(m[2]);
  if (prefix < 24 || prefix > 32) throw new HcError('BAD_ARG', `Refusing /${prefix}: only /24.. /32 are accepted.`);
  const host = ipv4ToInt(m[1]);
  const maskInt = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return intToIpv4((host & maskInt) | (~maskInt >>> 0));
}

function targetsFor(subnet?: string): ProbeTarget[] {
  const targets = new Map<string, ProbeTarget>();
  targets.set(SADP_MULTICAST, { address: SADP_MULTICAST, label: 'multicast' });
  targets.set('255.255.255.255', { address: '255.255.255.255', label: 'broadcast' });
  for (const [name, list] of Object.entries(networkInterfaces())) {
    for (const item of list ?? []) {
      if (item.family !== 'IPv4' || item.internal) continue;
      const mask = item.netmask;
      try {
        const directed = directedBroadcast(item.address, mask);
        targets.set(directed, { address: directed, label: `broadcast:${name}` });
      } catch {
        // A malformed interface must not break the probes that do work.
      }
    }
  }
  if (subnet) {
    const directed = broadcastForCidr(subnet);
    targets.set(directed, { address: directed, label: 'broadcast:subnet' });
  }
  return [...targets.values()];
}

interface ProbeSession {
  devices: SadpDevice[];
  targets: ProbeTarget[];
}

function openSocket(): Promise<dgram.Socket> {
  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  return new Promise((resolve, reject) => {
    const fail = (e: Error) => {
      socket.close();
      reject(new HcError('NETWORK', `SADP UDP socket could not start: ${e.message}`));
    };
    socket.once('error', fail);
    socket.bind(0, '0.0.0.0', () => {
      socket.off('error', fail);
      socket.on('error', () => { /* late errors are handled by the caller's timeout */ });
      try {
        socket.setBroadcast(true);
        socket.setMulticastTTL(1);
        socket.setMulticastLoopback(true);
      } catch {
        // Some Windows adapters reject multicast options; broadcast still works.
      }
      resolve(socket);
    });
  });
}

function collect(socket: dgram.Socket, devices: Map<string, SadpDevice>): void {
  socket.on('message', (msg) => {
    const device = parseProbeMatch(msg.toString('utf8'));
    if (!device) return;
    const key = device.mac ?? device.ip ?? device.uuid ?? '';
    if (!key || devices.has(key)) return;
    devices.set(key, device);
  });
}

async function sendProbe(
  xml: string,
  targets: ProbeTarget[],
  socket: dgram.Socket,
): Promise<void> {
  const packet = Buffer.from(xml, 'utf8');
  for (const target of targets) {
    await new Promise<void>((resolve, reject) => {
      socket.send(packet, 0, packet.length, SADP_PORT, target.address, (err) => {
        if (err) reject(err); else resolve();
      });
    }).catch((e: Error) => {
      throw new HcError('NETWORK', `SADP send to ${target.address} failed: ${e.message}`);
    });
  }
}

function wait(socket: dgram.Socket, devices: Map<string, SadpDevice>, targets: ProbeTarget[], timeoutMs: number): Promise<ProbeSession> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      socket.close();
      resolve({ devices: [...devices.values()], targets });
    }, timeoutMs);
    socket.once('close', () => {
      clearTimeout(timer);
      resolve({ devices: [...devices.values()], targets });
    });
  });
}

/** Discover Hikvision devices over SADP. No credentials and no TCP. */
export async function sadpScan(options: { timeoutMs?: number; subnet?: string } = {}): Promise<SadpScanResult> {
  const timeoutMs = options.timeoutMs ?? SADP_DEFAULT_TIMEOUT_MS;
  const targets = targetsFor(options.subnet);
  const socket = await openSocket();
  const devices = new Map<string, SadpDevice>();
  collect(socket, devices);
  const inquiry = `<?xml version="1.0" encoding="utf-8"?><Probe><Uuid>${randomUUID()}</Uuid><Types>inquiry</Types></Probe>`;
  const inquiryV32 = `<?xml version="1.0" encoding="utf-8"?><Probe><Uuid>${randomUUID()}</Uuid><Types>inquiry_v32</Types></Probe>`;
  try {
    await sendProbe(inquiry, targets, socket);
    await sendProbe(inquiryV32, targets, socket);
  } catch (e) {
    socket.close();
    throw e;
  }
  const session = await wait(socket, devices, targets, timeoutMs);
  const list = session.devices.sort((a, b) => (a.ip ?? '').localeCompare(b.ip ?? '', undefined, { numeric: true }));
  return {
    count: list.length,
    devices: list,
    probe_targets: session.targets.map((t) => `${t.address}:${SADP_PORT} (${t.label})`),
    note: list.length
      ? 'SADP ve equipos aunque esten en otra subred o sin IP valida. Verifica MAC/serie antes de activar.'
      : 'Sin respuestas SADP. Revisa que el equipo este en la misma LAN/VLAN, que el firewall permita UDP 37020 y que SADP no este deshabilitado; prueba timeoutMs mayor.',
  };
}

/** Send one SADP write command and wait for a matching ProbeMatch. */
async function sadpCommand(
  xml: string,
  expected: { mac?: string; ip?: string },
  timeoutMs: number,
): Promise<SadpCommandResult> {
  const targets = targetsFor();
  const socket = await openSocket();
  const devices = new Map<string, SadpDevice>();
  collect(socket, devices);
  try {
    await sendProbe(xml, targets, socket);
  } catch (e) {
    socket.close();
    throw e;
  }
  const session = await wait(socket, devices, targets, timeoutMs);
  const wantMac = normalizeMac(expected.mac);
  const match = session.devices.find((d) => (wantMac && d.mac === wantMac) || (expected.ip && d.ip === expected.ip)) ?? null;
  return {
    sent: true,
    matched: Boolean(match),
    device: match,
    probe_targets: session.targets.map((t) => `${t.address}:${SADP_PORT} (${t.label})`),
    note: match
      ? 'El equipo respondio a SADP. Re-escanea para confirmar IP/estado y, si cambiaste red, prueba ISAPI en la IP nueva.'
      : 'No llego ProbeMatch en la ventana. El cambio pudo aplicarse y el equipo estar reiniciando o cambiando de IP: re-escanea antes de reintentar. No repitas a ciegas.',
  };
}

export async function sadpActivate(input: { mac: string; password: string; timeoutMs?: number }): Promise<SadpCommandResult> {
  const xml = buildActivateXml(input.mac, input.password);
  return sadpCommand(xml, { mac: input.mac }, input.timeoutMs ?? SADP_DEFAULT_TIMEOUT_MS);
}

export async function sadpSetNetwork(input: {
  mac: string;
  password: string;
  ip: string;
  mask: string;
  gateway: string;
  dhcp: boolean;
  commandPort: number;
  httpPort: number;
  timeoutMs?: number;
}): Promise<SadpCommandResult> {
  const xml = buildSetNetworkXml(input);
  return sadpCommand(xml, { mac: input.mac }, input.timeoutMs ?? SADP_DEFAULT_TIMEOUT_MS);
}
