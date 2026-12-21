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
const FAM = {"alegreya":[400,500,600,700,800,900],"alice":[400],"amatic-sc":[400,700],"arimo":[400,500,600,700],"arsenal":[400,700],"bad-script":[400],"bebas-neue":[400],"bitter":[100,200,300,400,500,600,700,800,900],"caladea":[400,700],"carlito":[400,700],"caveat":[400,500,600,700],"comfortaa":[300,400,500,600,700],"commissioner":[100,200,300,400,500,600,700,800,900],"cormorant":[300,400,500,600,700],"cormorant-garamond":[300,400,500,600,700],"cousine":[400,700],"crimson-pro":[200,300,400,500,600,700,800,900],"cuprum":[400,500,600,700],"dela-gothic-one":[400],"didact-gothic":[400],"eb-garamond":[400,500,600,700,800],"el-messiri":[400,500,600,700],"exo-2":[100,200,300,400,500,600,700,800,900],"fira-code":[300,400,500,600,700],"fira-mono":[400,500,700],"fira-sans":[100,200,300,400,500,600,700,800,900],"fira-sans-condensed":[100,200,300,400,500,600,700,800,900],"forum":[400],"gentium-book-plus":[400,700],"geologica":[100,200,300,400,500,600,700,800,900],"golos-text":[400,500,600,700,800,900],"ibm-plex-mono":[100,200,300,400,500,600,700],"ibm-plex-sans":[100,200,300,400,500,600,700],"ibm-plex-sans-condensed":[100,200,300,400,500,600,700],"ibm-plex-serif":[100,200,300,400,500,600,700],"inter":[100,200,300,400,500,600,700,800,900],"inter-tight":[100,200,300,400,500,600,700,800,900],"istok-web":[400,700],"jetbrains-mono":[100,200,300,400,500,600,700,800],"jost":[100,200,300,400,500,600,700,800,900],"jura":[300,400,500,600,700],"kelly-slab":[400],"kurale":[400],"ledger":[400],"literata":[200,300,400,500,600,700,800,900],"lobster":[400],"lora":[400,500,600,700],"manrope":[200,300,400,500,600,700,800],"marmelad":[400],"merriweather":[300,400,500,600,700,800,900],"montserrat":[100,200,300,400,500,600,700,800,900],"montserrat-alternates":[100,200,300,400,500,600,700,800,900],"mulish":[200,300,400,500,600,700,800,900],"neucha":[400],"noto-sans":[100,200,300,400,500,600,700,800,900],"noto-sans-display":[100,200,300,400,500,600,700,800,900],"noto-sans-mono":[100,200,300,400,500,600,700,800,900],"noto-serif":[100,200,300,400,500,600,700,800,900],"nunito":[200,300,400,500,600,700,800,900],"old-standard-tt":[400,700],"onest":[100,200,300,400,500,600,700,800,900],"open-sans":[300,400,500,600,700,800],"oswald":[200,300,400,500,600,700],"pacifico":[400],"philosopher":[400,700],"play":[400,700],"playfair-display":[400,500,600,700,800,900],"podkova":[400,500,600,700,800],"poiret-one":[400],"prata":[400],"pt-mono":[400],"pt-sans":[400,700],"pt-sans-caption":[400,700],"pt-sans-narrow":[400,700],"pt-serif":[400,700],"pt-serif-caption":[400],"raleway":[100,200,300,400,500,600,700,800,900],"roboto":[100,200,300,400,500,600,700,800,900],"roboto-condensed":[100,200,300,400,500,600,700,800,900],"roboto-flex":[400],"roboto-mono":[100,200,300,400,500,600,700],"roboto-slab":[100,200,300,400,500,600,700,800,900],"rubik":[300,400,500,600,700,800,900],"ruslan-display":[400],"russo-one":[400],"scada":[400,700],"sofia-sans":[100,200,300,400,500,600,700,800,900],"sofia-sans-condensed":[100,200,300,400,500,600,700,800,900],"sofia-sans-extra-condensed":[100,200,300,400,500,600,700,800,900],"source-sans-3":[200,300,400,500,600,700,800,900],"source-serif-4":[200,300,400,500,600,700,800,900],"spectral":[200,300,400,500,600,700,800],"tektur":[400,500,600,700,800,900],"tenor-sans":[400],"tinos":[400,700],"ubuntu":[300,400,500,700],"ubuntu-condensed":[400],"ubuntu-mono":[400,700],"ubuntu-sans":[100,200,300,400,500,600,700,800],"unbounded":[200,300,400,500,600,700,800,900],"vollkorn":[400,500,600,700,800,900],"wix-madefor-display":[400,500,600,700,800],"wix-madefor-text":[400,500,600,700,800],"yanone-kaffeesatz":[200,300,400,500,600,700],"yeseva-one":[400]}; // база шрифтов «Кафедры» (OFL): все начертания, латиница + кириллица
let css = "", nf = 0;
for (const [id, ws] of Object.entries(FAM)) {
  const dir = path.dirname(nm("@fontsource/" + id + "/package.json"));
  for (const w of ws) {
    const f = path.join(dir, w + ".css"); if (!fs.existsSync(f)) { console.warn("нет", f); continue; }
    for (const b of fs.readFileSync(f, "utf8").match(/@font-face\s*{[^}]*}/g) || []) {
      const m = b.match(/url\(\.\/files\/([^)]+?\.woff2)\)/); if (!m || !/-(latin|cyrillic)-\d+-normal\.woff2$/.test(m[1])) continue;
      fs.copyFileSync(path.join(dir, "files", m[1]), path.join(web, "fonts", m[1])); nf++;
      // сначала шрифт, установленный в системе (если есть), и только потом — файл из программы
      const fm = (b.match(/font-family:\s*'([^']+)'/) || [])[1] || "", wt = +((b.match(/font-weight:\s*(\d+)/) || [])[1] || 400);
      const WN = { 100: ["Thin"], 200: ["ExtraLight", "Extra Light", "UltraLight"], 300: ["Light"], 400: ["Regular", ""], 500: ["Medium"], 600: ["SemiBold", "Semi Bold", "DemiBold"], 700: ["Bold"], 800: ["ExtraBold", "Extra Bold", "UltraBold"], 900: ["Black", "Heavy"] }[wt] || [""];
      const loc = fm ? WN.flatMap((n) => n ? [`local("${fm} ${n}")`, `local("${fm.replace(/ /g, "")}-${n.replace(/ /g, "")}")`] : [`local("${fm}")`, `local("${fm.replace(/ /g, "")}-Regular")`]).join(", ") + ", " : "";
      css += b.replace(/src:[^;]+;/, "src: " + loc + "url(fonts/" + m[1] + ") format('woff2');") + "\n";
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
