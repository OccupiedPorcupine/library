// Makes test books for the loading experiments (#74, #75): a scanned-looking PDF (one JPEG per page plus a text
// layer and an outline) and a large EPUB (many chapters, an image in each). They are generated, so nothing
// copyrighted is involved, and they are big enough to show range loading at work. Never commit the output.
//
//   node scripts/perf/make-fixtures.mjs <out-dir> [--pages 600] [--chapters 150]
//
// Uses @napi-rs/canvas and jszip from the server's dependencies (run `npm ci` at the repo root first).
import fs from "node:fs";
import path from "node:path";
import { createCanvas } from "@napi-rs/canvas";
import JSZip from "jszip";

const args = process.argv.slice(2);
const out = args.find((a) => !a.startsWith("--"));
if (!out) {
  console.error("usage: node scripts/perf/make-fixtures.mjs <out-dir> [--pages 600] [--chapters 150]");
  process.exit(1);
}
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? Number(args[i + 1]) : def;
};
const PAGES = opt("pages", 600);
const CHAPTERS = opt("chapters", 150);
fs.mkdirSync(out, { recursive: true });

// Deterministic words, with a few rare ones to search for ("quokka" every 37 pages / chapters, "zephyr" every 101).
let seed = 7;
const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
const WORDS = "the of and to in that it was for on are as with his they at be this from have or one had by word but not what all were we when your can said there use an each which she do how their if will up other about out many then them these so some her would make like him into time has look two more write go see number no way could people my than first water been call who oil its now find long down day did get come made may part".split(" ");
const sentence = (n, i) => {
  const w = [];
  for (let k = 0; k < n; k++) w.push(WORDS[Math.floor(rand() * WORDS.length)]);
  if (i % 37 === 0) w.splice(3, 0, "quokka");
  if (i % 101 === 0) w.splice(5, 0, "zephyr");
  return w.join(" ");
};

/** A page picture: paper, lines of grey "print", a figure and some grain, so it compresses like a scan. */
function pageJpeg(i, w = 1100, h = 1500) {
  const c = createCanvas(w, h);
  const g = c.getContext("2d");
  g.fillStyle = "#f6f2e8";
  g.fillRect(0, 0, w, h);
  g.fillStyle = "#333";
  g.font = "22px serif";
  for (let y = 120; y < h - 120; y += 34) g.fillText(sentence(11, i * 100 + y), 90, y);
  // a figure on every page
  const fx = 150 + ((i * 53) % 400);
  const grad = g.createLinearGradient(fx, 500, fx + 400, 800);
  grad.addColorStop(0, `hsl(${(i * 37) % 360} 40% 60%)`);
  grad.addColorStop(1, "#222");
  g.fillStyle = grad;
  g.fillRect(fx, 500, 400, 300);
  const img = g.getImageData(0, 0, w, h);
  for (let p = 0; p < img.data.length; p += 4) {
    const n = (rand() - 0.5) * 28;
    img.data[p] += n;
    img.data[p + 1] += n;
    img.data[p + 2] += n;
  }
  g.putImageData(img, 0, 0);
  g.font = "bold 40px sans-serif";
  g.fillStyle = "#000";
  g.fillText(`Page ${i}`, w / 2 - 80, h - 60);
  return c.toBuffer("image/jpeg", 70);
}

function makePdf(file) {
  const chunks = [];
  const offsets = [];
  let pos = 0;
  const write = (b) => {
    const buf = typeof b === "string" ? Buffer.from(b, "latin1") : b;
    chunks.push(buf);
    pos += buf.length;
  };
  const obj = (n, body) => {
    offsets[n] = pos;
    write(`${n} 0 obj\n`);
    for (const part of [].concat(body)) write(part);
    write("\nendobj\n");
  };
  // 1 catalog, 2 pages, 3 font, 4 outlines; then per page: page, contents, image; then outline items.
  const W = 612, H = 832;
  const pageObj = (i) => 5 + (i - 1) * 3;
  const firstOutline = 5 + PAGES * 3;
  const chapters = Math.ceil(PAGES / 20);
  write("%PDF-1.7\n%\xe2\xe3\xcf\xd3\n");
  obj(1, `<< /Type /Catalog /Pages 2 0 R /Outlines 4 0 R /PageMode /UseOutlines >>`);
  obj(2, `<< /Type /Pages /Count ${PAGES} /Kids [${Array.from({ length: PAGES }, (_, i) => `${pageObj(i + 1)} 0 R`).join(" ")}] >>`);
  obj(3, `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>`);
  obj(4, `<< /Type /Outlines /First ${firstOutline} 0 R /Last ${firstOutline + chapters - 1} 0 R /Count ${chapters} >>`);
  for (let i = 1; i <= PAGES; i++) {
    const n = pageObj(i);
    const jpeg = pageJpeg(i);
    // Invisible text (render mode 3) over the picture, like OCR'd scans, so search has words to find.
    const lines = [];
    for (let k = 0; k < 30; k++) lines.push(`(${sentence(10, i * 100 + k).replace(/[()\\]/g, "")}) Tj T*`);
    const content = `q ${W} 0 0 ${H} 0 0 cm /Im${i} Do Q\nBT 3 Tr /F1 11 Tf 13 TL 60 ${H - 70} Td\n${lines.join("\n")}\nET`;
    obj(n, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 3 0 R >> /XObject << /Im${i} ${n + 2} 0 R >> >> /Contents ${n + 1} 0 R >>`);
    obj(n + 1, [`<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n`, content, "\nendstream"]);
    obj(n + 2, [`<< /Type /XObject /Subtype /Image /Width 1100 /Height 1500 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`, jpeg, "\nendstream"]);
    if (i % 100 === 0) process.stdout.write(`  pdf page ${i}/${PAGES}\n`);
  }
  for (let c = 0; c < chapters; c++) {
    const n = firstOutline + c;
    const prev = c > 0 ? ` /Prev ${n - 1} 0 R` : "";
    const next = c < chapters - 1 ? ` /Next ${n + 1} 0 R` : "";
    obj(n, `<< /Title (Chapter ${c + 1}) /Parent 4 0 R /Dest [${pageObj(c * 20 + 1)} 0 R /XYZ 0 ${H} 0]${prev}${next} >>`);
  }
  const total = firstOutline + chapters;
  const xref = pos;
  write(`xref\n0 ${total}\n0000000000 65535 f \n`);
  for (let n = 1; n < total; n++) write(`${String(offsets[n]).padStart(10, "0")} 00000 n \n`);
  write(`trailer\n<< /Size ${total} /Root 1 0 R /Info << /Title (Perf Fixture Scan ${PAGES}) /Author (Library perf) >> >>\nstartxref\n${xref}\n%%EOF\n`);
  fs.writeFileSync(file, Buffer.concat(chunks));
}

async function makeEpub(file) {
  const z = new JSZip();
  z.file("mimetype", "application/epub+zip", { compression: "STORE" });
  z.file("META-INF/container.xml", `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`);
  const manifest = [];
  const spine = [];
  const nav = [];
  for (let c = 1; c <= CHAPTERS; c++) {
    const paras = [];
    for (let p = 0; p < 18; p++) paras.push(`<p>${sentence(60, c * 1000 + p)}.</p>`);
    paras.splice(6, 0, `<p><img src="img/c${c}.jpg" alt="Figure ${c}" style="max-width:100%"/></p>`);
    z.file(`OEBPS/c${c}.xhtml`, `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Chapter ${c}</title></head><body><h1>Chapter ${c}</h1>${paras.join("")}</body></html>`);
    z.file(`OEBPS/img/c${c}.jpg`, pageJpeg(c, 900, 700), { compression: "STORE" });
    manifest.push(`<item id="c${c}" href="c${c}.xhtml" media-type="application/xhtml+xml"/><item id="i${c}" href="img/c${c}.jpg" media-type="image/jpeg"/>`);
    spine.push(`<itemref idref="c${c}"/>`);
    nav.push(`<li><a href="c${c}.xhtml">Chapter ${c}</a></li>`);
  }
  z.file("OEBPS/nav.xhtml", `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Contents</title></head><body><nav epub:type="toc"><ol>${nav.join("")}</ol></nav></body></html>`);
  z.file("OEBPS/content.opf", `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">perf-fixture-epub-${CHAPTERS}</dc:identifier><dc:title>Perf Fixture Novel ${CHAPTERS}</dc:title><dc:creator>Library perf</dc:creator><dc:language>en</dc:language></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>${manifest.join("")}</manifest><spine>${spine.join("")}</spine></package>`);
  fs.writeFileSync(file, await z.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }));
}

const pdf = path.join(out, `perf-scan-${PAGES}.pdf`);
const epub = path.join(out, `perf-novel-${CHAPTERS}.epub`);
console.log(`writing ${pdf}`);
makePdf(pdf);
console.log(`writing ${epub}`);
await makeEpub(epub);
for (const f of [pdf, epub]) console.log(`${path.basename(f)}: ${(fs.statSync(f).size / 1e6).toFixed(1)} MB`);
