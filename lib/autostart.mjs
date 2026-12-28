// Windows: start a connector when its person signs in. Off until they run the command, for this user only, no administrator needed.
import { spawnSync } from 'node:child_process'; import fs from 'node:fs'; import path from 'node:path';
import { connectScript, onlyMine } from './shared.mjs';
const RUN = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', win = path.win32;
export function autostart(verb, name, { dir, platform = process.platform, node = process.execPath, script = connectScript(), root = process.env.SystemRoot || 'C:\\Windows', lock = onlyMine, run = (c, a) => spawnSync(c, a, { encoding: 'utf8', timeout: 15000, windowsHide: true }) }) {
  if (platform !== 'win32') throw new Error('Starting at login is built for Windows only so far');
  if (!/^[a-zA-Z0-9_-]{1,60}$/.test(name || '') || !['on', 'off', 'status'].includes(verb)) throw new Error('Usage: inloop autostart on|off|status <connector name>');
  const reg = (...a) => run(win.join(root, 'System32', 'reg.exe'), a), value = `inloop ${name}`;
  if (verb === 'status') return reg('query', RUN, '/v', value).status === 0 ? `${name} starts when you sign in` : `${name} does not start by itself`;
  if (verb === 'off') { if (reg('query', RUN, '/v', value).status === 0 && reg('delete', RUN, '/v', value, '/f').status !== 0) throw new Error('Windows did not remove the entry'); return `${name} no longer starts by itself. If it is running now, close its window.`; }
  if (!fs.existsSync(path.join(dir, `${name}.json`))) throw new Error(`No connector "${name}" here. Run: inloop connect ${name} --setup-only`);
  if (/["%]/.test(node + dir)) throw new Error('Windows can\'t start a program from a folder with % or " in its name');
  // a copy with a lasting place: npx keeps its own in a folder that is cleaned up. Nobody else may change what starts here
  const copy = path.join(dir, 'connect.mjs'), tmp = `${copy}.tmp-${process.pid}`;
  fs.copyFileSync(script, tmp); try { lock(tmp); fs.renameSync(tmp, copy); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
  if (reg('add', RUN, '/v', value, '/t', 'REG_SZ', '/d', `"${node}" "${copy}" ${name}`, '/f').status !== 0) throw new Error('Windows did not save the entry');
  return `${name} starts when you sign in, in a window of its own. Turn it off with: inloop autostart off ${name}`;
}
