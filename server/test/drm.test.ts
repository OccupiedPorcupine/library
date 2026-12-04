import JSZip from "jszip";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { buildApp } from "../src/app.js";
import { importProblem } from "../src/formats/drm.js";
import { epub, signIn, testConfig } from "./helpers.js";
import { mobi } from "./ebookFixtures.js";

type Built = Awaited<ReturnType<typeof buildApp>>;
let b: Built;

before(async () => {
  b = await buildApp(testConfig(), { logger: false, background: false });
  await signIn(b.app);
});
after(() => b.app.close());

const encryptionXml = (...algorithms: string[]) =>
  `<?xml version="1.0"?><encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#">${algorithms
    .map((a, i) => `<enc:EncryptedData><enc:EncryptionMethod Algorithm="${a}"/><enc:CipherData><enc:CipherReference URI="f${i}"/></enc:CipherData></enc:EncryptedData>`)
    .join("")}</encryption>`;

async function epubWith(title: string, files: Record<string, string>): Promise<Buffer> {
  const z = await JSZip.loadAsync(await epub(title, "Someone"));
  for (const [name, body] of Object.entries(files)) z.file(name, body);
  return z.generateAsync({ type: "nodebuffer" });
}

async function upload(name: string, data: Buffer) {
  const boundary = "----drmtest";
  const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return b.app.inject({
    method: "POST",
    url: "/api/books",
    payload: Buffer.concat([head, data, tail]),
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
  });
}

const bookCount = () => (b.db.prepare("SELECT COUNT(*) AS n FROM books").get() as { n: number }).n;

test("EPUB: font obfuscation is fine; real encryption, rights.xml and LCP licences are DRM", async () => {
  assert.equal(await importProblem("epub", await epub("Plain", "A")), null);
  const fonts = await epubWith("Fonts", { "META-INF/encryption.xml": encryptionXml("http://www.idpf.org/2008/embedding", "http://ns.adobe.com/pdf/enc#RC") });
  assert.equal(await importProblem("epub", fonts), null);

  const aes = await epubWith("Locked", { "META-INF/encryption.xml": encryptionXml("http://www.idpf.org/2008/embedding", "http://www.w3.org/2001/04/xmlenc#aes128-cbc") });
  assert.equal((await importProblem("epub", aes))?.status, 422);
  const adept = await epubWith("Adept", { "META-INF/rights.xml": "<rights/>" });
  assert.match((await importProblem("epub", adept))!.message, /DRM/);
  const lcp = await epubWith("Lcp", { "META-INF/license.lcpl": "{}" });
  assert.equal((await importProblem("epub", lcp))?.status, 422);
});

test("MOBI/AZW3: the encryption field means DRM; KFX and non-MOBI content are turned away", async () => {
  assert.equal(await importProblem("mobi", mobi()), null);
  assert.equal((await importProblem("azw3", mobi({ encryption: 2 })))?.status, 422);
  assert.equal((await importProblem("mobi", mobi({ encryption: 1 })))?.status, 422);
  const drmion = Buffer.concat([Buffer.from("ea44524d494f4eee", "hex"), Buffer.alloc(100)]);
  assert.equal((await importProblem("azw3", drmion))?.status, 422);
  const kfx = Buffer.concat([Buffer.from("CONT"), Buffer.alloc(100)]);
  assert.match((await importProblem("azw3", kfx))!.message, /KFX/);
  assert.equal((await importProblem("mobi", Buffer.from("just some text")))?.status, 415);
});

test("upload: a DRM-protected book gets a 4xx with a clear message and no book is created", async () => {
  const before = bookCount();
  const res = await upload("locked.azw3", mobi({ encryption: 2, name: "Locked" }));
  assert.equal(res.statusCode, 422);
  const body = res.json();
  assert.match(body.error, /DRM-protected/);
  assert.equal(body.results[0].file, "locked.azw3");
  assert.match(body.results[0].error, /DRM-protected/);

  const epubRes = await upload("locked.epub", await epubWith("Locked", { "META-INF/rights.xml": "<rights/>" }));
  assert.equal(epubRes.statusCode, 422);
  assert.equal(bookCount(), before);
  assert.deepEqual(await Array.fromAsync(b.storage.list("books/")), []);

  // A readable MOBI goes in with its metadata.
  const ok = await upload("fine.mobi", mobi({ name: "Fine Book", exth: [[100, "An Author"]] }));
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().results[0].book.title, "Fine Book");
  assert.equal(ok.json().results[0].book.author, "An Author");
});

test("scan: imports new files once, skips duplicates and reports DRM files without importing them", async () => {
  const a = await epub("Scanned A", "Author A");
  await b.storage.put("import/a.epub", a);
  await b.storage.put("import/copy-of-a.epub", a);
  await b.storage.put("import/locked.azw3", mobi({ encryption: 2 }));
  await b.storage.put("import/fake.mobi", Buffer.from("not a mobi"));
  await b.storage.put("import/notes.docx", Buffer.from("ignored"));

  const first = await b.library.scan();
  assert.equal(first.imported, 1);
  assert.equal(first.skipped, 1);
  assert.deepEqual(first.rejected.map((r) => r.file).sort(), ["import/fake.mobi", "import/locked.azw3"]);
  assert.match(first.rejected.find((r) => r.file === "import/locked.azw3")!.reason, /DRM/);
  assert.deepEqual(first.errors, []);
  const titles = (b.db.prepare("SELECT title FROM books WHERE file_key LIKE 'import/%'").all() as { title: string }[]).map((r) => r.title);
  assert.deepEqual(titles, ["Scanned A"]);

  // The second scan imports nothing and doesn't read the rejected or duplicate files again.
  const get = b.storage.get.bind(b.storage);
  const reads: string[] = [];
  b.storage.get = (key, range) => (reads.push(key), get(key, range));
  try {
    const second = await b.library.scan();
    assert.equal(second.imported, 0);
    assert.equal(second.skipped, 1);
    assert.equal(second.rejected.length, 2);
    assert.deepEqual(reads, []);
  } finally {
    b.storage.get = get;
  }
});

test("scan: a request while a scan is running joins it; an unreadable file doesn't stop the scan", async () => {
  await b.storage.put("import2/b.epub", await epub("Scanned B", "Author B"));
  await b.storage.put("import2/c.epub", await epub("Scanned C", "Author C"));
  const get = b.storage.get.bind(b.storage);
  b.storage.get = async (key, range) => {
    if (key === "import2/b.epub") throw new Error("disk hiccup");
    return get(key, range);
  };
  try {
    const p1 = b.library.scan();
    const p2 = b.library.scan();
    assert.equal(p1, p2);
    const r = await p1;
    assert.equal(r.imported, 1);
    assert.deepEqual(r.errors, [{ file: "import2/b.epub", reason: "disk hiccup" }]);
  } finally {
    b.storage.get = get;
  }
  // The file that failed is tried again next time.
  const again = await b.library.scan();
  assert.equal(again.imported, 1);
  assert.deepEqual(again.errors, []);
});

test("the scan route reports what was rejected", async () => {
  const res = await b.app.inject({ method: "POST", url: "/api/library/scan" });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.imported, 0);
  assert.ok(body.rejected.some((r: { file: string }) => r.file === "import/locked.azw3"));
});
