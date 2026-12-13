'use strict';
/* VLP — плеер на ffmpeg: кадры приходят с локального сервера кадров (файл читается прямо с диска),
   рисуются через WebGL (YUV → RGB на видеокарте), звук — через WebAudio, картинка идёт по часам звука.
   Интерфейс похож на <video>: play(), pause(), currentTime, duration, paused, playbackRate, volume, события. */
(function (root) {
  const VS = 'attribute vec2 p;varying vec2 uv;void main(){uv=vec2((p.x+1.)*.5,1.-(p.y+1.)*.5);gl_Position=vec4(p,0.,1.);}';
  const FS = 'precision mediump float;varying vec2 uv;uniform sampler2D ty,tu,tv,ta;uniform float hasA,yo;uniform mat3 m;' +
    'void main(){vec3 yuv=vec3(texture2D(ty,uv).r-yo,texture2D(tu,uv).r-.5019608,texture2D(tv,uv).r-.5019608);' +
    'vec3 rgb=clamp(m*yuv,0.,1.);float a=hasA>.5?texture2D(ta,uv).r:1.;gl_FragColor=vec4(rgb*a,a);}';
  // столбцы матрицы: при Y, при U, при V (ограниченный диапазон)
  const M709 = [1.1644, 1.1644, 1.1644, 0, -0.2132, 2.1124, 1.7927, -0.5329, 0];
  const M601 = [1.1644, 1.1644, 1.1644, 0, -0.3918, 2.0172, 1.596, -0.813, 0];
  // DXV High Quality: плоскости Y, Cg (U), Co (V) полного диапазона → R = Y+Co−Cg, G = Y+Cg, B = Y−Co−Cg
  const MYCOCG = [1, 1, 1, -1, 1, -1, 1, 0, -1];
  // Сжатые текстуры (DXV / HAP): видеокарта читает их напрямую, как в Alley.
  // режимы: 0 — RGBA (DXT1/DXT5), 1 — Hap Q (YCoCg с масштабом в DXT5), 2 — Hap Q + альфа (BC4)
  const FS_TEX = 'precision mediump float;varying vec2 uv;uniform sampler2D t0,t1;uniform vec2 sc;uniform float mode,pm;' +
    'void main(){vec2 q=uv*sc;vec4 c=texture2D(t0,q);' +
    'if(mode<.5){gl_FragColor=pm>.5?c:vec4(c.rgb*c.a,c.a);}' +
    'else{vec4 k=c-vec4(.50196078,.50196078,0.,0.);float s=k.z*31.875+1.;float co=k.x/s,cg=k.y/s,y=k.w;' +
    'vec3 rgb=clamp(vec3(y+co-cg,y+cg,y-co-cg),0.,1.);float a=mode>1.5?texture2D(t1,q).r:1.;gl_FragColor=vec4(rgb*a,a);}}';
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const clamp = (n, a, b) => Math.min(b, Math.max(a, n));
  let sharedCtx = null;
  const audioCtx = () => (sharedCtx = sharedCtx || new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 48000 }));

  class FFPlayer extends EventTarget {
    /** opt: { server:{port,token}, audio:'play'|'none'|'node', audioNode?:AudioNode } */
    constructor(canvas, opt = {}) {
      super();
      this.c = canvas; this.opt = opt; this.fit = 'contain';
      this.info = null; this.duration = 0; this.fps = 25; this.videoWidth = 0; this.videoHeight = 0;
      this._t = 0; this._paused = true; this._rate = 1; this._rev = false; this._vol = 1; this._muted = false;
      this.ended = false; this.gen = 0; this.sess = null; this.last = null; this.framesDrawn = 0;
      this._seekBusy = false; this._seekWant = null;
      this._initGL();
      try { new ResizeObserver(() => this._redraw()).observe(canvas); } catch { /* старый движок */ }
      this._loop = this._loop.bind(this);
    }
    // ── WebGL
    _initGL() {
      const gl = this.c.getContext('webgl', { alpha: true, premultipliedAlpha: true, antialias: false, preserveDrawingBuffer: true });
      this.gl = gl;
      if (!gl) return;
      const sh = (t, s) => { const o = gl.createShader(t); gl.shaderSource(o, s); gl.compileShader(o); return o; };
      const pr = gl.createProgram();
      gl.attachShader(pr, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(pr, sh(gl.FRAGMENT_SHADER, FS)); gl.linkProgram(pr); gl.useProgram(pr);
      const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      const loc = gl.getAttribLocation(pr, 'p'); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
      this.tex = ['ty', 'tu', 'tv', 'ta'].map((n, i) => {
        const t = gl.createTexture(); gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, t);
        for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
        gl.uniform1i(gl.getUniformLocation(pr, n), i); return t;
      });
      this.uA = gl.getUniformLocation(pr, 'hasA'); this.uM = gl.getUniformLocation(pr, 'm'); this.uYo = gl.getUniformLocation(pr, 'yo');
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      this.prYuv = pr;
      // вторая программа — для сжатых текстур; нужны расширения видеокарты (DXT, для альфы Hap Q — BC4)
      this.s3tc = gl.getExtension('WEBGL_compressed_texture_s3tc') || gl.getExtension('WEBKIT_WEBGL_compressed_texture_s3tc');
      this.rgtc = gl.getExtension('EXT_texture_compression_rgtc');
      if (this.s3tc) {
        const p2 = gl.createProgram();
        gl.attachShader(p2, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(p2, sh(gl.FRAGMENT_SHADER, FS_TEX)); gl.linkProgram(p2);
        if (gl.getProgramParameter(p2, gl.LINK_STATUS)) {
          gl.useProgram(p2);
          const l2 = gl.getAttribLocation(p2, 'p'); gl.enableVertexAttribArray(l2); gl.vertexAttribPointer(l2, 2, gl.FLOAT, false, 0, 0);
          this.ctex = [0, 1].map((i) => {
            const t = gl.createTexture(); gl.activeTexture(gl.TEXTURE4 + i); gl.bindTexture(gl.TEXTURE_2D, t);
            for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
            gl.uniform1i(gl.getUniformLocation(p2, 't' + i), 4 + i); return t;
          });
          this.prTex = p2; this.uSc = gl.getUniformLocation(p2, 'sc'); this.uMode = gl.getUniformLocation(p2, 'mode'); this.uPm = gl.getUniformLocation(p2, 'pm');
          gl.useProgram(pr);
        }
      }
    }
    _viewport(gl, W, H) {
      const vw = this.videoWidth || 16, vh = this.videoHeight || 9;
      if (this.fit === 'fill' || this.fit === 'exact') return gl.viewport(0, 0, W, H);
      const k = this.fit === 'cover' ? Math.max(W / vw, H / vh) : Math.min(W / vw, H / vh);
      const w = Math.round(vw * k), h = Math.round(vh * k);
      gl.viewport(Math.round((W - w) / 2), Math.round((H - h) / 2), w, h);
    }
    _drawTex(f, gl) {
      const S = this.s3tc, R = this.rgtc;
      const fmt = f.fmt === 'dxt1' ? S.COMPRESSED_RGB_S3TC_DXT1_EXT : S.COMPRESSED_RGBA_S3TC_DXT5_EXT;
      gl.useProgram(this.prTex);
      gl.activeTexture(gl.TEXTURE4); gl.bindTexture(gl.TEXTURE_2D, this.ctex[0]);
      if (!f.up) {
        gl.compressedTexImage2D(gl.TEXTURE_2D, 0, f.fmt === 'bc4' ? R.COMPRESSED_RED_RGTC1_EXT : fmt, f.tw, f.th, 0, f.data);
        if (f.alpha && R) { gl.activeTexture(gl.TEXTURE5); gl.bindTexture(gl.TEXTURE_2D, this.ctex[1]); gl.compressedTexImage2D(gl.TEXTURE_2D, 0, R.COMPRESSED_RED_RGTC1_EXT, f.tw, f.th, 0, f.alpha); }
        f.up = true; // кадр уже на видеокарте — при перерисовке не загружаем снова
      }
      gl.uniform2f(this.uSc, this.videoWidth / f.tw, this.videoHeight / f.th);
      gl.uniform1f(this.uMode, f.fmt === 'ycocg' ? 1 : f.fmt === 'ycocg+a' ? 2 : 0);
      gl.uniform1f(this.uPm, f.premult ? 1 : 0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.useProgram(this.prYuv);
      if (this.last !== f && this.last && this.last.kind === 'tex') this.last.up = false;
      this.last = f; this.framesDrawn++;
    }
    _draw(f) {
      const gl = this.gl; if (!gl || !f) return;
      const dpr = window.devicePixelRatio || 1;
      const W = Math.max(2, Math.round(this.c.clientWidth * dpr)), H = Math.max(2, Math.round(this.c.clientHeight * dpr));
      if (this.c.width !== W || this.c.height !== H) { this.c.width = W; this.c.height = H; }
      gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
      this._viewport(gl, W, H);
      if (f.kind === 'tex') return this._drawTex(f, gl);
      const { w, h, buf, alpha } = f, q = (w * h) >> 2;
      const up = (i, x, y, off, len) => { gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, this.tex[i]); gl.texImage2D(gl.TEXTURE_2D, 0, gl.LUMINANCE, x, y, 0, gl.LUMINANCE, gl.UNSIGNED_BYTE, buf.subarray(off, off + len)); };
      up(0, w, h, 0, w * h); up(1, w >> 1, h >> 1, w * h, q); up(2, w >> 1, h >> 1, w * h + q, q);
      if (alpha) up(3, w, h, w * h + 2 * q, w * h);
      gl.uniform1f(this.uA, alpha ? 1 : 0);
      const yc = !!(this.info && this.info.ycgco);
      gl.uniform1f(this.uYo, yc ? 0 : 0.0627451);
      gl.uniformMatrix3fv(this.uM, false, yc ? MYCOCG : (this.videoHeight || h) >= 700 ? M709 : M601);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      this.last = f; this.framesDrawn++;
    }
    _redraw() { if (this.last) this._draw(this.last); }
    clear() { this.last = null; const gl = this.gl; if (gl) { gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT); } }
    // ── запросы к серверу кадров
    _size() {
      const dpr = window.devicePixelRatio || 1;
      const cw = (this.c.clientWidth || 960) * dpr, ch = (this.c.clientHeight || 540) * dpr;
      const vw = this.videoWidth || 1280, vh = this.videoHeight || 720;
      let k = this.fit === 'cover' ? Math.max(cw / vw, ch / vh) : Math.min(cw / vw, ch / vh);
      k = Math.min(1, k, 3840 / vw);
      return { w: Math.max(2, Math.round(vw * k / 2) * 2), h: Math.max(2, Math.round(vh * k / 2) * 2) };
    }
    _url(kind, q) {
      const s = this.opt.server, u = new URLSearchParams(Object.assign({ tok: s.token, p: this.info.path }, this.info.ycgco ? { ycgco: 1 } : {}, q));
      return `http://127.0.0.1:${s.port}/${kind}?${u}`;
    }
    async *_frames(url, signal, alpha) {
      const r = await fetch(url, { signal, cache: 'no-store' });
      const nearEnd = (this.duration || 0) - (+new URL(url).searchParams.get('ss') || 0) <= 1;
      if (!r.ok) { const t = await r.text(); if (nearEnd && r.status === 500) return; throw new Error(t); }
      const w = +r.headers.get('X-W'), h = +r.headers.get('X-H'), fb = +r.headers.get('X-Frame-Bytes');
      const rd = r.body.getReader();
      let cur = new Uint8Array(fb), off = 0, got = 0;
      for (;;) {
        const { done, value } = await rd.read();
        if (done) { if (!got && !signal.aborted && !nearEnd) throw new Error('ffmpeg не выдал ни одного кадра'); break; }
        got += value.length;
        let p = 0;
        while (p < value.length) {
          const n = Math.min(fb - off, value.length - p);
          cur.set(value.subarray(p, p + n), off); off += n; p += n;
          if (off === fb) { yield { w, h, buf: cur, alpha }; cur = new Uint8Array(fb); off = 0; }
        }
      }
    }
    // ── как у <video>
    // ── прямое чтение DXV / HAP (как в Alley)
    _gpuProbe(info) {
      this.gpu = null;
      const can = this.s3tc && this.prTex && this.opt.server && root.TexDec && /^(dxv|hap)$/.test(info.vcodec || '') && !info.ycgco && !this.opt.noGpu;
      if (!can) return Promise.resolve(null);
      const s = this.opt.server, u = new URLSearchParams({ tok: s.token, p: info.path });
      return fetch(`http://127.0.0.1:${s.port}/ix?${u}`, { cache: 'no-store' }).then((r) => r.json()).then((ix) => {
        if (!ix.ok || this.info !== info) return null;
        if (/^Hap[MA]$/.test(ix.fourcc) && !this.rgtc) return null; // альфа Hap Q требует BC4
        if (!this.worker) {
          this.worker = new Worker(root.TEXDEC_WORKER || 'texdec-worker.js'); this.wreq = new Map(); this.wid = 0;
          this.worker.onmessage = (e) => { const cb = this.wreq.get(e.data.id); if (cb) { this.wreq.delete(e.data.id); cb(e.data); } };
        }
        this.worker.postMessage({ type: 'open', server: s, path: info.path, w: ix.w, h: ix.h, fourcc: ix.fourcc });
        this.gpu = { fps: ix.fps || this.fps, count: ix.count, fourcc: ix.fourcc };
        return this.gpu;
      }).catch(() => null);
    }
    _wget(i0, n, step) {
      return new Promise((res) => { const id = ++this.wid; this.wreq.set(id, res); this.worker.postMessage({ type: 'get', id, i0, n, step }); });
    }
    // кадры по порядку из фонового потока, на шаг вперёд (пока рисуем один набор — готовится следующий)
    async *_texFrames(t0, step, signal) {
      const g = this.gpu, fps = g.fps;
      let i = Math.max(0, Math.min(g.count - 1, Math.round(t0 * fps))), next = this._wget(i, 4, step);
      while (i < g.count && !signal.aborted) {
        const r = await next;
        if (signal.aborted) return;
        if (r.unsupported) { this.gpu = null; throw Object.assign(new Error('gpu-off'), { gpuOff: true }); }
        if (r.error) throw new Error(r.error);
        if (!r.frames.length) return;
        i = r.frames[r.frames.length - 1].i + step;
        next = i < g.count ? this._wget(i, 4, step) : Promise.resolve({ frames: [] });
        for (const f of r.frames) { f.kind = 'tex'; f.pts = f.i / fps; yield f; }
      }
    }
    load(info) {
      this._stop(); this.info = info; this.duration = +info.duration || 0; this.fps = +info.fps || 25;
      this._gpuWait = this._gpuProbe(info);
      this.videoWidth = info.width || 0; this.videoHeight = info.height || 0;
      if (Math.abs(info.rotation || 0) % 180 === 90) [this.videoWidth, this.videoHeight] = [this.videoHeight, this.videoWidth];
      this._t = 0; this._paused = true; this.ended = false; this.framesDrawn = 0; this.clear();
      this.dispatchEvent(new Event('loadedmetadata'));
      this._frameAt(0);
    }
    get paused() { return this._paused; }
    get currentTime() { return this._paused ? this._t : this._clock(); }
    set currentTime(t) { this.seek(t); }
    get playbackRate() { return this._rate; }
    set playbackRate(r) { r = clamp(Math.abs(+r) || 1, 0.05, 16); if (r === this._rate) return; const t = this.currentTime; this._rate = r; this._restart(t); }
    get reverse() { return this._rev; }
    set reverse(b) { b = !!b; if (b === this._rev) return; const t = this.currentTime; this._rev = b; this._restart(t); }
    get volume() { return this._vol; }
    set volume(v) { this._vol = clamp(+v, 0, 1); if (this.sess && this.sess.gain) this.sess.gain.gain.value = this._muted ? 0 : this._vol; }
    get muted() { return this._muted; }
    set muted(m) { this._muted = !!m; this.volume = this._vol; }
    play() {
      if (!this.info || !this._paused) return Promise.resolve();
      if (this.ended || (!this._rev && this._t >= this.duration - 0.5 / this.fps)) this._t = this._rev ? this.duration : 0;
      if (this._rev && this._t <= 0.01) this._t = this.duration;
      this.ended = false; this._paused = false; this._start(this._t);
      this.dispatchEvent(new Event('play'));
      return Promise.resolve();
    }
    pause() {
      if (this._paused) return;
      this._t = this._clock(); this._stop(); this._paused = true;
      this.dispatchEvent(new Event('pause'));
    }
    seek(t) {
      if (!this.info) return;
      t = clamp(+t || 0, 0, this.duration || 0); this._t = t; this.ended = false;
      if (!this._paused) { this._restart(t); this.dispatchEvent(new Event('seeked')); } else this._frameAt(t);
    }
    destroy() { this._stop(); this.info = null; this.clear(); }
    _restart(t) { if (this._paused) { this._t = t; return; } this._stop(); this._t = t; this._start(t); }
    // кадр на паузе (перемотка, первый кадр): один кадр, последний запрос побеждает
    async _frameAt(t) {
      this._seekWant = t;
      if (this._seekBusy) return;
      this._seekBusy = true;
      while (this._seekWant != null) {
        const want = this._seekWant; this._seekWant = null;
        if (!this.info) break;
        const { w, h } = this._size(), ctl = new AbortController(), alpha = !!this.info.alpha;
        await this._gpuWait;
        if (this.gpu) {
          const c2 = new AbortController();
          try { for await (const f of this._texFrames(want, 1, c2.signal)) { if (this._paused) this._draw(f); break; } }
          catch (e) { if (!e.gpuOff) this.dispatchEvent(Object.assign(new Event('error'), { message: String(e && e.message || e) })); }
          c2.abort();
          if (this.gpu) { if (this._paused) this.dispatchEvent(new Event('seeked')); continue; }
        }
        try {
          for await (const f of this._frames(this._url('v', { ss: want, n: 1, w, h, fps: this.fps, alpha: alpha ? 1 : 0 }), ctl.signal, alpha)) { if (this._paused) this._draw(f); break; }
        } catch (e) { this.dispatchEvent(Object.assign(new Event('error'), { message: String(e && e.message || e) })); }
        ctl.abort();
        if (this._paused) this.dispatchEvent(new Event('seeked'));
      }
      this._seekBusy = false;
    }
    // ── воспроизведение
    _clock() {
      const s = this.sess; if (!s || s.wall0 == null) return this._t;
      const el = s.audio && s.audio0 != null ? Math.max(0, s.actx.currentTime - s.audio0) : Math.max(0, (performance.now() - s.wall0) / 1000);
      const d = el * this._rate;
      return this._rev ? Math.max(0, s.t0 - d) : Math.min(this.duration || 1e9, s.t0 + d);
    }
    _stop() {
      const s = this.sess; this.sess = null; this.gen++;
      if (!s) return;
      s.ctl.abort();
      if (s.wake) s.wake();
      for (const src of s.sources || []) { try { src.stop(); } catch { /* */ } }
      if (s.gain) { try { s.gain.disconnect(); } catch { /* */ } }
    }
    _start(t0) {
      const gen = ++this.gen, ctl = new AbortController(), fps = this.fps, rev = this._rev, rate = this._rate;
      const s = { gen, ctl, t0, q: [], done: false, wall0: null, wake: null, sources: [] };
      this.sess = s;
      const { w, h } = this._size(), alpha = !!this.info.alpha;
      const push = async (f) => {
        s.q.push(f);
        while (s.q.length >= 6 && this.gen === gen) await new Promise((r) => { s.wake = r; setTimeout(r, 200); });
      };
      const fail = (e) => { if (this.gen === gen && !ctl.signal.aborted) this.dispatchEvent(Object.assign(new Event('error'), { message: String(e && e.message || e) })); };
      (async () => {
        try {
          await this._gpuWait;
          if (this.gen !== gen) return;
          if (this.gpu && !rev) {
            const step = rate > 1.5 ? Math.round(rate) : 1;
            try {
              for await (const f of this._texFrames(t0, step, ctl.signal)) { if (this.gen !== gen) return; await push(f); }
              s.done = true; return;
            } catch (e) { if (!e.gpuOff) throw e; } // не наш вариант (например DXV High Quality) — дальше через ffmpeg
          }
          if (!rev) {
            const step = rate > 1.5 ? Math.round(rate) : 1;
            let i = 0;
            for await (const f of this._frames(this._url('v', { ss: t0, w, h, fps, step, alpha: alpha ? 1 : 0 }), ctl.signal, alpha)) {
              if (this.gen !== gen) return;
              f.pts = t0 + (i++ * step) / fps; await push(f);
            }
          } else {
            // назад: кусками по секунде с конца, каждый кусок ffmpeg разворачивает фильтром reverse
            let end = t0;
            while (end > 0.0001 && this.gen === gen) {
              const st = Math.max(0, end - 1), k0 = end;
              let k = 0;
              for await (const f of this._frames(this._url('v', { ss: st, dur: k0 - st, w, h, fps, rev: 1, alpha: alpha ? 1 : 0 }), ctl.signal, alpha)) {
                if (this.gen !== gen) return;
                f.pts = k0 - (++k) / fps; await push(f);
              }
              end = st;
            }
          }
        } catch (e) { fail(e); }
        s.done = true;
      })();
      // звук: только вперёд; при скорости ffmpeg меняет темп без изменения тона
      const wantAudio = this.opt.audio !== 'none' && this.info.hasAudio && !rev && rate >= 0.25 && rate <= 4;
      if (wantAudio) {
        const actx = this.opt.actx || audioCtx(); s.actx = actx; s.audio = true;
        if (actx.state === 'suspended') actx.resume().catch(() => {});
        const g = actx.createGain(); g.gain.value = this._muted ? 0 : this._vol; s.gain = g;
        g.connect(this.opt.audioNode || actx.destination);
        if (this.opt.tap) { try { const tp = this.opt.tap(actx); if (tp) g.connect(tp); } catch { /* индикатор уровня не обязателен */ } }
        const pending = []; let next = null;
        s.flushAudio = () => { next = s.audio0; while (pending.length) sched(pending.shift()); };
        const sched = (buf) => {
          if (this.gen !== gen) return;
          const src = actx.createBufferSource(); src.buffer = buf; src.connect(g);
          const now = actx.currentTime;
          if (next < now) { const late = now - next; if (late < buf.duration) src.start(now, late); } else src.start(next);
          next += buf.duration; s.sources.push(src); if (s.sources.length > 64) s.sources.shift();
        };
        (async () => {
          try {
            const r = await fetch(this._url('a', { ss: t0, speed: rate }), { signal: ctl.signal, cache: 'no-store' });
            const rd = r.body.getReader(); const CH = 8192 * 8; let acc = new Uint8Array(CH), off = 0;
            const emit = (bytes) => {
              const n = bytes.length / 8, f32 = new Float32Array(bytes.buffer, bytes.byteOffset, n * 2);
              const b = actx.createBuffer(2, n, 48000), L = b.getChannelData(0), R = b.getChannelData(1);
              for (let i = 0; i < n; i++) { L[i] = f32[2 * i]; R[i] = f32[2 * i + 1]; }
              if (s.audio0 == null) pending.push(b); else sched(b);
            };
            for (;;) {
              const { done, value } = await rd.read();
              if (done || this.gen !== gen) break;
              let p = 0;
              while (p < value.length) { const n = Math.min(CH - off, value.length - p); acc.set(value.subarray(p, p + n), off); off += n; p += n; if (off === CH) { emit(acc); acc = new Uint8Array(CH); off = 0; } }
              // не уходим вперёд больше чем на 3 секунды
              while (s.audio0 != null && next != null && next - actx.currentTime > 3 && this.gen === gen) await sleep(200);
            }
            if (off >= 8 && this.gen === gen) emit(acc.slice(0, off - (off % 8)));
          } catch { /* звук не обязателен */ }
        })();
      }
      requestAnimationFrame(this._loop);
    }
    _loop() {
      const s = this.sess; if (!s || s.gen !== this.gen) return;
      if (s.wall0 == null && s.q.length) {
        // часы стартуют с первым кадром: никакого «бега» до готовности декодера
        s.wall0 = performance.now();
        if (s.audio) {
          if (s.actx.state === 'suspended') s.actx.resume().catch(() => {});
          s.audio0 = s.actx.currentTime + 0.03; s.flushAudio();
          // нет звуковой карты или звук не запустился — ведём по системным часам, картинка не встаёт
          const a0 = s.actx.currentTime;
          setTimeout(() => { if (this.sess === s && s.actx.currentTime - a0 < 0.1) s.audio0 = null; }, 400);
        }
      }
      if (s.wall0 != null) {
        const t = this._clock(), half = 0.5 / this.fps, q = s.q;
        let f = null;
        while (q.length && (this._rev ? q[0].pts >= t - half : q[0].pts <= t + half)) f = q.shift();
        if (f) { this._draw(f); if (s.wake) s.wake(); }
        const atEnd = this._rev ? t <= 0.0005 : t >= this.duration - half;
        if ((s.done && !q.length && (atEnd || !f && this._stalled(s))) || (atEnd && s.done)) return this._end();
      }
      requestAnimationFrame(this._loop);
    }
    _stalled(s) { s.idle = (s.idle || 0) + 1; return s.idle > 30; }
    _end() {
      this._t = this._rev ? 0 : this.duration; this._stop(); this._paused = true; this.ended = true;
      this.dispatchEvent(new Event('pause')); this.dispatchEvent(new Event('ended'));
    }
  }
  root.FFPlayer = FFPlayer;
})(window);
