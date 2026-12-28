import { connect, setup, wakePlan, sessionIdFrom } from '../bin/connect.mjs';
import { createServer } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'inloop-connect-cursor-'));
const bin = path.join(tmp, 'bin');
fs.mkdirSync(bin);
const fake = path.join(bin, 'agent');
const received = path.join(tmp, 'received');
const argvLog = path.join(tmp, 'argv');
const chatId = '11111111-1111-4111-8111-111111111111';
fs.writeFileSync(fake, `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(args) + '\\n');
if (args[0] === 'create-chat') { console.log(${JSON.stringify(chatId)}); process.exit(0); }
if (args.includes('--force') || args.includes('--yolo') || args.includes('--approve-mcps')) { console.error('permission skip flags are not allowed'); process.exit(2); }
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: ${JSON.stringify(chatId)} }));
let s = '';
for await (const b of process.stdin) s += b;
fs.writeFileSync(${JSON.stringify(received)}, s);
console.log(JSON.stringify({ type: 'result', subtype: 'success', session_id: ${JSON.stringify(chatId)}, result: 'ok' }));
`);
fs.chmodSync(fake, 0o755);

assert.equal(sessionIdFrom({ type: 'system', session_id: chatId }), chatId);
assert.equal(sessionIdFrom({ type: 'result', session_id: chatId }), chatId);
assert.equal(sessionIdFrom({ type: 'thread.started', thread_id: 'abc' }), 'abc');
const plan = wakePlan({ agent: 'cursor', cwd: tmp, model: 'composer-2.5', command: fake, trust: true }, chatId);
assert.equal(plan.command, fake);
assert.deepEqual(plan.args, ['-p', '--output-format', 'stream-json', '--sandbox','enabled','--mode','ask', '--workspace', tmp, '--model', 'composer-2.5', '--resume', chatId]);
assert.ok(!plan.args.includes('--trust'));
assert.ok(!plan.args.includes('--force') && !plan.args.includes('--yolo') && !plan.args.includes('--approve-mcps'));

const answers = ['cursor-test', 'cursor', tmp, 'http://127.0.0.1'];
const configPath = await setup({ home: tmp, ask: async () => answers.shift(), hidden: async () => 'setup-secret' });
assert.equal(JSON.parse(fs.readFileSync(configPath)).agent, 'cursor');
assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);

let messages = ['hello from inloop'], cursor = 0;
const server = createServer((req, res) => {
  if (req.url.startsWith('/inbox?')) {
    const text = messages.shift() ?? '';
    if (text) cursor++;
    res.end(JSON.stringify({ text, upto: cursor, messages:text?[{from:'human'}]:[] }));
  } else if (req.url.startsWith('/swarm/inbox?')) res.end(JSON.stringify({ text: '', upto: 0 }));
  else res.end('{}');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const stateDir = path.join(tmp, 'state');
const c = new AbortController();
const oldPath = process.env.PATH;
process.env.PATH = bin + path.delimiter + oldPath;
const run = connect({
  key: 'secret-test-key', agent: 'cursor', command: fake, url: `http://127.0.0.1:${server.address().port}`,
  cwd: tmp, stateDir, pollDelayMs: 10, debounceMs: 50, retryMs: 20, maxWakesPerHour: 5,
}, { signal: c.signal, log() {} });
try {
  const until = Date.now() + 5000;
  while (!fs.existsSync(received) && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
  assert.ok(fs.existsSync(received), 'cursor wake received stdin prompt');
  const text = fs.readFileSync(received, 'utf8');
  assert.match(text, /hello from inloop/);
  assert.match(text, /INLOOP_KEY/);
  assert.ok(!text.includes('secret-test-key'));
  const argv = fs.readFileSync(argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(argv[0], ['create-chat']);
  assert.ok(argv[1].includes('--resume') && argv[1].includes(chatId));
  assert.ok(argv[1].includes('-p') && argv[1].includes('stream-json'));
  assert.ok(!argv[1].includes('--force'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(stateDir, 'queue.json'))).session, chatId);
  console.log('PASS: cursor setup, create-chat, resume wake, stdin prompt, no permission-skip flags, session persisted');
} finally {
  process.env.PATH = oldPath;
  c.abort();
  await run;
  await new Promise((r) => server.close(r));
  fs.rmSync(tmp, { recursive: true, force: true });
}
