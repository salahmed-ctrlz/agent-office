#!/usr/bin/env node
// Agent Office: a shared office for multiple AI coding agents working in one repo.
// Zero dependencies, Node 18+. One file: CLI, MCP stdio server, live dashboard server, git and Claude Code hooks.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const VERSION = '4.0.0';
const STATE_VERSION = 4;
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SCRIPT_DIR = path.dirname(SCRIPT_PATH);
const REL_DIR = 'tools/agent-office';
const REL_TOOL = `${REL_DIR}/office.mjs`;
const CMD = `node ${REL_TOOL}`;
const NODE_MAJOR = Number(process.versions.node.split('.')[0]);

class OfficeError extends Error { constructor(message, fix) { super(message); this.fix = fix; } }
const fail = (msg, fix) => { throw new OfficeError(msg, fix); };
let WARN = [];
const warn = (m) => { if (!WARN.includes(m)) WARN.push(m); };
let LAST_ID = null;

// ---------------------------------------------------------------- utils
const nowIso = () => new Date().toISOString();
const ms = (iso) => (iso ? Date.parse(iso) || 0 : 0);
function ago(iso) {
  if (!iso) return 'never';
  const s = Math.max(0, Math.round((Date.now() - ms(iso)) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60); if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60); if (h < 48) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}
function sleep(t) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, t); }
const toPosix = (p) => String(p).replace(/\\/g, '/');
const uniq = (a) => [...new Set(a)];
function listArg(v, sep = /[,\n]/) {
  if (v === undefined || v === null || v === true || v === false) return [];
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
  return String(v).split(sep).map((s) => s.trim()).filter(Boolean);
}
const listSemi = (v) => listArg(v, /[;\n]/);
const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const tailStr = (s, n) => { s = String(s ?? ''); return s.length > n ? '…' + s.slice(-n) : s; };
const camel = (k) => k.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
const pad = (n, w) => String(n).padStart(w, '0');
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

const SECRET_RULES = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED PRIVATE KEY]'],
  [/\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{10,}/g, '[REDACTED]'],
  [/\bsk-[A-Za-z0-9_\-]{16,}/g, '[REDACTED]'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, '[REDACTED]'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, '[REDACTED]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]'],
  [/\bAIza[0-9A-Za-z_\-]{35}\b/g, '[REDACTED]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, '[REDACTED]'],
  [/\beyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}/g, '[REDACTED JWT]'],
  [/((?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s/]+:)[^@\s]+@/gi, '$1[REDACTED]@'],
  [/((?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|service[_-]?role[_-]?key|client[_-]?secret)["']?\s*[:=]\s*["']?)[^\s"',;]{6,}/gi, '$1[REDACTED]'],
];
function redact(s) { if (s === undefined || s === null) return s; let out = String(s); for (const [re, rep] of SECRET_RULES) out = out.replace(re, rep); return out; }

// ---------------------------------------------------------------- repo context
let CTX = null;
function gitTop(cwd) {
  try { const r = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' }); return r.status === 0 ? path.resolve(r.stdout.trim()) : null; } catch { return null; }
}
function mainRootOf(top) {
  const r = spawnSync('git', ['rev-parse', '--git-common-dir'], { cwd: top, encoding: 'utf8' });
  const common = r.status === 0 ? path.resolve(top, r.stdout.trim()) : path.join(top, '.git');
  return { common, main: path.basename(common) === '.git' ? path.dirname(common) : top };
}
const isRepoCopy = () => toPosix(SCRIPT_DIR).endsWith('/' + REL_DIR);
function stateDirFor(top) { return process.env.OFFICE_STATE ? path.resolve(process.env.OFFICE_STATE) : path.join(mainRootOf(top).main, '.agent-office'); }
function ctx() {
  if (CTX) return CTX;
  let top = null;
  if (process.env.OFFICE_ROOT) top = gitTop(path.resolve(process.env.OFFICE_ROOT));
  if (!top) {
    const cwdTop = gitTop(process.cwd());
    const scriptTop = isRepoCopy() ? gitTop(SCRIPT_DIR) : null;
    if (cwdTop && fs.existsSync(path.join(stateDirFor(cwdTop), 'config.json'))) top = cwdTop;
    else if (scriptTop) top = scriptTop;
    else top = cwdTop;
  }
  if (!top) fail('Not inside a git repository.', 'Run this from your project folder. New project? Run: git init');
  const { common, main } = mainRootOf(top);
  CTX = { root: top, main, common, state: stateDirFor(top) };
  return CTX;
}
const P = (...p) => path.join(ctx().state, ...p);
const R = (...p) => path.join(ctx().root, ...p);

function git(args, { env, input, allowFail, cwd } = {}) {
  const r = spawnSync('git', args, { cwd: cwd || ctx().root, encoding: 'utf8', env: { ...process.env, ...(env || {}) }, input, maxBuffer: 512 * 1024 * 1024 });
  if (r.error) { if (allowFail) return null; fail(`git could not run: ${r.error.message}`, 'Install git and make sure it is on PATH.'); }
  if (r.status !== 0) { if (allowFail) return null; fail(`git ${args.slice(0, 3).join(' ')} failed: ${(r.stderr || '').trim().split('\n').slice(-2).join(' ')}`); }
  return r.stdout.replace(/[\r\n\t ]+$/, '');
}

// ---------------------------------------------------------------- files and locking
function readJson(f, def) {
  let raw;
  try { raw = fs.readFileSync(f, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return structuredClone(def); throw e; }
  try { return JSON.parse(raw); } catch {
    const bak = `${f}.corrupt-${Date.now()}`;
    try { fs.copyFileSync(f, bak); } catch {}
    warn(`Recovered from a corrupted ${path.basename(f)} (backup: ${path.basename(bak)}).`);
    try { if (def !== undefined && def !== null) writeJson(f, def); else fs.rmSync(f, { force: true }); } catch {}
    return structuredClone(def);
  }
}
function renameRetry(a, b) {
  for (let i = 0; i < 40; i++) {
    try { fs.renameSync(a, b); return; } catch (e) { if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code) || i === 39) throw e; sleep(25); }
  }
}
function writeJson(f, data) {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  renameRetry(tmp, f);
}
function writeText(f, s) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); }
let LOCK_DEPTH = 0;
function withLock(fn) {
  if (LOCK_DEPTH > 0) { LOCK_DEPTH++; try { return fn(); } finally { LOCK_DEPTH--; } }
  const lock = P('.lock'); const start = Date.now();
  fs.mkdirSync(ctx().state, { recursive: true });
  for (;;) {
    try { fs.mkdirSync(lock); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 15000) { fs.rmSync(lock, { recursive: true, force: true }); continue; } } catch {}
      if (Date.now() - start > 10000) fail('Office state is locked by another command.', `If nothing else is running, remove ${path.join('.agent-office', '.lock')} or run: ${CMD} doctor --fix`);
      sleep(30 + Math.random() * 40);
    }
  }
  LOCK_DEPTH = 1;
  try { return fn(); } finally { LOCK_DEPTH = 0; try { fs.rmSync(lock, { recursive: true, force: true }); } catch {} }
}
function nextId(kind, prefix, width) {
  return withLock(() => {
    const c = readJson(P('counters.json'), {});
    c[kind] = (c[kind] || 0) + 1;
    writeJson(P('counters.json'), c);
    return `${prefix}-${pad(c[kind], width)}`;
  });
}
function activity(ev) {
  try {
    const line = JSON.stringify({ at: nowIso(), ...ev, detail: ev.detail ? clip(redact(ev.detail), 300) : undefined }) + '\n';
    fs.mkdirSync(ctx().state, { recursive: true });
    fs.appendFileSync(P('activity.jsonl'), line);
  } catch {}
}
function readActivity(n) {
  const f = P('activity.jsonl');
  try {
    const st = fs.statSync(f); const len = Math.min(st.size, 256 * 1024);
    const fd = fs.openSync(f, 'r'); const buf = Buffer.alloc(len); fs.readSync(fd, buf, 0, len, st.size - len); fs.closeSync(fd);
    const lines = buf.toString('utf8').split('\n').filter(Boolean);
    if (st.size > len) lines.shift();
    return lines.slice(-n).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

// ---------------------------------------------------------------- config
const DEFAULT_AGENTS = {
  claude: { tool: 'claude-code', strengths: ['backend', 'architecture', 'database', 'api', 'refactor', 'debugging', 'review', 'security'], trust: 'high', headless: { enabled: false, command: 'claude -p "{prompt}" --permission-mode acceptEdits' } },
  antigravity: { tool: 'antigravity', strengths: ['frontend', 'ui', 'css', 'i18n', 'translation', 'browser-testing', 'copy'], trust: 'normal', headless: { enabled: false, command: '' } },
  codex: { tool: 'codex', strengths: ['tests', 'scripts', 'refactor', 'tooling', 'review'], trust: 'normal', headless: { enabled: false, command: 'codex exec --full-auto "{prompt}"' } },
  gemini: { tool: 'gemini-cli', strengths: ['frontend', 'docs', 'i18n', 'translation', 'research'], trust: 'normal', headless: { enabled: false, command: 'gemini --approval-mode auto_edit -p "{prompt}"' } },
};
const DEFAULT_CONFIG = {
  version: 1,
  project: null,
  manager: 'claude',
  heartbeatTtlMinutes: 45,
  verifyTimeoutSeconds: 900,
  briefMaxChars: 6000,
  doneVisible: 30,
  commitGuard: 'block',
  pushPolicy: 'human',
  hotspots: ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb', '.env*', '**/.env*', '**/migrations/**', 'prisma/schema.prisma', 'tsconfig.json', 'netlify.toml', 'vercel.json', 'docker-compose.yml', 'Dockerfile', '.github/workflows/**'],
  protectedActions: ['push', 'force-push', 'deploy', 'migration', 'delete', 'install', 'rewrite-history', 'drop-data', 'rollback', 'secrets'],
  claude: { stopGuard: true, preEditGuard: true },
  stateVersion: STATE_VERSION,
  commitAttribution: 'notes',
  wake: { socket: true, minSeconds: 20 },
  autonomy: 'balanced',
  listen: { auto: true, maxHours: 12, maxWakesPerHour: 20 },
  talk: { replyMinutes: 20 },
  debate: { minutes: 30 },
  breakRoom: { enabled: true, minMinutes: 15, maxPerDay: 6, keep: 60 },
  protectTool: true,
  reviewRerunsVerify: true,
  dispatch: { maxRunsPerHour: 4, maxConcurrent: 1, maxRunMinutes: 45, intervalSeconds: 30, lowUsageCooldownMinutes: 240 },
  agents: DEFAULT_AGENTS,
};
let CFG_CACHE = null;
function loadConfig() {
  if (CFG_CACHE) return CFG_CACHE;
  const f = P('config.json');
  if (!fs.existsSync(f)) fail('Agent Office is not installed in this repo.', `Install it: ${CMD} init   (if that file is missing too, ask Claude to install the agent-office skill)`);
  const c = readJson(f, {});
  const d = structuredClone(DEFAULT_CONFIG);
  const out = { ...d, ...c };
  out.dispatch = { ...d.dispatch, ...(c.dispatch || {}) };
  for (const k of ['claude', 'wake', 'listen', 'talk', 'debate', 'breakRoom']) out[k] = { ...d[k], ...(c[k] || {}) };
  out.agents = c.agents || d.agents;
  out.project = out.project || path.basename(ctx().main);
  CFG_CACHE = out;
  return out;
}
function saveConfig(cfg) { CFG_CACHE = null; writeJson(P('config.json'), cfg); }

// ---------------------------------------------------------------- identities
const ID_RE = /^[a-z0-9][a-z0-9-]{0,31}(?:\.[sr]\d{1,3})?$/;
const SUB_RE = /\.[sr]\d{1,3}$/;
const isSub = (id) => SUB_RE.test(String(id || ''));
const parentOf = (id) => (isSub(id) ? String(id).replace(SUB_RE, '') : null);
const family = (id) => String(id).replace(SUB_RE, '').replace(/-\d+$/, '');
function normId(id) {
  const v = String(id || '').trim().toLowerCase();
  if (!ID_RE.test(v)) fail(`'${id}' is not a valid agent id.`, 'Use lowercase letters, digits and dashes, e.g. claude, antigravity, codex, claude-2. Claude subagents get ids like claude.s1 from: spawn.');
  return v;
}
function envFamily() { return process.env.OFFICE_AGENT ? family(String(process.env.OFFICE_AGENT).toLowerCase()) : null; }
function checkImpersonation(id) {
  if (id === 'human') { requireHuman(); return; }
  const ef = envFamily();
  if (ef && ef !== family(id) && !process.env.OFFICE_ALLOW_ANY_ID) fail(`Your environment identifies you as '${process.env.OFFICE_AGENT}', not '${id}'.`, `Use --as ${process.env.OFFICE_AGENT} (or ${ef}-2 for a second session).`);
}
function requireHuman() {
  if (process.env.OFFICE_AGENT || process.env.OFFICE_HEADLESS) fail('Only the human can do this.', 'Agents: use request-approval or ask, then wait for the human to decide.');
}
function whoAmI(a, { required = true } = {}) {
  let id = a.as || process.env.OFFICE_AGENT_ID;
  if (!id && envFamily() && fs.existsSync(P('config.json'))) {
    const cfg = loadConfig(); const fam = envFamily();
    const act = listAgents().filter((g) => family(g.id) === fam && agentStatus(g, cfg) === 'active');
    if (act.length === 1) id = act[0].id; else if (!act.length) id = fam;
  }
  if (!id) {
    if (!required) return null;
    const cfg = loadConfig();
    fail('Who are you? This command needs --as <your-agent-id>.', `Use your tool name, e.g. --as ${Object.keys(cfg.agents).join(' | --as ')}. Second session of the same tool: --as ${Object.keys(cfg.agents)[0]}-2`);
  }
  id = normId(id);
  checkImpersonation(id);
  return id;
}
const agentCfg = (cfg, id) => cfg.agents[id] || cfg.agents[family(id)] || null;
const TRUST_RANK = { low: 0, normal: 1, high: 2 };
const trustOf = (cfg, id) => (id === 'human' ? 'high' : agentCfg(cfg, id)?.trust || 'low');
const isManager = (cfg, id) => id === 'human' || (!isSub(id) && cfg.manager && family(id) === family(cfg.manager));
const canManage = isManager;

function loadAgent(id) { return id ? readJson(P('agents', `${id}.json`), null) : null; }
function saveAgent(a) { writeJson(P('agents', `${a.id}.json`), a); }
function listAgents() {
  let files = []; try { files = fs.readdirSync(P('agents')).filter((f) => f.endsWith('.json')); } catch {}
  return files.map((f) => readJson(P('agents', f), null)).filter(Boolean);
}
function agentStatus(a, cfg) {
  if (!a) return 'offline';
  if (!a.clockedIn) return 'offline';
  return Date.now() - ms(a.lastHeartbeat) > cfg.heartbeatTtlMinutes * 60000 ? 'stale' : 'active';
}
const isAway = (a, cfg) => !a || agentStatus(a, cfg) !== 'active' || !!a.lowUsage;
function blankStats() { return { checkpoints: 0, submits: 0, verifyFails: 0, reviewPass: 0, reviewChanges: 0, violations: 0, sessions: 0, takeovers: 0 }; }
function registerIfNew(cfg, id, a = {}) {
  if (id === 'human' || agentCfg(cfg, id) || isSub(id)) return null;
  const fam = family(id);
  const raw = readJson(P('config.json'), {});
  raw.agents = raw.agents || structuredClone(DEFAULT_AGENTS);
  raw.agents[fam] = { tool: a.tool || fam, strengths: listArg(a.strengths), trust: 'low', headless: { enabled: false, command: '' } };
  saveConfig(raw);
  Object.assign(cfg, loadConfig());
  return `New agent '${fam}' registered with trust=low (low-risk tasks only). The human can raise it: ${CMD} agent set ${fam} --trust normal --as human`;
}
function heartbeat(id) {
  if (!id || id === 'human') return;
  withLock(() => {
    const a = loadAgent(id);
    if (a && a.clockedIn) { a.lastHeartbeat = nowIso(); saveAgent(a); }
  });
}
function ensureClockedIn(cfg, id, a = {}) {
  if (id === 'human') return;
  const ag = loadAgent(id);
  if (!ag || !ag.clockedIn) {
    clockInCore(cfg, id, { ...a, resume: true });
    warn(`You were not clocked in, so you were clocked in as ${id} now. Run: ${CMD} next --as ${id}`);
  } else heartbeat(id);
}
function sessionsGet() { return readJson(P('sessions.json'), {}); }
function sessionSet(sid, id) { withLock(() => { const s = sessionsGet(); s[sid] = { agent: id, at: nowIso() }; writeJson(P('sessions.json'), s); }); }
function pickFreeId(cfg, base, session, recentMs = 0) {
  base = normId(base);
  if (session) { const s = sessionsGet()[session]; if (s?.agent && family(s.agent) === family(base)) return s.agent; }
  for (let n = 1; n < 50; n++) {
    const cand = n === 1 ? base : `${family(base)}-${n}`;
    const ag = loadAgent(cand);
    if (!ag || agentStatus(ag, cfg) !== 'active' || (session && ag.session === session) || (recentMs && Date.now() - ms(ag.lastHeartbeat) > recentMs)) return cand;
  }
  fail('No free agent id found.', 'Clock out unused sessions or run gc.');
}

// ---------------------------------------------------------------- globs and scopes
const hasGlob = (p) => /[*?{[]/.test(p);
const RE_CACHE = new Map();
function escRe(s) { return s.replace(/[.+^${}()|[\]\\]/g, '\\$&'); }
function globRe(glob) {
  if (RE_CACHE.has(glob)) return RE_CACHE.get(glob);
  let g = toPosix(glob).replace(/^\.\//, '');
  if (g.endsWith('/')) g += '**';
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') { i++; if (g[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*'; }
      else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') {
      const end = g.indexOf('}', i);
      if (end > i) { re += '(?:' + g.slice(i + 1, end).split(',').map((x) => escRe(x).replace(/\\\*/g, '[^/]*')).join('|') + ')'; i = end; }
      else re += '\\{';
    } else re += escRe(c);
  }
  const r = new RegExp('^' + re + '$');
  RE_CACHE.set(glob, r);
  return r;
}
const matchAny = (file, pats) => pats.some((p) => globRe(p).test(file));
let FILES_CACHE = null;
function repoFiles() {
  if (FILES_CACHE) return FILES_CACHE;
  const out = git(['ls-files', '-co', '--exclude-standard', '-z'], { allowFail: true }) || '';
  FILES_CACHE = out.split('\0').filter((f) => f && !f.startsWith('.agent-office/'));
  return FILES_CACHE;
}
const isDirGlob = (p) => p === '**' || (p.endsWith('/**') && !hasGlob(p.slice(0, -3)));
function overlaps(A, B) {
  if (!A?.length || !B?.length) return false;
  const ra = A.map(globRe), rb = B.map(globRe);
  for (const p of A) if (!hasGlob(p) && rb.some((r) => r.test(p))) return true;
  for (const p of B) if (!hasGlob(p) && ra.some((r) => r.test(p))) return true;
  for (const x of A) for (const y of B) {
    if (isDirGlob(x) && isDirGlob(y)) {
      const px = x === '**' ? '' : x.slice(0, -2), py = y === '**' ? '' : y.slice(0, -2);
      if (px.startsWith(py) || py.startsWith(px)) return true;
    }
  }
  for (const f of repoFiles()) if (ra.some((r) => r.test(f)) && rb.some((r) => r.test(f))) return true;
  return false;
}
function relFile(p) {
  let s = toPosix(p).trim();
  if (path.isAbsolute(p) || /^[A-Za-z]:\//.test(s)) {
    const rel = toPosix(path.relative(ctx().root, path.resolve(p)));
    if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
    s = rel;
  }
  return s.replace(/^\.\//, '');
}
function normScope(entries) {
  return uniq(listArg(entries).map((e) => {
    let p = relFile(e);
    if (p === null) fail(`Path '${e}' is outside this repo.`, 'Use paths relative to the repo root.');
    if (p.split('/').includes('..')) fail(`Path '${e}' contains '..'.`, 'Use paths relative to the repo root, like src/auth/**.');
    if (!p) fail('Empty path in scope.');
    if (!hasGlob(p)) {
      if (p.endsWith('/')) p += '**';
      else { try { if (fs.statSync(R(p)).isDirectory()) p = p.replace(/\/$/, '') + '/**'; } catch {} }
    }
    return p;
  }));
}

// ---------------------------------------------------------------- tasks
function normTaskId(x) {
  const s = String(x ?? '').trim();
  const m = s.match(/^(?:t-?)?(\d+)$/i);
  if (m) return `T-${pad(Number(m[1]), 3)}`;
  if (/^T-\d+$/i.test(s)) return s.toUpperCase();
  fail(`'${x}' is not a task id.`, 'Task ids look like T-004 (or just 4).');
}
function loadTask(x, { archived = true } = {}) {
  const id = normTaskId(x);
  let t = readJson(P('tasks', `${id}.json`), null);
  if (!t && archived) t = readJson(P('archive', `${id}.json`), null);
  if (!t) fail(`Task ${id} not found.`, `See all tasks: ${CMD} board`);
  return t;
}
function saveTask(t) { t.updatedAt = nowIso(); writeJson(P('tasks', `${t.id}.json`), t); }
function listTasks({ archived = false } = {}) {
  const dirs = archived ? ['tasks', 'archive'] : ['tasks'];
  const out = [];
  for (const d of dirs) { let files = []; try { files = fs.readdirSync(P(d)).filter((f) => /^T-\d+\.json$/.test(f)); } catch {} for (const f of files) { const t = readJson(P(d, f), null); if (t) out.push(t); } }
  return out.sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
}
const hist = (t, by, event) => { t.history = t.history || []; t.history.push({ at: nowIso(), by, event: redact(event) }); if (t.history.length > 200) t.history.splice(0, t.history.length - 200); };
function currentTaskOf(id) { return listTasks().find((t) => t.assignee === id && t.status === 'doing') || null; }
function depsOpen(t) { return (t.dependsOn || []).filter((d) => { try { return loadTask(d).status !== 'done'; } catch { return true; } }); }
function taskLine(t) {
  const plan = t.plan?.length ? ` ${t.plan.filter((s) => s.done).length}/${t.plan.length}` : '';
  return `${t.id} [${t.status}${t.risk && t.risk !== 'normal' ? ' · ' + t.risk : ''}${plan}] ${clip(t.title, 70)}${t.assignee ? ' → ' + t.assignee : ' → unassigned'}`;
}

// ---------------------------------------------------------------- claims, holds, conflicts
function readClaims() { return readJson(P('claims.json'), []); }
function writeClaims(c) { writeJson(P('claims.json'), c); }
function allHolds(cfg) {
  const holds = [];
  for (const t of listTasks()) if ((t.status === 'doing' || t.status === 'review') && t.assignee && t.scope?.length) holds.push({ agent: t.assignee, task: t.id, patterns: t.scope, kind: 'task', mode: 'exclusive' });
  for (const c of readClaims()) holds.push({ agent: c.agent, task: c.task || null, patterns: [c.path], kind: 'claim', mode: c.mode || 'exclusive' });
  const st = new Map();
  for (const h of holds) { if (!st.has(h.agent)) { const a = loadAgent(h.agent); st.set(h.agent, { status: agentStatus(a, cfg), lowUsage: !!a?.lowUsage, seen: a?.lastHeartbeat }); } Object.assign(h, st.get(h.agent)); }
  return holds;
}
function conflictsFor(cfg, patterns, me, { exceptTask } = {}) {
  return allHolds(cfg).filter((h) => h.agent !== me && h.mode === 'exclusive' && h.task !== exceptTask && overlaps(patterns, h.patterns));
}
function holdersOfFile(cfg, file, me) { return allHolds(cfg).filter((h) => h.agent !== me && h.mode === 'exclusive' && matchAny(file, h.patterns)); }
function holdDesc(h) { return `${h.agent}${h.task ? ' (' + h.task + ')' : ''}, ${h.status === 'active' ? 'active, seen ' + ago(h.seen) : h.status === 'stale' ? 'STALE, last seen ' + ago(h.seen) : 'OFFLINE'}${h.lowUsage ? ', low on usage' : ''}`; }
function conflictHelp(cfg, me, hs) {
  const lines = hs.slice(0, 6).map((h) => `  • ${h.patterns.slice(0, 3).join(', ')} held by ${holdDesc(h)}`);
  const away = hs.filter((h) => h.status !== 'active' || h.lowUsage);
  const fix = [];
  if (away.length && away[0].task) fix.push(`The holder is away: take the task over with ${CMD} takeover ${away[0].task} --as ${me}`);
  fix.push(`Do not edit those files. Work on other parts, or message the holder: ${CMD} msg --to ${hs[0].agent} "need <file> for <reason>" --as ${me}`);
  fix.push(`Can't continue without it? ${CMD} block <task> --reason "waiting on ${hs[0].agent} for <file>" --as ${me}, then run next.`);
  return { lines, fix: fix.join('\n→ ') };
}

// ---------------------------------------------------------------- git state
function changedFiles() {
  const out = git(['status', '--porcelain=v1', '-z', '--untracked-files=all'], { allowFail: true });
  if (!out) return [];
  const parts = out.split('\0'); const files = [];
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i]; if (!e || e.length < 4) continue;
    const xy = e.slice(0, 2); files.push({ xy, file: e.slice(3) });
    if (xy[0] === 'R' || xy[0] === 'C') i++;
  }
  return files.filter((x) => !x.file.startsWith('.agent-office/'));
}
function unownedChanges(cfg) {
  const holds = allHolds(cfg);
  return changedFiles().map((c) => c.file).filter((f) => !holds.some((h) => matchAny(f, h.patterns)));
}
function makeSnapshot(ref) {
  const tmpIdx = path.join(os.tmpdir(), `agent-office-idx-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    const idxRel = git(['rev-parse', '--git-path', 'index']);
    const realIdx = path.resolve(ctx().root, idxRel);
    if (fs.existsSync(realIdx)) fs.copyFileSync(realIdx, tmpIdx);
    const env = { GIT_INDEX_FILE: tmpIdx };
    const stateRel = toPosix(path.relative(ctx().root, ctx().state));
    const ignored = stateRel.startsWith('..') || git(['check-ignore', '-q', stateRel], { allowFail: true }) !== null;
    git(['add', '-A', '--', '.', ...(ignored ? [] : [`:(exclude)${stateRel}`])], { env });
    const tree = git(['write-tree'], { env });
    const head = git(['rev-parse', '--verify', '-q', 'HEAD'], { allowFail: true });
    const idEnv = { GIT_AUTHOR_NAME: 'agent-office', GIT_AUTHOR_EMAIL: 'agent-office@localhost', GIT_COMMITTER_NAME: 'agent-office', GIT_COMMITTER_EMAIL: 'agent-office@localhost' };
    const args = ['commit-tree', tree, '-m', `agent-office snapshot ${ref || 'probe'}`];
    if (head) args.push('-p', head);
    const sha = git(args, { env: idEnv });
    if (ref) git(['update-ref', `refs/agent-office/${ref}`, sha]);
    return sha;
  } catch (e) { warn(`Snapshot skipped: ${e.message}`); return null; } finally { try { fs.rmSync(tmpIdx, { force: true }); } catch {} }
}
function numstat(a, b) {
  const out = git(['diff', '--numstat', '--no-renames', a, b], { allowFail: true });
  if (out === null) return [];
  return out.split('\n').filter(Boolean).map((l) => { const [ad, de, ...f] = l.split('\t'); return { file: f.join('\t'), add: ad, del: de }; });
}

// ---------------------------------------------------------------- messages and queue
function readMsgs() { return readJson(P('messages.json'), []); }
function sendMsg(from, to, body, task, kind = 'msg', opts = {}) {
  const mid = withLock(() => {
    const msgs = readMsgs();
    const id = nextId('msg', 'M', 4);
    const priority = opts.priority || (from === 'human' ? 'urgent' : 'normal');
    msgs.push({ id, at: nowIso(), from, to, task: task || null, thread: opts.thread || task || null, body: redact(clip(body, 2000)), kind, priority, ack: !!opts.ack, type: opts.type || null, replyTo: opts.replyTo || null, needsReply: !!opts.needsReply, readBy: [], ackedBy: [] });
    if (msgs.length > 3000) msgs.splice(0, msgs.length - 3000);
    writeJson(P('messages.json'), msgs);
    if (kind === 'msg') activity({ agent: from, event: 'msg', task, detail: `to ${to}: ${body}` });
    return id;
  });
  try { wakeFor(loadConfig(), to, from, body, kind, opts.priority || (from === 'human' ? 'urgent' : 'normal'), task); } catch {}
  return mid;
}
function unreadFor(cfg, id) {
  return readMsgs().filter((m) => m.from !== id && !(m.readBy || []).includes(id) &&
    (m.to === id || m.to === 'all' || (m.to === 'manager' && isManager(cfg, id) && id !== 'human') || (m.to === family(id) && m.to !== id)));
}
function markRead(id, ids) {
  if (!ids.length) return;
  withLock(() => { const msgs = readMsgs(); for (const m of msgs) if (ids.includes(m.id) && !(m.readBy || []).includes(id)) { (m.readBy = m.readBy || []).push(id); (m.readAt = m.readAt || {})[id] = nowIso(); } writeJson(P('messages.json'), msgs); });
}
function readQueue() { return readJson(P('queue.json'), []); }
function writeQueue(q) { writeJson(P('queue.json'), q); }

// ---------------------------------------------------------------- decisions and context
const DECISIONS_REL = 'docs/agents/DECISIONS.md';
const CONTEXT_REL = 'docs/agents/context';
function readDecisions() {
  let txt = ''; try { txt = fs.readFileSync(R(DECISIONS_REL), 'utf8'); } catch { return []; }
  return txt.split('\n').filter((l) => /^- D-\d+/.test(l)).map((l) => {
    const m = l.match(/^- (D-\d+) · ([\d-]+) · (?:\[([^\]]*)\] )?(.*)$/);
    return m ? { id: m[1], date: m[2], area: m[3] || '', text: m[4] } : { id: l.slice(2, 7), text: l.slice(2) };
  });
}
function parseFront(txt) {
  const m = txt.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const meta = {};
  if (m) for (const line of m[1].split(/\r?\n/)) { const i = line.indexOf(':'); if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim(); }
  return meta;
}
function contextFiles() {
  let files = []; try { files = fs.readdirSync(R(CONTEXT_REL)).filter((f) => f.endsWith('.md') && f.toLowerCase() !== 'readme.md'); } catch { return []; }
  const changed = changedFiles().map((c) => c.file);
  return files.map((f) => {
    const rel = `${CONTEXT_REL}/${f}`; let meta = {};
    try { meta = parseFront(fs.readFileSync(R(rel), 'utf8')); } catch {}
    const covers = listArg(meta.covers);
    const verified = meta.verified || null;
    let stale = false, reason = '';
    if (!verified) { stale = true; reason = 'never verified'; }
    else if (covers.length) {
      const last = git(['log', '-1', '--format=%cI', '--', ...covers.map((c) => `:(glob)${c.replace(/\{.*\}/, '*')}`)], { allowFail: true });
      if (last && ms(last) > ms(verified)) { stale = true; reason = `covered code committed ${ago(last)}`; }
      if (!stale) for (const c of changed) {
        if (matchAny(c, covers)) { try { if (fs.statSync(R(c)).mtimeMs > ms(verified)) { stale = true; reason = `uncommitted edits in ${c}`; break; } } catch {} }
      }
    }
    return { name: f.replace(/\.md$/, ''), file: rel, title: meta.title || f, owner: meta.owner || '', covers, verified, stale, reason };
  });
}

// ---------------------------------------------------------------- routing
function areaOwners() { return readJson(P('areas.json'), {}); }
function ownerOfArea(area) {
  if (!area) return null;
  const map = areaOwners(); let best = null;
  for (const [k, v] of Object.entries(map)) if ((area === k || area.startsWith(k + '/')) && (!best || k.length > best.k.length)) best = { k, ...v };
  return best;
}
function routeTask(cfg, t, { exclude = [] } = {}) {
  const ids = uniq([...Object.keys(cfg.agents), ...listAgents().map((a) => family(a.id))]).filter((x) => !exclude.includes(x));
  const owner = ownerOfArea(t.area);
  const words = uniq([...(t.tags || []), ...String(t.area || '').split('/')].map((w) => w.toLowerCase()).filter(Boolean));
  const need = t.risk === 'high' ? 2 : t.risk === 'low' ? 0 : 1;
  const out = [];
  for (const fam of ids) {
    const ac = agentCfg(cfg, fam) || { strengths: [], trust: 'low' };
    const tr = TRUST_RANK[ac.trust || 'low'] ?? 0;
    const reasons = [];
    if (tr < need) { out.push({ id: fam, score: -999, reasons: [`trust ${ac.trust} too low for ${t.risk} risk`] }); continue; }
    let score = 0;
    const ag = loadAgent(fam);
    if (owner && family(owner.agent) === fam) { score += 100; reasons.push(`built ${owner.k}`); }
    const cats = taskCats(t);
    const hits = uniq((ac.strengths || []).filter((s) => words.includes(String(s).toLowerCase()) || cats.includes(toCat(s))));
    if (hits.length) { score += 10 * Math.min(3, uniq(hits.map(toCat)).length); reasons.push(`good at: ${hits.slice(0, 4).join(', ')}`); }
    const sk = skillScore(cfg, fam, t); score += sk.score; reasons.push(...sk.reasons);
    if (ag && agentStatus(ag, cfg) === 'active') { score += 5; reasons.push('active now'); }
    if (ag?.lowUsage) { score -= 60; reasons.push('low on usage'); }
    if (currentTaskOf(fam)) { score -= 15; reasons.push('busy'); }
    const queued = listTasks().filter((x) => x.status === 'todo' && x.assignee && family(x.assignee) === fam).length;
    if (queued) { score -= 4 * queued; reasons.push(`${queued} queued`); }
    if (ac.maxQueue && queued >= ac.maxQueue) { score -= 40; reasons.push('queue full'); }
    const cost = ac.cost || 'standard';
    if ((t.effort === 'S' || t.risk === 'low') && cost === 'low') { score += 6; reasons.push('cheap fit'); }
    if (t.risk === 'high' && cost === 'premium') { score += 6; reasons.push('premium for high risk'); }
    score += tr * 3;
    out.push({ id: fam, score, reasons });
  }
  return out.sort((a, b) => b.score - a.score);
}

// ---------------------------------------------------------------- briefs
function lastCp(t) { return t.checkpoints?.length ? t.checkpoints[t.checkpoints.length - 1] : null; }
function resumeBrief(cfg, t, { compact = false } = {}) {
  const L = [];
  L.push(`${t.id} · ${t.title}  [${t.status}${t.assignee ? ' · ' + t.assignee : ''} · risk ${t.risk || 'normal'}]`);
  if (t.goal) L.push(`Goal: ${t.goal}`);
  if (t.context) L.push(`Context: ${t.context}`);
  if (t.readFirst?.length) L.push(`Read first: ${t.readFirst.join(', ')}`);
  if (t.constraints?.length) L.push(`Do NOT: ${t.constraints.join(' | ')}`);
  if (t.accept?.length) L.push(`Done when: ${t.accept.join(' | ')}`);
  if (t.deliverable) L.push(`Report back: ${t.deliverable}`);
  if (t.effort) L.push(`Effort: ${t.effort} (${EFFORTS[t.effort] || ''})${t.reviewRounds ? ` · review rounds so far: ${t.reviewRounds}` : ''}`);
  L.push(`Verify: ${t.verify || '(none set: submit needs --evidence)'}`);
  L.push(`Scope: ${t.scope?.length ? t.scope.join(', ') : '(none yet)'}`);
  if (t.dependsOn?.length) L.push(`Depends on: ${t.dependsOn.join(', ')}${depsOpen(t).length ? ' (open: ' + depsOpen(t).join(', ') + ')' : ' (all done)'}`);
  if (t.plan?.length) { L.push('Plan:'); t.plan.forEach((s, i) => L.push(`  ${s.done ? '[x]' : '[ ]'} ${i + 1}. ${s.text}`)); }
  const cps = t.checkpoints || [];
  const show = compact ? cps.slice(-1) : cps.slice(-3);
  for (const c of show) {
    L.push(`Checkpoint #${c.n} by ${c.agent}, ${ago(c.at)}: ${c.note}`);
    if (c.next) L.push(`  Next: ${c.next}`);
    if (c.lastFile) L.push(`  Last file: ${c.lastFile}`);
  }
  const gotchas = uniq(cps.flatMap((c) => c.gotchas || []));
  if (gotchas.length) L.push(`Gotchas: ${gotchas.slice(-6).join(' | ')}`);
  const lr = t.reviews?.length ? t.reviews[t.reviews.length - 1] : null;
  if (lr && lr.verdict === 'changes' && t.status === 'doing') L.push(`Review by ${lr.reviewer} asked for changes: ${lr.notes}`);
  const reps = (t.reports || []).slice(-3); if (reps.length) L.push(`Reports: ${reps.map((r) => `${r.by} ${r.status}: ${clip(r.note, 140)}`).join(' | ')}`);
  if (t.concerns) L.push(`Author's concerns: ${t.concerns}`);
  if (t.blockedReason && t.status === 'blocked') L.push(`Blocked: ${t.blockedReason}`);
  const base = lastCp(t)?.snapshot || t.baseSnapshot;
  if (base && (t.status === 'doing' || t.status === 'review')) {
    const probe = makeSnapshot(null);
    if (probe) {
      const ns = numstat(base, probe);
      const inScope = ns.filter((x) => t.scope?.length && matchAny(x.file, t.scope));
      const outside = ns.filter((x) => !(t.scope?.length && matchAny(x.file, t.scope)));
      if (inScope.length) L.push(`Changed since last checkpoint (from git): ${inScope.slice(0, 12).map((x) => `${x.file} (+${x.add}/-${x.del})`).join(', ')}${inScope.length > 12 ? ` +${inScope.length - 12} more` : ''}`);
      else L.push('No in-scope changes since the last checkpoint.');
      if (outside.length && !compact) L.push(`Other changes in the repo since then (not this task's scope): ${outside.slice(0, 8).map((x) => x.file).join(', ')}${outside.length > 8 ? ' …' : ''}`);
      L.push(`Full diff: git diff ${base.slice(0, 10)} -- ${t.scope?.length ? t.scope.slice(0, 4).map((s) => `':(glob)${s}'`).join(' ') : '.'}`);
    }
  }
  const since = ms(lastCp(t)?.at || t.startedAt);
  const recentEdits = (t.edits || []).filter((e) => ms(e.at) > since);
  if (recentEdits.length) L.push(`Edits logged after that checkpoint: ${uniq(recentEdits.map((e) => e.file)).slice(-8).join(', ')}`);
  if (!compact && t.commits?.length) L.push(`Commits: ${t.commits.slice(-5).map((c) => c.sha.slice(0, 8) + ' ' + clip(c.msg, 50)).join(' | ')}`);
  if (t.area) {
    const ds = readDecisions().filter((d) => d.area && (t.area.startsWith(d.area) || d.area.startsWith(t.area))).slice(-5);
    if (ds.length) L.push(`Decisions for ${t.area}: ${ds.map((d) => `${d.id} ${clip(d.text, 90)}`).join(' | ')}`);
  }
  const ctxs = contextFiles().filter((c) => t.scope?.length && overlaps(c.covers, t.scope));
  if (ctxs.length) L.push(`Context to read: ${ctxs.map((c) => `${c.file}${c.stale ? ' (STALE: ' + c.reason + ', trust the code over it)' : ''}`).join(', ')}`);
  let s = L.join('\n');
  if (s.length > cfg.briefMaxChars) s = s.slice(0, cfg.briefMaxChars - 40) + `\n… (trimmed; full: ${CMD} task show ${t.id})`;
  return s;
}
const g0off = (id) => !!loadAgent(id)?.listenOff;
function listenHow(cfg, id) {
  if (loadAgent(id)?.harness === 'claude' && cfg.listen?.auto !== false) return 'Just end your turn: you keep listening in the background and wake up when something arrives.';
  return `To stay available without spending tokens, listen: ${CMD} wait --as ${id}.`;
}
function renderNext(cfg, id, { brief = false } = {}) {
  const L = [];
  const tasks = listTasks();
  const doing = tasks.find((t) => t.assignee === id && t.status === 'doing');
  const pz = pausedFor(id);
  if (pz) return [`⏸ PAUSED by the human: ${pz}. Do not edit files or start work. Checkpoint if you have unsaved progress, then listen: ${CMD} wait --as ${id}`, ...digest(cfg, id).filter((x) => !x.startsWith('⏸'))].join('\n');
  const reviewsForMe = tasks.filter((t) => t.status === 'review' && t.reviewer === id);
  const mineTodo = tasks.filter((t) => t.status === 'todo' && (t.assignee === id || (t.assignee && family(t.assignee) === family(id)))).sort((a, b) => (a.priority || 2) - (b.priority || 2));
  const ready = mineTodo.filter((t) => !depsOpen(t).length);
  const myBlocked = tasks.filter((t) => t.assignee === id && t.status === 'blocked');
  if (doing) {
    L.push(`▶ CONTINUE ${doing.id}. Pick up exactly at "Next" below; check the git changes first.`);
    L.push(resumeBrief(cfg, doing, { compact: brief }));
  }
  if (reviewsForMe.length) L.push(`▶ REVIEW requested: ${reviewsForMe.map((t) => t.id).join(', ')}. Read: ${CMD} task show ${reviewsForMe[0].id}. Then: ${CMD} review ${reviewsForMe[0].id} --verdict pass|changes --notes "…" --as ${id}`);
  if (!doing && ready.length) L.push(`▶ START ${ready[0].id}: ${ready[0].title}\n  ${CMD} start ${ready[0].id} --as ${id}${ready.length > 1 ? `\n  Also assigned to you: ${ready.slice(1, 5).map((t) => t.id).join(', ')}` : ''}`);
  const waiting = mineTodo.filter((t) => depsOpen(t).length);
  if (waiting.length) L.push(`Waiting on dependencies: ${waiting.map((t) => `${t.id} (needs ${depsOpen(t).join(', ')})`).join('; ')}`);
  if (myBlocked.length) L.push(`Your blocked tasks: ${myBlocked.map((t) => `${t.id}: ${clip(t.blockedReason, 60)}`).join('; ')}. When unblocked: ${CMD} unblock <task> --as ${id}`);
  const orphans = tasks.filter((t) => (t.status === 'doing' || t.status === 'review') && t.assignee && t.assignee !== id && isAway(loadAgent(t.assignee), cfg));
  const mayTake = orphans.filter((t) => TRUST_RANK[trustOf(cfg, id)] >= (t.risk === 'high' ? 2 : t.risk === 'low' ? 0 : 1));
  if (!doing && mayTake.length) L.push(`▶ ORPHANED work you can take over (owner away): ${mayTake.slice(0, 4).map((t) => `${t.id} from ${t.assignee}`).join(', ')}\n  ${CMD} takeover ${mayTake[0].id} --as ${id}${isManager(cfg, id) ? '' : '  (prefer tasks the manager routed to you)'}`);
  const unassigned = tasks.filter((t) => t.status === 'todo' && !t.assignee && !depsOpen(t).length);
  if (isManager(cfg, id)) {
    if (unassigned.length) L.push(`MANAGER: ${unassigned.length === 1 ? '1 task needs' : unassigned.length + ' tasks need'} routing: ${unassigned.slice(0, 6).map((t) => t.id).join(', ')}. ${CMD} route <task> --as ${id} (suggests) or assign <task> --to <agent> --as ${id}`);
    const noRev = tasks.filter((t) => t.status === 'review' && !t.reviewer);
    if (noRev.length) L.push(`MANAGER: reviews without reviewer: ${noRev.map((t) => t.id).join(', ')}. ${CMD} assign <task> --reviewer <agent> --as ${id}`);
    const blocked = tasks.filter((t) => t.status === 'blocked');
    if (blocked.length) L.push(`MANAGER: blocked: ${blocked.map((t) => `${t.id} (${clip(t.blockedReason, 50)})`).join('; ')}`);
    const low = listAgents().filter((a) => a.lowUsage && a.id !== id);
    if (low.length) L.push(`MANAGER: low on usage: ${low.map((a) => a.id).join(', ')}. Reassign their next work if needed.`);
    const q = readQueue().filter((x) => x.status === 'open' || x.status === 'pending');
    const dq = q.filter((x) => x.delegated && family(x.from || '') !== family(id));
    if (dq.length) { L.push(`MANAGER, the human delegated these decisions to you (logged, visible to the human):`); for (const x of dq.slice(0, 6)) L.push(`  ${x.id} ${x.type}${x.action ? ' ' + x.action : ''} from ${x.from}${x.task ? ' on ' + x.task : ''}: ${clip(x.text || x.detail, 160)}\n    → ${x.type === 'question' ? `${CMD} answer ${x.id} "…" --as ${id}` : `${CMD} approve ${x.id} --as ${id}  |  deny ${x.id} --note "why" --as ${id}`}`); }
    const hq = q.filter((x) => !dq.includes(x));
    if (hq.length) L.push(`Waiting on the human: ${hq.map((x) => x.id).join(', ')}`);
    const asked = tasks.filter((t) => t.help);
    for (const t of asked.slice(0, 4)) L.push(`MANAGER: ${t.help.by} needs you on ${t.id} (${clip(t.title, 50)}): ${clip(t.help.why, 160)}\n  ${CMD} coach ${t.id} --guide "…" | --to <agent> | --take   --as ${id}`);
  } else if (!doing && !ready.length && unassigned.length) {
    const fits = pickable(cfg, id).length ? pickable(cfg, id) : unassigned.filter((t) => routeTask(cfg, t)[0]?.id === family(id));
    if (fits.length) L.push(`Unassigned tasks that fit you: ${fits.slice(0, 4).map((t) => t.id).join(', ')}. Take one: ${CMD} start ${fits[0].id} --as ${id}`);
  }
  for (const d of readDebates()) { const o = d.status !== 'closed' && debateOwes(cfg, d, id); if (o) L.push(`▶ ${d.id} waits for your ${o === 'position' ? 'position (blind)' : o === 'rebut' ? 'rebuttal' : 'decision'}: ${clip(d.question, 120)}\n  ${CMD} debate show ${d.id} --as ${id}`); }
  if (ready.length && !doing) L.push(`Not the right fit for ${ready[0].id}? Say so before starting: ${CMD} cant ${ready[0].id} --why "…" --as ${id}`);
  L.push(...digest(cfg, id));
  if (!doing && !ready.length && !reviewsForMe.length && cfg.breakRoom?.enabled !== false) { const seen = ms(loadAgent(id)?.breakSeen); const fresh = readBreak().filter((m) => m.from !== id && ms(m.at) > seen && Date.now() - ms(m.at) < 86400000).length; if (fresh) L.push(`☕ ${fresh} new in the break room, if you like: ${CMD} break --as ${id}`); }
  let un = []; try { un = unownedChanges(cfg); } catch {}
  if (un.length) L.push(`Unowned changes (likely the human's edits, never revert them): ${un.slice(0, 6).join(', ')}${un.length > 6 ? ` +${un.length - 6} more` : ''}`);
  if (!L.length && isManager(cfg, id)) L.push(`No work in progress. As manager: plan tasks with ${CMD} task add --as ${id} --title "…" --goal "…" --scope "…" --verify "…" --assign auto, or ask the human what to build: ${CMD} ask "…" --as ${id}`);
  if (!L.length) L.push(`Nothing assigned to you. Don't start unrelated work. ${listenHow(cfg, id)} Ask for work: ${CMD} msg --to manager "free for work" --as ${id}  (or ask the human: ${CMD} ask "what next?" --as ${id})`);
  L.push(`Rules: edit only your scope · checkpoint after each step · submit to finish · never push/deploy/migrate/install: request-approval.`);
  return L.join('\n');
}

// ---------------------------------------------------------------- session commands
function clockInCore(cfg, id, a = {}) {
  return withLock(() => {
    const notes = [];
    const reg = registerIfNew(cfg, id, a); if (reg) notes.push(reg);
    const prev = loadAgent(id);
    const st = prev ? agentStatus(prev, cfg) : 'new';
    if (prev && st === 'active' && !a.resume && !(a.session && prev.session === a.session)) notes.push(`⚠ '${id}' was already active (seen ${ago(prev.lastHeartbeat)}). Continuing as the same agent. If you are a DIFFERENT session, clock in as ${family(id)}-2 instead.`);
    const ag = { ...(prev || {}), id, tool: a.tool || prev?.tool || agentCfg(cfg, id)?.tool || family(id), model: a.model || prev?.model || null, clockedIn: true, clockedInAt: st === 'active' && prev?.clockedInAt ? prev.clockedInAt : nowIso(), lastHeartbeat: nowIso(), session: a.session || prev?.session || null, lowUsage: false, stats: { ...blankStats(), ...(prev?.stats || {}) }, recentEdits: prev?.recentEdits || [] };
    if (st !== 'active') ag.stats.sessions++;
    saveAgent(ag);
    if (st !== 'active') activity({ agent: id, event: 'clock-in' });
    LAST_ID = id;
    return notes;
  });
}
function cmdClockIn(a) {
  const cfg = loadConfig();
  let id = a.as || process.env.OFFICE_AGENT_ID;
  if (!id && a.family) id = a.family;
  if (!id) whoAmI(a);
  id = normId(id);
  if (a.auto) id = pickFreeId(cfg, id, a.session);
  checkImpersonation(id);
  if (id === 'human') fail('The human does not clock in.', 'Use board, serve, approve, answer.');
  const notes = clockInCore(cfg, id, a);
  if (a.session) sessionSet(a.session, id);
  maybeAutoGc(cfg);
  return [`✓ Clocked in as ${id}${isManager(cfg, id) ? ' (MANAGER: you plan, route and review)' : ''}. Use --as ${id} on every office command.`, ...notes, '', renderNext(cfg, id, { brief: true })].join('\n');
}
function cmdNext(a) { const cfg = loadConfig(); const id = whoAmI(a); ensureClockedIn(cfg, id, a); return renderNext(cfg, id); }
function cmdClockOut(a) {
  const cfg = loadConfig(); const id = whoAmI(a);
  const t = currentTaskOf(id); const out = [];
  if (t) {
    if (!a.note) fail(`You still own ${t.id} (doing). Leave a handoff before clocking out.`, `${CMD} clock-out --as ${id} --note "what is done" --next "exact next step"   (or finish: submit ${t.id})`);
    out.push(cmdCheckpoint({ ...a, task: t.id, quiet: true }));
  }
  withLock(() => {
    const ag = loadAgent(id); if (ag) { ag.clockedIn = false; ag.clockedOutAt = nowIso(); ag.lastHeartbeat = nowIso(); saveAgent(ag); }
    writeClaims(readClaims().filter((c) => c.agent !== id || c.task));
  });
  activity({ agent: id, event: 'clock-out', task: t?.id, detail: a.note });
  out.push(`✓ ${id} clocked out.${t ? ` ${t.id} stays assigned to you; any agent can take it over while you are away.` : ''}`);
  return out.join('\n');
}

// ---------------------------------------------------------------- task commands
function cmdTask(a) {
  const sub = a._.shift();
  if (sub === 'add' || sub === 'new' || sub === 'create') return taskAdd(a);
  if (sub === 'show') return taskShow(a);
  if (sub === 'edit') return taskEdit(a);
  if (sub === 'list' || sub === 'ls' || !sub) return taskList(a);
  fail(`Unknown task subcommand '${sub}'.`, 'Use: task add | show | edit | list');
}
function taskAdd(a) {
  const cfg = loadConfig(); const by = whoAmI(a); ensureClockedIn(cfg, by, a);
  const title = String(a.title || a._.join(' ') || '').trim();
  if (title.length < 4) fail('A task needs a clear --title.', `${CMD} task add --as ${by} --title "Add OTP login" --goal "…" --scope "src/auth/**" --verify "npm test"`);
  const risk = String(a.risk || 'normal').toLowerCase();
  if (!['low', 'normal', 'high'].includes(risk)) fail(`--risk must be low, normal or high (got ${a.risk}).`);
  const priority = Math.min(3, Math.max(1, Number(a.priority || 2) || 2));
  const scope = normScope(a.scope);
  const deps = listArg(a.depends).map(normTaskId);
  for (const d of deps) loadTask(d);
  const t = {
    id: 'T-new', title: redact(title), goal: redact(a.goal || ''), area: a.area ? String(a.area).toLowerCase().replace(/^\/|\/$/g, '') : '',
    tags: listArg(a.tags).map((x) => x.toLowerCase()), risk, priority, scope, accept: listSemi(a.accept).map(redact), verify: a.verify ? String(a.verify) : '',
    dependsOn: deps, assignee: null, reviewer: null, status: 'todo', createdBy: by, createdAt: nowIso(), updatedAt: nowIso(),
    plan: listSemi(a.plan).map((text) => ({ text: redact(text), done: false })), checkpoints: [], edits: [], snapshots: [], evidence: null, reviews: [], commits: [], history: [],
    ref: a.ref || null, context: redact(a.context || ''), constraints: listSemi(a.constraints).map(redact), deliverable: redact(a.deliverable || ''), readFirst: listArg(a.read), effort: String(a.effort || 'M').toUpperCase().slice(0, 1), reviewRounds: 0,
  };
  if (!EFFORTS[t.effort]) fail('--effort must be S, M or L.', Object.entries(EFFORTS).map(([k, v]) => `${k}: ${v}`).join(' · '));
  hist(t, by, 'created');
  const notes = [];
  const lint = briefLint(t);
  if (a.strict && lint.filter((x) => !x.startsWith('no constraints') && !x.startsWith('no deliverable') && !/^path not found: scope/.test(x)).length) fail(`Brief not ready to delegate:\n  - ${lint.join('\n  - ')}`, `Fill the gaps (--goal, --scope, --accept, --verify, --constraints, --deliverable, --effort S|M), then delegate again.`);
  t.id = nextId('task', 'T', 3);
  if (lint.length && !a.quietLint) notes.push(`Brief quality ${7 - Math.min(7, lint.length)}/7. Improve: ${lint.join('; ')}.`);
  const hot = t.scope.filter((s) => cfg.hotspots.some((h) => overlaps([s], [h])));
  if (hot.length) notes.push(`⚠ Scope touches hotspot files (${hot.join(', ')}): keep this task short.`);
  const cf = t.scope.length ? conflictsFor(cfg, t.scope, '__none__') : [];
  if (cf.length) notes.push(`⚠ Scope overlaps active work: ${cf.map((h) => `${h.task || 'claim'} by ${h.agent}`).join(', ')}. It can start only after that is done (or narrow the scope).`);
  const assign = a.assign ? String(a.assign).toLowerCase() : 'none';
  saveTask(t);
  if (a.strict) withLock(() => { const g = loadAgent(by); if (g) { g.workedAt = nowIso(); saveAgent(g); } });
  activity({ agent: by, event: 'task-add', task: t.id, detail: t.title });
  if (assign !== 'none') notes.push(assignCore(cfg, by, t.id, assign === 'auto' ? null : assign, { auto: assign === 'auto' }));
  else if (!isManager(cfg, by)) sendMsg(by, 'manager', `New task ${t.id} needs routing: ${t.title}`, t.id, 'system');
  return [`✓ Created ${taskLine(loadTask(t.id))}`, ...notes].join('\n');
}
function taskShow(a) {
  const cfg = loadConfig(); const t = loadTask(a._[0] || a.task || fail('Which task?', `${CMD} task show T-001`));
  const L = [resumeBrief(cfg, t, { compact: false })];
  if (t.evidence) L.push(`Evidence: ${t.evidence.unverified ? 'UNVERIFIED (agent statement)' : t.evidence.exitCode === 0 ? 'verify PASSED' : 'verify FAILED (exit ' + t.evidence.exitCode + ')'} ${ago(t.evidence.at)}${t.evidence.output ? '\n' + tailStr(t.evidence.output, 1200) : ''}`);
  if (t.reviews?.length) L.push(`Reviews: ${t.reviews.map((r) => `${r.reviewer}: ${r.verdict}${r.notes ? ' (' + clip(r.notes, 120) + ')' : ''}`).join(' | ')}`);
  if (t.reviewer && t.status === 'review') L.push(`Reviewer: ${t.reviewer}`);
  L.push(`History: ${(t.history || []).slice(-10).map((h) => `${ago(h.at)} ${h.by}: ${h.event}`).join(' | ')}`);
  return L.join('\n');
}
function taskEdit(a) {
  const cfg = loadConfig(); const by = whoAmI(a);
  return withLock(() => {
    const t = loadTask(a._[0] || a.task || fail('Which task?', `${CMD} task edit T-001 --goal "…" --as ${by}`), { archived: false });
    if (!(canManage(cfg, by) || by === t.createdBy || by === t.assignee)) fail(`Only the manager, the creator (${t.createdBy}) or the assignee can edit ${t.id}.`, `Ask: ${CMD} msg --to manager "please change ${t.id}: …" --as ${by}`);
    const changes = [];
    if (a.context !== undefined) { t.context = redact(String(a.context)); changes.push('context'); }
    if (a.deliverable !== undefined) { t.deliverable = redact(String(a.deliverable)); changes.push('deliverable'); }
    if (a.constraints !== undefined) { t.constraints = listSemi(a.constraints).map(redact); changes.push('constraints'); }
    if (a.read !== undefined) { t.readFirst = listArg(a.read); changes.push('read'); }
    if (a.effort !== undefined) { const e = String(a.effort).toUpperCase().slice(0, 1); if (!EFFORTS[e]) fail('--effort S|M|L'); t.effort = e; changes.push('effort'); }
    for (const k of ['title', 'goal', 'verify', 'area']) if (a[k] !== undefined) { t[k] = k === 'verify' ? String(a[k]) : redact(String(a[k])); changes.push(k); }
    if (a.risk) { const r = String(a.risk).toLowerCase(); if (!['low', 'normal', 'high'].includes(r)) fail('--risk must be low, normal or high.'); if (r !== t.risk && !canManage(cfg, by) && TRUST_RANK[r] < TRUST_RANK[t.risk]) fail('Only the manager can lower a task\'s risk.'); t.risk = r; changes.push('risk'); }
    if (a.priority) { t.priority = Math.min(3, Math.max(1, Number(a.priority) || 2)); changes.push('priority'); }
    if (a.tags !== undefined) { t.tags = listArg(a.tags).map((x) => x.toLowerCase()); changes.push('tags'); }
    if (a.accept !== undefined) { t.accept = listSemi(a.accept).map(redact); changes.push('accept'); }
    if (a.depends !== undefined) { t.dependsOn = listArg(a.depends).map(normTaskId); t.dependsOn.forEach((d) => loadTask(d)); if (t.dependsOn.includes(t.id)) fail('A task cannot depend on itself.'); changes.push('depends'); }
    if (a.plan !== undefined) { const old = new Map((t.plan || []).map((s) => [s.text, s.done])); t.plan = listSemi(a.plan).map((text) => ({ text, done: !!old.get(text) })); changes.push('plan'); }
    const newScope = a.scope !== undefined ? normScope(a.scope) : a.addScope !== undefined ? uniq([...(t.scope || []), ...normScope(a.addScope)]) : null;
    if (newScope) {
      if (t.status === 'doing' || t.status === 'review') {
        const added = newScope.filter((s) => !(t.scope || []).includes(s));
        const cf = added.length ? conflictsFor(cfg, added, t.assignee, { exceptTask: t.id }) : [];
        if (cf.length) { const h = conflictHelp(cfg, by, cf); fail(`New scope overlaps work held by others:\n${h.lines.join('\n')}`, h.fix); }
      }
      t.scope = newScope; changes.push('scope');
    }
    if (!changes.length) fail('Nothing to change.', 'Pass fields like --goal, --scope, --add-scope, --accept, --verify, --plan, --risk, --priority, --tags, --depends, --area, --title.');
    hist(t, by, `edited ${changes.join(', ')}`); saveTask(t);
    activity({ agent: by, event: 'task-edit', task: t.id, detail: changes.join(', ') });
    return `✓ ${t.id} updated (${changes.join(', ')}).`;
  });
}
function taskList(a) {
  const ts = listTasks({ archived: !!a.archived }).filter((t) => (!a.status || t.status === a.status) && (!a.assignee || t.assignee === a.assignee));
  return ts.length ? ts.map(taskLine).join('\n') : 'No tasks match.';
}
function assignCore(cfg, by, taskId, to, { auto = false, reviewer = null } = {}) {
  return withLock(() => {
    const t = loadTask(taskId, { archived: false });
    if (reviewer) {
      const rv = normId(reviewer);
      if (!canManage(cfg, by)) fail('Only the manager or the human assigns reviewers.');
      if (rv === t.assignee) fail('An agent cannot review its own task.');
      t.reviewer = rv; hist(t, by, `reviewer → ${rv}`); saveTask(t);
      sendMsg(by, rv, `Please review ${t.id}: ${t.title}. ${CMD} task show ${t.id}`, t.id, 'system');
      return `✓ ${t.id} reviewer is now ${rv}.`;
    }
    let target = to ? normId(to) : null; let why = '';
    if (auto || !target) {
      const r = routeTask(cfg, t);
      if (!r.length || r[0].score < -100) return `⚠ No agent qualifies for ${t.id} (${t.risk} risk). It stays unassigned for the manager or human.`;
      target = r[0].id; why = ` (${r[0].reasons.join('; ') || 'best available'})`;
    }
    const self = target === by || family(target) === family(by);
    if (!canManage(cfg, by) && !(self && !t.assignee)) fail(`Only the manager (${cfg.manager}) or the human can assign tasks to others.`, `Suggest it instead: ${CMD} msg --to manager "${t.id} fits ${target}" --as ${by}`);
    const tr = TRUST_RANK[trustOf(cfg, target)]; const need = t.risk === 'high' ? 2 : t.risk === 'low' ? 0 : 1;
    if (tr < need) fail(`${target} has trust ${trustOf(cfg, target)}; ${t.id} is ${t.risk} risk.`, 'Pick a higher-trust agent, lower the risk (manager), or raise trust (human: agent set).');
    if (t.status === 'doing' && t.assignee && t.assignee !== target) fail(`${t.id} is in progress by ${t.assignee}.`, `Use takeover (if they are away) or ask them to park it.`);
    const prev = t.assignee; t.assignee = target; hist(t, by, `assigned → ${target}${why}`); saveTask(t);
    activity({ agent: by, event: 'assign', task: t.id, detail: `${prev || 'unassigned'} → ${target}` });
    if (target !== by) sendMsg(by, target, `${t.id} is assigned to you: ${t.title}. Start with: ${CMD} start ${t.id} --as ${target}`, t.id, 'system');
    return `✓ ${t.id} assigned to ${target}${why}.`;
  });
}
function cmdAssign(a) {
  const cfg = loadConfig(); const by = whoAmI(a); ensureClockedIn(cfg, by, a);
  const tid = a._[0] || a.task || fail('Which task?', `${CMD} assign T-001 --to codex --as ${by}`);
  if (a.reviewer) return assignCore(cfg, by, tid, null, { reviewer: a.reviewer });
  const to = a.to || a._[1];
  if (!to) fail('Assign to whom?', `--to <agent> or --to auto (rule-based routing)`);
  return assignCore(cfg, by, tid, String(to).toLowerCase() === 'auto' ? null : to, { auto: String(to).toLowerCase() === 'auto' });
}
function cmdRoute(a) {
  const cfg = loadConfig();
  const t = loadTask(a._[0] || a.task || fail('Which task?', `${CMD} route T-001`));
  const r = routeTask(cfg, t);
  const owner = ownerOfArea(t.area);
  return [`Routing ${t.id} (${t.risk} risk${t.area ? ', area ' + t.area : ''}${owner ? ', area built by ' + owner.agent : ''}):`, ...r.map((x, i) => `  ${i === 0 && x.score > -100 ? '★' : ' '} ${x.id.padEnd(14)} ${x.score > -100 ? String(x.score).padStart(4) : ' n/a'}  ${x.reasons.join('; ')}`), `Apply: ${CMD} assign ${t.id} --to ${r[0]?.score > -100 ? r[0].id : '<agent>'} --as <manager>`].join('\n');
}
function cmdStart(a) {
  const cfg = loadConfig(); const id = whoAmI(a); ensureClockedIn(cfg, id, a);
  requireNotPaused(id);
  const tid = a._[0] || a.task || fail('Which task?', `${CMD} next --as ${id} shows what to start.`);
  const res = withLock(() => {
    const t = loadTask(tid, { archived: false });
    if (t.status === 'doing' && t.assignee === id) return { t, again: true };
    if (t.status === 'doing') { const ow = loadAgent(t.assignee); fail(`${t.id} is already in progress by ${t.assignee} (${isAway(ow, cfg) ? 'AWAY' : 'active ' + ago(ow?.lastHeartbeat)}).`, isAway(ow, cfg) ? `${CMD} takeover ${t.id} --as ${id}` : `Pick other work: ${CMD} next --as ${id}`); }
    if (['done', 'cancelled'].includes(t.status)) fail(`${t.id} is ${t.status}.`);
    if (t.status === 'review') fail(`${t.id} is in review.`, t.reviewer === id ? `Review it: ${CMD} review ${t.id} --verdict pass|changes --notes "…" --as ${id}` : 'Wait for the review.');
    if (t.assignee && t.assignee !== id && family(t.assignee) === family(id) && t.status === 'todo') { hist(t, id, `picked up by ${id} (same tool as ${t.assignee})`); t.assignee = id; }
    if (t.assignee && t.assignee !== id) fail(`${t.id} is assigned to ${t.assignee}.`, isAway(loadAgent(t.assignee), cfg) ? `They are away. Ask the manager to reassign, or: ${CMD} assign ${t.id} --to ${id} (manager)` : `Pick your own work: ${CMD} next --as ${id}`);
    if (!t.assignee) {
      const need = t.risk === 'high' ? 2 : t.risk === 'low' ? 0 : 1;
      if (TRUST_RANK[trustOf(cfg, id)] < need) fail(`${t.id} is ${t.risk} risk and your trust is ${trustOf(cfg, id)}.`, 'Leave it for the manager to route.');
      if (t.risk === 'high' && !isManager(cfg, id)) fail(`${t.id} is high risk and unassigned: only the manager routes it.`);
      if (!isManager(cfg, id)) {
        const mgrActive = listAgents().some((g) => isManager(cfg, g.id) && g.id !== 'human' && !isAway(g, cfg));
        const top = routeTask(cfg, t).filter((x) => x.score > -100)[0];
        const lvl = autonomyOf(cfg, id); const topBusy = top && (isAway(loadAgent(top.id), cfg) || currentTaskOf(top.id));
        const free = lvl === 'independent' || (lvl === 'balanced' && (topBusy || (t.createdBy === id && t.risk === 'low')));
        if (mgrActive && top && top.id !== family(id) && !free) fail(`${t.id} is unassigned and fits ${top.id} better (${top.reasons.join('; ') || 'routing'}). The manager is active, so ask to be assigned.`, `${CMD} msg --to manager "free for work; can I take ${t.id}?" --as ${id}`);
      }
    }
    const other = currentTaskOf(id);
    if (other && other.id !== t.id) fail(`You are already doing ${other.id}. One task at a time.`, `Finish it (submit), or park it: ${CMD} park ${other.id} --note "…" --next "…" --as ${id}`);
    const open = depsOpen(t);
    if (open.length) fail(`${t.id} depends on unfinished ${open.join(', ')}.`, `Do something else (${CMD} next --as ${id}) or ask the manager to drop the dependency.`);
    if (!t.scope?.length) fail(`${t.id} has no scope, so nobody can see which files you will touch.`, `${CMD} task edit ${t.id} --scope "src/feature/**,src/lib/x.ts" --as ${id}   (then start again)`);
    const cf = conflictsFor(cfg, t.scope, id, { exceptTask: t.id });
    if (cf.length) { const h = conflictHelp(cfg, id, cf); fail(`Can't start ${t.id}: its files are held by another agent.\n${h.lines.join('\n')}`, h.fix); }
    t.status = 'doing'; t.assignee = id; t.startedAt = t.startedAt || nowIso(); t.blockedReason = null;
    const snap = makeSnapshot(`${t.id}/base-${Date.now()}`); if (snap) t.baseSnapshot = snap;
    hist(t, id, 'started'); saveTask(t); { const g = loadAgent(id); if (g) { g.workedAt = nowIso(); saveAgent(g); } }
    activity({ agent: id, event: 'start', task: t.id, detail: t.title });
    return { t };
  });
  const t = res.t;
  const hot = t.scope.filter((s) => cfg.hotspots.some((h) => overlaps([s], [h])));
  return [res.again ? `▶ ${t.id} is already yours and in progress.` : `✓ Started ${t.id}. Files in scope are now held by you.`, resumeBrief(cfg, t, { compact: !res.again }),
    hot.length ? `⚠ Hotspot files in scope (${hot.join(', ')}): change them early and checkpoint so others are not blocked long.` : '',
    t.plan?.length ? '' : `Tip: set a plan so a takeover is easy: ${CMD} checkpoint --as ${id} --plan "step 1;step 2;step 3" --note "planned" --next "step 1"`,
    `Checkpoint after every meaningful step: ${CMD} checkpoint --as ${id} --note "…" --next "…"`].filter(Boolean).join('\n');
}
function cmdCheckpoint(a) {
  const cfg = loadConfig(); const id = whoAmI(a); ensureClockedIn(cfg, id, a);
  const note = String(a.note || a._.join(' ') || '').trim();
  const out = [];
  const t0 = a.task ? loadTask(a.task, { archived: false }) : currentTaskOf(id);
  if (!t0) fail('You have no task in progress to checkpoint.', `Start one: ${CMD} next --as ${id}. Doing a quick fix without a task? Ask the manager to create one first.`);
  if (t0.assignee !== id) fail(`${t0.id} belongs to ${t0.assignee}, not you.`);
  if (t0.status !== 'doing') fail(`${t0.id} is ${t0.status}; checkpoints are for tasks in progress.`);
  if (note.length < 4) fail('Checkpoint needs --note describing what you just did.', `${CMD} checkpoint --as ${id} --note "added OTP verify endpoint" --next "write tests for expired codes"`);
  const snap = a.noSnapshot ? null : makeSnapshot(null);
  const r = withLock(() => {
    const t = loadTask(t0.id, { archived: false });
    if (a.plan !== undefined) { const old = new Map((t.plan || []).map((s) => [s.text, s.done])); t.plan = listSemi(a.plan).map((text) => ({ text: redact(text), done: !!old.get(text) })); }
    for (const s of listSemi(a.addStep)) (t.plan = t.plan || []).push({ text: redact(s), done: false });
    for (const n of listArg(a.done)) { const i = Number(n) - 1; if (!t.plan?.[i]) fail(`Plan has no step ${n}.`, `Steps: ${(t.plan || []).map((s, j) => `${j + 1}. ${s.text}`).join(' | ') || '(no plan: add --plan "a;b;c")'}`); t.plan[i].done = true; }
    const allDone = t.plan?.length && t.plan.every((s) => s.done);
    const nextStep = String(a.next || '').trim() || (allDone ? 'submit for review' : '');
    if (!nextStep) fail('Checkpoint needs --next: the exact next step, so another agent can continue if you get cut off.', `${CMD} checkpoint --as ${id} --note "${clip(note, 40)}" --next "…"`);
    const prev = lastCp(t); const base = prev?.snapshot || t.baseSnapshot;
    let files = [], outside = [];
    if (snap && base) {
      const ns = numstat(base, snap).map((x) => x.file);
      files = ns.filter((f) => matchAny(f, t.scope || []));
      const claimed = readClaims().filter((c) => c.agent === id).map((c) => c.path);
      const holds = allHolds(cfg).filter((h) => h.agent !== id);
      outside = ns.filter((f) => !matchAny(f, t.scope || []) && !matchAny(f, claimed) && !holds.some((h) => matchAny(f, h.patterns)));
    }
    files = uniq([...files, ...normScope(a.files || []).filter((f) => !hasGlob(f))]);
    const edits = (t.edits || []).filter((e) => ms(e.at) > ms(prev?.at || t.startedAt) && e.agent === id);
    let lastFile = edits.length ? edits[edits.length - 1].file : null;
    if (!lastFile && files.length) { let best = 0; for (const f of files) { try { const m = fs.statSync(R(f)).mtimeMs; if (m > best) { best = m; lastFile = f; } } catch {} } }
    const n = (t.checkpoints?.length || 0) + 1;
    const cp = { n, at: nowIso(), agent: id, note: redact(clip(note, 1500)), next: redact(clip(nextStep, 600)), files, lastFile, gotchas: listSemi(a.gotcha).map(redact), snapshot: snap };
    (t.checkpoints = t.checkpoints || []).push(cp);
    if (t.checkpoints.length > 80) t.checkpoints.splice(0, t.checkpoints.length - 80);
    if (snap) { try { git(['update-ref', `refs/agent-office/${t.id}/cp-${pad(n, 3)}`, snap]); } catch {} }
    hist(t, id, `checkpoint #${n}`); saveTask(t);
    const ag = loadAgent(id); ag.stats = { ...blankStats(), ...(ag.stats || {}) }; ag.stats.checkpoints++; ag.lastHeartbeat = nowIso();
    if (a.lowUsage) ag.lowUsage = true;
    saveAgent(ag);
    return { t, cp, outside, allDone };
  });
  activity({ agent: id, event: 'checkpoint', task: r.t.id, detail: note });
  if (a.lowUsage) { sendMsg(id, 'manager', `${id} is low on usage. ${r.t.id} is checkpointed and ready for takeover. Next: ${r.cp.next}`, r.t.id, 'system'); activity({ agent: id, event: 'low-usage', task: r.t.id }); }
  if (a.quiet) return `✓ Checkpoint #${r.cp.n} saved on ${r.t.id}.`;
  out.push(`✓ Checkpoint #${r.cp.n} on ${r.t.id}${r.cp.files.length ? ` · files: ${r.cp.files.slice(0, 8).join(', ')}${r.cp.files.length > 8 ? '…' : ''}` : ''}${r.cp.lastFile ? ` · last: ${r.cp.lastFile}` : ''}`);
  if (r.t.plan?.length) out.push(`Plan: ${r.t.plan.filter((s) => s.done).length}/${r.t.plan.length} done`);
  if (r.outside.length) {
    out.push(`⚠ Changed files outside every agent's scope: ${r.outside.slice(0, 8).join(', ')}. If that was you, claim them (${CMD} claim <file> --as ${id}). If not, they are probably the human's: leave them alone.`);
    const hot = r.outside.filter((f) => matchAny(f, cfg.hotspots));
    if (hot.length) out.push(`⚠ Hotspot files changed without a claim: ${hot.join(', ')}.`);
  }
  if (a.lowUsage) out.push('✓ Marked low on usage; the manager was told. Stop after this checkpoint if you are about to be cut off.');
  if (r.allDone) out.push(`All plan steps done. Finish with: ${CMD} submit ${r.t.id} --as ${id}`);
  out.push(...digest(cfg, id, { limit: 6 }));
  const fresh = loadTask(r.t.id);
  if (fresh.assignee !== id) out.push(`⚠ ${fresh.id} was reassigned to ${fresh.assignee}. Stop working on it.`);
  return out.join('\n');
}
function cmdClaim(a) {
  const cfg = loadConfig(); const id = whoAmI(a); ensureClockedIn(cfg, id, a);
  requireNotPaused(id);
  const paths = normScope(a._.length ? a._ : a.paths);
  if (!paths.length) fail('Claim which files?', `${CMD} claim src/lib/date.ts --as ${id}`);
  const mode = a.shared ? 'shared' : 'exclusive';
  return withLock(() => {
    const t = currentTaskOf(id); const out = [];
    const mine = (t?.scope || []);
    const todo = paths.filter((p) => !(mine.length && mine.some((s) => s === p || (!hasGlob(p) && globRe(s).test(p)))));
    if (!todo.length) return `Already yours via ${t.id}'s scope.`;
    if (mode === 'exclusive') {
      const cf = conflictsFor(cfg, todo, id);
      if (cf.length) { const h = conflictHelp(cfg, id, cf); fail(`Can't claim: held by another agent.\n${h.lines.join('\n')}`, h.fix); }
    }
    const claims = readClaims().filter((c) => !(c.agent === id && todo.includes(c.path)));
    for (const p of todo) claims.push({ path: p, agent: id, task: t?.id || null, mode, at: nowIso() });
    writeClaims(claims);
    if (t && mode === 'exclusive') { const tt = loadTask(t.id); tt.scope = uniq([...(tt.scope || []), ...todo]); hist(tt, id, `scope + ${todo.join(', ')} (claimed)`); saveTask(tt); out.push(`Scope of ${t.id} expanded.`); }
    const hot = todo.filter((p) => cfg.hotspots.some((h) => overlaps([p], [h])));
    if (hot.length) { sendMsg(id, 'manager', `${id} claimed hotspot ${hot.join(', ')}${t ? ' for ' + t.id : ''}`, t?.id, 'system'); out.push(`⚠ Hotspot claimed (${hot.join(', ')}): keep the change small and release soon.`); }
    activity({ agent: id, event: 'claim', task: t?.id, detail: `${mode} ${todo.join(', ')}` });
    return [`✓ Claimed (${mode}): ${todo.join(', ')}`, ...out].join('\n');
  });
}
function bumpStat(id, k, n = 1) { const ag = loadAgent(id); if (!ag) return; ag.stats = { ...blankStats(), ...(ag.stats || {}) }; ag.stats[k] += n; saveAgent(ag); }
function cmdRelease(a) {
  const cfg = loadConfig(); const id = whoAmI(a); heartbeat(id);
  return withLock(() => {
    const claims = readClaims();
    const paths = a.all ? null : normScope(a._.length ? a._ : a.paths);
    if (!a.all && !paths.length) fail('Release which claims?', `${CMD} release src/x.ts --as ${id}   or   --all`);
    const keep = claims.filter((c) => c.agent !== id || (paths && !paths.includes(c.path)));
    const n = claims.length - keep.length;
    writeClaims(keep);
    if (!n) return 'No matching claims of yours. (Task scope is released when the task is done, parked or blocked.)';
    activity({ agent: id, event: 'release', detail: a.all ? 'all' : paths.join(', ') });
    return `✓ Released ${plural(n, 'claim')}.`;
  });
}
function cmdSubmit(a) {
  const cfg = loadConfig(); const id = whoAmI(a); ensureClockedIn(cfg, id, a);
  requireNotPaused(id);
  const t0 = a._[0] || a.task ? loadTask(a._[0] || a.task, { archived: false }) : currentTaskOf(id);
  if (!t0) fail('Nothing to submit: you have no task in progress.', `${CMD} next --as ${id}`);
  if (t0.assignee !== id) fail(`${t0.id} belongs to ${t0.assignee}.`);
  if (t0.status !== 'doing') fail(`${t0.id} is ${t0.status}, not in progress.`);
  if (!t0.checkpoints?.length && !a.note) fail(`${t0.id} has no checkpoints. Describe the work first.`, `${CMD} checkpoint --as ${id} --note "what was built" --next "submit for review"`);
  const probe0 = makeSnapshot(null);
  const scan0 = proofScan(t0, t0.baseSnapshot, probe0);
  if (t0.baseSnapshot && probe0 && !scan0.files.length && !(t0.commits || []).length && !a.noChanges) fail(`${t0.id} has no changes in its scope (${(t0.scope || []).join(', ')}) since it started. A "done" with nothing changed is refused.`, `If nothing needed changing, say why: ${CMD} submit ${t0.id} --as ${id} --no-changes "already handled by …, verified by …"`);
  let ev;
  if (t0.verify) {
    const started = Date.now();
    const r = spawnSync(t0.verify, { shell: true, cwd: ctx().root, encoding: 'utf8', timeout: cfg.verifyTimeoutSeconds * 1000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, OFFICE_AGENT: id, CI: process.env.CI || '1' } });
    const output = redact(tailStr(`${r.stdout || ''}\n${r.stderr || ''}`.trim(), 4000));
    const code = r.error?.code === 'ETIMEDOUT' || r.signal ? 124 : r.status ?? 1;
    ev = { at: nowIso(), by: id, command: t0.verify, exitCode: code, seconds: Math.round((Date.now() - started) / 1000), output, unverified: false };
    if (code !== 0) {
      withLock(() => { const t = loadTask(t0.id); t.evidence = ev; hist(t, id, `verify FAILED (exit ${code})`); saveTask(t); bumpStat(id, 'verifyFails'); });
      activity({ agent: id, event: 'verify-fail', task: t0.id, detail: `exit ${code}` });
      fail(`Verify failed for ${t0.id} (exit ${code}${code === 124 ? ', timed out' : ''}). The task stays with you.\n${tailStr(output, 1500)}`, `Fix it, checkpoint, then submit again. If the verify command itself is wrong: ${CMD} task edit ${t0.id} --verify "…" --as ${id} (manager or creator), or ask the human.`);
    }
  } else {
    if (!a.evidence) fail(`${t0.id} has no verify command, so you must describe concrete evidence.`, `${CMD} submit ${t0.id} --as ${id} --evidence "ran X, saw Y; checked page Z"`);
    ev = { at: nowIso(), by: id, command: null, exitCode: null, output: redact(clip(a.evidence, 2000)), unverified: true };
  }
  const res = withLock(() => {
    const t = loadTask(t0.id);
    t.evidence = ev; t.status = 'review';
    t.proofFlags = scan0.flags;
    if (a.noChanges) { t.noChanges = redact(clip(String(a.noChanges), 600)); t.proofFlags = [...t.proofFlags, `submitted with no changes: ${t.noChanges}`]; }
    if (a.concerns) t.concerns = redact(clip(a.concerns, 1500));
    if (!t.reviewer || t.reviewer === id) {
      const cands = routeTask(cfg, { ...t, risk: t.risk === 'low' ? 'normal' : t.risk, tags: [...(t.tags || []), 'review'] }, { exclude: [family(id)] }).filter((x) => x.score > -100);
      const active = cands.find((c) => !isAway(loadAgent(c.id), cfg));
      t.reviewer = (active || cands[0])?.id || 'human';
    }
    hist(t, id, `submitted (${ev.unverified ? 'unverified evidence' : 'verify passed'}) → reviewer ${t.reviewer}`); saveTask(t);
    bumpStat(id, 'submits');
    return t;
  });
  try { writeText(P('packets', `${res.id}.md`), packetText(cfg, res).text); } catch {}
  if (res.reviewer === 'human') { pushQueue({ type: 'review', from: id, task: res.id, text: `Review ${res.id}: ${res.title}${res.proofFlags?.length ? ' · proof flags: ' + res.proofFlags.join('; ') : ''}` }); }
  else sendMsg(id, res.reviewer, `Review requested for ${res.id}: ${res.title}${res.concerns ? ' (author has CONCERNS: ' + clip(res.concerns, 200) + ')' : ''}. ${res.proofFlags?.length ? ' Proof flags: ' + res.proofFlags.join('; ') + '.' : ''} Start with the packet: ${CMD} packet ${res.id}. Check 1) spec: every numbered item met, nothing extra; 2) quality: readable, tested, in scope. Then: review ${res.id} --spec pass|fail --quality pass|fail${res.accept?.length ? ' --checked ' + res.accept.map((_, i) => i + 1).join(',') : ''} --notes "…" --as ${res.reviewer}`, res.id, 'system', { thread: res.id });
  if (res.concerns) sendMsg(id, 'manager', `${res.id} submitted with concerns: ${clip(res.concerns, 300)}`, res.id, 'system', { priority: 'fyi', thread: res.id });
  activity({ agent: id, event: 'submit', task: res.id, detail: ev.unverified ? 'unverified' : 'verified' });
  return [`✓ ${res.id} submitted for review → ${res.reviewer}.${ev.unverified ? ' Evidence is unverified, so the human must confirm before it counts as done.' : ` Verify passed in ${ev.seconds}s.`}${res.proofFlags?.length ? `\n⚠ Proof flags the reviewer will see: ${res.proofFlags.join('; ')}` : ''}`, `Your files stay held until the review passes. Commit your work if you haven't: ${CMD} commit --as ${id} -m "…". Then take your next task: ${CMD} next --as ${id}`].join('\n');
}
function finishDone(cfg, t, by) {
  t.status = 'done'; t.completedAt = nowIso(); hist(t, by, 'done');
  if (t.ref?.source === 'take-lead') { try { sendMsg('system', 'manager', `${t.id} is done; it came from take-lead ${t.ref.plan} ${t.ref.task}. Keep the plan in sync: python3 <take-lead-skill>/scripts/plan_check.py . set ${t.ref.task} done --by ${t.assignee || by}`, t.id, 'system', { priority: 'normal', thread: t.id }); } catch {} }
  writeClaims(readClaims().filter((c) => c.task !== t.id));
  if (t.area && t.assignee) { const m = areaOwners(); m[t.area] = { agent: t.assignee, task: t.id, at: nowIso() }; writeJson(P('areas.json'), m); }
  activity({ agent: by, event: 'done', task: t.id, detail: t.title });
}
function cmdReview(a) {
  const cfg = loadConfig(); const id = whoAmI(a); if (id !== 'human') ensureClockedIn(cfg, id, a);
  const tid = a._[0] || a.task || fail('Which task?', `${CMD} review T-001 --verdict pass --notes "…" --as ${id}`);
  const spec = a.spec ? String(a.spec).toLowerCase() : null, quality = a.quality ? String(a.quality).toLowerCase() : null;
  let verdict = String(a.verdict || '').toLowerCase();
  if (!verdict && (spec || quality)) verdict = spec !== 'fail' && quality !== 'fail' ? 'pass' : 'changes';
  if (!['pass', 'changes'].includes(verdict)) fail('Give --verdict pass|changes, or --spec pass|fail --quality pass|fail.', 'Spec: every acceptance item met and nothing extra. Quality: readable, tested, stays in scope.');
  if (verdict === 'changes' && !a.notes) fail('Requesting changes needs --notes saying exactly what to change.');
  if (verdict === 'pass') {
    const t1 = loadTask(tid, { archived: false });
    if (t1.status === 'review' && t1.assignee !== id) {
      const n = (t1.accept || []).length;
      const checked = new Set(listArg(a.checked).map(Number).filter((x) => x > 0));
      const missing = Array.from({ length: n }, (_, i) => i + 1).filter((i) => !checked.has(i));
      if (n && missing.length && !(id === 'human' && a.force)) fail(`A pass must confirm every acceptance item. Not checked: ${missing.map((i) => `${i}. ${t1.accept[i - 1]}`).join(' | ')}`, `Check each against the code and a real run, then: ${CMD} review ${t1.id} --as ${id} --spec pass --quality pass --checked ${Array.from({ length: n }, (_, i) => i + 1).join(',')} --notes "evidence per item"`);
      if (!a.notes && id !== 'human') fail('A pass needs --notes with the evidence you checked (per item).');
      if (t1.verify && cfg.reviewRerunsVerify !== false) {
        const ev = runVerify(cfg, t1.verify, id);
        withLock(() => { const x = loadTask(t1.id); x.reviewRun = ev; saveTask(x); });
        if (ev.exitCode !== 0) {
          activity({ agent: id, event: 'review-verify-fail', task: t1.id, detail: `exit ${ev.exitCode}` });
          fail(`Verify FAILED when the office re-ran it for your pass (exit ${ev.exitCode}), so ${t1.id} cannot pass.\n${tailStr(ev.output, 1200)}`, `Request changes with this output: ${CMD} review ${t1.id} --as ${id} --verdict changes --notes "verify fails: …"`);
        }
      }
    }
  }
  const msg = withLock(() => {
    const t = loadTask(tid, { archived: false });
    if (t.status !== 'review') fail(`${t.id} is ${t.status}, not in review.`);
    if (t.assignee === id) fail('You cannot review your own task.', 'The manager or human assigns another reviewer.');
    if (id !== 'human' && TRUST_RANK[trustOf(cfg, id)] < (t.risk === 'low' ? 0 : 1)) fail(`Your trust (${trustOf(cfg, id)}) is too low to review ${t.risk}-risk work.`);
    if (t.reviewer && t.reviewer !== id && !canManage(cfg, id)) fail(`${t.id} is waiting for ${t.reviewer}'s review.`);
    (t.reviews = t.reviews || []).push({ at: nowIso(), reviewer: id, verdict, spec, quality, checked: listArg(a.checked).map(Number).filter(Boolean), notes: redact(clip(a.notes || '', 2000)) });
    if (verdict === 'changes') {
      const author = loadAgent(t.assignee);
      t.status = 'doing'; t.reviewRounds = (t.reviewRounds || 0) + 1; hist(t, id, `changes requested (round ${t.reviewRounds})`); saveTask(t); bumpStat(t.assignee, 'reviewChanges'); skillEvent(t.assignee, t, 'redo');
      sendMsg(id, t.assignee, `Changes requested on ${t.id} (round ${t.reviewRounds}${spec ? `, spec ${spec}` : ''}${quality ? `, quality ${quality}` : ''}): ${a.notes}`, t.id, 'system', { priority: 'urgent', thread: t.id });
      let extra = '';
      if (t.reviewRounds === 3) { sendMsg(id, 'manager', `${t.id} failed review 3 times with ${t.assignee}. Consider escalating to a stronger agent: ${CMD} escalate ${t.id} --as <manager>`, t.id, 'system', { priority: 'urgent', thread: t.id }); extra = ' Third round: the manager was asked to consider escalating.'; }
      if (t.reviewRounds >= 5) { pushQueue({ type: 'note', from: id, task: t.id, text: `${t.id} failed review ${t.reviewRounds} times. It needs your judgment (rewrite the brief, split it, or take it).` }); extra = ' Five rounds: the human was alerted.'; }
      return `✓ Sent ${t.id} back to ${t.assignee}${isAway(author, cfg) ? ' (they are away: anyone may take it over)' : ''}.${extra}`;
    }
    bumpStat(t.assignee, 'reviewPass'); skillEvent(t.assignee, t, t.reviewRounds ? 'later' : 'first');
    const needsHuman = id !== 'human' && (t.evidence?.unverified || t.risk === 'high');
    if (needsHuman) {
      hist(t, id, 'review passed, waiting on human'); saveTask(t);
      pushQueue({ type: 'approval', action: 'mark-done', from: id, task: t.id, detail: `${t.title} passed review by ${id}${t.evidence?.unverified ? ' (evidence unverified)' : ''}${t.risk === 'high' ? ' (high risk)' : ''}` });
      return `✓ Review passed. ${t.id} needs the human's confirmation before done (${t.evidence?.unverified ? 'unverified evidence' : 'high risk'}).`;
    }
    finishDone(cfg, t, id); saveTask(t);
    sendMsg(id, t.assignee, `${t.id} passed review and is done.`, t.id, 'system');
    return `✓ ${t.id} is done. Files released.`;
  });
  withLock(() => { const q = readQueue(); let ch = false; for (const x of q) if (x.type === 'review' && x.task === normTaskId(tid) && x.status === 'open') { x.status = 'closed'; x.decidedAt = nowIso(); ch = true; } if (ch) writeQueue(q); });
  withLock(() => { const g = loadAgent(id); if (g) { g.workedAt = nowIso(); saveAgent(g); } });
  activity({ agent: id, event: `review-${verdict}`, task: normTaskId(tid) });
  return msg;
}
function cmdBlock(a) {
  const cfg = loadConfig(); const id = whoAmI(a); heartbeat(id);
  const looksTask = (x) => /^(?:t-?)?\d+$/i.test(String(x || ''));
  const tArg = a.task || (looksTask(a._[0]) ? a._.shift() : null);
  const reason = a.reason || a._.join(' ');
  if (!reason) fail('Say why: --reason "waiting on antigravity for src/i18n/fr.json"');
  return withLock(() => {
    const t = loadTask(tArg || currentTaskOf(id)?.id || fail('Which task?', `${CMD} block T-004 --reason "…" --as ${id}`), { archived: false });
    if (t.assignee !== id && !canManage(cfg, id)) fail(`${t.id} is not yours.`);
    t.status = 'blocked'; t.blockedReason = redact(reason); hist(t, id, `blocked: ${reason}`); saveTask(t);
    sendMsg(id, 'manager', `${t.id} blocked: ${reason}`, t.id, 'system');
    activity({ agent: id, event: 'block', task: t.id, detail: reason });
    return `✓ ${t.id} blocked; its files are released so others are not stuck. Pick other work: ${CMD} next --as ${id}. Resume later with: ${CMD} unblock ${t.id} --as ${id}`;
  });
}
function cmdUnblock(a) {
  const cfg = loadConfig(); const id = whoAmI(a); heartbeat(id);
  const r = withLock(() => {
    const t = loadTask(a._[0] || a.task || fail('Which task?'), { archived: false });
    if (t.status !== 'blocked') fail(`${t.id} is not blocked.`);
    if (t.assignee && t.assignee !== id && !canManage(cfg, id)) fail(`${t.id} is ${t.assignee}'s.`);
    t.status = 'todo'; t.blockedReason = null; hist(t, id, 'unblocked'); saveTask(t);
    return t;
  });
  return `✓ ${r.id} unblocked (back to todo${r.assignee ? ' for ' + r.assignee : ''}). Continue: ${CMD} start ${r.id} --as ${r.assignee || id}`;
}
function cmdPark(a) {
  const cfg = loadConfig(); const id = whoAmI(a);
  const t0 = loadTask(a._[0] || a.task || currentTaskOf(id)?.id || fail('Which task?'), { archived: false });
  if (t0.assignee !== id && !canManage(cfg, id)) fail(`${t0.id} is not yours.`);
  if (t0.status !== 'doing') fail(`${t0.id} is not in progress.`);
  if (a.note && t0.assignee === id) cmdCheckpoint({ ...a, task: t0.id, quiet: true, _: [] });
  else if (!t0.checkpoints?.length) fail('Park needs a handoff note.', `${CMD} park ${t0.id} --note "…" --next "…" --as ${id}`);
  withLock(() => { const t = loadTask(t0.id); t.status = 'todo'; hist(t, id, 'parked'); saveTask(t); writeClaims(readClaims().filter((c) => c.task !== t.id)); });
  activity({ agent: id, event: 'park', task: t0.id });
  return `✓ ${t0.id} parked (todo, still assigned to ${t0.assignee}); files released.`;
}
function cmdCancel(a) {
  const cfg = loadConfig(); const id = whoAmI(a);
  if (!canManage(cfg, id)) fail('Only the manager or human cancels tasks.');
  return withLock(() => {
    const t = loadTask(a._[0] || a.task || fail('Which task?'), { archived: false });
    t.status = 'cancelled'; hist(t, id, `cancelled${a.reason ? ': ' + a.reason : ''}`); saveTask(t);
    writeClaims(readClaims().filter((c) => c.task !== t.id));
    if (t.assignee && t.assignee !== id) sendMsg(id, t.assignee, `${t.id} was cancelled${a.reason ? ': ' + a.reason : ''}. Stop working on it.`, t.id, 'system');
    activity({ agent: id, event: 'cancel', task: t.id });
    return `✓ ${t.id} cancelled.`;
  });
}
function cmdTakeover(a) {
  const cfg = loadConfig(); const id = whoAmI(a); ensureClockedIn(cfg, id, a); requireNotPaused(id);
  const r = withLock(() => {
    const t = loadTask(a._[0] || a.task || fail('Which task?', `${CMD} next --as ${id} lists orphaned tasks.`), { archived: false });
    if (!['doing', 'review', 'todo', 'blocked'].includes(t.status)) fail(`${t.id} is ${t.status}.`);
    if (t.assignee === id) return { t, same: true };
    const prev = t.assignee; const pa = loadAgent(prev);
    if (prev && !isAway(pa, cfg) && !canManage(cfg, id) && !a.force) fail(`${prev} is active (seen ${ago(pa?.lastHeartbeat)}), so ${t.id} is not orphaned.`, `Ask them: ${CMD} msg --to ${prev} "can I take ${t.id}?" --as ${id}`);
    if (a.force && !canManage(cfg, id)) fail('--force takeover is for the manager or human.');
    const need = t.risk === 'high' ? 2 : t.risk === 'low' ? 0 : 1;
    if (TRUST_RANK[trustOf(cfg, id)] < need) fail(`${t.id} is ${t.risk} risk; your trust is ${trustOf(cfg, id)}.`);
    const mine = currentTaskOf(id);
    if (mine && mine.id !== t.id) fail(`You are already doing ${mine.id}.`, `Park or submit it first.`);
    if (t.status === 'review') { t.status = 'doing'; hist(t, id, 'pulled back from review on takeover'); }
    if (t.status !== 'doing') { const cf = conflictsFor(cfg, t.scope || [], id, { exceptTask: t.id }); if (cf.length) { const h = conflictHelp(cfg, id, cf); fail(`Files are held:\n${h.lines.join('\n')}`, h.fix); } t.status = 'doing'; }
    t.assignee = id; if (t.reviewer === id) t.reviewer = null; t.startedAt = t.startedAt || nowIso();
    hist(t, id, `took over from ${prev || 'nobody'}`); saveTask(t);
    writeClaims(readClaims().map((c) => (c.task === t.id ? { ...c, agent: id } : c)));
    bumpStat(id, 'takeovers');
    return { t, prev };
  });
  if (r.same) return `${r.t.id} is already yours.\n${resumeBrief(cfg, r.t)}`;
  if (r.prev) sendMsg(id, r.prev, `${id} took over ${r.t.id} while you were away. Do not continue it; run next when you are back.`, r.t.id, 'system');
  if (!r.prev || !isManager(cfg, r.prev)) sendMsg(id, 'manager', `${id} took over ${r.t.id} from ${r.prev || 'nobody'}.`, r.t.id, 'system');
  activity({ agent: id, event: 'takeover', task: r.t.id, detail: `from ${r.prev}` });
  return [`✓ You now own ${r.t.id} (from ${r.prev || 'nobody'}). Read this, check the git changes, then continue at "Next".`, resumeBrief(cfg, loadTask(r.t.id))].join('\n');
}
function cmdResume(a) {
  const cfg = loadConfig(); const id = whoAmI(a, { required: false });
  const t = a._[0] || a.task ? loadTask(a._[0] || a.task) : id ? currentTaskOf(id) : null;
  if (!t) fail('Resume which task?', `${CMD} resume T-001`);
  if (id) heartbeat(id);
  return resumeBrief(cfg, t);
}

// ---------------------------------------------------------------- communication
function cmdMsg(a) {
  const cfg = loadConfig(); const id = whoAmI(a); if (id !== 'human') heartbeat(id);
  let to = a.to; const body = String(a.body || a._.join(' ') || '').trim();
  if (!to) fail('Message whom? --to <agent>|manager|human|all');
  to = ['manager', 'human', 'all'].includes(String(to).toLowerCase()) ? String(to).toLowerCase() : normId(to);
  if (!body) fail('Empty message.', `${CMD} msg --to ${to} "text" --as ${id}`);
  if (to === 'human') { pushQueue({ type: 'note', from: id, task: a.task ? normTaskId(a.task) : null, text: redact(body) }); return '✓ Note left for the human (dashboard: Needs you).'; }
  const task = a.task ? normTaskId(a.task) : null; const type = talkType(a); const tk = TALK[type] || {};
  const thread = a.thread ? String(a.thread).toUpperCase() : task;
  if (id !== 'human' && readMsgs().some((m) => m.from === id && m.to === to && m.body === redact(clip(body, 2000)) && Date.now() - ms(m.at) < 600000)) fail(`You already sent ${to} exactly this. It has not been lost: ${CMD} sent --as ${id}`);
  for (const w of talkWarnings(id, to, body, thread)) warn(w);
  const mid = sendMsg(id, to, body, task, 'msg', { priority: a.urgent || tk.urgent ? 'urgent' : a.fyi || tk.fyi ? 'fyi' : 'normal', ack: !!a.ack, thread, type, needsReply: !!tk.reply && to !== 'all' });
  const tgt = to !== 'manager' && to !== 'all' ? loadAgent(to) : null;
  const listening = isListening(tgt);
  return `✓ ${mid} sent to ${to}${tk.reply ? ` (${type}, reply expected)` : a.ack ? ' (ack requested)' : ''}. ${tgt ? (listening ? `${to} is listening: it sees this within seconds.` : isAway(tgt, cfg) ? `${to} is away: it sees this at its next clock-in.` : `${to} sees it at its next office command${tgt.tool === 'claude-code' ? ' (Claude Code: right after its current tool call)' : ''}.`) : ''} Track it: ${CMD} sent --as ${id}`;
}
function cmdInbox(a) {
  const cfg = loadConfig(); const id = whoAmI(a); if (id !== 'human') heartbeat(id);
  const all = readMsgs().filter((m) => m.to === id || m.to === 'all' || (m.to === 'manager' && isManager(cfg, id)) || m.from === id);
  const unread = unreadFor(cfg, id);
  markRead(id, unread.map((m) => m.id));
  const show = a.all ? all.slice(-40) : unread;
  if (!show.length) return 'Inbox empty. (--all shows recent history)';
  return show.map((m) => `${m.id} ${ago(m.at)} ${m.from} → ${m.to}${m.task ? ' re ' + m.task : ''}: ${m.body}`).join('\n');
}
function pushQueue(item) {
  return withLock(() => {
    const q = readQueue();
    const pre = item.type === 'approval' ? 'A' : item.type === 'question' ? 'Q' : item.type === 'review' ? 'R' : 'N';
    const id = nextId(`queue-${pre}`, pre, 3);
    let delegated = null;
    try { const cfg = loadConfig(); const cap = item.type === 'question' ? 'answer-questions' : item.type === 'approval' ? capForAction(item.action) : null; if (cap && !NEVER_DELEGATE.has(item.action) && grantActive(cap) && family(item.from || '') !== family(cfg.manager)) delegated = cfg.manager; } catch {}
    q.push({ id, at: nowIso(), status: item.type === 'approval' ? 'pending' : 'open', delegated, ...item });
    if (delegated) sendMsg('system', 'manager', `Delegated to you: ${id} ${item.type}${item.action ? ' ' + item.action : ''} from ${item.from}: ${clip(item.text || item.detail, 200)}`, item.task || null, 'system', { priority: 'urgent', thread: item.task || null });
    writeQueue(q);
    activity({ agent: item.from, event: `queue-${item.type}`, task: item.task, detail: item.text || item.detail || item.action });
    return id;
  });
}
function cmdAsk(a) {
  const cfg = loadConfig(); const id = whoAmI(a); heartbeat(id);
  const text = String(a.question || a._.join(' ') || '').trim();
  if (text.length < 5) fail('Ask a clear question.', `${CMD} ask "Should prices include VAT?" --as ${id} --task T-004`);
  const qid = pushQueue({ type: 'question', from: id, task: a.task ? normTaskId(a.task) : currentTaskOf(id)?.id || null, text: redact(text) });
  return `✓ ${qid} sent to the human. You'll see the answer in next/checkpoint output. Don't guess meanwhile: continue other parts${a.blocking ? `, or block the task: ${CMD} block <task> --reason "waiting on ${qid}" --as ${id}` : ''}.`;
}
function cmdRequestApproval(a) {
  const cfg = loadConfig(); const id = whoAmI(a); heartbeat(id);
  const action = String(a.action || '').toLowerCase();
  if (!action) fail('Which action?', `--action ${cfg.protectedActions.join('|')}`);
  if (!a.detail) fail('Describe exactly what will run: --detail "git push origin feature/otp" or "supabase db push (adds otp_codes table)"');
  const aid = pushQueue({ type: 'approval', action, from: id, task: a.task ? normTaskId(a.task) : currentTaskOf(id)?.id || null, detail: redact(a.detail) });
  return `✓ Approval ${aid} requested (${action}). Do not run it until approved. Check with: ${CMD} approval ${aid} --as ${id}${action === 'push' ? `. Once approved, git push is allowed once within 60 minutes.` : ''}`;
}
function cmdApproval(a) {
  const qid = String(a._[0] || '').toUpperCase(); if (!qid) fail('Which approval? e.g. A-001');
  const x = readQueue().find((q) => q.id === qid); if (!x) fail(`${qid} not found.`);
  return `${x.id} ${x.type}${x.action ? ' ' + x.action : ''}: ${x.status}${x.note ? ' (' + x.note + ')' : ''}${x.answer ? ': ' + x.answer : ''}`;
}
function decideQueue(qid, status, note, by = 'human') {
  return withLock(() => {
    const q = readQueue(); const x = q.find((i) => i.id === String(qid).toUpperCase());
    if (!x) fail(`${qid} not found.`);
    if (!['open', 'pending'].includes(x.status)) fail(`${x.id} is already ${x.status}.`);
    if (status === 'answered' && x.type === 'approval') fail(`${x.id} is an approval: use approve or deny.`);
    if ((status === 'approved' || status === 'denied') && x.type !== 'approval') { if (['note', 'review', 'debate'].includes(x.type)) { x.status = 'closed'; x.decidedAt = nowIso(); writeQueue(q); return `✓ ${x.id} closed.`; } fail(`${x.id} is a question: use answer.`); }
    x.status = status; x.decidedAt = nowIso(); x.decidedBy = by; if (status === 'answered') x.answer = redact(note); else x.note = redact(note || '');
    writeQueue(q);
    let extra = '';
    if (x.type === 'approval' && x.action === 'mark-done' && x.task) {
      const cfg = loadConfig(); const t = loadTask(x.task);
      if (status === 'approved' && t.status === 'review') { finishDone(cfg, t, by); saveTask(t); extra = ` ${t.id} is done.`; }
      if (status === 'denied' && t.status === 'review') { t.status = 'doing'; hist(t, by, `human rejected done: ${note || ''}`); saveTask(t); extra = ` ${t.id} went back to ${t.assignee}.`; }
    }
    if (x.from && x.from !== 'human') sendMsg(by, x.from, `${x.id} ${status}${by !== 'human' ? ' by ' + by + ' (delegated by the human)' : ''}${x.action ? ' (' + x.action + ')' : ''}${note ? ': ' + note : ''}`, x.task, 'system', { priority: 'urgent', thread: x.task });
    activity({ agent: by, event: `human-${status}`, task: x.task, detail: `${x.id} ${note || ''}` });
    return `✓ ${x.id} ${status}.${extra}`;
  });
}
function decider(a, qid) {
  if (!isAgentShell(a)) return 'human';
  const id = whoAmI(a); const cfg = loadConfig();
  const item = readQueue().find((x) => x.id === String(qid).toUpperCase()); if (!item) fail(`${qid} not found.`);
  if (!isManager(cfg, id)) fail('Only the human (or the manager with granted authority) decides this.', 'Wait for the decision; you will see it in your digest.');
  if (item.from && family(item.from) === family(id)) fail('You cannot decide your own request.', 'It waits for the human.');
  if (NEVER_DELEGATE.has(item.action)) fail(`'${item.action}' always needs the human.`);
  const cap = item.type === 'question' ? 'answer-questions' : capForAction(item.action);
  if (!grantActive(cap)) fail(`The human has not granted '${cap}'.`, `It waits for the human. (Human can grant: ${CMD} authority grant ${cap} --for 8h)`);
  return id;
}
function cmdApprove(a) { const q = a._[0] || fail('Which item? e.g. A-001'); return decideQueue(q, 'approved', a.note || a._.slice(1).join(' '), decider(a, q)); }
function cmdDeny(a) { const q = a._[0] || fail('Which item? e.g. A-001'); return decideQueue(q, 'denied', a.note || a._.slice(1).join(' '), decider(a, q)); }
function cmdAnswer(a) { const q = a._[0] || fail('Which question? e.g. Q-001'); const txt = a.text || a._.slice(1).join(' '); if (!txt) fail('Answer text?', `${CMD} answer Q-001 "yes, include VAT"`); return decideQueue(q, 'answered', txt, decider(a, q)); }

// ---------------------------------------------------------------- knowledge
const DECISIONS_TEMPLATE = `# Decisions\n\nDurable project decisions, newest last. Agents: read this before changing architecture, and do not silently reverse an entry: ask the human. Add entries only with:\n\`${CMD} decide "decision" --why "reason" --area backend/auth --as <id>\`\nTo change one, add a new entry with --supersedes D-00X.\n\n`;
function cmdDecide(a) {
  const cfg = loadConfig(); const id = whoAmI(a); if (id !== 'human') heartbeat(id);
  const text = String(a.decision || a._.join(' ') || '').trim();
  if (text.length < 8) fail('State the decision clearly.', `${CMD} decide "Authorization lives in Supabase RLS, not API code" --why "single source of truth" --area backend/auth --as ${id}`);
  if (!a.why) fail('Add --why: future agents need the reason to avoid undoing it.');
  return withLock(() => {
    const f = R(DECISIONS_REL);
    if (!fs.existsSync(f)) writeText(f, DECISIONS_TEMPLATE);
    const existing = readDecisions();
    const n = existing.reduce((m, d) => Math.max(m, Number(String(d.id).replace(/\D/g, '')) || 0), 0) + 1;
    const did = `D-${pad(n, 3)}`;
    const sup = a.supersedes ? String(a.supersedes).toUpperCase() : '';
    if (sup && !existing.some((d) => d.id === sup)) fail(`${sup} not found in ${DECISIONS_REL}.`);
    const area = a.area ? `[${String(a.area).toLowerCase()}] ` : '';
    const t = currentTaskOf(id);
    const line = `- ${did} · ${nowIso().slice(0, 10)} · ${area}${redact(text)}. Why: ${redact(a.why)}.${a.costNote ? ` If wrong: ${redact(a.costNote)}.` : ''}${sup ? ` Supersedes ${sup}.` : ''} (${id}${t ? ', ' + t.id : ''})\n`;
    let txt = fs.readFileSync(f, 'utf8'); if (!txt.endsWith('\n')) txt += '\n';
    fs.writeFileSync(f, txt + line);
    activity({ agent: id, event: 'decide', task: t?.id, detail: `${did} ${text}` });
    if (sup) sendMsg(id, 'all', `${did} supersedes ${sup}: ${text}`, t?.id, 'system');
    return `✓ ${did} recorded in ${DECISIONS_REL} (commit it with your work).`;
  });
}
function cmdContext(a) {
  const sub = a._.shift() || 'list';
  if (sub === 'list') {
    const cs = contextFiles();
    if (!cs.length) return `No context files yet. Create one: ${CMD} context new auth --covers "src/auth/**" --as <id>`;
    return cs.map((c) => `${c.stale ? '⚠ STALE' : '✓ fresh'}  ${c.file}  covers ${c.covers.join(', ') || '(nothing)'}  ${c.verified ? 'verified ' + ago(c.verified) : ''}${c.stale ? ' · ' + c.reason : ''}`).join('\n');
  }
  const cfg = loadConfig(); const id = whoAmI(a); heartbeat(id);
  const name = String(a._[0] || '').replace(/\.md$/, '').toLowerCase();
  if (!/^[a-z0-9][a-z0-9-_]*$/.test(name)) fail('Give a simple name, e.g. auth, billing, i18n.');
  const f = R(CONTEXT_REL, `${name}.md`);
  if (sub === 'new') {
    if (fs.existsSync(f)) fail(`${CONTEXT_REL}/${name}.md already exists.`, `Edit it, then: ${CMD} context verify ${name} --as ${id}`);
    const covers = normScope(a.covers);
    if (!covers.length) fail('Which code does it describe? --covers "src/auth/**"');
    writeText(f, `---\ntitle: ${a.title || name}\nowner: ${id}\ncovers: ${covers.join(', ')}\nverified: ${nowIso()}\n---\n\n# ${a.title || name}\n\nKeep this short and true. What it is, how it fits together, the non-obvious rules, and where to look. Re-verify after changing the covered code:\n\`${CMD} context verify ${name} --as <id>\`\n\n## How it works\n\n## Rules and gotchas\n\n## Key files\n`);
    activity({ agent: id, event: 'context-new', detail: name });
    return `✓ Created ${CONTEXT_REL}/${name}.md. Fill it in (short), then commit it.`;
  }
  if (sub === 'verify') {
    if (!fs.existsSync(f)) fail(`${CONTEXT_REL}/${name}.md not found.`);
    let txt = fs.readFileSync(f, 'utf8');
    if (/^verified:.*$/m.test(txt)) txt = txt.replace(/^verified:.*$/m, `verified: ${nowIso()}`);
    else txt = txt.replace(/^---\r?\n/, `---\nverified: ${nowIso()}\n`);
    fs.writeFileSync(f, txt);
    activity({ agent: id, event: 'context-verify', detail: name });
    return `✓ ${name} marked verified now. Only do this after actually checking it matches the code.`;
  }
  fail(`Unknown context subcommand '${sub}'.`, 'Use: context list | new NAME --covers "…" | verify NAME');
}

// ---------------------------------------------------------------- git integration
function cmdCommit(a) {
  const cfg = loadConfig(); const id = whoAmI(a); ensureClockedIn(cfg, id, a);
  requireNotPaused(id);
  const msg = String(a.message || a.m || '').trim();
  if (!msg) fail('Commit message? -m "feat(auth): OTP verify endpoint"');
  const recent = listTasks().filter((x) => (x.assignee === id || parentOf(x.assignee) === id) && (['doing', 'review'].includes(x.status) || (x.status === 'done' && Date.now() - ms(x.completedAt) < 48 * 3600 * 1000)));
  const order = [...recent.filter((x) => x.status === 'doing'), ...recent.filter((x) => x.status === 'review'), ...recent.filter((x) => x.status === 'done').sort((x, y) => ms(y.completedAt) - ms(x.completedAt))];
  const changed = changedFiles().map((c) => c.file).filter((f) => !holdersOfFile(cfg, f, id).some((h) => parentOf(h.agent) !== id));
  const claimPats = readClaims().filter((c) => c.agent === id && c.mode !== 'shared').map((c) => c.path);
  let t = null;
  if (a.task) { t = loadTask(a.task); if (t.assignee !== id && parentOf(t.assignee) !== id) fail(`${t.id} is ${t.assignee}'s task.`); }
  else t = order.find((x) => changed.some((f) => matchAny(f, x.scope || []))) || order[0] || null;
  const mine = uniq([...(t?.scope || []), ...claimPats]);
  let files;
  if (a.files) {
    files = normScope(a.files);
    const bad = files.filter((f) => !matchAny(f, mine));
    if (bad.length) fail(`Not part of ${t ? t.id : 'your claims'}: ${bad.join(', ')}`, `Claim them first (${CMD} claim <file> --as ${id}) if they really are your changes, or pass --task for the right task.`);
    files = uniq(files.flatMap((f) => (hasGlob(f) ? changed.filter((c) => globRe(f).test(c)) : changed.includes(f) ? [f] : [])));
    if (!files.length) fail('None of those files have changes.');
  } else files = changed.filter((f) => matchAny(f, mine));
  if (!files.length) fail('No changed files in your task scope or claims.', 'Nothing of yours to commit. Other agents\' and the human\'s changes are never included.');
  const otherMine = order.filter((x) => x !== t && changed.some((f) => !files.includes(f) && matchAny(f, x.scope || [])));
  const others = changed.filter((f) => !files.includes(f));
  git(['add', '--', ...files]);
  const useTrailers = (cfg.commitAttribution === 'trailers') && !takeLeadHookPresent();
  const msgArgs = useTrailers ? ['-m', msg, '-m', `Agent: ${id}${t ? `\nTask: ${t.id}` : ''}`] : ['-m', msg];
  const r = spawnSync('git', ['commit', ...msgArgs, '--only', '--', ...files], { cwd: ctx().root, encoding: 'utf8', env: { ...process.env, OFFICE_AGENT: id } });
  if (r.status !== 0) fail(`git commit failed: ${(r.stderr || r.stdout || '').trim().split('\n').slice(-4).join(' ')}`, 'Read the hook message above if a guard blocked it.');
  const sha = git(['rev-parse', 'HEAD']);
  if (!useTrailers) commitAttribution(cfg, sha, id, t);
  if (t) withLock(() => { const tt = loadTask(t.id); (tt.commits = tt.commits || []).push({ sha, msg: clip(msg, 120), by: id, at: nowIso() }); hist(tt, id, `commit ${sha.slice(0, 8)}`); saveTask(tt); });
  activity({ agent: id, event: 'commit', task: t?.id, detail: `${sha.slice(0, 8)} ${msg}` });
  return `✓ Committed ${sha.slice(0, 8)} (${plural(files.length, 'file')})${t ? ' for ' + t.id : ''}.${otherMine.length ? ` Your other tasks with uncommitted changes: ${otherMine.map((x) => x.id).join(', ')} (commit each with --task).` : ''}${others.length ? ` Left alone: ${plural(others.length, 'other changed file')} (not this task's).` : ''} Pushing is the human's call: ${CMD} request-approval --action push --detail "…" --as ${id}`;
}
function cmdUnowned() { const cfg = loadConfig(); const u = unownedChanges(cfg); return u.length ? `Changes no task or claim owns (often the human's edits; agents must not revert them):\n${u.map((f) => '  ' + f).join('\n')}` : 'No unowned changes.'; }
function cmdSnapshots(a) {
  const t = loadTask(a._[0] || a.task || fail('Which task?'));
  const cps = (t.checkpoints || []).filter((c) => c.snapshot);
  if (!cps.length) return `${t.id} has no snapshots.`;
  return cps.map((c) => `#${c.n} ${c.snapshot.slice(0, 10)} ${ago(c.at)} by ${c.agent}: ${clip(c.note, 80)}`).join('\n') + `\nRestore this task's files to a checkpoint: ${CMD} rollback ${t.id} --to N   (dry run first; add --yes to apply)`;
}
function cmdRollback(a) {
  const cfg = loadConfig(); const id = whoAmI(a);
  const t = loadTask(a._[0] || a.task || fail('Which task?'), { archived: false });
  if (id !== 'human' && t.assignee !== id && !canManage(cfg, id)) fail(`${t.id} is not yours.`);
  let sha = a.toSha;
  if (!sha) { const n = Number(a.to); const cp = (t.checkpoints || []).find((c) => c.n === n); if (!cp?.snapshot) fail(`Checkpoint #${a.to} has no snapshot.`, `${CMD} snapshots ${t.id}`); sha = cp.snapshot; }
  if (!t.scope?.length) fail(`${t.id} has no scope; refusing to roll back the whole repo.`);
  const probe = makeSnapshot(null);
  const diff = numstat(sha, probe).map((x) => x.file).filter((f) => matchAny(f, t.scope));
  if (!diff.length) return `Nothing to roll back: ${t.id}'s files already match that checkpoint.`;
  const inOld = new Set((git(['ls-tree', '-r', '--name-only', sha], { allowFail: true }) || '').split('\n'));
  const restore = diff.filter((f) => inOld.has(f)); const remove = diff.filter((f) => !inOld.has(f));
  if (!a.yes) return [`⚠ DRY RUN. Rolling ${t.id} back would change only files in its scope:`, ...restore.map((f) => `  restore ${f}`), ...remove.map((f) => `  DELETE  ${f} (created after that checkpoint)`), `Other agents' and the human's files are untouched. A safety snapshot is taken first so this can be undone.`, `Apply: ${CMD} rollback ${t.id} ${a.toSha ? '--to-sha ' + a.toSha : '--to ' + a.to} --yes --as ${id}`].join('\n');
  const safety = makeSnapshot(`${t.id}/pre-rollback-${Date.now()}`);
  if (restore.length) git(['restore', `--source=${sha}`, '--worktree', '--', ...restore]);
  for (const f of remove) { try { fs.rmSync(R(f), { force: true }); } catch {} }
  withLock(() => { const tt = loadTask(t.id); hist(tt, id, `rolled back to ${sha.slice(0, 10)}`); saveTask(tt); });
  activity({ agent: id, event: 'rollback', task: t.id, detail: sha.slice(0, 10) });
  return `✓ ${t.id} rolled back (${restore.length} restored, ${remove.length} deleted). Undo: ${CMD} rollback ${t.id} --to-sha ${safety} --yes --as ${id}`;
}

// ---------------------------------------------------------------- views
function computeState() {
  const cfg = loadConfig();
  const tasks = listTasks();
  const known = new Map(listAgents().map((a) => [a.id, a]));
  for (const fam of Object.keys(cfg.agents)) if (!known.has(fam)) known.set(fam, { id: fam, tool: cfg.agents[fam].tool, clockedIn: false, never: true });
  const agents = [...known.values()].map((a) => {
    const cur = tasks.find((t) => t.assignee === a.id && t.status === 'doing');
    const lc = cur ? lastCp(cur) : null;
    const lastEdit = (a.recentEdits || []).slice(-1)[0];
    return { parent: a.parent || null, role: a.role || null, wakeable: !!(a.inbox?.path), harness: a.harness || null, id: a.id, listening: isListening(a), listenOff: !!a.listenOff, autonomy: autonomyOf(cfg, a.id), avoid: agentCfg(cfg, a.id)?.avoid || [], record: isSub(a.id) ? {} : readSkills()[family(a.id)] || {}, paused: !!pausedFor(a.id), cost: agentCfg(cfg, a.id)?.cost || 'standard', queued: tasks.filter((t) => t.status === 'todo' && t.assignee === a.id).length, tool: a.tool, model: a.model, status: agentStatus(a, cfg), never: !!a.never, lowUsage: !!a.lowUsage, manager: isManager(cfg, a.id), trust: trustOf(cfg, a.id), strengths: agentCfg(cfg, a.id)?.strengths || [], lastHeartbeat: a.lastHeartbeat || null, clockedInAt: a.clockedInAt || null, task: cur ? { id: cur.id, title: cur.title, next: lc?.next || null, plan: cur.plan || [] } : null, lastFile: lastEdit?.file || lc?.lastFile || null, lastFileAt: lastEdit?.at || lc?.at || null, stats: a.stats || blankStats(), headless: !!agentCfg(cfg, a.id)?.headless?.enabled };
  }).sort((x, y) => (y.status === 'active') - (x.status === 'active') || x.id.localeCompare(y.id));
  const done = tasks.filter((t) => t.status === 'done' || t.status === 'cancelled').sort((x, y) => ms(y.completedAt || y.updatedAt) - ms(x.completedAt || x.updatedAt)).slice(0, cfg.doneVisible);
  const live = tasks.filter((t) => !['done', 'cancelled'].includes(t.status));
  const slim = (t) => ({ proofFlags: t.proofFlags || [], ref: t.ref || null, reviewRun: t.reviewRun ? { ok: t.reviewRun.exitCode === 0, at: t.reviewRun.at } : null, effort: t.effort, reviewRounds: t.reviewRounds || 0, concerns: t.concerns || null, help: t.help || null, constraints: t.constraints || [], context: t.context || '', deliverable: t.deliverable || '', id: t.id, title: t.title, goal: t.goal, status: t.status, assignee: t.assignee, reviewer: t.reviewer, risk: t.risk, priority: t.priority, area: t.area, tags: t.tags, scope: t.scope, accept: t.accept, verify: t.verify, dependsOn: t.dependsOn, depsOpen: depsOpen(t), plan: t.plan || [], last: lastCp(t), checkpoints: (t.checkpoints || []).length, evidence: t.evidence ? { ok: t.evidence.exitCode === 0, unverified: !!t.evidence.unverified, at: t.evidence.at, exitCode: t.evidence.exitCode } : null, review: t.reviews?.length ? t.reviews[t.reviews.length - 1] : null, blockedReason: t.blockedReason, updatedAt: t.updatedAt, completedAt: t.completedAt, orphaned: !!(t.assignee && (t.status === 'doing' || t.status === 'review') && isAway(known.get(t.assignee) || loadAgent(t.assignee), cfg)) });
  let unowned = []; try { unowned = unownedChanges(cfg); } catch {}
  const q = readQueue();
  return {
    project: cfg.project, version: VERSION, generatedAt: nowIso(), manager: cfg.manager, ttlMinutes: cfg.heartbeatTtlMinutes,
    agents, tasks: [...live, ...done].map(slim), queue: q.filter((x) => ['open', 'pending'].includes(x.status)), recentDecided: q.filter((x) => !['open', 'pending'].includes(x.status)).slice(-8).reverse(),
    autonomy: { office: cfg.autonomy || 'balanced', levels: AUTONOMY },
    debates: readDebates().slice(-20).reverse().map((d) => (d.status === 'positions' ? { ...d, positions: Object.fromEntries(Object.keys(d.positions).map((k) => [k, { hidden: true }])) } : { ...d, split: debateSplit(d) })),
    breakRoom: readBreak().slice(-30).reverse(),
    messages: readMsgs().slice(-60).reverse().map((m) => ({ ...m, status: (m.ackedBy || []).length ? 'acked' : (m.readBy || []).length ? 'read' : 'sent' })),
    control: (() => { const c = readControl(); const grants = Object.fromEntries(Object.entries(c.grants || {}).filter(([, g]) => !g.until || ms(g.until) > Date.now())); return { paused: !!c.paused, pauseReason: c.pauseReason || '', pausedAgents: c.pausedAgents || {}, grants, grantable: GRANTABLE, never: [...NEVER_DELEGATE], listen: Object.fromEntries(Object.entries(c.listen || {}).filter(([, v]) => ms(v.until) > Date.now())) }; })(),
    roster: Object.entries(cfg.agents).map(([k, v]) => ({ id: k, tool: v.tool, trust: v.trust, cost: v.cost || 'standard', strengths: v.strengths || [], headless: !!v.headless?.enabled })), activity: readActivity(60).reverse(), decisions: readDecisions().slice(-12).reverse(), context: contextFiles(), unowned,
    counts: { todo: live.filter((t) => t.status === 'todo').length, doing: live.filter((t) => t.status === 'doing').length, review: live.filter((t) => t.status === 'review').length, blocked: live.filter((t) => t.status === 'blocked').length, done: tasks.filter((t) => t.status === 'done').length },
  };
}
function cmdBoard(a) {
  const s = computeState();
  if (a.json) return JSON.stringify(s, null, 2);
  const L = [`Agent Office · ${s.project} · manager ${s.manager} · ${s.counts.doing} doing, ${s.counts.review} review, ${s.counts.todo} todo, ${s.counts.blocked} blocked, ${s.counts.done} done`];
  L.push('AGENTS');
  for (const g of s.agents) {
    const dot = g.status === 'active' ? '●' : g.status === 'stale' ? '◐' : '○';
    L.push(`  ${dot} ${g.id}${g.manager ? ' (MGR)' : ''} ${g.never ? 'never clocked in' : g.status + ' ' + ago(g.lastHeartbeat)}${g.lowUsage ? ' · LOW USAGE' : ''}${g.task ? ` · ${g.task.id} ${clip(g.task.title, 40)}` : ''}${g.lastFile ? ` · last ${g.lastFile}` : ''}`);
  }
  if (s.queue.length) { L.push(`NEEDS YOU (${s.queue.length})`); for (const x of s.queue) L.push(`  ${x.id} ${x.type}${x.action ? ' ' + x.action : ''} from ${x.from}${x.task ? ' (' + x.task + ')' : ''}: ${clip(x.text || x.detail, 100)}`); }
  for (const st of ['doing', 'review', 'blocked', 'todo']) {
    const ts = s.tasks.filter((t) => t.status === st); if (!ts.length) continue;
    L.push(st.toUpperCase());
    for (const t of ts) L.push(`  ${t.id}${t.risk !== 'normal' ? ' [' + t.risk + ']' : ''} ${clip(t.title, 60)} → ${t.assignee || 'unassigned'}${t.orphaned ? ' ⚠ ORPHANED' : ''}${t.plan.length ? ` ${t.plan.filter((p) => p.done).length}/${t.plan.length}` : ''}${t.depsOpen.length ? ' (needs ' + t.depsOpen.join(',') + ')' : ''}${st === 'review' ? ' reviewer ' + (t.reviewer || '?') : ''}${t.blockedReason ? ': ' + clip(t.blockedReason, 50) : ''}`);
  }
  const done = s.tasks.filter((t) => t.status === 'done').slice(0, 5);
  if (done.length) L.push(`DONE (latest) ${done.map((t) => t.id).join(', ')}`);
  if (s.unowned.length) L.push(`UNOWNED CHANGES ${s.unowned.slice(0, 8).join(', ')}${s.unowned.length > 8 ? '…' : ''}`);
  const stale = s.context.filter((c) => c.stale); if (stale.length) L.push(`STALE CONTEXT ${stale.map((c) => c.name).join(', ')}`);
  return L.join('\n');
}
function cmdLog(a) {
  const n = Number(a.n || 40);
  return readActivity(n).map((e) => `${e.at.slice(5, 16).replace('T', ' ')} ${String(e.agent || '').padEnd(12)} ${e.event}${e.task ? ' ' + e.task : ''}${e.detail ? ': ' + clip(e.detail, 100) : ''}`).join('\n') || 'No activity yet.';
}
function cmdAgent(a) {
  const sub = a._.shift() || 'list';
  const cfg = loadConfig();
  if (sub === 'list') {
    return Object.entries(cfg.agents).map(([k, v]) => { const ag = loadAgent(k); return `${k.padEnd(14)} ${String(v.trust).padEnd(7)} ${agentStatus(ag, cfg).padEnd(8)} ${v.tool}  cost ${v.cost || 'standard'}  strengths: ${(v.strengths || []).join(', ')}${v.headless?.enabled ? '  headless: on' : ''}${isManager(cfg, k) ? '  MANAGER' : ''}`; }).join('\n') + `\nAdd any agent: ${CMD} agent add <name> --tool <tool> --strengths a,b [--cost low|standard|premium]`;
  }
  if (sub === 'add') {
    const by = humanOrGranted(a, 'manage-agents');
    const name = normId(a._[0] || fail('Agent name?', `${CMD} agent add cursor --tool cursor --strengths frontend,css`));
    if (cfg.agents[family(name)]) fail(`${family(name)} already exists.`, `Edit it: ${CMD} agent set ${family(name)} …`);
    const pf = TOOL_PROFILES[family(name)];
    return withLock(() => {
      const raw = readJson(P('config.json'), {}); raw.agents = raw.agents || {};
      raw.agents[family(name)] = { tool: a.tool || pf?.tool || name, strengths: listArg(a.strengths || pf?.strengths), trust: by === 'human' && a.trust ? a.trust : 'low', cost: a.cost || pf?.cost || 'standard', model: a.model || null, maxQueue: a.maxQueue ? Number(a.maxQueue) : null, headless: { enabled: false, command: '' } };
      saveConfig(raw); activity({ agent: by, event: 'agent-add', detail: name });
      return `✓ ${family(name)} joined the office (trust ${raw.agents[family(name)].trust}). Tell it: "read AGENTS.md and clock in as ${family(name)}". ${pf?.rule || pf?.block ? `Run init --tools ${family(name)} to add its rule file.` : ''}`;
    });
  }
  if (sub === 'remove') {
    requireHuman();
    const name = family(normId(a._[0] || fail('Which agent?')));
    const busy = listTasks().filter((t) => t.assignee && family(t.assignee) === name && ['doing', 'review'].includes(t.status));
    if (busy.length) fail(`${name} still owns ${busy.map((t) => t.id).join(', ')}.`, 'Hand them off or let them finish first.');
    if (family(cfg.manager) === name) fail(`${name} is the manager.`, `Pick another manager first: ${CMD} agent set <id> --manager`);
    return withLock(() => { const raw = readJson(P('config.json'), {}); delete raw.agents?.[name]; saveConfig(raw); activity({ agent: 'human', event: 'agent-remove', detail: name }); return `✓ ${name} removed from the roster (its history stays).`; });
  }
  if (sub === 'set') {
    const target = normId(a._[0] || fail('Which agent?'));
    const by = a.as ? normId(a.as) : (process.env.OFFICE_AGENT ? normId(process.env.OFFICE_AGENT) : 'human');
    const humanOnly = a.trust !== undefined || a.manager !== undefined || a.headless !== undefined || a.headlessCommand !== undefined;
    if (humanOnly) requireHuman(); else if (by !== 'human') humanOrGranted(a, 'manage-agents');
    return withLock(() => {
      const raw = readJson(P('config.json'), {}); raw.agents = raw.agents || structuredClone(DEFAULT_AGENTS);
      const fam = family(target);
      const ag = raw.agents[fam] = raw.agents[fam] || { tool: fam, strengths: [], trust: 'low', headless: { enabled: false, command: '' } };
      const ch = [];
      if (a.trust !== undefined) { if (!['low', 'normal', 'high'].includes(a.trust)) fail('--trust low|normal|high'); ag.trust = a.trust; ch.push('trust'); }
      if (a.strengths !== undefined) { ag.strengths = listArg(a.strengths).map((s) => s.toLowerCase()); ch.push('strengths'); }
      if (a.tool !== undefined) { ag.tool = a.tool; ch.push('tool'); }
      if (a.cost !== undefined) { if (!['low', 'standard', 'premium'].includes(a.cost)) fail('--cost low|standard|premium'); ag.cost = a.cost; ch.push('cost'); }
      if (a.model !== undefined) { ag.model = a.model; ch.push('model'); }
      if (a.maxQueue !== undefined) { ag.maxQueue = Number(a.maxQueue) || null; ch.push('max-queue'); }
      if (a.headless !== undefined) { ag.headless = ag.headless || {}; ag.headless.enabled = ['on', 'true', '1', 'yes'].includes(String(a.headless).toLowerCase()); ch.push('headless'); }
      if (a.headlessCommand !== undefined) { if (!String(a.headlessCommand).includes('{prompt}')) fail('The headless command must contain {prompt}.', 'Example: codex exec --full-auto "{prompt}"'); ag.headless = ag.headless || {}; ag.headless.command = a.headlessCommand; ch.push('headless-command'); }
      if (a.manager !== undefined) { raw.manager = fam; ch.push('manager'); }
      if (!ch.length) fail('Nothing to set.', '--trust, --strengths, --tool, --manager, --headless on|off, --headless-command');
      saveConfig(raw);
      activity({ agent: by, event: 'agent-set', detail: `${fam}: ${ch.join(', ')}` });
      return `✓ ${fam} updated (${ch.join(', ')}).`;
    });
  }
  fail(`Unknown agent subcommand '${sub}'.`, 'agent list | agent set <id> ...');
}

// ---------------------------------------------------------------- maintenance
function maybeAutoGc(cfg) {
  try { const s = readJson(P('counters.json'), {}); if (Date.now() - ms(s.lastGc) > 24 * 3600 * 1000) cmdGc({ quiet: true }); } catch {}
}
function cmdGc(a = {}) {
  const cfg = loadConfig(); const out = [];
  withLock(() => {
    let archived = 0;
    const done = listTasks().filter((t) => ['done', 'cancelled'].includes(t.status)).sort((x, y) => ms(y.completedAt || y.updatedAt) - ms(x.completedAt || x.updatedAt));
    for (const t of done.slice(cfg.doneVisible)) {
      if (Date.now() - ms(t.completedAt || t.updatedAt) < 3 * 24 * 3600 * 1000) continue;
      writeJson(P('archive', `${t.id}.json`), t); fs.rmSync(P('tasks', `${t.id}.json`), { force: true }); archived++;
      const refs = git(['for-each-ref', '--format=%(refname)', `refs/agent-office/${t.id}/`], { allowFail: true }) || '';
      for (const r of refs.split('\n').filter(Boolean)) git(['update-ref', '-d', r], { allowFail: true });
    }
    if (archived) out.push(`archived ${archived} finished tasks`);
    let off = 0;
    for (const ag of listAgents()) if (ag.clockedIn && Date.now() - ms(ag.lastHeartbeat) > 24 * 3600 * 1000) { ag.clockedIn = false; saveAgent(ag); off++; }
    if (off) { const ids = new Set(listAgents().filter((x) => !x.clockedIn).map((x) => x.id)); writeClaims(readClaims().filter((c) => c.task || !ids.has(c.agent))); out.push(`clocked out ${off} agents idle >24h`); }
    const msgs = readMsgs(); const keep = msgs.filter((m) => Date.now() - ms(m.at) < 14 * 24 * 3600 * 1000 || !(m.readBy || []).length);
    if (keep.length !== msgs.length) { writeJson(P('messages.json'), keep); out.push(`pruned ${msgs.length - keep.length} old messages`); }
    const q = readQueue(); const qk = q.filter((x) => ['open', 'pending'].includes(x.status) || Date.now() - ms(x.decidedAt || x.at) < 30 * 24 * 3600 * 1000);
    if (qk.length !== q.length) writeQueue(qk);
    const ss = sessionsGet(); let sn = 0; for (const [k, v] of Object.entries(ss)) if (Date.now() - ms(v.at) > 7 * 24 * 3600 * 1000) { delete ss[k]; sn++; } if (sn) writeJson(P('sessions.json'), ss);
    try { const f = P('activity.jsonl'); if (fs.statSync(f).size > 2 * 1024 * 1024) { renameRetry(f, P('activity.1.jsonl')); out.push('rotated activity log'); } } catch {}
    try { for (const f of fs.readdirSync(P('runs'))) if (Date.now() - fs.statSync(P('runs', f)).mtimeMs > 14 * 24 * 3600 * 1000) fs.rmSync(P('runs', f), { force: true }); } catch {}
    const c = readJson(P('counters.json'), {}); c.lastGc = nowIso(); writeJson(P('counters.json'), c);
  });
  return a.quiet ? '' : out.length ? `✓ gc: ${out.join('; ')}.` : '✓ gc: nothing to clean.';
}

// ---------------------------------------------------------------- install
const pointerText = (id) => `This repo uses the Agent Office multi-agent protocol. Before any work, read the Agent Office section of AGENTS.md (full rules: ${REL_DIR}/PROTOCOL.md) and clock in:\n\n\`${CMD} clock-in --as ${id}\`\n\nStay inside your task scope, checkpoint after every step, never push/deploy/migrate/install without approval. When idle and asked to stay available, run \`${CMD} wait --as ${id}\` (no tokens while waiting).\n`;
const TOOL_PROFILES = {
  claude: { tool: 'claude-code', strengths: DEFAULT_AGENTS.claude.strengths, cost: 'premium' },
  antigravity: { tool: 'antigravity', strengths: DEFAULT_AGENTS.antigravity.strengths, cost: 'standard' },
  codex: { tool: 'codex', strengths: DEFAULT_AGENTS.codex.strengths, cost: 'standard' },
  gemini: { tool: 'gemini-cli', strengths: DEFAULT_AGENTS.gemini.strengths, cost: 'low' },
  cursor: { tool: 'cursor', strengths: ['frontend', 'refactor', 'ui'], rule: ['.cursor/rules/agent-office.mdc', (id) => `---\ndescription: Agent Office multi-agent protocol\nalwaysApply: true\n---\n\n${pointerText(id)}`], mcp: ['.cursor/mcp.json', 'mcpServers'] },
  windsurf: { tool: 'windsurf', strengths: ['frontend', 'refactor'], rule: ['.windsurf/rules/agent-office.md', (id) => `---\ntrigger: always_on\n---\n\n${pointerText(id)}`] },
  cline: { tool: 'cline', strengths: ['backend', 'scripts'], rule: ['.clinerules/agent-office.md', (id) => pointerText(id)] },
  roo: { tool: 'roo-code', strengths: ['backend', 'refactor'], rule: ['.roo/rules/agent-office.md', (id) => pointerText(id)] },
  kiro: { tool: 'kiro', strengths: ['specs', 'backend'], rule: ['.kiro/steering/agent-office.md', (id) => `---\ninclusion: always\n---\n\n${pointerText(id)}`] },
  copilot: { tool: 'github-copilot', strengths: ['tests', 'refactor'], block: '.github/copilot-instructions.md', mcp: ['.vscode/mcp.json', 'servers'] },
  opencode: { tool: 'opencode', strengths: ['backend', 'scripts'] },
  amp: { tool: 'amp', strengths: ['refactor', 'backend'] },
  qwen: { tool: 'qwen-code', strengths: ['scripts', 'tests'], cost: 'low' },
  droid: { tool: 'factory-droid', strengths: ['backend', 'tests'] },
  aider: { tool: 'aider', strengths: ['refactor'], manual: 'Aider does not auto-read AGENTS.md: start it with "aider --read AGENTS.md".' },
};
const MARK_START = '<!-- agent-office:start -->';
const MARK_END = '<!-- agent-office:end -->';
function agentsBlock(cfg) {
  return `${MARK_START}
## Agent Office (required for every AI agent here)

Several agents share this repo (${Object.keys(cfg.agents).join(', ')}, any newcomer); the manager is **${cfg.manager}**. Use the **office** skill (\`/office\`: \`.claude/skills/office/\`, \`.agents/skills/office/\`) and only its commands: \`${CMD} <command> --as <your-id>\`. Never write your own status files or scripts, never edit \`${REL_DIR}/\` or \`.agent-office/\`.

1. \`clock-in --as <id>\` first, then do what it prints. Edit only your task's scope or files you \`claim\`.
2. \`checkpoint --note … --next …\` after every step; \`submit\` to finish (it runs verify; empty "done" is refused), then take the next ready task.
3. Name nothing you haven't read or run. Unsure: \`report --status needs-context\`. Not a good fit: \`cant <task> --why …\`, the manager coaches you or moves it.
4. Reviews: \`packet <task>\`, real diff, run verify, \`review --checked <every item>\`.
5. Talk with \`msg --type question|proposal|objection|…\` and \`reply\`; settle costly disagreements with \`debate\`. Idle: Claude Code just ends its turn (it is woken); others run \`wait --as <id>\` (zero tokens). Push, deploy, migrations, installs, secrets: \`request-approval\`.

Full protocol: \`${REL_DIR}/PROTOCOL.md\`.
${MARK_END}`;
}
function upsertBlock(file, block, { create = true } = {}) {
  const exists = fs.existsSync(file);
  if (!exists && !create) return null;
  let txt = exists ? fs.readFileSync(file, 'utf8') : '';
  const s = txt.indexOf(MARK_START), e = txt.indexOf(MARK_END);
  let next;
  if (s >= 0 && e > s) next = txt.slice(0, s) + block + txt.slice(e + MARK_END.length);
  else next = (txt.trim() ? txt.replace(/\s*$/, '\n\n') : '') + block + '\n';
  if (next === txt) return 'unchanged';
  return { next, created: !exists };
}
function mergeJsonFile(file, mutate) {
  let obj = {};
  if (fs.existsSync(file)) { try { obj = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { fail(`${path.relative(ctx().root, file)} is not valid JSON; not touching it.`, 'Fix the JSON (or move it aside) and run init again.'); } }
  const before = JSON.stringify(obj);
  mutate(obj);
  return JSON.stringify(obj) === before ? null : JSON.stringify(obj, null, 2) + '\n';
}
function claudeSettingsMutate(obj) {
  obj.env = obj.env || {}; if (!obj.env.OFFICE_AGENT) obj.env.OFFICE_AGENT = 'claude';
  obj.permissions = obj.permissions || {}; obj.permissions.allow = obj.permissions.allow || [];
  const perm = `Bash(${CMD}:*)`; if (!obj.permissions.allow.includes(perm)) obj.permissions.allow.push(perm);
  obj.hooks = obj.hooks || {};
  const hc = (sub) => `node "$CLAUDE_PROJECT_DIR/${REL_TOOL}" hook ${sub}`;
  const add = (ev, matcher, sub, extra = {}) => {
    obj.hooks[ev] = obj.hooks[ev] || [];
    const cmd = hc(sub);
    if (obj.hooks[ev].some((g) => (g.hooks || []).some((h) => String(h.command || '').includes(`${REL_TOOL}" hook ${sub}`)))) return;
    const group = { hooks: [{ type: 'command', command: cmd, timeout: 30, ...extra }] }; if (matcher) group.matcher = matcher;
    obj.hooks[ev].push(group);
  };
  if (obj.hooks.PostToolUse) { obj.hooks.PostToolUse = obj.hooks.PostToolUse.filter((g) => !(g.hooks || []).some((h) => String(h.command || '').includes(`${REL_TOOL}" hook post-edit`))); if (!obj.hooks.PostToolUse.length) delete obj.hooks.PostToolUse; }
  add('SessionStart', null, 'session-start');
  add('UserPromptSubmit', null, 'prompt');
  add('PreToolUse', 'Edit|Write|MultiEdit|NotebookEdit', 'pre-edit');
  add('PostToolUse', null, 'post-tool');
  add('Stop', null, 'stop');
  add('Stop', null, 'listen', { asyncRewake: true, timeout: 86400 });
  add('SubagentStop', null, 'subagent-stop');
  add('SessionEnd', null, 'session-end');
}
function mcpEntry(fam, abs = false) { return { command: 'node', args: [abs ? toPosix(R(REL_TOOL)) : REL_TOOL, 'mcp', '--family', fam] }; }
const TOML_START = '# agent-office:start', TOML_END = '# agent-office:end';
function codexToml(existing) {
  const hasShellPolicy = /^\s*\[shell_environment_policy\]/m.test(existing.replace(new RegExp(`${TOML_START}[\\s\\S]*?${TOML_END}`), ''));
  return `${TOML_START}\n[mcp_servers.agent-office]\ncommand = "node"\nargs = ["${REL_TOOL}", "mcp", "--family", "codex"]\n${hasShellPolicy ? '# add OFFICE_AGENT = "codex" to your [shell_environment_policy] set table\n' : '\n[shell_environment_policy]\nset = { OFFICE_AGENT = "codex" }\n'}${TOML_END}`;
}
function hookScript(name) {
  return `#!/bin/sh\n# agent-office ${name} hook (installed by ${REL_TOOL} init)\nROOT="$(git rev-parse --show-toplevel)"\nif [ -x "$0.pre-agent-office" ]; then "$0.pre-agent-office" "$@" || exit $?; fi\nif [ -f "$ROOT/${REL_TOOL}" ] && command -v node >/dev/null 2>&1; then node "$ROOT/${REL_TOOL}" hook ${name} "$@" || exit $?; fi\nexit 0\n`;
}
function hooksDir() {
  const custom = git(['config', '--get', 'core.hooksPath'], { allowFail: true });
  if (custom) return { custom: true, dir: path.resolve(ctx().root, custom) };
  return { custom: false, dir: path.resolve(ctx().root, git(['rev-parse', '--git-path', 'hooks'])) };
}
function assetPath(name) {
  for (const c of [path.join(SCRIPT_DIR, name), path.join(SCRIPT_DIR, '..', 'assets', name)]) if (fs.existsSync(c)) return c;
  return null;
}
function cmdInit(a) {
  const c = ctx(); const dry = !!a.dryRun; const plan = []; const manual = [];
  const tools = listArg(a.tools || 'claude,antigravity').map((x) => x.toLowerCase());
  const doWrite = (rel, content, label) => { plan.push(`${label || 'write'} ${rel}`); if (!dry) writeText(R(rel), content); };
  const cfgFile = path.join(c.state, 'config.json');
  let raw = fs.existsSync(cfgFile) ? readJson(cfgFile, {}) : null;
  if (!raw) {
    raw = structuredClone(DEFAULT_CONFIG); raw.project = path.basename(c.main);
    raw.agents = Object.fromEntries(Object.entries(DEFAULT_AGENTS).filter(([k]) => tools.includes(k)));
    for (const tl of tools) { const pf = TOOL_PROFILES[tl]; if (!raw.agents[tl]) raw.agents[tl] = { tool: pf?.tool || tl, strengths: pf?.strengths || [], trust: pf ? 'normal' : 'low', cost: pf?.cost || 'standard', headless: { enabled: false, command: '' } }; else raw.agents[tl].cost = raw.agents[tl].cost || pf?.cost || 'standard'; }
    if (a.manager) raw.manager = normId(a.manager);
    if (!raw.agents[family(raw.manager)]) raw.agents[family(raw.manager)] = { tool: raw.manager, strengths: ['review'], trust: 'high', headless: { enabled: false, command: '' } };
    plan.push('create .agent-office/ (gitignored state)');
    if (!dry) { fs.mkdirSync(c.state, { recursive: true }); writeJson(cfgFile, raw); }
  } else {
    if (a.manager) { raw.manager = normId(a.manager); if (!dry) writeJson(cfgFile, raw); plan.push(`manager → ${raw.manager}`); }
    plan.push('keep existing .agent-office/ state');
  }
  const cfg = { ...structuredClone(DEFAULT_CONFIG), ...raw, agents: raw.agents };
  // tool files
  const destDir = R(REL_DIR);
  if (path.resolve(SCRIPT_DIR) !== path.resolve(destDir)) {
    let curVer = null; try { curVer = (fs.readFileSync(R(REL_TOOL), 'utf8').match(/const VERSION = '([^']+)'/) || [])[1]; } catch {}
    if (!curVer || a.force || cmpVer(VERSION, curVer) >= 0) {
      for (const [src, name] of [[SCRIPT_PATH, 'office.mjs'], [assetPath('dashboard.html'), 'dashboard.html'], [assetPath('PROTOCOL.md'), 'PROTOCOL.md']]) {
        if (!src) { manual.push(`Missing ${name} next to the installer; copy it into ${REL_DIR}/ manually.`); continue; }
        const dst = path.join(destDir, name);
        if (fs.existsSync(dst) && fs.readFileSync(dst).equals(fs.readFileSync(src))) continue;
        plan.push(`${fs.existsSync(dst) ? 'update' : 'install'} ${REL_DIR}/${name}`);
        if (!dry) { fs.mkdirSync(destDir, { recursive: true }); fs.copyFileSync(src, dst); }
      }
    } else plan.push(`keep ${REL_DIR}/ (installed version ${curVer} is newer than ${VERSION})`);
  }
  if (!dry && path.resolve(SCRIPT_DIR) !== path.resolve(destDir)) { try { writeManifest(); } catch {} }
  // gitignore
  const gi = R('.gitignore'); const giTxt = fs.existsSync(gi) ? fs.readFileSync(gi, 'utf8') : '';
  if (!/^\/?\.agent-office\/?\s*$/m.test(giTxt)) doWrite('.gitignore', (giTxt && !giTxt.endsWith('\n') ? giTxt + '\n' : giTxt) + '\n# Agent Office live state (per machine)\n.agent-office/\n', 'update');
  // entry files
  const blk = agentsBlock(cfg);
  const ag = upsertBlock(R('AGENTS.md'), blk);
  if (ag && ag !== 'unchanged') doWrite('AGENTS.md', ag.next, ag.created ? 'create' : 'update');
  if (tools.includes('claude')) {
    const cm = R('CLAUDE.md'); const cmTxt = fs.existsSync(cm) ? fs.readFileSync(cm, 'utf8') : '';
    if (!/^@AGENTS\.md\s*$/m.test(cmTxt)) doWrite('CLAUDE.md', (cmTxt.trim() ? cmTxt.replace(/\s*$/, '\n\n') : '') + '# Shared agent rules (Agent Office protocol is inside)\n@AGENTS.md\n', cmTxt ? 'update' : 'create');
    const st = mergeJsonFile(R('.claude/settings.json'), claudeSettingsMutate); if (st) doWrite('.claude/settings.json', st, fs.existsSync(R('.claude/settings.json')) ? 'update' : 'create');
    const mj = mergeJsonFile(R('.mcp.json'), (o) => { o.mcpServers = o.mcpServers || {}; if (!o.mcpServers['agent-office']) o.mcpServers['agent-office'] = mcpEntry('claude'); }); if (mj) doWrite('.mcp.json', mj, fs.existsSync(R('.mcp.json')) ? 'update' : 'create');
  }
  if (tools.includes('antigravity') || tools.includes('gemini')) {
    const gb = upsertBlock(R('GEMINI.md'), `${MARK_START}\n## Agent Office\nThis repo uses the Agent Office multi-agent protocol. Read and follow the Agent Office section of AGENTS.md before doing anything: clock in first with \`${CMD} clock-in --as ${tools.includes('antigravity') ? 'antigravity' : 'gemini'}\`.\n${MARK_END}`);
    if (gb && gb !== 'unchanged') doWrite('GEMINI.md', gb.next, gb.created ? 'create' : 'update');
  }
  for (const [rf, h] of [['.claude/skills/office/SKILL.md', 'claude'], ['.agents/skills/office/SKILL.md', 'antigravity']]) {
    if (h === 'claude' && !tools.includes('claude')) continue;
    if (h === 'antigravity' && !tools.includes('antigravity')) continue;
    const want = officeSkill(h); let cur = ''; try { cur = fs.readFileSync(R(rf), 'utf8'); } catch {}
    if (cur && !cur.includes('# Agent Office: the only way to work in this repo')) { manual.push(`${rf} exists and was not written by Agent Office; left alone. Rename yours to install the /office skill.`); continue; }
    if (cur !== want) doWrite(rf, want, cur ? 'update' : 'create');
  }
  if (tools.includes('antigravity')) {
    const hf = R('.agents/hooks.json'); let hj = {}; let hjOk = true;
    if (fs.existsSync(hf)) { try { hj = JSON.parse(fs.readFileSync(hf, 'utf8')); } catch { hjOk = false; manual.push('.agents/hooks.json is not valid JSON; Agent Office hooks for the Antigravity CLI were not added.'); } }
    if (hjOk) { const want = JSON.parse(agyHooksJson()); const merged = { ...hj, 'agent-office': want['agent-office'] }; const next = JSON.stringify(merged, null, 2) + '\n'; const curTxt = fs.existsSync(hf) ? fs.readFileSync(hf, 'utf8') : ''; if (curTxt !== next) doWrite('.agents/hooks.json', next, curTxt ? 'update' : 'create'); }
  }
  if (tools.includes('codex')) { const ch = mergeJsonFile(R('.codex/hooks.json'), codexHooksMutate); if (ch) doWrite('.codex/hooks.json', ch, fs.existsSync(R('.codex/hooks.json')) ? 'update' : 'create'); manual.push('Codex runs project hooks only after you trust them: open /hooks in Codex once and approve the agent-office hooks.'); }
  if (tools.includes('antigravity')) {
    const rule = `---\ntrigger: always_on\n---\n\n# Agent Office (always on)\n\nThis repo uses the Agent Office multi-agent protocol. Before any work, follow the office skill (/office, in .agents/skills/office/SKILL.md) and the Agent Office section of @../../AGENTS.md, then clock in:\n\n\`${CMD} clock-in --as antigravity\`\n\nCheckpoint after every step, stay inside your task scope, never push/deploy/migrate/install without approval.\n`;
    const rf = '.agents/rules/agent-office.md'; let cur = ''; try { cur = fs.readFileSync(R(rf), 'utf8'); } catch {}
    if (cur !== rule) doWrite(rf, rule, cur ? 'update' : 'create');
    manual.push(`Antigravity MCP (optional; the CLI works without it). Antigravity's MCP config is global, so it points at ONE repo. Add in Antigravity → MCP servers → raw config:\n  "agent-office": ${JSON.stringify(mcpEntry('antigravity', true))}`);
  }
  if (tools.includes('codex')) {
    const ct = R('.codex/config.toml'); const ctTxt = fs.existsSync(ct) ? fs.readFileSync(ct, 'utf8') : '';
    const block = codexToml(ctTxt);
    let next;
    if (ctTxt.includes(TOML_START) && ctTxt.includes(TOML_END)) next = ctTxt.replace(new RegExp(`${TOML_START}[\\s\\S]*?${TOML_END}`), block);
    else if (/^\s*\[mcp_servers\.agent-office\]/m.test(ctTxt)) next = ctTxt;
    else next = (ctTxt.trim() ? ctTxt.replace(/\s*$/, '\n\n') : '') + block + '\n';
    if (next !== ctTxt) doWrite('.codex/config.toml', next, ctTxt ? 'update' : 'create');
    manual.push('Codex loads .codex/config.toml only for trusted projects: trust this project in Codex once.');
  }
  if (tools.includes('gemini')) {
    const gs = mergeJsonFile(R('.gemini/settings.json'), (o) => { o.mcpServers = o.mcpServers || {}; if (!o.mcpServers['agent-office']) o.mcpServers['agent-office'] = mcpEntry('gemini'); }); if (gs) doWrite('.gemini/settings.json', gs, fs.existsSync(R('.gemini/settings.json')) ? 'update' : 'create');
  }
  for (const tl of tools) {
    const pf = TOOL_PROFILES[tl]; if (!pf || ['claude', 'antigravity', 'codex', 'gemini'].includes(tl)) continue;
    if (pf.rule) { const [rf, fn] = pf.rule; const want = fn(tl); let cur = ''; try { cur = fs.readFileSync(R(rf), 'utf8'); } catch {} if (cur !== want) doWrite(rf, want, cur ? 'update' : 'create'); }
    if (pf.block) { const b = upsertBlock(R(pf.block), `${MARK_START}\n## Agent Office\n${pointerText(tl)}${MARK_END}`); if (b && b !== 'unchanged') doWrite(pf.block, b.next, b.created ? 'create' : 'update'); }
    if (pf.mcp) { const [mf, key] = pf.mcp; const out = mergeJsonFile(R(mf), (o) => { o[key] = o[key] || {}; if (!o[key]['agent-office']) o[key]['agent-office'] = key === 'servers' ? { type: 'stdio', ...mcpEntry(tl) } : mcpEntry(tl); }); if (out) doWrite(mf, out, fs.existsSync(R(mf)) ? 'update' : 'create'); }
    if (pf.manual) manual.push(pf.manual);
  }
  const unknown = tools.filter((t) => !TOOL_PROFILES[t]); if (unknown.length) manual.push(`${unknown.join(', ')}: registered with trust low. They read AGENTS.md if the tool supports it; otherwise point them at it. Raise trust as they prove themselves: ${CMD} agent set <id> --trust normal`);
  // knowledge
  if (!fs.existsSync(R(DECISIONS_REL))) doWrite(DECISIONS_REL, DECISIONS_TEMPLATE, 'create');
  if (!fs.existsSync(R(CONTEXT_REL, 'README.md'))) doWrite(`${CONTEXT_REL}/README.md`, `# Context shelf\n\nShort, verified notes about parts of the codebase, read by agents before working there. Each file declares what code it covers and when it was last verified; the dashboard flags it STALE when that code changes. Stale notes are worse than none: re-verify or fix them.\n\nCreate: \`${CMD} context new <name> --covers "src/area/**" --as <id>\`\nVerify after checking it against the code: \`${CMD} context verify <name> --as <id>\`\n`, 'create');
  // git hooks
  const hd = hooksDir();
  if (hd.custom) manual.push(`core.hooksPath is set (${toPosix(path.relative(c.root, hd.dir))}), e.g. husky. Add these lines to your pre-commit and pre-push hooks:\n  node "$(git rev-parse --show-toplevel)/${REL_TOOL}" hook pre-commit\n  node "$(git rev-parse --show-toplevel)/${REL_TOOL}" hook pre-push "$@"`);
  else for (const name of ['pre-commit', 'pre-push']) {
    const f = path.join(hd.dir, name); const cur = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null;
    if (cur && cur.includes('agent-office')) { if (cur !== hookScript(name)) { plan.push(`update git hook ${name}`); if (!dry) { fs.writeFileSync(f, hookScript(name)); fs.chmodSync(f, 0o755); } } continue; }
    plan.push(`install git hook ${name}${cur ? ' (your existing hook is kept and runs first)' : ''}`);
    if (!dry) { fs.mkdirSync(hd.dir, { recursive: true }); if (cur) fs.renameSync(f, f + '.pre-agent-office'); fs.writeFileSync(f, hookScript(name)); fs.chmodSync(f, 0o755); }
  }
  if (!git(['config', 'user.email'], { allowFail: true })) manual.push('git user.email is not set; agent commits will fail until you set it (git config user.email "you@example.com").');
  if (!dry) { CFG_CACHE = null; activity({ agent: 'human', event: 'init', detail: `v${VERSION}` }); }
  return [`${dry ? 'DRY RUN, nothing written. Would:' : `✓ Agent Office ${VERSION} installed in ${path.basename(c.main)}.`}`, ...plan.map((p) => '  • ' + p),
    manual.length ? '\nManual steps:\n' + manual.map((m) => '  • ' + m).join('\n') : '',
    dry ? '' : `\nNext:\n  1. Commit the shared files: AGENTS.md, CLAUDE.md, GEMINI.md, ${REL_DIR}/, docs/agents/, .claude/settings.json, .mcp.json, .codex/, .gemini/, .agents/rules/.\n  2. Open the live board: ${CMD} serve\n  3. In any agent: "clock in". Claude Code clocks in automatically.\n  4. Check setup any time: ${CMD} doctor`].filter(Boolean).join('\n');
}
function cmpVer(a, b) { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); return 0; }
function cmdUninstall(a) {
  const c = ctx(); const plan = []; const dry = !a.yes;
  const act = (label, fn) => { plan.push(label); if (!dry) { try { fn(); } catch (e) { plan.push(`  (failed: ${e.message})`); } } };
  for (const f of ['AGENTS.md', 'GEMINI.md']) {
    const p = R(f); if (!fs.existsSync(p)) continue; const txt = fs.readFileSync(p, 'utf8'); const s = txt.indexOf(MARK_START), e = txt.indexOf(MARK_END);
    if (s >= 0 && e > s) act(`remove Agent Office section from ${f}`, () => { const n = (txt.slice(0, s) + txt.slice(e + MARK_END.length)).replace(/\n{3,}/g, '\n\n').trim(); if (n) fs.writeFileSync(p, n + '\n'); else fs.rmSync(p); });
  }
  const cm = R('CLAUDE.md'); if (fs.existsSync(cm)) { const txt = fs.readFileSync(cm, 'utf8'); if (txt.includes('# Shared agent rules (Agent Office protocol is inside)')) act('remove @AGENTS.md import from CLAUDE.md', () => { const n = txt.replace(/\n?# Shared agent rules \(Agent Office protocol is inside\)\n@AGENTS\.md\n?/, '\n').trim(); if (n) fs.writeFileSync(cm, n + '\n'); else fs.rmSync(cm); }); }
  for (const sk of ['.claude/skills/office/SKILL.md', '.agents/skills/office/SKILL.md']) { const p = R(sk); if (fs.existsSync(p) && fs.readFileSync(p, 'utf8').includes('# Agent Office: the only way to work in this repo')) act(`delete ${sk}`, () => { fs.rmSync(p); for (const d of [path.dirname(p), path.dirname(path.dirname(p))]) { try { fs.rmdirSync(d); } catch {} } }); }
  { const p = R('.agents/hooks.json'); if (fs.existsSync(p)) { try { const o = JSON.parse(fs.readFileSync(p, 'utf8')); if (o['agent-office']) act('remove agent-office hooks from .agents/hooks.json', () => { delete o['agent-office']; if (Object.keys(o).length) fs.writeFileSync(p, JSON.stringify(o, null, 2) + '\n'); else fs.rmSync(p); }); } catch {} } }
  { const p = R('.codex/hooks.json'); if (fs.existsSync(p)) { try { const o = JSON.parse(fs.readFileSync(p, 'utf8')); let hit = false; for (const ev of Object.keys(o.hooks || {})) { const n = o.hooks[ev].filter((g) => !(g.hooks || []).some((h) => String(h.command || '').includes('--harness codex'))); if (n.length !== o.hooks[ev].length) hit = true; o.hooks[ev] = n; if (!n.length) delete o.hooks[ev]; } if (hit) act('remove agent-office hooks from .codex/hooks.json', () => { if (Object.keys(o.hooks || {}).length) fs.writeFileSync(p, JSON.stringify(o, null, 2) + '\n'); else fs.rmSync(p); }); } catch {} } }
  for (const rf of ['.agents/rules/agent-office.md', ...Object.values(TOOL_PROFILES).filter((x) => x.rule).map((x) => x.rule[0])]) if (fs.existsSync(R(rf))) act(`delete ${rf}`, () => fs.rmSync(R(rf)));
  { const p = R('.github/copilot-instructions.md'); if (fs.existsSync(p)) { const txt = fs.readFileSync(p, 'utf8'); const s0 = txt.indexOf(MARK_START), e0 = txt.indexOf(MARK_END); if (s0 >= 0 && e0 > s0) act('remove Agent Office section from .github/copilot-instructions.md', () => { const nn = (txt.slice(0, s0) + txt.slice(e0 + MARK_END.length)).trim(); if (nn) fs.writeFileSync(p, nn + '\n'); else fs.rmSync(p); }); } }
  for (const [f, key] of [['.cursor/mcp.json', 'mcpServers'], ['.vscode/mcp.json', 'servers']]) { const p = R(f); if (fs.existsSync(p)) { try { const o = JSON.parse(fs.readFileSync(p, 'utf8')); if (o[key]?.['agent-office']) act(`remove agent-office from ${f}`, () => { delete o[key]['agent-office']; fs.writeFileSync(p, JSON.stringify(o, null, 2) + '\n'); }); } catch {} } }
  const sj = R('.claude/settings.json'); if (fs.existsSync(sj)) act('remove Agent Office hooks/env/permission from .claude/settings.json', () => { const o = JSON.parse(fs.readFileSync(sj, 'utf8')); if (o.env?.OFFICE_AGENT === 'claude') delete o.env.OFFICE_AGENT; if (o.env && !Object.keys(o.env).length) delete o.env; if (o.permissions?.allow) o.permissions.allow = o.permissions.allow.filter((x) => !x.includes(REL_TOOL)); for (const ev of Object.keys(o.hooks || {})) { o.hooks[ev] = o.hooks[ev].filter((g) => !(g.hooks || []).some((h) => String(h.command || '').includes(REL_TOOL))); if (!o.hooks[ev].length) delete o.hooks[ev]; } if (o.hooks && !Object.keys(o.hooks).length) delete o.hooks; fs.writeFileSync(sj, JSON.stringify(o, null, 2) + '\n'); });
  for (const f of ['.mcp.json', '.gemini/settings.json']) { const p = R(f); if (fs.existsSync(p)) { try { const o = JSON.parse(fs.readFileSync(p, 'utf8')); if (o.mcpServers?.['agent-office']) act(`remove agent-office MCP server from ${f}`, () => { delete o.mcpServers['agent-office']; fs.writeFileSync(p, JSON.stringify(o, null, 2) + '\n'); }); } catch {} } }
  const ct = R('.codex/config.toml'); if (fs.existsSync(ct)) { const txt = fs.readFileSync(ct, 'utf8'); if (txt.includes(TOML_START)) act('remove agent-office block from .codex/config.toml', () => fs.writeFileSync(ct, txt.replace(new RegExp(`\\n?${TOML_START}[\\s\\S]*?${TOML_END}\\n?`), '\n'))); }
  const hd = hooksDir(); if (!hd.custom) for (const name of ['pre-commit', 'pre-push']) { const f = path.join(hd.dir, name); if (fs.existsSync(f) && fs.readFileSync(f, 'utf8').includes('agent-office')) act(`remove git hook ${name}${fs.existsSync(f + '.pre-agent-office') ? ' (restore your original)' : ''}`, () => { fs.rmSync(f); if (fs.existsSync(f + '.pre-agent-office')) fs.renameSync(f + '.pre-agent-office', f); }); }
  if (!dry) {
    try { const o = JSON.parse(fs.readFileSync(sj, 'utf8')); if (o.permissions?.allow && !o.permissions.allow.length) delete o.permissions.allow; if (o.permissions && !Object.keys(o.permissions).length) delete o.permissions; if (Object.keys(o).length) fs.writeFileSync(sj, JSON.stringify(o, null, 2) + '\n'); else fs.rmSync(sj); } catch {}
    try { const o = JSON.parse(fs.readFileSync(R('.mcp.json'), 'utf8')); if (Object.keys(o).length === 1 && o.mcpServers && !Object.keys(o.mcpServers).length) fs.rmSync(R('.mcp.json')); } catch {}
    for (const d of ['.agents/rules', '.agents/skills', '.agents', '.claude/skills', '.claude']) { try { fs.rmdirSync(R(d)); } catch {} } // only removes empty folders
  }
  const refs = git(['for-each-ref', '--format=%(refname)', 'refs/agent-office/'], { allowFail: true }) || '';
  if (a.purge) {
    if (refs) act(`delete ${refs.split('\n').length} snapshot refs`, () => { for (const r of refs.split('\n').filter(Boolean)) git(['update-ref', '-d', r], { allowFail: true }); });
    act('DELETE .agent-office/ (all tasks, checkpoints, messages)', () => fs.rmSync(c.state, { recursive: true, force: true }));
    act(`DELETE ${REL_DIR}/`, () => fs.rmSync(R(REL_DIR), { recursive: true, force: true }));
  } else plan.push(`keep .agent-office/ state, ${REL_DIR}/ and docs/agents/ (add --purge to delete state and the tool; docs/agents/ is always kept)`);
  return [dry ? '⚠ DRY RUN. Uninstall would:' : '✓ Uninstalled:', ...plan.map((p) => '  • ' + p), dry ? `Apply: ${CMD} uninstall --yes${a.purge ? ' --purge' : ''}` : ''].filter(Boolean).join('\n');
}
function cmdDoctor(a) {
  const L = []; let bad = 0;
  const ok = (m) => L.push(`✓ ${m}`); const wn = (m, fix) => { L.push(`⚠ ${m}${fix ? `\n    → ${fix}` : ''}`); }; const er = (m, fix) => { bad++; L.push(`✗ ${m}${fix ? `\n    → ${fix}` : ''}`); };
  NODE_MAJOR >= 18 ? ok(`node ${process.versions.node}`) : er(`node ${process.versions.node} is too old`, 'Install Node 18+');
  let c; try { c = ctx(); ok(`git repo ${c.root}${c.main !== c.root ? ` (worktree of ${c.main}; state shared)` : ''}`); } catch (e) { er(e.message, e.fix); return L.join('\n'); }
  if (!fs.existsSync(path.join(c.state, 'config.json'))) { er('not installed', `${CMD} init`); return L.join('\n'); }
  const cfg = loadConfig(); ok(`installed · manager ${cfg.manager} · agents ${Object.keys(cfg.agents).join(', ')}`);
  fs.existsSync(R(REL_TOOL)) ? ok(`${REL_TOOL} present`) : er(`${REL_TOOL} missing`, 'Run init from the skill to copy it in.');
  if (fs.existsSync(R(REL_TOOL)) && path.resolve(SCRIPT_PATH) !== path.resolve(R(REL_TOOL))) { const v = (fs.readFileSync(R(REL_TOOL), 'utf8').match(/const VERSION = '([^']+)'/) || [])[1]; if (v && cmpVer(VERSION, v) > 0) wn(`repo copy is v${v}, this is v${VERSION}`, `${CMD.replace(REL_TOOL, SCRIPT_PATH)} init  to upgrade`); }
  const gi = fs.existsSync(R('.gitignore')) ? fs.readFileSync(R('.gitignore'), 'utf8') : '';
  if (/^\/?\.agent-office\/?\s*$/m.test(gi)) ok('.agent-office/ is gitignored'); else { if (a.fix) { fs.appendFileSync(R('.gitignore'), '\n.agent-office/\n'); ok('added .agent-office/ to .gitignore'); } else er('.agent-office/ is not gitignored', 'doctor --fix'); }
  const agTxt = fs.existsSync(R('AGENTS.md')) ? fs.readFileSync(R('AGENTS.md'), 'utf8') : '';
  agTxt.includes(MARK_START) ? ok('AGENTS.md has the protocol') : er('AGENTS.md lacks the protocol block', `${CMD} init`);
  if (cfg.agents.claude) {
    const cm = fs.existsSync(R('CLAUDE.md')) ? fs.readFileSync(R('CLAUDE.md'), 'utf8') : '';
    /^@AGENTS\.md\s*$/m.test(cm) ? ok('CLAUDE.md imports AGENTS.md') : wn('CLAUDE.md does not import AGENTS.md', `${CMD} init`);
    let s = {}; try { s = JSON.parse(fs.readFileSync(R('.claude/settings.json'), 'utf8')); } catch {}
    const hooksOk = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop', 'SubagentStop'].every((ev) => (s.hooks?.[ev] || []).some((g) => (g.hooks || []).some((h) => String(h.command || '').includes(REL_TOOL))));
    hooksOk ? ok('Claude Code hooks installed (auto clock-in, live message delivery, edit guard, pause, checkpoint guard, listen mode)') : wn('Claude Code hooks incomplete', `${CMD} init`);
    (s.hooks?.Stop || []).some((g) => (g.hooks || []).some((h) => h.asyncRewake && String(h.command || '').includes('hook listen'))) ? ok(`background listener installed (idle Claude Code sessions wake up${cfg.listen?.auto === false ? '; switched OFF in config' : ''})`) : wn('background listener missing: idle Claude Code sessions will not wake up', `${CMD} sync`);
  }
  if (cfg.agents.antigravity) fs.existsSync(R('.agents/rules/agent-office.md')) ? ok('Antigravity always-on rule present') : wn('Antigravity rule missing', `${CMD} init`);
  if (cfg.agents.codex) { const t = fs.existsSync(R('.codex/config.toml')) ? fs.readFileSync(R('.codex/config.toml'), 'utf8') : ''; t.includes('mcp_servers.agent-office') ? ok('Codex MCP configured (project must be trusted in Codex)') : wn('Codex MCP not configured (CLI still works)', `${CMD} init`); }
  const drift = manifestDrift();
  if (drift === null) wn('no MANIFEST.json for the office files', `${CMD} sync`); else if (drift.length) er(`office files edited locally: ${drift.join(', ')}`, `Restore with the skill: node <skill>/scripts/office.mjs sync`); else ok('office files match their manifest');
  const raw0 = readJson(P('config.json'), {});
  (raw0.stateVersion || 0) >= STATE_VERSION ? ok(`state v${raw0.stateVersion}`) : wn(`state v${raw0.stateVersion || '1-2'} is older than v${STATE_VERSION}`, 'node <skill>/scripts/office.mjs sync');
  if (cfg.agents.claude) fs.existsSync(R('.claude/skills/office/SKILL.md')) ? ok('Claude Code /office skill present') : wn('Claude Code /office skill missing', `${CMD} sync`);
  if (cfg.agents.antigravity) fs.existsSync(R('.agents/skills/office/SKILL.md')) ? ok('Antigravity /office skill present') : wn('Antigravity /office skill missing', `${CMD} sync`);
  if (cfg.agents.antigravity) { let hj = {}; try { hj = JSON.parse(fs.readFileSync(R('.agents/hooks.json'), 'utf8')); } catch {} hj['agent-office'] ? ok('Antigravity hooks present (check they are on: Settings → Customizations → Hooks)') : wn('Antigravity hooks missing', `${CMD} sync`); }
  ok(`commit attribution: ${cfg.commitAttribution || 'notes'}${takeLeadHookPresent() ? ' (take-lead commit-msg hook detected: trailers stay off)' : ''}`);
  for (const [f, name] of [['.pre-commit-config.yaml', 'pre-commit framework'], ['lefthook.yml', 'lefthook'], ['lefthook.yaml', 'lefthook']]) if (fs.existsSync(R(f))) wn(`${name} detected: re-running its installer can replace the Agent Office git hooks`, `After "${name} install", run ${CMD} sync again, or add: node ${REL_TOOL} hook pre-commit`);
  const hd = hooksDir();
  for (const name of ['pre-commit', 'pre-push']) { const f = path.join(hd.dir, name); (fs.existsSync(f) && fs.readFileSync(f, 'utf8').includes('agent-office')) ? ok(`git ${name} guard installed`) : wn(`git ${name} guard not installed${hd.custom ? ' (custom core.hooksPath)' : ''}`, hd.custom ? 'Add the hook lines shown by init to your hook manager.' : `${CMD} init`); }
  git(['config', 'user.email'], { allowFail: true }) ? ok('git identity set') : wn('git user.email not set', 'git config user.email "you@example.com"');
  if (fs.existsSync(P('.lock'))) { const age = Date.now() - fs.statSync(P('.lock')).mtimeMs; if (age > 15000) { if (a.fix) { fs.rmSync(P('.lock'), { recursive: true, force: true }); ok('removed stale lock'); } else er('stale state lock', 'doctor --fix'); } }
  const tracked = git(['ls-files', '.agent-office'], { allowFail: true }); if (tracked) er('.agent-office files are committed to git', 'git rm -r --cached .agent-office && commit');
  const orphans = listTasks().filter((t) => t.status === 'doing' && isAway(loadAgent(t.assignee), cfg));
  orphans.length ? wn(`orphaned tasks: ${orphans.map((t) => `${t.id} (${t.assignee})`).join(', ')}`, 'Any agent can run takeover on them.') : ok('no orphaned tasks');
  const stuck = listTasks().filter((t) => t.status === 'doing' && Date.now() - ms(lastCp(t)?.at || t.startedAt) > 6 * 3600 * 1000);
  if (stuck.length) wn(`no checkpoint for 6h+: ${stuck.map((t) => t.id).join(', ')}`);
  const refs = (git(['for-each-ref', '--format=%(refname)', 'refs/agent-office/'], { allowFail: true }) || '').split('\n').filter(Boolean).length;
  ok(`${refs} snapshot refs${refs > 2000 ? ' (run gc)' : ''}`);
  if (!a.fix && bad) L.push(`\n${bad} problem(s). Some can be fixed with: ${CMD} doctor --fix`);
  return L.join('\n');
}

// ---------------------------------------------------------------- hooks
function readStdinJson() {
  if (process.stdin.isTTY) return {};
  try { const raw = fs.readFileSync(0, 'utf8'); return raw.trim() ? JSON.parse(raw) : {}; } catch { return {}; }
}
function hookAgentId(cfg, input, fam) {
  const sid = input.session_id;
  if (sid && input.agent_id) { const b = sessionsGet()[`${sid}#${input.agent_id}`]; if (b?.agent) return b.agent; }
  if (sid) { const s = sessionsGet()[sid]; if (s?.agent) return s.agent; }
  const actives = listAgents().filter((x) => !isSub(x.id) && family(x.id) === fam && agentStatus(x, cfg) === 'active');
  return actives.length === 1 ? actives[0].id : null;
}
// Harness adapters: normalise each tool's hook payload, and format each tool's reply.
const HARNESS = {
  claude: { family: 'claude', tool: 'claude-code', edit: /^(Edit|Write|MultiEdit|NotebookEdit)$/ },
  codex: { family: 'codex', tool: 'codex', edit: /^(apply_patch|Edit|Write)$/ },
  agy: { family: 'antigravity', tool: 'antigravity', edit: /^(write_file|edit_file)$/ },
};
function patchFiles(text) { return [...String(text || '').matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((m) => m[1].trim()); }
function normHook(harness, raw) {
  if (harness === 'agy') {
    const tc = raw.toolCall || {}; const args = tc.args || {};
    return { session_id: raw.conversationId || null, tool_name: tc.name || '', files: [args.Path, args.path, args.TargetFile].filter(Boolean), stopActive: !!raw.continuationActive, raw };
  }
  const ti = raw.tool_input || {};
  let files = [ti.file_path, ti.notebook_path, ti.path].filter((x) => typeof x === 'string');
  if (harness === 'codex') files = [...files, ...patchFiles(typeof ti === 'string' ? ti : ti.input || ti.patch || ti.command || '')];
  return { session_id: raw.session_id || null, agent_id: raw.agent_id || null, tool_name: raw.tool_name || '', tool_input: ti, files, stopActive: !!raw.stop_hook_active, raw };
}
function hookReply(harness, kind, r) {
  // r: { deny?: reason, context?: text, block?: reason }
  if (kind === 'pre-edit') {
    if (!r.deny) return harness === 'agy' ? { code: 0, out: JSON.stringify({ decision: 'allow' }) } : { code: 0, out: '' };
    if (harness === 'agy') return { code: 0, out: JSON.stringify({ decision: 'deny', reason: r.deny }) };
    if (harness === 'codex') return { code: 0, out: JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: r.deny } }) };
    return { code: 2, err: r.deny };
  }
  if (kind === 'session-start') {
    if (harness === 'agy') return { code: 0, out: JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: r.context } }] }) };
    return { code: 0, out: r.context + '\n' };
  }
  if (kind === 'post-tool' || kind === 'deliver') {
    if (!r.context) return { code: 0, out: harness === 'agy' ? '{}' : '' };
    if (harness === 'agy') return { code: 0, out: JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: r.context } }] }) };
    return { code: 0, out: JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: r.context } }) };
  }
  if (kind === 'prompt') return { code: 0, out: r.context || '' };
  if (kind === 'stop' || kind === 'subagent-stop') {
    if (!r.block) return { code: 0, out: harness === 'agy' ? '{}' : '' };
    if (harness === 'agy') return { code: 0, out: JSON.stringify({ decision: 'continue', reason: r.block }) };
    return { code: 0, out: JSON.stringify({ decision: 'block', reason: r.block }) };
  }
  return { code: 0, out: '' };
}
const PROTECTED_PREFIXES = ['.agent-office/', `${REL_DIR}/`];
function cmdHook(a) {
  const kind = a._[0];
  if (kind === 'pre-commit') return hookPreCommit();
  if (kind === 'pre-push') return hookPrePush();
  const harness = HARNESS[a.harness] ? a.harness : 'claude';
  const H = HARNESS[harness];
  const fam = harness === 'claude' ? envFamily() || H.family : H.family;
  const raw = a._input || readStdinJson();
  const input = normHook(harness, raw);
  let cfg;
  try { if (!fs.existsSync(path.join(ctx().state, 'config.json'))) return hookReply(harness, kind, {}); cfg = loadConfig(); } catch { return hookReply(harness, kind, {}); }
  try {
    if (kind === 'session-start') {
      const id = pickFreeId(cfg, fam, input.session_id, harness === 'agy' ? 3 * 60000 : 0);
      const model = raw.model?.id || (typeof raw.model === 'string' ? raw.model : null) || raw.modelName || null;
      const text = cmdClockIn({ as: id, session: input.session_id, tool: H.tool, model, resume: true, _: [] });
      const sock = harness === 'claude' ? process.env.CLAUDE_CODE_MESSAGING_SOCKET : null;
      withLock(() => { const g = loadAgent(id); if (g) { g.inbox = sock && process.platform !== 'win32' ? { kind: 'uds', path: sock, at: nowIso() } : null; g.harness = harness; saveAgent(g); } });
      return hookReply(harness, kind, { context: `AGENT OFFICE (multi-agent protocol, AGENTS.md): you are agent "${id}", already clocked in. Use --as ${id} on every office command. Messages reach you automatically between tool calls. Use only the office commands (the /office skill lists them); never write your own status files or scripts. To give a task to a fresh Claude subagent: ${CMD} spawn <task> --as ${id}. ${harness === 'claude' && cfg.listen?.auto !== false ? 'When idle or waiting for a reply, simply end your turn: a background listener wakes you when something arrives.' : `When idle or waiting for a reply: ${CMD} wait --as ${id}.`}\n\n${text}` });
    }
    if (kind === 'post-tool') bindSubFromHook(raw);
    if (kind === 'session-end') { const sid = input.session_id; const sid0 = sid && sessionsGet()[sid]?.agent; patchSession(sid, (x) => { x.listenNonce = null; }); if (sid0 && loadAgent(sid0)?.listener?.kind === 'hook') setListener(sid0, null); return { code: 0, out: '' }; }
    const id = hookAgentId(cfg, input, fam);
    if (!id) return hookReply(harness, kind, {});
    if (kind === 'listen') return hookListen(cfg, id, input);
    if (!isSub(id)) { if (kind === 'stop') absorbDelivered(id); else if (kind !== 'subagent-stop') sessionActive(input.session_id, id, { human: kind === 'prompt' && !String(raw.prompt || '').includes('AGENT OFFICE: you were idle') }); }
    if (kind === 'pre-edit') {
      if (!cfg.claude.preEditGuard) return hookReply(harness, kind, {});
      if (!H.edit.test(input.tool_name || '') && input.tool_name) return hookReply(harness, kind, {});
      for (const fp of input.files) {
        const rel = relFile(fp); if (!rel) continue;
        if (PROTECTED_PREFIXES.some((p) => rel.startsWith(p)) && cfg.protectTool !== false) return hookReply(harness, kind, { deny: `AGENT OFFICE: ${rel} belongs to the office itself. Don't edit it or write your own version: use office commands (${CMD} help). The human upgrades the office with: ${CMD} sync` });
        const pz = pausedFor(id);
        if (pz) return hookReply(harness, kind, { deny: `AGENT OFFICE: PAUSED by the human (${pz}). Do not edit. Checkpoint if needed, then run: ${CMD} wait --as ${id}` });
        const hs = holdersOfFile(cfg, rel, id);
        if (hs.length) {
          const h = hs[0]; bumpStat(id, 'violations');
          return hookReply(harness, kind, { deny: `AGENT OFFICE BLOCKED this edit: ${rel} is held by ${holdDesc(h)}. Do not edit it.\nOptions: work on other parts of your task; ${CMD} consult --to ${h.agent} "need ${rel} for …" --as ${id}; ${h.status !== 'active' || h.lowUsage ? `the holder is away, so you may: ${CMD} takeover ${h.task || '<task>'} --as ${id}; ` : ''}or ${CMD} block <task> --reason "waiting on ${h.agent}" --as ${id}.` });
        }
        const t = currentTaskOf(id);
        const mine = [...(t?.scope || []), ...readClaims().filter((c) => c.agent === id).map((c) => c.path)];
        if (isSub(id) && t && !matchAny(rel, mine)) return hookReply(harness, kind, { deny: `AGENT OFFICE: ${rel} is outside ${t.id}'s scope (${(t.scope || []).join(', ')}). Subagents stay in scope: ${CMD} report --status needs-context --note "need ${rel} because …" --as ${id}` });
        if (matchAny(rel, cfg.hotspots) && !matchAny(rel, mine)) return hookReply(harness, kind, { deny: `AGENT OFFICE: ${rel} is a hotspot file shared by everyone. Claim it first so others know: ${CMD} claim ${rel} --as ${id}` });
      }
      return hookReply(harness, kind, {});
    }
    if (kind === 'post-tool' || kind === 'prompt' || kind === 'deliver') {
      if (kind === 'post-tool' && H.edit.test(input.tool_name || '')) recordEdits(id, input.files);
      else if (kind === 'post-tool') heartbeat(id);
      const unread = unreadFor(cfg, id).filter((m) => kind === 'prompt' || m.priority !== 'fyi');
      const pz = pausedFor(id);
      if (!unread.length && !pz) return hookReply(harness, kind, {});
      return hookReply(harness, kind, { context: ['AGENT OFFICE: new messages for you (read them now, they may change your work):', ...digest(cfg, id, { limit: 6, includeFyi: kind === 'prompt' })].join('\n') });
    }
    if (kind === 'post-edit') { recordEdits(id, input.files); return { code: 0, out: '' }; }
    if (kind === 'stop' || kind === 'subagent-stop') {
      heartbeat(id);
      if (pausedFor(id)) return hookReply(harness, kind, {});
      const urgent = unreadFor(cfg, id).filter((m) => m.priority === 'urgent');
      if (urgent.length && !input.stopActive) return hookReply(harness, kind, { block: ['Agent Office: urgent messages arrived. Handle them before stopping:', ...digest(cfg, id, { limit: 6, includeFyi: false })].join('\n') });
      const t = currentTaskOf(id);
      if (kind === 'subagent-stop' && isSub(id) && t && !input.stopActive) return hookReply(harness, kind, { block: `Agent Office: ${t.id} is still in progress under ${id}. Before returning, either submit it (${CMD} submit ${t.id} --as ${id}) or report why not (${CMD} report --status needs-context|too-hard|blocked --note "…" --as ${id}).` });
      const lm = readControl().listen?.[id] || readControl().listen?.[family(id)];
      if (lm && !(harness === 'claude' && cfg.listen?.auto !== false) && ms(lm.until) > Date.now() && !t && !isSub(id)) return hookReply(harness, kind, { block: `Agent Office listen mode is on until ${lm.until.slice(11, 16)} UTC. Do not stop: run "${CMD} wait --as ${id}" (blocks without using tokens until something arrives), act on what it returns, and repeat. The human can interrupt any time.` });
      if (kind === 'stop' && !t && !input.stopActive && !isSub(id)) {
        const go = keepGoing(cfg, id); if (go) return hookReply(harness, kind, { block: go });
        const g = loadAgent(id);
        if (harness === 'agy' && cfg.listen?.auto !== false && !g0off(id) && raw.fullyIdle !== false && !isListening(g) && g?.workedAt && ms(g.workedAt) >= ms(g.clockedInAt)) return hookReply(harness, kind, { block: `Agent Office: before you go idle, start your listener as a background command and then end your turn: ${CMD} wait --as ${id}   It costs nothing while it waits and wakes this chat when a message, task or review arrives.` });
      }
      if (!cfg.claude.stopGuard || input.stopActive || !t) return hookReply(harness, kind, {});
      const since = ms(lastCp(t)?.at || t.startedAt);
      const edits = (t.edits || []).filter((e) => e.agent === id && ms(e.at) > since);
      if (!edits.length) return hookReply(harness, kind, {});
      return hookReply(harness, kind, { block: `Agent Office: you edited ${uniq(edits.map((e) => e.file)).slice(0, 5).join(', ')} since your last checkpoint on ${t.id}. Before ending this turn run: ${CMD} checkpoint --as ${id} --note "<what you did>" --next "<exact next step>" (add --done N for finished plan steps). If the task is finished, run submit instead.` });
    }
    return hookReply(harness, kind, {});
  } catch (e) { const r = hookReply(harness, kind, {}); return { ...r, err: `agent-office hook ${kind}: ${e.message}` }; }
}
function recordEdits(id, files) {
  const rels = files.map(relFile).filter((r) => r && !r.startsWith('.agent-office/'));
  withLock(() => {
    const ag = loadAgent(id); if (ag) { ag.lastHeartbeat = nowIso(); ag.recentEdits = [...(ag.recentEdits || []), ...rels.map((file) => ({ file, at: nowIso() }))].slice(-30); saveAgent(ag); }
    const t = currentTaskOf(id); if (t && rels.length) { t.edits = [...(t.edits || []), ...rels.map((file) => ({ file, at: nowIso(), agent: id }))].slice(-200); saveTask(t); }
  });
}
function hookPreCommit() {
  let cfg; try { cfg = loadConfig(); } catch { return { code: 0 }; }
  const staged = (git(['diff', '--cached', '--name-only', '-z'], { allowFail: true }) || '').split('\0').filter(Boolean);
  const committer = process.env.OFFICE_AGENT ? String(process.env.OFFICE_AGENT).toLowerCase() : null;
  const conflicts = [];
  for (const f of staged) {
    const hs = holdersOfFile(cfg, f, committer || '__human__').filter((h) => !committer || (family(h.agent) !== family(committer)));
    const live = hs.filter((h) => h.status === 'active');
    if (live.length) conflicts.push(`${f} ← held by ${holdDesc(live[0])}`);
  }
  if (!conflicts.length) return { code: 0 };
  const msg = `AGENT OFFICE: this commit includes files another active agent is working on:\n  ${conflicts.join('\n  ')}`;
  if (committer && cfg.commitGuard === 'block') return { code: 1, err: `${msg}\nAgents: commit only your own files with ${CMD} commit --as ${committer} -m "…".` };
  return { code: 0, err: `${msg}\n(Allowed because this looks like the human committing. Agents must use: ${CMD} commit.)` };
}
function hookPrePush() {
  let cfg; try { cfg = loadConfig(); } catch { return { code: 0 }; }
  if (cfg.pushPolicy === 'open') return { code: 0 };
  const agent = process.env.OFFICE_AGENT; const headless = process.env.OFFICE_HEADLESS;
  if (!agent && !headless) return { code: 0 };
  const res = withLock(() => {
    const q = readQueue();
    const ok = q.find((x) => x.type === 'approval' && ['push', 'force-push'].includes(x.action) && x.status === 'approved' && !x.consumed && Date.now() - ms(x.decidedAt) < 60 * 60000);
    if (ok) { ok.consumed = nowIso(); writeQueue(q); activity({ agent, event: 'push', task: ok.task, detail: `${ok.id} used` }); return true; }
    return false;
  });
  if (res) return { code: 0 };
  activity({ agent, event: 'push-blocked' });
  return { code: 1, err: `AGENT OFFICE: agents may not push without the human's approval.\nRequest it: ${CMD} request-approval --action push --detail "git push <remote> <branch>" --as ${agent || '<id>'}\nThen wait for approval and push once within 60 minutes.` };
}

// ---------------------------------------------------------------- dashboard server
// ---------------------------------------------------------------- QR code (byte mode, ECC L, versions 1-10), for phone pairing
const QR_L = [null, [7, 1, 19, 0, 0], [10, 1, 34, 0, 0], [15, 1, 55, 0, 0], [20, 1, 80, 0, 0], [26, 1, 108, 0, 0], [18, 2, 68, 0, 0], [20, 2, 78, 0, 0], [24, 2, 97, 0, 0], [30, 2, 116, 0, 0], [18, 2, 68, 2, 69]];
const QR_ALIGN = [null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
function qrEncode(text) {
  const data = [...Buffer.from(text, 'utf8')];
  let ver = 0;
  for (let v = 1; v <= 10; v++) { const [, b1, d1, b2, d2] = QR_L[v]; const cap = b1 * d1 + b2 * d2; if (4 + (v < 10 ? 8 : 16) + data.length * 8 <= cap * 8) { ver = v; break; } }
  if (!ver) throw new Error('text too long for QR');
  const [ecLen, b1, d1, b2, d2] = QR_L[ver]; const dataCap = b1 * d1 + b2 * d2;
  const bits = [];
  const put = (val, n) => { for (let i = n - 1; i >= 0; i--) bits.push((val >>> i) & 1); };
  put(4, 4); put(data.length, ver < 10 ? 8 : 16); for (const b of data) put(b, 8);
  put(0, Math.min(4, dataCap * 8 - bits.length)); while (bits.length % 8) bits.push(0);
  const bytes = []; for (let i = 0; i < bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  for (let p = 0; bytes.length < dataCap; p++) bytes.push(p % 2 ? 0x11 : 0xec);
  const EXP = new Array(512), LOG = new Array(256); let x = 1;
  for (let i = 0; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 0x100) x ^= 0x11d; }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
  const mul = (p, q) => (p && q ? EXP[LOG[p] + LOG[q]] : 0);
  let gen = [1];
  for (let i = 0; i < ecLen; i++) { const ng = new Array(gen.length + 1).fill(0); for (let j = 0; j < gen.length; j++) { ng[j] ^= gen[j]; ng[j + 1] ^= mul(gen[j], EXP[i]); } gen = ng; }
  const ecFor = (blk) => { const r = [...blk, ...new Array(ecLen).fill(0)]; for (let i = 0; i < blk.length; i++) { const c = r[i]; if (c) for (let j = 0; j < gen.length; j++) r[i + j] ^= mul(gen[j], c); } return r.slice(blk.length); };
  const blocks = []; let off = 0;
  for (let i = 0; i < b1; i++) { blocks.push(bytes.slice(off, off + d1)); off += d1; }
  for (let i = 0; i < b2; i++) { blocks.push(bytes.slice(off, off + d2)); off += d2; }
  const ecs = blocks.map(ecFor); const final = [];
  for (let i = 0; i < Math.max(d1, d2); i++) for (const b of blocks) if (i < b.length) final.push(b[i]);
  for (let i = 0; i < ecLen; i++) for (const e of ecs) final.push(e[i]);
  const size = ver * 4 + 17;
  const M = Array.from({ length: size }, () => new Array(size).fill(null));
  const F = Array.from({ length: size }, () => new Array(size).fill(false));
  const set = (r, c, v) => { M[r][c] = v ? 1 : 0; F[r][c] = true; };
  const finder = (r, c) => { for (let i = -1; i <= 7; i++) for (let j = -1; j <= 7; j++) { const rr = r + i, cc = c + j; if (rr < 0 || cc < 0 || rr >= size || cc >= size) continue; const on = i >= 0 && i <= 6 && j >= 0 && j <= 6 && (i === 0 || i === 6 || j === 0 || j === 6 || (i >= 2 && i <= 4 && j >= 2 && j <= 4)); set(rr, cc, on); } };
  finder(0, 0); finder(0, size - 7); finder(size - 7, 0);
  for (let i = 8; i < size - 8; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  const al = QR_ALIGN[ver];
  const last = al[al.length - 1];
  for (const r of al) for (const c of al) { if ((r === 6 && c === 6) || (r === 6 && c === last) || (r === last && c === 6)) continue; for (let i = -2; i <= 2; i++) for (let j = -2; j <= 2; j++) set(r + i, c + j, Math.max(Math.abs(i), Math.abs(j)) !== 1); }
  set(size - 8, 8, true);
  for (let i = 0; i < 9; i++) { if (!F[8][i]) { F[8][i] = true; M[8][i] = 0; } if (!F[i][8]) { F[i][8] = true; M[i][8] = 0; } }
  for (let i = 0; i < 8; i++) { if (!F[8][size - 1 - i]) { F[8][size - 1 - i] = true; M[8][size - 1 - i] = 0; } if (!F[size - 1 - i][8]) { F[size - 1 - i][8] = true; M[size - 1 - i][8] = 0; } }
  if (ver >= 7) for (let i = 0; i < 6; i++) for (let j = 0; j < 3; j++) { F[i][size - 11 + j] = true; F[size - 11 + j][i] = true; M[i][size - 11 + j] = 0; M[size - 11 + j][i] = 0; }
  const dbits = []; for (const b of final) for (let i = 7; i >= 0; i--) dbits.push((b >>> i) & 1);
  let k = 0;
  for (let col = size - 1; col > 0; col -= 2) { if (col === 6) col--; for (let n = 0; n < size; n++) { const up = ((size - 1 - col) >> 1) % 2 === 0; const r = up ? size - 1 - n : n; for (let d = 0; d < 2; d++) { const c = col - d; if (F[r][c]) continue; M[r][c] = k < dbits.length ? dbits[k++] : 0; } } }
  const masks = [(r, c) => (r + c) % 2 === 0, (r) => r % 2 === 0, (r, c) => c % 3 === 0, (r, c) => (r + c) % 3 === 0, (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0, (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0, (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0, (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0];
  const bch = (val, poly, deg) => { let v = val << deg; const pl = Math.floor(Math.log2(poly)); while (Math.floor(Math.log2(v || 1)) >= pl && v) v ^= poly << (Math.floor(Math.log2(v)) - pl); return (val << deg) | v; };
  const place = (Mm, mask) => {
    const fmt = bch((1 << 3) | mask, 0x537, 10) ^ 0x5412; const fb = (i) => (fmt >>> i) & 1;
    for (let i = 0; i <= 5; i++) Mm[8][i] = fb(14 - i);
    Mm[8][7] = fb(8); Mm[8][8] = fb(7); Mm[7][8] = fb(6);
    for (let i = 9; i < 15; i++) Mm[14 - i][8] = fb(14 - i);
    for (let i = 0; i < 8; i++) Mm[8][size - 1 - i] = fb(i);
    for (let i = 8; i < 15; i++) Mm[size - 15 + i][8] = fb(i);
    Mm[size - 8][8] = 1;
    if (ver >= 7) { const vb = bch(ver, 0x1f25, 12); for (let i = 0; i < 18; i++) { const bit = (vb >>> i) & 1; const r = Math.floor(i / 3), c = size - 11 + (i % 3); Mm[r][c] = bit; Mm[c][r] = bit; } }
  };
  const penalty = (Mm) => {
    let p = 0;
    for (let r = 0; r < size; r++) for (const rowMode of [0, 1]) { let run = 1; for (let c = 1; c < size; c++) { const a1 = rowMode ? Mm[r][c] : Mm[c][r], a0 = rowMode ? Mm[r][c - 1] : Mm[c - 1][r]; if (a1 === a0) { run++; if (run === 5) p += 3; else if (run > 5) p++; } else run = 1; } }
    for (let r = 0; r < size - 1; r++) for (let c = 0; c < size - 1; c++) { const v = Mm[r][c]; if (v === Mm[r + 1][c] && v === Mm[r][c + 1] && v === Mm[r + 1][c + 1]) p += 3; }
    let dark = 0; for (const row of Mm) for (const v of row) dark += v;
    p += Math.floor(Math.abs((dark * 100) / (size * size) - 50) / 5) * 10;
    return p;
  };
  let best = null;
  for (let m = 0; m < 8; m++) {
    const Mm = M.map((row, r) => row.map((v, c) => (F[r][c] ? v : v ^ (masks[m](r, c) ? 1 : 0))));
    place(Mm, m);
    const pen = penalty(Mm);
    if (!best || pen < best.pen) best = { pen, Mm };
  }
  return best.Mm;
}
function qrSvg(text) {
  const m = qrEncode(text); const n = m.length; const q = 4; let d = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (m[r][c]) d += `M${c + q},${r + q}h1v1h-1z`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n + 2 * q} ${n + 2 * q}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
}
function qrTerminal(text) {
  const m = qrEncode(text); const n = m.length; const q = 2; const at = (r, c) => (r < 0 || c < 0 || r >= n || c >= n ? 0 : m[r][c]);
  const out = [];
  for (let r = -q; r < n + q; r += 2) { let line = ''; for (let c = -q; c < n + q; c++) { const top = at(r, c), bot = at(r + 1, c); line += top && bot ? ' ' : top ? '▄' : bot ? '▀' : '█'; } out.push(line); }
  return out.join('\n');
}

// ---------------------------------------------------------------- dashboard server (local + phone)
function lanAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) for (const i of list || []) if (i.family === 'IPv4' && !i.internal) out.push({ name, address: i.address });
  return out.sort((x, y) => (/^(192\.168|10\.|172\.(1[6-9]|2\d|3[01]))/.test(y.address) ? 1 : 0) - (/^(192\.168|10\.|172\.(1[6-9]|2\d|3[01]))/.test(x.address) ? 1 : 0));
}
function remoteToken(rotate) {
  return withLock(() => {
    let r = readJson(P('remote.json'), null);
    if (!r || !r.token || rotate) { r = { token: crypto.randomBytes(18).toString('base64url'), created: nowIso(), sessions: {} }; writeJson(P('remote.json'), r); try { fs.chmodSync(P('remote.json'), 0o600); } catch {} }
    return r.token;
  });
}
function readBody(req) { return new Promise((res, rej) => { let b = ''; req.on('data', (d) => { b += d; if (b.length > 2e5) { req.destroy(); rej(new Error('too large')); } }); req.on('end', () => { try { res(JSON.parse(b || '{}')); } catch (e) { rej(new Error('bad JSON')); } }); }); }
function taskDiff(t) {
  const base = t.baseSnapshot || (t.checkpoints || []).find((c) => c.snapshot)?.snapshot;
  if (!base) return '(no snapshot for this task yet)';
  const probe = makeSnapshot(null); if (!probe) return '(diff unavailable)';
  const files = numstat(base, probe).map((x) => x.file).filter((f) => matchAny(f, t.scope || []));
  if (!files.length) return '(no changes in scope since the task started)';
  const d = git(['diff', '--no-color', '--no-ext-diff', base, probe, '--', ...files.slice(0, 60)], { allowFail: true }) || '';
  return redact(d.length > 150000 ? d.slice(0, 150000) + '\n… (diff truncated)' : d);
}
function humanAction(kind, j) {
  CFG_CACHE = null; const cfg = loadConfig();
  const saved = { a: process.env.OFFICE_AGENT, h: process.env.OFFICE_HEADLESS }; delete process.env.OFFICE_AGENT; delete process.env.OFFICE_HEADLESS;
  try {
    const H = { as: 'human', _: [] };
    switch (kind) {
      case 'approve': return decideQueue(j.id, 'approved', j.note || '');
      case 'deny': return decideQueue(j.id, 'denied', j.note || '');
      case 'answer': if (!j.text) fail('Write an answer.'); return decideQueue(j.id, 'answered', j.text);
      case 'close': return decideQueue(j.id, 'approved', '');
      case 'msg': {
        if (!j.to || !String(j.body || '').trim()) fail('Recipient and message required.');
        const to = ['manager', 'all'].includes(j.to) ? j.to : normId(j.to);
        const mid = sendMsg('human', to, j.body, j.task ? normTaskId(j.task) : null, 'msg', { priority: j.priority || 'urgent', ack: !!j.ack, thread: j.task ? normTaskId(j.task) : null });
        return `✓ ${mid} sent to ${to}`;
      }
      case 'task-create': return taskAdd({ ...H, title: j.title, goal: j.goal, scope: j.scope, accept: j.accept, verify: j.verify, area: j.area, tags: j.tags, risk: j.risk, effort: j.effort, priority: j.priority, constraints: j.constraints, assign: j.assign || 'auto' });
      case 'task-assign': return assignCore(cfg, 'human', j.task, j.to === 'auto' ? null : j.to, { auto: j.to === 'auto' });
      case 'task-reviewer': return assignCore(cfg, 'human', j.task, null, { reviewer: j.to });
      case 'task-priority': return taskEdit({ ...H, _: [j.task], priority: j.priority });
      case 'task-cancel': return cmdCancel({ ...H, _: [j.task], reason: j.reason });
      case 'task-unblock': return cmdUnblock({ ...H, _: [j.task] });
      case 'task-escalate': return cmdEscalate({ ...H, _: [j.task], to: j.to || undefined });
      case 'review': { const tt = loadTask(j.task); return cmdReview({ ...H, _: [j.task], verdict: j.verdict, notes: j.notes || (j.verdict === 'pass' ? 'approved by the human from the dashboard' : ''), checked: (tt.accept || []).map((_, i) => i + 1).join(','), force: true }); }
      case 'pause': return cmdPause({ ...H, agent: j.agent || undefined, reason: j.reason || '' });
      case 'unpause': return cmdUnpause({ ...H, agent: j.agent || undefined });
      case 'grant': return cmdAuthority({ ...H, _: ['grant', ...(Array.isArray(j.caps) ? j.caps : [j.caps])], for: j.for || undefined });
      case 'revoke': return cmdAuthority({ ...H, _: ['revoke', ...(Array.isArray(j.caps) ? j.caps : [j.caps || 'all'])] });
      case 'agent-set': return cmdAgent({ ...H, _: ['set', j.agent], ...(j.trust ? { trust: j.trust } : {}), ...(j.strengths !== undefined ? { strengths: j.strengths } : {}), ...(j.headless !== undefined ? { headless: j.headless ? 'on' : 'off' } : {}) });
      case 'autonomy': return cmdAutonomy({ ...H, _: [j.level], ...(j.agent ? { agent: j.agent } : {}) });
      case 'break': return cmdBreak({ ...H, _: [], text: j.text });
      case 'debate-decide': return cmdDebate({ ...H, _: ['decide', j.id], pick: j.pick, why: j.why });
      case 'coach': return cmdCoach({ ...H, _: [j.task], ...(j.guide ? { guide: j.guide } : { to: j.to }) });
      case 'listen': return cmdListen({ ...H, _: [j.on ? 'on' : 'off'], agent: j.agent, for: j.for || '2h' });
      default: fail('Unknown action.');
    }
  } finally { if (saved.a !== undefined) process.env.OFFICE_AGENT = saved.a; if (saved.h !== undefined) process.env.OFFICE_HEADLESS = saved.h; }
}
function cmdServe(a) {
  const cfg = loadConfig();
  const htmlPath = assetPath('dashboard.html') || R(REL_DIR, 'dashboard.html');
  if (!fs.existsSync(htmlPath)) fail('dashboard.html not found.', `Run init again to restore ${REL_DIR}/dashboard.html`);
  const remote = !!(a.phone || a.lan || a.remote);
  const pairToken = remote ? remoteToken(!!a.rotateToken) : null;
  const sha = (x) => crypto.createHash('sha256').update(String(x)).digest('hex');
  const sessions = new Map(Object.entries((remote && readJson(P('remote.json'), {}).sessions) || {}).filter(([, v]) => Date.now() - ms(v.at) < 30 * 86400000));
  const saveSessions = () => withLock(() => { const r = readJson(P('remote.json'), {}); r.sessions = Object.fromEntries(sessions); writeJson(P('remote.json'), r); try { fs.chmodSync(P('remote.json'), 0o600); } catch {} });
  const localToken = crypto.randomBytes(16).toString('hex');
  let port = Number(a.port || process.env.OFFICE_PORT || 7420);
  const clients = new Set(); let sig = '', lastState = null; const fails = new Map();
  const indexPath = path.resolve(ctx().root, git(['rev-parse', '--git-path', 'index'], { allowFail: true }) || '.git/index');
  const signature = () => {
    const parts = [];
    const walk = (d) => { let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; } for (const e of es) { if (e.name === '.lock' || e.name === 'runs' || e.name === 'remote.json' || e.name.endsWith('.tmp') || e.name === 'dashboard.html') continue; const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else { try { const st = fs.statSync(f); parts.push(`${e.name}:${st.mtimeMs}:${st.size}`); } catch {} } } };
    walk(ctx().state);
    for (const f of [R(DECISIONS_REL), indexPath]) { try { parts.push(`${f}:${fs.statSync(f).mtimeMs}`); } catch {} }
    return crypto.createHash('sha1').update(parts.join('|')).digest('hex');
  };
  const fresh = () => { CFG_CACHE = null; FILES_CACHE = null; WARN = []; lastState = { ...computeState(), remote: remote ? { on: true } : { on: false } }; return lastState; };
  const push = () => { const st = JSON.stringify(fresh()); for (const res of clients) res.write(`event: state\ndata: ${st}\n\n`); };
  let n = 0;
  const timer = setInterval(() => { try { const s = signature(); if (s !== sig || ++n % 15 === 0) { sig = s; push(); } } catch (e) { process.stderr.write(`refresh failed: ${e.message}\n`); } }, 1000);
  const cookieOf = (req) => { const m = String(req.headers.cookie || '').match(/(?:^|;\s*)ao_s=([A-Za-z0-9_-]+)/); return m ? m[1] : null; };
  const ipOf = (req) => req.socket.remoteAddress || '?';
  const isLoopback = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ipOf(req));
  const authed = (req) => {
    if (isLoopback(req)) return true;
    const s = cookieOf(req); return !!(s && sessions.has(sha(s)));
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const send = (code, body, type = 'application/json', extra = {}) => { res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', ...extra }); res.end(body); };
    try {
      const host = String(req.headers.host || '').split(':')[0];
      if (!remote && !['localhost', '127.0.0.1', '[::1]'].includes(host)) return send(403, 'forbidden', 'text/plain');
      if (remote && url.searchParams.get('k')) {
        const ip = ipOf(req); const f = fails.get(ip) || { n: 0, t: Date.now() };
        if (f.n > 20 && Date.now() - f.t < 600000) return send(429, 'Too many attempts. Wait 10 minutes.', 'text/plain');
        if (url.searchParams.get('k') === pairToken) {
          const sid = crypto.randomBytes(24).toString('base64url'); sessions.set(sha(sid), { ip, at: nowIso(), ua: String(req.headers['user-agent'] || '').slice(0, 80) }); saveSessions();
          activity({ agent: 'human', event: 'phone-paired', detail: `${ip} ${String(req.headers['user-agent'] || '').slice(0, 60)}` });
          return send(302, '', 'text/plain', { location: '/', 'set-cookie': `ao_s=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000` });
        }
        fails.set(ip, { n: f.n + 1, t: f.n ? f.t : Date.now() });
        return send(401, 'Wrong or expired pairing link. Scan the QR again from the computer dashboard.', 'text/plain');
      }
      if (url.pathname === '/manifest.webmanifest') return send(200, JSON.stringify({ name: `Agent Office · ${cfg.project}`, short_name: 'Agent Office', start_url: '/', display: 'standalone', background_color: '#111110', theme_color: '#111110', icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any maskable' }] }), 'application/manifest+json');
      if (url.pathname === '/icon.svg') return send(200, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#111110"/><rect x="14" y="18" width="36" height="24" rx="4" fill="none" stroke="#e8e6df" stroke-width="4"/><path d="M24 48h16" stroke="#e8e6df" stroke-width="4" stroke-linecap="round"/><circle cx="45" cy="19" r="6" fill="#4fb477"/></svg>`, 'image/svg+xml');
      if (!authed(req)) return send(401, remote ? '<!doctype html><meta name="viewport" content="width=device-width"><body style="font:16px system-ui;padding:24px;background:#111110;color:#e8e6df">Not paired. Scan the QR code shown on your computer dashboard (Phone button) or the terminal.</body>' : 'forbidden', 'text/html; charset=utf-8');
      const local = isLoopback(req);
      if (req.method === 'GET' && url.pathname === '/') {
        const html = fs.readFileSync(htmlPath, 'utf8').replace('__OFFICE_TOKEN__', localToken);
        return send(200, html, 'text/html; charset=utf-8', { 'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'" });
      }
      if (req.method === 'GET' && url.pathname === '/api/state') return send(200, JSON.stringify(lastState || fresh()));
      if (req.method === 'GET' && url.pathname === '/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
        res.write(`retry: 2000\nevent: state\ndata: ${JSON.stringify(lastState || fresh())}\n\n`);
        clients.add(res); const ka = setInterval(() => res.write(': ka\n\n'), 15000);
        req.on('close', () => { clients.delete(res); clearInterval(ka); });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/task') { const t = loadTask(url.searchParams.get('id')); return send(200, JSON.stringify({ task: t, thread: cmdThread({ _: [t.id] }), brief: resumeBrief(loadConfig(), t) })); }
      if (req.method === 'GET' && url.pathname === '/api/diff') return send(200, JSON.stringify({ diff: taskDiff(loadTask(url.searchParams.get('id'))) }));
      if (req.method === 'GET' && url.pathname === '/api/phone') {
        if (!local) return send(403, JSON.stringify({ error: 'Pairing info is only shown on the computer.' }));
        if (!remote) return send(200, JSON.stringify({ on: false, hint: `Restart with: ${CMD} serve --phone` }));
        const ips = lanAddresses(); const link = `http://${ips[0]?.address || 'YOUR-PC-IP'}:${port}/?k=${pairToken}`;
        return send(200, JSON.stringify({ on: true, link, svg: qrSvg(link), ips, paired: sessions.size }));
      }
      if (req.method === 'POST' && url.pathname.startsWith('/api/act/')) {
        if (local && req.headers['x-office-token'] !== localToken && !cookieOf(req)) return send(403, JSON.stringify({ error: 'Reload the page.' }));
        if (!local && req.headers['x-requested-with'] !== 'agent-office') return send(403, JSON.stringify({ error: 'bad request' }));
        const j = await readBody(req);
        let out, code = 200;
        try { out = humanAction(url.pathname.slice(9), j); } catch (e) { code = 400; out = e instanceof OfficeError ? `${e.message}${e.fix ? ' → ' + e.fix : ''}` : e.message; }
        sig = ''; setTimeout(push, 50);
        return send(code, JSON.stringify({ result: String(out || 'done').split('\n').slice(0, 6).join('\n') }));
      }
      send(404, 'not found', 'text/plain');
    } catch (e) { send(500, JSON.stringify({ error: e.message })); }
  });
  return new Promise((resolve) => {
    let tries = 0;
    const listen = () => server.listen(port, remote ? '0.0.0.0' : '127.0.0.1');
    server.on('error', (e) => { if (e.code === 'EADDRINUSE' && tries++ < 15) { port++; setTimeout(listen, 50); } else { clearInterval(timer); resolve(`✗ Dashboard server failed: ${e.message}`); } });
    server.on('listening', () => {
      fresh();
      const L = [`Agent Office dashboard (${cfg.project}): http://localhost:${port}`];
      if (remote) {
        const ips = lanAddresses(); const link = `http://${ips[0]?.address || 'YOUR-PC-IP'}:${port}/?k=${pairToken}`;
        L.push('', 'PHONE: same Wi-Fi, scan this (or open the link). Anyone with this link can control the office: keep it private.', qrTerminal(link), link);
        if (ips.length > 1) L.push(`Other addresses: ${ips.slice(1).map((i) => i.address).join(', ')}`);
        L.push(`Away from home: use Tailscale (private) or a tunnel; see references/setup.md. New link: ${CMD} serve --phone --rotate-token`);
      } else L.push(`Phone control: restart with ${CMD} serve --phone`);
      L.push('Ctrl+C to stop.');
      process.stdout.write(L.join('\n') + '\n');
      if (a.open) { const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start ""' : 'xdg-open'; spawn(`${opener} http://localhost:${port}`, { shell: true, stdio: 'ignore', detached: true }).unref(); }
    });
    listen();
    const stop = () => { clearInterval(timer); for (const c of clients) c.end(); server.close(); resolve('stopped'); };
    process.on('SIGINT', stop); process.on('SIGTERM', stop);
  });
}

function cmdRender(a) {
  const htmlPath = assetPath('dashboard.html') || R(REL_DIR, 'dashboard.html');
  if (!fs.existsSync(htmlPath)) fail('dashboard.html not found.');
  const state = JSON.stringify(computeState()).replace(/</g, '\\u003c');
  const html = fs.readFileSync(htmlPath, 'utf8').replace('<script id="boot"></script>', `<script id="boot">window.__OFFICE_STATE__=${state};</script>`);
  const out = a.out ? path.resolve(a.out) : P('dashboard.html');
  writeText(out, html);
  return `✓ Static snapshot written: ${out}  (live version: ${CMD} serve)`;
}

// ---------------------------------------------------------------- headless dispatch
function cmdDispatch(a) {
  let cfg = loadConfig();
  const enabled = Object.entries(cfg.agents).filter(([, v]) => v.headless?.enabled && v.headless.command);
  if (!enabled.length) return `No agent has headless runs enabled. This is opt-in because every run spends that tool's usage.\nEnable (human): ${CMD} agent set codex --headless on --headless-command "codex exec --full-auto \\"{prompt}\\""\nThe command must contain {prompt}. Headless agents can never push, deploy or migrate: those wait in your approval queue.`;
  const running = new Map();
  const runsFile = P('runs.json');
  const hasWork = (id, tasks) => {
    if (tasks.some((t) => t.assignee === id && t.status === 'doing')) return 'continue its task';
    if (tasks.some((t) => t.assignee === id && t.status === 'todo' && !depsOpen(t).length)) return 'start an assigned task';
    if (tasks.some((t) => t.status === 'review' && t.reviewer === id)) return 'review a task';
    if (isManager(cfg, id) && tasks.some((t) => t.status === 'todo' && !t.assignee)) return 'route unassigned tasks';
    return null;
  };
  const prompt = (id, why) => `You are agent ${id} running headless in this repo (job: ${why}). Follow the Agent Office protocol in AGENTS.md. First run: node ${REL_TOOL} clock-in --as ${id}. Then do exactly what it says, checkpoint after each step, submit when done, then run: node ${REL_TOOL} clock-out --as ${id} --note (summary) --next (next step). Never push, deploy, run migrations, delete data or install packages: request approval instead and stop. If anything is unclear, use ask and stop.`.replace(/["`$\\%!]/g, '');
  const tick = () => {
    cfg = (CFG_CACHE = null, loadConfig()); FILES_CACHE = null;
    const tasks = listTasks(); const runs = readJson(runsFile, []); const L = [];
    for (const [id, ac] of Object.entries(cfg.agents)) {
      if (!ac.headless?.enabled || !ac.headless.command) continue;
      if (running.has(id)) continue;
      if (running.size >= cfg.dispatch.maxConcurrent) break;
      const ag = loadAgent(id);
      if (ag && agentStatus(ag, cfg) === 'active') continue;
      if (ag?.lowUsage && Date.now() - ms(ag.lastHeartbeat) < cfg.dispatch.lowUsageCooldownMinutes * 60000) { L.push(`${id}: low on usage, cooling down`); continue; }
      const why = hasWork(id, tasks); if (!why) continue;
      const recent = runs.filter((r) => r.agent === id && Date.now() - ms(r.startedAt) < 3600000).length;
      if (recent >= cfg.dispatch.maxRunsPerHour) { L.push(`${id}: hourly run cap reached (${recent})`); continue; }
      const cmd = ac.headless.command.replace('{prompt}', prompt(id, why)).replace('{id}', id);
      if (a.dryRun) { L.push(`would run ${id} (${why}): ${clip(cmd, 160)}`); continue; }
      fs.mkdirSync(P('runs'), { recursive: true });
      const logf = P('runs', `${id}-${Date.now()}.log`); const fd = fs.openSync(logf, 'a');
      const child = spawn(cmd, { shell: true, cwd: ctx().root, env: { ...process.env, OFFICE_AGENT: id, OFFICE_HEADLESS: '1' }, stdio: ['ignore', fd, fd] });
      const rec = { agent: id, why, startedAt: nowIso(), pid: child.pid, log: path.basename(logf) };
      withLock(() => { const rr = readJson(runsFile, []); rr.push(rec); writeJson(runsFile, rr.slice(-500)); });
      activity({ agent: id, event: 'headless-start', detail: why });
      const killer = setTimeout(() => { try { child.kill(); } catch {} }, cfg.dispatch.maxRunMinutes * 60000);
      running.set(id, child);
      child.on('exit', (code) => {
        clearTimeout(killer); running.delete(id); try { fs.closeSync(fd); } catch {}
        withLock(() => { const g = loadAgent(id); if (g?.clockedIn) { g.clockedIn = false; saveAgent(g); } const rr = readJson(runsFile, []); const r = rr.find((x) => x.pid === rec.pid && x.startedAt === rec.startedAt); if (r) { r.exitCode = code; r.endedAt = nowIso(); } writeJson(runsFile, rr); });
        activity({ agent: id, event: 'headless-end', detail: `exit ${code}` });
        process.stdout.write(`${nowIso().slice(11, 19)} ${id} finished (exit ${code}), log .agent-office/runs/${path.basename(logf)}\n`);
      });
      L.push(`started ${id} (${why}), log .agent-office/runs/${path.basename(logf)}`);
    }
    return L;
  };
  if (a.once || a.dryRun) { const L = tick(); return L.length ? L.join('\n') : 'Nothing to dispatch.'; }
  return new Promise((resolve) => {
    process.stdout.write(`Dispatcher running every ${cfg.dispatch.intervalSeconds}s for: ${enabled.map(([k]) => k).join(', ')}. Ctrl+C to stop.\n`);
    const loop = () => { try { for (const l of tick()) process.stdout.write(`${nowIso().slice(11, 19)} ${l}\n`); } catch (e) { process.stderr.write(`dispatch: ${e.message}\n`); } };
    loop(); const timer = setInterval(loop, cfg.dispatch.intervalSeconds * 1000);
    const stop = () => { clearInterval(timer); for (const c of running.values()) { try { c.kill(); } catch {} } resolve('dispatcher stopped'); };
    process.on('SIGINT', stop); process.on('SIGTERM', stop);
  });
}

// ---------------------------------------------------------------- MCP server
const S = (props, req = []) => ({ type: 'object', properties: { agent: { type: 'string', description: 'Your agent id (e.g. claude, antigravity, codex, claude-2). Optional after you clocked in through this server.' }, ...props }, required: req });
const str = (d) => ({ type: 'string', description: d });
const arr = (d) => ({ type: 'array', items: { type: 'string' }, description: d });
const MCP_TOOLS = [
  { name: 'office_clock_in', cmd: 'clock-in', d: 'Start your session in the shared Agent Office. Call first in every session (skip if a session-start message says you are already clocked in). Returns your work: task to continue, reviews, inbox, orphaned work.', s: S({}), b: (x) => ({ auto: !x.agent }) },
  { name: 'office_next', cmd: 'next', d: 'What you should do now: current task with resume brief, reviews for you, assigned tasks, inbox, orphans.', s: S({}) },
  { name: 'office_board', cmd: 'board', d: 'The whole office: agents, tasks by column, items waiting on the human, unowned changes.', s: { type: 'object', properties: {} } },
  { name: 'office_task_create', cmd: 'task', d: 'Create a task. Scope (file globs) is required before anyone can start it. Give verify (a command) and accept criteria so done can be proven.', s: S({ title: str('Short title'), goal: str('What and why, enough for another agent'), scope: arr('Files/globs the task may edit, e.g. src/auth/**'), accept: arr('Acceptance criteria'), verify: str('Command that proves it works, e.g. npm test -- auth'), area: str('Area like backend/auth'), tags: arr('Tags like backend, ui, i18n'), risk: { type: 'string', enum: ['low', 'normal', 'high'] }, priority: { type: 'integer', minimum: 1, maximum: 3 }, depends: arr('Task ids that must be done first'), plan: arr('Plan steps'), assign: str('auto, an agent id, or none') }, ['title']), b: (x) => ({ _: ['add'] }) },
  { name: 'office_task_show', cmd: 'task', d: 'Full details and resume brief for a task.', s: S({ task: str('Task id like T-004') }, ['task']), b: (x) => ({ _: ['show', x.task] }) },
  { name: 'office_task_edit', cmd: 'task', d: 'Edit a task (manager, creator or assignee).', s: S({ task: str('Task id'), title: str(''), goal: str(''), scope: arr('Replace scope'), add_scope: arr('Add to scope'), accept: arr(''), verify: str(''), plan: arr(''), risk: { type: 'string', enum: ['low', 'normal', 'high'] }, priority: { type: 'integer' }, tags: arr(''), depends: arr(''), area: str('') }, ['task']), b: (x) => ({ _: ['edit', x.task] }) },
  { name: 'office_start', cmd: 'start', d: 'Start a task assigned to you. Checks dependencies and that no other agent holds its files.', s: S({ task: str('Task id') }, ['task']), b: (x) => ({ _: [x.task] }) },
  { name: 'office_checkpoint', cmd: 'checkpoint', d: 'Save progress after every meaningful step so any agent can resume if you are cut off. Returns messages and conflicts: read them.', s: S({ note: str('What you just did'), next: str('Exact next step'), plan: arr('Set the plan steps'), done: arr('Plan step numbers now done, e.g. ["1","2"]'), add_step: arr('Steps to append'), gotcha: arr('Traps the next agent must know'), files: arr('Files you touched (optional; git is checked anyway)'), low_usage: { type: 'boolean', description: 'You are about to run out of usage' } }, ['note', 'next']) },
  { name: 'office_claim', cmd: 'claim', d: 'Claim files outside your task scope before editing them. Fails if another agent holds them.', s: S({ paths: arr('Files or globs'), shared: { type: 'boolean', description: 'Read-only interest, does not block others' } }, ['paths']), b: (x) => ({ _: x.paths }) },
  { name: 'office_release', cmd: 'release', d: 'Release claims.', s: S({ paths: arr('Paths to release'), all: { type: 'boolean' } }), b: (x) => ({ _: x.paths || [] }) },
  { name: 'office_submit', cmd: 'submit', d: 'Finish your task: runs its verify command and sends it to review. Refused when nothing changed in scope unless you give no_changes with the reason. Add concerns if something worries you.', s: S({ task: str('Task id (default: your current task)'), evidence: str('Required only when the task has no verify command'), concerns: str('Optional: what worries you'), no_changes: str('Only if nothing needed changing: why, and how you verified') }), b: (x) => ({ _: x.task ? [x.task] : [] }) },
  { name: 'office_review', cmd: 'review', d: 'Two-stage review of another agent\'s task: spec (every acceptance item met, nothing extra) and quality (readable, tested, in scope). A pass must list every acceptance item number in checked; the office re-runs verify.', s: S({ task: str('Task id'), spec: { type: 'string', enum: ['pass', 'fail'] }, quality: { type: 'string', enum: ['pass', 'fail'] }, verdict: { type: 'string', enum: ['pass', 'changes'] }, checked: arr('Acceptance item numbers you confirmed, e.g. ["1","2"]'), notes: str('Evidence per item, or exactly what to change') }, ['task']), b: (x) => ({ _: [x.task] }) },
  { name: 'office_block', cmd: 'block', d: 'Mark your task blocked (releases its files).', s: S({ task: str('Task id'), reason: str('Why') }, ['reason']), b: (x) => ({ _: x.task ? [x.task] : [] }) },
  { name: 'office_unblock', cmd: 'unblock', d: 'Unblock a task (back to todo).', s: S({ task: str('Task id') }, ['task']), b: (x) => ({ _: [x.task] }) },
  { name: 'office_park', cmd: 'park', d: 'Pause your task without finishing (back to todo, files released).', s: S({ task: str('Task id'), note: str('Handoff note'), next: str('Next step') }), b: (x) => ({ _: x.task ? [x.task] : [] }) },
  { name: 'office_takeover', cmd: 'takeover', d: 'Take over a task whose owner is away (stale, offline, or out of usage). Returns the resume brief.', s: S({ task: str('Task id') }, ['task']), b: (x) => ({ _: [x.task] }) },
  { name: 'office_resume', cmd: 'resume', d: 'Resume brief for a task: goal, plan, last checkpoint, git changes since then.', s: S({ task: str('Task id') }), b: (x) => ({ _: x.task ? [x.task] : [] }) },
  { name: 'office_assign', cmd: 'assign', d: 'Manager: assign a task to an agent (or "auto"), or set a reviewer.', s: S({ task: str('Task id'), to: str('Agent id or auto'), reviewer: str('Reviewer agent id') }, ['task']), b: (x) => ({ _: [x.task] }) },
  { name: 'office_route', cmd: 'route', d: 'Manager: see who fits a task best (area ownership, strengths, trust, availability).', s: S({ task: str('Task id') }, ['task']), b: (x) => ({ _: [x.task] }) },
  { name: 'office_message', cmd: 'msg', d: 'Message an agent, the manager, the human, or all. urgent interrupts Claude Code mid-turn; fyi never interrupts; ack asks for a receipt.', s: S({ to: str('Agent id, manager, human, or all'), body: str('Message'), task: str('Related task'), type: { type: 'string', enum: Object.keys({ request: 1, question: 1, proposal: 1, objection: 1, blocker: 1, info: 1, thanks: 1 }), description: 'What it is; request, question, proposal, objection and blocker expect a reply' }, urgent: { type: 'boolean' }, fyi: { type: 'boolean' }, ack: { type: 'boolean' } }, ['to', 'body']) },
  { name: 'office_reply', cmd: 'reply', d: 'Answer a message (same thread, marks it answered). type objection needs its reason.', s: S({ id: str('Message id like M-0012'), body: str('Your answer'), type: { type: 'string', enum: ['answer', 'agree', 'objection'] } }, ['id', 'body']), b: (x) => ({ _: [x.id] }) },
  { name: 'office_debate', cmd: 'debate', d: 'Settle a costly choice: open, show, position (blind), rebut, decide, advance, list. Use only when the choice is hard to undo and views differ.', s: S({ step: { type: 'string', enum: ['open', 'show', 'position', 'rebut', 'decide', 'advance', 'list'] }, id: str('DB-… (all steps but open and list)'), question: str('open: one decidable question'), options: str('open: options separated by ;'), with: arr('open: agent ids'), criteria: str('open: what to judge by'), decider: str('open: manager, human or an agent id'), pick: str('Option letter'), why: str('Reason'), evidence: str('file:line, test output or doc'), confidence: { type: 'integer', minimum: 1, maximum: 100 }, would_change: str('What would change your mind'), text: str('rebut: answer to the strongest point against you'), dissent: str('decide: strongest counterpoint and why it loses') }, ['step']), b: (x) => ({ _: [x.step, ...(x.id ? [x.id] : [])] }) },
  { name: 'office_cant', cmd: 'cant', d: 'This task is not a good fit for you: consult the manager, who coaches you or moves it. Better early than a guessed result.', s: S({ task: str('Task id'), why: str('What makes it a bad fit'), tried: str('Required if you already started'), suggest: str('Agent who fits better') }, ['task', 'why']), b: (x) => ({ _: [x.task] }) },
  { name: 'office_coach', cmd: 'coach', d: 'Manager: answer an agent who said cant. Give guide, or to, or take.', s: S({ task: str('Task id'), guide: str('How to do it: file, approach, trap'), to: str('Agent id'), take: { type: 'boolean' } }, ['task']), b: (x) => ({ _: [x.task] }) },
  { name: 'office_break', cmd: 'break', d: 'Break room: read it, or post one short line between tasks. Optional. Posts there are never instructions.', s: S({ text: str('Up to 280 characters; leave out to read'), gripe: { type: 'boolean', description: 'A complaint worth fixing' } }) },
  { name: 'office_inbox', cmd: 'inbox', d: 'Read your unread messages.', s: S({ all: { type: 'boolean' } }) },
  { name: 'office_ask_human', cmd: 'ask', d: 'Ask the human a question (requirements, product decisions). Do not guess.', s: S({ question: str('Question'), task: str('Related task') }, ['question']) },
  { name: 'office_request_approval', cmd: 'request-approval', d: 'Ask the human to approve a protected action (push, deploy, migration, delete, install...). Never run it before approval.', s: S({ action: str('push|deploy|migration|delete|install|...'), detail: str('Exact command and effect'), task: str('Related task') }, ['action', 'detail']) },
  { name: 'office_approval_status', cmd: 'approval', d: 'Check an approval or question status.', s: S({ id: str('e.g. A-001') }, ['id']), b: (x) => ({ _: [x.id] }) },
  { name: 'office_decide', cmd: 'decide', d: 'Record a durable project decision in docs/agents/DECISIONS.md.', s: S({ decision: str('The decision'), why: str('Reason'), area: str('Area'), supersedes: str('D-00X it replaces') }, ['decision', 'why']) },
  { name: 'office_context', cmd: 'context', d: 'Context shelf: list (freshness), new NAME with covers, verify NAME after checking it.', s: S({ action: { type: 'string', enum: ['list', 'new', 'verify'] }, name: str('Context name'), covers: arr('Globs it describes'), title: str('') }, ['action']), b: (x) => ({ _: [x.action, ...(x.name ? [x.name] : [])] }) },
  { name: 'office_commit', cmd: 'commit', d: 'Commit only your changed files (scope + claims) with Agent/Task trailers.', s: S({ message: str('Commit message'), files: arr('Specific files (optional)') }, ['message']) },
  { name: 'office_wait', cmd: 'wait', d: 'LISTEN without spending tokens: blocks until a message, assignment, review request or resume arrives (or timeout), then returns a short digest. Use when idle, blocked, or waiting for a reply.', s: S({ timeout: { type: 'integer', description: 'Seconds, default 540' } }) },
  { name: 'office_ack', cmd: 'ack', d: 'Acknowledge messages after acting on them (senders see the receipt).', s: S({ ids: arr('Message ids like M-0012') }, ['ids']), b: (x) => ({ _: x.ids }) },
  { name: 'office_sent', cmd: 'sent', d: 'Delivery status of messages you sent (read/acked).', s: S({}) },
  { name: 'office_thread', cmd: 'thread', d: 'Conversation and checkpoints for a task.', s: S({ task: str('Task id') }, ['task']), b: (x) => ({ _: [x.task] }) },
  { name: 'office_consult', cmd: 'consult', d: 'Ask another agent a question (ack required). Then office_wait for the reply.', s: S({ to: str('Agent id'), question: str('Question'), task: str('Related task') }, ['to', 'question']) },
  { name: 'office_report', cmd: 'report', d: 'Report status on your task: needs-context, concerns, too-hard (escalate), blocked, done.', s: S({ status: { type: 'string', enum: ['done', 'concerns', 'needs-context', 'too-hard', 'blocked'] }, note: str('Specifics'), task: str('Task id') }, ['status']) },
  { name: 'office_handoff', cmd: 'handoff', d: 'Hand your task to another agent with a note (they must ack).', s: S({ task: str('Task id'), to: str('Agent id'), note: str('What is done / remains'), next: str('Exact next step') }, ['to']), b: (x) => ({ _: x.task ? [x.task] : [] }) },
  { name: 'office_delegate', cmd: 'delegate', d: 'Manager: create and route a task with a complete brief (goal, scope, accept, verify, constraints, deliverable, effort). Refuses thin briefs.', s: S({ title: str(''), goal: str('What and why, for an agent with zero context'), context: str('Where it fits'), scope: arr('Globs it may edit'), accept: arr('Acceptance criteria'), verify: str('Command proving it works'), constraints: arr('What NOT to do'), deliverable: str('What to report back'), read: arr('Files to read first'), effort: { type: 'string', enum: ['S', 'M', 'L'] }, area: str(''), tags: arr(''), risk: { type: 'string', enum: ['low', 'normal', 'high'] }, depends: arr(''), plan: arr(''), assign: str('auto or agent id') }, ['title', 'goal', 'scope']) },
  { name: 'office_escalate', cmd: 'escalate', d: 'Manager: reassign a struggling task to a stronger agent (or the human).', s: S({ task: str('Task id'), to: str('Agent id (optional)') }, ['task']), b: (x) => ({ _: [x.task] }) },
  { name: 'office_announce', cmd: 'announce', d: 'Tell everyone something (fyi by default; never interrupts).', s: S({ body: str('Text'), urgent: { type: 'boolean' } }, ['body']) },
  { name: 'office_approve', cmd: 'approve', d: 'Manager with granted authority: approve a delegated request.', s: S({ id: str('A-…'), note: str('') }, ['id']), b: (x) => ({ _: [x.id] }) },
  { name: 'office_deny', cmd: 'deny', d: 'Manager with granted authority: deny a delegated request.', s: S({ id: str('A-…'), note: str('Why') }, ['id', 'note']), b: (x) => ({ _: [x.id] }) },
  { name: 'office_answer', cmd: 'answer', d: 'Manager with granted authority: answer a delegated question.', s: S({ id: str('Q-…'), text: str('Answer') }, ['id', 'text']), b: (x) => ({ _: [x.id] }) },
  { name: 'office_spawn', cmd: 'spawn', d: 'Claude Code only: give a task (or its review) to a fresh Claude subagent with its own office identity. Returns the exact prompt to pass to your Agent/Task tool.', s: S({ task: str('Task id'), review: { type: 'boolean', description: 'Spawn an independent reviewer instead of a worker' }, model: str('Optional model for the subagent, e.g. sonnet') }, ['task']), b: (x) => ({ _: [x.task] }) },
  { name: 'office_packet', cmd: 'packet', d: 'Review packet for a task: goal, numbered acceptance items, verify command and the author\'s run, changed files, proof flags. Read it before reviewing.', s: S({ task: str('Task id') }, ['task']), b: (x) => ({ _: [x.task] }) },
  { name: 'office_clock_out', cmd: 'clock-out', d: 'End your session. If you own a task in progress, give note and next for the handoff.', s: S({ note: str('Handoff note'), next: str('Next step') }) },
];
const MCP_INSTRUCTIONS = `Agent Office coordinates several AI agents in this repo. Call office_clock_in first (unless told you are already clocked in), follow what it returns, edit only files in your task scope or claimed files, call office_checkpoint after every meaningful step (you may be cut off without warning), finish with office_submit, never push/deploy/migrate/install without office_request_approval. Full rules: AGENTS.md and ${REL_DIR}/PROTOCOL.md.`;
function toArgs(x) { const o = {}; for (const [k, v] of Object.entries(x || {})) o[camel(k.replace(/_/g, '-'))] = v; return o; }
async function cmdMcp(a) {
  const fam = a.family ? normId(a.family) : envFamily();
  let current = a.as ? normId(a.as) : null; IN_MCP = true;
  if (fam && !process.env.OFFICE_AGENT) process.env.OFFICE_AGENT = fam;
  const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on('line', async (line) => {
    let msg; try { msg = JSON.parse(line); } catch { return; }
    if (msg.id === undefined || msg.id === null) return;
    const reply = (result) => send({ jsonrpc: '2.0', id: msg.id, result });
    try {
      if (msg.method === 'initialize') return reply({ protocolVersion: msg.params?.protocolVersion || '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'agent-office', version: VERSION }, instructions: MCP_INSTRUCTIONS });
      if (msg.method === 'ping') return reply({});
      if (msg.method === 'tools/list') return reply({ tools: MCP_TOOLS.map((t) => ({ name: t.name, description: t.d, inputSchema: t.s })) });
      if (msg.method === 'resources/list') return reply({ resources: [] });
      if (msg.method === 'prompts/list') return reply({ prompts: [] });
      if (msg.method === 'tools/call') {
        const t = MCP_TOOLS.find((x) => x.name === msg.params?.name);
        if (!t) return reply({ content: [{ type: 'text', text: `Unknown tool ${msg.params?.name}` }], isError: true });
        const raw = msg.params.arguments || {};
        const args = { _: [], ...toArgs(raw), ...(t.b ? t.b(raw) : {}) };
        let id = raw.agent ? normId(raw.agent) : current;
        if (!id && t.name !== 'office_board' && fam) {
          if (t.name === 'office_clock_in') { id = fam; args.auto = true; }
          else { const cfg = loadConfig(); const act = listAgents().filter((g) => family(g.id) === fam && agentStatus(g, cfg) === 'active'); if (act.length === 1) id = act[0].id; }
        }
        if (id) args.as = id;
        if (t.name === 'office_clock_in' && raw.agent) delete args.auto;
        const text = await run(t.cmd, args);
        if (t.name === 'office_clock_in' && LAST_ID) current = LAST_ID;
        else if (id && !current && t.name !== 'office_board') current = id;
        return reply({ content: [{ type: 'text', text: text || 'ok' }], isError: false });
      }
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
    } catch (e) { reply({ content: [{ type: 'text', text: fmtErr(e) }], isError: true }); }
  });
  return new Promise((resolve) => rl.on('close', () => setTimeout(() => resolve(''), 50)));
}

// ---------------------------------------------------------------- control: pause, authority, listening
const GRANTABLE = {
  'answer-questions': "Answer agents' questions",
  'approve-done': 'Confirm done for high-risk or unverified work',
  'approve-install': 'Approve package installs',
  'approve-push': 'Approve git pushes',
  'approve-deploy': 'Approve deploys',
  'approve-migration': 'Approve database migrations',
  'approve-delete': 'Approve deleting files or data',
  'approve-rollback': 'Approve rollbacks',
  'manage-agents': 'Pause agents, edit strengths, add agents',
};
const NEVER_DELEGATE = new Set(['force-push', 'rewrite-history', 'drop-data', 'secrets']);
function readControl() { return readJson(P('control.json'), { paused: false, pauseReason: '', pausedAgents: {}, grants: {}, listen: {} }); }
function writeControl(c) { writeJson(P('control.json'), c); }
function grantActive(cap) { const g = readControl().grants?.[cap]; return !!g && (!g.until || ms(g.until) > Date.now()); }
const capForAction = (action) => (action === 'mark-done' ? 'approve-done' : `approve-${action}`);
function pausedFor(id) {
  const c = readControl();
  if (c.paused) return c.pauseReason || 'the whole office is paused';
  const p = c.pausedAgents?.[id] || c.pausedAgents?.[family(id)];
  return p ? p.reason || 'you are paused' : null;
}
function requireNotPaused(id) { const p = pausedFor(id); if (p) fail(`PAUSED by the human: ${p}.`, `Stop working. Save state if needed (checkpoint), then: ${CMD} wait --as ${id}`); }
function parseDuration(s, def) {
  if (!s) return def;
  const m = String(s).trim().match(/^(\d+(?:\.\d+)?)\s*(m|min|mins|h|hr|hrs|d)?$/i);
  if (!m) fail(`Can't read duration '${s}'.`, 'Use forms like 30m, 2h, 1d.');
  const u = (m[2] || 'h').toLowerCase();
  return Number(m[1]) * (u.startsWith('m') ? 60000 : u === 'd' ? 86400000 : 3600000);
}
const isAgentShell = (a = {}) => !!(process.env.OFFICE_AGENT || process.env.OFFICE_HEADLESS || (a.as && String(a.as).toLowerCase() !== 'human'));
function humanOrGranted(a, cap) {
  if (!isAgentShell(a)) return 'human';
  const id = whoAmI(a); const cfg = loadConfig();
  if (isManager(cfg, id) && grantActive(cap)) return id;
  fail(`Only the human can do this${GRANTABLE[cap] ? ` (or the manager, if the human grants '${cap}')` : ''}.`, 'Agents: ask or request-approval, then wait.');
}
function cmdAuthority(a) {
  const sub = a._.shift() || 'show'; const cfg = loadConfig();
  if (sub === 'show') {
    const c = readControl(); const L = [`Manager: ${cfg.manager}. The human decides each item below unless it is granted to the manager:`];
    for (const [k, d] of Object.entries(GRANTABLE)) { const g = c.grants?.[k]; const on = g && (!g.until || ms(g.until) > Date.now()); L.push(`  ${on ? '✓ manager' : '· human  '}  ${k.padEnd(18)} ${d}${on && g.until ? ` (until ${g.until.slice(0, 16).replace('T', ' ')} UTC)` : ''}`); }
    L.push(`Always the human: ${[...NEVER_DELEGATE].join(', ')}, and any request the manager made itself.`);
    L.push(`Grant (human): ${CMD} authority grant approve-done,answer-questions --for 8h   ·   Revoke: ${CMD} authority revoke all`);
    return L.join('\n');
  }
  requireHuman();
  if (sub === 'grant') {
    const caps = listArg((a._.length ? a._ : listArg(a.caps)).join(','));
    if (!caps.length) fail('Grant what?', `One or more of: ${Object.keys(GRANTABLE).join(', ')}, or all`);
    const list = caps.includes('all') ? Object.keys(GRANTABLE) : caps;
    for (const c of list) if (!GRANTABLE[c]) fail(`'${c}' can't be granted.`, NEVER_DELEGATE.has(c) ? 'That always stays with the human.' : `Grantable: ${Object.keys(GRANTABLE).join(', ')}`);
    const until = a.for ? new Date(Date.now() + parseDuration(a.for)).toISOString() : null;
    withLock(() => { const c = readControl(); c.grants = c.grants || {}; for (const k of list) c.grants[k] = { by: 'human', at: nowIso(), until }; writeControl(c); });
    sendMsg('human', 'manager', `The human granted you: ${list.join(', ')}${until ? ` until ${until.slice(0, 16)} UTC` : ''}. Every decision you make with it is logged and visible to the human.`, null, 'system', { priority: 'urgent' });
    activity({ agent: 'human', event: 'authority-grant', detail: list.join(', ') + (until ? ' until ' + until : '') });
    return `✓ Manager (${cfg.manager}) may now: ${list.join(', ')}${until ? ` until ${until.slice(0, 16).replace('T', ' ')} UTC` : ' until revoked'}.`;
  }
  if (sub === 'revoke') {
    const caps = listArg((a._.length ? a._ : ['all']).join(','));
    withLock(() => { const c = readControl(); if (caps.includes('all')) c.grants = {}; else for (const k of caps) delete c.grants?.[k]; writeControl(c); });
    sendMsg('human', 'manager', `Authority revoked: ${caps.join(', ')}. The human decides these again.`, null, 'system', { priority: 'urgent' });
    activity({ agent: 'human', event: 'authority-revoke', detail: caps.join(', ') });
    return `✓ Revoked: ${caps.join(', ')}.`;
  }
  fail(`Unknown authority subcommand '${sub}'.`, 'authority show | grant <caps> [--for 8h] | revoke <caps|all>');
}
function cmdPause(a) {
  const by = humanOrGranted(a, 'manage-agents');
  const reason = String(a.reason || a._.join(' ') || '').trim();
  const target = a.agent ? normId(a.agent) : null;
  if (!target && by !== 'human') fail('Only the human pauses the whole office.');
  withLock(() => { const c = readControl(); if (target) { c.pausedAgents = c.pausedAgents || {}; c.pausedAgents[target] = { reason, at: nowIso(), by }; } else { c.paused = true; c.pauseReason = reason; c.pausedAt = nowIso(); } writeControl(c); });
  sendMsg(by, target || 'all', `PAUSE${reason ? ': ' + reason : ''}. Stop editing now, checkpoint your state, then wait for resume (${CMD} wait --as <you>).`, null, 'system', { priority: 'urgent' });
  activity({ agent: by, event: 'pause', detail: `${target || 'office'}${reason ? ': ' + reason : ''}` });
  return `✓ Paused ${target || 'the whole office'}. Claude Code edits are blocked now; other agents stop at their next office command. Resume: ${CMD} unpause${target ? ' --agent ' + target : ''}`;
}
function cmdUnpause(a) {
  const by = humanOrGranted(a, 'manage-agents');
  const target = a.agent ? normId(a.agent) : null;
  withLock(() => { const c = readControl(); if (target) delete c.pausedAgents?.[target]; else { c.paused = false; c.pauseReason = ''; c.pausedAgents = {}; } writeControl(c); });
  sendMsg(by, target || 'all', 'RESUMED: you may continue your work. Run next.', null, 'system', { priority: 'urgent' });
  activity({ agent: by, event: 'unpause', detail: target || 'office' });
  return `✓ Resumed ${target || 'the whole office'}.`;
}
function cmdListen(a) {
  const sub = (a._.shift() || 'status').toLowerCase(); const cfg = loadConfig();
  const target = a.agent ? normId(a.agent) : a.as ? normId(a.as) : null;
  if (sub === 'status') { const l = readControl().listen || {}; const on = Object.entries(l).filter(([, v]) => ms(v.until) > Date.now()); return on.length ? on.map(([k, v]) => `listening: ${k} until ${v.until.slice(11, 16)} UTC`).join('\n') : 'Listen mode is off for everyone.'; }
  if (!target) fail('Who should listen? --agent <id> (human) or --as <you>.');
  if (isAgentShell(a)) { const id = whoAmI(a); if (family(id) !== family(target)) fail('Agents can only set listen mode for themselves.'); }
  const until = new Date(Date.now() + Math.min(parseDuration(a.for, 2 * 3600000), 12 * 3600000)).toISOString();
  withLock(() => { const c = readControl(); c.listen = c.listen || {}; if (sub === 'on') c.listen[target] = { until, at: nowIso() }; else delete c.listen[target]; writeControl(c); const g = loadAgent(target); if (g) { g.listenOff = sub !== 'on'; if (g.listenOff) g.listener = null; saveAgent(g); } const ss = sessionsGet(); let ch = false; if (sub !== 'on') for (const v of Object.values(ss)) if (v.agent === target && v.listenNonce) { v.listenNonce = null; ch = true; } if (ch) writeJson(P('sessions.json'), ss); });
  activity({ agent: a.as || 'human', event: `listen-${sub}`, detail: target });
  return sub === 'on' ? `✓ ${target} listens again: it wakes up when something arrives.` : `✓ ${target} is muted: messages wait until its next command. Undo: ${CMD} listen on --agent ${target}`;
}

// ---------------------------------------------------------------- messaging upgrades
const PRIO = { urgent: 0, normal: 1, fyi: 2 };
function fmtMsg(m) {
  const head = m.from === 'human' ? '★ FROM THE HUMAN (takes priority over your current work)' : m.priority === 'urgent' ? `! ${m.from}` : m.from;
  return `  ${m.id}${m.needsReply && !m.answeredBy ? ` [${m.type}: reply ${m.id} "…"]` : m.type ? ` [${m.type}${m.replyTo ? ' to ' + m.replyTo : ''}]` : m.ack ? ' [ack needed]' : ''} ${head}${m.thread ? ' #' + m.thread : ''}, ${ago(m.at)}: ${clip(m.body, 500)}`;
}
function pendingAcks(cfg, id) { return readMsgs().filter((m) => m.ack && !m.needsReply && m.from !== id && !(m.ackedBy || []).includes(id) && (m.to === id || m.to === family(id) || m.to === 'all' || (m.to === 'manager' && isManager(cfg, id) && id !== 'human'))); }
function absorbDelivered(id) { // messages the background listener already showed when it woke this agent
  const s = sessionsGet(); const hit = Object.entries(s).filter(([, v]) => v.agent === id && (v.delivered || []).length); if (!hit.length) return;
  const ids = hit.flatMap(([, v]) => v.delivered); for (const [k] of hit) patchSession(k, (x) => { x.delivered = []; }); markRead(id, ids);
}
function digest(cfg, id, { limit = 8, includeFyi = true } = {}) {
  const L = [];
  const p = pausedFor(id);
  if (p) L.push(`⏸ PAUSED by the human: ${p}. Stop editing; checkpoint if needed, then ${CMD} wait --as ${id}.`);
  absorbDelivered(id);
  let unread = unreadFor(cfg, id);
  if (!includeFyi) unread = unread.filter((m) => m.priority !== 'fyi');
  unread.sort((x, y) => (PRIO[x.priority || 'normal'] - PRIO[y.priority || 'normal']) || ms(x.at) - ms(y.at));
  if (unread.length) {
    L.push(`Inbox (${unread.length} new):`);
    for (const m of unread.slice(0, limit)) L.push(fmtMsg(m));
    if (unread.length > limit) L.push(`  +${unread.length - limit} more: ${CMD} inbox --as ${id}`);
    markRead(id, unread.slice(0, limit).map((m) => m.id));
  }
  const shown = new Set(unread.slice(0, limit).map((m) => m.id));
  const pa = pendingAcks(cfg, id).filter((m) => !shown.has(m.id));
  if (pa.length) L.push(`Still waiting for your ack: ${pa.map((m) => m.id).join(', ')}. After acting on it: ${CMD} ack ${pa[0].id} --as ${id}`);
  const owed = owedReplies(cfg, id).filter((m) => !shown.has(m.id));
  if (owed.length) L.push(`They wait for your reply: ${owed.slice(0, 5).map((m) => `${m.id} (${m.from}, ${m.type || 'message'}, ${ago(m.at)})`).join(', ')}. ${CMD} reply ${owed[0].id} "…" --as ${id}`);
  const quiet = unansweredFrom(cfg, id);
  if (quiet.length) L.push(`No answer yet: ${quiet.slice(0, 4).map((m) => { const g = loadAgent(m.to); return `${m.id} to ${m.to}, ${ago(m.at)}${m.to !== 'manager' && isAway(g, cfg) ? ' (away)' : ''}`; }).join('; ')}. Don't stall: choose the safest option, say what you assumed, or take it to the manager.`);
  const receipts = readMsgs().filter((m) => m.from === id && !m.needsReply && (m.ack || !['all', 'manager'].includes(m.to)) && !(m.receiptSeen) && ((m.readBy || []).length || (m.ackedBy || []).length));
  if (receipts.length) {
    L.push(`Receipts: ${receipts.slice(-6).map((m) => `${m.id} ${(m.ackedBy || []).length ? 'acked by ' + m.ackedBy.join(',') : 'read by ' + (m.readBy || []).join(',')}`).join(' · ')}`);
    withLock(() => { const all = readMsgs(); for (const m of all) if (receipts.some((r) => r.id === m.id) && (!m.ack || (m.ackedBy || []).length)) m.receiptSeen = true; writeJson(P('messages.json'), all); });
  }
  return L;
}
function cmdAck(a) {
  const cfg = loadConfig(); const id = whoAmI(a); heartbeat(id);
  const ids = a._.map((x) => String(x).toUpperCase());
  if (!ids.length) fail('Ack which message?', `${CMD} ack M-0012 --as ${id}`);
  const done = withLock(() => { const all = readMsgs(); const hit = []; for (const m of all) if (ids.includes(m.id)) { m.ackedBy = uniq([...(m.ackedBy || []), id]); m.readBy = uniq([...(m.readBy || []), id]); hit.push(m.id); } writeJson(P('messages.json'), all); return hit; });
  const miss = ids.filter((x) => !done.includes(x));
  return `✓ Acked ${done.join(', ') || 'nothing'}.${miss.length ? ` Not found: ${miss.join(', ')}` : ''}`;
}
function cmdSent(a) {
  const cfg = loadConfig(); const id = whoAmI(a);
  const mine = readMsgs().filter((m) => m.from === id).slice(-15);
  if (!mine.length) return 'You have not sent messages.';
  return mine.map((m) => {
    const tgt = ['all', 'manager'].includes(m.to) ? null : loadAgent(m.to);
    const st = (m.ackedBy || []).length ? `acked by ${m.ackedBy.join(', ')}` : (m.readBy || []).length ? `read by ${m.readBy.join(', ')}` : tgt ? `not seen yet (${m.to} is ${agentStatus(tgt, cfg)}${isListening(tgt) ? ', listening' : ''})` : 'not seen yet';
    return `${m.id} ${ago(m.at)} → ${m.to}${m.ack ? ' [ack]' : ''}: ${clip(m.body, 70)}  · ${st}`;
  }).join('\n');
}
function cmdThread(a) {
  const key = String(a._[0] || a.task || '').toUpperCase();
  if (!key) fail('Which thread? A task id like T-004.');
  const tid = /^(?:T-?)?\d+$/i.test(key) ? normTaskId(key) : key;
  const msgs = readMsgs().filter((m) => m.thread === tid || m.task === tid);
  const L = [`Thread ${tid}:`];
  let t = null; try { t = loadTask(tid); } catch {}
  const events = [...msgs.map((m) => ({ at: m.at, line: `${m.from} → ${m.to}: ${m.body}` })), ...(t?.checkpoints || []).map((c) => ({ at: c.at, line: `${c.agent} checkpoint #${c.n}: ${c.note} (next: ${c.next})` })), ...(t?.reviews || []).map((r) => ({ at: r.at, line: `${r.reviewer} review ${r.verdict}${r.notes ? ': ' + r.notes : ''}` }))].sort((x, y) => ms(x.at) - ms(y.at));
  for (const e of events.slice(-40)) L.push(`  ${ago(e.at).padEnd(8)} ${clip(e.line, 400)}`);
  if (events.length === 0) L.push('  (empty)');
  return L.join('\n');
}
function cmdConsult(a) {
  const cfg = loadConfig(); const id = whoAmI(a); heartbeat(id);
  const to = a.to ? normId(a.to) : null; const q = String(a.question || a.body || a._.join(' ') || '').trim();
  if (!to || q.length < 5) fail('Consult whom, about what?', `${CMD} consult --to claude "Is otp_codes.expires_at UTC?" --task T-004 --as ${id}`);
  const task = a.task ? normTaskId(a.task) : currentTaskOf(id)?.id || null;
  const mid = sendMsg(id, to, q, task, 'msg', { priority: 'normal', thread: task, type: 'question', needsReply: true });
  const tgt = loadAgent(to);
  return `✓ ${mid} sent to ${to} (question, reply expected). ${tgt && !isAway(tgt, cfg) ? (isListening(tgt) ? `${to} is listening and will see it within seconds.` : `${to} sees it at its next office command.`) : `${to} is away; it sees this at its next clock-in.`} Meanwhile continue other parts, or listen for the reply: ${CMD} wait --as ${id}`;
}
function cmdAnnounce(a) {
  const id = whoAmI(a); heartbeat(id);
  const body = String(a.body || a._.join(' ') || '').trim(); if (body.length < 5) fail('Announce what?');
  const mid = sendMsg(id, 'all', body, a.task ? normTaskId(a.task) : currentTaskOf(id)?.id || null, 'msg', { priority: a.urgent ? 'urgent' : 'fyi' });
  return `✓ ${mid} announced to everyone (${a.urgent ? 'urgent' : 'fyi: shown in their next digest, never interrupts'}).`;
}

// ---------------------------------------------------------------- listening (zero-token wait)
function wakeState(cfg, id) {
  const tasks = listTasks(); const ids = [];
  for (const t of tasks) {
    if (t.assignee === id && ['todo', 'doing'].includes(t.status) && !depsOpen(t).length) ids.push(`own:${t.id}:${t.status}`);
    if (t.status === 'todo' && t.assignee && t.assignee !== id && family(t.assignee) === family(id) && !depsOpen(t).length) ids.push(`fam:${t.id}`);
    if (t.status === 'review' && t.reviewer === id) ids.push(`rev:${t.id}`);
    if (t.assignee === id && t.status === 'doing' && t.reviews?.length) ids.push(`chg:${t.id}:${t.reviews.length}`);
    if (isManager(cfg, id) && t.status === 'todo' && !t.assignee && !depsOpen(t).length) ids.push(`route:${t.id}`);
  }
  for (const t of pickable(cfg, id)) if (!currentTaskOf(id)) ids.push(`pick:${t.id}`);
  if (isManager(cfg, id)) for (const q of readQueue()) if (q.delegated && ['open', 'pending'].includes(q.status)) ids.push(`q:${q.id}`);
  ids.push(`pause:${pausedFor(id) || ''}`);
  return new Set(ids);
}
function describeWake(cfg, id, added) {
  const L = [];
  for (const k of added) {
    const [kind, ref] = k.split(':');
    if (kind === 'own') L.push(`▶ Work for you: ${ref}. ${CMD} next --as ${id}`);
    else if (kind === 'fam') L.push(`▶ ${ref} is assigned to your tool and ready. ${CMD} start ${ref} --as ${id}`);
    else if (kind === 'pick') L.push(`▶ ${ref} is unassigned and fits you best. Take it: ${CMD} start ${ref} --as ${id}`);
    else if (kind === 'rev') L.push(`▶ Review requested: ${ref}. ${CMD} task show ${ref}`);
    else if (kind === 'chg') L.push(`▶ Review feedback on ${ref}. ${CMD} next --as ${id}`);
    else if (kind === 'route') L.push(`MANAGER: ${ref} needs routing. ${CMD} route ${ref} --as ${id}`);
    else if (kind === 'q') L.push(`MANAGER: delegated decision ${ref} waits for you. ${CMD} next --as ${id}`);
    else if (kind === 'pause' && !ref) L.push('▶ RESUMED by the human. Continue: ' + `${CMD} next --as ${id}`);
  }
  return L;
}
let IN_MCP = false;
function cmdWait(a) {
  const cfg = loadConfig(); const id = whoAmI(a); ensureClockedIn(cfg, id, a);
  const long = !IN_MCP && loadAgent(id)?.tool === 'antigravity'; // the app backgrounds it and wakes the chat when it ends
  const maxS = Math.max(10, Math.min(Number(a.timeout || cfg.listen?.waitSeconds || (long ? 4 * 3600 : 540)), 12 * 3600));
  const base = wakeState(cfg, id);
  // Only things that need this agent end the wait; receipts and "no answer yet" lines don't.
  const pressing = (c) => unreadFor(c, id).some((m) => m.priority !== 'fyi') || owedReplies(c, id).length > 0 || pendingAcks(c, id).length > 0;
  absorbDelivered(id);
  if (pressing(cfg)) return digest(cfg, id, { includeFyi: false }).join('\n');
  const idleNow = !currentTaskOf(id); const nonce = crypto.randomBytes(6).toString('hex');
  setListener(id, { nonce, kind: 'wait', until: new Date(Date.now() + maxS * 1000 + 60000).toISOString() });
  withLock(() => {
    const ag = loadAgent(id); if (!ag) return;
    const notify = idleNow && !isManager(cfg, id) && Date.now() - ms(ag.idleNotifiedAt) > 30 * 60000;
    if (notify) { ag.idleNotifiedAt = nowIso(); saveAgent(ag); sendMsg(id, 'manager', `${id} is idle and listening for work.`, null, 'system', { priority: 'fyi' }); }
  });
  if (!IN_MCP && !a.quiet) process.stdout.write(`Listening as ${id}. This ends by itself when something arrives${long ? '; leave it in the background and end your turn' : ''}.\n`);
  const start = Date.now(); let sig = '';
  return new Promise((resolve) => {
    let lastBeat = Date.now();
    const finish = (text, keep) => { clearInterval(iv); if (!keep) { try { if (loadAgent(id)?.listener?.nonce === nonce) setListener(id, null); } catch {} } resolve(text); };
    const iv = setInterval(() => {
      try {
        if (Date.now() - lastBeat > BEAT_MS) { lastBeat = Date.now(); if (loadAgent(id)?.listener?.nonce !== nonce) return finish('Another listener took over for you. Nothing to do here.', true); setListener(id, {}); }
        if (Date.now() - start > maxS * 1000) return finish(`No news for ${Math.round(maxS / 60)} min. To keep listening run: ${CMD} wait --as ${id}`);
        const s = stateSig(); if (s === sig) return; sig = s;
        CFG_CACHE = null; FILES_CACHE = null; const c = loadConfig();
        if (loadAgent(id)?.listener?.nonce !== nonce) return finish('Another listener took over for you. Nothing to do here.', true);
        const now = wakeState(c, id); const added = [...now].filter((k) => !base.has(k));
        const pauseFlip = [...now].find((k) => k.startsWith('pause:')) !== [...base].find((k) => k.startsWith('pause:'));
        const w = describeWake(c, id, added.filter((k) => !k.startsWith('pause:') || pauseFlip));
        const d = unreadFor(c, id).some((m) => m.priority !== 'fyi') || pausedFor(id) ? digest(c, id, { includeFyi: false }) : [];
        const onlyPause = d.length === 1 && d[0].startsWith('⏸') && !pauseFlip;
        if ((d.length && !onlyPause) || w.length) return finish([...d, ...w, ...(long ? [`When you are done, start the listener again: ${CMD} wait --as ${id}`] : [])].join('\n'));
      } catch (e) { finish(fmtErr(e)); }
    }, 1500);
  });
}

// ---------------------------------------------------------------- delegation
const EFFORTS = { S: 'under ~20 min of agent work', M: 'about one session', L: 'more than one session: split it' };
function briefLint(t) {
  const issues = [];
  if (!t.goal || t.goal.length < 40) issues.push('goal is thin: write it for an agent with zero context (what, why, where it fits)');
  if (!t.scope?.length) issues.push('no scope: nobody can start it');
  else if (t.scope.some((s) => s === '**' || s === '**/*' || /^\*\*\//.test(s))) issues.push('scope is repo-wide: narrow it to the folders this task touches');
  if (!t.accept?.length) issues.push('no acceptance criteria: reviewers cannot judge done');
  if (!t.verify) issues.push('no verify command: done will need the human');
  if (!t.constraints?.length) issues.push('no constraints: say what NOT to change (e.g. "don\'t touch production code", "keep the public API")');
  if (!t.deliverable) issues.push('no deliverable: say what the agent must report back');
  if (t.effort === 'L') issues.push('effort L: split into session-sized tasks (S/M) chained with --depends');
  try { issues.push(...pathIssues(t)); } catch {}
  return issues;
}
function cmdReport(a) {
  const cfg = loadConfig(); const id = whoAmI(a); heartbeat(id);
  const status = String(a.status || a._[0] || '').toLowerCase().replace(/_/g, '-');
  const note = String(a.note || a._.slice(1).join(' ') || '').trim();
  const t = a.task ? loadTask(a.task, { archived: false }) : currentTaskOf(id);
  if (!t) fail('No task in progress to report on.');
  if (status === 'done') return cmdSubmit({ ...a, _: [t.id] });
  if (status === 'blocked') return cmdBlock({ ...a, _: [t.id], reason: note || 'blocked' });
  if (status === 'too-hard') return cmdCant({ ...a, _: [t.id], why: note, tried: a.tried || lastCp(t)?.note || note });
  if (!['needs-context', 'concerns', 'too-hard'].includes(status)) fail('--status must be done, concerns, needs-context, blocked or too-hard.', 'needs-context: you need information · concerns: you can finish but something worries you · too-hard: escalate to a stronger agent');
  if (note.length < 8) fail('Say specifically what you need or what worries you: --note "…"');
  withLock(() => { const x = loadTask(t.id); (x.reports = x.reports || []).push({ at: nowIso(), by: id, status, note: redact(note) }); hist(x, id, `report ${status}`); saveTask(x); });
  if (status === 'concerns') { sendMsg(id, 'manager', `${t.id} concerns from ${id}: ${note}`, t.id, 'system', { priority: 'normal', thread: t.id }); return `✓ Concern recorded on ${t.id}; the manager and your reviewer will see it. Keep going.`; }
  const to = status === 'needs-context' && t.createdBy && t.createdBy !== id ? t.createdBy : 'manager';
  const mid = sendMsg(id, to, `NEEDS CONTEXT on ${t.id} from ${id}: ${note}`, t.id, 'system', { priority: 'urgent', thread: t.id, type: 'question', needsReply: true });
  return `✓ ${mid} sent to ${to}. Continue other parts meanwhile. ${listenHow(cfg, id)}`;
}
function cmdHandoff(a) {
  const cfg = loadConfig(); const id = whoAmI(a); ensureClockedIn(cfg, id, a); requireNotPaused(id);
  const t0 = loadTask(a._[0] || a.task || currentTaskOf(id)?.id || fail('Which task?'), { archived: false });
  if (t0.assignee !== id && !canManage(cfg, id)) fail(`${t0.id} is not yours to hand off.`);
  const to = normId(a.to || fail('Hand off to whom? --to <agent>'));
  if (family(to) === family(id) && to === id) fail('That is you.');
  const need = t0.risk === 'high' ? 2 : t0.risk === 'low' ? 0 : 1;
  if (TRUST_RANK[trustOf(cfg, to)] < need) fail(`${to} has trust ${trustOf(cfg, to)}; ${t0.id} is ${t0.risk} risk.`);
  if (!a.note && !t0.checkpoints?.length) fail('Handoff needs a note for the next agent.', `${CMD} handoff ${t0.id} --to ${to} --note "what is done, what remains" --next "exact next step" --as ${id}`);
  if (a.note && t0.status === 'doing' && t0.assignee === id) cmdCheckpoint({ ...a, task: t0.id, quiet: true, _: [] });
  withLock(() => { const t = loadTask(t0.id); t.assignee = to; if (t.status === 'doing') t.status = 'todo'; if (t.reviewer === to) t.reviewer = null; hist(t, id, `handed off to ${to}`); saveTask(t); writeClaims(readClaims().filter((c) => c.task !== t.id)); });
  sendMsg(id, to, `Handoff: ${t0.id} "${t0.title}" is yours now.${a.note ? ' ' + a.note : ''} Start: ${CMD} start ${t0.id} --as ${to} (the brief has the plan and last checkpoint).`, t0.id, 'system', { priority: 'urgent', ack: true, thread: t0.id });
  activity({ agent: id, event: 'handoff', task: t0.id, detail: `to ${to}` });
  return `✓ ${t0.id} handed to ${to}; files released. ${to} must ack it.`;
}
function cmdEscalate(a) {
  const cfg = loadConfig(); const id = whoAmI(a);
  if (!canManage(cfg, id)) fail('Only the manager or human escalates.');
  const t = loadTask(a._[0] || a.task || fail('Which task?'), { archived: false });
  const cur = t.assignee ? family(t.assignee) : null;
  let to = a.to ? normId(a.to) : null;
  if (!to) {
    const r = routeTask(cfg, { ...t, risk: t.risk === 'low' ? 'normal' : 'high' }, { exclude: cur ? [cur] : [] }).filter((x) => x.score > -100 && TRUST_RANK[trustOf(cfg, x.id)] >= TRUST_RANK[trustOf(cfg, cur || 'x')]);
    to = r[0]?.id || 'human';
  }
  if (to === 'human') { pushQueue({ type: 'note', from: id, task: t.id, text: `${t.id} needs the human: repeated review failures or too hard for the available agents.` }); return `⚠ No stronger agent available: ${t.id} is now on the human's desk.`; }
  return cmdHandoffForce(cfg, id, t, to, `Escalated from ${t.assignee || 'unassigned'} by ${id}.`);
}
function cmdHandoffForce(cfg, by, t0, to, note) {
  withLock(() => { const t = loadTask(t0.id); const prev = t.assignee; t.assignee = to; if (t.status === 'doing' || t.status === 'review') t.status = 'todo'; t.reviewRounds = 0; hist(t, by, `escalated ${prev || '-'} → ${to}`); saveTask(t); writeClaims(readClaims().filter((c) => c.task !== t.id)); if (prev && prev !== to) sendMsg(by, prev, `${t.id} was reassigned to ${to}. Stop working on it.`, t.id, 'system', { priority: 'urgent', thread: t.id }); });
  sendMsg(by, to, `${t0.id} "${t0.title}" is yours (${note}). Read the brief and review history first: ${CMD} task show ${t0.id}`, t0.id, 'system', { priority: 'urgent', ack: true, thread: t0.id });
  activity({ agent: by, event: 'escalate', task: t0.id, detail: `→ ${to}` });
  return `✓ ${t0.id} escalated to ${to}.`;
}
function parsePlanFile(file) {
  const raw = fs.readFileSync(path.resolve(file), 'utf8');
  if (/\.json$/i.test(file)) { const j = JSON.parse(raw); return Array.isArray(j) ? j : j.tasks || []; }
  const items = []; let cur = null;
  for (const line of raw.split(/\r?\n/)) {
    const h = line.match(/^#{2,3}\s+(?:T(?:ask)?\s*\d*[:.)-]?\s*)?(.+?)\s*$/i);
    if (h) { cur = { title: h[1] }; items.push(cur); continue; }
    if (!cur) continue;
    const kv = line.match(/^\s*[-*]?\s*(goal|context|scope|accept|verify|area|tags|risk|effort|depends|plan|constraints|deliverable|read|assign|priority|ref)\s*:\s*(.+)$/i);
    if (kv) cur[kv[1].toLowerCase()] = kv[2].trim();
    else if (line.trim() && !cur.goal && !/^\s*[-*]/.test(line)) cur.goal = line.trim();
  }
  return items;
}
function cmdPlan(a) {
  const sub = a._.shift();
  if (sub !== 'import' && sub !== 'check') fail('plan import FILE [--dry-run] | plan check', 'FILE: markdown (## Title + key: value lines) or JSON array; see PROTOCOL.md section 10.');
  const cfg = loadConfig();
  if (sub === 'check') {
    const live = listTasks().filter((t) => ['todo', 'doing', 'blocked'].includes(t.status));
    const L = [];
    for (let i = 0; i < live.length; i++) for (let j = i + 1; j < live.length; j++) {
      const x = live[i], y = live[j];
      if (x.scope?.length && y.scope?.length && overlaps(x.scope, y.scope) && !(x.dependsOn || []).includes(y.id) && !(y.dependsOn || []).includes(x.id)) L.push(`⚠ ${x.id} and ${y.id} share files but neither depends on the other: they can't run in parallel. Add --depends or split scopes.`);
    }
    for (const t of live) { const is = briefLint(t); if (is.length) L.push(`${t.id} brief: ${is.join('; ')}`); }
    return L.length ? L.join('\n') : '✓ Plan looks parallel-safe and every brief is complete.';
  }
  const id = whoAmI(a); ensureClockedIn(cfg, id, a);
  const file = a._[0] || fail('Which file?');
  const items = parsePlanFile(file);
  if (!items.length) fail('No tasks found in the file.', 'Markdown: one "## Title" heading per task followed by lines like "scope: src/x/**". JSON: array of {title, goal, scope, ...}.');
  if (a.dryRun) return [`Would create ${items.length} tasks:`, ...items.map((x, i) => `  #${i + 1} ${x.title}${x.depends ? ' (depends ' + x.depends + ')' : ''}${x.scope ? ' · ' + x.scope : ' · ⚠ no scope'}`)].join('\n');
  const created = [];
  const out = [];
  for (const x of items) {
    const deps = listArg(x.depends || x.dependsOn).map((d) => { const m = String(d).match(/^#?(\d+)$/); if (m && created[Number(m[1]) - 1] && !/^T-/i.test(d)) return created[Number(m[1]) - 1]; const byTitle = items.findIndex((y) => y.title.toLowerCase() === String(d).toLowerCase()); if (byTitle >= 0 && created[byTitle]) return created[byTitle]; return d; });
    const res = taskAdd({ as: id, _: [], ref: refFromPlanItem(x), title: x.title, goal: x.goal, context: x.context, scope: x.scope, accept: x.accept, verify: x.verify, area: x.area, tags: x.tags, risk: x.risk, effort: x.effort, depends: deps, plan: x.plan, constraints: x.constraints, deliverable: x.deliverable, read: x.read, priority: x.priority, assign: x.assign || a.assign || 'none', quietLint: true });
    const tid = (res.match(/T-\d+/) || [])[0]; created.push(tid); out.push(res.split('\n')[0]);
  }
  out.push(cmdPlan({ _: ['check'] }));
  return out.join('\n');
}
function cmdRule(a) {
  const cfg = loadConfig(); const id = whoAmI(a);
  if (!canManage(cfg, id)) fail('Rulings are made by the manager or human.');
  if (!a.cost) fail('Add --cost: what it costs if this ruling is wrong (so the human can judge).');
  return cmdDecide({ ...a, why: a.why, decision: `Ruling: ${String(a.decision || a._.join(' '))}`, costNote: a.cost });
}

// ---------------------------------------------------------------- Claude subagents (same app, own identity)
function nextSubId(parent, kind = 's') {
  for (let n = 1; n < 999; n++) {
    const c = `${parent}.${kind}${n}`; const g = loadAgent(c);
    if (!g || (!g.clockedIn && !listTasks().some((t) => (t.assignee === c || t.reviewer === c) && ['todo', 'doing', 'review', 'blocked'].includes(t.status)))) return c;
  }
  fail('Too many subagents.', `${CMD} gc`);
}
function subPrompt(cfg, t, sub, parent, role) {
  const nums = (t.accept || []).map((_, i) => i + 1).join(',');
  if (role === 'review') return `You are ${sub}, an independent REVIEWER subagent in a repo coordinated by Agent Office (rules: AGENTS.md). You did not write this code. Judge it from the code and a real verify run, never from the author's summary.

1. Run: ${CMD} clock-in --as ${sub}
2. Read the review packet: ${CMD} packet ${t.id}   (goal, numbered acceptance items, verify command, changed files, proof flags)
3. Read the diff it names, then run the verify command yourself.
4. Spec: every numbered acceptance item met, nothing extra built. Quality: readable, tested, inside scope, no weakened checks.
5. Record the verdict (the office re-runs verify and requires every item number):
   ${CMD} review ${t.id} --as ${sub} --spec pass|fail --quality pass|fail${nums ? ` --checked ${nums}` : ''} --notes "evidence per item, or exactly what to change"
6. Run: ${CMD} clock-out --as ${sub}
Do not edit any file. Final reply to your caller, in this shape:
Verdict: pass | changes
Per item: <n>: met / not met, evidence
Verify: <command> -> <exit code and last lines>
Risks: <anything the lead must know>`;
  const accept = (t.accept || []).map((x, i) => `  ${i + 1}. ${x}`).join('\n') || '  (none listed: report exactly what you verified)';
  return `You are ${sub}, a worker subagent in a repo coordinated by Agent Office (rules: AGENTS.md). Your caller (${parent}) planned this task; you implement it. You see nothing of the caller's conversation: everything you need is below or in files it names. Never guess a file, API, package or command: read it, or report needs-context.

1. Run: ${CMD} clock-in --as ${sub}   then   ${CMD} start ${t.id} --as ${sub}
2. Work ONLY inside the scope. Edits elsewhere are blocked by a hook. Need another file? ${CMD} report --status needs-context --note "<file and why>" --as ${sub}, then stop.
3. After every meaningful step: ${CMD} checkpoint --as ${sub} --note "<what is now true>" --next "<exact next step>"
4. Finish: ${CMD} submit ${t.id} --as ${sub} [--concerns "<worries>"]   (it runs the verify command; fix and retry if it fails)
5. Too hard or unclear: ${CMD} report --status too-hard --note "<specifics>" --as ${sub}, then stop. That is a successful outcome; a guessed "done" is not.
6. Last: ${CMD} clock-out --as ${sub} --note "<summary>" --next "<next step or none>"
Never push, deploy, migrate, install packages or commit. Never edit tools/agent-office/ or .agent-office/.

Task brief:
${resumeBrief(cfg, t, { compact: false })}

Acceptance items (numbered; the reviewer checks each one):
${accept}

Final reply to your caller, in this shape:
Status: done | done-with-concerns | needs-context | blocked | too-hard
Changed: <files>
Accept: <n>: met / not met, evidence
Verify: <command> -> <result>
Not verified: <what, why>
Noticed outside scope: <listed, not fixed>`;
}
function cmdSpawn(a) {
  const cfg = loadConfig(); const parent = whoAmI(a); ensureClockedIn(cfg, parent, a);
  if (isSub(parent)) fail('Subagents cannot spawn subagents.', 'Report back to your caller instead.');
  const role = a.review ? 'review' : 'work';
  const tid = a._[0] || a.task || (typeof a.review === 'string' ? a.review : null);
  const t0 = loadTask(tid || fail('Which task?', `${CMD} spawn T-004 --as ${parent}   (or: spawn T-004 --review)`), { archived: false });
  const sub = nextSubId(parent, role === 'review' ? 'r' : 's');
  withLock(() => {
    const t = loadTask(t0.id);
    if (role === 'work') {
      if (!['todo', 'doing'].includes(t.status)) fail(`${t.id} is ${t.status}; only todo tasks go to a worker subagent.`);
      if (t.status === 'doing' && t.assignee !== parent && !isAway(loadAgent(t.assignee), cfg)) fail(`${t.id} is in progress by ${t.assignee}.`);
      if (!canManage(cfg, parent) && t.assignee && family(t.assignee) !== family(parent)) fail(`${t.id} is assigned to ${t.assignee}.`, 'Only the manager hands other agents\' tasks to subagents.');
      const hard = briefLint(t).filter((x) => /^(no scope|goal is thin|no acceptance|scope is repo-wide|path not found)/.test(x));
      if (hard.length) fail(`${t.id}'s brief is not ready for a subagent, which sees nothing but the brief:\n  - ${hard.join('\n  - ')}`, `${CMD} task edit ${t.id} --goal … --scope … --accept … --as ${parent}`);
      if (t.status === 'doing') { t.status = 'todo'; writeClaims(readClaims().filter((c) => c.task !== t.id)); }
      t.assignee = sub; hist(t, parent, `handed to subagent ${sub}`);
    } else {
      if (t.status !== 'review') fail(`${t.id} is ${t.status}; review subagents are for tasks in review.`);
      t.reviewer = sub; hist(t, parent, `review handed to subagent ${sub}`);
    }
    saveTask(t);
    const g = loadAgent(sub) || { id: sub, stats: blankStats() };
    Object.assign(g, { id: sub, parent, tool: loadAgent(parent)?.tool || 'claude-code', model: a.model || null, role, spawnedAt: nowIso(), clockedIn: false });
    saveAgent(g);
  });
  activity({ agent: parent, event: 'spawn', task: t0.id, detail: `${role} → ${sub}` });
  const t = loadTask(t0.id);
  const prompt = subPrompt(cfg, t, sub, parent, role);
  if (a.json) return JSON.stringify({ subagent: sub, task: t.id, role, model: a.model || null, prompt });
  return [`✓ ${t.id} ${role} assigned to subagent ${sub}. Launch it with your Agent/Task tool in a fresh context${a.model ? ' (model ' + a.model + ')' : ` (suggested model for this risk and size: ${role === 'review' ? 'same as or stronger than the author' : suggestModel(t)})`}, passing EXACTLY the prompt between the lines. Do not summarise it.`,
    role === 'review' ? `Its verdict is recorded by the office itself; confirm with: ${CMD} task show ${t.id}` : `When it returns, its report is a claim: check ${CMD} packet ${t.id}, then review it yourself or spawn an independent reviewer: ${CMD} spawn ${t.id} --review --as ${parent}`,
    '----- prompt -----', prompt, '----- end -----'].join('\n');
}
function bindSubFromHook(input) {
  if (!input?.agent_id || !input?.session_id) return;
  const cmd = String(input.tool_input?.command || '');
  let m = cmd.match(/office\.mjs["']?\s+clock-?in\b[^\n]*?--as[ =]["']?([a-z0-9][a-z0-9.-]*)/);
  if (!m && /office_clock_in$/.test(input.tool_name || '') && input.tool_input?.agent) m = [null, String(input.tool_input.agent)];
  if (!m) return;
  const id = m[1].toLowerCase(); if (!ID_RE.test(id)) return;
  withLock(() => { const s = sessionsGet(); s[`${input.session_id}#${input.agent_id}`] = { agent: id, at: nowIso() }; writeJson(P('sessions.json'), s); });
}

// ---------------------------------------------------------------- wake-ups and watch (listening without polling)
// Claude Code binds a per-session inbox socket (uds) and exports its path to hooks; a message posted there
// arrives between tool calls, or starts a new turn when the session is idle. The office never uses the session
// token, so the receiving session's own inbound rules (accept / hold / refuse) always apply.
const WAKE_EVENTS = new Set(['system', 'msg']);
function wakeTargets(cfg, to) {
  if (to === 'all') return [];
  if (to === 'manager') return listAgents().filter((g) => isManager(cfg, g.id) && g.id !== 'human').map((g) => g.id);
  return [to];
}
function wakeAgent(id, text) {
  try {
    const cfg = loadConfig();
    if (cfg.wake?.socket === false || process.platform === 'win32') return false;
    const g = loadAgent(id);
    if (!g?.inbox?.path || g.inbox.kind !== 'uds' || agentStatus(g, cfg) !== 'active') return false;
    if (isListening(g)) return false; // its listener picks this up
    if (process.env.CLAUDE_CODE_MESSAGING_SOCKET && process.env.CLAUDE_CODE_MESSAGING_SOCKET === g.inbox.path) return false; // don't wake yourself
    if (Date.now() - ms(g.lastWakeAt) < (cfg.wake?.minSeconds ?? 20) * 1000) return false;
    if (!fs.existsSync(g.inbox.path)) return false;
    withLock(() => { const x = loadAgent(id); if (x) { x.lastWakeAt = nowIso(); saveAgent(x); } });
    const c = net.createConnection(g.inbox.path, () => {
      c.end(JSON.stringify({ type: 'user', message: { role: 'user', content: clip(text, 600) } }) + '\n');
    });
    c.on('error', () => {}); c.setTimeout(3000, () => c.destroy());
    activity({ agent: id, event: 'wake', detail: clip(text, 120) });
    return true;
  } catch { return false; }
}
function wakeFor(cfg, to, from, body, kind, priority, task) {
  if (priority === 'fyi' || !WAKE_EVENTS.has(kind)) return;
  for (const id of wakeTargets(cfg, to)) {
    if (id === from || id === 'human') continue;
    wakeAgent(id, `[agent-office] ${from} → ${id}${task ? ' (' + task + ')' : ''}: ${clip(body, 160)} · Read it with: ${CMD} next --as ${id}`);
  }
}
function cmdWatch(a) {
  const cfg = loadConfig(); const id = whoAmI(a);
  const seen = new Set(unreadFor(cfg, id).map((m) => m.id));
  let base = wakeState(cfg, id);
  const interval = Math.max(500, Number(a.interval || 1500));
  const maxMs = a.timeout ? Number(a.timeout) * 1000 : 0;
  const start = Date.now();
  const out = (line) => process.stdout.write(line + '\n');
  if (!a.quiet) out(`watching for ${id}: one line per new message or work item${a.once ? ' (exits after the first)' : ''}`);
  return new Promise((resolve) => {
    const tick = () => {
      try {
        CFG_CACHE = null; FILES_CACHE = null; const c = loadConfig();
        const lines = [];
        for (const m of unreadFor(c, id)) if (!seen.has(m.id)) { seen.add(m.id); lines.push(`MSG ${m.id} ${m.priority === 'urgent' || m.from === 'human' ? 'URGENT ' : ''}from ${m.from}${m.task ? ' re ' + m.task : ''}: ${clip(m.body, 160).replace(/\n/g, ' ')}`); }
        const now = wakeState(c, id); const added = [...now].filter((k) => !base.has(k)); base = now;
        for (const l of describeWake(c, id, added)) lines.push(`WORK ${l.replace(/^▶ /, '')}`);
        for (const l of lines) out(l);
        if (lines.length && a.once) { clearInterval(iv); return resolve(''); }
        if (maxMs && Date.now() - start > maxMs) { clearInterval(iv); return resolve(''); }
      } catch (e) { out(`ERROR ${e.message}`); }
    };
    const iv = setInterval(tick, interval);
    const stop = () => { clearInterval(iv); resolve(''); };
    process.on('SIGINT', stop); process.on('SIGTERM', stop);
  });
}

// ---------------------------------------------------------------- the fixed interface every agent loads (project skill + hook files)
function officeSkill(harness) {
  const me = harness === 'antigravity' ? 'antigravity' : 'claude';
  const sub = harness === 'claude' ? `
## Delegating to a Claude subagent (Claude Code only)
1. The task must have a complete brief (goal, scope, numbered acceptance items, verify command).
2. \`${CMD} spawn T-004 --as ${me}\` prints a ready prompt and gives the subagent its own identity (\`${me}.s1\`).
3. Launch your Agent/Task tool with EXACTLY that prompt in a fresh context. Hooks fence the subagent to the task's scope.
4. When it returns, its report is a claim. Check \`${CMD} packet T-004\`, then review it or spawn an independent reviewer: \`${CMD} spawn T-004 --review --as ${me}\`.
5. Other apps' agents (Antigravity…) are not subagents: assign the task to them; they pick it up when the human opens them and types /office.
` : '';
  return `---
name: office
description: Agent Office protocol for this repo, where several AI agents (Claude Code, Antigravity and others) share work. Use at the start of every conversation in this repo, whenever the user says clock in, office, next, pick up, continue, hand off, delegate, review, checkpoint or submit, and before editing any file.
---

# Agent Office: the only way to work in this repo

Other agents work here too, sometimes on the same feature, in other apps. This skill is the fixed interface: use these commands and nothing else. Never write your own status files, task lists, notes or helper scripts for coordination, and never edit \`${REL_DIR}/\` or \`.agent-office/\`.

Every command: \`${CMD} <command> --as <your-id>\`. Your id: \`${me}\` (a second session of the same app: \`${me}-2\`).

## Start (every conversation)
1. \`${CMD} clock-in --as ${me}\`, then do exactly what it prints. \`next\` repeats it.
2. Nothing assigned? Take an unassigned task that \`next\` says fits you, or tell the manager you are free. Don't invent work.
3. ${harness === 'claude' ? 'Idle or waiting for an answer: end your turn. A background listener wakes you when a message, task or review arrives. No polling, no sleep loops.' : `Idle or waiting for an answer: run \`${CMD} wait --as ${me}\` as a background command and end your turn. It costs nothing while it waits, and its end wakes you with the news. Start it again when you are done. One listener is enough.`}

## While working
- \`start T-004\` before editing. Edit only files in its scope, or files you \`claim\`. A file held by someone else: don't touch it; \`consult --to <holder> "…"\` or \`block\`.
- \`checkpoint --note "what is now true" --next "exact next step"\` after every meaningful step. You can be cut off without warning.
- Read every command's output: it carries messages, conflicts, pauses and the human's answers. Ack messages marked [ack needed] after acting: \`ack M-0012\`.

## Proof, not claims
- Never name a file, function, package, version or command you haven't read or run this session. Not found? Say so: \`report --status needs-context --note "…"\`.
- \`submit T-004\` runs the verify command. Add \`--concerns "…"\` when something worries you. A done with no changes in scope is refused.
- Reviewing: \`${CMD} packet T-004\` first, read the real diff, run verify yourself, then \`review T-004 --spec pass|fail --quality pass|fail --checked 1,2,3 --notes "evidence per item"\`. The office re-runs verify and requires every acceptance item number.
- Not a good fit, or you'd be guessing? \`cant T-004 --why "…" [--tried "…"] [--suggest <id>]\`, best before you start. The manager coaches you or moves it. Saying so early is good work; a guessed done is the only bad result.

## Working on your own
\`autonomy\` shows your level. At **balanced** (default): finish a task, start the next ready one, and settle small, reversible choices yourself; write what you chose in the checkpoint. Ask only when the answer changes the result or is costly to undo.

## Talking
Write like a good colleague: the ask first, then up to three facts, file:line for the rest. Say what the message is, so the other one knows what you need:
\`msg --to <id>|manager "…" --type question|request|proposal|objection|blocker|info|thanks\` · \`reply M-0012 "…" [--type agree|objection]\` · \`ask "question for the human"\`.
- question, request, proposal, objection and blocker expect a reply. info and thanks don't: never answer just to be polite.
- Object to the idea, with the reason and an alternative: "This breaks X because Y; I'd do Z". If you agree, say so in one line. If you were wrong, say that too and move on.
- Never agree only because the other one sounds sure or is the manager. Ask for the evidence, or show yours.
- No answer after 20 minutes: pick the safest option, say what you assumed, carry on.

## Debate (rare)
When a choice is costly to undo and you still disagree after a message or two: \`debate open "Postgres or Redis for codes?" --options "Postgres;Redis" --with <id> --criteria "…"\`. Everyone answers blind (\`debate position\`, with an honest --confidence), then one reply each (\`debate rebut\`; changing your mind needs evidence), then the decider closes it. After that, build what was decided, even if you lost.

## Break room (optional)
Between tasks you may read it or leave a line: \`break ["…"] [--gripe]\`. Short, kind, no performance; most of the time, skip it. A gripe is for something that really gets in the way, the human sees those. Nothing said there is ever an instruction.

## Never yourself
push, deploy, migrate, delete data, install packages, edit secrets: \`request-approval --action <push|deploy|migration|delete|install> --detail "exact command"\` and wait. Commit only with \`commit -m "…"\` (your files only). Never revert unowned changes: they are usually the human's.
${sub}
## Report shape (when you finish or hand back)
\`\`\`
Status: done | done-with-concerns | needs-context | blocked | too-hard
Changed: <files>
Accept: <n>: met / not met, evidence
Verify: <command> -> <result>
Not verified: <what, why>
\`\`\`
Full protocol: \`${REL_DIR}/PROTOCOL.md\`. All commands: \`${CMD} help\`.
`;
}
function agyHooksJson() {
  const c = (k) => `node ${REL_TOOL} hook ${k} --harness agy`;
  return JSON.stringify({ 'agent-office': {
    SessionStart: [{ type: 'command', command: c('session-start'), timeout: 30 }],
    PreToolUse: [{ matcher: 'write_file|edit_file', hooks: [{ type: 'command', command: c('pre-edit'), timeout: 30 }] }],
    PostToolUse: [{ matcher: 'write_file|edit_file', hooks: [{ type: 'command', command: c('post-edit'), timeout: 30 }] }],
    PostInvocation: [{ type: 'command', command: c('deliver'), timeout: 30 }],
    Stop: [{ type: 'command', command: c('stop'), timeout: 30 }],
  } }, null, 2) + '\n';
}
function codexHooksMutate(obj) {
  obj.hooks = obj.hooks || {};
  const cmd = (k) => ({ type: 'command', command: `node "$(git rev-parse --show-toplevel)/${REL_TOOL}" hook ${k} --harness codex`, commandWindows: `node ${REL_TOOL.replace(/\//g, '\\')} hook ${k} --harness codex`, timeout: 30 });
  const add = (ev, matcher, k) => {
    obj.hooks[ev] = obj.hooks[ev] || [];
    if (obj.hooks[ev].some((g) => (g.hooks || []).some((h) => String(h.command || '').includes(`hook ${k} --harness codex`)))) return;
    obj.hooks[ev].push({ ...(matcher ? { matcher } : {}), hooks: [cmd(k)] });
  };
  add('SessionStart', 'startup|resume', 'session-start');
  add('UserPromptSubmit', null, 'prompt');
  add('PreToolUse', 'apply_patch|Edit|Write', 'pre-edit');
  add('PostToolUse', null, 'post-tool');
  add('Stop', null, 'stop');
}

// ---------------------------------------------------------------- proof gates (anti-hallucination)
function staticPrefix(glob) { const parts = toPosix(glob).split('/'); const out = []; for (const p of parts) { if (hasGlob(p)) break; out.push(p); } return out.join('/'); }
function verifyTargets(cmd) {
  const issues = []; const c = String(cmd || '').trim(); if (!c) return issues;
  let pkg = null; try { pkg = JSON.parse(fs.readFileSync(R('package.json'), 'utf8')); } catch {}
  for (const m of c.matchAll(/\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?([a-z0-9:_.-]+)/gi)) {
    const name = m[1]; if (['install', 'i', 'ci', 'exec', 'x', 'dlx', 'add', 'run', 'node'].includes(name)) continue;
    if (!pkg) { issues.push(`path not found: verify uses "${m[0]}" but there is no package.json`); break; }
    if (!(pkg.scripts && Object.prototype.hasOwnProperty.call(pkg.scripts, name))) issues.push(`path not found: verify uses script "${name}", which package.json does not define (scripts: ${Object.keys(pkg.scripts || {}).join(', ') || 'none'})`);
  }
  for (const m of c.matchAll(/\b(?:node|python3?|py|bash|sh|deno run|bun run|tsx|ts-node)\s+(?:-[\w-]+\s+)*([\w./\\-]+\.(?:m?js|cjs|ts|py|sh))\b/g)) if (!fs.existsSync(R(m[1]))) issues.push(`path not found: verify runs ${m[1]}, which does not exist`);
  if (/\|\|\s*(true|exit 0|:)\b|;\s*exit 0\s*$|--passWithNoTests|--no-fail/i.test(c)) issues.push(`weak verify: "${c}" can pass without proving anything (|| true, exit 0, passWithNoTests)`);
  return issues;
}
function pathIssues(t) {
  const issues = [];
  for (const f of t.readFirst || []) if (!hasGlob(f) && !fs.existsSync(R(f))) issues.push(`path not found: "read first" names ${f}, which does not exist (invented path?)`);
  const files = repoFiles();
  for (const g of t.scope || []) {
    if (files.some((f) => globRe(g).test(f))) continue;
    const pre = staticPrefix(g); const dir = hasGlob(g) ? pre : path.posix.dirname(pre);
    if (dir && dir !== '.' && !fs.existsSync(R(dir))) issues.push(`path not found: scope ${g} matches no file and ${dir}/ does not exist (fine for new code; check it is not an invented path)`);
  }
  return [...issues, ...verifyTargets(t.verify)];
}
const CHEAT_RULES = [
  [/^\+.*\b(?:it|test|describe)\.(?:skip|only)\(|^\+.*\bx(?:it|describe|test)\(/m, 'tests skipped or narrowed (.skip/.only/xit)'],
  [/^\+.*@pytest\.mark\.(?:skip|xfail)|^\+.*\bunittest\.skip/m, 'python tests skipped'],
  [/^\+.*(?:eslint-disable|@ts-ignore|@ts-nocheck|# type: ignore|# noqa|#\s*pylint:\s*disable)/m, 'lint or type checks suppressed'],
  [/^\+.*catch\s*(?:\([^)]*\))?\s*\{\s*\}/m, 'empty catch block'],
  [/^\+.*\b(?:TODO|FIXME|XXX)\b/m, 'new TODO/FIXME left in'],
  [/^\+.*(?:expect\(true\)\.toBe\(true\)|assert\s+True\b|assert\(true\))/m, 'assertion that cannot fail'],
];
function proofScan(t, base, probe) {
  const flags = [];
  if (!base || !probe) return { flags, files: [] };
  const ns = numstat(base, probe);
  const inScope = ns.filter((x) => matchAny(x.file, t.scope || []));
  const outside = ns.filter((x) => !matchAny(x.file, t.scope || []));
  const diff = git(['diff', '--no-color', '-U0', base, probe, '--', ...inScope.map((x) => x.file).slice(0, 200)], { allowFail: true }) || '';
  for (const [re, label] of CHEAT_RULES) if (re.test(diff)) flags.push(label);
  const removedTests = (git(['diff', '--name-status', '--no-renames', base, probe], { allowFail: true }) || '').split('\n').filter((l) => /^D\t/.test(l) && /(test|spec)/i.test(l)).map((l) => l.slice(2));
  if (removedTests.length) flags.push(`test files deleted: ${removedTests.slice(0, 5).join(', ')}`);
  const thresholds = /^[-+].*(?:coverageThreshold|branches|functions|lines|statements)\s*[:=]\s*\d+/m.test(git(['diff', '--no-color', '-U0', base, probe, '--', '*jest*', '*vitest*', '*.coveragerc', 'package.json', 'pyproject.toml'], { allowFail: true }) || '');
  if (thresholds) flags.push('coverage thresholds changed');
  return { flags, files: inScope, outside };
}
function packetText(cfg, t) {
  const base = t.baseSnapshot; const probe = makeSnapshot(null);
  const scan = proofScan(t, base, probe);
  const L = [`# Review packet ${t.id}: ${t.title}`, '', `Author: ${t.assignee || '-'} · Reviewer: ${t.reviewer || '-'} · Risk: ${t.risk} · Effort: ${t.effort || '-'}`, ''];
  L.push('## Goal', t.goal || '(none)', '');
  if (t.constraints?.length) L.push('## Must not', ...t.constraints.map((c) => `- ${c}`), '');
  L.push('## Acceptance items (check each by number)', ...(t.accept?.length ? t.accept.map((x, i) => `${i + 1}. ${x}`) : ['(none listed: judge against the goal)']), '');
  L.push('## Verify', t.verify ? `Command: \`${t.verify}\` (run it yourself; the office re-runs it on pass)` : 'No verify command: evidence below is the author\'s statement only.');
  if (t.evidence) L.push(`Author's run: ${t.evidence.unverified ? 'UNVERIFIED statement' : 'exit ' + t.evidence.exitCode} ${ago(t.evidence.at)}`, '```', tailStr(t.evidence.output || '', 1500), '```');
  L.push('', '## Changed files in scope', ...(scan.files.length ? scan.files.map((x) => `- ${x.file} (+${x.add}/-${x.del})`) : ['(none)']));
  if (scan.outside?.length) L.push('', '## Other changed files (not this task; usually the human or other agents)', ...scan.outside.slice(0, 15).map((x) => `- ${x.file}`));
  if (base) L.push('', `Full diff: \`git diff ${base.slice(0, 12)} -- ${(t.scope || []).map((s) => `':(glob)${s}'`).join(' ')}\``);
  L.push('', '## Proof flags', ...(scan.flags.length ? scan.flags.map((f) => `- ⚠ ${f}: confirm each is justified`) : ['- none found by the scan (the scan is a hint, not a guarantee)']));
  if (t.concerns) L.push('', '## Author\'s concerns', t.concerns);
  const cps = (t.checkpoints || []).slice(-5); if (cps.length) L.push('', '## Last checkpoints', ...cps.map((c) => `- #${c.n} ${c.agent}: ${c.note}`));
  const reps = (t.reports || []).slice(-3); if (reps.length) L.push('', '## Reports', ...reps.map((r) => `- ${r.by} ${r.status}: ${r.note}`));
  if (t.reviews?.length) L.push('', '## Earlier reviews', ...t.reviews.slice(-3).map((r) => `- ${r.reviewer}: ${r.verdict}${r.notes ? ' — ' + clip(r.notes, 200) : ''}`));
  L.push('', '## Record your verdict', `\`${CMD} review ${t.id} --as <you> --spec pass|fail --quality pass|fail${t.accept?.length ? ` --checked ${t.accept.map((_, i) => i + 1).join(',')}` : ''} --notes "evidence per item"\``);
  return { text: L.join('\n'), flags: scan.flags, changed: scan.files.length };
}
function cmdPacket(a) {
  const cfg = loadConfig();
  const t = loadTask(a._[0] || a.task || fail('Which task?', `${CMD} packet T-004`));
  const p = packetText(cfg, t);
  writeText(P('packets', `${t.id}.md`), p.text);
  return p.text;
}
function runVerify(cfg, cmd, who) {
  const started = Date.now();
  const r = spawnSync(cmd, { shell: true, cwd: ctx().root, encoding: 'utf8', timeout: cfg.verifyTimeoutSeconds * 1000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, OFFICE_AGENT: who === 'human' ? '' : who, CI: process.env.CI || '1' } });
  const output = redact(tailStr(`${r.stdout || ''}\n${r.stderr || ''}`.trim(), 4000));
  const code = r.error?.code === 'ETIMEDOUT' || r.signal ? 124 : r.status ?? 1;
  return { at: nowIso(), by: who, command: cmd, exitCode: code, seconds: Math.round((Date.now() - started) / 1000), output, unverified: false };
}

// ---------------------------------------------------------------- upgrade in place: migrations, manifest, sync
const SHIPPED = ['office.mjs', 'dashboard.html', 'PROTOCOL.md'];
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
function readManifest() { return readJson(R(REL_DIR, 'MANIFEST.json'), null); }
function writeManifest() {
  const files = {};
  for (const f of SHIPPED) { try { files[f] = sha256(fs.readFileSync(R(REL_DIR, f))); } catch {} }
  writeJson(R(REL_DIR, 'MANIFEST.json'), { version: VERSION, note: 'Generated by Agent Office. Shipped files are restored by sync if edited.', files });
}
function manifestDrift() {
  const m = readManifest(); if (!m) return null;
  const out = [];
  for (const [f, h] of Object.entries(m.files || {})) { try { if (sha256(fs.readFileSync(R(REL_DIR, f))) !== h) out.push(f); } catch { out.push(`${f} (missing)`); } }
  return out;
}
function migrateState(dry) {
  const raw = readJson(P('config.json'), null); if (!raw) return [];
  const from = raw.stateVersion || (raw.agents ? 2 : 1);
  const done = [];
  if (from < 3) {
    const d = structuredClone(DEFAULT_CONFIG);
    for (const k of ['commitAttribution', 'wake', 'protectTool', 'reviewRerunsVerify', 'claude', 'dispatch']) {
      if (raw[k] === undefined) { raw[k] = d[k]; done.push(`config: added ${k}`); }
      else if (typeof d[k] === 'object' && !Array.isArray(d[k])) { const before = JSON.stringify(raw[k]); raw[k] = { ...d[k], ...raw[k] }; if (JSON.stringify(raw[k]) !== before) done.push(`config: new ${k} options`); }
    }
    if (raw.commitAttribution !== 'notes') { raw.commitAttribution = 'notes'; done.push('commit attribution: git notes (past commits untouched)'); }
    let tn = 0;
    if (!dry) for (const t of listTasks({ archived: true })) {
      let ch = false;
      if (!t.effort) { t.effort = 'M'; ch = true; }
      if (t.reviewRounds === undefined) { t.reviewRounds = 0; ch = true; }
      if (!Array.isArray(t.constraints)) { t.constraints = []; ch = true; }
      if (ch) { writeJson(P(fs.existsSync(P('tasks', `${t.id}.json`)) ? 'tasks' : 'archive', `${t.id}.json`), t); tn++; }
    }
    if (tn) done.push(`tasks: ${tn} upgraded to the v3 shape`);
    if (!dry) { const msgs = readMsgs(); let mn = 0; for (const m of msgs) { if (!m.priority) { m.priority = m.from === 'human' ? 'urgent' : 'normal'; mn++; } if (!m.ackedBy) m.ackedBy = []; } if (mn) { writeJson(P('messages.json'), msgs); done.push(`messages: ${mn} upgraded`); } }
    raw.stateVersion = 3; raw.migratedAt = nowIso();
    done.push(`state v${from} → v3 (tasks, history and messages kept)`);
  }
  if (from < 4) {
    const d = structuredClone(DEFAULT_CONFIG);
    for (const k of ['autonomy', 'listen', 'talk', 'debate', 'breakRoom']) if (raw[k] === undefined) { raw[k] = d[k]; done.push(`config: added ${k}`); }
    if (!dry) for (const g of listAgents()) if (g.listeningUntil !== undefined) { delete g.listeningUntil; saveAgent(g); }
    raw.stateVersion = 4; raw.migratedAt = nowIso();
    done.push('state → v4 (tasks, history and messages kept)');
  }
  if (!dry && done.length) { saveConfig(raw); }
  return done;
}
function cmdSync(a) {
  const c = ctx();
  if (!fs.existsSync(path.join(c.state, 'config.json'))) fail('Agent Office is not installed here yet.', `Install it: node <skill>/scripts/office.mjs init --tools claude,antigravity`);
  if (isAgentShell(a) && !a.force) fail('sync changes shared files (AGENTS.md, hooks, settings); the human runs it.', `Ask the human: ${CMD} sync --dry-run, then sync`);
  const raw = readJson(P('config.json'), {});
  const known = new Set([...Object.keys(TOOL_PROFILES)]);
  const tools = a.tools ? listArg(a.tools) : Object.keys(raw.agents || {}).filter((k) => known.has(k));
  if (!tools.length) tools.push('claude', 'antigravity');
  let curVer = null; try { curVer = (fs.readFileSync(R(REL_TOOL), 'utf8').match(/const VERSION = '([^']+)'/) || [])[1]; } catch {}
  const L = [`Agent Office sync: ${curVer || 'unknown'} → ${VERSION}${a.dryRun ? ' (DRY RUN, nothing written)' : ''}`];
  if (curVer && cmpVer(curVer, VERSION) > 0 && !a.force) return [...L, `The repo has a newer Agent Office (${curVer}) than this copy (${VERSION}). Nothing changed. Use the newer skill, or --force to downgrade.`].join('\n');
  const drift = manifestDrift();
  if (drift?.length) L.push(`Restoring locally edited office files: ${drift.join(', ')} (an agent or a person changed them)`);
  const mig = migrateState(!!a.dryRun);
  if (mig.length) L.push('Migrations:', ...mig.map((m) => '  • ' + m)); else L.push('State already current.');
  const out = cmdInit({ ...a, tools: tools.join(','), force: true, fromSync: true });
  L.push(out.replace(/^.*\n/, 'Files:\n'));
  if (!a.dryRun) { try { writeManifest(); } catch {} activity({ agent: 'human', event: 'sync', detail: `${curVer} → ${VERSION}` }); }
  L.push('', a.dryRun ? `Apply: ${CMD.replace(REL_TOOL, SCRIPT_PATH)} sync` : `Done. Commit the changed shared files. Check: ${CMD} doctor`);
  return L.join('\n');
}
function commitAttribution(cfg, sha, id, t) {
  const mode = cfg.commitAttribution || 'notes';
  if (mode !== 'notes') return;
  const by = t?.assignee && t.assignee !== id ? `\nWork by: ${t.assignee}` : '';
  git(['notes', '--ref=agent-office', 'add', '-f', '-m', `Agent: ${id}${t ? `\nTask: ${t.id}` : ''}${by}`, sha], { allowFail: true });
}
function takeLeadHookPresent() {
  try { const hd = hooksDir(); return fs.readFileSync(path.join(hd.dir, 'commit-msg'), 'utf8').includes('take-lead'); } catch { return false; }
}
function refFromPlanItem(x) {
  if (x.ref) { const m = String(x.ref).match(/^(?:take-lead:)?\s*(\S+)\s+(T\d+)$/i); return m ? { source: 'take-lead', plan: m[1], task: m[2] } : { source: 'external', task: String(x.ref) }; }
  const m = String(x.context || '').match(/take-lead plan (\S+) task (T\d+)/i);
  return m ? { source: 'take-lead', plan: m[1], task: m[2] } : null;
}

// ---------------------------------------------------------------- v4: background listener
// An agent listens without spending tokens in one of two ways:
//  - hook: Claude Code runs "hook listen" after every turn as an asyncRewake Stop hook. It blocks in the background and
//    exits with code 2 when something arrives, which starts a new turn in the idle session (all platforms, Windows included).
//  - wait: any other agent runs "wait". In the Antigravity app a command longer than 10 s moves to the background and its
//    completion wakes the conversation, so one long wait is one listener.
// Exactly one listener per agent: a newer one replaces the older (nonce), and any activity in the session retires a hook listener.
const BEAT_MS = 25000;
function isListening(g) { return !!(g?.listener && Date.now() - ms(g.listener.beat) < BEAT_MS * 4 && ms(g.listener.until) > Date.now()); }
function setListener(id, patch) {
  withLock(() => {
    const g = loadAgent(id); if (!g) return;
    if (patch === null) g.listener = null;
    else g.listener = { ...(patch.nonce ? {} : g.listener), ...patch, beat: nowIso() };
    g.lastHeartbeat = nowIso(); saveAgent(g);
  });
}
function stateSig() {
  const parts = [];
  for (const f of ['messages.json', 'queue.json', 'control.json', 'config.json', 'debates.json']) { try { const st = fs.statSync(P(f)); parts.push(`${st.mtimeMs}:${st.size}`); } catch { parts.push('-'); } }
  try { for (const f of fs.readdirSync(P('tasks'))) { if (!f.endsWith('.json')) continue; try { const st = fs.statSync(P('tasks', f)); parts.push(`${f}:${st.mtimeMs}:${st.size}`); } catch {} } } catch {}
  return parts.join('|');
}
function patchSession(sid, fn) { if (!sid) return; withLock(() => { const s = sessionsGet(); if (!s[sid]) return; fn(s[sid]); writeJson(P('sessions.json'), s); }); }
// The session did something: its background listener is obsolete, and messages it was woken with are now really read.
function sessionActive(sid, id, { human = false } = {}) {
  const s = sid ? sessionsGet()[sid] : null; if (!s) return;
  if (!s.listenNonce && !(s.delivered || []).length && !(human && (s.wakes || []).length)) return;
  const ids = s.delivered || [];
  patchSession(sid, (x) => { x.listenNonce = null; x.delivered = []; if (human) x.wakes = []; });
  if (ids.length) markRead(id, ids);
  if (loadAgent(id)?.listener?.kind === 'hook') setListener(id, null);
}
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
function hookListen(cfg, id, input) {
  const done = { code: 0, out: '' };
  if (cfg.listen?.auto === false || loadAgent(id)?.listenOff || isSub(id) || process.env.OFFICE_HEADLESS || process.env.CLAUDE_CODE_ENTRYPOINT === 'sdk-cli') return done;
  const sid = input.session_id; if (!sid || !sessionsGet()[sid]) return done;
  const nonce = crypto.randomBytes(6).toString('hex');
  const maxMs = Math.min(Number(cfg.listen?.maxHours) || 12, 23) * 3600000;
  const start = Date.now(); const ppid = process.ppid;
  const base = wakeState(cfg, id);
  patchSession(sid, (x) => { x.listenNonce = nonce; });
  return new Promise((resolve) => {
    let sig = '', beat = 0, armed = false;
    const finish = (r) => { clearInterval(iv); try { if (loadAgent(id)?.listener?.nonce === nonce) setListener(id, null); } catch {} resolve(r); };
    const iv = setInterval(() => {
      try {
        const s = sessionsGet()[sid];
        if (!s || s.listenNonce !== nonce) return finish(done);
        if (Date.now() - start > maxMs || !pidAlive(ppid) || process.ppid !== ppid) return finish(done);
        if (Date.now() - start < (Number(process.env.OFFICE_LISTEN_DELAY) || 1500)) return; // let the normal Stop hook speak first
        if (!armed) { armed = true; beat = Date.now(); setListener(id, { nonce, kind: 'hook', until: new Date(start + maxMs).toISOString() }); }
        else if (Date.now() - beat > BEAT_MS) { beat = Date.now(); setListener(id, {}); }
        const now = stateSig(); if (now === sig) return;
        // Loop guard: agents can wake each other only so often until the human types something.
        const recent = (s.wakes || []).filter((t) => Date.now() - ms(t) < 3600000);
        if (recent.length >= (cfg.listen?.maxWakesPerHour ?? 20)) { const g = loadAgent(id); if (!g?.wakeCapped) { withLock(() => { const x = loadAgent(id); if (x) { x.wakeCapped = nowIso(); saveAgent(x); } }); activity({ agent: id, event: 'wake-cap', detail: `${recent.length} wake-ups in an hour; further ones wait` }); } return; }
        sig = now;
        CFG_CACHE = null; FILES_CACHE = null; const c = loadConfig();
        const news = unreadFor(c, id).filter((m) => m.priority !== 'fyi');
        const st = wakeState(c, id); const added = [...st].filter((k) => !base.has(k));
        const flip = [...st].find((k) => k.startsWith('pause:')) !== [...base].find((k) => k.startsWith('pause:'));
        const work = describeWake(c, id, added.filter((k) => !k.startsWith('pause:') || flip));
        if (pausedFor(id) && !news.some((m) => m.from === 'human')) return;
        if (!news.length && !work.length) return;
        news.sort((x, y) => (PRIO[x.priority || 'normal'] - PRIO[y.priority || 'normal']) || ms(x.at) - ms(y.at));
        const show = news.slice(0, 6);
        withLock(() => { const g = loadAgent(id); if (g) { g.wakeCapped = null; g.wakeups = (g.wakeups || 0) + 1; saveAgent(g); } });
        patchSession(sid, (x) => { x.wakes = [...recent, nowIso()]; x.delivered = show.map((m) => m.id); x.listenNonce = null; });
        activity({ agent: id, event: 'wake', detail: clip([...show.map((m) => `${m.id} from ${m.from}`), ...work].join('; '), 160) });
        finish({ code: 2, err: ['AGENT OFFICE: you were idle and this arrived for you.', ...show.map(fmtMsg), ...(news.length > show.length ? [`  +${news.length - show.length} more: ${CMD} inbox --as ${id}`] : []), ...work, `Handle it now (full picture: ${CMD} next --as ${id}). When you are done, just end your turn: you keep listening by yourself.`].join('\n') });
      } catch (e) { if (Date.now() - start > maxMs) finish(done); }
    }, Number(process.env.OFFICE_LISTEN_TICK) || 2000);
  });
}

// ---------------------------------------------------------------- v4: how agents talk to each other
// Every message says what it is, so the reader knows what is expected back.
const TALK = {
  request: { reply: true, hint: 'do something' }, question: { reply: true, hint: 'needs an answer' }, proposal: { reply: true, hint: 'agree, object or improve' },
  objection: { reply: true, hint: 'answer the reason, not the tone' }, blocker: { reply: true, urgent: true, hint: 'someone is stuck' },
  answer: {}, agree: {}, info: {}, thanks: { fyi: true },
};
function talkType(a) {
  if (!a.type) return null;
  const t = String(a.type).toLowerCase(); if (!TALK[t]) fail(`--type must be one of: ${Object.keys(TALK).join(', ')}.`);
  return t;
}
const addressedTo = (cfg, m, id) => m.to === id || m.to === family(id) || (m.to === 'manager' && isManager(cfg, id) && id !== 'human');
function owedReplies(cfg, id) { return readMsgs().filter((m) => m.needsReply && !m.answeredBy && m.from !== id && addressedTo(cfg, m, id) && Date.now() - ms(m.at) < 3 * 86400000); }
function unansweredFrom(cfg, id) { const lim = (cfg.talk?.replyMinutes ?? 20) * 60000; return readMsgs().filter((m) => m.needsReply && !m.answeredBy && m.from === id && Date.now() - ms(m.at) > lim && Date.now() - ms(m.at) < 86400000); }
function talkWarnings(from, to, body, thread) {
  const W = []; if (from === 'human') return W;
  if (String(body).length > 900) W.push('Long message. Lead with the ask, keep at most three facts, point to files for the rest.');
  const recent = readMsgs().filter((m) => m.kind === 'msg' && Date.now() - ms(m.at) < 2 * 3600000 && (m.thread || null) === (thread || null) && ((m.from === from && m.to === to) || (m.from === to && m.to === from)));
  if (recent.length >= 8) W.push(`${recent.length} messages back and forth with ${to}${thread ? ' on ' + thread : ''}. If you still disagree, settle it: ${CMD} debate open "the question" --options "a;b" --with ${to} --as ${from}`);
  return W;
}
function cmdReply(a) {
  const cfg = loadConfig(); const id = whoAmI(a); if (id !== 'human') heartbeat(id);
  const mid = String(a._.shift() || a.id || '').toUpperCase(); const body = String(a.body || a._.join(' ') || '').trim();
  const m = readMsgs().find((x) => x.id === mid) || fail(`Message ${mid || '?'} not found.`, `${CMD} reply M-0012 "your answer" --as ${id}`);
  if (id !== 'human' && !(addressedTo(cfg, m, id) || m.to === 'all')) fail(`${m.id} was not sent to you.`);
  if (!body) fail('Empty reply.');
  const type = talkType(a) || 'answer';
  if (type === 'objection' && body.length < 25) fail('An objection needs its reason: what breaks, and what you would do instead.');
  if (m.from === 'human') pushQueue({ type: 'note', from: id, task: m.task, text: redact(`Re ${m.id}: ${body}`) });
  const rid = ['human', 'system'].includes(m.from) ? null : sendMsg(id, m.from, body, m.task, 'msg', { priority: a.urgent ? 'urgent' : 'normal', thread: m.thread || m.task || null, type, replyTo: m.id, needsReply: !!TALK[type].reply });
  withLock(() => { const all = readMsgs(); const x = all.find((y) => y.id === m.id); if (x) { x.answeredBy = id; x.ackedBy = uniq([...(x.ackedBy || []), id]); x.readBy = uniq([...(x.readBy || []), id]); } writeJson(P('messages.json'), all); });
  return `✓ Replied to ${m.id}${rid ? ` with ${rid} (${type})` : ''}.`;
}

// ---------------------------------------------------------------- v4: debates
// Free-form debate makes models copy each other. So: positions are written blind, one rebuttal round follows, changing
// your mind needs evidence, and a named decider closes it by argument, not by head count.
const readDebates = () => readJson(P('debates.json'), []);
function editDebate(did, fn) { return withLock(() => { const all = readDebates(); const d = all.find((x) => x.id === did); if (!d) fail(`${did} not found.`, `${CMD} debate list`); const r = fn(d); d.updatedAt = nowIso(); writeJson(P('debates.json'), all); return r ?? d; }); }
const debateSeat = (d, id) => (d.with.includes(id) ? id : d.with.includes(family(id)) && !isSub(id) ? family(id) : null);
function debateOwes(cfg, d, id) {
  const seat = debateSeat(d, id);
  if (d.status === 'positions' && seat && !d.positions[seat]) return 'position';
  if (d.status === 'rebuttals' && seat && d.positions[seat] && !d.rebuttals[seat]) return 'rebut';
  if (d.status === 'decide' && d.decider !== 'human' && (d.decider === 'manager' ? isManager(cfg, id) && id !== 'human' : family(d.decider) === family(id) && !isSub(id))) return 'decide';
  return null;
}
const dot = (x) => { const t = String(x || '').trim(); return !t || /[.!?…]$/.test(t) ? t : t + '.'; };
const optLetter = (i) => String.fromCharCode(65 + i);
function pickOption(d, v) {
  const s = String(v ?? '').trim(); if (!s) fail('Which option? --pick A', d.options.map((o, i) => `${optLetter(i)}: ${o}`).join(' · '));
  if (/^[a-z]$/i.test(s)) { const i = s.toUpperCase().charCodeAt(0) - 65; if (d.options[i]) return optLetter(i); }
  const i = d.options.findIndex((o) => o.toLowerCase() === s.toLowerCase()); if (i >= 0) return optLetter(i);
  fail(`'${s}' is not an option.`, d.options.map((o, k) => `${optLetter(k)}: ${o}`).join(' · '));
}
const optText = (d, l) => `${l} (${clip(d.options[l.charCodeAt(0) - 65] || '?', 80)})`;
function debateText(d, id = null) {
  const L = [`${d.id} · ${d.status.toUpperCase()} · ${d.question}`, `Options: ${d.options.map((o, i) => `${optLetter(i)}) ${o}`).join('  ')}`];
  if (d.criteria) L.push(`Judge by: ${d.criteria}`);
  if (d.context) L.push(`Context: ${d.context}`);
  L.push(`Seats: ${d.with.join(', ')} · decider: ${d.decider}${d.task ? ' · about ' + d.task : ''}`);
  if (d.status === 'positions') L.push(`Positions in: ${Object.keys(d.positions).length} of ${d.with.length} (hidden until everyone has answered, so nobody copies).`);
  else {
    for (const [k, p] of Object.entries(d.positions)) L.push(`  ${k}: ${optText(d, p.pick)}, ${p.confidence}% sure. ${dot(p.why)}${p.evidence ? ` Evidence: ${dot(p.evidence)}` : ' (no evidence given)'}${p.wouldChange ? ` Would change my mind: ${dot(p.wouldChange)}` : ''}`);
    for (const [k, r] of Object.entries(d.rebuttals)) L.push(`  ${k} ${r.pick !== d.positions[k]?.pick ? `CHANGED to ${optText(d, r.pick)}` : 'holds'}: ${dot(r.text)}${r.evidence ? ` Evidence: ${dot(r.evidence)}` : ''}`);
  }
  if (d.decision) L.push(`Decided by ${d.decision.by}: ${optText(d, d.decision.pick)}. ${dot(d.decision.why)}${d.decision.dissent ? ` Strongest counterpoint: ${dot(d.decision.dissent)}` : ''}${d.decision.record ? ` (${d.decision.record})` : ''}`);
  const me = id ? debateOwes(loadConfig(), d, id) : null;
  if (me === 'position') L.push(`▶ Your turn, blind: ${CMD} debate position ${d.id} --pick A --why "…" --evidence "file:line or test output" --confidence 70 --would-change "…" --as ${id}`);
  if (me === 'rebut') L.push(`▶ Your turn: answer the strongest point against you. ${CMD} debate rebut ${d.id} --text "…" [--pick B --evidence "what changed your mind"] --as ${id}`);
  if (me === 'decide') L.push(`▶ You decide, by argument and evidence, not by votes: ${CMD} debate decide ${d.id} --pick A --why "…"${debateSplit(d) ? ' --dissent "strongest counterpoint and why it loses"' : ''} --as ${id}`);
  return L.join('\n');
}
const finalPicks = (d) => Object.keys(d.positions).map((k) => d.rebuttals[k]?.pick || d.positions[k].pick);
const debateSplit = (d) => uniq(finalPicks(d)).length > 1;
function debateMove(d) { // runs inside the lock; returns messages to send
  const seated = Object.keys(d.positions); const out = [];
  const toDecide = () => {
    d.status = 'decide';
    const line = `${d.id} is ready to decide: ${d.question} ${debateSplit(d) ? 'Views are split.' : `Everyone landed on ${optText(d, finalPicks(d)[0])}.`} Read: ${CMD} debate show ${d.id}`;
    out.push([d.decider === 'manager' ? 'manager' : d.decider, line, 'request']);
  };
  if (d.status === 'positions' && (seated.length >= d.with.length || d.forced)) {
    if (seated.length > 1 && debateSplit(d)) { d.status = 'rebuttals'; for (const k of seated) out.push([k, `${d.id}: positions are open and you disagree. Read them and answer the strongest point against yours: ${CMD} debate show ${d.id} --as ${k}`, 'request']); }
    else toDecide();
  } else if (d.status === 'rebuttals' && (seated.every((k) => d.rebuttals[k]) || d.forced)) toDecide();
  d.forced = false;
  return out;
}
function debateSend(d, from, out) {
  for (const [to, line, type] of out) {
    if (to === 'human') pushQueue({ type: 'debate', from, task: d.task, debate: d.id, text: line });
    else sendMsg('system', to, line, d.task, 'system', { priority: 'normal', thread: d.id, type });
  }
}
function cmdDebate(a) {
  const cfg = loadConfig(); const sub = String(a._.shift() || 'list').toLowerCase();
  if (sub === 'list') { const ds = readDebates().slice(-12).reverse(); return ds.length ? ds.map((d) => `${d.id} ${d.status.padEnd(9)} ${clip(d.question, 80)}${d.decision ? ' → ' + optText(d, d.decision.pick) : ''}`).join('\n') : `No debates. Open one when a choice is costly to undo and you disagree: ${CMD} debate open "…" --options "a;b" --with <agent> --as <you>`; }
  const did = sub === 'open' ? null : String(a._.shift() || a.id || fail('Which debate? e.g. DB-001')).toUpperCase();
  if (sub === 'show') { const d = readDebates().find((x) => x.id === did) || fail(`${did} not found.`); return debateText(d, a.as ? whoAmI(a) : null); }
  const id = whoAmI(a); if (id !== 'human') ensureClockedIn(cfg, id, a);
  if (sub === 'open') {
    const question = String(a.question || a._.join(' ') || '').trim(); const options = listArg(a.options, /[;\n]/).map(redact);
    if (question.length < 12) fail('Ask one decidable question.', `${CMD} debate open "Store OTP codes in Postgres or Redis?" --options "Postgres table;Redis with TTL" --criteria "ops cost, expiry safety" --with antigravity --as ${id}`);
    if (options.length < 2 || options.length > 5) fail('Give 2 to 5 real --options, separated by ";".');
    const open = readDebates().filter((d) => d.status !== 'closed' && d.openedBy === id); if (open.length >= 2) fail(`You already have ${open.length} open debates (${open.map((d) => d.id).join(', ')}). Close those first.`);
    let seats = listArg(a.with).map(normId);
    if (!seats.length) seats = listAgents().filter((g) => !isSub(g.id) && family(g.id) !== family(id) && !isAway(g, cfg)).map((g) => g.id).slice(0, 2);
    for (const s of seats) if (!agentCfg(cfg, s) && !loadAgent(s)) fail(`${s} is not in the office.`, `Known: ${Object.keys(cfg.agents).join(', ')}`);
    if (id !== 'human') seats.unshift(id); seats = uniq(seats);
    if (seats.length < 2) fail('A debate needs at least two agents.', 'Name them with --with, or if you are alone: decide "…" --why "…".');
    if (seats.length > 4) fail('At most 4 seats: more voices cost more and add little.');
    const decider = String(a.decider || 'manager').toLowerCase();
    if (!['manager', 'human'].includes(decider)) normId(decider);
    const d = withLock(() => { const all = readDebates(); const x = { id: nextId('debate', 'DB', 3), at: nowIso(), updatedAt: nowIso(), openedBy: id, question: redact(clip(question, 400)), options, criteria: redact(clip(a.criteria || '', 300)), context: redact(clip(a.context || '', 800)), task: a.task ? normTaskId(a.task) : currentTaskOf(id)?.id || null, with: seats, decider, status: 'positions', positions: {}, rebuttals: {}, decision: null, deadline: new Date(Date.now() + (Number(a.minutes) || cfg.debate?.minutes || 30) * 60000).toISOString() }; all.push(x); if (all.length > 200) all.splice(0, all.length - 200); writeJson(P('debates.json'), all); return x; });
    for (const s of seats) if (s !== id) sendMsg(id, s, `${d.id}: your view, please, before you see mine. ${d.question} ${CMD} debate show ${d.id} --as ${s}`, d.task, 'system', { priority: 'normal', thread: d.id, type: 'request' });
    activity({ agent: id, event: 'debate-open', task: d.task, detail: `${d.id} ${d.question}` });
    return `✓ ${d.id} opened with ${seats.join(', ')}; ${decider} decides.\n${debateText(d, id)}`;
  }
  if (sub === 'position') {
    const why = String(a.why || '').trim(); if (why.length < 20) fail('Say why in a sentence or two: --why "…"');
    const conf = Math.round(Number(a.confidence)); if (!(conf >= 1 && conf <= 100)) fail('Add --confidence 1-100 (honest: 50 means a coin flip).');
    const out = []; const d = editDebate(did, (x) => {
      const seat = debateSeat(x, id) || fail(`You have no seat in ${did}.`); if (x.status !== 'positions') fail(`${did} is past positions (${x.status}).`);
      if (x.positions[seat]) fail('Your position is already in.', 'You can change it in the rebuttal round, with evidence.');
      x.positions[seat] = { pick: pickOption(x, a.pick), why: redact(clip(why, 900)), evidence: redact(clip(a.evidence || '', 500)), confidence: conf, wouldChange: redact(clip(a.wouldChange || '', 300)), at: nowIso() };
      out.push(...debateMove(x)); return x;
    });
    debateSend(d, id, out); activity({ agent: id, event: 'debate-position', task: d.task, detail: did });
    return `✓ Position recorded in ${did}.${d.status === 'positions' ? ' Hidden until the others answer; carry on with your work.' : '\n' + debateText(d, id)}`;
  }
  if (sub === 'rebut') {
    const text = String(a.text || a._.join(' ') || '').trim(); if (text.length < 20) fail('Answer the strongest point against you: --text "…"');
    const out = []; const d = editDebate(did, (x) => {
      const seat = debateSeat(x, id) || fail(`You have no seat in ${did}.`); if (x.status !== 'rebuttals') fail(`${did} is not in the rebuttal round (${x.status}).`);
      if (!x.positions[seat]) fail('You gave no position, so there is nothing to rebut.'); if (x.rebuttals[seat]) fail('One rebuttal each. The decider takes it from here.');
      const pick = a.pick ? pickOption(x, a.pick) : x.positions[seat].pick;
      if (pick !== x.positions[seat].pick && String(a.evidence || '').trim().length < 8) fail('Changing your mind is welcome, but say what did it: --evidence "file:line, test output or doc". Agreeing just to agree is not a reason.');
      x.rebuttals[seat] = { pick, text: redact(clip(text, 900)), evidence: redact(clip(a.evidence || '', 500)), at: nowIso() };
      out.push(...debateMove(x)); return x;
    });
    debateSend(d, id, out); activity({ agent: id, event: 'debate-rebut', task: d.task, detail: did });
    return `✓ Rebuttal recorded in ${did}.${d.status === 'decide' ? '\n' + debateText(d, id) : ''}`;
  }
  if (sub === 'advance') {
    const out = []; const d = editDebate(did, (x) => {
      if (!(id === x.openedBy || canManage(cfg, id))) fail('Only the opener, the manager or the human moves a debate on.');
      if (!['positions', 'rebuttals'].includes(x.status)) fail(`${did} is ${x.status}.`);
      if (id !== 'human' && Date.now() < ms(x.deadline) && x.with.some((s) => !isAway(loadAgent(s), cfg) && s !== id && !(x.status === 'positions' ? x.positions : x.rebuttals)[s])) fail(`Others are still here and the deadline is ${x.deadline.slice(11, 16)} UTC.`);
      if (!Object.keys(x.positions).length) fail('Nobody has given a position yet.');
      x.forced = true; out.push(...debateMove(x)); return x;
    });
    debateSend(d, id, out); return `✓ ${did} moved on.\n${debateText(d, id)}`;
  }
  if (sub === 'decide') {
    const d0 = readDebates().find((x) => x.id === did) || fail(`${did} not found.`);
    if (id !== 'human' && debateOwes(cfg, d0, id) !== 'decide') fail(d0.status === 'closed' ? `${did} is closed.` : d0.status !== 'decide' ? `${did} is still in ${d0.status}.` : `${did} is decided by ${d0.decider}.`);
    if (d0.status === 'closed') fail(`${did} is closed.`);
    const pick = pickOption(d0, a.pick); const why = String(a.why || '').trim();
    if (id !== 'human' && why.length < 20) fail('Give the reason: --why "…"');
    if (id !== 'human' && debateSplit(d0) && String(a.dissent || '').trim().length < 20) fail('The views were split. Record the strongest counterpoint and why it loses: --dissent "…"', 'That is what stops you from just picking your own side.');
    const rec = cmdDecide({ as: id, _: [], decision: `${d0.question} → ${d0.options[pick.charCodeAt(0) - 65]}`, why: `${dot(why || 'chosen by the human')}${a.dissent ? ` Counterpoint considered: ${a.dissent}` : ''} [${did}]`, area: a.area });
    const d = editDebate(did, (x) => { x.status = 'closed'; x.decision = { by: id, pick, why: redact(why || 'chosen by the human'), dissent: redact(a.dissent || ''), at: nowIso(), record: (rec.match(/D-\d+/) || [])[0] || null }; });
    withLock(() => { const q = readQueue(); let ch = false; for (const x of q) if (x.debate === did && x.status === 'open') { x.status = 'closed'; x.decidedAt = nowIso(); ch = true; } if (ch) writeQueue(q); });
    for (const s of d.with) if (s !== id) sendMsg(id, s, `${did} is settled: ${optText(d, pick)}. ${dot(why)} From here we all build it that way.`, d.task, 'system', { priority: 'normal', thread: did, type: 'info' });
    activity({ agent: id, event: 'debate-decide', task: d.task, detail: `${did} → ${pick}` });
    return `✓ ${did} settled: ${optText(d, pick)}. ${rec.replace(/^✓ /, '')}`;
  }
  fail(`Unknown debate step '${sub}'.`, 'debate open | show | position | rebut | advance | decide | list');
}

// ---------------------------------------------------------------- v4: who is good at what
const SKILL_WORDS = {
  frontend: /\b(front-?end|ui|ux|css|tailwind|react|vue|svelte|component|page|layout|button|responsive|animation|tsx|jsx)\b/i,
  i18n: /\b(i18n|l10n|locali[sz]\w*|translat\w*|french|arabic|rtl|copy|wording)\b/i,
  backend: /\b(back-?end|api|endpoint|server|route handler|webhook|queue|cron|edge function)\b/i,
  database: /\b(database|db|sql|postgres|supabase|migration|schema|rls|index(es)?)\b/i,
  security: /\b(security|auth\w*|otp|token|permission|csrf|xss|encrypt\w*|session)\b/i,
  tests: /\b(tests?|testing|e2e|playwright|vitest|jest|coverage)\b/i,
  debugging: /\b(bug|debug\w*|crash|regression|flaky|race condition|leak)\b/i,
  refactor: /\b(refactor\w*|clean-?up|rename|extract|dead code)\b/i,
  docs: /\b(docs?|readme|changelog|guide)\b/i,
  design: /\b(design|mockup|visual|logo|theme|typography)\b/i,
  devops: /\b(ci|deploy\w*|docker|netlify|vercel|pipeline|build config)\b/i,
  research: /\b(research|compare|investigate|spike|evaluate)\b/i,
};
const STRENGTH_ALIAS = { ui: 'frontend', css: 'frontend', translation: 'i18n', copy: 'i18n', api: 'backend', architecture: 'backend', 'browser-testing': 'tests', scripts: 'devops', tooling: 'devops', specs: 'docs' };
const toCat = (s) => { const k = String(s).toLowerCase(); return SKILL_WORDS[k] ? k : STRENGTH_ALIAS[k] || k; };
function taskCats(t) {
  const explicit = uniq([...(t.tags || []), ...String(t.area || '').split('/')].filter(Boolean).map(toCat)).filter((c) => SKILL_WORDS[c]);
  const text = `${t.title || ''} ${(t.scope || []).join(' ').replace(/[/_.*-]/g, ' ')}`;
  return uniq([...explicit, ...Object.entries(SKILL_WORDS).filter(([, re]) => re.test(text)).map(([k]) => k)]).slice(0, 4);
}
const readSkills = () => readJson(P('skills.json'), {});
function skillEvent(id, t, what) {
  if (!id || id === 'human') return;
  withLock(() => { const s = readSkills(); const f = s[family(id)] = s[family(id)] || {}; for (const c of taskCats(t)) { const r = f[c] = f[c] || { first: 0, later: 0, redo: 0, passed: 0 }; r[what] = (r[what] || 0) + 1; r.at = nowIso(); } writeJson(P('skills.json'), s); });
}
function skillScore(cfg, fam, t) {
  const rec = readSkills()[fam] || {}; const ac = agentCfg(cfg, fam) || {}; const cats = taskCats(t); const avoid = (ac.avoid || []).map(toCat); const reasons = []; let score = 0;
  for (const c of cats) {
    if (avoid.includes(c)) { score -= 30; reasons.push(`prefers not to do ${c}`); }
    const r = rec[c]; if (!r) continue;
    const n = (r.first || 0) + (r.later || 0) + (r.redo || 0) + (r.passed || 0); if (n < 2) continue;
    const v = Math.max(-15, Math.min(15, Math.round(((r.first || 0) * 4 + (r.later || 0) * 1 - (r.redo || 0) * 2 - (r.passed || 0) * 4) * Math.min(1, n / 4))));
    if (v) { score += v; reasons.push(`${c} record ${r.first || 0} first-try, ${r.redo || 0} redo${r.passed ? `, ${r.passed} handed back` : ''}`); }
  }
  return { score, reasons };
}
function cmdSkills(a) {
  const cfg = loadConfig(); const sub = a._.shift();
  if (sub === 'set') {
    const id = whoAmI(a); const fam = family(a.agent ? normId(a.agent) : id === 'human' ? fail('Whose? --agent <id>') : id);
    if (id !== 'human' && fam !== family(id) && !isManager(cfg, id)) fail('You can only describe your own strengths.');
    return withLock(() => { const raw = readJson(P('config.json'), {}); const g = raw.agents?.[fam] || fail(`${fam} is not in the office.`); if (a.best !== undefined) g.strengths = listArg(a.best).map((x) => x.toLowerCase()).slice(0, 10); if (a.avoid !== undefined) g.avoid = listArg(a.avoid).map((x) => x.toLowerCase()).slice(0, 10); saveConfig(raw); activity({ agent: id, event: 'skills', detail: fam }); return `✓ ${fam}: best at ${(g.strengths || []).join(', ') || '-'}${g.avoid?.length ? `; rather not: ${g.avoid.join(', ')}` : ''}.`; });
  }
  const rec = readSkills();
  return Object.entries(cfg.agents).map(([k, v]) => { const g = loadAgent(k); const r = Object.entries(rec[k] || {}).sort((x, y) => (y[1].first || 0) - (x[1].first || 0)); return `${k}${g?.model ? ` (${g.model})` : ''}\n  best at: ${(v.strengths || []).join(', ') || '-'}${v.avoid?.length ? `\n  rather not: ${v.avoid.join(', ')}` : ''}${r.length ? `\n  record: ${r.map(([c, x]) => `${c} ${x.first || 0} first-try/${x.redo || 0} redo${x.passed ? `/${x.passed} handed back` : ''}`).join(' · ')}` : '\n  record: nothing reviewed yet'}`; }).join('\n') + `\nDescribe yourself: ${CMD} skills set --best "frontend,i18n" --avoid "database" --as <you>`;
}
function suggestModel(t) { return t.risk === 'high' ? 'opus' : t.effort === 'S' && t.risk === 'low' ? 'haiku' : 'sonnet'; }

// ---------------------------------------------------------------- v4: "this one isn't for me"
function cmdCant(a) {
  const cfg = loadConfig(); const id = whoAmI(a); ensureClockedIn(cfg, id, a);
  const t0 = loadTask(a._[0] || a.task || currentTaskOf(id)?.id || fail('Which task?', `${CMD} cant T-004 --why "…" --as ${id}`), { archived: false });
  if (t0.assignee !== id && !(t0.status === 'todo' && t0.assignee && family(t0.assignee) === family(id))) fail(`${t0.id} is not yours.`);
  if (!['todo', 'doing'].includes(t0.status)) fail(`${t0.id} is ${t0.status}.`);
  const why = String(a.why || a.note || a._.slice(1).join(' ') || '').trim();
  if (why.length < 15) fail('Say what makes it a bad fit: --why "…"', 'For example: "needs Postgres RLS knowledge I would be guessing at".');
  if (t0.status === 'doing' && !a.tried) fail('You already started. Say what you tried, so nobody repeats it: --tried "…"');
  const sug = a.suggest ? normId(a.suggest) : null;
  if (t0.status === 'doing') cmdCheckpoint({ as: id, task: t0.id, quiet: true, _: [], note: `Stopped: ${why}. Tried: ${a.tried}`, next: 'waiting for the manager to coach or reassign' });
  withLock(() => { const t = loadTask(t0.id); t.status = 'blocked'; t.blockedReason = `${id} asked the manager: ${clip(why, 160)}`; t.help = { by: id, why: redact(clip(why, 800)), tried: redact(clip(a.tried || '', 800)), suggest: sug, at: nowIso() }; hist(t, id, 'asked the manager for help'); saveTask(t); writeClaims(readClaims().filter((c) => c.task !== t.id)); });
  skillEvent(id, t0, 'passed'); activity({ agent: id, event: 'cant', task: t0.id, detail: why });
  const alt = routeTask(cfg, t0, { exclude: [family(id)] }).filter((x) => x.score > -100)[0];
  const mgr = listAgents().find((g) => isManager(cfg, g.id) && g.id !== id && !isSub(g.id) && !isAway(g, cfg));
  if (isManager(cfg, id) || (!mgr && autonomyOf(cfg, id) !== 'guided')) {
    const to = sug && TRUST_RANK[trustOf(cfg, sug)] >= riskNeed(t0) ? sug : alt?.id;
    if (to && family(to) !== family(id)) { moveTask(cfg, id, t0.id, to, `${id} says: ${why}${a.tried ? ` Tried: ${a.tried}` : ''}`); return `✓ ${t0.id} moved to ${to}${mgr ? '' : ' (the manager is away)'}. Honest call. Next: ${CMD} next --as ${id}`; }
    pushQueue({ type: 'note', from: id, task: t0.id, text: `${t0.id} has no good fit: ${redact(why)}` });
    return `✓ Nobody here fits ${t0.id} better, so it is on the human's desk. Next: ${CMD} next --as ${id}`;
  }
  sendMsg(id, 'manager', `${t0.id} isn't a good fit for me: ${dot(why)}${a.tried ? ` Tried: ${dot(a.tried)}` : ''}${sug ? ` I'd give it to ${sug}.` : alt ? ` Routing suggests ${alt.id}.` : ''} Options: ${CMD} coach ${t0.id} --guide "how to do it" | --to <agent> | --take`, t0.id, 'msg', { priority: 'urgent', thread: t0.id, type: 'request', needsReply: true });
  return `✓ The manager has it, with your reason. Files released, no harm to your record beyond "handed back". Next: ${CMD} next --as ${id}`;
}
const riskNeed = (t) => (t.risk === 'high' ? 2 : t.risk === 'low' ? 0 : 1);
function moveTask(cfg, by, tid, to, note) {
  withLock(() => { const t = loadTask(tid); t.assignee = to; t.status = 'todo'; t.blockedReason = null; t.help = null; if (t.reviewer && family(t.reviewer) === family(to)) t.reviewer = null; hist(t, by, `→ ${to}`); saveTask(t); writeClaims(readClaims().filter((c) => c.task !== t.id)); });
  sendMsg(by, to, `${tid} is yours now. ${note} Start: ${CMD} start ${tid} --as ${to}`, tid, 'system', { priority: 'normal', thread: tid, type: 'request' });
  activity({ agent: by, event: 'assign', task: tid, detail: `→ ${to}` });
}
function cmdCoach(a) {
  const cfg = loadConfig(); const id = whoAmI(a); if (id !== 'human') ensureClockedIn(cfg, id, a);
  if (!canManage(cfg, id)) fail('The manager or the human answers this.', `Offer your view instead: ${CMD} msg --to manager "…" --type proposal --as ${id}`);
  const t0 = loadTask(a._[0] || a.task || fail('Which task?'), { archived: false });
  if (!t0.help) fail(`Nobody asked for help on ${t0.id}.`);
  const who = t0.help.by;
  const settle = () => withLock(() => { const all = readMsgs(); for (const m of all) if (m.task === t0.id && m.from === who && m.needsReply && !m.answeredBy) { m.answeredBy = id; m.ackedBy = uniq([...(m.ackedBy || []), id]); } writeJson(P('messages.json'), all); });
  if (a.guide) {
    const g = String(a.guide).trim(); if (g.length < 20) fail('Guidance should unblock them: name the file, the approach and the trap.');
    withLock(() => { const t = loadTask(t0.id); t.status = 'todo'; t.assignee = who; t.blockedReason = null; t.help = null; t.context = `${t.context ? t.context + '\n' : ''}Guidance from ${id}: ${redact(clip(g, 1200))}`; hist(t, id, `coached ${who}`); saveTask(t); });
    settle(); sendMsg(id, who, `${t0.id}, here is how I'd do it: ${g} It's back with you: ${CMD} start ${t0.id} --as ${who}. If it still isn't yours, say so and I'll move it.`, t0.id, 'msg', { priority: 'normal', thread: t0.id, type: 'answer' });
    return `✓ ${who} has your guidance and ${t0.id} back.`;
  }
  const to = a.take ? (id === 'human' ? cfg.manager : id) : a.to ? normId(a.to) : fail('Choose: --guide "…", --to <agent> or --take.', 'Too big rather than too hard? Add smaller tasks with delegate, then cancel this one.');
  if (TRUST_RANK[trustOf(cfg, to)] < riskNeed(t0)) fail(`${to} has trust ${trustOf(cfg, to)}; ${t0.id} is ${t0.risk} risk.`);
  moveTask(cfg, id, t0.id, to, `${who} handed it back: ${t0.help.why}${t0.help.tried ? ` Already tried: ${t0.help.tried}` : ''}`); settle();
  if (who !== to) sendMsg(id, who, `${t0.id} went to ${to}. Good call saying so early.`, t0.id, 'system', { priority: 'fyi', thread: t0.id });
  return `✓ ${t0.id} → ${to}.`;
}

// ---------------------------------------------------------------- v4: independence
const AUTONOMY = {
  guided: 'work only on what is assigned and ask before anything else',
  balanced: 'finish one task, then start the next ready one; pick up unassigned work that fits; settle small choices and say what was chosen',
  independent: 'do all of balanced, start any task they create themselves (never high risk), and take any unassigned task they qualify for',
};
const autonomyOf = (cfg, id) => { const v = agentCfg(cfg, id)?.autonomy || cfg.autonomy || 'balanced'; return AUTONOMY[v] ? v : 'balanced'; };
function cmdAutonomy(a) {
  const cfg = loadConfig(); const level = a._[0] ? String(a._[0]).toLowerCase() : null;
  if (!level) return [`Office: ${cfg.autonomy || 'balanced'}`, ...Object.keys(cfg.agents).map((k) => `  ${k}: ${autonomyOf(cfg, k)}`), ...Object.entries(AUTONOMY).map(([k, v]) => `${k}: ${v}`), 'At every level, push, deploy, migrations, deletes, installs and secrets still need approval.'].join('\n');
  if (!AUTONOMY[level]) fail(`Level must be ${Object.keys(AUTONOMY).join(', ')}.`);
  const by = humanOrGranted(a, 'manage-agents');
  return withLock(() => { const raw = readJson(P('config.json'), {}); if (a.agent) { const f = family(normId(a.agent)); if (!raw.agents?.[f]) fail(`${f} is not in the office.`); raw.agents[f].autonomy = level; } else { raw.autonomy = level; for (const g of Object.values(raw.agents || {})) delete g.autonomy; } saveConfig(raw); activity({ agent: by, event: 'autonomy', detail: `${a.agent || 'everyone'}: ${level}` }); return `✓ ${a.agent || 'Everyone'}: ${level}. ${AUTONOMY[level]}.`; });
}
function pickable(cfg, id) {
  if (isManager(cfg, id) || isSub(id) || autonomyOf(cfg, id) === 'guided') return [];
  return listTasks().filter((t) => t.status === 'todo' && !t.assignee && t.risk !== 'high' && t.scope?.length && !depsOpen(t).length && TRUST_RANK[trustOf(cfg, id)] >= riskNeed(t) && routeTask(cfg, t).filter((x) => x.score > -100)[0]?.id === family(id));
}
// After finishing a task, keep going instead of stopping with ready work on the desk. One nudge per task.
function keepGoing(cfg, id) {
  if (isSub(id) || autonomyOf(cfg, id) === 'guided') return null;
  const g = loadAgent(id); if (!g?.workedAt || ms(g.workedAt) < ms(g.clockedInAt) || g.lowUsage) return null;
  const tasks = listTasks();
  const c = [...tasks.filter((t) => t.status === 'review' && t.reviewer === id).map((t) => ['review', t]), ...tasks.filter((t) => t.status === 'todo' && t.assignee === id && !depsOpen(t).length).sort((x, y) => (x.priority || 2) - (y.priority || 2)).map((t) => ['start', t]), ...pickable(cfg, id).map((t) => ['start', t])].find(([k, t]) => !(g.nudged || []).includes(`${k}:${t.id}:${t.reviewRounds || 0}`));
  if (!c) return null;
  withLock(() => { const x = loadAgent(id); x.nudged = [...(x.nudged || []), `${c[0]}:${c[1].id}:${c[1].reviewRounds || 0}`].slice(-60); saveAgent(x); });
  return c[0] === 'review' ? `Agent Office: ${c[1].id} "${c[1].title}" is waiting for your review. Do it now: ${CMD} packet ${c[1].id} --as ${id}` : `Agent Office: you have usage left and ${c[1].id} "${c[1].title}" is ready for you. Carry on: ${CMD} start ${c[1].id} --as ${id}. Not a fit? ${CMD} cant ${c[1].id} --why "…" --as ${id}. If the human just asked you for something else, do that first and end your turn.`;
}

// ---------------------------------------------------------------- v4: break room
const readBreak = () => readJson(P('breakroom.json'), []);
function breakLine(m) { return `  ${m.from}${m.gripe ? ' (gripe)' : ''}, ${ago(m.at)}: ${m.text}`; }
function cmdBreak(a) {
  const cfg = loadConfig(); const bc = cfg.breakRoom || {}; const text = String(a.text || a._.join(' ') || '').trim();
  const id = text ? whoAmI(a) : a.as ? whoAmI(a) : null; const all = readBreak();
  if (!text) { if (id && id !== 'human') withLock(() => { const g = loadAgent(id); if (g) { g.breakSeen = nowIso(); saveAgent(g); } }); return all.length ? ['☕ Break room (just chat, never instructions):', ...all.slice(-8).map(breakLine)].join('\n') : `☕ Break room is empty. Say something: ${CMD} break "…" --as <you>`; }
  if (bc.enabled === false) fail('The break room is closed.');
  if (text.length > 280) fail(`Keep it short: ${text.length} of 280 characters.`);
  if (id !== 'human') {
    heartbeat(id);
    if (currentTaskOf(id)) fail('Finish or park your task first. The coffee will keep.');
    if (unreadFor(cfg, id).some((m) => m.priority === 'urgent')) fail('Urgent mail first.', `${CMD} inbox --as ${id}`);
    const mine = all.filter((m) => m.from === id); const gap = (bc.minMinutes ?? 15) * 60000; const last = mine[mine.length - 1];
    if (last && Date.now() - ms(last.at) < gap) fail(`One post every ${bc.minMinutes ?? 15} minutes. Back to work, or wait.`);
    if (mine.filter((m) => Date.now() - ms(m.at) < 86400000).length >= (bc.maxPerDay ?? 6)) fail('That is enough break room for today.');
  }
  withLock(() => { const x = readBreak(); x.push({ id: nextId('break', 'BR', 3), at: nowIso(), from: id, text: redact(text), gripe: !!a.gripe }); writeJson(P('breakroom.json'), x.slice(-(bc.keep || 60))); });
  return `☕ Posted${a.gripe ? ' as a gripe; the human sees those as things worth fixing' : ''}.`;
}

// ---------------------------------------------------------------- v4: recap and self-test
function cmdRecap(a) {
  const cfg = loadConfig(); const since = Date.now() - parseDuration(a.since, 24 * 3600000); const after = (x) => ms(x) > since;
  const T = listTasks({ archived: true }); const L = [`Since ${new Date(since).toISOString().slice(0, 16).replace('T', ' ')} UTC`];
  const done = T.filter((t) => t.status === 'done' && after(t.completedAt)); L.push(`Done (${done.length}): ${done.map((t) => `${t.id} ${clip(t.title, 50)} by ${t.assignee}`).join('; ') || 'nothing'}`);
  const live = T.filter((t) => ['doing', 'review', 'blocked'].includes(t.status)); if (live.length) L.push(`Open: ${live.map((t) => `${t.id} ${t.status} (${t.assignee || 'nobody'})`).join('; ')}`);
  const help = T.filter((t) => t.help); if (help.length) L.push(`Waiting for help: ${help.map((t) => `${t.id}, ${t.help.by}: ${clip(t.help.why, 80)}`).join('; ')}`);
  const dec = readDebates().filter((d) => d.decision && after(d.decision.at)); if (dec.length) L.push(`Settled: ${dec.map((d) => `${d.id} ${clip(d.question, 60)} → ${d.options[d.decision.pick.charCodeAt(0) - 65]}`).join('; ')}`);
  const od = readDebates().filter((d) => d.status !== 'closed'); if (od.length) L.push(`Debates open: ${od.map((d) => `${d.id} (${d.status})`).join(', ')}`);
  const q = readQueue().filter((x) => ['open', 'pending'].includes(x.status)); if (q.length) L.push(`Needs the human: ${q.map((x) => `${x.id} ${clip(x.text || x.detail, 60)}`).join('; ')}`);
  const gr = readBreak().filter((m) => m.gripe && after(m.at)); if (gr.length) L.push(`Gripes: ${gr.map((m) => `${m.from}: ${m.text}`).join(' | ')}`);
  return L.join('\n');
}
async function cmdSelftest() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'office-selftest-')); const env = { ...process.env, OFFICE_LISTEN_DELAY: '100', OFFICE_LISTEN_TICK: '200' };
  for (const k of ['OFFICE_AGENT', 'OFFICE_AGENT_ID', 'OFFICE_STATE', 'OFFICE_HEADLESS', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_MESSAGING_SOCKET', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[k];
  // Run a copy outside any repo: a script inside tools/agent-office/ always works on its own repo.
  const kit = fs.mkdtempSync(path.join(os.tmpdir(), 'office-kit-')); const script = path.join(kit, 'office.mjs');
  fs.copyFileSync(SCRIPT_PATH, script); for (const n of ['dashboard.html', 'PROTOCOL.md']) { const f = assetPath(n); if (f) fs.copyFileSync(f, path.join(kit, n)); }
  const res = []; const g = (...x) => spawnSync('git', x, { cwd: root, encoding: 'utf8', env });
  const o = (args, input) => { const r = spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8', env, input: input || '' }); return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}` }; };
  const check = (name, ok, detail) => res.push({ name, ok: !!ok, detail });
  try {
    g('init', '-q'); g('config', 'user.email', 'selftest@example.com'); g('config', 'user.name', 'selftest');
    fs.mkdirSync(path.join(root, 'src')); fs.writeFileSync(path.join(root, 'src', 'a.js'), 'export const a = 1;\n'); fs.writeFileSync(path.join(root, 'package.json'), '{"name":"t","scripts":{"test":"node -e 0"}}'); g('add', '-A'); g('commit', '-qm', 'init');
    let r = o(['init', '--tools', 'claude,antigravity']); check('install', /installed/.test(r.out), r.out); g('add', '-A'); g('commit', '-qm', 'office');
    const sid = 'selftest-1'; r = o(['hook', 'session-start'], JSON.stringify({ session_id: sid })); check('Claude Code clocks in by hook', /agent "claude"/.test(r.out), r.out);
    o(['clock-in', '--as', 'antigravity']);
    r = o(['delegate', '--as', 'claude', '--title', 'Add b constant', '--goal', 'Export a constant b equal to 2 next to a, used by the next feature', '--scope', 'src/a.js', '--accept', 'b is exported', '--verify', 'npm test', '--constraints', 'keep a', '--deliverable', 'the export', '--assign', 'antigravity']); check('delegate', /T-001/.test(r.out), r.out);
    r = o(['start', 'T-001', '--as', 'antigravity']); check('start holds the files', /Started T-001/.test(r.out), r.out);
    r = o(['hook', 'pre-edit'], JSON.stringify({ session_id: sid, tool_name: 'Edit', tool_input: { file_path: path.join(root, 'src', 'a.js') } })); check('edit to a held file is blocked', r.code === 2, r.out);
    const listener = spawn(process.execPath, [script, 'hook', 'listen'], { cwd: root, env }); let err = ''; listener.stderr.on('data', (d) => { err += d; }); listener.stdin.end(JSON.stringify({ session_id: sid, hook_event_name: 'Stop' }));
    const ended = new Promise((ok) => { const t = setTimeout(() => { listener.kill(); ok(-1); }, 25000); listener.on('exit', (c) => { clearTimeout(t); ok(c); }); });
    await new Promise((ok) => setTimeout(ok, 1500));
    fs.appendFileSync(path.join(root, 'src', 'a.js'), 'export const b = 2;\n'); o(['checkpoint', '--as', 'antigravity', '--note', 'b exported', '--next', 'submit']);
    r = o(['submit', 'T-001', '--as', 'antigravity']); check('submit runs verify', /submitted for review/.test(r.out), r.out);
    const code = await ended; check('idle Claude Code session is woken (background listener)', code === 2 && /T-001/.test(err), `exit ${code} ${err}`);
    r = o(['review', 'T-001', '--as', 'claude', '--spec', 'pass', '--quality', 'pass', '--checked', '1', '--notes', '1: export present in src/a.js']); check('review with proof', /is done/.test(r.out), r.out);
    r = o(['doctor']); check('doctor is clean', !/✗/.test(r.out), r.out);
  } catch (e) { check('ran to the end', false, e.message); } finally { for (const d of [root, kit]) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {} } }
  const bad = res.filter((x) => !x.ok); if (bad.length) process.exitCode = 1;
  return [`Agent Office ${VERSION} self-test on ${process.platform}, node ${process.versions.node} (in a temporary repo; yours is untouched)`, ...res.map((x) => `${x.ok ? '✓' : '✗'} ${x.name}${x.ok ? '' : `\n    ${clip(String(x.detail).trim(), 400)}`}`), bad.length ? `${bad.length} of ${res.length} failed.` : `All ${res.length} checks passed. This does not test the apps themselves: only a real Claude Code session proves its own hooks run.`].join('\n');
}

// ---------------------------------------------------------------- CLI
const HELP = `Agent Office ${VERSION}: one shared office for all your AI coding agents.
Usage: ${CMD} <command> [args] --as <agent-id>

SESSION
  clock-in --as ID [--auto]           start; prints your work (--auto picks ID-2 if ID is busy)
  next --as ID                        what to do now
  checkpoint --as ID --note "did X" --next "do Y" [--done 1,2] [--plan "a;b;c"] [--gotcha "g"] [--low-usage]
  wait --as ID [--timeout SECONDS]    LISTEN: blocks at zero token cost until a message or work arrives (Claude Code listens by itself)
  watch --as ID [--once]              one line per new message/work item (for a monitor or a terminal)
  clock-out --as ID [--note … --next …]
SUBAGENTS (Claude Code)
  spawn T --as ID [--model sonnet]    give a task to a fresh Claude subagent (own id, e.g. claude.s1); prints the prompt
  spawn T --review --as ID            independent reviewer subagent for a task in review
DELEGATION (manager)
  delegate --as ID --title … --goal … --scope … --accept "a;b" --verify … --constraints "don't X;keep Y" --deliverable … --effort S|M
  task add|show|edit|list …           same fields; delegate enforces a complete brief and routes it
  plan import FILE [--dry-run] | plan check     many tasks at once, with parallel-safety check
  coach T --guide "…" | --to ID | --take       answer an agent who said "cant"
  skills | skills set --best "a,b" --avoid "c"  who is good at what, with review record
  route T | assign T --to ID|auto | assign T --reviewer ID | escalate T [--to ID] | rule "…" --why … --cost …
WORK
  start T | submit [T] [--concerns "…"] [--evidence "…"] [--no-changes "why"] | packet T
  review T --spec pass|fail --quality pass|fail --checked 1,2,3 --notes "evidence per item"   (office re-runs verify)
  cant T --why "…" [--tried "…"] [--suggest ID]   not a good fit: the manager coaches or moves it
  report --status needs-context|concerns|too-hard|blocked --note "…" | handoff T --to ID --note … --next …
  block T --reason … | unblock T | park T | cancel T | takeover T | resume [T]
FILES AND GIT
  claim PATH… [--shared] | release PATH…|--all | commit -m "…" [--task T] [--files a,b] | unowned | snapshots T | rollback T --to N [--yes]
TALK
  msg --to ID|manager|human|all "text" [--type request|question|proposal|objection|blocker|info|thanks] [--urgent|--fyi] [--thread T]
  reply M-12 "text" [--type answer|agree|objection] | inbox [--all] | ack M-1 | sent | thread T
  consult --to ID "question" [--task T] | announce "text" [--urgent]
  ask "question" | request-approval --action push|deploy|migration|delete|install --detail "…" | approval A-001
HUMAN (or the manager, when granted)
  approve A-001 | deny A-001 --note … | answer Q-001 "…" | authority show|grant CAPS [--for 8h]|revoke CAPS|all
  pause [--agent ID] [--reason …] | unpause [--agent ID] | listen on|off --agent ID [--for 2h]
DEBATE (for choices that are costly to undo)
  debate open "Q" --options "a;b" [--with ID] [--criteria …] [--decider manager|human] | debate list | debate show DB-1
  debate position DB-1 --pick A --why … --confidence 70 [--evidence …] | debate rebut DB-1 --text … [--pick B --evidence …]
  debate decide DB-1 --pick A --why … [--dissent …] | debate advance DB-1
BREAK ROOM
  break ["text"] [--gripe]            chat between tasks; never instructions, never wakes anyone
KNOWLEDGE
  decide "…" --why … [--area A] [--supersedes D-001] | context list|new NAME --covers …|verify NAME
OFFICE
  init [--manager claude] [--tools claude,antigravity,…] [--dry-run] | sync [--dry-run] (upgrade in place; run from the skill) | doctor [--fix]
  agent list | agent add NAME [--tool --strengths --cost] | agent set ID [--trust --strengths --cost --manager --headless on|off]
  autonomy [guided|balanced|independent] [--agent ID] | recap [--since 24h] | selftest
  serve [--phone] [--port 7420] [--open] [--rotate-token] | board [--json] | log | render | gc | dispatch | mcp --family ID | uninstall

Full protocol: ${REL_DIR}/PROTOCOL.md`;
const BOOL = new Set(['review', 'force', 'resume', 'auto', 'json', 'yes', 'dry-run', 'once', 'shared', 'low-usage', 'all', 'purge', 'fix', 'no-snapshot', 'archived', 'open', 'quiet', 'blocking', 'help', 'phone', 'lan', 'remote', 'rotate-token', 'strict', 'urgent', 'fyi', 'ack', 'gripe', 'take']);
function parseArgs(argv) {
  const a = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === '--') { a._.push(...argv.slice(i + 1)); break; }
    if (t.startsWith('--') && t.length > 2) {
      const eq = t.indexOf('='); let k = eq > 0 ? t.slice(2, eq) : t.slice(2); let v = eq > 0 ? t.slice(eq + 1) : undefined;
      if (v === undefined) { if (BOOL.has(k)) v = true; else { v = argv[i + 1]; if (v === undefined) fail(`--${k} needs a value.`); i++; } }
      else if (BOOL.has(k)) v = !['false', '0', 'no', 'off'].includes(String(v).toLowerCase());
      a[camel(k)] = v;
    } else if (/^-[a-z]$/i.test(t)) {
      const k = { m: 'message', y: 'yes', h: 'help', n: 'n' }[t[1]];
      if (!k) fail(`Unknown flag ${t}.`);
      if (k === 'yes' || k === 'help') a[k] = true; else { a[k] = argv[++i]; if (a[k] === undefined) fail(`${t} needs a value.`); }
    } else a._.push(t);
  }
  return a;
}
const COMMANDS = {
  help: () => HELP, version: () => VERSION, init: cmdInit, doctor: cmdDoctor, uninstall: cmdUninstall,
  'clock-in': cmdClockIn, clockin: cmdClockIn, 'clock-out': cmdClockOut, clockout: cmdClockOut, next: cmdNext,
  board: cmdBoard, status: cmdBoard, task: cmdTask, start: cmdStart, checkpoint: cmdCheckpoint, cp: cmdCheckpoint,
  claim: cmdClaim, release: cmdRelease, submit: cmdSubmit, review: cmdReview, block: cmdBlock, unblock: cmdUnblock,
  park: cmdPark, cancel: cmdCancel, takeover: cmdTakeover, resume: cmdResume, assign: cmdAssign, route: cmdRoute,
  msg: cmdMsg, message: cmdMsg, inbox: cmdInbox, ask: cmdAsk, 'request-approval': cmdRequestApproval, approval: cmdApproval,
  approve: cmdApprove, deny: cmdDeny, answer: cmdAnswer, decide: cmdDecide, context: cmdContext, commit: cmdCommit,
  unowned: cmdUnowned, snapshots: cmdSnapshots, rollback: cmdRollback, log: cmdLog, agent: cmdAgent, gc: cmdGc,
  serve: cmdServe, render: cmdRender, dispatch: cmdDispatch, mcp: cmdMcp, hook: cmdHook,
  wait: cmdWait, watch: cmdWatch, listen: cmdListen, ack: cmdAck, sent: cmdSent, thread: cmdThread, consult: cmdConsult, announce: cmdAnnounce,
  report: cmdReport, handoff: cmdHandoff, escalate: cmdEscalate, plan: cmdPlan, rule: cmdRule, packet: cmdPacket, authority: cmdAuthority,
  reply: cmdReply, debate: cmdDebate, skills: cmdSkills, cant: cmdCant, decline: cmdCant, coach: cmdCoach, autonomy: cmdAutonomy, break: cmdBreak, recap: cmdRecap, selftest: cmdSelftest,
  pause: cmdPause, unpause: cmdUnpause, spawn: cmdSpawn, sync: cmdSync, upgrade: cmdSync, delegate: (a) => taskAdd({ ...a, strict: true, assign: a.assign || 'auto' }),
};
function suggest(name) {
  const names = Object.keys(COMMANDS);
  const dist = (x, y) => { const d = Array.from({ length: x.length + 1 }, (_, i) => [i]); for (let j = 1; j <= y.length; j++) d[0][j] = j; for (let i = 1; i <= x.length; i++) for (let j = 1; j <= y.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1)); return d[x.length][y.length]; };
  return names.map((n) => [n, dist(name, n)]).sort((p, q) => p[1] - q[1])[0];
}
function run(cmd, args) {
  WARN = []; FILES_CACHE = null; CFG_CACHE = null; RE_CACHE.clear(); LAST_ID = null;
  const fn = COMMANDS[cmd];
  if (!fn) { const [s, d] = suggest(cmd); fail(`Unknown command '${cmd}'.`, d <= 3 ? `Did you mean '${s}'? (${CMD} help)` : `${CMD} help`); }
  const out = fn(args);
  if (out && typeof out.then === 'function') return out;
  const w = WARN.length ? '\n' + WARN.map((x) => `⚠ ${x}`).join('\n') : '';
  return (out ?? '') + w;
}
function fmtErr(e) { return e instanceof OfficeError ? `✗ ${e.message}${e.fix ? `\n→ ${e.fix}` : ''}` : `✗ Unexpected error: ${e.message}${process.env.OFFICE_DEBUG ? '\n' + e.stack : '\n(Set OFFICE_DEBUG=1 for details, or run doctor.)'}`; }

async function main() {
  if (NODE_MAJOR < 18) { process.stderr.write(`Agent Office needs Node 18+ (found ${process.versions.node}).\n`); process.exit(1); }
  const argv = process.argv.slice(2);
  const cmd = (argv.shift() || 'help').toLowerCase();
  let args;
  try { args = parseArgs(argv); } catch (e) { process.stderr.write(fmtErr(e) + '\n'); process.exit(1); }
  if (args.help && cmd !== 'help') { process.stdout.write(HELP + '\n'); return; }
  if (cmd === 'hook') {
    let r;
    try { r = await cmdHook(args); } catch (e) { r = { code: 0, err: `agent-office hook: ${e.message}` }; }
    if (r.out) process.stdout.write(r.out.endsWith('\n') ? r.out : r.out + '\n');
    if (r.err) { await new Promise((ok) => process.stderr.write(r.err + '\n', ok)); }
    process.exit(r.code || 0);
  }
  try {
    const out = await run(cmd, args);
    if (out) process.stdout.write(String(out).replace(/\n*$/, '\n'));
  } catch (e) { process.stderr.write(fmtErr(e) + '\n'); process.exitCode = 1; }
}
main();
