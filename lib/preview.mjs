// `inloop preview`: shows a running local site to the person this computer belongs to, on any device, through one outgoing connection.
// Only the one chosen port on this computer is ever reached, whatever the server or a viewer asks for.
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import fs from 'node:fs';
import { Transform } from 'node:stream';
import { Mux, passHeaders } from './link.mjs';

export const LOCAL_PORT = 7116;
const HOSTS = ['127.0.0.1', '::1'];

const answers = (host, port) => new Promise((ok) => { const s = net.connect({ host, port }); const end = (v) => { s.destroy(); ok(v); }; s.setTimeout(1500, () => end(false)); s.on('connect', () => end(true)); s.on('error', () => end(false)); });
const busy = (port) => new Promise((ok) => { const s = net.createServer().once('error', () => ok(true)).listen(port, '127.0.0.1', () => s.close(() => ok(false))); });
export async function findSite(port) { for (const h of HOSTS) if (await answers(h, port)) return h; return null; }

// paths that would hand out secrets or files outside the project; a dev server may block them too, this is the second lock
export function blocked(raw, cwd) {
  let p = raw.split(/[?#]/)[0];
  for (let i = 0; i < 3; i++) { let d; try { d = decodeURIComponent(p); } catch { return true; } if (d === p) break; p = d; }
  p = p.replace(/\\/g, '/');
  if (/\0/.test(p) || /(^|\/)\.(env|git)([./]|$)/i.test(p) || /(^|\/)\.env/i.test(p)) return true;
  if (/(^|\/)(\.(npmrc|netrc|pypirc|pgpass|dev\.vars|htpasswd|ssh|aws|gnupg|docker|kube|inloop)|id_(rsa|dsa|ecdsa|ed25519))([./]|$)/i.test(p) || /\.(pem|key|p12|pfx|jks|keystore|sqlite3?|db)$/i.test(p)) return true;
  const i = p.indexOf('/@fs/');
  if (i >= 0) { const f = path.posix.normalize('/' + p.slice(i + 5)), root = cwd.replace(/\\/g, '/'); return !(f === root || f.startsWith(root + '/') || f.includes('/node_modules/')); }
  if (p.split('/').includes('..')) return true;
  // older Vite versions also open a plain /path/on/this/computer, with or without /@id/ in front
  const file = '/' + p.replace(/^(\/*(@id|@fs|__x00__))+(?=\/|$)/, '').replace(/^\/+(__x00__)?\/*/, '').replace(/[/.]+$/, '');
  for (const f of [file, file.slice(1)]) if (path.isAbsolute(f) && !inside(f, cwd)) try { if (fs.statSync(f).isFile()) return true; } catch {}
  return false;
}
const inside = (f, cwd) => { const r = path.relative(cwd, path.normalize(f)); return !!r && !r.startsWith('..') && !path.isAbsolute(r) || /[\\/]node_modules[\\/]/.test(path.normalize(f)); };

// Older Vite versions read any file for a 'vite:invoke' message on their hot-reload socket. A browser never needs it, so a
// viewer's messages are looked at before they reach the site: this follows WebSocket frames and drops those.
export const isVite = (headers) => /vite/i.test(String(headers['sec-websocket-protocol'] || ''));
export function viteGuard() {
  const MAX = 1024 * 1024; let buf = Buffer.alloc(0), held = [], text = [], size = 0;
  const bad = (d) => { try { const o = JSON.parse(Buffer.concat(d).toString()); return !o || typeof o !== 'object' || o.event === 'vite:invoke'; } catch { return true; } };
  return new Transform({
    transform(chunk, enc, cb) {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const op = buf[0] & 15, fin = buf[0] & 128; let n = buf[1] & 127, at = 2;
        if (!(buf[1] & 128) || buf[0] & 0x70) return cb(new Error('bad frame')); // compression was not agreed on
        if (n === 126) { if (buf.length < 4) break; n = buf.readUInt16BE(2); at = 4; } else if (n === 127) { if (buf.length < 10) break; n = Number(buf.readBigUInt64BE(2)); at = 10; }
        if (size + n > MAX) return cb(new Error('too large'));
        if (buf.length < at + 4 + n) break;
        const frame = buf.subarray(0, at + 4 + n); buf = buf.subarray(at + 4 + n);
        if (op >= 8) { this.push(frame); continue; }
        const mask = frame.subarray(at, at + 4), d = Buffer.from(frame.subarray(at + 4)); for (let i = 0; i < n; i++) d[i] ^= mask[i & 3];
        held.push(frame); text.push(d); size += n;
        if (held.length > 1024) return cb(new Error('too many pieces'));
        if (fin) { if (!bad(text)) this.push(Buffer.concat(held)); held = []; text = []; size = 0; }
      }
      cb();
    },
  });
}

const headersOf = (list) => { const h = {}; for (const [k, v] of list) { const n = k.toLowerCase(); if (h[n] === undefined) h[n] = v; else h[n] = [].concat(h[n], v); } return h; };
const okHead = (o) => typeof o.method === 'string' && /^[A-Z]{3,7}$/.test(o.method) && o.method !== 'CONNECT' && typeof o.path === 'string' && o.path[0] === '/' && !/[\0-\x20\x7f-\uffff]/.test(o.path) && Array.isArray(o.headers) && o.headers.every((h) => Array.isArray(h) && typeof h[0] === 'string' && typeof h[1] === 'string');

// site = { host, port, cwd }: fixed when the preview starts
function toSite(site, o) {
  const headers = headersOf(o.headers); headers.host = `localhost:${site.port}`;
  if (o.upgrade) { headers.connection = 'Upgrade'; headers.upgrade = 'websocket'; if (isVite(headers)) delete headers['sec-websocket-extensions']; }
  return http.request({ host: site.host, port: site.port, method: o.method, path: o.path, headers, agent: false, setHost: false });
}

export function serveStream(site, st, o) {
  const refuse = (status, text) => { if (st.destroyed) return; st.mux.json(2, st.id, { status, headers: [['Content-Type', 'text/plain; charset=utf-8']] }); st.end(text); st.resume(); };
  if (!okHead(o)) return st.destroy();
  if (blocked(o.path, site.cwd)) return refuse(403, 'inloop preview does not show this file.\n');
  let req; try { req = toSite(site, o); } catch { return refuse(502, 'This request could not be passed on.\n'); }
  let answered = false;
  const head = (res) => { answered = true; st.mux.json(2, st.id, { status: res.statusCode, headers: o.upgrade && res.statusCode === 101 ? pairs(res.rawHeaders) : passHeaders(res.rawHeaders) }); };
  req.on('response', (res) => { head(res); res.on('error', () => st.destroy()); res.on('aborted', () => st.destroy()); res.pipe(st); });
  req.on('upgrade', (res, sock, first) => { head(res); sock.setNoDelay(true); sock.on('error', () => st.destroy()); sock.on('close', () => st.destroy()); st.on('close', () => sock.destroy()); if (first.length) st.write(first); sock.pipe(st); viewerTo(st, sock, o.headers); });
  req.on('error', () => { if (answered) st.destroy(); else refuse(502, `Nothing answers on port ${site.port} of this computer.\n`); });
  st.on('close', () => req.destroy());
  if (o.upgrade) req.end(); else st.pipe(req);
}
const viewerTo = (from, site, list) => { if (!isVite(headersOf(list))) return from.pipe(site); const g = viteGuard(); g.on('error', () => { from.destroy(); site.destroy(); }); from.pipe(g).pipe(site); };
const pairs = (raw) => { const out = []; for (let i = 0; i + 1 < raw.length; i += 2) out.push([raw[i], raw[i + 1]]); return out; };

// http://localhost:7116 on this computer. The Host check keeps other websites from reaching it through a trick name.
export function localServer(site, port = LOCAL_PORT) {
  const good = (req) => [`localhost:${port}`, `127.0.0.1:${port}`].includes(String(req.headers.host).toLowerCase());
  const own = (req) => !req.headers.origin || [`http://localhost:${port}`, `http://127.0.0.1:${port}`].includes(req.headers.origin.toLowerCase());
  const head = (req, upgrade) => ({ method: req.method, path: req.url, upgrade, headers: passHeaders(req.rawHeaders, (k) => k === 'host' || k === 'origin').concat(req.headers.origin ? [['Origin', `http://localhost:${site.port}`]] : []) });
  const no = (res, status, text) => { res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(text); };
  const srv = http.createServer((req, res) => {
    if (!good(req) || !own(req)) return no(res, 403, `Open http://localhost:${port} instead.\n`);
    const o = head(req, false); if (!okHead(o) || blocked(o.path, site.cwd)) return no(res, 403, 'inloop preview does not show this file.\n');
    const out = toSite(site, o);
    out.on('response', (r) => { const h = passHeaders(r.rawHeaders).map(([k, v]) => [k, /^location$/i.test(k) ? v.replace(new RegExp(`^http://(localhost|127\\.0\\.0\\.1|\\[::1\\]):${site.port}(?=[/?#]|$)`, 'i'), `http://localhost:${port}`) : v]); res.writeHead(r.statusCode, h.flat()); res.flushHeaders(); r.pipe(res); r.on('error', () => res.destroy()); });
    out.on('error', () => { if (res.headersSent) res.destroy(); else no(res, 502, `Nothing answers on port ${site.port}.\n`); });
    res.on('close', () => out.destroy()); req.pipe(out);
  });
  srv.on('upgrade', (req, sock, first) => {
    sock.on('error', () => {}); const o = head(req, true);
    if (!good(req) || !own(req) || !okHead(o) || blocked(o.path, site.cwd)) return sock.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    const out = toSite(site, o);
    out.on('upgrade', (r, s, f) => { s.on('error', () => {}); sock.write('HTTP/1.1 101 Switching Protocols\r\n' + pairs(r.rawHeaders).map(([k, v]) => `${k}: ${v}\r\n`).join('') + '\r\n'); if (f.length) sock.write(f); if (first.length) sock.unshift(first); s.pipe(sock); viewerTo(sock, s, o.headers); s.on('close', () => sock.destroy()); sock.on('close', () => s.destroy()); });
    out.on('response', () => sock.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')); out.on('error', () => sock.destroy()); out.end();
  });
  return srv;
}

// Runs until stopped. Returns { done, stop }: done resolves with the reason it ended.
export async function startPreview({ url, key, port, minutes, cwd = process.cwd(), localPort = LOCAL_PORT, say = console.log }) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('--port must be the number your site runs on, from 1024 to 65535');
  if (port === LOCAL_PORT) throw new Error(`Port ${LOCAL_PORT} is the preview's own port; choose the port your site runs on`);
  const host = await findSite(port);
  if (!host) throw new Error(`Nothing answers on port ${port}. Start your site first.`);
  const site = Object.freeze({ host, port, cwd: path.resolve(cwd) });
  // each preview has its own local address: 7116, or the next free one
  const want = localPort; for (let i = 0; i < 20 && (localPort === port || await busy(localPort)); i++) localPort++;
  if (localPort === port || await busy(localPort)) throw new Error(`No free port from ${want} to ${want + 19}. Stop a preview first.`);
  const local = localServer(site, localPort);
  await new Promise((ok, bad) => { local.once('error', bad); local.listen(localPort, '127.0.0.1', ok); });
  const headers = { 'X-API-Key': key };
  const post = async (p, body) => { const r = await fetch(url + p, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(15000) }); const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || `inloop answered ${r.status}`); return j; };
  let info; try { info = await post('/connector/preview', { port, folder: path.basename(site.cwd) || 'project', ...(minutes ? { minutes } : {}) }); } catch (e) { local.close(); throw e; }
  let ws = null, over = false, state = '', shared, finish; const done = new Promise((r) => finish = r);
  const end = (why) => { if (over) return; over = true; clearInterval(watch); try { ws?.close(1000); } catch {} local.close(); local.closeAllConnections(); finish(why); };
  let heard = Date.now(), last = Date.now(), wait = 500;
  const connect = () => {
    if (over) return;
    const w = ws = new WebSocket(url.replace(/^http/, 'ws') + '/connector/preview/link', { headers: { ...headers, 'X-Preview': info.id } }); w.binaryType = 'arraybuffer'; heard = Date.now();
    const mux = new Mux({ send: (b) => { if (w.readyState === 1) w.send(b); }, onFail: () => w.close(), onOpen: (st, o) => serveStream(site, st, o),
      onControl: (c) => {
        if (c.state === 'ended') return end(String(c.why || 'ended'));
        const first = c.state !== state; state = c.state; if (state !== 'live') return;
        if (first) say(`Live, ${c.shared ? 'for you and the members of the project' : 'only for you'}, for ${Math.round((c.expires_in_ms || 0) / 60000)} minutes. Stop it here with Ctrl+C, or in inloop.`);
        else if (c.shared !== undefined && c.shared !== shared) say(c.shared ? 'Project members can open it now.' : 'Only you can open it now.');
        if (c.shared !== undefined || first) shared = c.shared;
      } });
    w.onopen = () => { wait = 500; };
    w.onmessage = (e) => { heard = last = Date.now(); mux.receive(Buffer.from(e.data)); };
    w.onclose = (e) => { mux.close('the connection dropped'); if (ws !== w || over) return; if (e.code === 4000) return end(e.reason || 'ended'); if (e.code === 4001) return end('replaced by another connection'); if (Date.now() - last > 75e3) return end('inloop could not be reached, or it ended the preview'); setTimeout(connect, wait); wait = Math.min(wait * 2, 8000); };
    w.onerror = () => {};
  };
  // a line that died quietly: the server speaks every 20 s
  const watch = setInterval(() => { if (ws?.readyState === 1 && Date.now() - heard > 65e3) { const w = ws; w.onclose({ code: 1006 }); w.onclose = null; w.close(); } }, 5000);
  say(`On this computer: http://localhost:${localPort}`);
  say(`In inloop, on any device: ${url}/preview/${info.device_id}`);
  if (info.state === 'waiting') say(`Waiting for you to allow it there: port ${port}, folder "${path.basename(site.cwd)}", ${info.minutes} minutes.`);
  say('Only you can open it, signed in to inloop, unless you let project members in there.');
  connect();
  return { id: info.id, done, stop: async () => { if (over) return; await post(`/connector/preview/${info.id}/stop`, {}).catch(() => {}); end('stopped'); } };
}
