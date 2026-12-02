import { execFile, spawn } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { JobStep } from "./jobs.js";

const exec = promisify(execFile);

let qpdfFound: Promise<boolean> | null = null;
let warned = false;

/** Whether the `qpdf` command is on PATH (checked once). */
export function hasQpdf(): Promise<boolean> {
  qpdfFound ??= exec("qpdf", ["--version"]).then(
    () => true,
    () => false,
  );
  return qpdfFound;
}

/** Runs qpdf at the lowest CPU priority. Resolves with the exit code and output. */
function qpdf(args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("qpdf", args, { stdio: ["ignore", "pipe", "pipe"] });
    try {
      if (child.pid) os.setPriority(child.pid, 19);
    } catch {
      // not allowed on this platform: run at normal priority
    }
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? -1, out: out.trim() }));
  });
}

/** Files larger than this are not packed (PACK_MAX_MB, default 500): qpdf and the temp copies need disk and time. */
export const packMaxBytes = () => Number(process.env.PACK_MAX_MB || 500) * 1024 * 1024;

/**
 * True if the file already stores its objects in object streams and is not linearized (Fast Web
 * View files keep each page's objects spread through the file; see packPdfStep). Reads the file in
 * pieces, so memory stays small.
 */
async function isPacked(file: string): Promise<boolean> {
  const fh = await fsp.open(file, "r");
  try {
    const buf = Buffer.alloc(1024 * 1024 + 32);
    let carry = 0;
    let pos = 0;
    let first = true;
    for (;;) {
      const { bytesRead } = await fh.read(buf, carry, buf.length - carry, pos);
      if (!bytesRead) return false;
      pos += bytesRead;
      const view = buf.subarray(0, carry + bytesRead);
      if (first && view.subarray(0, 1024).includes("/Linearized")) return false;
      first = false;
      if (view.includes("/Type /ObjStm") || view.includes("/Type/ObjStm")) return true;
      carry = Math.min(32, view.length);
      view.copy(buf, 0, view.length - carry);
    }
  } finally {
    await fh.close();
  }
}

/**
 * Step 1 of the per-book job (#69): pack the PDF's internal objects tightly (object streams, flate
 * recompressed at the highest level). Lossless only: images are never resampled or re-encoded; pages,
 * text positions and page numbers stay the same.
 *
 * Why not `--linearize` (the plan in #69)? Measured with pdf.js, which checks the last page's
 * dictionary when it opens a file: in a PDF whose pages are listed in one flat array (very common for
 * scans), every page dictionary has to be read. A linearized file keeps them uncompressed and spread
 * through the file, next to each page's images, so pdf.js fetched the whole book (45 MB) to show
 * page 1. With the page dictionaries packed together in object streams and no linearization it
 * needs about 2 MB (see the PR). So: pack, don't linearize; a linearized input is repacked too.
 *
 * The result is written to a temp file, checked with `qpdf --check`, must have the same page count,
 * and only then replaces the stored file. Encrypted files are left alone.
 */
export const packPdfStep: JobStep = {
  name: "pack",
  version: 1,
  appliesTo: (b) => b.format === "pdf",
  async run(ctx) {
    if (!(await hasQpdf())) {
      if (!warned) (warned = true), ctx.log("qpdf is not installed: skipping PDF packing");
      return { status: "unavailable" };
    }
    if (ctx.book.file_size > packMaxBytes()) return { status: "skipped", note: "larger than PACK_MAX_MB" };
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "library-qpdf-"));
    try {
      const inFile = path.join(dir, "in.pdf");
      const outFile = path.join(dir, "out.pdf");
      await ctx.readToFile(inFile);
      if (await isPacked(inFile)) return { status: "skipped", note: "already packed" };

      // Exit 0 = encrypted, 2 = not encrypted. Anything else (damaged file) is left alone too.
      const enc = await qpdf(["--is-encrypted", inFile]);
      if (enc.code !== 2) return { status: "skipped", note: enc.code === 0 ? "encrypted" : "unreadable" };
      const pagesBefore = await qpdf(["--show-npages", inFile]);
      if (pagesBefore.code !== 0) return { status: "skipped", note: "unreadable" };

      // Exit 3 means "done, with warnings"; the check below decides whether the result is sound.
      const run = await qpdf(["--object-streams=generate", "--recompress-flate", "--compression-level=9", inFile, outFile]);
      if (run.code !== 0 && run.code !== 3) return { status: "skipped", note: `qpdf failed: ${run.out.split("\n")[0]}` };
      const check = await qpdf(["--check", outFile]);
      if (check.code !== 0) return { status: "skipped", note: "result failed qpdf --check" };
      const pagesAfter = await qpdf(["--show-npages", outFile]);
      if (pagesAfter.out !== pagesBefore.out) return { status: "skipped", note: "page count changed" };

      const after = (await fsp.stat(outFile)).size;
      await ctx.replaceFromFile(outFile);
      return { status: "done", note: `${ctx.book.file_size} -> ${after} bytes` };
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  },
};
