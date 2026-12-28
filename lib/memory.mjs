import fs from 'node:fs';
import path from 'node:path';
async function readMemoryInput(src) {
  if (!src) throw new Error('file path or - required');
  if (src === '-') { let s = ''; for await (const chunk of process.stdin) s += chunk; return s; }
  return fs.readFileSync(src, 'utf8');
}

export async function run(positionals, opts, {resolveAgentTarget,apiJson,show,noSecrets,hasSecret}) {
 const print = value => console.info(show(value));
  const sub = positionals[0] || 'help';
  const rest = positionals.slice(1);
  if (sub === 'help') {
    print(`inloop memory — encrypted shared project memory

Commands:
  brief [--json]                    The short brief and the current swarm state
  brief set <file|->                Replace the brief (text from a file or stdin)
  brief-set <file|->                Same as brief set
  add <kind> <title> [text] [--file <file|->] [--files a,b]
  list [--kind <kind>] [--limit <n>]
  search <words> [--kind <kind>] [--limit <n>]
  read <id>
  compact <file|->                  JSON {"ids":[...],"title":"...","text":"..."}

Uses a saved connector's agent key. --connector <name> or --project <id|name> chooses one.`);
    return;
  }
  const { url, key, cwd } = resolveAgentTarget(opts);
 const input=async src=>{
 if(src && src!=='-' && (/^\.env(?:\.|$)/i.test(path.basename(src))||!fs.lstatSync(src).isFile()||fs.statSync(src).size>524288||hasSecret(src,cwd)))throw Error('Choose a small regular file without secrets');
 return readMemoryInput(src)
 };
  const headers = { 'X-API-Key': key };
  const Q = (o) => { const p = new URLSearchParams(); for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null && v !== '') p.set(k, String(v)); const q = p.toString(); return q ? '?' + q : ''; };
  const jreq = (path, method = 'GET', body) => apiJson(url + path, { method, headers, body });
  if (sub === 'brief') {
    if (rest[0] === 'set') {
      const text = noSecrets(await input(rest[1]), cwd);
      const cur = await jreq('/memory/brief');
      const r = await jreq('/memory/brief', 'PUT', { text, updated: cur.brief?.updated || undefined });
      print(`Memory brief updated (${r.tokens} tokens).`);
      return;
    }
    const r = await jreq('/memory/brief');
    if (opts.json) { print(JSON.stringify(r, null, 2)); return; }
    print(`Memory brief — used ${r.used} of ${r.budget} tokens (${r.remaining} left)`);
    if (r.warning) print('WARNING: ' + r.warning);
    print('');
    print(r.brief?.text || '(no brief yet — set one with: inloop memory brief set <file>)');
    for(const item of r.latest||[])print('#'+item.id+' ['+item.kind+'] '+item.title);
    if (r.current) {
      const c = r.current;
      print('');
      print(`Current swarm #${c.id}: ${c.goal} (${c.status}), lead ${c.lead || 'nobody'}`);
      print('Tasks: ' + Object.entries(c.tasks || {}).map(([k, v]) => `${k} ${v}`).join(', '));
      for (const e of c.recent || []) print(`- [${e.type}] ${e.from}: ${e.text}`);
    }
    return;
  }
  if (sub === 'brief-set') {
    const text = noSecrets(await input(rest[0]), cwd);
    const cur = await jreq('/memory/brief');
    const r = await jreq('/memory/brief', 'PUT', { text, updated: cur.brief?.updated || undefined });
    print(`Memory brief updated (${r.tokens} tokens).`);
    return;
  }
  if (sub === 'add') {
    const kind = rest[0];
    if (!kind || !rest[1]) throw new Error('Usage: inloop memory add <kind> <title> [text] [--file <file|->]');
    const title = noSecrets(rest[1], cwd);
    let text = rest.slice(2).join(' ');
    if (opts.file) text = (await input(opts.file)).trimEnd() + (text ? '\n' + text : '');
    text = noSecrets(text, cwd);
    if (!text.trim()) throw new Error('Pass the text, or --file <file|->');
    const files = opts.files ? noSecrets(String(opts.files),cwd).split(',').map((x) => x.trim()).filter(Boolean) : undefined;
    const r = await jreq('/memory/add', 'POST', { kind, title, text, ...(files ? { files } : {}) });
    print(`Memory #${r.id} added (${r.tokens} tokens). Used ${r.used}/${r.budget}.`);
    if (r.warning) print('WARNING: ' + r.warning);
    return;
  }
  if (sub === 'list') {
    const r = await jreq('/memory/list' + Q({ kind: opts.kind, limit: opts.limit }));
    if (opts.json) { print(JSON.stringify(r, null, 2)); return; }
    if (!r.entries.length) { print('No memory entries'); return; }
    for (const e of r.entries) print(`${e.id}\t${e.kind}\t${e.title}\t(${e.author}, ${e.tokens} tokens)`);
    print(`${r.entries.length} of ${r.total}; used ${r.used}/${r.budget} tokens`);
    return;
  }
  if (sub === 'search') {
    const words = noSecrets(rest.join(' ').trim(),cwd);
    const r = await jreq('/memory/search' + Q({ q: words, kind: opts.kind, limit: opts.limit }));
    if (opts.json) { print(JSON.stringify(r, null, 2)); return; }
    if (!r.hits.length) { print('No matching memory entries'); return; }
    for (const h of r.hits) print(`#${h.id} [${h.kind}] ${h.title} — ${h.author}\n  ${h.snippet}`);
    print(`${r.hits.length} of ${r.total} hits`);
    if (r.partial) print(`Partial match: some hits matched only some of the words (${(r.words || []).join(', ')}); add words to narrow it.`);
    return;
  }
  if (sub === 'read') {
    const id = rest[0]; if (!id) throw new Error('Usage: inloop memory read <id>');
    const r = await jreq('/memory/read' + Q({ id }));
    if (opts.json) { print(JSON.stringify(r, null, 2)); return; }
    const e = r.entry;
    print(`#${e.id} [${e.kind}] ${e.title}\nby ${e.author}, ${e.ts}, ${e.tokens} tokens`);
    if (e.files?.length) print('Files: ' + e.files.join(', '));
    print('');
    print(e.text);
    return;
  }
  if (sub === 'compact') {
    const text = await input(rest[0]);
    let j; try { j = JSON.parse(text); } catch { throw new Error('compact input must be JSON: {"ids":[...],"title":"...","text":"..."}'); }
    if (j && typeof j === 'object') { if (typeof j.title === 'string') j.title = noSecrets(j.title, cwd); if (typeof j.text === 'string') j.text = noSecrets(j.text, cwd); }
    const r = await jreq('/memory/compact', 'POST', {ids:j.ids,title:j.title,text:j.text});
    print(`Memory compacted to #${r.id}; ${r.hidden} old entries hidden for up to 30 days. Used ${r.used}/${r.budget}.`);
    return;
  }
  throw new Error(`Unknown memory command: ${sub}. Run: inloop memory help`);
}
