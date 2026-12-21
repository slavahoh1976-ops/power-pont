// Кафедра — настольная программа (Electron). Внутри — та же программа, что в web/index.html.
// Оболочка добавляет то, чего нет в браузере:
//   • выходы прямо на дисплеи (окно без рамки ровно по дисплею, поверх всего — как в Resolume);
//   • выход NDI (невидимое окно зрителей, каждый кадр уходит в сеть);
//   • кликер из любой программы (на время показа PageDown/PageUp перехватывает «Кафедра»);
//   • Keynote на Mac (Keynote сам сохраняет файл в PPTX или PDF, «Кафедра» открывает результат);
//   • горячая папка, обычные окна «Сохранить» / «Выбрать папку», обновление с GitHub.
"use strict";
const { app, BrowserWindow, Menu, screen, session, shell, ipcMain, net, dialog, globalShortcut } = require("electron");
const path = require("path");
const fs = require("fs");
const os = require("os");

const APP_TITLE = "Кафедра";
/* программа переименована из Power Pont: настройки, плейлист и шрифты остаются в прежней папке */
try { app.setPath("userData", path.join(app.getPath("appData"), "Power Pont")); } catch (e) { /* */ }
const REPO = "slavahoh1976-ops/power-pont";
const INDEX = path.join(__dirname, "web", "index.html");
const PRELOAD = path.join(__dirname, "preload.js");
const ICON = path.join(__dirname, "build", "icon.png");
const MAC = process.platform === "darwin";
const { createFrameServer } = require("./ff/ffserve");
const FFP = require("./ff/probe");

/* ---------- встроенный ffmpeg: все кодеки (HAP, DXV, ProRes, HEVC, H.264, MPEG-2, DNxHD…) ---------- */
function findFfmpeg() {
  const exe = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
  const c = [process.resourcesPath && path.join(process.resourcesPath, "ffmpeg", exe), path.join(__dirname, "vendor", "ffmpeg", exe)];
  for (const p of c) { try { if (p && fs.statSync(p).isFile()) { if (process.platform !== "win32") { try { fs.accessSync(p, fs.constants.X_OK); } catch (e) { fs.chmodSync(p, 0o755); } } return p; } } catch (e) { /* нет */ } }
  return exe; // из системы (для разработки)
}
const FF = findFfmpeg();
let ffServer = null;

// видео со звуком запускаются сами (окна зрителей открываются без щелчка)
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");
/* Графика. На старых Mac (macOS до 11, Mojave и др.) Chromium через Metal рисует окно полосами и «рассыпает» текст —
   там рисуем через OpenGL. Режимы: auto · safe (OpenGL + текст и картинки процессором) · cpu (без видеокарты). ⌘⌥G / Ctrl+Alt+G — следующий режим */
const GFX_FILE = () => path.join(app.getPath("userData"), "gfx.json");
let GFX = { mode: "auto" }; try { const g = JSON.parse(fs.readFileSync(GFX_FILE(), "utf8")); GFX.mode = g.mode || (g.safe ? "safe" : "auto"); } catch (e) { /* */ }
const OLD_MAC = process.platform === "darwin" && parseInt(os.release(), 10) < 20;
if (GFX.mode === "cpu") app.disableHardwareAcceleration();
else {
  if (OLD_MAC || GFX.mode === "safe") app.commandLine.appendSwitch("use-angle", "gl");
  if (GFX.mode === "safe") { app.commandLine.appendSwitch("disable-gpu-rasterization"); app.commandLine.appendSwitch("disable-zero-copy"); app.commandLine.appendSwitch("force-gpu-mem-available-mb", "4096"); }
}
function gfxSet(mode) { GFX.mode = mode; try { fs.writeFileSync(GFX_FILE(), JSON.stringify(GFX)); } catch (e) { return false; } app.relaunch(); app.exit(0); return true; }
const GFX_NEXT = { auto: "safe", safe: "cpu", cpu: "auto" };

const FIRST = app.requestSingleInstanceLock();
if (!FIRST) app.quit();

let main = null;
const outs = new Map(); // имя окна (pp_out_… / pp_ndi) → BrowserWindow
let ndiPending = null; // настройки NDI для окна, которое сейчас откроется
const pendingOpen = []; // файлы, открытые двойным щелчком до загрузки программы

/* ---------- дисплеи ---------- */
function displaysForPage() {
  const prim = screen.getPrimaryDisplay().id;
  return screen.getAllDisplays().map((d, i) => ({
    id: String(d.id), label: d.label || "Дисплей " + (i + 1),
    left: d.bounds.x, top: d.bounds.y, width: d.bounds.width, height: d.bounds.height,
    availLeft: d.workArea.x, availTop: d.workArea.y, availWidth: d.workArea.width, availHeight: d.workArea.height,
    devicePixelRatio: d.scaleFactor || 1, isPrimary: d.id === prim, isInternal: !!d.internal, hz: d.displayFrequency || 0
  }));
}
function sendDisplays() { if (main && !main.isDestroyed()) main.webContents.send("pp-displays", displaysForPage()); }
function displayAt(b) { return screen.getAllDisplays().find((d) => d.bounds.x === b.x && d.bounds.y === b.y && d.bounds.width === b.width && d.bounds.height === b.height) || null; }
const onDisp = new Map();
function placeOut(win, b) {
  if (!win || win.isDestroyed()) return;
  const d = displayAt(b) || screen.getDisplayMatching(b);
  if (win.isFullScreen()) win.setFullScreen(false);
  win.setAlwaysOnTop(true, "screen-saver");
  if (MAC) win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.setBounds(d.bounds, false);
  onDisp.set(win, d.id);
  if (!win.isVisible()) win.showInactive();
  setTimeout(() => { if (!win.isDestroyed()) win.setBounds(d.bounds, false); }, 150);
}
function hideLost() {
  const ids = new Set(screen.getAllDisplays().map((d) => d.id));
  for (const [win, id] of onDisp) { if (win.isDestroyed()) { onDisp.delete(win); continue; } if (!ids.has(id)) { win.hide(); onDisp.delete(win); } }
}
function identify() {
  const prim = screen.getPrimaryDisplay().id;
  screen.getAllDisplays().forEach((d, i) => {
    const w = new BrowserWindow({ ...d.bounds, frame: false, transparent: true, alwaysOnTop: true, skipTaskbar: true, focusable: false, hasShadow: false, resizable: false, show: false, enableLargerThanScreen: true });
    w.setAlwaysOnTop(true, "screen-saver"); w.setIgnoreMouseEvents(true);
    const sub = (d.label || "Дисплей") + " · " + Math.round(d.bounds.width * d.scaleFactor) + "×" + Math.round(d.bounds.height * d.scaleFactor) + (d.id === prim ? " · здесь программа" : "");
    const html = '<html><body style="margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.35);font-family:system-ui,sans-serif"><div style="text-align:center;color:#fff;text-shadow:0 0 30px #000"><div style="font-size:38vh;font-weight:900;line-height:1">' + (i + 1) + '</div><div style="font-size:4vh;font-weight:700;background:#ff5a36;padding:.4em .9em;border-radius:.6em;display:inline-block">' + sub.replace(/</g, "&lt;") + "</div></div></body></html>";
    w.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html));
    w.once("ready-to-show", () => { w.setBounds(d.bounds, false); w.showInactive(); });
    setTimeout(() => { if (!w.isDestroyed()) w.close(); }, 3000);
  });
}

/* ---------- NDI ---------- */
let ndiLib = null, ndiErr = "";
function loadNdi() {
  if (ndiLib || ndiErr) return ndiLib;
  try { ndiLib = require("@stagetimerio/grandiose"); } catch (e) { ndiErr = String(e && e.message || e); }
  return ndiLib;
}
const ndi = { win: null, sender: null, timer: null, frame: null, busy: false, cfg: null, frames: 0, err: "" };
async function stopNdi() {
  clearInterval(ndi.timer); ndi.timer = null; ndi.frame = null; ndi.win = null;
  const s = ndi.sender; ndi.sender = null; ndi.cfg = null;
  if (s) { try { await s.destroy(); } catch (e) { /* уже закрыт */ } }
}
async function startNdi(win, cfg) {
  await stopNdi();
  ndi.frames = 0; ndi.err = ""; ndi.dumped = false;
  const lib = loadNdi();
  if (!lib) { ndi.err = "модуль NDI не загрузился: " + ndiErr; return; }
  ndi.cfg = cfg; ndi.win = win;
  try { ndi.sender = await lib.send({ name: cfg.name, clockVideo: false, clockAudio: false }); }
  catch (e) { ndi.err = "NDI не запустился: " + (e && e.message || e); return; }
  win.webContents.setAudioMuted(true);
  win.webContents.setFrameRate(Math.min(60, Math.max(1, cfg.fps)));
  const onFrame = (image) => {
    if (win.isDestroyed()) return;
    const sz = image.getSize(); if (!sz.width || !sz.height) return;
    let img = image; if (sz.width !== cfg.w || sz.height !== cfg.h) img = image.resize({ width: cfg.w, height: cfg.h, quality: "good" });
    ndi.frame = { w: cfg.w, h: cfg.h, buf: img.toBitmap() };
    if (process.env.PP_NDI_DUMP && ndi.frames > 60 && !ndi.dumped) { ndi.dumped = true; try { fs.writeFileSync(process.env.PP_NDI_DUMP, img.toPNG()); } catch (e) { /* */ } }
  };
  if (win.webContents.isOffscreen()) win.webContents.on("paint", (e, dirty, image) => onFrame(image));
  else {
    // скрытое окно зрителей продолжает рисоваться, как при записи экрана, — каждый кадр забираем
    try { win.webContents.incrementCapturerCount({ width: cfg.w, height: cfg.h }, true, true); } catch (e) { /* старый Electron */ }
    win.webContents.beginFrameSubscription(false, (image) => onFrame(image));
    win.once("closed", () => { /* подписка закрывается вместе с окном */ });
  }
  const N = Math.round(cfg.fps * 1000), D = 1000;
  // ровный поток кадров: приёмники NDI это любят, даже когда картинка стоит
  ndi.timer = setInterval(async () => {
    const f = ndi.frame; if (!f || ndi.busy || !ndi.sender) return;
    ndi.busy = true;
    try {
      await ndi.sender.video({ xres: f.w, yres: f.h, frameRateN: N, frameRateD: D, fourCC: lib.FOURCC_BGRA, pictureAspectRatio: f.w / f.h,
        frameFormatType: lib.FORMAT_TYPE_PROGRESSIVE, lineStrideBytes: f.w * 4, data: f.buf });
      ndi.frames++;
    } catch (e) { ndi.err = String(e && e.message || e); }
    ndi.busy = false;
  }, Math.round(1000 / cfg.fps));
  win.webContents.invalidate();
}
function ndiStats() {
  if (!ndi.cfg) return { on: false, err: ndi.err };
  let conn = -1; try { if (ndi.sender && ndi.sender.connections) conn = ndi.sender.connections(); } catch (e) { /* нет */ }
  return { on: true, name: ndi.cfg.name, w: ndi.cfg.w, h: ndi.cfg.h, fps: ndi.cfg.fps, frames: ndi.frames, conn, err: ndi.err };
}

/* ---------- главное окно и окна выходов ---------- */
function fitZoom(win) {
  if (!win || win.isDestroyed()) return;
  const w = screen.getDisplayMatching(win.getBounds()).workArea.width;
  let z = 1; if (w < 1280) z = Math.max(0.75, w / 1280); else if (w > 2400) z = Math.min(1.6, w / 1920);
  z = Math.round(z * 20) / 20;
  if (Math.abs(win.webContents.getZoomFactor() - z) > 0.001) win.webContents.setZoomFactor(z);
}
function parseFeatures(s) { const f = {}; String(s || "").split(",").forEach((kv) => { const i = kv.indexOf("="); const k = (i < 0 ? kv : kv.slice(0, i)).trim(); if (k) f[k] = i < 0 ? true : kv.slice(i + 1).trim(); }); return f; }
function createMain() {
  const wa = screen.getPrimaryDisplay().workArea;
  main = new BrowserWindow({
    x: wa.x, y: wa.y, width: Math.min(wa.width, 1600), height: Math.min(wa.height, 1000), minWidth: Math.min(900, wa.width), minHeight: Math.min(560, wa.height),
    backgroundColor: "#f3f0eb", title: APP_TITLE, icon: ICON, show: false,
    webPreferences: { preload: PRELOAD, contextIsolation: false, nodeIntegration: false, sandbox: false, spellcheck: false, backgroundThrottling: false }
  });
  main.once("ready-to-show", () => { main.maximize(); fitZoom(main); main.show(); });
  main.on("moved", () => fitZoom(main));
  main.webContents.on("did-finish-load", () => { fitZoom(main); if (pendingOpen.length) { main.webContents.send("pp-open-files", pendingOpen.splice(0)); } });
  main.on("page-title-updated", (e) => { e.preventDefault(); main.setTitle(APP_TITLE); });

  main.webContents.setWindowOpenHandler(({ url, frameName, features }) => {
    if (/^https?:/i.test(url)) { shell.openExternal(url); return { action: "deny" }; }
    const name = String(frameName || ""), f = parseFeatures(features);
    const web = { backgroundThrottling: false, spellcheck: false };
    if (name === "pp_ndi") {
      const w = Math.max(16, +f.width || 1920), h = Math.max(16, +f.height || 1080), sf = screen.getPrimaryDisplay().scaleFactor || 1;
      let nm = "Кафедра"; try { nm = decodeURIComponent(f.ndiname || "") || nm; } catch (e) { /* как есть */ }
      ndiPending = { name: nm, w, h, fps: Math.max(1, Math.min(60, +f.ndifps || 30)) };
      return { action: "allow", overrideBrowserWindowOptions: { show: false, frame: false, useContentSize: true, enableLargerThanScreen: true, width: Math.round(w / sf), height: Math.round(h / sf),
        backgroundColor: "#000000", skipTaskbar: true, title: "NDI — " + APP_TITLE, webPreferences: { ...web, offscreen: true } } };
    }
    if (name.startsWith("pp_out_") && name !== "pp_out_aud") {
      // на дисплей: без рамки, скрыто — покажет placeOut ровно по дисплею
      return { action: "allow", overrideBrowserWindowOptions: { x: +f.left || 0, y: +f.top || 0, width: +f.width || 960, height: +f.height || 540, show: false, frame: false, resizable: false, movable: false,
        minimizable: false, maximizable: false, fullscreenable: false, skipTaskbar: true, focusable: false, hasShadow: false, enableLargerThanScreen: true, alwaysOnTop: true,
        backgroundColor: "#000000", title: "Выход — " + APP_TITLE, webPreferences: web } };
    }
    if (name === "pp_out_aud") {
      // экрана для зрителей нет — обычное окно, его можно перетащить на проектор
      return { action: "allow", overrideBrowserWindowOptions: { width: +f.width || 1024, height: +f.height || 600, frame: true, autoHideMenuBar: true, backgroundColor: "#000000", icon: ICON, title: "Зрители — " + APP_TITLE, webPreferences: web } };
    }
    return { action: "deny" };
  });
  main.webContents.on("did-create-window", (win, d) => {
    const name = d.frameName; outs.set(name, win);
    win.setMenuBarVisibility(false);
    win.on("closed", () => { if (outs.get(name) === win) outs.delete(name); onDisp.delete(win); if (ndi.win === win) stopNdi(); });
    if (name === "pp_ndi") {
      startNdi(win, ndiPending || { name: "Кафедра", w: 1920, h: 1080, fps: 30 }); ndiPending = null;
    }
    // окно выхода не забирает фокус: первое же нажатие в программе срабатывает сразу
    if (name.startsWith("pp_out_") && name !== "pp_out_aud") { const back = () => { if (main && !main.isDestroyed() && !main.isFocused()) main.focus(); }; setTimeout(back, 60); setTimeout(back, 400); win.on("focus", () => setTimeout(back, 0)); }
  });
  main.on("closed", () => { for (const w of outs.values()) try { if (!w.isDestroyed()) w.close(); } catch (e) { /* закрыто */ } main = null; app.quit(); });
  main.loadFile(INDEX);
  // ⌘⌥G / Ctrl+Alt+G — следующий режим графики (работает, даже если окно «рассыпалось»)
  main.webContents.on("before-input-event", (e, i) => { if (i.type === "keyDown" && i.alt && (i.meta || i.control) && i.code === "KeyG") { e.preventDefault(); gfxSet(GFX_NEXT[GFX.mode] || "safe"); } });
  if (process.env.PP_SELFTEST) selftest(process.env.PP_SELFTEST);
}

/* ---------- кликер из любой программы ---------- */
let clickKeys = [];
function setClicker(on, o) {
  for (const k of clickKeys) try { globalShortcut.unregister(k); } catch (e) { /* */ }
  clickKeys = [];
  if (!on) return { on: false, keys: [] };
  const map = { PageDown: "next", PageUp: "prev" };
  if (o && o.arrows) { map.Right = "next"; map.Left = "prev"; }
  for (const k in map) {
    try { if (globalShortcut.register(k, () => { if (main && !main.isDestroyed()) main.webContents.send("pp-key", map[k]); })) clickKeys.push(k); } catch (e) { /* занято */ }
  }
  return { on: true, keys: clickKeys.slice() };
}
ipcMain.handle("pp-clicker", (e, on, o) => setClicker(!!on, o || {}));

/* ---------- Keynote (Mac) ---------- */
const KEY_SCPT = `on run argv
  set inF to POSIX file (item 1 of argv)
  set outF to POSIX file (item 2 of argv)
  set was to application "Keynote" is running
  tell application "Keynote"
    set d to open inF
    if (item 3 of argv) is "pdf" then
      export d to outF as PDF
    else
      export d to outF as Microsoft PowerPoint
    end if
    close d saving no
    if not was then quit
  end tell
end run`;
ipcMain.handle("pp-keynote", async (e, file, as) => {
  if (!MAC) throw new Error("файлы Keynote открываются в версии для Mac");
  if (!file || !fs.existsSync(file)) throw new Error("файл не найден");
  const { execFile } = require("child_process");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-key-"));
  const kind = as === "pdf" ? "pdf" : "pptx";
  const out = path.join(dir, "keynote." + kind), scpt = path.join(dir, "export.applescript");
  fs.writeFileSync(scpt, KEY_SCPT);
  try {
    await new Promise((res, rej) => execFile("/usr/bin/osascript", [scpt, file, out, kind], { timeout: 300000 }, (err, so, se) => {
      if (!err) return res();
      const m = String(se || err.message);
      if (/-1743|not allowed|не разреш/i.test(m)) return rej(new Error("нет разрешения управлять Keynote. Откройте «Системные настройки → Защита и безопасность → Конфиденциальность → Автоматизация» и включите Keynote для Кафедра"));
      if (/-1728|-10814|can.t get application|Application isn.t running|не удается найти/i.test(m)) return rej(new Error("Keynote не установлен на этом Mac — установите его из App Store (бесплатно)"));
      rej(new Error("Keynote не смог сохранить файл: " + m.trim().slice(0, 300)));
    }));
    if (!fs.existsSync(out)) throw new Error("Keynote не сохранил файл");
    return { kind, data: fs.readFileSync(out) };
  } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (x) { /* */ } }
});

/* ---------- горячая папка ---------- */
const HOT_OK = /\.(pptx|pdf|key|pont|mp4|m4v|mov|webm|mp3|wav|m4a|aac|png|jpe?g|gif|webp)$/i;
const hot = { dir: null, w: null, seen: new Map(), timers: new Map() };
function hotStop() { if (hot.w) try { hot.w.close(); } catch (e) { /* */ } hot.w = null; hot.dir = null; for (const t of hot.timers.values()) clearTimeout(t); hot.timers.clear(); }
function hotCheck(p, lastSize, tries) {
  let st; try { st = fs.statSync(p); } catch (e) { hot.timers.delete(p); return; }
  if (!st.isFile()) { hot.timers.delete(p); return; }
  // ждём, пока файл докопируется: размер не меняется две проверки подряд
  if (st.size !== lastSize || st.size === 0) { if (tries < 600) hot.timers.set(p, setTimeout(() => hotCheck(p, st.size, tries + 1), 700)); return; }
  hot.timers.delete(p);
  const sig = st.size + ":" + st.mtimeMs;
  if (hot.seen.get(p) === sig) return;
  hot.seen.set(p, sig);
  if (main && !main.isDestroyed()) main.webContents.send("pp-hot", p);
}
function hotStart(dir) {
  hotStop();
  if (!dir || !fs.existsSync(dir)) return false;
  hot.dir = dir;
  for (const n of fs.readdirSync(dir)) { try { const st = fs.statSync(path.join(dir, n)); hot.seen.set(path.join(dir, n), st.size + ":" + st.mtimeMs); } catch (e) { /* */ } }
  hot.w = fs.watch(dir, (ev, name) => {
    if (!name) return; const n = String(name);
    if (n.startsWith(".") || n.startsWith("~$") || !HOT_OK.test(n)) return;
    const p = path.join(dir, n);
    if (hot.timers.has(p)) return;
    hot.timers.set(p, setTimeout(() => hotCheck(p, -1, 0), 700));
  });
  return true;
}
ipcMain.handle("pp-watch", (e, dir) => hotStart(dir || null));
ipcMain.handle("pp-pick-folder", async () => { const r = await dialog.showOpenDialog(main, { title: "Горячая папка", properties: ["openDirectory", "createDirectory"] }); return r.canceled ? null : r.filePaths[0]; });
const MIME = { pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation", pdf: "application/pdf", mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", webm: "video/webm", mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4", aac: "audio/aac", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
ipcMain.handle("pp-read", async (e, p) => { const ext = path.extname(p).slice(1).toLowerCase(); return { name: path.basename(p), type: MIME[ext] || "", path: p, data: await fs.promises.readFile(p) }; });

/* ---------- сохранение файлов ---------- */
ipcMain.handle("pp-save", async (e, name, ext, data) => {
  const F = { pptx: ["Презентация PowerPoint", ["pptx"]], pdf: ["PDF", ["pdf"]], png: ["Картинка PNG", ["png"]], pont: ["Плейлист Кафедры", ["pont"]] }[ext];
  const r = await dialog.showSaveDialog(main, { title: "Сохранить", defaultPath: path.join(app.getPath("documents"), String(name || "file")), filters: F ? [{ name: F[0], extensions: F[1] }] : [] });
  if (r.canceled || !r.filePath) return null;
  await fs.promises.writeFile(r.filePath, Buffer.from(data));
  return r.filePath;
});

/* ---------- обновление (как в «Генераторе масок» и VLP) ---------- */
const updateKind = () => (MAC ? "mac-" + process.arch : process.env.PORTABLE_EXECUTABLE_DIR ? "portable" : "setup");
ipcMain.handle("pp-update-kind", () => updateKind());
function dlNode(url, tmp, onProg, hops) {
  const https = require("https");
  return new Promise((res, rej) => {
    const rq = https.get(url, { headers: { "User-Agent": "Kafedra/" + app.getVersion(), Accept: "application/octet-stream" }, timeout: 30000 }, (r) => {
      if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) { r.resume(); if ((hops || 0) > 6) return rej(new Error("слишком много переадресаций")); return dlNode(new URL(r.headers.location, url).toString(), tmp, onProg, (hops || 0) + 1).then(res, rej); }
      if (r.statusCode !== 200) { r.resume(); return rej(new Error("ответ сервера " + r.statusCode)); }
      const total = +r.headers["content-length"] || 0, out = fs.createWriteStream(tmp); let got = 0, last = 0;
      r.on("data", (d) => { got += d.length; const now = Date.now(); if (onProg && now - last > 200) { last = now; onProg(total ? got / total : -1); } });
      r.on("error", rej); out.on("error", rej);
      out.on("finish", () => (total && got !== total ? rej(new Error("файл скачался не целиком")) : res(got)));
      r.pipe(out);
    });
    rq.on("timeout", () => rq.destroy(new Error("нет ответа от сервера"))); rq.on("error", rej);
  });
}
async function dlElectron(url, tmp, onProg) {
  const r = await net.fetch(url, { redirect: "follow", credentials: "omit", headers: { "User-Agent": "Kafedra/" + app.getVersion() } });
  if (!r.ok) throw new Error("ответ сервера " + r.status);
  const total = +r.headers.get("content-length") || 0, out = fs.createWriteStream(tmp), rd = r.body.getReader(); let got = 0, last = 0;
  for (;;) { const { done, value } = await rd.read(); if (done) break; if (!out.write(Buffer.from(value))) await new Promise((res) => out.once("drain", res)); got += value.length; const now = Date.now(); if (onProg && now - last > 200) { last = now; onProg(total ? got / total : -1); } }
  await new Promise((res, rej) => out.end((e) => (e ? rej(e) : res())));
  if (total && got !== total) throw new Error("файл скачался не целиком");
}
async function download(url, dest, onProg) {
  const tmp = dest + ".part"; let e1 = null;
  try { await dlNode(url, tmp, onProg); }
  catch (e) { e1 = e; try { await dlElectron(url, tmp, onProg); } catch (e2) { try { fs.unlinkSync(tmp); } catch (x) { /* */ } throw new Error("не скачалось: " + (e1.message || e1) + "; вторая попытка: " + (e2.message || e2)); } }
  fs.renameSync(tmp, dest); if (onProg) onProg(1); return dest;
}
function sha256File(f) { return new Promise((res, rej) => { const h = require("crypto").createHash("sha256"), s = fs.createReadStream(f); s.on("data", (d) => h.update(d)); s.on("end", () => res(h.digest("hex"))); s.on("error", rej); }); }
async function checkSha(f, want) { if (!/^[0-9a-f]{64}$/i.test(want || "")) return; if ((await sha256File(f)).toLowerCase() !== want.toLowerCase()) { try { fs.unlinkSync(f); } catch (x) { /* */ } throw new Error("файл повреждён при скачивании — попробуйте ещё раз"); } }
async function macInstallZip(zip) {
  const { execFile, spawn } = require("child_process");
  const run = (cmd, args) => new Promise((res, rej) => execFile(cmd, args, (err, so, se) => (err ? rej(new Error(String(se || err.message).trim())) : res(so))));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-upd-"));
  await run("/usr/bin/ditto", ["-x", "-k", zip, dir]);
  const neu = fs.readdirSync(dir).filter((n) => n.endsWith(".app")).map((n) => path.join(dir, n))[0];
  if (!neu) throw new Error("в архиве нет программы");
  const cur = path.resolve(app.getPath("exe"), "..", "..", "..");
  let ok = /\.app$/.test(cur) && !cur.startsWith("/Volumes/");
  try { fs.accessSync(path.dirname(cur), fs.constants.W_OK); fs.accessSync(cur, fs.constants.W_OK); } catch (x) { ok = false; }
  if (!ok) { shell.showItemInFolder(neu); return "mac-manual"; }
  const q = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
  const dst = path.join(path.dirname(cur), path.basename(neu)); // новое имя программы (после переименования — «Кафедра.app»)
  const sh = path.join(dir, "install.sh");
  fs.writeFileSync(sh, ["#!/bin/sh", "while kill -0 " + process.pid + " 2>/dev/null; do sleep 0.3; done", "rm -rf " + q(cur + ".old"),
    "mv " + q(cur) + " " + q(cur + ".old") + " && /usr/bin/ditto " + q(neu) + " " + q(dst) + " && rm -rf " + q(cur + ".old") + " || { rm -rf " + q(dst) + "; mv " + q(cur + ".old") + " " + q(cur) + "; }",
    "/usr/bin/xattr -dr com.apple.quarantine " + q(dst) + " 2>/dev/null", "/usr/bin/open " + q(dst) + " || /usr/bin/open " + q(cur), "rm -rf " + q(dir)].join("\n") + "\n", { mode: 0o755 });
  spawn("/bin/sh", [sh], { detached: true, stdio: "ignore" }).unref();
  setTimeout(() => app.quit(), 400);
  return "mac";
}
ipcMain.handle("pp-update", async (e, u) => {
  const { spawn } = require("child_process");
  const name = String(u && u.name || "").replace(/[\\/:*?"<>|]/g, "_"), url = String(u && u.url || "");
  if (!new RegExp("^https://github\\.com/" + REPO.replace("/", "\\/") + "/releases/download/").test(url) || !name) throw new Error("неверная ссылка обновления");
  const prog = (p) => { try { e.sender.send("pp-update-progress", p); } catch (x) { /* */ } };
  const kind = updateKind();
  if (MAC) {
    if (/\.zip$/i.test(name)) { const f = await download(url, path.join(os.tmpdir(), name), prog); await checkSha(f, u.sha256); return macInstallZip(f); }
    const f = await download(url, path.join(app.getPath("downloads"), name), prog); await checkSha(f, u.sha256); await shell.openPath(f); return "mac-dmg";
  }
  if (kind === "portable") { const f = await download(url, path.join(process.env.PORTABLE_EXECUTABLE_DIR, name), prog); await checkSha(f, u.sha256); spawn(f, [], { detached: true, stdio: "ignore" }).unref(); setTimeout(() => app.quit(), 500); return "portable"; }
  const f = await download(url, path.join(os.tmpdir(), name), prog); await checkSha(f, u.sha256);
  spawn(f, ["/S", "--updated", "--force-run"], { detached: true, stdio: "ignore" }).unref(); setTimeout(() => app.quit(), 500); return "setup";
});

/* ---------- прочее ---------- */
ipcMain.on("pp-place", (e, name, b) => placeOut(outs.get(name), b));
ipcMain.on("pp-identify", () => identify());
ipcMain.handle("pp-displays", () => displaysForPage());
ipcMain.on("pp-ndi-caps", (e) => { loadNdi(); e.returnValue = { ok: !!ndiLib, err: ndiErr }; });
ipcMain.on("pp-ff", (e) => { e.returnValue = ffServer ? { ok: true, port: ffServer.port, token: ffServer.token, ffmpeg: FF } : { ok: false }; });
ipcMain.on("pp-version", (e) => { e.returnValue = app.getVersion(); });
/* Как PowerPoint: при запуске показа включаем второй экран в режиме «Расширить» (Win+P → Расширить).
   Если экран всего один — команда ничего не меняет. Ждём, пока система добавит экран (до 6 с). */
/* ---------- пульт с телефона по Wi-Fi: страница + состояние + команды; адрес с секретным ключом ---------- */
const RM = { srv: null, port: 0, tok: "", sess: null, dev: "", at: 0, state: { on: false }, img: null, imgAt: 0, imgVer: null, outName: null };
/* одноразовая ссылка: новый ключ при каждом включении и по кнопке «Новая ссылка»; первый открывший телефон получает пропуск (cookie), остальным — отказ */
function remoteNewKey() { RM.tok = require("crypto").randomBytes(12).toString("hex"); RM.sess = null; RM.dev = ""; RM.at = 0; }
function lanIPs() { const r = []; for (const [n, a] of Object.entries(require("os").networkInterfaces())) for (const i of a || []) if (i.family === "IPv4" && !i.internal && !/^169\.254\./.test(i.address)) r.push({ ip: i.address, nic: n }); r.sort((a, b) => (/^192\.168\./.test(b.ip) - /^192\.168\./.test(a.ip)) || (/wi-?fi|wlan|беспровод/i.test(b.nic) - /wi-?fi|wlan|беспровод/i.test(a.nic))); return r; }
async function remoteSlide() {
  const now = Date.now(); if (RM.img && RM.imgVer === RM.state.ver && now - RM.imgAt < 2000) return RM.img;
  let w = RM.state.aud && outs.get(RM.state.aud); if (!w || w.isDestroyed()) w = main; if (!w || w.isDestroyed()) return null;
  try { let im = await w.webContents.capturePage(); const sz = im.getSize(); if (sz.width > 960) im = im.resize({ width: 960 }); RM.img = im.toJPEG(70); RM.imgAt = now; RM.imgVer = RM.state.ver; return RM.img; } catch (e) { return RM.img; }
}
function remoteStart() {
  if (RM.srv) return Promise.resolve(true);
  if (!RM.tok) remoteNewKey();
  const page = fs.readFileSync(path.join(__dirname, "remote", "remote.html"));
  RM.srv = require("http").createServer(async (req, res) => {
    const u = new URL(req.url, "http://x"); const pre = "/r/" + RM.tok;
    if (!u.pathname.startsWith(pre)) { res.writeHead(404); return res.end("Кафедра: неверный адрес пульта — отсканируйте QR-код заново"); }
    const sub = u.pathname.slice(pre.length) || "/";
    res.setHeader("Cache-Control", "no-store");
    const ck = (String(req.headers.cookie || "").match(/pps=([a-f0-9]+)/) || [])[1];
    if (sub === "/") {
      if (!RM.sess) { RM.sess = require("crypto").randomBytes(16).toString("hex"); RM.dev = String(req.headers["user-agent"] || "").replace(/.*\((.*?)\).*/, "$1").slice(0, 60); RM.at = Date.now(); res.setHeader("Set-Cookie", `pps=${RM.sess}; Path=/r/${RM.tok}; HttpOnly; SameSite=Strict`); if (main && !main.isDestroyed()) main.webContents.send("pp-remote-conn", { on: true, dev: RM.dev }); }
      else if (ck !== RM.sess) { res.writeHead(403, { "Content-Type": "text/html; charset=utf-8" }); return res.end("<meta name=viewport content='width=device-width'><body style='background:#0e1016;color:#ddd;font:18px sans-serif;padding:30px;text-align:center'>Пульт уже подключён к другому телефону.<br><br>Чтобы управлять с этого телефона, нажмите в «Кафедре» «Новая ссылка» и отсканируйте новый QR-код.</body>"); }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); return res.end(page);
    }
    if (!RM.sess || ck !== RM.sess) { res.writeHead(403); return res.end("forbidden"); }
    if (sub === "/state") { res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" }); return res.end(JSON.stringify(RM.state)); }
    if (sub === "/slide.jpg") { const b = await remoteSlide(); if (!b) { res.writeHead(204); return res.end(); } res.writeHead(200, { "Content-Type": "image/jpeg" }); return res.end(b); }
    if (sub === "/cmd" && req.method === "POST") { let body = ""; req.on("data", (d) => { body += d; if (body.length > 4000) req.destroy(); }); req.on("end", () => { try { const c = JSON.parse(body || "{}"); if (main && !main.isDestroyed()) main.webContents.send("pp-remote-cmd", { c: String(c.c || ""), v: c.v == null ? "" : String(c.v).slice(0, 200) }); } catch (e) {} res.writeHead(200); res.end("ok"); }); return; }
    res.writeHead(404); res.end();
  });
  return new Promise((ok) => {
    let p = 8790; const tryL = () => { RM.srv.once("error", () => { if (++p > 8810) { RM.srv = null; return ok(false); } tryL(); }); RM.srv.listen(p, "0.0.0.0", () => { RM.port = p; ok(true); }); }; tryL();
  });
}
function remoteStop() { if (RM.srv) { try { RM.srv.close(); } catch (e) {} RM.srv = null; } }
ipcMain.handle("pp-remote", async (e, on, fresh) => {
  if (!on) { remoteStop(); RM.tok = ""; RM.sess = null; return { ok: true, on: false }; }
  if (fresh || !RM.srv) { remoteNewKey(); if (main && !main.isDestroyed()) main.webContents.send("pp-remote-conn", { on: false }); }
  const ok = await remoteStart(); if (!ok) return { ok: false, err: "не удалось открыть порт 8790–8810" };
  const urls = lanIPs().map((i) => ({ url: `http://${i.ip}:${RM.port}/r/${RM.tok}/`, nic: i.nic }));
  let qr = ""; try { if (urls[0]) qr = await require("qrcode").toString(urls[0].url, { type: "svg", margin: 1, errorCorrectionLevel: "M" }); } catch (x) {}
  return { ok: true, on: true, urls, qr, conn: !!RM.sess, dev: RM.dev };
});
ipcMain.handle("pp-remote-qr", async (e, url) => { try { return await require("qrcode").toString(url, { type: "svg", margin: 1 }); } catch (x) { return ""; } });
ipcMain.on("pp-remote-state", (e, st) => { RM.state = st || { on: false }; });

/* «Точно как в PowerPoint»: если PowerPoint установлен, он сам рисует слайды картинками.
   Windows — через COM (PowerShell), Mac — через AppleScript. Возвращает список PNG по порядку слайдов. */
function officeHas() {
  try {
    if (process.platform === "win32") { const r = require("child_process").spawnSync("reg", ["query", "HKCR\\PowerPoint.Application\\CLSID"], { windowsHide: true, timeout: 5000 }); return r.status === 0; }
    if (process.platform === "darwin") return fs.existsSync("/Applications/Microsoft PowerPoint.app");
  } catch (e) {}
  return false;
}
ipcMain.on("pp-office-has", (e) => { e.returnValue = officeHas(); });
/* шрифты, установленные в системе: читаем папки шрифтов и имена семейств из самих файлов (таблица name) */
let SYSFONTS = null;
function fontDirs() {
  const h = os.homedir(), d = [];
  if (process.platform === "win32") { d.push(path.join(process.env.WINDIR || "C:\\Windows", "Fonts")); if (process.env.LOCALAPPDATA) d.push(path.join(process.env.LOCALAPPDATA, "Microsoft", "Windows", "Fonts")); }
  else if (process.platform === "darwin") d.push("/System/Library/Fonts", "/System/Library/Fonts/Supplemental", "/Library/Fonts", path.join(h, "Library/Fonts"), "/Applications/Microsoft PowerPoint.app/Contents/Resources/DFonts");
  else d.push("/usr/share/fonts", "/usr/local/share/fonts", path.join(h, ".fonts"), path.join(h, ".local/share/fonts"));
  return d;
}
function sfntFamilies(file) {
  const out = new Set(); let fd;
  try {
    fd = fs.openSync(file, "r"); const rd = (pos, len) => { const b = Buffer.alloc(len); const n = fs.readSync(fd, b, 0, len, pos); return b.subarray(0, n); };
    const head = rd(0, 12); if (head.length < 12) return out;
    let offs = [0]; if (head.readUInt32BE(0) === 0x74746366) { const n = Math.min(head.readUInt32BE(8), 32); const t = rd(12, n * 4); offs = []; for (let i = 0; i < n; i++) offs.push(t.readUInt32BE(i * 4)); }
    for (const off of offs) {
      const h = rd(off, 12); const nt = h.readUInt16BE(4); const dir = rd(off + 12, nt * 16); let no = 0, nl = 0;
      for (let i = 0; i < nt; i++) if (dir.readUInt32BE(i * 16) === 0x6e616d65) { no = dir.readUInt32BE(i * 16 + 8); nl = dir.readUInt32BE(i * 16 + 12); }
      if (!no || nl > 2e6) continue; const nb = rd(no, nl); const cnt = nb.readUInt16BE(2), so = nb.readUInt16BE(4); const got = {};
      for (let i = 0; i < cnt; i++) { const r = 6 + i * 12; const pid = nb.readUInt16BE(r), lid = nb.readUInt16BE(r + 4), id = nb.readUInt16BE(r + 6), len = nb.readUInt16BE(r + 8), o = nb.readUInt16BE(r + 10);
        if (id !== 1 && id !== 16) continue; let t = "";
        if (pid === 3 || pid === 0) { for (let j = 0; j + 1 < len; j += 2) t += String.fromCharCode(nb.readUInt16BE(so + o + j)); } else if (pid === 1) t = nb.toString("latin1", so + o, so + o + len); else continue;
        const pr = (pid === 3 && (lid === 0x409 || lid === 0x419)) ? 2 : 1; if (t && (!got[id] || pr > got[id].p)) got[id] = { t, p: pr }; }
      const f = (got[16] || got[1] || {}).t; if (f && !/^\./.test(f)) out.add(f.trim());
    }
  } catch (e) { /* битый файл — пропускаем */ } finally { try { if (fd) fs.closeSync(fd); } catch (e) { /* */ } }
  return out;
}
function systemFonts() {
  if (SYSFONTS) return SYSFONTS;
  const fams = new Set(); let files = 0;
  const walk = (d, depth) => { let ls; try { ls = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    for (const e of ls) { const f = path.join(d, e.name); if (e.isDirectory()) { if (depth < 3) walk(f, depth + 1); } else if (/\.(ttf|otf|ttc|otc)$/i.test(e.name) && files < 6000) { files++; for (const x of sfntFamilies(f)) fams.add(x); } } };
  for (const d of fontDirs()) walk(d, 0);
  SYSFONTS = [...fams].sort((a, b) => a.localeCompare(b, "ru")); return SYSFONTS;
}
ipcMain.handle("pp-gfx", async (e, mode) => { if (mode === undefined) return { mode: GFX.mode, oldMac: OLD_MAC }; return { ok: gfxSet(mode === true ? "safe" : mode === false ? "auto" : String(mode)) }; });
ipcMain.handle("pp-sysfonts", async () => { try { return systemFonts(); } catch (e) { return []; } });
ipcMain.handle("pp-office-render", async (e, src, width, live) => {
  if (!src || !fs.existsSync(src)) return { ok: false, err: "нет файла" };
  const W = Math.max(960, Math.min(3840, width || 2560));
  const out = path.join(app.getPath("temp"), "pp-office-" + Date.now() + "-" + Math.round(Math.random() * 1e6)); fs.mkdirSync(out, { recursive: true });
  const cp = require("child_process");
  const run = (exe, args, t) => new Promise((res) => { cp.execFile(exe, args, { windowsHide: true, timeout: t || 300000, maxBuffer: 1 << 20 }, (err, so, se) => res({ err: err && String(err.message || err), out: String(so || ""), se: String(se || "") })); });
  if (process.platform === "win32") {
    const ps1 = path.join(out, "render.ps1");
    fs.writeFileSync(ps1, "\ufeff" + [
      "$ErrorActionPreference='Stop'",
      "$src=$args[0]; $dst=$args[1]; $W=[int]$args[2]",
      "$was=@(Get-Process POWERPNT -ErrorAction SilentlyContinue).Count -gt 0",
      "$app=New-Object -ComObject PowerPoint.Application",
      "$p=$app.Presentations.Open($src,-1,0,0)",   // ReadOnly, не Untitled, без окна
      "try {",
      "  $sw=$p.PageSetup.SlideWidth; $sh=$p.PageSetup.SlideHeight; $H=[int]([math]::Round($W*$sh/$sw))",
      "  $n=$p.Slides.Count",
      "  for($i=1;$i -le $n;$i++){ $p.Slides.Item($i).Export((Join-Path $dst ('s'+$i+'.png')),'PNG',$W,$H) }",
      // слайды с видео и анимацией: прячем «живые» фигуры и рисуем фон ещё раз — поверх программа покажет только живое
      "  if($args.Count -gt 3 -and (Test-Path $args[3])){",
      "    $L=Get-Content -Raw -Encoding UTF8 $args[3] | ConvertFrom-Json",
      "    foreach($e in @($L)){ try {",
      "      $s=$p.Slides.Item([int]$e.i); $want=@($e.ids).Count; $hid=0",
      "      foreach($shp in @($s.Shapes)){ $hit=(@($e.ids) -contains [int]$shp.Id)",
      "        if($hit){ $shp.Visible=0; $hid++ } }",
      "      if($hid -eq $want){ $s.Export((Join-Path $dst ('b'+$e.i+'.png')),'PNG',$W,$H); Write-Output ('BG '+$e.i) } else { Write-Output ('NOBG '+$e.i+' '+$hid+'/'+$want) }",
      "    } catch { Write-Output ('NOBG '+$e.i+' err') } }",
      "    $p.Saved=-1",
      "  }",
      "  Write-Output ('OK '+$n)",
      "} finally { $p.Close(); if(-not $was -and $app.Presentations.Count -eq 0 -and $app.ProtectedViewWindows.Count -eq 0){ $app.Quit() } }"
    ].join("\r\n"), "utf8");
    const lj = path.join(out, "live.json"); if (Array.isArray(live) && live.length) fs.writeFileSync(lj, JSON.stringify(live.map((x) => ({ i: x.i, ids: x.ids }))), "utf8");
    const r = await run(path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", ps1, src, out, String(W), lj]);
    const m = r.out.match(/OK (\d+)/);
    if (!m) return { ok: false, err: (r.se || r.err || r.out).trim().split("\n").slice(-2).join(" ") };
    const files = [], bg = []; for (let i = 1; i <= +m[1]; i++) { const f = path.join(out, "s" + i + ".png"); files.push(fs.existsSync(f) ? f : null); const b = path.join(out, "b" + i + ".png"); bg.push(/BG /.test(r.out) && new RegExp("^BG " + i + "\\s*$", "m").test(r.out) && fs.existsSync(b) ? b : null); }
    return { ok: true, files, bg, dir: out, log: (r.out.match(/^NOBG .*$/gm) || []).join("; ") };
  }
  if (process.platform === "darwin") {
    const q = (t) => '"' + String(t).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
    const L = (Array.isArray(live) ? live : []).filter((x) => x.names && x.names.length);
    const out2 = path.join(out, "bg"); if (L.length) fs.mkdirSync(out2, { recursive: true });
    const scpt = `set src to POSIX file ${q(src)}
set dst to POSIX file ${q(out)}
tell application "Microsoft PowerPoint"
  open src
  set p to active presentation
  save p in dst as save as PNG
  set okList to {}
  ${L.length ? `set hideList to {${L.map((x) => `{${x.i}, {${x.names.map(q).join(", ")}}}`).join(", ")}}
  repeat with pr in hideList
    set si to item 1 of pr
    set cnt to 0
    repeat with nm in (item 2 of pr)
      try
        set visible of shape (contents of nm) of slide si of p to false
        if (visible of shape (contents of nm) of slide si of p) is false then set cnt to cnt + 1
      end try
    end repeat
    if cnt = (count of (item 2 of pr)) then set end of okList to si
  end repeat
  save p in (POSIX file ${q(out2)}) as save as PNG` : ""}
  close p saving no
  set AppleScript's text item delimiters to ","
  return "OK:" & (okList as text)
end tell`;
    const r = await run("osascript", ["-e", scpt]);
    if (r.err) return { ok: false, err: (r.se || r.err).trim() };
    // PowerPoint кладёт «Слайд1.png… / Slide1.png…» в папку (иногда во вложенную)
    const walkPng = (root, skip) => { const all = []; const walk = (d) => { for (const n of fs.readdirSync(d)) { const f = path.join(d, n); if (fs.statSync(f).isDirectory()) { if (f !== skip) walk(f); } else if (/\.png$/i.test(n)) all.push(f); } }; if (fs.existsSync(root)) walk(root);
      all.sort((a, b) => (+(path.basename(a).match(/(\d+)/) || [0, 0])[1]) - (+(path.basename(b).match(/(\d+)/) || [0, 0])[1])); return all; };
    const all = walkPng(out, out2);
    const okS = new Set(((r.out.match(/OK:([\d,\s]*)/) || [])[1] || "").split(",").map((x) => +x).filter(Boolean));
    const ball = L.length ? walkPng(out2) : [];
    const bg = all.map((f, k) => (okS.has(k + 1) && ball.length === all.length ? ball[k] : null));
    return { ok: all.length > 0, files: all, bg, dir: out, err: all.length ? null : "PowerPoint не сохранил картинки" };
  }
  return { ok: false, err: "нет PowerPoint" };
});
ipcMain.handle("pp-rmdir", async (e, d) => { try { const md = path.join(app.getPath("userData"), "media"); if (d && (d.includes("pp-office-") || (d.startsWith(md) && path.basename(d).includes("_pp-")))) fs.rmSync(d, { recursive: true, force: true }); } catch (x) {} return true; });
/* видео, которое окно не умеет играть (HAP, DXV, ProRes, HEVC…) → H.264 MP4 встроенным ffmpeg (для заставки) */
ipcMain.handle("pp-transcode", async (e, src) => {
  if (!FF || !src || !fs.existsSync(src)) return { ok: false, err: "нет ffmpeg или файла" };
  const dir = path.join(app.getPath("userData"), "media"); fs.mkdirSync(dir, { recursive: true });
  const st = fs.statSync(src); const key = require("crypto").createHash("md5").update(src + "|" + st.size + "|" + st.mtimeMs).digest("hex").slice(0, 16);
  const out = path.join(dir, "splash-" + key + ".mp4"); if (fs.existsSync(out) && fs.statSync(out).size > 1000) return { ok: true, path: out };
  const run = (args) => new Promise((res) => { const p = require("child_process").spawn(FF, args, { windowsHide: true }); let er = ""; p.stderr.on("data", (d) => { er = (er + d).slice(-1500); }); p.on("close", (c) => res({ c, er })); p.on("error", (x) => res({ c: -1, er: String(x) })); });
  const base = ["-hide_banner", "-y", "-i", src, "-map", "0:v:0", "-map", "0:a:0?", "-vf", "scale=trunc(min(iw\\,3840)/2)*2:-2,format=yuv420p", "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart"];
  let r = await run([...base, "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", out]);
  if (r.c !== 0) r = await run([...base.slice(0, -4), "-c:v", "libvpx-vp9", "-b:v", "0", "-crf", "32", "-c:a", "libopus", out.replace(/\.mp4$/, ".webm")]).then((x) => (x.c === 0 ? (fs.renameSync(out.replace(/\.mp4$/, ".webm"), out + ".webm"), { c: 0, webm: true }) : x));
  if (r.c !== 0) return { ok: false, err: r.er.split("\n").slice(-3).join(" ") };
  return { ok: true, path: r.webm ? out + ".webm" : out };
});
ipcMain.handle("pp-extend", async () => {
  const before = screen.getAllDisplays().length;
  if (process.platform !== "win32") return { ok: false, before, after: before, why: "only-windows" };
  const cp = require("child_process");
  const sys = path.join(process.env.SystemRoot || "C:\\Windows", "System32");
  const waitMore = async (ms) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      await new Promise((r) => setTimeout(r, 250));
      if (screen.getAllDisplays().length > before) { await new Promise((r) => setTimeout(r, 900)); return true; }
    }
    return false;
  };
  const run = (exe, args) => new Promise((res) => { try { cp.execFile(exe, args, { windowsHide: true, timeout: 15000 }, (err, out, er) => res({ err: err && String(err.message || err), out: String(out || "").trim(), er: String(er || "").trim() })); } catch (e) { res({ err: String(e.message || e) }); } });
  const tried = [];
  // 1) SetDisplayConfig(SDC_APPLY | SDC_TOPOLOGY_EXTEND) — то же, что Win+P → «Расширить»
  // сначала — сколько мониторов физически подключено (в режиме «Повторить» Windows показывает их как один экран)
  const ps = '$n=@(Get-CimInstance -Namespace root\\wmi -ClassName WmiMonitorID -ErrorAction SilentlyContinue).Count; Write-Output (\'N=\'+$n); if($n -eq 1){exit}; Add-Type -Namespace PP -Name D -MemberDefinition \'[DllImport("user32.dll")] public static extern int SetDisplayConfig(uint a, System.IntPtr b, uint c, System.IntPtr d, uint f);\'; Write-Output (\'R=\'+[PP.D]::SetDisplayConfig(0,[System.IntPtr]::Zero,0,[System.IntPtr]::Zero,0x84))';
  const r1 = await run(path.join(sys, "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", ps]);
  tried.push("SetDisplayConfig: " + (r1.out || r1.err || r1.er).replace(/\s+/g, " "));
  const mons = +((r1.out.match(/N=(\d+)/) || [])[1] || 0);
  if (mons === 1) return { ok: false, before, after: before, why: "one-monitor", monitors: mons, tried };
  if (await waitMore(4000)) return { ok: true, before, after: screen.getAllDisplays().length, how: "SetDisplayConfig", tried };
  // 2) DisplaySwitch: новые Windows 11 понимают цифру 3, старые — /extend
  const ds = fs.existsSync(path.join(sys, "DisplaySwitch.exe")) ? path.join(sys, "DisplaySwitch.exe") : "DisplaySwitch.exe";
  for (const arg of ["3", "/extend"]) {
    await run(ds, [arg]); tried.push("DisplaySwitch " + arg);
    if (await waitMore(3500)) return { ok: true, before, after: screen.getAllDisplays().length, how: "DisplaySwitch " + arg, tried };
  }
  return { ok: false, before, after: screen.getAllDisplays().length, why: "no-second-display", tried };
});
ipcMain.handle("pp-probe", async (e, file) => {
  const info = await FFP.probe(FF, file);
  if (!info.vcodec && !info.hasAudio) throw new Error("ffmpeg не узнал этот файл");
  try { info.thumb = info.vcodec ? await FFP.thumbnail(FF, info) : null; } catch (x) { info.thumb = null; }
  return info;
});
// файлы из плейлиста .pont, которые играет встроенный движок, кладём в папку программы
ipcMain.handle("pp-cache-write", async (e, name, data) => {
  const dir = path.join(app.getPath("userData"), "media"); fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, Date.now().toString(36) + "_" + String(name || "video").replace(/[\\/:*?"<>|]/g, "_"));
  await fs.promises.writeFile(p, Buffer.from(data)); return p;
});
ipcMain.handle("pp-exists", (e, p) => { try { return fs.statSync(p).isFile(); } catch (x) { return false; } });
ipcMain.handle("pp-ndi-stats", () => ndiStats());

/* ---------- самопроверка для автосборки: PP_SELFTEST=<папка> ---------- */
function selftest(dir) {
  const out = { ok: false, platform: process.platform, arch: process.arch, electron: process.versions.electron, steps: [] };
  const done = () => { try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, "selftest.json"), JSON.stringify(out, null, 1)); } catch (e) { /* */ } setClicker(false); app.exit(out.ok ? 0 : 1); };
  setTimeout(() => { out.steps.push("timeout"); done(); }, 240000);
  main.webContents.on("console-message", (e, level, msg) => { if (level >= 2 && out.steps.length < 40) out.steps.push("console: " + String(msg).slice(0, 300)); });
  const step = (t) => out.steps.push(t);
  main.webContents.once("did-finish-load", async () => {
    const js = (code) => main.webContents.executeJavaScript(code, true);
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    try {
      for (let i = 0; i < 120; i++) { if (await js("!!(window.__ppSelf&&window.__ppSelf.items()>0)")) break; await wait(500); }
      out.boot = await js("!!window.__ppSelf && window.__ppSelf.items() > 0");
      out.version = await js("window.__ppSelf ? window.__ppSelf.ver : null");
      out.displays = displaysForPage().map((d) => d.label + " " + d.width + "x" + d.height);
      out.autoMode = await js("window.__ppSelf.autoMode()"); if (displaysForPage().length > 1 && out.autoMode !== "presenter") out.autoOutFail = true;
      await wait(2500); out.autoOut = { displays: displaysForPage().length, windows: [...outs.values()].filter((w) => !w.isDestroyed() && w.isVisible()).length };
      if (out.autoOut.displays > 1 && out.autoOut.windows < 1) out.autoOutFail = true;
      // PDF: картинки JPEG внутри страницы должны рисоваться
      if (process.env.PP_PDFX) await js("window.__PDFX=" + process.env.PP_PDFX);
      step("fonts"); out.fontDb = await js("window.__ppSelf.fontDbTest()"); out.fontDbOk = !!(out.fontDb && out.fontDb.ok);
      out.sysFonts = await js("window.__ppSelf.sysFontsTest()"); out.sysFontsOk = out.sysFonts && out.sysFonts.n > 5;
      step("pdf jpeg"); out.pdfJpeg = await js("window.__ppSelf.pdfJpegTest()"); out.pdfJpegOk = !!(out.pdfJpeg && out.pdfJpeg.ok);
      if (process.env.PP_SELFTEST_PDF) { // проверка своих PDF: страницы — картинками в папку самопроверки
        for (const [k, f] of process.env.PP_SELFTEST_PDF.split("|").entries()) { try { const pages = await js("window.__ppSelf.pdfRender(" + JSON.stringify(f) + ",60)"); fs.mkdirSync(dir, { recursive: true }); pages.forEach((d, i) => fs.writeFileSync(path.join(dir, "pdf" + k + "_" + (i + 1) + ".jpg"), Buffer.from(d.split(",")[1], "base64"))); step("pdf " + k + ": " + pages.length + " стр."); } catch (e) { step("pdf " + k + " ошибка: " + e); } }
        if (process.env.PP_SELFTEST_QUICK) { out.ok = out.pdfJpegOk && out.fontDbOk && out.sysFontsOk; return done(); }
      }
      // плейлист одним файлом: сохранить и открыть обратно
      step("playlist"); out.playlist = await js("window.__ppSelf.playlistRoundtrip()");
      // показ: окно зрителей + NDI + кликер
      out.ndiCaps = { ok: !!loadNdi(), err: ndiErr };
      step("start show"); await js("window.__ppSelf.start(true)");
      await wait(5000);
      out.windows = [...outs.keys()];
      out.audience = [...outs.entries()].some(([n, w]) => n.startsWith("pp_out_") && !w.isDestroyed());
      out.ndi = ndiStats(); out.ndiOffscreen = ndi.win && !ndi.win.isDestroyed() ? ndi.win.webContents.isOffscreen() : null;
      out.clickerKeys = clickKeys.slice();
      const p0 = await js("window.__ppSelf.pos()");
      main.webContents.send("pp-key", "next"); await wait(800);
      const p1 = await js("window.__ppSelf.pos()");
      out.clickerNext = p1 > p0;
      await js("window.__ppSelf.stop()"); await wait(1200);
      out.clickerOff = clickKeys.length === 0;
      out.afterStop = [...outs.values()].filter((w) => !w.isDestroyed()).length;
      if (MAC) out.keynoteScript = fs.existsSync("/usr/bin/osascript");
      // все кодеки: делаем ролики HAP и ProRes встроенным ffmpeg и показываем их
      out.ffmpeg = FF; out.ff = [];
      for (const [codec, args] of [["hap", ["-c:v", "hap"]], ["prores", ["-c:v", "prores_ks", "-profile:v", "1"]], ["hevc", ["-c:v", "libx265", "-pix_fmt", "yuv420p"]], ["dxv", ["-c:v", "dxv", "-pix_fmt", "rgba"]], ["mpeg2", ["-c:v", "mpeg2video", "-q:v", "4"]], ["dnxhd", ["-c:v", "dnxhd", "-profile:v", "dnxhr_sq", "-pix_fmt", "yuv422p"]]]) {
        const f = path.join(os.tmpdir(), "pp-selftest-" + codec + ".mov");
        const r = await FFP.run(FF, ["-hide_banner", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=25:duration=4", ...args, f], { timeout: 60000 });
        if (r.err || !fs.existsSync(f)) { out.ff.push({ codec, made: false, why: String(r.stderr || r.err).slice(0, 200) }); continue; }
        step("ff " + codec);
        const t = await js("window.__ppSelf.ffTest(" + JSON.stringify(f) + ")");
        out.ff.push(Object.assign({ codec }, t));
      }
      out.ffOk = out.ff.filter((x) => x.made !== false).every((x) => x.ok) && out.ff.some((x) => x.ok);
      // видео, встроенное в PPTX: H.264 и WMV
      step("pptx video");
      try {
        const v1 = path.join(os.tmpdir(), "pp-selftest-emb.mp4"), v2 = path.join(os.tmpdir(), "pp-selftest-emb.wmv");
        await FFP.run(FF, ["-hide_banner", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=25:duration=6", "-c:v", "libx264", "-pix_fmt", "yuv420p", v1], { timeout: 60000 });
        await FFP.run(FF, ["-hide_banner", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=25:duration=6", "-c:v", "wmv2", "-q:v", "4", v2], { timeout: 60000 });
        out.pptxVideo = await js("window.__ppSelf.pptxVideoTest(" + JSON.stringify(v1) + "," + JSON.stringify(v2) + ")");
      } catch (e) { out.pptxVideo = { ok: false, err: String(e) }; }
      out.pptxVideoOk = !!(out.pptxVideo && out.pptxVideo.ok);
      out.ndiOk = !out.ndiCaps.ok || (out.ndi && out.ndi.frames > 0);
      step("remote");
      try {
        remoteNewKey(); const okR = await remoteStart();
        const get = (pp, method, body, cookie) => new Promise((r) => { const h = {}; if (body) h["Content-Type"] = "application/json"; if (cookie) h.Cookie = cookie; const rq = require("http").request({ host: "127.0.0.1", port: RM.port, path: "/r/" + RM.tok + pp, method: method || "GET", headers: h }, (res) => { let b = ""; res.on("data", (d) => { b += d; }); res.on("end", () => r({ code: res.statusCode, body: b, cookie: ((res.headers["set-cookie"] || [])[0] || "").split(";")[0] })); }); rq.on("error", (e) => r({ code: 0, body: String(e) })); if (body) rq.write(body); rq.end(); });
        const pg = await get("/"); const ck = pg.cookie;
        const st = await get("/state", "GET", null, ck); const cm = await get("/cmd", "POST", JSON.stringify({ c: "next" }), ck);
        const other = await get("/"); const otherSt = await get("/state");
        const oldTok = RM.tok; remoteNewKey(); const oldAfter = await new Promise((r) => require("http").get({ host: "127.0.0.1", port: RM.port, path: "/r/" + oldTok + "/state", headers: { Cookie: ck } }, (res) => r(res.statusCode)).on("error", () => r(0)));
        out.remote = { started: okR, page: pg.code === 200 && /Кафедра — пульт/.test(pg.body), cookie: !!ck, state: st.code, cmd: cm.code, secondPhone: other.code, secondState: otherSt.code, oldLinkAfterNew: oldAfter, ips: lanIPs().length };
        out.remoteOk = !!(okR && out.remote.page && ck && st.code === 200 && cm.code === 200 && other.code === 403 && otherSt.code === 403 && oldAfter === 404);
        remoteStop();
      } catch (e) { out.remote = { err: String(e) }; out.remoteOk = false; }
      out.ok = !!(out.boot && out.playlist && out.playlist.ok && out.audience && out.clickerNext && out.clickerOff && out.ndiOk && out.ffOk && !out.autoOutFail && out.remoteOk && out.pptxVideoOk && out.pdfJpegOk && out.fontDbOk && out.sysFontsOk);
    } catch (e) { out.error = String(e && e.stack || e); }
    done();
  });
}

/* ---------- открытие файлов двойным щелчком (.pont и другие) ---------- */
function openPaths(list) {
  const ps = list.filter((p) => p && !p.startsWith("-") && fs.existsSync(p) && HOT_OK.test(p));
  if (!ps.length) return;
  if (main && !main.isDestroyed() && !main.webContents.isLoading()) main.webContents.send("pp-open-files", ps); else pendingOpen.push(...ps);
}
app.on("open-file", (e, p) => { e.preventDefault(); openPaths([p]); });
openPaths(process.argv.slice(1));
app.on("second-instance", (e, argv) => { openPaths(argv.slice(1)); if (main) { if (main.isMinimized()) main.restore(); main.focus(); } });

app.whenReady().then(async () => {
  if (!FIRST) return;
  try { ffServer = await createFrameServer(() => FF); } catch (e) { ffServer = null; }
  Menu.setApplicationMenu(MAC ? Menu.buildFromTemplate([
    { label: APP_TITLE, submenu: [{ role: "about", label: "О программе «" + APP_TITLE + "»" }, { type: "separator" }, { role: "hide", label: "Скрыть" }, { role: "hideOthers", label: "Скрыть остальные" }, { role: "unhide", label: "Показать все" }, { type: "separator" }, { role: "quit", label: "Завершить «" + APP_TITLE + "»" }] },
    { label: "Правка", submenu: [{ role: "undo", label: "Отменить" }, { role: "redo", label: "Повторить" }, { type: "separator" }, { role: "cut", label: "Вырезать" }, { role: "copy", label: "Копировать" }, { role: "paste", label: "Вставить" }, { role: "selectAll", label: "Выбрать всё" }] },
    { label: "Окно", submenu: [{ role: "minimize", label: "Свернуть" }, { role: "zoom", label: "Изменить масштаб" }, { role: "togglefullscreen", label: "Во весь экран" }] }
  ]) : null);
  session.defaultSession.setPermissionRequestHandler((wc, perm, cb) => cb(true));
  session.defaultSession.setPermissionCheckHandler(() => true);
  // сайты на слайдах: убираем запрет показа во фрейме (X-Frame-Options, frame-ancestors) — в программе показываются любые сайты
  session.defaultSession.webRequest.onHeadersReceived((d, cb) => {
    if (d.resourceType !== "subFrame" || !d.responseHeaders) return cb({});
    const h = { ...d.responseHeaders };
    for (const k of Object.keys(h)) { const l = k.toLowerCase(); if (l === "x-frame-options") delete h[k]; else if (l === "content-security-policy") h[k] = [].concat(h[k]).map((v) => String(v).replace(/frame-ancestors[^;]*;?/gi, "")); }
    cb({ responseHeaders: h });
  });
  // как в VLP: Ctrl+Shift+D (⌘+Shift+D) гасит все выходы, даже если окно выхода закрыло программу
  try { globalShortcut.register("CommandOrControl+Shift+D", () => { if (main && !main.isDestroyed()) main.webContents.send("pp-out-off"); for (const [n, w] of outs) if (n.startsWith("pp_out_") && !w.isDestroyed()) w.close(); }); } catch (e) { /* занято */ }
  screen.on("display-removed", () => { hideLost(); setTimeout(sendDisplays, 300); });
  for (const ev of ["display-added", "display-metrics-changed"]) screen.on(ev, () => setTimeout(() => { sendDisplays(); fitZoom(main); }, 300));
  createMain();
});
app.on("will-quit", () => { try { globalShortcut.unregisterAll(); } catch (e) { /* */ } hotStop(); if (ffServer) ffServer.close(); });
app.on("window-all-closed", () => app.quit());
