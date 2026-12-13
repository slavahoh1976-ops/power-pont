// Сведения о видео и обложка — самим ffmpeg (как в VLP). Определяет кодек любого файла: HAP, DXV, ProRes, HEVC, H.264…
"use strict";
const fs = require("fs"), path = require("path"), os = require("os"), crypto = require("crypto");
const { execFile } = require("child_process");
const run = (bin, args, opts = {}) => new Promise((resolve) => execFile(bin, args, { maxBuffer: 64 * 1024 * 1024, windowsHide: true, ...opts }, (err, stdout, stderr) => resolve({ err, stdout: String(stdout || ""), stderr: String(stderr || "") })));
const CODEC_NAMES = {
  h264: "H.264", hevc: "H.265 / HEVC", prores: "Apple ProRes", hap: "HAP", dxv: "Resolume DXV", vp8: "VP8", vp9: "VP9", av1: "AV1",
  qtrle: "QuickTime Animation", png: "PNG", mjpeg: "Motion JPEG", gif: "GIF", mpeg2video: "MPEG-2", mpeg4: "MPEG-4", dnxhd: "Avid DNxHD/HR",
  cfhd: "GoPro CineForm", rawvideo: "без сжатия", ffv1: "FFV1", theora: "Theora", wmv3: "WMV9", vc1: "VC-1", wmv2: "WMV8", msmpeg4v3: "DivX 3"
};
function topSplit(str) { const out = []; let depth = 0, cur = ""; for (const ch of str) { if (ch === "(" || ch === "[") depth++; else if (ch === ")" || ch === "]") depth--; if (ch === "," && depth === 0) { out.push(cur.trim()); cur = ""; } else cur += ch; } if (cur.trim()) out.push(cur.trim()); return out; }
function parseFfInfo(t) {
  const inp = t.match(/Input #0, (.+?), from /), d = t.match(/Duration: (\d+):(\d+):([\d.]+)/);
  let v = null, a = null, inV = false;
  for (const ln of t.split(/\r?\n/)) {
    const sm = ln.match(/^\s*Stream #0:\d+.*?: (Video|Audio|Subtitle|Data|Attachment): (.*)$/);
    if (sm) {
      inV = false;
      if (sm[1] === "Video" && !v && !/\(attached pic\)/.test(sm[2])) {
        const parts = topSplit(sm[2]), c0 = parts[0] || "";
        const tag = (c0.match(/\((\w[\w ]{0,3}) \/ 0x[0-9A-Fa-f]+\)/) || [])[1] || "";
        const pixPart = parts.find((x, i) => i > 0 && /^[a-z][a-z0-9_]*(\(|$)/.test(x) && !/^\d/.test(x)) || "";
        const size = parts.map((x) => x.match(/^(\d{1,5})x(\d{1,5})/)).find(Boolean);
        const num = (re) => { const m = sm[2].match(re); if (!m) return 0; return parseFloat(m[1]) * (m[2] === "k" ? 1000 : 1); };
        v = { codec: (c0.match(/^(\w+)/) || [])[1] || "", tag: tag.trim(), pix: pixPart.replace(/\(.*$/, ""), width: size ? +size[1] : 0, height: size ? +size[2] : 0, fps: num(/([\d.]+)(k?) fps/) || num(/([\d.]+)(k?) tbr/), alphaMeta: false, rotation: 0 };
        inV = true;
      } else if (sm[1] === "Audio" && !a) a = { codec: (topSplit(sm[2])[0].match(/^(\w+)/) || [])[1] || "" };
      continue;
    }
    if (inV && v) {
      if (/^\s*alpha_mode\s*:\s*1/i.test(ln)) v.alphaMeta = true;
      const rot = ln.match(/displaymatrix: rotation of (-?[\d.]+) degrees/); if (rot) v.rotation = -Math.round(+rot[1]);
      const rt = ln.match(/^\s*rotate\s*:\s*(-?\d+)/); if (rt) v.rotation = +rt[1];
    }
  }
  return { fmt: inp ? inp[1] : "", duration: d ? (+d[1]) * 3600 + (+d[2]) * 60 + (+d[3]) : 0, v, a };
}
function dxvKind(file) {
  let fd;
  try {
    fd = fs.openSync(file, "r"); const buf = Buffer.alloc(1 << 20);
    for (let pos = 0, i = 0; i < 24; i++, pos += buf.length - 8) {
      const n = fs.readSync(fd, buf, 0, buf.length, pos); if (n <= 0) break; const b = buf.subarray(0, n);
      for (const [tag, kind] of [["6GCY", "ycg6"], ["01GY", "yg10"], ["5TXD", "dxt5"], ["1TXD", "dxt1"]]) if (b.indexOf(tag) >= 0) return kind;
      if (n < buf.length) break;
    }
  } catch (e) { /* */ } finally { if (fd) try { fs.closeSync(fd); } catch (e) { /* */ } }
  return "";
}
function ycgcoFix(alpha) {
  return "setparams=colorspace=unknown:range=tv," + (alpha
    ? "format=yuva444p,mergeplanes=0x00010203:gbrap,geq=r='clip(g(X,Y)+r(X,Y)-b(X,Y),0,255)':g='clip(g(X,Y)+b(X,Y)-128,0,255)':b='clip(g(X,Y)-r(X,Y)-b(X,Y)+256,0,255)':a='alpha(X,Y)'"
    : "format=yuv444p,mergeplanes=0x000102:gbrp,geq=r='clip(g(X,Y)+r(X,Y)-b(X,Y),0,255)':g='clip(g(X,Y)+b(X,Y)-128,0,255)':b='clip(g(X,Y)-r(X,Y)-b(X,Y)+256,0,255)'") + ",setparams=range=pc";
}
async function probe(FF, file) {
  const st = fs.statSync(file);
  const r = await run(FF, ["-hide_banner", "-i", file], { timeout: 30000 });
  const { fmt, duration, v, a } = parseFfInfo(r.stderr);
  const info = {
    path: file, name: path.basename(file), size: st.size, mtime: st.mtimeMs, container: fmt, duration,
    width: v ? v.width : 0, height: v ? v.height : 0, fps: v ? v.fps : 0,
    vcodec: v ? v.codec : "", vcodecLong: v ? (CODEC_NAMES[v.codec] || v.codec) : "", tag: v ? v.tag : "", pix: v ? v.pix : "",
    alpha: v ? /^(yuva|rgba|bgra|argb|abgr|gbrap|ya|pal8)/.test(v.pix) || /^(Hap5|HapA|HapM)$/.test(v.tag) || v.alphaMeta : false,
    rotation: v ? v.rotation : 0, hasAudio: !!a, acodec: a ? a.codec : ""
  };
  if (v && v.codec === "dxv") { const k = dxvKind(file); if (k === "ycg6") Object.assign(info, { ycgco: true, alpha: false, dxv: "HQ" }); else if (k === "yg10") Object.assign(info, { ycgco: true, alpha: true, dxv: "HQ" }); else if (k) Object.assign(info, { dxv: k === "dxt5" ? "Normal α" : "Normal", alpha: k === "dxt5" }); }
  if (/hap/.test(info.vcodec) && info.tag) info.vcodecLong = { Hap1: "HAP", Hap5: "HAP Alpha", HapY: "HAP Q", HapM: "HAP Q Alpha", HapA: "HAP Alpha-only" }[info.tag] || "HAP";
  if (info.dxv) info.vcodecLong = "Resolume DXV" + (info.dxv === "HQ" ? " HQ" : "") + (info.alpha ? " с прозрачностью" : "");
  return info;
}
async function thumbnail(FF, info) {
  const out = path.join(os.tmpdir(), "pp-thumb-" + crypto.createHash("md5").update(info.path + info.mtime).digest("hex") + ".jpg");
  if (!fs.existsSync(out)) {
    const at = info.duration > 2 ? Math.min(info.duration * 0.1, 3) : 0;
    let vf = "scale='min(1280,iw)':-2:flags=bicubic";
    if (info.ycgco) vf = ycgcoFix(!!info.alpha) + "," + vf;
    await run(FF, ["-hide_banner", "-v", "error", "-y", "-ss", String(at), "-i", info.path, "-frames:v", "1", "-vf", vf, "-q:v", "4", out], { timeout: 60000 });
    if (!fs.existsSync(out)) await run(FF, ["-hide_banner", "-v", "error", "-y", "-i", info.path, "-frames:v", "1", "-vf", vf, "-q:v", "4", out], { timeout: 60000 });
  }
  return fs.existsSync(out) ? fs.readFileSync(out) : null;
}
module.exports = { probe, thumbnail, run };
