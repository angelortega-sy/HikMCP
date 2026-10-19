#!/usr/bin/env node
// jarvis — the Phase 4 monitor, MVP. A deterministic MCP *client* script, not a
// server: it spawns the umbrella router over stdio, speaks MCP (initialize +
// tools/list + tools/call, newline-delimited JSON-RPC), and runs the NOC round:
//
//   observar (hd_fleet_health + hc_site_health + hpp_site_health, --deep adds
//   hik_diagnose_all) -> correlacionar (adapters below) -> decidir (flap
//   suppression + persisted state) -> proponer (hik_repair_run plans, gated,
//   never executed) -> avisar (stdout + JSONL log + optional webhook).
//
// Read-only by construction: every tool it calls is a read tool, and repair
// plans are text, never executed. A dead box cannot kill the round: a failed
// observation becomes a problem entry, not a crash (same rule as the health
// tools themselves).
//
// State lives in .jarvis/ (git-ignored): state.json remembers what the last
// rounds saw, so Jarvis can tell "new" from "ongoing" from "resolved" and can
// sit out flaps (a problem alerts only after --flap consecutive rounds).
//
// Usage:
//   pnpm jarvis                  single round, human-readable
//   pnpm jarvis --watch 300      loop every 300 s until Ctrl-C
//   pnpm jarvis --deep            also run hik_diagnose_all (needs the hikui
//                                child: HIKROUTER_HIKUI_PYTHON + SERVER in env)
//   pnpm jarvis --json            machine-readable round on stdout
//   pnpm jarvis --flap 3 --timeout 600 --webhook https://... --help
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(import.meta.url), '..', '..');
const ROUTER = join(ROOT, 'servers', 'hik-router-mcp', 'dist', 'index.js');
const VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
const PROTOCOL = '2025-03-26'; // the SDK's default negotiated version: always accepted

// ---------------------------------------------------------------------------
// Minimal MCP client over stdio (newline-delimited JSON-RPC). No SDK import:
// scripts stay dependency-free, and the wire format is the stable part of MCP.
// ---------------------------------------------------------------------------
class Mcp {
  constructor() {
    this.nextId = 1;
    this.pending = new Map();
    this.buf = '';
  }
  async start(timeoutMs) {
    if (!existsSync(ROUTER)) {
      throw new Error(`router dist missing (${ROUTER}): run \`pnpm -r --if-present build\` first.`);
    }
    this.child = spawn(process.execPath, [ROUTER], { cwd: ROOT, stdio: ['pipe', 'pipe', 'inherit'] });
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (d) => this.onData(d));
    this.child.on('exit', (code) => {
      for (const [, p] of this.pending) p.reject(new Error(`router exited (${code ?? 'signal'}) mid-call`));
      this.pending.clear();
    });
    const hello = await this.req('initialize', {
      protocolVersion: PROTOCOL,
      capabilities: {},
      clientInfo: { name: 'jarvis', version: VERSION },
    }, timeoutMs);
    this.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    return hello?.protocolVersion ?? PROTOCOL;
  }
  onData(chunk) {
    this.buf += chunk;
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue; // a server log line on stdout: not our message
      }
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(`MCP ${msg.error.code}: ${msg.error.message}`));
        else p.resolve(msg.result);
      }
    }
  }
  send(obj) {
    this.child.stdin.write(`${JSON.stringify(obj)}\n`);
  }
  req(method, params, timeoutMs) {
    const id = this.nextId++;
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectPromise(new Error(`${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolvePromise(v); },
        reject: (e) => { clearTimeout(timer); rejectPromise(e); },
      });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }
  async callTool(name, args, timeoutMs) {
    const res = await this.req('tools/call', { name, arguments: args ?? {} }, timeoutMs);
    const text = (res.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
    if (res.isError) throw new Error(`${name}: ${data.message ?? data.error ?? text.slice(0, 200)}`);
    return data;
  }
  async close() {
    if (!this.child || this.child.exitCode !== null) return;
    this.child.kill();
    await new Promise((r) => {
      const t = setTimeout(r, 3000);
      this.child.on('exit', () => { clearTimeout(t); r(); });
    });
  }
}

// ---------------------------------------------------------------------------
// Observation: one tool call that can never throw the round.
// ---------------------------------------------------------------------------
async function observe(mcp, name, args, timeoutMs) {
  try {
    return { source: name, data: await mcp.callTool(name, args, timeoutMs) };
  } catch (e) {
    return { source: name, error: e.message ?? String(e) };
  }
}

// ---------------------------------------------------------------------------
// Correlation: every health tool speaks findings/severity/code, so one
// adapter family turns them into problems {key, source, severity, title,
// detail, drill}. Defensive on purpose: a tool that changes shape becomes an
// "unparsed" problem, never a crash.
// ---------------------------------------------------------------------------
export function toProblems(obs) {
  const out = [];
  const push = (key, source, severity, title, detail, drill) =>
    out.push({ key, source, severity, title, detail: String(detail ?? ''), drill: drill ?? null });
  if (obs.error) {
    push(`${obs.source}:unavailable`, obs.source, 'warning', `${obs.source} did not answer`, obs.error, null);
    return out;
  }
  const d = obs.data ?? {};
  if (obs.source === 'hd_fleet_health') {
    if (d.finding?.code === 'FLEET_NO_PROFILES') return out; // info: nothing to watch yet
    for (const n of d.needs_attention ?? []) {
      push(`fleet:${n.alias}:${n.status}`, 'fleet', n.status === 'warning' ? 'warning' : 'critical',
        `${n.alias} is ${n.status}`, n.why, n.drill_into);
    }
  } else if (obs.source === 'hc_site_health') {
    for (const f of d.findings ?? []) {
      if (f.severity !== 'critical' && f.severity !== 'warning') continue;
      push(`hc:${f.code}`, 'hc', f.severity, f.message ?? f.code,
        f.offline_cameras?.length ? `offline: ${f.offline_cameras.map((c) => c.name ?? c.indexCode).join(', ')}`
          : f.offline_recorders?.length ? `offline: ${f.offline_recorders.map((r) => r.name ?? r.indexCode).join(', ')}` : '',
        f.drill_into ?? 'hc_site_health');
    }
  } else if (obs.source === 'hpp_site_health') {
    if (typeof d.offline === 'number' && d.offline > 0) {
      push('hpp:offline', 'hpp', 'warning', `${d.offline} cloud device(s) offline`,
        `serials: ${(d.offline_devices ?? []).join(', ') || 'unlisted'}`, 'hpp_site_health');
    }
  } else if (obs.source === 'hik_diagnose_all') {
    const issues = d.issues ?? d.problems ?? d.findings ?? d.data?.issues ?? [];
    for (const i of issues) {
      const sev = String(i.severity ?? i.level ?? '').toLowerCase();
      if (sev !== 'critical' && sev !== 'warning' && sev !== 'error' && sev !== 'high') continue;
      const kind = i.kind ?? i.issue_kind ?? i.code ?? 'issue';
      push(`deep:${kind}`, 'deep', sev === 'warning' ? 'warning' : 'critical',
        String(i.title ?? i.message ?? i.symptom ?? kind), String(i.detail ?? i.message ?? ''), 'hik_repair_run');
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Repair proposals: hik_repair_run is a pure advisor (plans, never executes).
// Called only for freshly alerting criticals, best-effort, attached as text.
// ---------------------------------------------------------------------------
async function propose(mcp, tools, problem, timeoutMs) {
  if (!tools.includes('hik_repair_run') || problem.severity !== 'critical') return null;
  try {
    const kind = problem.key.startsWith('deep:') ? problem.key.slice(5) : problem.key;
    const plan = await mcp.callTool('hik_repair_run', { issue_kind: kind }, timeoutMs);
    const steps = plan.steps ?? plan.plan ?? plan.data?.steps ?? [];
    const lines = (Array.isArray(steps) ? steps : []).slice(0, 10)
      .map((s, i) => `    ${i + 1}. ${s.tool ?? s.name ?? '?'} ${s.gated ? '[gated]' : ''} ${s.why ?? ''}`.trimEnd());
    if (!lines.length) return JSON.stringify(plan).slice(0, 500);
    return `repair plan for ${kind} (proposed, NOT executed):\n${lines.join('\n')}`;
  } catch (e) {
    return `repair advisor unavailable: ${e.message ?? e}`;
  }
}

// ---------------------------------------------------------------------------
// State + flap suppression.
// ---------------------------------------------------------------------------
export function loadState(path) {  try {
    const s = JSON.parse(readFileSync(path, 'utf8'));
    if (s && typeof s === 'object' && s.tracked && typeof s.tracked === 'object') return s;
  } catch { /* fresh start */ }
  return { version: 1, tracked: {} };
}

function ensureDir(path) {
  mkdirSync(dirname(path), { recursive: true });
}

// ---------------------------------------------------------------------------
// Alerts.
// ---------------------------------------------------------------------------
export function renderAlert(a) {
  const lines = [`[${a.severity.toUpperCase()}] ${a.title} (${a.source})`];
  if (a.detail) lines.push(`  ${a.detail}`);
  if (a.drill) lines.push(`  drill into: ${a.drill}`);
  if (a.plan) lines.push(`  ${a.plan.split('\n').join('\n  ')}`);
  return lines.join('\n');
}

async function webhook(url, payload) {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) console.error(`jarvis: webhook answered ${res.status}`);
  } catch (e) {
    console.error(`jarvis: webhook failed: ${e.message ?? e}`);
  }
}

// ---------------------------------------------------------------------------
// CLI.
// ---------------------------------------------------------------------------
function help() {
  return `jarvis — Phase 4 monitor (MVP). A read-only MCP client over the umbrella router.

Usage:
  pnpm jarvis [--once] [--watch SEC] [--deep] [--flap N] [--timeout SEC]
              [--state-file P] [--log-file P] [--webhook URL] [--json]

  --once        single round and exit (default)
  --watch SEC   loop every SEC seconds until Ctrl-C
  --deep        also run hik_diagnose_all (needs the hikui child in env)
  --flap N      alert after N consecutive rounds seeing the problem (default 2)
  --timeout SEC per-tool-call timeout (default 300)
  --json        machine-readable round on stdout
Env: JARVIS_WEBHOOK_URL (same as --webhook). State/log default to .jarvis/
(git-ignored). Exit 0 = round(s) completed (alerts are data), 1 = the monitor
itself failed, 2 = bad args.`;
}

function parseArgs(argv) {
  const o = {
    watch: 0, deep: false, flap: 2, timeoutMs: 300000, json: false,
    stateFile: join(ROOT, '.jarvis', 'state.json'),
    logFile: join(ROOT, '.jarvis', 'alerts.log'),
    webhook: process.env.JARVIS_WEBHOOK_URL ?? '',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const num = (flag) => {
      const v = Number(argv[++i]);
      if (!Number.isFinite(v) || v <= 0) { console.error(`jarvis: ${flag} needs a positive number`); process.exit(2); }
      return v;
    };
    if (a === '--help' || a === '-h') { console.log(help()); process.exit(0); }
    else if (a === '--once') { o.watch = 0; }
    else if (a === '--watch') o.watch = num('--watch');
    else if (a === '--deep') o.deep = true;
    else if (a === '--flap') o.flap = Math.max(1, Math.floor(num('--flap')));
    else if (a === '--timeout') o.timeoutMs = num('--timeout') * 1000;
    else if (a === '--state-file') o.stateFile = resolve(ROOT, argv[++i] ?? '');
    else if (a === '--log-file') o.logFile = resolve(ROOT, argv[++i] ?? '');
    else if (a === '--webhook') o.webhook = argv[++i] ?? '';
    else if (a === '--json') o.json = true;
    else { console.error(`jarvis: unknown arg ${a}\n${help()}`); process.exit(2); }
  }
  return o;
}

// ---------------------------------------------------------------------------
// One round.
// ---------------------------------------------------------------------------
async function round(mcp, tools, opts, state) {
  const t0 = Date.now();
  const jobs = [
    observe(mcp, 'hd_fleet_health', {}, opts.timeoutMs),
    observe(mcp, 'hc_site_health', {}, opts.timeoutMs),
    observe(mcp, 'hpp_site_health', {}, opts.timeoutMs),
  ];
  if (opts.deep && tools.includes('hik_diagnose_all')) {
    jobs.push(observe(mcp, 'hik_diagnose_all', {}, opts.timeoutMs));
  }
  const observations = await Promise.all(jobs);
  const problems = observations.flatMap(toProblems);
  const now = new Date().toISOString();
  const current = new Map(problems.map((p) => [p.key, p]));
  const fresh = [];
  for (const [key, p] of current) {
    const t = (state.tracked[key] ??= { firstSeen: now, consecutive: 0, alerted: false });
    t.consecutive += 1;
    t.lastSeen = now;
    t.snapshot = p;
    if (!t.alerted && t.consecutive >= opts.flap) {
      t.alerted = true;
      t.alertedAt = now;
      p.plan = await propose(mcp, tools, p, opts.timeoutMs);
      fresh.push(p);
    }
  }
  const resolved = [];
  for (const key of Object.keys(state.tracked)) {
    if (!current.has(key)) {
      const t = state.tracked[key];
      if (t.alerted) resolved.push(t.snapshot);
      delete state.tracked[key];
    }
  }
  const ongoing = [...current.keys()]
    .filter((k) => state.tracked[k]?.alerted && !fresh.some((p) => p.key === k))
    .map((k) => state.tracked[k].snapshot);
  return {
    ts: now,
    elapsedMs: Date.now() - t0,
    observations: observations.map((o) => ({ source: o.source, ok: !o.error, error: o.error ?? null })),
    fresh,
    ongoing,
    resolved,
  };
}

function printRound(r, opts, state) {
  if (opts.json) {
    console.log(JSON.stringify(r, null, 2));
    return;
  }
  console.log(`jarvis round @ ${r.ts} (${(r.elapsedMs / 1000).toFixed(1)} s)`);
  for (const o of r.observations) console.log(`  ${o.ok ? 'ok  ' : 'FAIL'} ${o.source}${o.ok ? '' : `: ${o.error}`}`);
  if (!r.fresh.length && !r.ongoing.length && !r.resolved.length) {
    const watching = Object.values(state?.tracked ?? {}).filter((t) => !t.alerted);
    if (!watching.length) console.log('  all quiet: no new, ongoing or resolved problems.');
    else {
      console.log(`  watching (${watching.length} below flap threshold of ${opts.flap}, no alert yet):`);
      for (const t of watching) console.log(`    [${t.snapshot.severity}] ${t.snapshot.title} (${t.snapshot.source}) x${t.consecutive}`);
    }
    return;
  }
  for (const p of r.fresh) console.log(`  NEW\n${renderAlert(p).split('\n').map((l) => `  ${l}`).join('\n')}`);
  for (const p of r.ongoing) console.log(`  ONGOING  [${p.severity}] ${p.title} (${p.source})`);
  for (const p of r.resolved) console.log(`  RESOLVED [${p.severity}] ${p.title} (${p.source})`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  ensureDir(opts.stateFile);
  ensureDir(opts.logFile);
  const state = loadState(opts.stateFile);
  const mcp = new Mcp();
  try {
    await mcp.start(Math.min(opts.timeoutMs, 60000));
  } catch (e) {
    console.error(`jarvis: cannot start the umbrella router: ${e.message ?? e}`);
    process.exitCode = 1;
    return;
  }
  let tools = [];
  try {
    tools = ((await mcp.req('tools/list', {}, 30000)).tools ?? []).map((t) => t.name);
  } catch (e) {
    console.error(`jarvis: tools/list failed: ${e.message ?? e}`);
    await mcp.close();
    process.exitCode = 1;
    return;
  }
  if (opts.deep && !tools.includes('hik_diagnose_all')) {
    console.error('jarvis: --deep asked for hik_diagnose_all but the router does not serve it (hikui child down or not configured); continuing shallow.');
  }
  const log = (entry) => appendFileSync(opts.logFile, `${JSON.stringify(entry)}\n`);
  let rounds = 0;
  let failed = false;
  const once = async () => {
    const r = await round(mcp, tools, opts, state);
    rounds += 1;
    if (r.observations.every((o) => !o.ok)) failed = true;
    writeFileSync(opts.stateFile, `${JSON.stringify(state, null, 2)}\n`);
    printRound(r, opts, state);
    for (const p of r.fresh) {
      log({ ts: r.ts, type: 'alert', problem: p });
      if (opts.webhook) await webhook(opts.webhook, { text: renderAlert(p), problem: p });
    }
    for (const p of r.resolved) log({ ts: r.ts, type: 'resolved', problem: p });
  };
  const stop = async () => {
    console.error(`\njarvis: stopping after ${rounds} round(s).`);
    await mcp.close();
    process.exit(failed ? 1 : 0);
  };
  process.on('SIGINT', () => void stop());
  process.on('SIGTERM', () => void stop());
  if (!opts.watch) {
    await once();
    await mcp.close();
    process.exitCode = failed ? 1 : 0;
    return;
  }
  while (true) {
    await once();
    await new Promise((r) => setTimeout(r, opts.watch * 1000));
  }
}

const isMain = !!process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) await main();
