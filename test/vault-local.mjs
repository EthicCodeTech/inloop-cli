// The vault's local half. Run: node test/vault-local.mjs   (MAC_KEYCHAIN=1 also uses a throwaway macOS keychain, never the login one)
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import crypto from 'node:crypto'; import { spawnSync, execFileSync } from 'node:child_process'; import { parseEnv } from 'node:util'; import { fileURLToPath } from 'node:url';
import { openVault, systemKeychain, secretName, envLine, writeEnv, runWith, redactor, askHidden } from '../lib/vault.mjs';
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'inloop-vault-')), LIB = fileURLToPath(new URL('../lib/vault.mjs', import.meta.url)); let n = 0, bad = 0;
const ok = (c, m) => { n++; if (!c) bad++; console.log((c ? 'ok   ' : 'FAIL ') + m); }, fails = (f, re, m) => { try { f(); ok(false, m); } catch (e) { ok(re.test(e.message), `${m} (${e.message.slice(0, 90)})`); } };
const mem = () => { const m = new Map(); return { name: 'test keychain', m, get: (a) => m.get(a) ?? null, set: (a, v) => m.set(a, v) }; };
const everything = (d) => fs.readdirSync(d, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => fs.readFileSync(path.join(e.parentPath, e.name), 'latin1')).join('\n');
try {
  // storing
  const kc = mem(), dir = T + '/cfg', v = openVault({ dir, project: '12', keychain: kc }), URLV = 'postgres://me:p%40ss@db.example.com:5432/x?ssl=1', PEM = '-----BEGIN KEY-----\nabcDEF123456/+\nxyz987\n-----END KEY-----';
  v.set('DATABASE_URL', URLV); v.set('PEM_KEY', PEM); v.set('WEIRD', `it's "quoted" $HOME \\ é 🐱`);
  ok(v.read('DATABASE_URL') === URLV && v.read('PEM_KEY') === PEM && v.read('WEIRD') === `it's "quoted" $HOME \\ é 🐱`, 'values come back exactly'); ok(v.read('NOPE') === null, 'an unknown name gives nothing');
  const disk = everything(dir); ok(!disk.includes('p%40ss') && !disk.includes('abcDEF') && !disk.includes([...kc.m.values()][0]), 'neither a value nor the key is on disk'); ok(disk.includes('DATABASE_URL'), 'names are readable on disk (documented)');
  ok((fs.statSync(v.file).mode & 0o777) === 0o600 && (fs.statSync(path.dirname(v.file)).mode & 0o777) === 0o700, 'only this user can open the vault file'); ok(!JSON.stringify(v.names()).includes('p%40'), 'names() holds no values');
  const again = openVault({ dir, project: '12', keychain: kc }); ok(again.read('PEM_KEY') === PEM, 'a new process can read it');
  const other = openVault({ dir, project: '13', keychain: kc }); other.set('A', 'one'); ok(other.read('DATABASE_URL') === null && new Set(kc.m.values()).size === 2, 'projects have separate vaults and keys');
  // tampering
  const d = JSON.parse(fs.readFileSync(v.file)), keep = JSON.stringify(d); [d.items.DATABASE_URL, d.items.PEM_KEY] = [d.items.PEM_KEY, d.items.DATABASE_URL]; fs.writeFileSync(v.file, JSON.stringify(d)); fails(() => v.read('PEM_KEY'), /changed or damaged/, 'swapping two values is noticed');
  const e = JSON.parse(keep); const g = Buffer.from(e.items.WEIRD.g, 'base64'); e.items.WEIRD.g = g.subarray(0, 4).toString('base64'); fs.writeFileSync(v.file, JSON.stringify(e)); fails(() => v.read('WEIRD'), /./, 'a shortened seal is refused'); fs.writeFileSync(v.file, keep);
  fs.copyFileSync(v.file, dir + '/vault/13.json'); fails(() => openVault({ dir, project: '13', keychain: kc }).read('DATABASE_URL'), /damaged/, 'a vault file copied to another project is refused');
  const lost = openVault({ dir, project: '12', keychain: mem() }); fails(() => lost.read('PEM_KEY'), /missing/, 'a lost key is said plainly'); fails(() => lost.set('NEW', 'x'), /missing/, 'a lost key is never replaced silently');
  fails(() => openVault({ dir, project: '../x', keychain: kc }), /Unknown/, 'a project name can not leave the folder'); fails(() => v.set('EMPTY', ''), /Empty/, 'an empty value is refused'); ok(v.remove('WEIRD') && !v.remove('WEIRD') && v.read('WEIRD') === null, 'removing works');
  // names
  for (const x of ['PATH', 'NODE_OPTIONS', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES', 'GIT_SSH_COMMAND', 'BASH_ENV', 'HTTPS_PROXY', 'NPM_CONFIG_REGISTRY', 'INLOOP_KEY', 'lower', '1A', 'A B', 'A=B', 'A\nB', '__proto__', '', 'A'.repeat(65)]) { let r; try { secretName(x); } catch { r = 1; } ok(r, `refused as a name: ${JSON.stringify(x).slice(0, 30)}`); }
  for (const x of ['DATABASE_URL', 'STRIPE_SECRET_KEY', 'CONSTRUCTOR', 'NEXT_PUBLIC_X']) { let r = 1; try { secretName(x); } catch { r = 0; } ok(r, `allowed: ${x}`); }
  // .env
  const vals = { DATABASE_URL: URLV, PEM_KEY: PEM, DOLLAR: 'a$b$HOME', HASH: 'a #b', SPACE: ' x ', QUOTE: `it's`, TWO: `it's "x"`, BACK: 'a\\nb', EQ: 'a=b==', JSONV: '{"a":"b c"}' };
  const back = parseEnv(Object.entries(vals).map(([k, x]) => envLine(k, x)).join('\n')); for (const k of Object.keys(vals)) ok(back[k] === vals[k], `.env gives ${k} back exactly`); fails(() => envLine('ALLQ', `'"\``), /every kind of quote/, 'a value .env can not hold is refused');
  const P = T + '/proj'; fs.mkdirSync(P); const G = (...a) => execFileSync('git', ['-C', P, '-c', 'user.name=x', '-c', 'user.email=x@x', ...a], { encoding: 'utf8' }); G('init', '-q'); fs.writeFileSync(P + '/.env', 'MINE=1\n# note'); fs.writeFileSync(P + '/.gitignore', 'node_modules');
  const w = writeEnv(P, { A: '1', C: 'x$y' }); let t = fs.readFileSync(P + '/.env', 'utf8'); ok(t.startsWith('MINE=1\n# note\n') && parseEnv(t).A === '1', 'other lines in .env stay'); ok(fs.readFileSync(P + '/.gitignore', 'utf8') === 'node_modules\n.env\n', '.env is added to .gitignore'); ok(!G('status', '--porcelain', '-uall').includes('.env'), 'git does not see .env'); ok((fs.statSync(P + '/.env').mode & 0o777) === 0o600, '.env opens for this user only'); ok(w.dollar.join() === 'C', 'values with $ are reported');
  writeEnv(P, { B: '2' }); t = fs.readFileSync(P + '/.env', 'utf8'); ok(!/^A=/m.test(t) && parseEnv(t).B === '2' && t.includes('MINE=1') && t.match(/inloop vault \(/g).length === 1, 'writing again replaces only our part'); writeEnv(P, {}); ok(fs.readFileSync(P + '/.env', 'utf8') === 'MINE=1\n# note\n', 'an empty vault takes our part out');
  fs.writeFileSync(P + '/.gitignore', '.env\n!.env\n'); writeEnv(P, { A: 'zzz' }); ok(!G('status', '--porcelain', '-uall').includes('.env'), 'a rule that un-ignores .env is overruled'); writeEnv(P, {});
  fs.writeFileSync(P + '/.gitignore', ''); G('add', '-f', '.env'); fails(() => writeEnv(P, { A: 'zzz' }), /already tracks/, 'a tracked .env is refused'); G('rm', '-q', '--cached', '.env');
  fs.rmSync(P + '/.env'); fs.writeFileSync(T + '/victim', 'keep'); fs.symlinkSync(T + '/victim', P + '/.env'); fails(() => writeEnv(P, { A: 'zzz' }), /not a normal file/, 'a .env that is a link is refused'); ok(fs.readFileSync(T + '/victim', 'utf8') === 'keep', 'and its target is untouched');
  // run
  const out = T + '/ran'; const code = await runWith({ A: 's3cret-value' }, process.execPath, ['-e', `require('fs').writeFileSync(${JSON.stringify(out)},process.env.A+'|'+process.argv.join());process.exit(3)`], { stdio: 'ignore' }); ok(code === 3 && fs.readFileSync(out, 'utf8').startsWith('s3cret-value|'), 'run passes the value and the exit code');
  // redaction
  const r = redactor({ DATABASE_URL: URLV, PEM_KEY: PEM, SHORT: 'abc' }); const leak = [URLV, `x ${URLV} y`, JSON.stringify({ a: PEM }), encodeURIComponent(URLV), Buffer.from(URLV).toString('base64'), Buffer.from(URLV).toString('hex'), 'abcDEF123456/+'].map(r).join('\n');
  ok(!leak.includes('p%40ss') && !leak.includes('abcDEF') && !leak.includes('xyz987') && !leak.includes(encodeURIComponent('p%40ss')) && !leak.includes(Buffer.from(URLV).toString('base64').slice(0, 20)) && !leak.includes(Buffer.from(URLV).toString('hex').slice(0, 20)), 'known values are taken out, also when encoded'); ok(r('abc stays, nothing else changes') === 'abc stays, nothing else changes', 'short values and normal text stay');
  // typing
  fails(() => askHidden('x', { input: { isTTY: false }, output: { isTTY: true } }), /terminal/, 'typing needs a real terminal');
  const py = `import pty,os,sys,time,select\npid,fd=pty.fork()\nif pid==0: os.execv(sys.argv[1],[sys.argv[1],'--input-type=module','-e',sys.argv[2]])\nout=b''\ndef rd(t):\n global out\n e=time.time()+t\n while time.time()<e:\n  if select.select([fd],[],[],0.05)[0]:\n   try: out+=os.read(fd,4096)\n   except OSError: return\nrd(1.5)\nos.write(fd,b'hush-hushX\\x7f'); rd(.3); os.write(fd,b'\\x1b[200~li1\\nli2\\x1b[201~'); rd(.3); os.write(fd,b'\\r'); rd(1)\nsys.stdout.write(out.decode())`;
  const tty = spawnSync('python3', ['-I', '-c', py, process.execPath, `import{askHidden}from${JSON.stringify(LIB)};import fs from'node:fs';fs.writeFileSync(${JSON.stringify(T + '/typed')},await askHidden('Value: '))`], { encoding: 'utf8', timeout: 20000 });
  ok(fs.existsSync(T + '/typed') && fs.readFileSync(T + '/typed', 'utf8') === 'hush-hushli1\nli2', 'typing, backspace and pasting lines work'); ok(tty.stdout.includes('Value: ') && !/hush|li1/.test(tty.stdout), 'nothing typed is shown');
  if (process.env.MAC_KEYCHAIN && process.platform === 'darwin') {
    const file = T + '/t.keychain-db', S = (...a) => execFileSync('/usr/bin/security', a, { encoding: 'utf8' }), before = S('list-keychains');
    try { S('create-keychain', '-p', 'test-only', file); S('unlock-keychain', '-p', 'test-only', file); const k = systemKeychain({ file, trust: '/usr/bin/security' }); ok(k.get('project-1') === null, 'real macOS keychain: nothing there yet'); const m = openVault({ dir: T + '/mac', project: '1', keychain: k }); m.set('TOKEN', 'mac-value-1'); ok(openVault({ dir: T + '/mac', project: '1', keychain: k }).read('TOKEN') === 'mac-value-1', 'real macOS keychain: stored and read again'); }
    finally { try { S('delete-keychain', file); } catch {} ok(S('list-keychains') === before, 'the keychain list is as before'); }
  }
} catch (e) { bad++; console.log('FAIL stopped: ' + e.stack); }
fs.rmSync(T, { recursive: true, force: true }); console.log(`${n} checks, ${bad} failed`); process.exit(bad ? 1 : 0);
