// The connector is a file of its own, because people also download it alone. What it knows about Windows is used here too.
import fs from 'node:fs'; import path from 'node:path'; import { fileURLToPath, pathToFileURL } from 'node:url';
const here = path.dirname(fs.realpathSync(fileURLToPath(import.meta.url)));
export function connectScript() {
  const f = path.join(here, '..', 'bin', 'connect.mjs');
  if (fs.existsSync(f)) return f;
  throw new Error('The connector is missing from this install; install @ethiccode/inloop again');
}
export const { onlyMine, assertPrivate, findProgram } = await import(pathToFileURL(connectScript()).href);
