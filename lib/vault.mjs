// Secrets stay on this computer: one random key in the system keychain, values in an encrypted file next to the inloop settings.
// Nothing here talks to the network. What it cannot do: a program running as you can do whatever you can, see docs/vault.md.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { findProgram } from './shared.mjs';
import { parseEnv } from 'node:util';

const SERVICE = 'inloop-vault';
export const MAX_VALUE = 64 * 1024;
// names that would change how programs start, not just what they know
const UNSAFE = /^(PATH|HOME|SHELL|USER|IFS|ENV|BASH_ENV|PS4|PROMPT_COMMAND|NODE_OPTIONS|NODE_PATH|NODE_EXTRA_CA_CERTS|NODE_TLS_REJECT_UNAUTHORIZED|PYTHON(PATH|STARTUP|HOME)|PERL5?(LIB|OPT|DB)|RUBY(OPT|LIB)|JAVA_TOOL_OPTIONS|EDITOR|VISUAL|PAGER|(LD|DYLD|GIT|SSH|NPM_CONFIG|INLOOP)_.*|(HTTPS?|ALL|NO)_PROXY|SSL_CERT_(FILE|DIR)|SSLKEYLOGFILE|JDK_JAVA_OPTIONS|DOTNET_STARTUP_HOOKS|GOFLAGS|RUSTC(_WORKSPACE)?_WRAPPER|RUSTFLAGS|MAVEN_OPTS|GRADLE_OPTS|PHPRC|PHP_INI_SCAN_DIR|NODE_V8_COVERAGE|AWS_ENDPOINT_URL.*|DOCKER_HOST|TMPDIR|MAKEFLAGS|CC|CXX)$/;
export function secretName(n) {
  if (typeof n !== 'string' || !/^[A-Z][A-Z0-9_]{0,63}$/.test(n)) throw new Error('A secret name has capital letters, digits and _ only, like DATABASE_URL');
  if (UNSAFE.test(n)) throw new Error(`${n} changes how programs run, so it can't be a secret`);
  return n;
}

const tool = (cmd, args, input) => spawnSync(cmd, args, { input, encoding: 'utf8', timeout: 120000 });
// The key is never put on a command line, where other programs could read it.
export function systemKeychain({ platform = process.platform, file, trust = '""', dir, run = tool } = {}) {
  const where = file ? ` "${file}"` : '';
  if (platform === 'darwin') return {
    name: 'macOS keychain',
    get(account) {
      const r = tool('/usr/bin/security', ['find-generic-password', '-s', SERVICE, '-a', account, '-w', ...(file ? [file] : [])]);
      if (r.status === 0) return r.stdout.trim();
      if (r.status === 44) return null;
      throw new Error('macOS did not give out the vault key. Allow it when macOS asks, then try again.');
    },
    set(account, value) {
      const r = tool('/usr/bin/security', ['-i'], `add-generic-password -s ${SERVICE} -a ${account} -l "inloop vault" -T ${trust} -w ${value}${where}\n`);
      if (r.status !== 0 || /error|SecKeychain/i.test(r.stderr)) throw new Error('Could not save the vault key in the macOS keychain');
    },
  };
  if (platform === 'linux') return {
    name: 'system keyring',
    get(account) {
      const r = tool('secret-tool', ['lookup', 'service', SERVICE, 'account', account]);
      if (r.error) throw new Error('No system keyring here: install libsecret-tools (secret-tool) and sign in to a desktop session');
      if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
      if (r.stderr.trim()) throw new Error('The system keyring is not reachable: ' + r.stderr.trim().slice(0, 160));
      return null;
    },
    set(account, value) {
      const r = tool('secret-tool', ['store', '--label=inloop vault', 'service', SERVICE, 'account', account], value);
      if (r.error || r.status !== 0) throw new Error('Could not save the vault key in the system keyring');
    },
  };
  if (platform === 'win32' && dir) { // locked by Windows to this user on this computer (DPAPI); the key travels by pipe, never on a command line
    const at = (account) => path.join(dir, 'vault', `${account}.dpapi`), ps = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const dpapi = (verb, value) => {
      const r = run(ps, ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference='Stop';Add-Type -AssemblyName System.Security;$b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim());[Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${verb}($b,$null,'CurrentUser')))`], value);
      if (r.error || r.status !== 0 || !/^[A-Za-z0-9+/=]+$/.test(r.stdout.trim())) throw new Error(`Windows did not ${verb === 'Protect' ? 'lock' : 'give out'} the vault key`);
      return r.stdout.trim();
    };
    return {
      name: 'Windows user lock',
      get(account) { let t; try { t = fs.readFileSync(at(account), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } return Buffer.from(dpapi('Unprotect', t.trim()), 'base64').toString('utf8'); },
      set(account, value) { fs.mkdirSync(path.dirname(at(account)), { recursive: true }); writeSafe(at(account), dpapi('Protect', Buffer.from(value, 'utf8').toString('base64'))); },
    };
  }
  throw new Error('The vault works on macOS, Linux and Windows');
}

// For a computer without a keychain: the vault key is stored locked with a passphrase that is asked each time.
export function passphraseKeychain({ dir, project, passphrase }) {
  const file = path.join(dir, 'vault', `${project}.key`), N = 1 << 17;
  const lock = (salt) => crypto.scryptSync(passphrase.normalize('NFKC'), salt, 32, { N, r: 8, p: 1, maxmem: 256 * 1024 * 1024 });
  return {
    name: 'passphrase file',
    get() {
      let d; try { d = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
      const c = crypto.createDecipheriv('aes-256-gcm', lock(Buffer.from(d.s, 'base64')), Buffer.from(d.n, 'base64'), { authTagLength: 16 }); c.setAuthTag(Buffer.from(d.g, 'base64'));
      try { return Buffer.concat([c.update(Buffer.from(d.c, 'base64')), c.final()]).toString('utf8'); } catch { throw new Error('Wrong passphrase'); }
    },
    set(_, value) {
      const salt = crypto.randomBytes(16), n = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', lock(salt), n), body = Buffer.concat([c.update(value, 'utf8'), c.final()]);
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); writeSafe(file, JSON.stringify({ v: 1, s: salt.toString('base64'), n: n.toString('base64'), c: body.toString('base64'), g: c.getAuthTag().toString('base64') }));
    },
  };
}
// The system keychain where there is one, else a passphrase. Never a key lying in a plain file.
export async function pickKeychain({ dir, project, ask = askHidden, system = systemKeychain }) {
  const locked = fs.existsSync(path.join(dir, 'vault', `${project}.key`));
  if (!locked) { try { const k = system({ dir }); if (process.platform !== 'linux') return k; k.get(`project-${project}`); return k; } catch (e) { if (process.platform !== 'linux') throw e;
    // values saved with the keyring are still good; a new passphrase could not open them
    if (openVault({ dir, project, keychain: { name: '', get: () => null, set() {} } }).names().length) throw new Error(`${e.message}\nThis vault was locked with the system keyring, which can't be reached here (usual over SSH). Your values are safe: use a desktop session on this computer, where the keyring is unlocked.`);
    process.stderr.write(`${e.message}\nUsing a passphrase instead. It is asked each time and can't be recovered.\n`); } }
  const one = await ask('Vault passphrase: ');
  if (!locked) { if ([...one].length < 10) throw new Error('Use at least 10 characters'); if (await ask('Again: ') !== one) throw new Error('The two passphrases differ'); }
  return passphraseKeychain({ dir, project, passphrase: one });
}

const writeSafe = (file, text) => {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try { fs.writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' }); fs.renameSync(tmp, file); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
};

export function openVault({ dir, project, keychain = systemKeychain() }) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(project))) throw new Error('Unknown project');
  const folder = path.join(dir, 'vault'), file = path.join(folder, `${project}.json`), account = `project-${project}`;
  const load = () => {
    let raw; try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return { v: 1, items: {} }; throw e; }
    const d = JSON.parse(raw); if (d.v !== 1 || !d.items) throw new Error('This vault was made by a newer inloop. Update it first.');
    return { v: 1, items: Object.assign(Object.create(null), d.items) };
  };
  let key;
  const getKey = (create) => {
    if (key) return key;
    let k = keychain.get(account);
    if (!k) {
      // a new key would make the old values unreadable for good, so never make one silently
      if (!create || Object.keys(load().items).length) throw new Error(`The key for this vault is missing from the ${keychain.name}. Its values can't be read; remove them and enter them again.`);
      k = crypto.randomBytes(32).toString('hex'); keychain.set(account, k);
      if (keychain.get(account) !== k) throw new Error(`The ${keychain.name} did not keep the vault key`);
    }
    if (!/^[0-9a-f]{64}$/.test(k)) throw new Error('The vault key in the keychain is damaged');
    return key = Buffer.from(k, 'hex');
  };
  // the name and project are part of the seal, so a value can't be moved under another name
  const seal = (n) => Buffer.from(`inloop-vault:1:${project}:${n}`);
  const save = (d) => { fs.mkdirSync(folder, { recursive: true, mode: 0o700 }); fs.chmodSync(folder, 0o700); writeSafe(file, JSON.stringify(d)); };
  const names = () => Object.entries(load().items).map(([name, i]) => ({ name, updated: i.t }));
  const read = (n) => {
    const i = load().items[secretName(n)]; if (!i) return null;
    const d = crypto.createDecipheriv('aes-256-gcm', getKey(false), Buffer.from(i.n, 'base64'), { authTagLength: 16 });
    d.setAAD(seal(n)); d.setAuthTag(Buffer.from(i.g, 'base64'));
    try { return Buffer.concat([d.update(Buffer.from(i.c, 'base64')), d.final()]).toString('utf8'); } catch { throw new Error(`${n} can't be read: the vault file was changed or damaged`); }
  };
  return {
    file, names, read,
    set(n, value) {
      secretName(n);
      if (typeof value !== 'string' || !value) throw new Error('Empty value, nothing saved');
      if (Buffer.byteLength(value) > MAX_VALUE || value.includes('\0')) throw new Error('This value is too long or not text');
      const k = getKey(true), iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', k, iv); c.setAAD(seal(n));
      const body = Buffer.concat([c.update(value, 'utf8'), c.final()]), d = load();
      d.items[n] = { n: iv.toString('base64'), c: body.toString('base64'), g: c.getAuthTag().toString('base64'), t: new Date().toISOString() }; save(d);
    },
    remove(n) { const d = load(); if (!d.items[secretName(n)]) return false; delete d.items[n]; save(d); return true; },
    all() { return Object.fromEntries(names().map(({ name }) => [name, read(name)])); },
  };
}

// ---- .env
export function envLine(name, value) {
  secretName(name);
  if (value.includes(START) || value.includes(END)) throw new Error(`${name} contains the line that marks the inloop part of .env. Use "inloop run" for it.`);
  if (/\r/.test(value)) value = value.replace(/\r\n?/g, '\n');
  if (/^[A-Za-z0-9_.\/:@%+,=-]*$/.test(value)) return `${name}=${value}`;
  for (const q of ["'", '`', '"']) if (!value.includes(q) && !(q === '"' && value.includes('\\'))) return `${name}=${q}${value}${q}`;
  throw new Error(`${name} mixes every kind of quote, which .env can't hold. Use "inloop run" for it.`);
}
const git = (cwd, ...a) => spawnSync('git', ['-C', cwd, ...a], { encoding: 'utf8', timeout: 10000, env: { PATH: process.env.PATH, HOME: process.env.HOME } });
const START = '# --- inloop vault (written by inloop, edit with "inloop secrets") ---', END = '# --- end inloop vault ---';
// Writes the values into <folder>/.env and leaves every other line as it is. Refuses unless git ignores the file.
export function writeEnv(folder, values) {
  const root = fs.realpathSync(folder), file = path.join(root, '.env'), ignore = path.join(root, '.gitignore');
  const link = (f) => { try { const s = fs.lstatSync(f); if (!s.isFile()) throw new Error(`${path.basename(f)} is not a normal file, so nothing was written`); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; } };
  const had = link(file), hadIgnore = link(ignore), repo = git(root, 'rev-parse', '--is-inside-work-tree').stdout?.trim() === 'true';
  if (repo && git(root, 'ls-files', '--error-unmatch', '--', '.env').status === 0) throw new Error('git already tracks .env here, so secrets would be committed. Run "git rm --cached .env" first.');
  const ignored = () => repo ? git(root, 'check-ignore', '-q', '--', '.env').status === 0 : /^\/?\.env\s*$/m.test(fs.existsSync(ignore) ? fs.readFileSync(ignore, 'utf8') : '');
  if (!ignored()) {
    const old = hadIgnore ? fs.readFileSync(ignore, 'utf8') : '';
    fs.writeFileSync(ignore, old + (old && !old.endsWith('\n') ? '\n' : '') + '.env\n');
    if (!ignored()) throw new Error('.env is not ignored by git, so nothing was written');
  }
  const lines = Object.entries(values).map(([n, v]) => envLine(n, v));
  let old = had ? fs.readFileSync(file, 'utf8') : '';
  const a = old.indexOf(START), b = old.indexOf(END);
  if (a >= 0 && b > a) old = old.slice(0, a) + old.slice(b + END.length).replace(/^\n/, '');
  else if (a >= 0 || b >= 0) throw new Error('The inloop part of .env was changed by hand. Remove its first and last line, then try again.');
  if (old && !old.endsWith('\n')) old += '\n';
  writeSafe(file, old + (lines.length ? [START, ...lines, END, ''].join('\n') : ''));
  return { file, count: lines.length, dollar: Object.keys(values).filter((n) => values[n].includes('$')) };
}

// The values we wrote into .env, so text can be checked before it is sent without asking the keychain each time.
export function envValues(folder) {
  let t; try { t = fs.readFileSync(path.join(folder, '.env'), 'utf8'); } catch { return {}; }
  const a = t.indexOf(START), b = t.indexOf(END); return a >= 0 && b > a ? parseEnv(t.slice(a, b)) : {};
}

// The same for every folder above the given ones too: people and agents often work in a subfolder.
export function knownSecrets(...folders) {
  const out = {}, seen = new Set();
  for (let f of folders) for (f = path.resolve(f); !seen.has(f); f = path.dirname(f)) {
    seen.add(f); for (const [n, v] of Object.entries(envValues(f))) out[Object.hasOwn(out, n) && out[n] !== v ? `${n} (${f})` : n] = v;
  }
  return out;
}

// Starts a program that gets the values in its environment only; no file is written.
export function runWith(values, command, args, { cwd, stdio = 'inherit' } = {}) {
  for (const n of Object.keys(values)) secretName(n);
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ...values }; delete env.INLOOP_KEY;
    let start = { command, args: [] }; if (process.platform === 'win32') try { start = findProgram(command, { env }); } catch (e) { return reject(e); }
    const c = spawn(start.command, [...start.args, ...args], { cwd, stdio, env, windowsHide: true });
    const fwd = (s) => c.kill(s), sig = ['SIGINT', 'SIGTERM', 'SIGHUP']; for (const s of sig) process.on(s, fwd);
    c.on('error', reject); c.on('close', (code, s) => { for (const x of sig) process.off(x, fwd); resolve(code ?? (s ? 128 : 1)); });
  });
}

// Replaces known values before text leaves this computer. It can't catch a value that was split up or encoded in another way.
export function redactor(values) {
  const find = new Map();
  for (const [n, v] of Object.entries(values)) for (const part of new Set([v, ...v.split('\n').map((x) => x.trim())])) {
    if (part.length < 8) continue;
    const b = Buffer.from(part);
    for (const f of [part, JSON.stringify(part).slice(1, -1), encodeURIComponent(part), b.toString('base64'), b.toString('base64').replace(/=+$/, ''), b.toString('base64url'), b.toString('hex')]) if (!find.has(f)) find.set(f, n);
  }
  const list = [...find].sort((a, b) => b[0].length - a[0].length);
  if (!list.length) return (t) => t;
  const re = new RegExp(list.map(([f]) => f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');
  return (t) => String(t).replace(re, (m) => `[redacted:${find.get(m)}]`);
}

// What a known value looks like inside a file: as it is, escaped, hex, or base64, also when it sits in the middle of a larger base64 text.
export function traces(values) {
  const out = new Set();
  for (const v of Object.values(values)) for (const part of new Set([v, ...v.split('\n').map((x) => x.trim())])) {
    if (part.length < 8) continue;
    const b = Buffer.from(part), hex = b.toString('hex');
    for (const f of [part, JSON.stringify(part).slice(1, -1), encodeURIComponent(part), hex, hex.toUpperCase()]) out.add(f);
    for (let skip = 0; skip < 3; skip++) { // the characters that don't depend on what stands before or after
      const all = Buffer.concat([Buffer.alloc(skip), b]), core = all.toString('base64').slice(Math.ceil(skip * 8 / 6), Math.floor(all.length * 8 / 6));
      out.add(core); out.add(core.replaceAll('+', '-').replaceAll('/', '_'));
    }
  }
  return [...out].map((f) => Buffer.from(f));
}

// Asks for a value with nothing shown. Only a person at a terminal can answer.
export function askHidden(question, { input = process.stdin, output = process.stderr } = {}) {
  if (!input.isTTY || !output.isTTY) throw new Error('Secrets are typed by a person, in a terminal on this computer');
  return new Promise((resolve, reject) => {
    let v = ''; output.write(question); const was = input.isRaw; input.setRawMode(true); input.setEncoding('utf8'); input.resume();
    output.write('\x1b[?2004h'); let paste = false;
    const end = (e) => { input.off('data', on); input.setRawMode(was); input.pause(); output.write('\x1b[?2004l\n'); e ? reject(e) : resolve(v.trim()); };
    const on = (d) => {
      for (const ch of d.replaceAll('\x1b[200~', '\x01').replaceAll('\x1b[201~', '\x02').match(/\x1b\[[0-9;]*[A-Za-z~]|[\s\S]/gu) || []) {
        if (ch === '\x01') paste = true; else if (ch === '\x02') paste = false;
        else if (ch === '\x03' || ch === '\x04') return end(new Error('Stopped, nothing saved'));
        else if (ch === '\r' || ch === '\n') { if (paste) v += '\n'; else return end(); }
        else if (ch === '\x7f' || ch === '\b') v = [...v].slice(0, -1).join('');
        else if (ch >= ' ' && ch[0] !== '\x1b' || ch === '\t') v += ch;
      }
    };
    input.on('data', on);
  });
}
