import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mergeProductValues, productStatus, renderPage } from './setup-secrets.mjs';

const PAGE_FILE = join(import.meta.dirname, 'setup-secrets.page.html');
const page = readFileSync(PAGE_FILE, 'utf-8');

describe('setup-secrets: pagina del navegador', () => {
  it('el script principal parsea (sin el doble escape que rompia todo)', () => {
    const match = /<script nonce="__NONCE__">([\s\S]*?)<\/script>/.exec(page);
    assert.ok(match, 'no se encontro el script principal de la pagina');
    assert.doesNotThrow(() => new Function(match[1]));
  });

  it('renderPage inyecta el estado, el nonce y neutraliza </script>', () => {
    const state = {
      products: {
        central: { status: 'ok', configured: true, host: '10.0.0.5', file: 'secrets/hikcentral.env' },
        hpp: { status: 'empty', configured: false, host: '', file: 'secrets/hikpartnerpro.env' },
        hkc: { status: 'partial', configured: false, host: '', file: 'secrets/hikconnect.env' },
      },
      devices: [{ alias: '</script><b>x</b>', host: 'h', user: 'u', kind: 'nvr' }],
      devicesDir: 'secrets/devices',
    };
    const html = renderPage(state, 'NONCE-prueba', 123456);
    assert.doesNotMatch(html, /__BOOT__|__NONCE__/);
    assert.match(html, /nonce="NONCE-prueba"/);
    assert.doesNotMatch(html, /<\/script><b>x<\/b>/);
    assert.match(html, /\\u003c\/script>/);
  });

  it('no filtra rutas absolutas en el estado inyectado', () => {
    const html = renderPage({
      products: {
        central: { status: 'ok', configured: true, host: '10.0.0.5', file: 'secrets/hikcentral.env' },
        hpp: { status: 'empty', configured: false, host: '', file: 'secrets/hikpartnerpro.env' },
        hkc: { status: 'empty', configured: false, host: '', file: 'secrets/hikconnect.env' },
      },
      devices: [],
      devicesDir: 'secrets/devices',
    }, 'n', 0);
    assert.doesNotMatch(html, /[A-Za-z]:\\/);
  });
});

describe('setup-secrets: estado y combinacion con lo guardado', () => {
  it('productStatus distingue vacio, parcial y completo', () => {
    assert.equal(productStatus({}, 'central'), 'empty');
    assert.equal(productStatus({ HIKCENTRAL_HOST: 'h' }, 'central'), 'partial');
    assert.equal(productStatus({
      HIKCENTRAL_HOST: 'h', HIKCENTRAL_APPKEY: 'k', HIKCENTRAL_APPSECRET: 's',
    }, 'central'), 'ok');
    assert.equal(productStatus({ HPP_APP_KEY: 'k' }, 'hpp'), 'partial');
    assert.equal(productStatus({ HIKCONNECT_APP_KEY: 'k', HIKCONNECT_SECRET_KEY: 's', HIKCONNECT_AREA_DOMAIN: 'https://a' }, 'hkc'), 'ok');
  });

  it('mergeProductValues conserva lo guardado cuando el campo va vacio', () => {
    const env = { HIKCENTRAL_HOST: 'viejo', HIKCENTRAL_APPKEY: 'clave', HIKCENTRAL_APPSECRET: 'secreto' };
    assert.deepEqual(mergeProductValues('central', {}, env), {
      host: 'viejo', appkey: 'clave', appsecret: 'secreto',
    });
    assert.deepEqual(mergeProductValues('central', { host: 'https://nuevo/sitio', appsecret: 'otro' }, env), {
      host: 'nuevo', appkey: 'clave', appsecret: 'otro',
    });
    assert.deepEqual(mergeProductValues('hkc', { areadomain: 'ieu-team.hikcentralconnect.com' }, {}), {
      areadomain: 'https://ieu-team.hikcentralconnect.com', appkey: '', secretkey: '',
    });
  });
});

describe('setup-secrets: pagina y token por cabecera (Tarea 8)', () => {
  it('api() envia x-hikmcp-token y no añade ?t= a los POST', () => {
    assert.match(page, /x-hikmcp-token/);
    assert.doesNotMatch(page, /fetch\(path \+ '\?t='/);
  });

  it('el token de la URL se limpia de la barra tras el arranque', () => {
    assert.match(page, /history\.replaceState/);
  });
});
