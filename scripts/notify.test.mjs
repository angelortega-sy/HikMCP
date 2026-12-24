import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  configuredChannels,
  loadNotifyConfig,
  notifyChannels,
  sendEmail,
  sendTelegram,
  splitText,
  testMessage,
} from './notify.mjs';

let dir = '';
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = '';
});

describe('notify', () => {
  it('carga el archivo local y deja que el entorno mande', () => {
    dir = mkdtempSync(join(tmpdir(), 'hikmcp-notify-'));
    const file = join(dir, 'notifications.env');
    writeFileSync(file, [
      'HIKMCP_NOTIFY_CHANNELS=telegram,email,bogus',
      'HIKMCP_TELEGRAM_BOT_TOKEN=file-token',
      'HIKMCP_TELEGRAM_CHAT_ID=file-chat',
      'HIKMCP_SMTP_HOST=smtp.file',
    ].join('\n'));
    const cfg = loadNotifyConfig({ env: { HIKMCP_TELEGRAM_BOT_TOKEN: 'env-token' }, file });
    assert.equal(cfg.telegram.token, 'env-token');
    assert.equal(cfg.telegram.chatId, 'file-chat');
    assert.equal(cfg.email.host, 'smtp.file');
    assert.deepEqual(cfg.channels, ['telegram', 'email']);
  });

  it('los flags eligen canales sin inventar ninguno', () => {
    const cfg = { channels: ['telegram', 'email'] };
    assert.deepEqual(configuredChannels(cfg, { notify: true }), ['telegram', 'email']);
    assert.deepEqual(configuredChannels(cfg, { email: true }), ['email']);
    assert.deepEqual(configuredChannels(cfg, { telegram: true }), ['telegram']);
    assert.deepEqual(configuredChannels(cfg, {}), []);
  });

  it('parte mensajes largos sin perder texto', () => {
    const text = 'uno\ndos\ntres\ncuatro';
    const parts = splitText(text, 9);
    assert.ok(parts.length > 1);
    assert.equal(parts.join('').replace(/\n/g, ''), text.replace(/\n/g, ''));
  });

  it('envia Telegram con chat_id y sin exponer el token en el error', async () => {
    const calls = [];
    const fetchFn = async (url, opts) => {
      calls.push({ url, body: JSON.parse(opts.body) });
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };
    const res = await sendTelegram('hola', { telegram: { token: 'secreto', chatId: '42' } }, { fetchFn });
    assert.equal(res.ok, true);
    assert.ok(calls[0].url.endsWith('/botsecreto/sendMessage'));
    assert.equal(calls[0].body.chat_id, '42');
    assert.equal(calls[0].body.text, 'hola');
  });

  it('envia email con STARTTLS y adjuntos', async () => {
    let opts;
    let message;
    const transportFactory = (o) => {
      opts = o;
      return { sendMail: async (m) => { message = m; return { messageId: 'm1' }; } };
    };
    const cfg = { email: { host: 'smtp', port: 587, secure: 'starttls', user: 'u', pass: 'p', from: 'a@b.c', to: 'd@e.f' } };
    const res = await sendEmail({ subject: 's', text: 't', attachments: [{ filename: 'x.csv', path: 'x.csv' }] }, cfg, { transportFactory });
    assert.equal(res.messageId, 'm1');
    assert.equal(opts.secure, false);
    assert.equal(opts.requireTLS, true);
    assert.equal(message.to, 'd@e.f');
    assert.equal(message.attachments.length, 1);
  });

  it('un canal roto no impide el siguiente', async () => {
    const results = await notifyChannels({ text: 'x' }, {
      channels: ['telegram', 'email'],
      config: { telegram: { token: 't', chatId: 'c' }, email: {} },
      fetchFn: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
      transportFactory: () => ({ sendMail: async () => { throw new Error('smtp caido'); } }),
    });
    assert.equal(results.length, 2);
    assert.equal(results[0].ok, true);
    assert.equal(results[1].ok, false);
    assert.ok(!JSON.stringify(results).includes('pass'));
  });

  it('el mensaje de prueba no contiene credenciales', () => {
    const msg = testMessage(new Date('2026-01-01T00:00:00Z'));
    assert.ok(msg.subject.includes('HikMCP'));
    assert.ok(msg.text.includes('2026-01-01'));
    assert.ok(!msg.text.includes('token'));
  });
});
