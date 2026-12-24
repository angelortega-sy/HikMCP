/**
 * Los ids de cliente de `setup-clients`, en un modulo aparte para poder
 * testearlos sin importar el CLI (que ejecuta `await main()` al cargarse).
 *
 * Por que existe: pnpm reescribe una lista con comas en UN solo argumento
 * con espacios ("--only" "claude cursor codex"), mientras que un shell normal
 * la deja con comas. El error era: "unknown client(s): claude cursor codex",
 * que sonaba a que faltaban clientes y no a un problema de parseo. Se
 * aceptan las dos formas.
 */

/** Divide una lista de ids separada por comas o espacios. */
export function splitIds(raw) {
  return String(raw ?? '')
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Extrae el valor de `--only`, aceptando `--only ids` y `--only=ids`. */
export function onlyIds(argv) {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--only') return splitIds(argv[i + 1]);
    if (a.startsWith('--only=')) return splitIds(a.slice('--only='.length));
  }
  return null;
}
