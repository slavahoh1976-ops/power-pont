// Готовит папку web/ для программы: index.html из корня репозитория + библиотеки и шрифты внутрь,
// чтобы «Кафедра» работала без интернета (на площадке его часто нет).
"use strict";
const fs = require("fs"), path = require("path");
const root = path.join(__dirname, "..", ".."), web = path.join(__dirname, "web");
const nm = (p) => require.resolve(p, { paths: [__dirname] });
fs.rmSync(web, { recursive: true, force: true });
fs.mkdirSync(path.join(web, "lib"), { recursive: true });
fs.mkdirSync(path.join(web, "fonts"), { recursive: true });
const LIBS = {
  "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js": ["pdfjs-dist/build/pdf.min.js", "lib/pdf.min.js"],
  "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js": ["pdfjs-dist/build/pdf.worker.min.js", "lib/pdf.worker.min.js"],
  "https://cdnjs.cloudflare.com/ajax/libs/pdf-lib/1.17.1/pdf-lib.min.js": ["pdf-lib/dist/pdf-lib.min.js", "lib/pdf-lib.min.js"],
  "https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js": ["jszip/dist/jszip.min.js", "lib/jszip.min.js"]
};
// PDF как в Acrobat: таблицы кодировок (CMap) и стандартные шрифты PDF — без интернета
{ const pd = path.dirname(nm("pdfjs-dist/package.json")); for (const d of ["cmaps", "standard_fonts"]) fs.cpSync(path.join(pd, d), path.join(web, "lib", d), { recursive: true }); }
let s = fs.readFileSync(path.join(root, "index.html"), "utf8");
for (const [url, [mod, to]] of Object.entries(LIBS)) { fs.copyFileSync(nm(mod), path.join(web, to)); s = s.split(url).join(to); }
// шрифты: только латиница и кириллица, только woff2
const FAM = { manrope: [400, 500, 600, 700, 800], montserrat: [300, 400, 500, 600, 700, 800, 900], "pt-sans": [400, 700], roboto: [100, 300, 400, 500, 700, 900], "open-sans": [400, 700], "playfair-display": [400, 700] };
let css = "", nf = 0;
for (const [id, ws] of Object.entries(FAM)) {
  const dir = path.dirname(nm("@fontsource/" + id + "/package.json"));
  for (const w of ws) {
    const f = path.join(dir, w + ".css"); if (!fs.existsSync(f)) { console.warn("нет", f); continue; }
    for (const b of fs.readFileSync(f, "utf8").match(/@font-face\s*{[^}]*}/g) || []) {
      const m = b.match(/url\(\.\/files\/([^)]+?\.woff2)\)/); if (!m || !/-(latin|latin-ext|cyrillic|cyrillic-ext)-/.test(m[1])) continue;
      fs.copyFileSync(path.join(dir, "files", m[1]), path.join(web, "fonts", m[1])); nf++;
      css += b.replace(/src:[^;]+;/, "src: url(fonts/" + m[1] + ") format('woff2');") + "\n";
    }
  }
}
fs.writeFileSync(path.join(web, "fonts.css"), css);
s = s.replace(/https:\/\/fonts\.googleapis\.com\/css2\?[^"']+/g, "fonts.css").replace(/<link rel="preconnect"[^>]*>/g, "");
s = s.split("https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/").join("lib/"); // таблицы кодировок и шрифты PDF — из программы
if (/cdnjs\.cloudflare|fonts\.googleapis/.test(s)) throw new Error("в index.html остались ссылки в интернет");
// плеер всех кодеков (из VLP): кадры от встроенного ffmpeg, HAP и DXV — сразу видеокартой
fs.mkdirSync(path.join(web, "ff"), { recursive: true });
for (const f of ["ffplayer.js", "texdec.js", "texdec-worker.js"]) fs.copyFileSync(path.join(__dirname, "ffweb", f), path.join(web, "ff", f));
fs.writeFileSync(path.join(web, "index.html"), s);
console.log("web/ готова: шрифтов " + nf + ", index.html " + Math.round(s.length / 1024) + " КБ");
