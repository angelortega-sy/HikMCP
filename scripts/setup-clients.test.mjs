import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { localArray, normalizeProfile, parseJsonc, renderClient, stdio, stripTomlSection } from './setup-clients.mjs';

describe('setup-clients: writers', () => {
  it('parsea JSONC con BOM, comentarios y comas finales sin tocar strings', () => {
    const text = '\uFEFF{\n  // comment\n  "url": "http://host/a/*no-comment*/",\n  "list": [1, 2,],\n}\n';
    assert.deepEqual(JSON.parse(parseJsonc(text)), {
      url: 'http://host/a/*no-comment*/',
      list: [1, 2],
    });
  });

  it('reemplaza la seccion TOML de hikvision y conserva las demas', () => {
    const text = [
      '[other]',
      'x = 1',
      '',
      '[mcp_servers.hikvision]',
      'command = "node"',
      '',
      '[mcp_servers.hikvision.env]',
      'A = "1"',
      '',
      '[mcp_servers.other]',
      'y = 2',
      '',
    ].join('\n');
    const out = stripTomlSection(text, 'mcp_servers.hikvision');
    assert.ok(!out.includes('[mcp_servers.hikvision]'));
    assert.ok(!out.includes('[mcp_servers.hikvision.env]'));
    assert.ok(out.includes('[mcp_servers.other]'));
    assert.ok(out.includes('[other]'));
  });

  it('usa el node absoluto, no el del PATH', () => {
    const entry = stdio({ readonly: false, withUi: false });
    assert.equal(entry.command, process.execPath);
    const local = localArray({ readonly: true, withUi: false });
    assert.equal(local.command[0], process.execPath);
    assert.equal(local.type, 'local');
    assert.equal(local.environment.HIKCENTRAL_READONLY, '1');
    assert.equal(local.environment.HIKCONNECT_READONLY, '1');
    assert.equal(local.environment.HIKROUTER_READONLY, '1');
    assert.equal(local.environment.HIKROUTER_PROFILE, undefined);
  });

  it('el perfil operator es solo lectura y recorta el catalogo', () => {
    assert.equal(normalizeProfile('operator'), 'operator');
    assert.equal(normalizeProfile('full'), 'full');
    assert.throws(() => normalizeProfile('operador'), /unknown profile/);
    const entry = stdio({ readonly: false, withUi: false, profile: 'operator' });
    assert.equal(entry.env.HIKROUTER_PROFILE, 'operator');
    assert.equal(entry.env.HIKROUTER_READONLY, '1');
    assert.equal(entry.env.HIKCONNECT_READONLY, '1');
    const hermes = renderClient('hermes', { readonly: false, withUi: false, profile: 'operator' });
    assert.equal(hermes.timeout, 180);
    assert.equal(hermes.connect_timeout, 90);
    assert.equal(hermes.env.HIKROUTER_PROFILE, 'operator');
    assert.ok(hermes.cwd);
  });
});
