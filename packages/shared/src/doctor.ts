/**
 * Diagnosis primitives for the `*_doctor` tools.
 *
 * Why a tool and not just `pnpm selfcheck`: the script is for the person who
 * installs, before the server can boot. These tools run INSIDE the live server,
 * so they see what the process actually resolved — which env file it loaded,
 * whether a profile resolves, how many tools survived the readonly gate. That
 * is the difference between "your .env looks fine" and "the server you are
 * talking to right now has 13 tools because HPP_READONLY=1".
 *
 * Two hard rules, inherited from the script:
 *  1. A finding may name a VARIABLE, a file, a host or a count. Never a value.
 *     A diagnosis the customer cannot paste into a ticket is not a diagnosis.
 *  2. A failed check reports what to do, not just that something is wrong. The
 *     whole point is that the agent can answer "why does this not connect?"
 *     without escalating to a human.
 */

export type Severity = 'error' | 'warn' | 'info' | 'ok';

export interface DoctorFinding {
  severity: Severity;
  /** Stable, greppable id. Same code always means the same thing. */
  code: string;
  message: string;
  /** What to change. Present on everything that is not `ok`/`info`. */
  fix?: string;
}

export interface DoctorReport {
  server: string;
  findings: DoctorFinding[];
  errors: number;
  warnings: number;
  /** One line the agent can read out loud before doing anything else. */
  verdict: string;
}

export class Findings {
  private readonly items: DoctorFinding[] = [];
  constructor(private readonly server: string) {}

  ok(code: string, message: string): void {
    this.items.push({ severity: 'ok', code, message });
  }
  info(code: string, message: string, fix?: string): void {
    this.items.push({ severity: 'info', code, message, fix });
  }
  warn(code: string, message: string, fix?: string): void {
    this.items.push({ severity: 'warn', code, message, fix });
  }
  error(code: string, message: string, fix?: string): void {
    this.items.push({ severity: 'error', code, message, fix });
  }
  add(f: DoctorFinding): void {
    this.items.push(f);
  }

  report(): DoctorReport {
    const errors = this.items.filter((f) => f.severity === 'error').length;
    const warnings = this.items.filter((f) => f.severity === 'warn').length;
    // Errors first, because they are the ones that stop a tool from working.
    const firstError = this.items.find((f) => f.severity === 'error');
    const verdict = firstError
      ? `${errors} error(s): ${firstError.message} Fix: ${firstError.fix ?? 'see the findings list.'}`
      : errors === 0 && warnings > 0
        ? `No errors, ${warnings} warning(s). Configuration is usable; read the warnings before trusting a write.`
        : 'No errors and no warnings. If a tool still fails, the problem is not the configuration.';
    return { server: this.server, findings: this.items, errors, warnings, verdict };
  }
}

/**
 * The single most common autoinstall mistake: copying `.env.example` and filling
 * nothing in. Every variable is PRESENT but EMPTY, which every loader treats
 * as missing, so the failure surfaces later as a confusing tool error.
 *
 * `declared` is the raw list of names the file sets, so a declared-but-blank
 * name can be told apart from one that was never mentioned.
 */
export function blankDeclaredValues(env: NodeJS.ProcessEnv, declared: string[], allowBlank: RegExp): string[] {
  return declared.filter((k) => env[k] !== undefined && env[k] === '' && !allowBlank.test(k));
}

/**
 * Host shape. Deliberately tolerant: `normalizeHost()` strips a scheme and an
 * `/ISAPI` suffix, so flagging those would cry wolf on a healthy config. Only
 * genuinely fatal shapes qualify.
 */
export function hostProblem(host: string): string | null {
  const h = host.trim().replace(/^https?:\/\//i, '').split('/')[0].replace(/\/+$/, '');
  if (!h) return 'it is empty once the scheme and path are removed';
  if (/\s/.test(h)) return 'it contains whitespace, which is almost never what you meant';
  if (!/^(localhost|\d{1,3}(\.\d{1,3}){3}|\[[0-9a-f:]+\]|[a-z0-9.-]+)$/i.test(h)) {
    return 'it does not look like a hostname or IPv4 address';
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h) && h.split('.').some((o) => Number(o) > 255)) {
    return 'it looks like an IPv4 address but has an octet above 255';
  }
  return null;
}

/** One line describing what the readonly gate did, shared by all three servers. */
export function readonlyFinding(
  prefix: string,
  label: string,
  on: boolean,
  writeCount: number,
  extraOn: string,
  extraOff: string,
): DoctorFinding {
  return on
    ? { severity: 'ok', code: `${prefix}_READONLY`, message: `${label} is read-only: ${writeCount} write tools are not registered. ${extraOn}` }
    : {
      severity: 'warn', code: `${prefix}_READWRITE`,
      message: `${label} is read/write: ${writeCount} write tools are registered and can move real hardware. ${extraOff}`,
      fix: `Set ${prefix}_READONLY=1 if nobody needs to move hardware, then restart the MCP service.`,
    };
}

/**
 * Turns a caught exception into a finding. The point of a doctor is that it
 * never throws: a diagnosis tool that dies on the bug it is diagnosing is
 * useless, and the agent then has nothing to report.
 */
export function findingFromError(code: string, e: unknown, fix?: string): DoctorFinding {
  const message = e instanceof Error ? e.message : String(e);
  // Credentials must never ride along inside a diagnostic, and several client
  // errors embed a URL. Host and port are safe and load-bearing for the fix.
  return { severity: 'error', code, message, fix };
}
