import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { detectFormat, extractMeta } from "../src/formats/index.js";
import { extractFb2 } from "../src/formats/fb2.js";

// Committed images rather than ones drawn with @napi-rs/canvas, whose async encode crashed this file (#115).
const fixture = (name: string) => fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url));

function fb2(titleInfo: string, opts: { publish?: string; body?: string; binaries?: string } = {}): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.w3.org/1999/xlink">
<description>
  <title-info>${titleInfo}</title-info>
  <document-info><author><nickname>converter</nickname></author><program-used>Some Tool</program-used></document-info>
  ${opts.publish ?? ""}
</description>
<body>${opts.body ?? "<section><p>First line.</p></section>"}</body>
${opts.binaries ?? ""}
</FictionBook>`;
}

test("FB2: title, authors, annotation, language, series, publisher, ISBN and the coverpage image", async () => {
  const cover = fixture("cover-60x90.jpg");
  const other = fixture("image-10x10.jpg");
  const xml = fb2(
    `<genre>sf_fantasy</genre>
     <author><first-name>Terry</first-name><last-name>Pratchett</last-name></author>
     <author><nickname>Anon</nickname></author>
     <book-title>Guards! Guards!</book-title>
     <annotation><p>The <emphasis>Night Watch</emphasis> &amp; a dragon.</p><p>Second paragraph.</p></annotation>
     <keywords>Discworld, Fantasy</keywords>
     <date value="1989-01-01">1989</date>
     <coverpage><image l:href="#cover.jpg"/></coverpage>
     <lang>en</lang>
     <sequence name="Discworld" number="8"/>`,
    {
      publish: `<publish-info><publisher>Gollancz</publisher><year>1989</year><isbn>978-0-575-04606-1</isbn></publish-info>`,
      body: `<title><p>Prologue</p></title><section><p>This is where the dragons went.</p></section>`,
      binaries: `<binary id="pic.jpg" content-type="image/jpeg">${other.toString("base64")}</binary>
<binary content-type="image/jpeg" id="cover.jpg">${cover.toString("base64").replace(/(.{76})/g, "$1\n")}</binary>`,
    },
  );
  assert.equal(detectFormat("book.fb2", Buffer.from(xml).subarray(0, 128)), "fb2");
  const m = await extractMeta("fb2", Buffer.from(xml));
  assert.equal(m.title, "Guards! Guards!");
  assert.equal(m.author, "Terry Pratchett, Anon");
  assert.equal(m.description, "The Night Watch & a dragon.\nSecond paragraph.");
  assert.equal(m.language, "en");
  assert.equal(m.series, "Discworld");
  assert.equal(m.seriesIndex, 8);
  assert.deepEqual(m.subjects, ["Discworld", "Fantasy"]);
  assert.equal(m.publisher, "Gollancz");
  assert.equal(m.published, "1989");
  assert.equal(m.isbn13, "9780575046061");
  assert.equal(m.cover?.contentType, "image/jpeg");
  assert.ok(m.cover?.data.equals(cover));
  assert.equal(m.sampleText, "Prologue\nThis is where the dragons went.");
  assert.equal(m.pageCount, 1);
  assert.equal(m.pageCountEstimated, true);
});

test("FB2 in windows-1251 with no cover, series or publish info", async () => {
  // "Мир" (peace) in windows-1251
  const xml = fb2(`<author><first-name>Lev</first-name><last-name>Tolstoy</last-name></author><book-title>@@</book-title><lang>ru</lang><date>1869</date>`).replace(
    'encoding="utf-8"',
    'encoding="windows-1251"',
  );
  const [a, b] = xml.split("@@") as [string, string];
  const data = Buffer.concat([Buffer.from(a, "latin1"), Buffer.from([0xcc, 0xe8, 0xf0]), Buffer.from(b, "latin1")]);
  const m = await extractFb2(data);
  assert.equal(m.title, "Мир");
  assert.equal(m.author, "Lev Tolstoy");
  assert.equal(m.language, "ru");
  assert.equal(m.published, "1869");
  assert.equal(m.cover, undefined);
  assert.equal(m.series, undefined);
});

test("FB2 coverpage pointing at a missing or non-image binary gives no cover", async () => {
  const missing = await extractFb2(Buffer.from(fb2(`<book-title>T</book-title><coverpage><image l:href="#nope.jpg"/></coverpage>`)));
  assert.equal(missing.title, "T");
  assert.equal(missing.cover, undefined);
  const junk = await extractFb2(
    Buffer.from(fb2(`<book-title>T</book-title><coverpage><image l:href="#c"/></coverpage>`, { binaries: `<binary id="c">${Buffer.from("hello").toString("base64")}</binary>` })),
  );
  assert.equal(junk.cover, undefined);
});

test("a file without a description gives no metadata", async () => {
  assert.deepEqual(await extractMeta("fb2", Buffer.from("<FictionBook><body/></FictionBook>")), {});
  assert.deepEqual(await extractMeta("fb2", Buffer.from("not xml at all")), {});
});
