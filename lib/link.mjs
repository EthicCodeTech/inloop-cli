// One connection that carries many streams at once: the live preview's link between a computer and inloop.
// The same file is used by the server (link.mjs) and the npm tool (cli/lib/link.mjs); a test keeps them equal.
import { Duplex } from 'node:stream';

export const T = { OPEN: 1, HEAD: 2, DATA: 3, END: 4, RESET: 5, WINDOW: 6, CONTROL: 7 };
export const WINDOW = 256 * 1024, CHUNK = 32 * 1024, FRAME_MAX = 64 * 1024, STREAMS_MAX = 64;

// A stream is a normal Node stream. The other side may only send what we have made room for, so a slow
// reader holds back the one stream it reads, and never fills memory.
class LinkStream extends Duplex {
  constructor(mux, id) {
    super({ highWaterMark: CHUNK * 2, allowHalfOpen: true });
    this.mux = mux; this.id = id; this.credit = WINDOW; this.pending = null; this.got = 0; this.closedByPeer = false;
    this.on('error', () => {}); // a cut-off stream is normal; whoever cares listens too
  }
  _write(chunk, enc, cb) { this.pending = { chunk, at: 0, cb }; this.flush(); }
  flush() {
    const p = this.pending;
    while (p && p.at < p.chunk.length) {
      const n = Math.min(CHUNK, p.chunk.length - p.at, this.credit);
      if (n <= 0) return;
      this.credit -= n; this.mux.frame(T.DATA, this.id, p.chunk.subarray(p.at, p.at + n)); p.at += n;
    }
    if (p) { this.pending = null; p.cb(); }
  }
  _final(cb) { this.mux.frame(T.END, this.id); cb(); }
  _read() {
    const used = this.got - this.readableLength;
    if (used > 0) { this.got -= used; const b = Buffer.alloc(4); b.writeUInt32BE(used); this.mux.frame(T.WINDOW, this.id, b); }
  }
  take(chunk) {
    this.got += chunk.length;
    if (this.got > WINDOW) return this.mux.fail('a stream sent more than it was allowed');
    this.push(chunk);
  }
  _destroy(err, cb) {
    const p = this.pending; this.pending = null;
    if (this.mux.streams.delete(this.id) && !this.closedByPeer && !(this.readableEnded && this.writableFinished)) this.mux.frame(T.RESET, this.id);
    if (p) p.cb(err || new Error('closed'));
    cb(err);
  }
}

// send(buffer) puts one message on the wire. onOpen(stream, head) runs on the side that serves requests.
export class Mux {
  constructor({ send, onOpen, onControl, onFail }) { Object.assign(this, { send, onOpen, onControl, onFail }); this.streams = new Map(); this.next = 1; this.dead = false; }
  frame(type, id, payload) {
    if (this.dead) return;
    const h = Buffer.allocUnsafe(5); h[0] = type; h.writeUInt32BE(id, 1);
    this.send(payload?.length ? Buffer.concat([h, payload]) : h);
  }
  json(type, id, o) { this.frame(type, id, Buffer.from(JSON.stringify(o))); }
  control(o) { this.json(T.CONTROL, 0, o); }
  open(head) {
    if (this.dead || this.streams.size >= STREAMS_MAX) return null;
    const s = new LinkStream(this, this.next++);
    this.streams.set(s.id, s); this.json(T.OPEN, s.id, head);
    return s;
  }
  fail(why) { if (this.dead) return; this.close(why); this.onFail?.(why); }
  close(why = 'closed') { if (this.dead) return; this.dead = true; for (const s of [...this.streams.values()]) { s.closedByPeer = true; s.destroy(new Error(why)); } this.streams.clear(); }
  receive(b) {
    if (this.dead) return;
    if (b.length < 5 || b.length > FRAME_MAX + 5) return this.fail('a frame of a wrong size');
    const type = b[0], id = b.readUInt32BE(1), body = b.subarray(5);
    if (type === T.CONTROL) { const o = this.parse(body); return o && this.onControl?.(o); }
    if (type === T.OPEN) {
      if (!this.onOpen || this.streams.has(id)) return this.fail('an unexpected request');
      const o = this.parse(body); if (!o) return;
      const s = new LinkStream(this, id);
      if (this.streams.size >= STREAMS_MAX) return this.frame(T.RESET, id);
      this.streams.set(id, s);
      return this.onOpen(s, o);
    }
    const s = this.streams.get(id);
    if (!s) return; // it ended while this was on its way
    if (type === T.DATA) return s.take(Buffer.from(body));
    if (type === T.END) { s.push(null); return; }
    if (type === T.RESET) { s.closedByPeer = true; s.destroy(new Error('the other side stopped')); return; }
    if (type === T.WINDOW) {
      if (body.length !== 4) return this.fail('a wrong window');
      s.credit += body.readUInt32BE(0);
      if (s.credit > WINDOW) return this.fail('a window that is too large');
      return s.flush();
    }
    if (type === T.HEAD) { const o = this.parse(body); if (o) s.emit('head', o); return; }
    this.fail('an unknown frame');
  }
  parse(body) {
    try { const o = JSON.parse(body.toString('utf8')); if (o && typeof o === 'object' && !Array.isArray(o)) return o; } catch {}
    this.fail('a broken frame'); return null;
  }
}

// headers that belong to one connection and must not be passed on
const HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
export function passHeaders(raw, drop = () => false) {
  const own = new Set(), out = [];
  for (let i = 0; i + 1 < raw.length; i += 2) if (raw[i].toLowerCase() === 'connection') for (const x of raw[i + 1].split(',')) own.add(x.trim().toLowerCase());
  for (let i = 0; i + 1 < raw.length; i += 2) { const k = raw[i].toLowerCase(); if (!HOP.has(k) && !own.has(k) && !drop(k, raw[i + 1])) out.push([raw[i], raw[i + 1]]); }
  return out;
}
