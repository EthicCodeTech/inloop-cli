// inloop secrets … and inloop run. The server hears names and set/missing, nothing else.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { openVault, pickKeychain, secretName, writeEnv, envValues, knownSecrets, redactor, runWith, askHidden } from './vault.mjs';

const clean = (s) => String(s ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u2800\u115f\u1160\u3164\uffa0]+/gu, ' ').trim();
export const LIMIT = 'Kept out of inloop, the chat and git. An agent that can run commands on this computer runs as you and could still read .env, so use test keys with few rights.';

// target: {url, key, project_id?, cwd?}; api: apiJson from the tool; dir: the inloop settings folder
export async function secretsCommand(args, opts, { target, api, dir, print = console.log, ask = askHidden, tty = process.stdin.isTTY && process.stderr.isTTY, keychain, computer = os.hostname() }) {
  const [sub = 'list', arg, ...more] = args, headers = { 'X-API-Key': target.key };
  const get = () => api(`${target.url}/vault`, { headers });
  const folder = fs.realpathSync(target.cwd || process.cwd());
  const id = (v) => `${crypto.createHash('sha256').update(new URL(target.url).origin).digest('hex').slice(0, 8)}-${target.project_id ?? v.project_id}`;
  const peek = (project) => openVault({ dir, project, keychain: { name: 'keychain', get: () => null, set() {} } }).names().map((x) => x.name); // names need no key
  const open = async (project) => openVault({ dir, project, keychain: keychain || await pickKeychain({ dir, project, ask }) });
  const report = async (v) => {
    const have = new Set(peek(id(v))), items = Object.fromEntries(v.items.map((i) => [i.name, have.has(i.name) ? 'set' : 'missing']));
    if (v.items.length) await api(`${target.url}/vault/status`, { method: 'POST', headers, body: { computer: clean(computer).slice(0, 60) || 'computer', items } });
  };
  if (more.length || (arg !== undefined && ['list', 'status'].includes(sub))) throw new Error('Too many words. A value is never typed after a command: it would stay in the terminal history. Run: inloop secrets set <NAME>');

  if (sub === 'request') {
    if (!arg) throw new Error('Usage: inloop secrets request <file.json|->  with {"why":"…","secrets":[{"name":"DATABASE_URL","purpose":"…","url":"https://where-to-get-it"}]}');
    let j; try { j = JSON.parse(arg === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(arg, 'utf8')); } catch (e) { throw new Error(e instanceof SyntaxError ? 'That is not valid JSON' : e.message); }
    const text = JSON.stringify(j); if (redactor(knownSecrets(folder))(text) !== text) throw new Error("This request contains one of the project's secrets. Write what it is for, never the value.");
    const v = await api(`${target.url}/vault/request`, { method: 'POST', headers, body: j });
    await report(v); print(`Asked for ${v.items.length}: ${v.items.map((i) => i.name).join(', ')}\nWhen they are set, programs get them with: inloop run -- <command>, or from .env`); return 0;
  }
  if (sub === 'list' || sub === 'status') {
    const v = await get(), have = new Set(peek(id(v)));
    if (sub === 'status' && opts.report) await report(v);
    if (opts.json) { print(JSON.stringify({ why: v.why, items: v.items.map((i) => ({ ...i, here: have.has(i.name) })) }, null, 2)); return 0; }
    if (!v.items.length) { print('No secrets asked for in this project'); return 0; }
    for (const i of v.items) print(`${have.has(i.name) ? 'set here' : i.status === 'set' ? `set on ${clean(i.computer) || 'another computer'}` : i.required ? 'MISSING ' : 'optional'}  ${i.name}  ${clean(i.purpose)}`);
    return v.items.some((i) => i.required && i.status !== 'set' && !have.has(i.name)) ? 2 : 0;
  }
  if (sub === 'set') {
    if (!tty) throw new Error('Secrets are typed by a person, in a terminal on this computer');
    if (arg !== undefined) secretName(arg);
    const v = await get(), project = id(v), have = new Set(peek(project)), list = arg ? [v.items.find((i) => i.name === arg) || { name: arg }] : v.items.filter((i) => !have.has(i.name));
    if (!list.length) { print('Nothing is missing'); return 0; }
    print(`${LIMIT}\nFolder: ${folder}`); if (v.why) print(`\n${clean(v.by)} writes: ${clean(v.why)}`);
    const vault = await open(project); let done = 0;
    for (const i of list) {
      secretName(i.name); let host = ''; try { host = i.url ? new URL(i.url).hostname : ''; } catch {}
      print(`\n${i.name}${i.required === false ? ' (optional)' : ''}${i.purpose ? `\n  for: ${clean(i.purpose)}` : ''}${host ? `\n  from: ${host}   ${clean(i.url)}` : ''}`);
      const value = await ask('  value (hidden, Enter to skip): '); if (!value) continue;
      vault.set(i.name, value); done++; print('  saved');
    }
    if (done && !opts.no_env) try {
      const w = writeEnv(folder, vault.all()); print(`\n${w.count} in ${w.file}, ignored by git`);
      if (w.dollar.length) print(`Note: ${w.dollar.join(', ')} contains a $. Next.js and Vite may change it in .env; "inloop run" never does.`);
    } catch (e) { await report(v); throw new Error(`Saved in the vault, but .env was not written: ${e.message}`); }
    await report(v); const left = v.items.filter((i) => i.required && !peek(project).includes(i.name)); print(left.length ? `Still missing: ${left.map((i) => i.name).join(', ')}` : 'All set'); return 0;
  }
  if (sub === 'unset') {
    if (!tty) throw new Error('A person removes secrets, in a terminal on this computer');
    if (!arg) throw new Error('Usage: inloop secrets unset <NAME>');
    const v = await get(), vault = await open(id(v)); if (!vault.remove(arg)) throw new Error(`${arg} is not in the vault on this computer`);
    if (Object.keys(envValues(folder)).length) writeEnv(folder, vault.all());
    await report(v); print(`Removed ${arg} from this computer. If it may have leaked, also cancel it where you got it.`); return 0;
  }
  throw new Error('Usage: inloop secrets [list | set [NAME] | unset NAME | status [--report] | request <file>]');
}

export async function runCommand(args, { target, api, dir, ask = askHidden, keychain, stdio }) {
  if (!args.length) throw new Error('Usage: inloop run -- <command> [args]');
  const v = target.project_id ? null : await api(`${target.url}/vault`, { headers: { 'X-API-Key': target.key } });
  const project = `${crypto.createHash('sha256').update(new URL(target.url).origin).digest('hex').slice(0, 8)}-${target.project_id ?? v.project_id}`;
  // nothing saved: no key to ask for
  if (!openVault({ dir, project, keychain: { name: '', get: () => null, set() {} } }).names().length) return runWith({}, args[0], args.slice(1), { cwd: target.cwd || process.cwd(), stdio });
  const vault = openVault({ dir, project, keychain: keychain || await pickKeychain({ dir, project, ask }) });
  return runWith(vault.all(), args[0], args.slice(1), { cwd: target.cwd || process.cwd(), stdio });
}
