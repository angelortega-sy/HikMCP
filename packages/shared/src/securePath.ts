import { execFile } from 'node:child_process';
import { chmodSync } from 'node:fs';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** Ejecutor inyectable (tests): recibe ruta y usuario, resuelve con el código de salida. */
export type SecurePathRunner = (
  file: string,
  user: string,
) => Promise<{ code: number; out: string }>;

function currentUser(): string {
  return (process.env.USERNAME ?? process.env.USER ?? '').trim();
}

/** Argumentos de `icacls` para restringir un fichero al usuario dado. */
export function icaclsArgs(file: string, user: string): string[] {
  return [file, '/inheritance:r', '/grant:r', `${user}:(R,W)`];
}

async function defaultRun(file: string, user: string): Promise<{ code: number; out: string }> {
  const { stdout } = await execFileAsync('icacls', icaclsArgs(file, user), {
    windowsHide: true,
  });
  return { code: 0, out: String(stdout ?? '') };
}

/**
 * Restringe un fichero al usuario actual: `icacls` en win32, `chmod 0600` en
 * POSIX. Nunca lanza: devuelve `{ ok: false, detail }` si falla.
 */
export async function securePath(
  file: string,
  run: SecurePathRunner = defaultRun,
): Promise<{ ok: boolean; detail: string }> {
  try {
    if (process.platform === 'win32' || run !== defaultRun) {
      const user = currentUser();
      if (!user) {
        return {
          ok: false,
          detail: `securePath: sin USERNAME ni USER en el entorno; no se pudo restringir ${file}`,
        };
      }
      const result = await run(file, user);
      if (result.code !== 0) {
        return { ok: false, detail: `securePath: no se pudo restringir ${file} (ver salida de icacls)` };
      }
      return { ok: true, detail: `securePath: permisos restringidos al usuario actual en ${file}` };
    }
    chmodSync(file, 0o600);
    return { ok: true, detail: `securePath: chmod 0600 en ${file}` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, detail: `securePath: no se pudo restringir ${file}: ${msg}` };
  }
}
