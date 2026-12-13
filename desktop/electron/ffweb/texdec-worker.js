'use strict';
/* VLP — фоновый поток: забирает с сервера кадров сжатые кадры DXV/HAP и снимает с них внешнее
   сжатие (texdec.js). Готовые текстуры уходят в окно без копирования (передача буферов). */
importScripts('texdec.js');
let cfg = null; // { server, path, w, h, fourcc }
self.onmessage = async (e) => {
  const m = e.data;
  if (m.type === 'open') { cfg = m; return; }
  if (m.type !== 'get' || !cfg) return;
  const dec = TexDec.decoderFor(cfg.fourcc);
  try {
    const u = new URLSearchParams({ tok: cfg.server.token, p: cfg.path, i: m.i0, n: m.n, step: m.step || 1 });
    const r = await fetch(`http://127.0.0.1:${cfg.server.port}/pk?${u}`, { cache: 'no-store' });
    if (!r.ok) throw new Error(await r.text());
    const b = new Uint8Array(await r.arrayBuffer());
    const frames = [], transfer = [];
    for (let p = 0; p + 8 <= b.length;) {
      const i = (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) >>> 0;
      const n = (b[p + 4] | (b[p + 5] << 8) | (b[p + 6] << 16) | (b[p + 7] << 24)) >>> 0;
      p += 8;
      const t = dec(b.subarray(p, p + n), cfg.w, cfg.h);
      p += n;
      if (!t) { self.postMessage({ id: m.id, unsupported: true }); return; }
      t.i = i; frames.push(t); transfer.push(t.data.buffer); if (t.alpha) transfer.push(t.alpha.buffer);
    }
    self.postMessage({ id: m.id, frames }, transfer);
  } catch (err) { self.postMessage({ id: m.id, error: String(err && err.message || err) }); }
};
