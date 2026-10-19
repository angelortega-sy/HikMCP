// Where the optional Hikui (Python/Playwright) child lives. Env wins.
// Otherwise a sibling clone ../Hikui-mcp, Windows venv or POSIX venv.
// A personal absolute path must never be the default: it makes every other
// machine try to spawn a Python that is not there.
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export function resolveHikuiPaths(root, env = process.env, exists = existsSync) {
  const fromEnv = env.HIKROUTER_HIKUI_PYTHON;
  const fromEnvSrv = env.HIKROUTER_HIKUI_SERVER;
  if (fromEnv && fromEnvSrv) return { py: fromEnv, srv: fromEnvSrv };
  const sibling = join(root, '..', 'Hikui-mcp');
  const srv = join(sibling, 'servers', 'hikui', 'server.py');
  const pyWin = join(sibling, 'backend', 'venv', 'Scripts', 'python.exe');
  const pyPosix = join(sibling, 'backend', 'venv', 'bin', 'python');
  return { py: exists(pyWin) ? pyWin : pyPosix, srv };
}

export function hikuiInstalled(paths, exists = existsSync) {
  return Boolean(paths.py && paths.srv && exists(paths.py) && exists(paths.srv));
}
