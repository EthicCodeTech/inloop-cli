// Every test side by side: npm test. Each uses its own throwaway folder.
import { spawn } from 'node:child_process'; import fs from 'node:fs'; import path from 'node:path';
const dir = import.meta.dirname, files = fs.readdirSync(dir).filter((f) => f.endsWith('.mjs') && f !== 'all.mjs');
const codes = await Promise.all(files.map((f) => new Promise((done) => {
  const p = spawn(process.execPath, ['--no-warnings', path.join(dir, f)], { cwd: path.join(dir, '..') }), at = Date.now(); let out = '';
  for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { out += d; });
  const slow = setTimeout(() => p.kill('SIGKILL'), 120000);
  p.on('close', (code) => { clearTimeout(slow); console.log(`${code === 0 ? 'ok  ' : 'FAIL'} ${f} (${((Date.now() - at) / 1000).toFixed(1)} s)`); if (code !== 0) console.log(out.slice(-4000)); done(code); });
})));
process.exit(codes.every((c) => c === 0) ? 0 : 1);
