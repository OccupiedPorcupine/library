import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { detectFormat, extractMeta } from "../src/formats/index.js";
import { extractMobi, palmDocDecompress } from "../src/formats/mobi.js";
import { mobi } from "./ebookFixtures.js";

// A committed JPEG rather than one drawn with @napi-rs/canvas (see fb2.test.ts, #115).
const cover = fs.readFileSync(new URL("./fixtures/cover-60x90.jpg", import.meta.url));
const png = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000", "hex");

test("MOBI: title, author, publisher, description, language, ISBN and the EXTH cover", async () => {
  const data = mobi({
    name: "Full Name Title",
    exth: [
      [100, "Ursula K. Le Guin"],
      [101, "Ace Books"],
      [103, "<p>A <b>wizard</b> of Earthsea.</p>"],
      [104, "978-0-547-77374-2"],
      [105, "Fantasy; Magic"],
      [106, "1968-11-01T00:00:00+00:00"],
      [503, "A Wizard of Earthsea"],
      [524, "en-GB"],
      // The cover is the second image record; the first is an illustration.
      [201, 1],
      [202, 0],
    ],
    images: [png, cover],
  });
  assert.equal(detectFormat("book.mobi", data.subarray(0, 128)), "mobi");
  assert.equal(detectFormat("book.azw3", data.subarray(0, 128)), "azw3");
  const m = await extractMeta("mobi", data);
  assert.equal(m.title, "A Wizard of Earthsea");
  assert.equal(m.author, "Ursula K. Le Guin");
  assert.equal(m.publisher, "Ace Books");
  assert.equal(m.description, "A wizard of Earthsea.");
  assert.equal(m.isbn13, "9780547773742");
  assert.equal(m.published, "1968-11-01");
  assert.equal(m.language, "en-GB");
  assert.deepEqual(m.subjects, ["Fantasy", "Magic"]);
  assert.equal(m.cover?.contentType, "image/jpeg");
  assert.ok(m.cover?.data.equals(cover));
  assert.equal(m.sampleText, "Hello reader.");
});

test("MOBI without EXTH: full name, locale language, several authors, no cover", async () => {
  const m = await extractMobi(mobi({ name: "Der Prozess", locale: 7 }));
  assert.equal(m.title, "Der Prozess");
  assert.equal(m.language, "de");
  assert.equal(m.author, undefined);
  assert.equal(m.cover, undefined);

  const two = await extractMobi(mobi({ exth: [[100, "Terry Pratchett"], [100, "Neil Gaiman"], [201, 0]], images: [Buffer.from("not an image")] }));
  assert.equal(two.author, "Terry Pratchett, Neil Gaiman");
  // EXTH 201 pointing at something that isn't an image gives no cover rather than a broken one.
  assert.equal(two.cover, undefined);
});

test("MOBI Windows-1252 text is decoded", async () => {
  const m = await extractMobi(mobi({ encoding: 1252, name: "Café Stories", exth: [[100, "Renée"]] }));
  assert.equal(m.title, "Café Stories");
  assert.equal(m.author, "Renée");
});

test("PalmDOC decompression: literals, raw runs, space pairs and back-references", () => {
  // "ab" + copy 2 raw bytes "cd" + " e" (0xe5 = space + 'e') + back-reference (distance 6, length 3) = "abc"
  const pair = 0x8000 | (6 << 3) | (3 - 3);
  const src = Buffer.from([0x61, 0x62, 0x02, 0x63, 0x64, 0xe5, pair >> 8, pair & 0xff]);
  assert.equal(palmDocDecompress(src).toString("latin1"), "abcd eabc");
});

test("MOBI text: PalmDOC compressed records with trailing entries give the sample and a page estimate", async () => {
  const body = `<html><body>${"<p>The quick brown fox jumps over the lazy dog.</p>".repeat(40)}</body></html>`;
  // Plain ASCII is valid PalmDOC as is. One trailing entry of 3 bytes (size byte last, high bit set).
  const rec = Buffer.concat([Buffer.from(body, "latin1"), Buffer.from([0x00, 0x00, 0x83])]);
  const m = await extractMobi(mobi({ compression: 2, text: [rec], textLength: body.length * 100, extraFlags: 0b10 }));
  assert.ok(m.sampleText?.startsWith("The quick brown fox"));
  assert.ok(m.sampleText?.endsWith("lazy dog."), JSON.stringify(m.sampleText?.slice(-20)));
  assert.equal(m.pageCountEstimated, true);
  assert.ok(m.pageCount! > 50 && m.pageCount! < 150, String(m.pageCount));
});

test("a damaged MOBI gives no metadata instead of throwing", async () => {
  const data = mobi({ name: "X" }).subarray(0, 90);
  assert.deepEqual(await extractMeta("mobi", data), {});
});
