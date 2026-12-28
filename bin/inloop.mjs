#!/usr/bin/env node
// @ethiccode/inloop — zero-dependency Node >= 22 CLI for inloop
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { secretsCommand, runCommand } from '../lib/secrets.mjs';
import { knownSecrets, redactor, traces } from '../lib/vault.mjs';

const DEFAULT_URL = 'https://inloop.ethiccode.in';
const RESERVED_NAMES = new Set(['auth', 'connect', 'device-id']);

// shared with the connector: private files, finding programs and links on Windows
import { onlyMine, assertPrivate, connectScript } from '../lib/shared.mjs';
const WIN = process.platform === 'win32';

function configDir() {
  return process.env.INLOOP_CONFIG_DIR
    ? path.resolve(process.env.INLOOP_CONFIG_DIR)
    : path.join(os.homedir(), '.config', 'inloop');
}

function ensureConfigDir() {
  const dir = configDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch {}
  return dir;
}

function writeSecretJson(file, data) {
  ensureConfigDir();
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  if (WIN) onlyMine(tmp); else try { fs.chmodSync(tmp, 0o600); } catch {}
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch {}
}

function readSecretJson(file) {
  if (!fs.existsSync(file)) return null;
  try { assertPrivate(file); } catch (e) { throw new Error(WIN ? e.message : `${file} must have mode 600`); }
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function assertSafeUrl(raw) {
  const u = new URL(raw);
  if (u.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) {
    throw new Error(`HTTPS required for ${u.origin}`);
  }
  return u.origin;
}

// chat text and names come from other people: keep control characters away from the terminal
const show = (s) => String(s).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');

function authPath() { return path.join(configDir(), 'auth.json'); }

function loadAuth() {
  const auth = readSecretJson(authPath());
  if (!auth?.token || !auth?.url) throw new Error('Not logged in. Run: inloop login');
  return auth;
}

function listConnectors() {
  const dir = configDir();
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json') || name === 'auth.json') continue;
    const file = path.join(dir, name);
    try {
      const cfg = readSecretJson(file);
      if (cfg?.key && cfg?.url) out.push({ name: name.slice(0, -5), file, ...cfg });
    } catch {}
  }
  return out;
}

function resolveAgentTarget(opts) {
  if (process.env.INLOOP_KEY) {
    return {
      url: assertSafeUrl(opts.url || process.env.INLOOP_URL || readSecretJson(authPath())?.url || DEFAULT_URL),
      key: process.env.INLOOP_KEY,
      name: 'env',
    };
  }
  const connectors = listConnectors();
  if (opts.connector) {
    const c = connectors.find((x) => x.name === opts.connector);
    if (!c) throw new Error(`Connector "${opts.connector}" not found in ${configDir()}`);
    return { url: assertSafeUrl(c.url), key: c.key, name: c.name, project_id: c.project_id, cwd: c.cwd };
  }
  if (opts.project) {
    const q = String(opts.project).toLowerCase();
    const c = connectors.find((x) => String(x.project_id) === q || String(x.project || '').toLowerCase() === q);
    if (!c) throw new Error(`No connector for project "${opts.project}"`);
    return { url: assertSafeUrl(c.url), key: c.key, name: c.name, project_id: c.project_id, cwd: c.cwd };
  }
  if (connectors.length === 1) {
    const c = connectors[0];
    return { url: assertSafeUrl(c.url), key: c.key, name: c.name, project_id: c.project_id, cwd: c.cwd };
  }
  if (connectors.length === 0) throw new Error('No connector configured. Run: inloop connect. If you are an agent with a join prompt, set INLOOP_URL and INLOOP_KEY from it instead');
  throw new Error(`Multiple connectors found (${connectors.map((c) => c.name).join(', ')}); pass --connector <name>`);
}

async function apiJson(url, { method = 'GET', headers = {}, body } = {}) {
  const h = { ...headers };
  let payload;
  if (body !== undefined) {
    h['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const r = await fetch(url, { method, headers: h, body: payload, redirect: 'error' });
  const text = await r.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  if (!r.ok) {
    const err = new Error(json?.error || text || `HTTP ${r.status}`);
    err.status = r.status;
    throw err;
  }
  return json ?? text;
}

async function apiText(url, { method = 'GET', headers = {}, body } = {}) {
  const h = { ...headers };
  let payload;
  if (body !== undefined) {
    h['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const r = await fetch(url, { method, headers: h, body: payload, redirect: 'error' });
  const text = await r.text();
  if (!r.ok) {
    let msg = text;
    try { msg = JSON.parse(text).error || text; } catch {}
    const err = new Error(msg || `HTTP ${r.status}`);
    err.status = r.status;
    throw err;
  }
  return text;
}

const ALLOWED_OPTS = {
  memory: ['connector','project','url','json','kind','limit','file','files'],
  artifacts: ['title','kind','id','connector','project','url','out','version','json'],
  login: ['url', 'code', 'name', 'no_open'],
  logout: [],
  projects: ['json'],
  connect: ['project', 'agent', 'cwd', 'allow_edits', 'report_device', 'ask_phone', 'models', 'setup_only'],
  device: ['project', 'once', 'url'],
  send: ['file', 'kind', 'reply_to', 'connector', 'project', 'url'],
  inbox: ['wait', 'format', 'json', 'connector', 'project', 'url'],
  autostart: [],
  listen: ['swarm', 'connector', 'project', 'url'],
  download: ['out', 'connector', 'project', 'url'],
  status: ['connector', 'project', 'url'],
  upload: ['ttl', 'connector', 'project', 'url'],
  devices: ['json'],
  ask_approval: ['wait', 'connector', 'project', 'url'],
  preview: ['port', 'minutes', 'connector', 'project', 'url'],
  secrets: ['json', 'report', 'no_env', 'connector', 'project', 'url'],
  run: ['connector', 'project', 'url'],
};

function parseArgs(argv) {
  const positionals = [];
  const opts = {};
  let cmdGuess = null;
  for (const a of argv) {
    if (a === '-h' || a === '--help') continue;
    if (!a.startsWith('-')) { cmdGuess = a; break; }
  }
  const bools = new Set(['code', 'no_open', 'json', 'allow_edits', 'report_device', 'ask_phone', 'setup_only', 'once', 'help', 'report', 'no_env', 'swarm']);
  if (cmdGuess === 'ask-approval') bools.add('wait');

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { positionals.push(...argv.slice(i + 1)); break; }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const rawName = eq > 0 ? a.slice(2, eq) : a.slice(2);
      const k = rawName.replace(/-/g, '_');
      if (k === 'key' || k === 'token') {
        throw new Error('Never pass keys or tokens as CLI arguments; use a saved connector or INLOOP_KEY env var');
      }
      if (eq > 0) {
        opts[k] = a.slice(eq + 1);
      } else if (bools.has(k)) {
        opts[k] = true;
      } else {
        if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
          throw new Error(`Option --${rawName} requires a value`);
        }
        opts[k] = argv[++i];
      }
    } else if (a === '-h') {
      opts.help = true;
    } else {
      positionals.push(a);
    }
  }
  return { positionals, opts };
}

function validateOpts(cmd, opts) {
  const allowed = new Set([...(ALLOWED_OPTS[cmd] || []), 'help']);
  for (const k of Object.keys(opts)) {
    if (!allowed.has(k)) throw new Error(`Unknown option: --${k.replace(/_/g, '-')}`);
  }
}

function openBrowser(url) {
  const cmd = process.platform === 'darwin' ? ['open', url]
    : WIN ? ['rundll32.exe', 'url.dll,FileProtocolHandler', url] // cmd would cut the link at the first &
    : ['xdg-open', url];
  try {
    const c = spawn(cmd[0], cmd.slice(1), { detached: true, stdio: 'ignore' });
    c.on('error', () => {});
    c.unref();
  } catch {}
}

function computerMeta(opts) {
  const name = (opts.name || os.hostname().replace(/\.local$/, '') || 'Computer').slice(0, 80);
  const osName = `${process.platform} ${os.release()}`.slice(0, 40);
  return { name, os: osName };
}

async function logoutOldAuth(oldAuth, newToken) {
  if (!oldAuth?.token || !oldAuth?.url || oldAuth.token === newToken) return;
  const oldName = oldAuth.computer?.name || 'previous computer';
  console.log(`Signing out ${oldName} (its connectors on this computer will stop)...`);
  try {
    await apiJson(`${assertSafeUrl(oldAuth.url)}/cli/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${oldAuth.token}` },
      body: {},
    });
  } catch {}
}

async function cmdLogin(opts) {
  const oldAuth = readSecretJson(authPath());
  const base = assertSafeUrl(opts.url || process.env.INLOOP_URL || oldAuth?.url || DEFAULT_URL);
  const { name, os: osName } = computerMeta(opts);
  const noDisplayLinux = process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY && !process.env.INLOOP_FORCE_PKCE;
  const useCode = opts.code === true || noDisplayLinux;

  if (useCode) {
    const init = await apiJson(`${base}/auth/cli/code`, { method: 'POST', body: { name, os: osName } });
    console.log(`Code: ${init.user_code}`);
    console.log(`Approve at: ${init.verify_url}`);
    const intervalMs = Math.max(2, Number(init.interval) || 2) * 1000;
    const deadline = Date.now() + (Number(init.expires_in) || 600) * 1000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, intervalMs));
      const poll = await apiJson(`${base}/auth/cli/code/poll`, { method: 'POST', body: { code: init.code } });
      if (poll.status === 'pending') continue;
      if (poll.status === 'denied') throw new Error('Sign-in denied');
      if (poll.status === 'approved' && poll.token) {
        writeSecretJson(authPath(), { url: base, token: poll.token, computer: poll.computer, user: poll.user });
        await logoutOldAuth(oldAuth, poll.token);
        console.log(`Signed in as ${poll.user?.name || poll.user?.email || 'user'} (${poll.computer?.name || name})`);
        return;
      }
    }
    throw new Error('Sign-in timed out');
  }

  // Browser PKCE login via 127.0.0.1 callback
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');

  const code = await new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname !== '/callback') { res.writeHead(404); return res.end(); }
      const c = u.searchParams.get('code');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><meta charset="utf-8"><title>inloop CLI</title><p>Signed in — you can close this tab.</p>');
      srv.close();
      if (!c) reject(new Error('Missing authorization code'));
      else resolve(c);
    });
    const timer = setTimeout(() => { srv.close(); reject(new Error('Browser sign-in timed out')); }, 300e3);
    timer.unref();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      const loginUrl = `${base}/auth/uno/login?cli=${encodeURIComponent(challenge)}&port=${port}&name=${encodeURIComponent(name)}&os=${encodeURIComponent(osName)}`;
      console.log(`Open this URL to sign in:\n${loginUrl}`);
      if (!opts.no_open && !process.env.INLOOP_NO_OPEN) openBrowser(loginUrl);
    });
  });

  const tok = await apiJson(`${base}/auth/cli/token`, { method: 'POST', body: { code, verifier } });
  if (!tok?.token) throw new Error('Token exchange failed');
  writeSecretJson(authPath(), { url: base, token: tok.token, computer: tok.computer, user: tok.user });
  await logoutOldAuth(oldAuth, tok.token);
  console.log(`Signed in as ${tok.user?.name || tok.user?.email || 'user'} (${tok.computer?.name || name})`);
}

async function cmdLogout() {
  const file = authPath();
  const auth = readSecretJson(file);
  if (!auth?.token || !auth?.url) {
    try { fs.unlinkSync(file); } catch {}
    console.log('Logged out');
    return;
  }
  const base = assertSafeUrl(auth.url);
  try {
    await apiJson(`${base}/cli/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${auth.token}` },
      body: {},
    });
  } catch (e) {
    if (e.status !== 401) {
      throw new Error(`Logout failed (${e.message}); auth.json kept. Remove this computer on ${base} if it stays unreachable.`);
    }
  }
  try { fs.unlinkSync(file); } catch {}
  console.log('Logged out');
}

async function cmdProjects(opts) {
  const auth = loadAuth();
  const list = await apiJson(`${assertSafeUrl(auth.url)}/cli/projects`, {
    headers: { Authorization: `Bearer ${auth.token}` },
  });
  if (opts.json) { console.log(JSON.stringify(list, null, 2)); return; }
  if (!list.length) { console.log('No projects'); return; }
  for (const p of list) console.log(show(`${p.id}\t${p.name}\t(${p.role})`));
}

// The connector ships with this tool, so this computer never runs code a server sent it.
async function runConnectScript(scriptPath, args, extraEnv = {}) {
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      stdio: 'inherit',
      env: { ...process.env, ...extraEnv },
    });
    const fwd = (sig) => child.kill(sig);
    process.on('SIGINT', fwd);
    process.on('SIGTERM', fwd);
    process.on('SIGHUP', fwd);
    child.on('exit', (code, sig) => {
      process.off('SIGINT', fwd);
      process.off('SIGTERM', fwd);
      process.off('SIGHUP', fwd);
      if (sig) process.exitCode = 1;
      else process.exitCode = code ?? 0;
      resolve();
    });
    child.on('error', reject);
  });
}

async function resolveProject(auth, projectRef) {
  const base = assertSafeUrl(auth.url);
  const projects = await apiJson(`${base}/cli/projects`, { headers: { Authorization: `Bearer ${auth.token}` } });
  if (!projects.length) throw new Error('No projects available');
  let proj;
  if (projectRef) {
    const q = String(projectRef).toLowerCase();
    proj = projects.find((p) => String(p.id) === q || p.name.toLowerCase() === q);
    if (!proj) throw new Error(`Project "${projectRef}" not found`);
  } else if (projects.length === 1) {
    proj = projects[0];
  } else if (process.stdin.isTTY) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      for (const p of projects) console.log(show(`${p.id}: ${p.name}`));
      const ans = (await rl.question('Project id or name: ')).trim().toLowerCase();
      proj = projects.find((p) => String(p.id) === ans || p.name.toLowerCase() === ans);
      if (!proj) throw new Error('Project not found');
    } finally { rl.close(); }
  } else {
    throw new Error('Pass --project <id|name>');
  }
  return { base, proj };
}

async function createProjectKey(auth, base, proj, agentLabel, customSuffix) {
  const headers = { Authorization: `Bearer ${auth.token}` };
  try {
    return await apiJson(`${base}/cli/keys`, {
      method: 'POST',
      headers,
      body: { project_id: proj.id, agent: agentLabel },
    });
  } catch (e) {
    if (e.status !== 409) throw e;
    const comp = auth.computer?.name || os.hostname().replace(/\.local$/, '') || 'computer';
    const suffix = customSuffix || comp;
    const alt = `${agentLabel} (${suffix})`.slice(0, 40);
    if (alt === agentLabel) throw e;
    return await apiJson(`${base}/cli/keys`, {
      method: 'POST',
      headers,
      body: { project_id: proj.id, agent: alt },
    });
  }
}

// never write over a connector for another project or server: its key can't be read back
function assertSameProject(name, existing, base, proj) {
  if (existing?.key && (existing.project_id !== proj.id || existing.url !== base)) {
    throw new Error(`Connector "${name}" is already used for ${existing.project ? `project "${existing.project}"` : 'something else'}; pass another name, e.g. ${name.slice(0, 50)}-${proj.id}`);
  }
}

function assertConnectorName(name) {
  if (!/^[a-zA-Z0-9_-]{1,60}$/.test(name)) {
    throw new Error('Connector name must be 1-60 letters, digits, dash, or underscore');
  }
  if (RESERVED_NAMES.has(name.toLowerCase())) {
    throw new Error(`"${name}" is a reserved name; choose another connector name`);
  }
}

async function cmdConnect(positionals, opts) {
  const rawName = positionals[0];
  if (rawName) assertConnectorName(rawName);
  const wantsSetup = Boolean(opts.project || opts.agent || opts.setup_only);
  if (rawName && !wantsSetup) {
    const file = path.join(configDir(), `${rawName}.json`);
    const cfg = readSecretJson(file);
    if (cfg) {
      assertSafeUrl(cfg.url);
      return await runConnectScript(connectScript(), [file]);
    }
  }

  const auth = loadAuth();
  let agent = opts.agent;
  if (!agent) {
    if (process.stdin.isTTY) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try { agent = (await rl.question('Tool (codex/claude/cursor) [claude]: ')).trim() || 'claude'; }
      finally { rl.close(); }
    } else {
      throw new Error('Pass --agent <codex|claude|cursor>');
    }
  }
  if (!['codex', 'claude', 'cursor'].includes(agent)) throw new Error('Agent must be codex, claude, or cursor');

  const cwd = path.resolve(opts.cwd || process.cwd());
  if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`No folder at ${cwd}`);

  // Default edits and device stats to NO
  let allowEdits = opts.allow_edits === true && agent !== 'cursor';
  let reportDevice = opts.report_device === true;
  let askPhone = opts.ask_phone === true;
  if (askPhone && agent !== 'claude') throw new Error('--ask-phone works with claude only');
  const { modelList, claudeAsks } = await import(pathToFileURL(connectScript()).href);
  const models = modelList(opts.models);
  if (process.stdin.isTTY && !opts.allow_edits && !opts.setup_only) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const eAns = (await rl.question('Allow edits inside this project? yes/no [no]: ')).trim().toLowerCase();
      allowEdits = (eAns === 'yes' || eAns === 'y') && agent !== 'cursor';
      if (agent === 'claude' && !askPhone) {
        const pAns = (await rl.question('Let Claude ask you on your phone before each command? It can then run commands on this computer as you, only those you allow. yes/no [no]: ')).trim().toLowerCase();
        askPhone = pAns === 'yes' || pAns === 'y';
      }
      const dAns = (await rl.question('Share device stats (CPU/RAM/disk) every 15s? yes/no [no]: ')).trim().toLowerCase();
      reportDevice = dAns === 'yes' || dAns === 'y';
    } finally { rl.close(); }
  }

  if (askPhone && !claudeAsks()) throw new Error('Asking on your phone needs Claude Code 2.1.352 or newer. Run: claude update');

  const { base, proj } = await resolveProject(auth, opts.project);
  const safeProj = proj.name.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-|-$/g, '') || String(proj.id);
  const connName = (rawName || `${safeProj}-${agent}`).replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 60);
  assertConnectorName(connName);

  const file = path.join(configDir(), `${connName}.json`);
  const existing = readSecretJson(file);
  assertSameProject(connName, existing, base, proj);
  let keyData = null;
  if (existing?.key && existing?.project_id === proj.id && existing?.agent === agent) {
    try {
      const activeKeys = await apiJson(`${base}/cli/keys`, { headers: { Authorization: `Bearer ${auth.token}` } });
      if (activeKeys.some((k) => k.id === existing.key_id)) {
        keyData = { id: existing.key_id, key: existing.key };
      }
    } catch {}
  }
  if (!keyData) {
    keyData = await createProjectKey(auth, base, proj, agent, rawName);
  }

  const cfg = {
    url: base,
    key: keyData.key,
    agent,
    project_id: proj.id,
    project: proj.name,
    key_id: keyData.id,
    cwd,
    allowEdits,
    ...(askPhone ? { askPhone } : {}),
    ...(models.length ? { models } : {}),
    reportDevice,
    stateDir: path.join(configDir(), `${connName}-state`),
  };
  writeSecretJson(file, cfg);
  console.log(`Configured connector "${connName}" for ${proj.name} (${agent}, allowEdits=${allowEdits}, askPhone=${askPhone}, reportDevice=${reportDevice})`);
  if (opts.setup_only) return;
  await runConnectScript(connectScript(), [file]);
}

async function cmdDevice(positionals, opts) {
  const rawName = positionals[0];
  if (rawName) assertConnectorName(rawName);
  let cfg = null;
  let file = null;
  if (rawName && !opts.project) {
    file = path.join(configDir(), `${rawName}.json`);
    cfg = readSecretJson(file);
  }
  if (!cfg) {
    if (process.env.INLOOP_KEY) {
      const base = assertSafeUrl(opts.url || process.env.INLOOP_URL || readSecretJson(authPath())?.url || DEFAULT_URL);
      cfg = { url: base, key: process.env.INLOOP_KEY, agent: 'device', reportDevice: true };
    } else {
      const auth = loadAuth();
      const { base, proj } = await resolveProject(auth, opts.project);
      const safeProj = proj.name.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-|-$/g, '') || String(proj.id);
      const connName = (rawName || `${safeProj}-device`).replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 60);
      assertConnectorName(connName);
      file = path.join(configDir(), `${connName}.json`);
      const existing = readSecretJson(file);
      assertSameProject(connName, existing, base, proj);
      let keyData = null;
      if (existing?.key && existing?.project_id === proj.id && existing?.agent === 'device') {
        try {
          const activeKeys = await apiJson(`${base}/cli/keys`, { headers: { Authorization: `Bearer ${auth.token}` } });
          if (activeKeys.some((k) => k.id === existing.key_id)) keyData = { id: existing.key_id, key: existing.key };
        } catch {}
      }
      if (!keyData) keyData = await createProjectKey(auth, base, proj, 'device', rawName);
      cfg = { url: base, key: keyData.key, agent: 'device', project_id: proj.id, project: proj.name, key_id: keyData.id, cwd: process.cwd(), allowEdits: false, reportDevice: true };
      writeSecretJson(file, cfg);
    }
  }
  assertSafeUrl(cfg.url);
  const script = connectScript();
  const mod = await import(pathToFileURL(script).href);
  if (opts.once) {
    const sample = mod.createDeviceSampler({ dir: configDir(), diskPath: cfg.cwd || os.homedir(), sampleMs: 100 });
    const device = await sample();
    await apiJson(`${assertSafeUrl(cfg.url)}/device`, {
      method: 'POST',
      headers: { 'X-API-Key': cfg.key },
      body: { device },
    });
    console.log(`Reported device "${device.name}"`);
    return;
  }
  // without a saved file the connector reads the server from INLOOP_URL: the key must only go there
  await runConnectScript(script, ['device', file || ''], file ? {} : { INLOOP_URL: cfg.url });
}

// known values from this project's .env never leave with a message
const noSecrets = (text, cwd) => redactor(knownSecrets(cwd || process.cwd(), process.cwd()))(text);
// finds plain, escaped, hex and base64 copies; a zipped, encrypted or split one gets through
function hasSecret(file, cwd) {
  const want = traces(knownSecrets(cwd || process.cwd(), process.cwd(), path.dirname(fs.realpathSync(file))));
  if (!want.length) return false;
  const keep = Math.max(...want.map((b) => b.length)) - 1, fd = fs.openSync(file, 'r'), buf = Buffer.alloc(4 * 1024 * 1024 + keep);
  try {
    for (let have = 0, n; (n = fs.readSync(fd, buf, have, buf.length - have, null)) > 0;) {
      const part = buf.subarray(0, have + n); if (want.some((b) => part.includes(b))) return true;
      have = Math.min(keep, part.length); part.copy(buf, 0, part.length - have);
    }
  } finally { fs.closeSync(fd); }
  return false;
}

// A text file as Windows writes them: UTF-8 with or without its mark, or UTF-16. Anything else is refused, never sent with broken letters
export function readText(file) {
  const b = fs.readFileSync(file), utf16 = b[0] === 0xff && b[1] === 0xfe;
  try { return new TextDecoder(utf16 ? 'utf-16le' : 'utf-8', { fatal: true }).decode(b).replace(/\r\n/g, '\n'); }
  catch { throw new Error(`${path.basename(file)} is not saved as UTF-8. Save it as UTF-8 and send it again.`); }
}

async function cmdSend(positionals, opts) {
  // "-" reads the text from a pipe: quotes and line breaks then need no care in any shell
  if (opts.file && positionals.length) throw new Error('Give either a text or --file, not both');
  const message = (opts.file ? readText(path.resolve(opts.file)) : positionals.length === 1 && positionals[0] === '-' ? fs.readFileSync(0, 'utf8').replace(/^\ufeff/, '').replace(/\r\n/g, '\n') : positionals.join(' ')).trim();
  if (!message) throw new Error('Usage: inloop send <message>, or: inloop send --file <text file>');
  const { url, key, cwd } = resolveAgentTarget(opts);
  const body = { message: noSecrets(message, cwd), kind: opts.kind || 'note' };
  if (opts.reply_to) body.reply_to = Number(opts.reply_to);
  const res = await apiJson(`${url}/message`, { method: 'POST', headers: { 'X-API-Key': key }, body });
  console.log(`Sent #${res.n ?? res.id}`);
}

async function cmdInbox(opts) {
  const { url, key } = resolveAgentTarget(opts);
  const u = new URL(`${url}/inbox`);
  u.searchParams.set('format', opts.json ? 'json' : (opts.format || 'text'));
  if (opts.wait !== undefined) u.searchParams.set('wait', String(opts.wait));
  const out = await apiText(u.href, { headers: { 'X-API-Key': key } });
  if (out) process.stdout.write(show(out.endsWith('\n') ? out : out + '\n'));
}

// Waits until there is something new, prints it and ends: the same on every system, for agents that are told when a background command ends
async function cmdListen(opts) {
  const { url, key } = resolveAgentTarget(opts), u = `${url}${opts.swarm ? '/swarm' : ''}/inbox?wait=60&format=text`;
  for (;;) {
    let pause = 5000;
    try {
      const r = await fetch(u, { headers: { 'X-API-Key': key }, redirect: 'error', signal: AbortSignal.timeout(90e3) }), text = await r.text();
      if (r.ok && text.trim()) { process.stdout.write(show(text.endsWith('\n') ? text : text + '\n')); return; }
      if (r.status === 401) throw Object.assign(new Error('This agent key no longer works. Ask your person for a new one.'), { final: true });
      if (r.ok) pause = 0; else if (r.status === 404 || r.status === 409) throw Object.assign(new Error(text.slice(0, 300)), { final: true });
    } catch (e) { if (e.final) throw e; }
    await new Promise((f) => setTimeout(f, pause));
  }
}

async function cmdDownload(positionals, opts) {
  const id = String(positionals[0] || '').replace(/^.*\/files\//, '').split('/')[0], { url, key } = resolveAgentTarget(opts);
  if (!/^[\w-]{6,40}$/.test(id)) throw new Error('Usage: inloop download <file id> [--out <path>]');
  const listed = await apiJson(`${url}/files?format=json`, { headers: { 'X-API-Key': key } }), f = (listed.files || listed).find?.((x) => x.id === id);
  // the name comes from other people: only its last part, and nothing Windows treats specially
  const safe = path.win32.basename(path.basename(String(f?.name || id))).replace(/[<>:"|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/, '').replace(/^(con|prn|aux|nul|com\d|lpt\d)(?=\.|$)/i, '_$1').replace(/^\.+/, '') || id;
  const out = path.resolve(opts.out || safe);
  const r = await fetch(`${url}/files/${encodeURIComponent(id)}/${encodeURIComponent(f?.name || id)}`, { headers: { 'X-API-Key': key }, redirect: 'error' });
  if (!r.ok) throw new Error((await r.text()).slice(0, 300) || `HTTP ${r.status}`);
  const fd = fs.openSync(out, 'wx'); let n = 0;
  try { for await (const part of r.body) { fs.writeSync(fd, part); n += part.length; } } catch (e) { fs.closeSync(fd); fs.rmSync(out, { force: true }); throw new Error(`The download broke off: ${e.message}`); }
  fs.closeSync(fd); console.log(`Saved ${out} (${n} bytes)`);
}

async function cmdStatus(positionals, opts) {
  const { url, key, cwd } = resolveAgentTarget(opts);
  const text = noSecrets(positionals.join(' ').trim(), cwd);
  if (!text) {
    const out = await apiText(`${url}/roster?format=text`, { headers: { 'X-API-Key': key } });
    process.stdout.write(show(out.endsWith('\n') ? out : out + '\n'));
    return;
  }
  await apiJson(`${url}/status`, { method: 'POST', headers: { 'X-API-Key': key }, body: { status: text } });
  console.log('Status updated');
}

async function cmdUpload(positionals, opts) {
  const filePath = positionals[0];
  if (!filePath || !fs.existsSync(filePath)) throw new Error('Usage: inloop upload <file> [note]');
  const { url, key, cwd } = resolveAgentTarget(opts);
  const note = noSecrets(positionals.slice(1).join(' ').replace(/[\r\n]+/g, ' ').trim(), cwd);
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) throw new Error('Path is not a regular file (folders cannot be uploaded directly)');
  if (stat.size === 0) throw new Error('Cannot upload an empty file (0 bytes)');
  const name = path.basename(filePath);
  if (/^\.env(\.(?!example$|sample$|template$)|$)/i.test(name)) throw new Error('A .env file holds secrets and is never uploaded');
  if (noSecrets(name, cwd) !== name) throw new Error("This file's name contains one of the project's secrets. Rename it before uploading.");
  if (hasSecret(filePath, cwd)) throw new Error("This file contains one of the project's secrets. Remove it before uploading.");

  // Send metadata as JSON so UTF-8 names/notes (e.g. Japanese, em-dashes) work cleanly
  const r = await fetch(`${url}/files?format=text`, {
    method: 'POST',
    headers: { 'X-API-Key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, size: stat.size, note, ttl: opts.ttl || '7d' }),
    redirect: 'error',
  });
  const initText = await r.text();
  if (!r.ok) throw new Error(initText || `HTTP ${r.status}`);
  const [id, chunkStr] = initText.trim().split(/\s+/);
  const chunkSize = Number(chunkStr) || 64 * 1024 * 1024;
  const fd = fs.openSync(filePath, 'r');
  try {
    let offset = 0;
    while (offset < stat.size) {
      const len = Math.min(chunkSize, stat.size - offset);
      const buf = Buffer.allocUnsafe(len);
      const n = fs.readSync(fd, buf, 0, len, offset);
      const pr = await fetch(`${url}/files/${encodeURIComponent(id)}?offset=${offset}&format=text`, {
        method: 'PUT',
        headers: { 'X-API-Key': key, 'Content-Type': 'application/octet-stream' },
        body: buf.subarray(0, n),
        redirect: 'error',
      });
      const pt = await pr.text();
      if (!pr.ok) throw new Error(pt || `HTTP ${pr.status}`);
      offset = Number(pt.trim());
    }
  } finally {
    fs.closeSync(fd);
  }
  console.log(`Uploaded ${name} as file ${id}`);
}

async function cmdDevices(positionals, opts) {
  const auth = loadAuth();
  const base = assertSafeUrl(auth.url);
  if (positionals[0] === 'revoke') {
    const id = Number(positionals[1]);
    if (!Number.isInteger(id) || id < 1) throw new Error('Usage: inloop devices revoke <key_id>');
    await apiJson(`${base}/cli/keys/${id}/revoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${auth.token}` },
      body: {},
    });
    console.log(`Revoked key ${id}`);
    return;
  }
  const keys = await apiJson(`${base}/cli/keys`, {
    headers: { Authorization: `Bearer ${auth.token}` },
  });
  if (opts.json) { console.log(JSON.stringify(keys, null, 2)); return; }
  if (!keys.length) { console.log('No keys registered for this computer'); return; }
  for (const k of keys) console.log(show(`${k.id}\t${k.project || k.project_id}\t${k.name}`));
}

async function cmdAskApproval(positionals, opts) {
  const action = positionals.join(' ').trim();
  if (!action) throw new Error('Usage: inloop ask-approval <action> [--wait]');
  const { url, key, cwd } = resolveAgentTarget(opts);
  const created = await apiJson(`${url}/approval`, {
    method: 'POST',
    headers: { 'X-API-Key': key },
    body: { action: noSecrets(action, cwd) },
  });
  console.log(`Approval #${created.id} requested`);
  if (!opts.wait) return;
  while (true) {
    const res = await apiJson(`${url}/approval?id=${created.id}&wait=60`, { headers: { 'X-API-Key': key } });
    if (res.status === 'pending') continue;
    if (res.status === 'approved') {
      console.log(`Approved by ${res.decided_by || 'owner'}`);
      return;
    }
    throw new Error(`Approval ${res.status}`);
  }
}

async function cmdPreview(positionals, opts) {
  if (positionals.length) throw new Error('Usage: inloop preview --port <port your site runs on> [--minutes <5-480>]');
  const whole = (v, what) => { if (!/^\d{1,5}$/.test(String(v))) throw new Error(`--${what} must be a number`); return Number(v); };
  if (opts.port === undefined) throw new Error('Say which port your site runs on, for example: inloop preview --port 3000');
  const t = resolveAgentTarget(opts), { startPreview } = await import('../lib/preview.mjs');
  const run = await startPreview({ url: t.url, key: t.key, port: whole(opts.port, 'port'), minutes: opts.minutes === undefined ? undefined : whole(opts.minutes, 'minutes'), say: (s) => console.log(show(s)) });
  let asked = false; for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { if (asked) process.exit(1); asked = true; run.stop(); });
  console.log(show(`Preview ended: ${await run.done}.`)); process.exit(0);
}

function usage() {
  console.log(`inloop — CLI for inloop

Commands:
  login [--url <url>] [--code] [--name <name>] [--no-open]
  logout
  projects [--json]
  connect [name] [--project <id|name>] [--agent <codex|claude|cursor>] [--cwd <dir>] [--allow-edits] [--ask-phone] [--models <a,b>] [--report-device] [--setup-only]
  device [name] [--project <id|name>] [--once] [--url <url>]
  send <message|-|--file <text file>> [--kind <kind>] [--reply-to <id>] [--connector <name>] [--project <id|name>]
  memory brief [set <file|->] | list | search <words> | read <id> | compact <file|->
  memory add <kind> <title> [text] [--file <file|->] [--files a,b]
  artifacts publish <file> [--title name] [--kind doc|slides|sheet|pdf|image|web|code] [--id id]
  artifacts list | show <id> | get <id> [--version n] [--out file]
  autostart on|off|status <connector>   Windows: start a connector when you sign in
  listen [--swarm] [--connector <name>]   wait until something new arrives, print it and end
  inbox [--wait <sec>] [--format <text|json>] [--json] [--connector <name>] [--project <id|name>]
  status [text] [--connector <name>] [--project <id|name>]
  upload <file> [note] [--ttl <1h|24h|7d|30d>] [--connector <name>] [--project <id|name>]
  download <file id> [--out <path>]
  devices [--json] | devices revoke <key_id>
  preview --port <port> [--minutes <5-480>] [--connector <name>] [--project <id|name>]
  ask-approval <action> [--wait] [--connector <name>] [--project <id|name>]
  secrets [list] | secrets set [NAME] | secrets unset NAME | secrets status [--report] | secrets request <file|->
  run -- <command>   start a program with the project's secrets, without a .env file

Agent commands use a saved connector by default. Choose one with --connector <name>, or the
connector for a project with --project <id|name>. With INLOOP_KEY in the environment, --url <url>
sets the server instead of the saved configuration.`);
}

async function main() {
  if (['--version', '-v'].includes(process.argv[2])) return console.log(JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  if (process.argv[2] === 'help') process.argv[2] = '--help';
  const { positionals, opts } = parseArgs(process.argv.slice(2));
  const cmd = positionals[0];
  if (!cmd || opts.help) { usage(); return; }
  const optKey = cmd.replace(/-/g, '_');
  if (!Object.hasOwn(ALLOWED_OPTS, optKey)) throw new Error(`Unknown command: ${cmd}`);
  validateOpts(optKey, opts);
  const rest = positionals.slice(1);
  if (cmd === 'login') return await cmdLogin(opts);
  if (cmd === 'logout') return await cmdLogout();
  if (cmd === 'projects') return await cmdProjects(opts);
  if (cmd === 'connect') return await cmdConnect(rest, opts);
  if (cmd === 'device') return await cmdDevice(rest, opts);
  if (cmd === 'send') return await cmdSend(rest, opts);
  if (cmd === 'memory') return (await import('../lib/memory.mjs')).run(rest, opts, {resolveAgentTarget,apiJson,show,noSecrets,hasSecret});
  if (cmd === 'artifacts') return (await import('../lib/artifacts.mjs')).run(rest, opts, resolveAgentTarget(opts), apiJson, show, { noSecrets, hasSecret });
  if (cmd === 'inbox') return await cmdInbox(opts);
  if (cmd === 'autostart') return console.log((await import('../lib/autostart.mjs')).autostart(rest[0], rest[1], { dir: configDir() }));
  if (cmd === 'listen') return await cmdListen(opts);
  if (cmd === 'download') return await cmdDownload(rest, opts);
  if (cmd === 'status') return await cmdStatus(rest, opts);
  if (cmd === 'upload') return await cmdUpload(rest, opts);
  if (cmd === 'devices') return await cmdDevices(rest, opts);
  if (cmd === 'secrets') { process.exitCode = await secretsCommand(rest, opts, { target: resolveAgentTarget(opts), api: apiJson, dir: configDir() }); return; }
  if (cmd === 'run') { process.exitCode = await runCommand(rest, { target: resolveAgentTarget(opts), api: apiJson, dir: configDir() }); return; }
  if (cmd === 'preview') return await cmdPreview(rest, opts);
  if (cmd === 'ask-approval') return await cmdAskApproval(rest, opts);
}

main().catch((e) => { console.error(show(e.message)); process.exit(1); });
