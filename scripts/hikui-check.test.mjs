import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { checkHikui, renderHikui } from './hikui-check.mjs';

const ROOT = join('C:', 'repo');
const PY = join(ROOT, '..', 'Hikui-mcp', 'backend', 'venv', 'Scripts', 'python.exe');
const SRV = join(ROOT, '..', 'Hikui-mcp', 'servers', 'hikui', 'server.py');
const fakeExists = (p) => p === PY || p === SRV;
const codes = (report) => report.checks.map((c) => c.code);
const okRun = (_cmd, args) => {
  if (args[0] === '--version') return 'Python 3.12.10';
  return 'ok';
};

describe('hikui-check', () => {
  it('sin Hikui es opcional y no falla', () => {
    const r = checkHikui({ root: ROOT, env: {}, exists: () => false, run: okRun });
    assert.equal(r.installed, false);
    assert.equal(r.ok, true);
    assert.ok(codes(r).includes('HIKUI_ABSENT'));
  });

  it('--require convierte la ausencia en error', () => {
    const r = checkHikui({ root: ROOT, env: {}, exists: () => false, run: okRun, require: true });
    assert.equal(r.installed, false);
    assert.equal(r.ok, false);
    assert.ok(codes(r).includes('HIKUI_REQUIRED'));
  });

  it('una sola variable HIKROUTER_HIKUI_* es un error de configuracion', () => {
    const r = checkHikui({
      root: ROOT,
      env: { HIKROUTER_HIKUI_PYTHON: PY },
      exists: fakeExists,
      run: okRun,
    });
    assert.equal(r.ok, false);
    assert.ok(codes(r).includes('HIKUI_ENV_PARTIAL'));
  });

  it('variables que apuntan a rutas inexistentes se reportan', () => {
    const r = checkHikui({
      root: ROOT,
      env: { HIKROUTER_HIKUI_PYTHON: 'C:/nope/python.exe', HIKROUTER_HIKUI_SERVER: 'C:/nope/server.py' },
      exists: () => false,
      run: okRun,
    });
    assert.equal(r.ok, false);
    assert.ok(codes(r).includes('HIKUI_PATHS'));
  });

  it('instalado y sano: rutas, Python, deps y Chromium', () => {
    const r = checkHikui({ root: ROOT, env: {}, exists: fakeExists, run: okRun });
    assert.equal(r.installed, true);
    assert.equal(r.ok, true);
    for (const code of ['HIKUI_PATHS', 'HIKUI_PYTHON', 'HIKUI_DEPS', 'HIKUI_CHROMIUM']) {
      assert.ok(codes(r).includes(code), `falta ${code}`);
    }
    assert.equal(r.pythonVersion, '3.12.10');
  });

  it('deps de Python rotas: error accionable', () => {
    const run = (_cmd, args) => {
      if (args[0] === '-c' && String(args[1]).includes('import playwright')) throw new Error('ModuleNotFoundError: No module named mcp');
      return okRun(_cmd, args);
    };
    const r = checkHikui({ root: ROOT, env: {}, exists: fakeExists, run });
    assert.equal(r.ok, false);
    assert.ok(codes(r).includes('HIKUI_DEPS_MISSING'));
    assert.match(r.checks.find((c) => c.code === 'HIKUI_DEPS_MISSING').fix, /venv/i);
  });

  it('Chromium ausente: error con el comando de instalacion', () => {
    const run = (_cmd, args) => {
      if (args[0] === '-c' && String(args[1]).includes('chromium.launch')) throw new Error('Executable doesn\'t exist');
      return okRun(_cmd, args);
    };
    const r = checkHikui({ root: ROOT, env: {}, exists: fakeExists, run });
    assert.equal(r.ok, false);
    const f = r.checks.find((c) => c.code === 'HIKUI_CHROMIUM_MISSING');
    assert.ok(f);
    assert.match(f.fix, /playwright install chromium/);
  });

  it('el informe imprime las variables del router sin secretos', () => {
    const r = checkHikui({ root: ROOT, env: {}, exists: fakeExists, run: okRun });
    const text = renderHikui(r);
    assert.match(text, /Hikui check/);
    assert.match(text, /HIKROUTER_HIKUI_PYTHON=/);
    assert.match(text, /HIKROUTER_HIKUI_SERVER=/);
    assert.doesNotMatch(text, /pass(word)?\s*[:=]/i);
  });
});
