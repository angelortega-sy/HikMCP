#!/usr/bin/env node
// Comprobacion de registro: pregunta a cada server MCP que sirve DE VERDAD,
// por el mismo camino que usa un cliente, y lo compara con TOOL_DEFS.
//
// Por que existe: el 2026-09-30 `hc_site_health` estaba en TOOL_DEFS, en el
// switch de runTool, en 29 tests y en toda la documentacion, pero su linea de
// registro en index.ts no existia. Todos los gates passaban porque miraban la
// lista de nombres, no el server. Resultado: 24 de 25 tools visibles para
// Claude Desktop y para OpenCode, y la tool "imposible de llamar".
//
// Cuando algo "no aparece en el cliente", esto te dice si es un bug de
// registro o un cliente que no reinicio.
//
// Uso:
//   node scripts/verify-registration.mjs
//   node scripts/verify-registration.mjs hikcentral
//
// No imprime ningun secreto: solo nombres de tool y conteos.

import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// Lo que el codigo DECLARA. Importado desde el fuente de cada server, no del
// dist: asi una tool olvidada en dist no se esconde.
const EXPECTED = {
  hikcentral: join(root, 'servers/hikcentral-mcp/src/tools.ts'),
  hikdevice: join(root, 'servers/hikdevice-mcp/src/tools.ts'),
  hikpartnerpro: join(root, 'servers/hikpartnerpro-mcp/src/toolNames.ts'),
};

// Servers boot unconfigured (lazy config, 2026-10-01): no dummy env is needed,
// the binary must reach tools/list with plain process env. A local .env, if
// any, is harmless: it only selects profiles, the catalog is the same.

// Lista lo que el codigo declara, leyendo los nombres del fuente. Evita
// arrastrar el dist entero (y sus dependencias de workspace) a este script.
async function declared(file) {
  const { readFile } = await import('node:fs/promises');
  const src = await readFile(file, 'utf8');
  const names = [...src.matchAll(/name:\s*'((?:hc|hpp|hd)_\w+)'/g)].map((m) => m[1]);
  if (names.length) return [...new Set(names)];
  // hikpartnerpro usa un array plano de strings.
  const flat = [...src.matchAll(/'((?:hc|hpp|hd)_\w+)'/g)].map((m) => m[1]);
  return [...new Set(flat)];
}

function ask(entry, env) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [entry], { env, stdio: ['pipe', 'pipe', 'ignore'] });
    let buf = '';
    const done = (v) => {
      try { c.kill(); } catch { /* ya murio */ }
      resolve(v);
    };
    const timer = setTimeout(() => done(null), 20000);
    c.on('error', () => {
      clearTimeout(timer);
      done(null);
    });
    c.stdout.on('data', (d) => {
      buf += d;
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1) {
          c.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
          c.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
        } else if (msg.id === 2) {
          clearTimeout(timer);
          done(msg.result?.tools?.map((t) => t.name) ?? null);
        }
      }
    });
    c.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'verify-registration', version: '0' } },
      }) + '\n',
    );
  });
}

const only = process.argv[2];
const targets = only ? [only] : Object.keys(EXPECTED);
let failures = 0;

console.log('\nVerificacion de registro MCP');
console.log('='.repeat(72));

for (const name of targets) {
  if (!EXPECTED[name]) {
    console.log(`  [ERROR ] ${name}: server desconocido`);
    failures++;
    continue;
  }
  const entry = join(root, 'servers', `${name}-mcp`, 'dist', 'index.js');
  const served = await ask(entry, { ...process.env });
  const want = await declared(EXPECTED[name]);

  if (!served) {
    console.log(`  [ERROR ] ${name}: el server no respondio a tools/list (falta dist/? ver pnpm -r --if-present build)`);
    failures++;
    continue;
  }
  const missing = want.filter((t) => !served.includes(t));
  const extra = served.filter((t) => !want.includes(t));
  const ok = !missing.length && !extra.length;
  if (!ok) failures++;
  console.log(`  [${ok ? '  ok  ' : 'FALLA '}] ${name.padEnd(14)} ${served.length} tools servidas, ${want.length} declaradas`);
  if (missing.length) {
    console.log(`             DECLARADA PERO NO REGISTRADA: ${missing.join(', ')}`);
    console.log(`             -> falta la linea en src/index.ts`);
  }
  if (extra.length) console.log(`             REGISTRADA PERO NO DECLARADA: ${extra.join(', ')}`);
}

console.log('');
if (failures) {
  console.log(`${failures} server(es) con tools declaradas que no llegan al cliente.`);
  console.log('Un cliente ya conectado sigue viendo el catalogo viejo: reinicialo.');
} else {
  console.log('Todos los servers sirven exactamente las tools que el codigo declara.');
}
console.log('Este reporte no contiene valores de secreto.');
console.log('');
process.exit(failures ? 1 : 0);