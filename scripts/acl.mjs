// acl.mjs — deteccion pura de ACL/permisos amplios en ficheros sensibles.
//
// Puro: sin efectos secundarios y sin importar `packages/shared/dist`.
// `weakAclFindings` no toca disco (recibe `stat` y `aclSids` inyectados;
// fakes en tests); `defaultAclSids(path)` usa PowerShell `Get-Acl` y solo lo
// llama el doctor en win32. Los mensajes nombran rutas y SIDs, nunca valores.
import { execFileSync } from 'node:child_process';

/** SIDs que conceden lectura a cualquiera: un secreto legible por ellos es legible por todos. */
export const BROAD_SIDS = ['S-1-1-0', 'S-1-5-11', 'S-1-5-32-545', 'S-1-5-32-546', 'S-1-5-32-555'];

const FIX_POSIX = 'Restringe el archivo a su propietario: chmod 600 <archivo> (y chmod 700 al directorio).';
const FIX_WIN32 = 'Quita la herencia y deja solo a tu usuario: icacls <archivo> /inheritance:r /grant:r <usuario>:(R,W).';

/**
 * Revisa rutas sensibles. Devuelve un finding por ruta amplia o no
 * verificable, o un unico `ok` si todas se pudieron comprobar y ninguna es
 * amplia. Nunca devuelve un `ok` falso.
 */
export function weakAclFindings({ paths = [], platform = process.platform, stat = null, aclSids = null } = {}) {
  const findings = [];
  let allChecked = true;
  for (const path of paths) {
    if (platform === 'win32') {
      let sids = null;
      try {
        sids = typeof aclSids === 'function' ? aclSids(path) : null;
      } catch {
        sids = null;
      }
      if (!Array.isArray(sids)) {
        allChecked = false;
        findings.push({
          severity: 'info',
          code: 'WEAK_ACL_UNVERIFIED',
          message: `${path}: no se pudo leer la ACL; no se sabe si otros usuarios pueden leerlo.`,
          fix: FIX_WIN32,
        });
        continue;
      }
      const broad = sids.filter((s) => BROAD_SIDS.includes(String(s)));
      if (broad.length) {
        findings.push({
          severity: 'warn',
          code: 'WEAK_ACL',
          message: `${path}: legible por ${broad.join(', ')}; otros usuarios de este equipo pueden leerlo.`,
          fix: FIX_WIN32,
        });
      }
      continue;
    }
    let mode = null;
    try {
      const st = typeof stat === 'function' ? stat(path) : null;
      mode = st?.mode;
    } catch {
      mode = null;
    }
    if (!Number.isFinite(mode)) {
      allChecked = false;
      findings.push({
        severity: 'info',
        code: 'WEAK_ACL_UNVERIFIED',
        message: `${path}: no se pudo leer el modo; no se sabe si otros usuarios pueden leerlo.`,
        fix: FIX_POSIX,
      });
      continue;
    }
    if ((mode & 0o077) !== 0) {
      findings.push({
        severity: 'warn',
        code: 'WEAK_ACL',
        message: `${path}: modo 0o${(mode & 0o777).toString(8)}; grupo u otros pueden leerlo.`,
        fix: FIX_POSIX,
      });
    }
  }
  if (!findings.length && allChecked) {
    findings.push({
      severity: 'ok',
      code: 'WEAK_ACL',
      message: paths.length
        ? `Ningun archivo sensible con permisos amplios (${paths.length} revisado(s)).`
        : 'No hay archivos sensibles que revisar.',
      fix: '',
    });
  }
  return findings;
}

/**
 * SIDs con acceso al archivo segun PowerShell `Get-Acl`. Solo para el doctor
 * en win32. Lanza si no se puede determinar (el doctor lo convierte en
 * `WEAK_ACL_UNVERIFIED`); nunca devuelve una lista parcial como definitiva.
 */
export function defaultAclSids(path) {
  const script = [
    '$a = Get-Acl -LiteralPath $env:HIKMCP_ACL_PATH;',
    '$a.Access | ForEach-Object {',
    '  try { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value }',
    '  catch { $_.IdentityReference.Value }',
    '}',
  ].join(' ');
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, HIKMCP_ACL_PATH: path },
  });
  const sids = String(out ?? '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => /^S-1-5-/.test(s) || /^S-1-1-0$/.test(s));
  if (!sids.length) throw new Error(`Get-Acl no devolvio SIDs para ${path}`);
  return sids;
}
