'use strict';
/* VLP — распаковка кадров DXV и HAP до сжатых текстур (DXT1 / DXT5 / BC4) для видеокарты.
   Так работает Resolume Alley: процессор снимает только «внешнее» сжатие кадра, а саму текстуру
   видеокарта читает напрямую — без перевода в пиксели и обратно. Алгоритмы повторяют открытые
   декодеры ffmpeg (libavcodec/dxv.c, hapdec.c, LGPL) и формат HAP (Vidvox, открытая спецификация). */
(function (root) {
  const al = (v, m) => Math.ceil(v / m) * m;
  const rd32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;

  // ── DXV: «CHECKPOINT» из dxv.c — 2-битные коды операций, по 16 штук в слове
  function dxvDxt1(src, p, tex) {
    const T = new Uint32Array(tex.buffer, tex.byteOffset, tex.length >> 2), n = T.length;
    let pos = 2, state = 0, value = 0, op = 0, idx = 0;
    const need = (k) => { if (p + k > src.length) throw new Error('DXV: кадр обрезан'); };
    const le32 = () => { need(4); const v = rd32(src, p); p += 4; return v; };
    const cp = (x) => {
      if (state === 0) { value = le32(); state = 16; }
      op = value & 3; value >>>= 2; state--;
      if (op === 1) idx = x;
      else if (op === 2) { need(1); idx = (src[p++] + 2) * x; if (idx > pos) throw new Error('DXV: ссылка назад'); }
      else if (op === 3) { need(2); idx = ((src[p] | (src[p + 1] << 8)) + 0x102) * x; p += 2; if (idx > pos) throw new Error('DXV: ссылка назад'); }
    };
    T[0] = le32(); T[1] = le32();
    while (pos + 2 <= n) {
      cp(2);
      if (op) { T[pos] = T[pos - idx]; pos++; T[pos] = T[pos - idx]; pos++; }
      else {
        cp(2); T[pos] = op ? T[pos - idx] : le32(); pos++;
        cp(2); T[pos] = op ? T[pos - idx] : le32(); pos++;
      }
    }
  }
  function dxvDxt5(src, p, tex) {
    const T = new Uint32Array(tex.buffer, tex.byteOffset, tex.length >> 2), n = T.length;
    let pos = 4, state = 0, value = 0, op = 0, idx = 0, run = 0;
    const need = (k) => { if (p + k > src.length) throw new Error('DXV: кадр обрезан'); };
    const le32 = () => { need(4); const v = rd32(src, p); p += 4; return v; };
    const le16 = () => { need(2); const v = src[p] | (src[p + 1] << 8); p += 2; return v; };
    const byte = () => { need(1); return src[p++]; };
    const cp = (x) => {
      if (state === 0) { value = le32(); state = 16; }
      op = value & 3; value >>>= 2; state--;
      if (op === 1) idx = x;
      else if (op === 2) { idx = (byte() + 2) * x; if (idx > pos) throw new Error('DXV: ссылка назад'); }
      else if (op === 3) { idx = (le16() + 0x102) * x; if (idx > pos) throw new Error('DXV: ссылка назад'); }
    };
    T[0] = le32(); T[1] = le32(); T[2] = le32(); T[3] = le32();
    while (pos + 2 <= n) {
      if (run) { run--; T[pos] = T[pos - 4]; pos++; T[pos] = T[pos - 4]; pos++; }
      else {
        need(1);
        if (state === 0) { value = le32(); state = 16; }
        op = value & 3; value >>>= 2; state--;
        if (op === 0) {
          let check = byte() + 1;
          if (check === 256) { let pr; do { pr = le16(); check += pr; } while (pr === 0xffff); }
          while (check && pos + 4 <= n) { T[pos] = T[pos - 4]; pos++; T[pos] = T[pos - 4]; pos++; T[pos] = T[pos - 4]; pos++; T[pos] = T[pos - 4]; pos++; check--; }
          continue;
        } else if (op === 1) {
          run = byte();
          if (run === 255) { let pr; do { pr = le16(); run += pr; } while (pr === 0xffff); }
          T[pos] = T[pos - 4]; pos++; T[pos] = T[pos - 4]; pos++;
        } else if (op === 2) {
          idx = 8 + 4 * le16();
          if (idx > pos || pos - idx + 2 > n) throw new Error('DXV: ссылка назад');
          T[pos] = T[pos - idx]; pos++; T[pos] = T[pos - idx]; pos++;
        } else { T[pos] = le32(); pos++; T[pos] = le32(); pos++; }
      }
      cp(4);
      if (pos + 2 > n) throw new Error('DXV: лишние данные');
      if (op) { if (idx > pos || pos - idx + 2 > n) throw new Error('DXV: ссылка назад'); T[pos] = T[pos - idx]; pos++; T[pos] = T[pos - idx]; pos++; }
      else {
        cp(4); if (op && (idx > pos || pos - idx + 2 > n)) throw new Error('DXV: ссылка назад');
        T[pos] = op ? T[pos - idx] : le32(); pos++;
        cp(4); T[pos] = op ? T[pos - idx] : le32(); pos++;
      }
    }
  }
  // LZF (старые DXV)
  function lzf(src, p, out) {
    let o = 0;
    while (p < src.length && o < out.length) {
      const c = src[p++];
      if (c < 32) { const l = c + 1; out.set(src.subarray(p, p + l), o); p += l; o += l; }
      else {
        let l = c >> 5; if (l === 7) l += src[p++];
        let r = o - ((c & 0x1f) << 8) - src[p++] - 1; l += 2;
        if (r < 0) throw new Error('LZF: ссылка назад');
        while (l--) out[o++] = out[r++];
      }
    }
  }

  /** Кадр DXV → { fmt:'dxt1'|'dxt5', data, tw, th, premult } или null (DXV High Quality — через ffmpeg). */
  function dxv(pkt, w, h) {
    const tw = al(w, 16), th = al(h, 4);
    let tag = rd32(pkt, 0), p = 4, fmt = '', raw = false, lz = false;
    const s = String.fromCharCode(pkt[3], pkt[2], pkt[1], pkt[0]);
    if (s === 'DXT1') fmt = 'dxt1'; else if (s === 'DXT5') fmt = 'dxt5';
    else if (s === 'YCG6' || s === 'YG10') return null;
    else {
      const old = tag >>> 24; const vmaj = (old & 0x0f) - 1;
      if (old & 0x80) raw = true; else lz = true;
      if (old & 0x40) fmt = 'dxt5'; else if (old & 0x20 || vmaj === 1) fmt = 'dxt1'; else throw new Error('DXV: неизвестный вариант');
    }
    if (!lz && !raw) { raw = !!pkt[6]; p = 12; }
    const tex = new Uint8Array(tw * th / (fmt === 'dxt1' ? 2 : 1));
    if (raw) tex.set(pkt.subarray(p, p + tex.length));
    else if (lz) lzf(pkt, p, tex);
    else if (fmt === 'dxt1') dxvDxt1(pkt, p, tex); else dxvDxt5(pkt, p, tex);
    return { fmt, data: tex, tw, th, premult: fmt === 'dxt5' };
  }

  // ── HAP: секции «размер + тип», второе сжатие — snappy, «сложные» кадры — по кускам
  function snappy(src, p, end, out, o) {
    let len = 0, shift = 0, b;
    do { b = src[p++]; len |= (b & 0x7f) << shift; shift += 7; } while (b & 0x80);
    const stop = o + len;
    while (p < end && o < stop) {
      const tag = src[p++], t = tag & 3;
      if (t === 0) {
        let l = tag >> 2;
        if (l >= 60) { const k = l - 59; l = 0; for (let i = 0; i < k; i++) l |= src[p++] << (8 * i); }
        l += 1; out.set(src.subarray(p, p + l), o); p += l; o += l;
      } else {
        let l, off;
        if (t === 1) { l = ((tag >> 2) & 7) + 4; off = ((tag >> 5) << 8) | src[p++]; }
        else if (t === 2) { l = (tag >> 2) + 1; off = src[p] | (src[p + 1] << 8); p += 2; }
        else { l = (tag >> 2) + 1; off = rd32(src, p); p += 4; }
        let r = o - off; if (r < 0) throw new Error('snappy: ссылка назад');
        while (l--) out[o++] = out[r++];
      }
    }
    return o;
  }
  function section(b, p) {
    let size = b[p] | (b[p + 1] << 8) | (b[p + 2] << 16), type = b[p + 3], hdr = 4;
    if (size === 0) { size = rd32(b, p + 4); hdr = 8; }
    return { type, start: p + hdr, end: p + hdr + size };
  }
  const HAP_FMT = { 0x0b: 'dxt1', 0x0e: 'dxt5', 0x0f: 'ycocg', 0x01: 'bc4' };
  function hapTexture(b, sec, tw, th) {
    const fmt = HAP_FMT[sec.type & 0x0f], comp = sec.type >> 4;
    if (!fmt) throw new Error('HAP: этот вид текстуры не поддерживается');
    const size = tw * th / (fmt === 'dxt1' || fmt === 'bc4' ? 2 : 1), out = new Uint8Array(size);
    if (comp === 0x0a) out.set(b.subarray(sec.start, Math.min(sec.end, sec.start + size)));
    else if (comp === 0x0b) snappy(b, sec.start, sec.end, out, 0);
    else if (comp === 0x0c) {
      // инструкции: 0x02 — сжатие каждого куска, 0x03 — размеры кусков, 0x04 — смещения (необязательно)
      const di = section(b, sec.start);
      let comps = null, sizes = null, offs = null;
      for (let p = di.start; p < di.end;) {
        const s = section(b, p);
        if (s.type === 0x02) comps = b.subarray(s.start, s.end);
        else if (s.type === 0x03) { sizes = []; for (let q = s.start; q < s.end; q += 4) sizes.push(rd32(b, q)); }
        else if (s.type === 0x04) { offs = []; for (let q = s.start; q < s.end; q += 4) offs.push(rd32(b, q)); }
        p = s.end;
      }
      if (!comps || !sizes) throw new Error('HAP: нет таблицы кусков');
      let src = di.end, o = 0;
      for (let i = 0; i < sizes.length; i++) {
        const a = offs ? di.end + offs[i] : src, e = a + sizes[i];
        if (comps[i] === 0x0b) o = snappy(b, a, e, out, o); else { out.set(b.subarray(a, e), o); o += sizes[i]; }
        src = e;
      }
    } else throw new Error('HAP: неизвестное сжатие');
    return { fmt, data: out };
  }
  /** Кадр HAP → { fmt, data, tw, th, alpha? } (alpha — BC4 у Hap Q Alpha) */
  function hap(pkt, w, h) {
    const tw = al(w, 4), th = al(h, 4), top = section(pkt, 0);
    if ((top.type & 0x0f) === 0x0d) {
      // несколько текстур: Hap Q + альфа
      const a = section(pkt, top.start), b2 = section(pkt, a.end);
      const c = hapTexture(pkt, a, tw, th), al2 = hapTexture(pkt, b2, tw, th);
      return { fmt: c.fmt === 'ycocg' ? 'ycocg+a' : c.fmt, data: c.data, alpha: al2.data, tw, th };
    }
    const t = hapTexture(pkt, top, tw, th);
    return { fmt: t.fmt, data: t.data, tw, th };
  }
  /** fourcc → распаковщик кадра */
  function decoderFor(fourcc) {
    if (fourcc === 'DXD3' || fourcc === 'DXDI') return dxv;
    if (/^Hap[15YMA]$/.test(fourcc)) return hap;
    return null;
  }
  root.TexDec = { dxv, hap, decoderFor, snappy, lzf };
})(typeof window !== 'undefined' ? window : globalThis);
