#!/usr/bin/env node
// Canales de notificacion nativos: Telegram (Bot API) y email (SMTP).
//
// La configuracion vive en secrets/notifications.env (git-ignored, 600) y las
// variables de entorno reales mandan. Este modulo nunca imprime el token, el
// chat_id ni la contrasena SMTP: solo el resultado o el mensaje de error.
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnvText } from './setup-secrets.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
export const NOTIFY_FILE = join(ROOT, 'secrets', 'notifications.env');
const TRUE = /^(1|true|yes|on)$/i;
const CHANNELS = new Set(['telegram', 'email']);

export function loadNotifyConfig({ env = process.env, file = NOTIFY_FILE, exists = existsSync, read = (p) => readFileSync(p, 'utf8') } = {}) {
  const fromFile = exists(file) ? parseEnvText(read(file)) : {};
  const v = (key) => String(env[key] ?? fromFile[key] ?? '').trim();
  const channels = v('HIKMCP_NOTIFY_CHANNELS')
    .split(',')
    .map((x) => x.trim().toLowerCase())
    .filter((x) => CHANNELS.has(x));
  return {
    file,
    channels: [...new Set(channels)],
    telegram: { token: v('HIKMCP_TELEGRAM_BOT_TOKEN'), chatId: v('HIKMCP_TELEGRAM_CHAT_ID') },
    email: {
      host: v('HIKMCP_SMTP_HOST'),
      port: Number(v('HIKMCP_SMTP_PORT') || 587),
      secure: v('HIKMCP_SMTP_SECURE') || 'starttls',
      user: v('HIKMCP_SMTP_USER'),
      pass: v('HIKMCP_SMTP_PASS'),
      from: v('HIKMCP_SMTP_FROM'),
      to: v('HIKMCP_SMTP_TO'),
    },
  };
}

/** Canales pedidos por flags; `--notify` usa la lista del archivo. */
export function configuredChannels(config, { notify = false, telegram = false, email = false } = {}) {
  const wanted = [];
  if (telegram) wanted.push('telegram');
  if (email) wanted.push('email');
  if (notify) wanted.push(...(config?.channels ?? []));
  return [...new Set(wanted)].filter((x) => CHANNELS.has(x));
}

/** Parte un mensaje largo respetando lineas (Telegram: 4096 chars). */
export function splitText(text, max = 4000) {
  const clean = String(text ?? '');
  if (clean.length <= max) return [clean];
  const out = [];
  let current = '';
  for (const line of clean.split(/\r?\n/)) {
    if (line.length > max) {
      if (current) { out.push(current); current = ''; }
      for (let i = 0; i < line.length; i += max) out.push(line.slice(i, i + max));
      continue;
    }
    if (current && current.length + 1 + line.length > max) { out.push(current); current = line; }
    else current = current ? `${current}\n${line}` : line;
  }
  if (current) out.push(current);
  return out.length ? out : [''];
}

function telegramError(status, body) {
  const description = body?.description ? `: ${body.description}` : '';
  return new Error(`Telegram respondio ${status}${description}`);
}

export async function sendTelegram(text, config, { fetchFn = globalThis.fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const token = config?.telegram?.token;
  const chatId = config?.telegram?.chatId;
  if (!token || !chatId) throw new Error('Telegram no configurado: define HIKMCP_TELEGRAM_BOT_TOKEN y HIKMCP_TELEGRAM_CHAT_ID.');
  const parts = splitText(text);
  for (const part of parts) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await fetchFn(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text: part, disable_web_page_preview: true }),
      });
      const body = await res.json().catch(() => ({}));
      if (res.status === 429 && attempt === 0) {
        const retry = Number(body?.parameters?.retry_after ?? 1);
        await sleep(Math.min(Math.max(retry, 1), 30) * 1000);
        continue;
      }
      if (!res.ok) throw telegramError(res.status, body);
      break;
    }
  }
  return { ok: true, parts: parts.length };
}

export async function sendEmail(message, config, { transportFactory } = {}) {
  const email = config?.email ?? {};
  if (!email.host || !email.from || !email.to) {
    throw new Error('Email no configurado: define HIKMCP_SMTP_HOST, HIKMCP_SMTP_FROM y HIKMCP_SMTP_TO.');
  }
  let nodemailer;
  try { nodemailer = await import('nodemailer'); }
  catch { throw new Error('Falta nodemailer: ejecuta `pnpm add -w nodemailer`.'); }
  const mode = String(email.secure ?? '').toLowerCase();
  const secure = mode === 'ssl' || mode === 'true' || email.port === 465;
  const requireTLS = !secure && (mode === 'starttls' || mode === 'tls' || email.port === 587);
  const options = {
    host: email.host,
    port: email.port,
    secure,
    requireTLS,
    ...(email.user ? { auth: { user: email.user, pass: email.pass } } : {}),
  };
  const transport = transportFactory ? transportFactory(options) : nodemailer.createTransport(options);
  const info = await transport.sendMail({
    from: email.from,
    to: email.to,
    subject: message.subject ?? 'HikMCP',
    text: message.text ?? '',
    ...(message.html ? { html: message.html } : {}),
    ...(message.attachments?.length ? { attachments: message.attachments } : {}),
  });
  return { ok: true, messageId: info?.messageId ?? null };
}

/** Envia por los canales pedidos; un fallo no impide probar el siguiente. */
export async function notifyChannels(message, { channels = [], config, fetchFn, transportFactory } = {}) {
  const results = [];
  for (const channel of channels) {
    try {
      if (channel === 'telegram') results.push({ channel, ...(await sendTelegram(message.text, config, { fetchFn })) });
      else if (channel === 'email') results.push({ channel, ...(await sendEmail(message, config, { transportFactory })) });
      else results.push({ channel, ok: false, error: 'canal desconocido' });
    } catch (e) {
      results.push({ channel, ok: false, error: e?.message ?? String(e) });
    }
  }
  return results;
}

export function testMessage(now = new Date()) {
  return {
    subject: 'HikMCP: prueba de notificaciones',
    text: `HikMCP: prueba de notificaciones (${now.toISOString()}). Si ves esto, el canal funciona. No contiene credenciales.`,
  };
}
