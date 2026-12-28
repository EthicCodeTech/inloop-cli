// The Windows parts of the tool, with made-up folders, so they run on every system: node test/windows.mjs
import { findProgram, shimTarget, onlyMine, killTree } from '../bin/connect.mjs';
let pass = 0, bad = 0; const ok = (c, w, x) => { c ? pass++ : (bad++, console.log('FAIL', w, x === undefined ? '' : JSON.stringify(x))); };
const N = 'C:\\Program Files\\nodejs', A = 'C:\\Users\\Ann Müller\\AppData\\Roaming', L = 'C:\\Users\\Ann Müller\\AppData\\Local', js = A + '\\npm\\node_modules\\@openai\\codex\\bin\\codex.js', exe = A + '\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe';
const shim = (t) => `@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${t}" %*\r\n`;
const world = (files, env = {}) => ({ env: { Path: `${N};relative;"${A}\\npm"`, APPDATA: A, LOCALAPPDATA: L, USERPROFILE: 'C:\\Users\\Ann Müller', ...env }, exists: (f) => Object.hasOwn(files, f), read: (f) => files[f], node: N + '\\node.exe' });
const fails = (f) => { try { f(); return ''; } catch (e) { return e.message; } };
let r = findProgram('codex', world({ [A + '\\npm\\codex.cmd']: shim('node_modules\\@openai\\codex\\bin\\codex.js'), [js]: '' }));
ok(r.command === N + '\\node.exe' && r.args[0] === js, 'a program from npm is started through node, not cmd.exe', r);
r = findProgram('claude', world({ [A + '\\npm\\claude.cmd']: `@ECHO off\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n`, [exe]: '' })); ok(r.command === exe && !r.args.length, 'or as the .exe it points to', r);
r = findProgram('codex', world({ [L + '\\Microsoft\\WindowsApps\\codex.exe']: '' })); ok(r.command.endsWith('WindowsApps\\codex.exe'), 'the app from the Store is found by its lasting name', r);
r = findProgram('claude', world({ ['C:\\Users\\Ann Müller\\.local\\bin\\claude.exe']: '' }, { Path: '' })); ok(r.command.includes('.local'), 'also with an empty PATH', r);
ok(/was not found/.test(fails(() => findProgram('codex', world({})))), 'missing is said plainly');
ok(/safely/.test(fails(() => findProgram('codex', world({ [A + '\\npm\\codex.cmd']: '@powershell -File x.ps1 %*' })))), 'an unknown .cmd is not run');
ok(/safely/.test(fails(() => findProgram('codex', world({ [A + '\\npm\\codex.cmd']: shim('node_modules\\@openai\\codex\\bin\\codex.js') })))), 'nor one that points to nothing');
ok(/was not found/.test(fails(() => findProgram('codex', world({ ['relative\\codex.exe']: '' })))), 'nothing is started from the folder it happens to be in');
ok(shimTarget(A + '\\npm\\x.cmd', shim('..\\evil\\x.js')) === A + '\\evil\\x.js' && shimTarget('C:\\a\\x.cmd', 'node x') === null, 'the target is read from the file');
const calls = [], run = (c, a) => { calls.push([c, ...a]); return { status: 0, stdout: '"pc\\ann","S-1-5-21-1-2-3-1001"\r\n' }; };
onlyMine('C:\\k\\a b.json', { run }); ok(calls[1][0].endsWith('icacls.exe') && calls[1].slice(1).join('|') === 'C:\\k\\a b.json|/inheritance:r|/grant:r|*S-1-5-21-1-2-3-1001:F', 'a key file belongs to one user alone', calls);
ok(/private/.test(fails(() => onlyMine('x', { run: () => ({ status: 0, stdout: '' }) }))) && /private/.test(fails(() => onlyMine('x', { run: (c) => ({ status: c.includes('icacls') ? 5 : 0, stdout: 'S-1-5-21-9' }) }))), 'if that fails, the key is not used');
calls.length = 0; killTree(42, run); killTree(undefined, run); ok(calls.length === 1 && calls[0].slice(1).join(' ') === '/PID 42 /T /F', 'stopping an agent stops what it started');
r = findProgram('npm', world({ [N + '\\npm.cmd']: ':: Created by npm\r\nSET "NPM_PREFIX_JS=%~dp0\\node_modules\\npm\\bin\\npm-prefix.js"\r\nSET "NPM_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npm-cli.js"\r\n"%NODE_EXE%" "%NPM_CLI_JS%" %*', [N + '\\node_modules\\npm\\bin\\npm-cli.js']: '' })); ok(r.args[0]?.endsWith('npm-cli.js'), 'npm itself', r);
// the vault: what Windows would lock is stood in for by turning it round
const { systemKeychain } = await import('../lib/vault.mjs'), fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inloop-win-')), seen = [];
const k = systemKeychain({ platform: 'win32', dir, run: (c, a, input) => { seen.push([c, ...a].join(' ')); return { status: 0, stdout: Buffer.from(Buffer.from(input, 'base64').reverse()).toString('base64') }; } });
ok(k.get('project-1') === null, 'no key yet'); k.set('project-1', 'secret-value'); ok(!seen.some((x) => /secret-value|c2VjcmV0/.test(x)) && seen[0].includes('ProtectedData]::Protect') && !fs.readFileSync(path.join(dir, 'vault', 'project-1.dpapi'), 'utf8').includes('secret'), 'the vault key is not on the command line');
ok(k.get('project-1') === 'secret-value', 'and comes back'); ok(/did not/.test(fails(() => systemKeychain({ platform: 'win32', dir, run: () => ({ status: 1, stdout: '' }) }).get('project-1'))), 'a refusal by Windows is said'); fs.rmSync(dir, { recursive: true, force: true });
const { autostart } = await import('../lib/autostart.mjs'), conf = fs.mkdtempSync(path.join(os.tmpdir(), 'inloop auto ')), regs = []; let has = false;
const auto = (verb, name, o = {}) => autostart(verb, name, { dir: conf, platform: 'win32', node: N + '\\node.exe', root: 'C:\\Windows', lock: () => {}, run: (c, a) => { regs.push(a); if (a[0] === 'add') has = true; if (a[0] === 'delete') has = false; return { status: a[0] === 'query' ? (has ? 0 : 1) : 0 }; }, ...o });
ok(/No connector/.test(fails(() => auto('on', 'me'))) && !regs.length, 'only a connector that exists can start at login'); fs.writeFileSync(path.join(conf, 'me.json'), '{"key":"hidden-key"}'); ok(/does not start/.test(auto('status', 'me')), 'off at first');
auto('on', 'me'); const line = regs.at(-1)[regs.at(-1).indexOf('/d') + 1]; ok(line === `"${N}\\node.exe" "${path.join(conf, 'connect.mjs')}" me` && fs.existsSync(path.join(conf, 'connect.mjs')) && !regs.flat().join().includes('hidden-key') && /starts when/.test(auto('status', 'me')), 'turned on: quoted paths, a lasting copy, no key', line);
auto('off', 'me'); ok(!has && /does not start/.test(auto('status', 'me')), 'and off again'); for (const n of ['a b', '../x', 'x" & calc', '', undefined]) ok(/Usage/.test(fails(() => auto('on', n))), 'no odd names: ' + n);
has = false; ok(/nope/.test(fails(() => auto('on', 'me', { lock: () => { throw new Error('nope'); } }))) && !has && !fs.readdirSync(conf).some((x) => x.includes('.tmp-')), 'if the copy cannot be made private, nothing is set'); fs.rmSync(conf, { recursive: true, force: true });
if (process.platform === 'win32') { // the real thing, only on Windows
  const { assertPrivate } = await import('../bin/connect.mjs'), { spawnSync, spawn } = await import('node:child_process'), d = fs.mkdtempSync(path.join(os.tmpdir(), 'inloop real ü नमस्ते ')), f = path.join(d, 'key.json'); fs.writeFileSync(f, '{}'); try { assertPrivate(f);
  const acl = spawnSync('icacls', [f], { encoding: 'utf8' }).stdout; ok((acl.match(/:\([^)]*\)/g) || []).length === 1 && fs.readFileSync(f, 'utf8') === '{}', 'one user alone may read the file', acl);
  const real = systemKeychain({ dir: d }); real.set('project-1', 'नमस्ते key'); ok(real.get('project-1') === 'नमस्ते key', 'Windows locks and unlocks the vault key');
  const npm = findProgram('npm'), v = spawnSync(npm.command, [...npm.args, '--version'], { encoding: 'utf8' }); ok(/^\d+\./.test(v.stdout), 'the real npm starts without cmd.exe', [npm, v.stdout]);
  const p = spawn(process.execPath, ['-e', `const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1e3)']);console.log(c.pid);setInterval(()=>{},1e3)`]), child = Number(await new Promise((r2) => p.stdout.once('data', (x) => r2(String(x).trim())))); killTree(p.pid); await new Promise((r2) => setTimeout(r2, 1500));
  let up = true; try { process.kill(child, 0); } catch { up = false; } ok(!up, 'what the program started is gone too');
  // only when asked for, because it writes to this user's own list of programs that start at login, and takes it out again
  if (process.argv.includes('autostart')) {
    // read back through PowerShell as base64: reg.exe prints in the old code page and loses such letters
    const n = `inloop-check-${process.pid}`, ps = (t) => { const r2 = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(`$ProgressPreference='SilentlyContinue';${t}`, 'utf16le').toString('base64')], { encoding: 'utf8', timeout: 30000, windowsHide: true }); return (r2.stdout || '').trim(); };
    const get = `(Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run').'inloop ${n}'`, value = () => Buffer.from(ps(`$v=${get};if($v){[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($v))}`), 'base64').toString('utf8');
    const script = path.join(d, 'stand-in.mjs'), mark = path.join(d, 'started.txt'); fs.writeFileSync(script, "import fs from 'node:fs'; import path from 'node:path'; fs.writeFileSync(path.join(import.meta.dirname, 'started.txt'), process.argv[2]);"); fs.writeFileSync(path.join(d, `${n}.json`), '{}');
    try {
      autostart('on', n, { dir: d, script }); const v = value(), want = `"${process.execPath}" "${path.join(d, 'connect.mjs')}" ${n}`; ok(v === want && /starts when/.test(autostart('status', n, { dir: d })), 'start at login is really set, every letter right', [v, want]);
      // start exactly what is stored, as Windows does at login; a stand-in runs, not the connector
      const made = ps(`(Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=[string]${get}}).ReturnValue`); for (let i = 0; i < 40 && !fs.existsSync(mark); i++) await new Promise((r2) => setTimeout(r2, 250));
      ok(fs.existsSync(mark) && fs.readFileSync(mark, 'utf8') === n, 'and what is stored really starts', made);
    } finally { autostart('off', n, { dir: d }); } ok(value() === '' && /does not start/.test(autostart('status', n, { dir: d })), 'and really gone again');
  }
  } catch (e) { ok(false, 'the part on real Windows broke off', e.stack); } finally { fs.rmSync(d, { recursive: true, force: true }); }
}
console.log(`${pass} passed, ${bad} failed`); process.exit(bad ? 1 : 0);
