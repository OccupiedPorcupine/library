import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { extractPdf } from "../src/formats/pdf.js";

test("PDF: info, page count, bookmarks, ISBN from text and a rendered cover", async () => {
  const m = await extractPdf(fs.readFileSync(new URL("./fixtures/sample.pdf", import.meta.url)));
  assert.equal(m.title, "Probability Theory");
  assert.equal(m.author, "E. T. Jaynes");
  assert.equal(m.description, "The logic of science");
  assert.deepEqual(m.subjects, ["probability", "bayesian"]);
  assert.equal(m.pageCount, 3);
  assert.equal(m.isbn13, "9780521592710");
  assert.deepEqual(m.toc, [
    { title: "Cover", level: 0, page: 1 },
    { title: "Part I", level: 0, page: 2 },
    { title: "Plausible reasoning", level: 1, page: 3 },
  ]);
  assert.equal(m.cover?.contentType, "image/jpeg");
  assert.ok(m.cover!.data.length > 1000);
});

test("PDF: extraction leaves the caller's buffer intact", async () => {
  // Large enough not to come from Node's shared buffer pool.
  const data = Buffer.concat([fs.readFileSync(new URL("./fixtures/sample.pdf", import.meta.url)), Buffer.alloc(64 * 1024)]);
  const before = data.length;
  await extractPdf(data).catch(() => undefined);
  assert.equal(data.length, before);
});

/** A one-page PDF filled by a 32x32 image stream with the given filter. */
function imagePdf(filter: string, colour: string, data: Buffer): Buffer {
  const content = "q 200 0 0 200 0 0 cm /Im1 Do Q";
  const objs: Buffer[] = [
    Buffer.from("<< /Type /Catalog /Pages 2 0 R >>"),
    Buffer.from("<< /Type /Pages /Kids [3 0 R] /Count 1 >>"),
    Buffer.from("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << /XObject << /Im1 5 0 R >> >> >>"),
    Buffer.from(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`),
    Buffer.concat([
      Buffer.from(`<< /Type /XObject /Subtype /Image /Width 32 /Height 32 ${colour} /Filter /${filter} /Length ${data.length} >>\nstream\n`),
      data,
      Buffer.from("\nendstream"),
    ]),
  ];
  const parts = [Buffer.from("%PDF-1.7\n")];
  let at = parts[0]!.length;
  const offsets = objs.map((o, i) => {
    const b = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), o, Buffer.from("\nendobj\n")]);
    const start = at;
    parts.push(b);
    at += b.length;
    return start;
  });
  const xref = offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
  parts.push(Buffer.from(`xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${xref}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${at}\n%%EOF\n`));
  return Buffer.concat(parts);
}

/** The middle pixel of the cover rendered for a PDF. */
async function coverCentre(pdf: Buffer): Promise<number[]> {
  const cover = (await extractPdf(pdf)).cover;
  assert.ok(cover, "a cover was rendered");
  const img = await loadImage(cover.data);
  const ctx = createCanvas(img.width, img.height).getContext("2d");
  ctx.drawImage(img, 0, 0);
  return [...ctx.getImageData(img.width >> 1, img.height >> 1, 1, 1).data.slice(0, 3)];
}

// A red square from opj_compress and a black square from jbig2enc (-p, generic region), 32x32 each.
const JPX =
  "AAAADGpQICANCocKAAAAFGZ0eXBqcDIgAAAAAGpwMiAAAAAtanAyaAAAABZpaGRyAAAAIAAAACAAAwcHAAAAAAAPY29scgEAAAAAABAAAACfanAyY/9P/1EALwAAAAAAIAAAACAAAAAAAAAAAAAAACAAAAAgAAAAAAAAAAAAAwcBAQcBAQcBAf9SAAwAAAABAQAEBAAB/1wABEBA/2QAJQABQ3JlYXRlZCBieSBPcGVuSlBFRyB2ZXJzaW9uIDIuNS40/5AACgAAAAAAJwAB/5PHwEgRUFSv/3/3ogWA30iQFABcr/9vhMt4/9k=";
const JBIG2 = "AAAAADAAAQAAABMAAAAgAAAAIAAAAAAAAAAAAQAAAAAAASYAAQAAACQAAAAgAAAAIAAAAAAAAAAAAAAD//3/Av7+/v9OtItwyf9//6w=";

test("PDF: the cover draws JPEG 2000 and JBIG2 images, which pdf.js decodes with wasm (#114)", async () => {
  const [r, g, b] = await coverCentre(imagePdf("JPXDecode", "", Buffer.from(JPX, "base64")));
  assert.ok(r! > 170 && g! < 90 && b! < 90, `the JPEG 2000 square is red, got ${[r, g, b]}`);
  const dark = await coverCentre(imagePdf("JBIG2Decode", "/ColorSpace /DeviceGray /BitsPerComponent 1", Buffer.from(JBIG2, "base64")));
  assert.ok(dark.every((v) => v < 60), `the JBIG2 square is black, got ${dark}`);
});
