import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { buildApp } from "../src/app.js";
import type { ScanResult } from "../src/library.js";
import { startSyncer } from "../src/syncer.js";
import { epub, signIn, testConfig } from "./helpers.js";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const empty = (): ScanResult => ({ imported: 0, skipped: 0, rejected: [], errors: [] });
const log = { info() {}, warn() {} };

type App = Awaited<ReturnType<typeof buildApp>>;
const titles = (b: App) => (b.db.prepare("SELECT title FROM books ORDER BY title").all() as { title: string }[]).map((r) => r.title);
async function until(ok: () => boolean) {
  for (let n = 0; n < 250 && !ok(); n++) await wait(20);
}

test("syncer: a burst of changes makes one scan; a change during a scan makes another", async () => {
  let runs = 0;
  let active = 0;
  const s = startSyncer(
    async () => {
      assert.equal(++active, 1, "scans overlap");
      runs++;
      await wait(60);
      active--;
      return empty();
    },
    { delayMs: 20, log },
  );
  for (let i = 0; i < 5; i++) s.poke();
  await wait(50);
  assert.equal(runs, 1);
  s.poke();
  await until(() => runs === 2);
  await s.stop();
  assert.equal(runs, 2);
  s.poke();
  await wait(50);
  assert.equal(runs, 2, "no scans after stop");
});

test("syncer: comes back for a file that was still being copied, and carries on after a failure", async () => {
  const results: (ScanResult | Error)[] = [{ ...empty(), copying: 1 }, new Error("storage away"), empty()];
  let runs = 0;
  const s = startSyncer(
    async () => {
      const r = results[runs++]!;
      if (r instanceof Error) throw r;
      return r;
    },
    { delayMs: 10, log },
  );
  s.poke();
  await until(() => runs === 2);
  await wait(30);
  s.poke();
  await until(() => runs === 3);
  await s.stop();
  assert.equal(runs, 3);
});

test("files copied into the storage folder are imported by themselves, new folders included", async () => {
  const config = { ...testConfig(), autoSync: true };
  // Like lost+found on a mounted disk: a folder that can't be read must not stop the rest.
  const locked = path.join(config.storage.localPath, "lost+found");
  fs.mkdirSync(locked, { recursive: true });
  fs.chmodSync(locked, 0o000);
  const b = await buildApp(config, { logger: false });
  try {
    await b.app.ready();
    await wait(100);
    fs.writeFileSync(path.join(config.storage.localPath, "a.epub"), await epub("At The Top", "Someone"));
    await until(() => titles(b).length === 1);
    const nested = path.join(config.storage.localPath, "papers", "new");
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(nested, "b.epub"), await epub("Nested", "Someone"));
    await until(() => titles(b).length === 2);
    assert.deepEqual(titles(b), ["At The Top", "Nested"]);
  } finally {
    await b.app.close();
    fs.chmodSync(locked, 0o700);
  }
});

test("an upload through the app is followed by a sync; AUTO_SYNC=false turns it off", async () => {
  for (const autoSync of [true, false]) {
    const b = await buildApp({ ...testConfig(), autoSync }, { logger: false });
    try {
      // Only the upload may cause the scan here, not the folder watcher (S3 has none).
      b.storage.watch = undefined;
      let scans = 0;
      const scan = b.library.scan.bind(b.library);
      b.library.scan = () => (scans++, scan());
      await b.app.ready();
      await signIn(b.app);
      const data = await epub("Uploaded", "Someone");
      const payload = Buffer.concat([
        Buffer.from('--x\r\nContent-Disposition: form-data; name="f"; filename="u.epub"\r\nContent-Type: application/epub+zip\r\n\r\n'),
        data,
        Buffer.from("\r\n--x--\r\n"),
      ]);
      const res = await b.app.inject({ method: "POST", url: "/api/books", payload, headers: { "content-type": "multipart/form-data; boundary=x" } });
      assert.equal(res.statusCode, 200, res.body);
      await wait(300);
      assert.equal(scans, autoSync ? 1 : 0);
      assert.deepEqual(titles(b), ["Uploaded"]);
    } finally {
      await b.app.close();
    }
  }
});

test("scan: a file still being copied is left alone until it is complete", async () => {
  const config = { ...testConfig(), scanSettleMs: 150 };
  const b = await buildApp(config, { logger: false });
  try {
    const data = await epub("Slow Copy", "Someone");
    const file = path.join(config.storage.localPath, "slow.epub");
    fs.writeFileSync(file, data.subarray(0, 100));
    const scanning = b.library.scan();
    await wait(50);
    fs.appendFileSync(file, data.subarray(100));
    const first = await scanning;
    assert.equal(first.copying, 1);
    assert.equal(first.imported, 0);
    assert.deepEqual(first.rejected, []);
    assert.equal((await b.library.scan()).imported, 1);
    assert.deepEqual(titles(b), ["Slow Copy"]);
  } finally {
    await b.app.close();
  }
});
