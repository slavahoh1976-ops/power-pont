// Мост между программой (web/index.html) и системой.
// window.getScreenDetails — живой список дисплеев (как Window Management API в Chrome, но без запроса разрешения).
// window.PP_NATIVE — выходы на дисплеи, NDI, кликер из любой программы, Keynote, горячая папка, сохранение, обновление.
"use strict";
const { ipcRenderer, webUtils } = require("electron");

const details = { screens: [], currentScreen: null, _h: [] };
details.addEventListener = (type, fn) => { if (type === "screenschange" && typeof fn === "function") details._h.push(fn); };
details.removeEventListener = (type, fn) => { details._h = details._h.filter((f) => f !== fn); };
function setList(list) { details.screens.length = 0; for (const s of list || []) details.screens.push(s); details.currentScreen = winScreen() || details.screens.find((s) => s.isPrimary) || details.screens[0] || null; }
// экран, на котором сейчас окно программы (а не просто основной экран Windows)
function winScreen() { try { const cx = window.screenX + window.outerWidth / 2, cy = window.screenY + window.outerHeight / 2; return details.screens.find((s) => cx >= s.left && cx < s.left + s.width && cy >= s.top && cy < s.top + s.height) || null; } catch (e) { return null; } }
const ready = ipcRenderer.invoke("pp-displays").then(setList);
ipcRenderer.on("pp-displays", (e, list) => { setList(list); const ev = { type: "screenschange", target: details }; for (const fn of details._h.slice()) try { fn(ev); } catch (x) { console.error(x); } });
window.getScreenDetails = async () => { await ready; details.currentScreen = winScreen() || details.currentScreen; return details; };
if (navigator.permissions && navigator.permissions.query) {
  const q = navigator.permissions.query.bind(navigator.permissions);
  navigator.permissions.query = (d) => d && (d.name === "window-management" || d.name === "window-placement") ? Promise.resolve({ state: "granted", onchange: null }) : q(d);
}

const ab = (u) => (u && u.buffer ? u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) : u);
const caps = ipcRenderer.sendSync("pp-ndi-caps");
const ffc = ipcRenderer.sendSync("pp-ff");
const MAC = process.platform === "darwin";
window.PP_NATIVE = {
  platform: MAC ? "mac" : "windows",
  version: ipcRenderer.sendSync("pp-version"),
  extend: () => ipcRenderer.invoke("pp-extend"),
  transcode: (p) => ipcRenderer.invoke("pp-transcode", p),
  officeHas: ipcRenderer.sendSync("pp-office-has"),
  remote: { set: (on, fresh) => ipcRenderer.invoke("pp-remote", on, fresh), onConn: (cb) => ipcRenderer.on("pp-remote-conn", (e, c) => cb(c)), qr: (u) => ipcRenderer.invoke("pp-remote-qr", u), state: (s) => ipcRenderer.send("pp-remote-state", s), onCmd: (cb) => ipcRenderer.on("pp-remote-cmd", (e, c) => cb(c)) },
  sysFonts: () => ipcRenderer.invoke("pp-sysfonts"),
  gfx: (safe) => ipcRenderer.invoke("pp-gfx", safe),
  officeRender: (p, w, live) => ipcRenderer.invoke("pp-office-render", p, w, live),
  rmdir: (d) => ipcRenderer.invoke("pp-rmdir", d),
  // все кодеки: встроенный ffmpeg отдаёт кадры плееру (как в VLP)
  ff: ffc.ok ? { server: { port: ffc.port, token: ffc.token }, probe: async (p) => { const r = await ipcRenderer.invoke("pp-probe", p); if (r.thumb) r.thumb = ab(r.thumb); return r; } } : null,
  cacheWrite: (name, data) => ipcRenderer.invoke("pp-cache-write", String(name), data),
  exists: (p) => ipcRenderer.invoke("pp-exists", String(p)),
  onOutOff: (fn) => { ipcRenderer.removeAllListeners("pp-out-off"); ipcRenderer.on("pp-out-off", () => fn()); },
  selftest: !!process.env.PP_SELFTEST,
  place: (name, b) => ipcRenderer.send("pp-place", String(name), { x: b.x | 0, y: b.y | 0, width: b.width | 0, height: b.height | 0 }),
  identify: () => ipcRenderer.send("pp-identify"),
  ndi: caps.ok ? { stats: () => ipcRenderer.invoke("pp-ndi-stats") } : null,
  ndiErr: caps.err || "",
  clicker: (on, o) => ipcRenderer.invoke("pp-clicker", !!on, o || {}),
  onKey: (fn) => { ipcRenderer.removeAllListeners("pp-key"); ipcRenderer.on("pp-key", (e, k) => fn(k)); },
  keynote: MAC ? async (file, as) => { const r = await ipcRenderer.invoke("pp-keynote", file, as); return { kind: r.kind, data: ab(r.data) }; } : null,
  pathOf: (f) => { if (f && f._ppPath) return f._ppPath; try { if (webUtils && webUtils.getPathForFile) return webUtils.getPathForFile(f); } catch (e) { /* старый Electron */ } return f && f.path; },
  watch: (dir) => ipcRenderer.invoke("pp-watch", dir || null),
  pickFolder: () => ipcRenderer.invoke("pp-pick-folder"),
  onHotFile: (fn) => { ipcRenderer.removeAllListeners("pp-hot"); ipcRenderer.on("pp-hot", (e, p) => fn(p)); },
  onOpenFiles: (fn) => { ipcRenderer.removeAllListeners("pp-open-files"); ipcRenderer.on("pp-open-files", (e, ps) => fn(ps)); },
  readFile: async (p) => { const r = await ipcRenderer.invoke("pp-read", p); return { name: r.name, type: r.type, data: ab(r.data) }; },
  saveFile: (name, ext, data) => ipcRenderer.invoke("pp-save", String(name), String(ext || ""), data),
  updateKind: () => ipcRenderer.invoke("pp-update-kind"),
  update: (u) => ipcRenderer.invoke("pp-update", { url: String(u.url), name: String(u.name), sha256: String(u.sha256 || "") }),
  onUpdateProgress: (fn) => { ipcRenderer.removeAllListeners("pp-update-progress"); ipcRenderer.on("pp-update-progress", (e, p) => fn(p)); }
};
