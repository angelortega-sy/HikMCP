// Genera packages/shared/src/catalog/isapiErrors.ts desde la tabla de errores ISAPI.
// Fuente: .knowledge/raw/ErrorCode_*.txt (2.270 filas A=statusCode, B=name,
// C=subStatusCode, D=errorCode, E=description). NO editar la salida a mano.
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const raw = join(root, '.knowledge', 'raw');
const src = readdirSync(raw).find((f) => /^ErrorCode.*\.txt$/i.test(f));
if (!src) {
  console.error('No ErrorCode*.txt en .knowledge/raw; corre pnpm sync-knowledge.');
  process.exit(1);
}
const out = join(root, 'packages', 'shared', 'src', 'catalog', 'isapiErrors.ts');

const rows = new Map();
let last = null;
// El export del xlsx trae las columnas en UNA linea: `A2=1 | B2=OK | C2=ok ...`.
// Se parte por el separador solo cuando le sigue otra celda `X<fila>=`.
for (const line of readFileSync(join(raw, src), 'utf8').split(/\r?\n/)) {
  const cells = line.split(/\s+\|\s+(?=[A-E]\d+=)/);
  let matched = false;
  for (const cell of cells) {
    const m = /^([A-E])(\d+)=([\s\S]*)$/.exec(cell.trim());
    if (!m) continue;
    matched = true;
    const idx = Number(m[2]);
    const col = m[1];
    const r = rows.get(idx) ?? {};
    r[col] = m[3].trim();
    rows.set(idx, r);
    last = [idx, col];
  }
  if (!matched && last && line.trim()) {
    const [idx, col] = last;
    const r = rows.get(idx);
    r[col] = `${r[col] ?? ''}\n${line.trim()}`.trim();
  }
}

const data = [];
const seen = new Map();
for (const [idx, r] of [...rows.entries()].sort((a, b) => a[0] - b[0])) {
  if (idx === 1 || !r.A || !r.C) continue;
  const status = r.A.trim();
  const sub = r.C.trim();
  if (!/^\d+$/.test(status) || !sub) continue;
  const desc = (r.E ?? '')
    .replace(/\s*\n\s*/g, ' ')
    .replace(/"/g, "'")
    .replace(/\\/g, '/')
    .trim();
  const key = `${status}/${sub}`;
  const prev = seen.get(key);
  if (prev) {
    // El manual repite la misma clave con distinto errorCode; se conserva la
    // primera descripcion no vacia para que el objeto TS no tenga duplicados.
    if (!prev.desc && desc) prev.desc = desc;
    continue;
  }
  const row = { status: Number(status), name: (r.B ?? '').trim(), sub, code: (r.D ?? '').trim(), desc };
  seen.set(key, row);
  data.push(row);
}

const names = new Map();
for (const { status, name } of data) if (name && !names.has(status)) names.set(status, name);

const lines = [
  '/**',
  ' * Tabla de ResponseStatus generada desde `.knowledge/raw/ErrorCode_*.txt`',
  ` * (${data.length} filas del manual ISAPI). NO editar a mano: \`node scripts/build-isapi-errors.mjs\`.`,
  ' *',
  ' * Clave `statusCode/subStatusCode`. Los codigos HTTP no viven aqui: eso es',
  ' * transporte, y su explicacion esta en `know/guides.ts`.',
  ' */',
  '',
  '/** statusCode -> nombre del manual (1 OK, 2 Device Busy, 3 Device Error...). */',
  'export const ISAPI_STATUS_NAMES: Record<string, string> = {',
];
for (const status of [...names.keys()].sort((a, b) => a - b)) {
  lines.push(`  "${status}": ${JSON.stringify(names.get(status))},`);
}
lines.push('};', '', '/** `statusCode/subStatusCode` -> [error code hex, descripcion del manual]. */', 'export const ISAPI_SUBCODES: Record<string, [string, string]> = {');
for (const { status, sub, code, desc } of data) {
  lines.push(`  "${status}/${sub}": [${JSON.stringify(code)}, ${JSON.stringify(desc)}],`);
}
lines.push('};', '');
writeFileSync(out, lines.join('\n'), 'utf8');
console.log(`rows ${data.length}, statuses ${names.size}, bytes ${statSync(out).size}`);
