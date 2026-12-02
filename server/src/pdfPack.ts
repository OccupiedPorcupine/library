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

/** Linearized files (Fast Web View) keep each page's objects spread through the file; see packPdfStep. */
const isLinearized = (data: Buffer) => data.subarray(0, 1024).includes("/Linearized");
/** True if the file already stores its page tree in object streams (the part that matters, see packPdfStep). */
const isPacked = (data: Buffer) => !isLinearized(data) && (data.includes("/Type /ObjStm") || data.includes("/Type/ObjStm"));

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
    const original = await ctx.read();
    if (isPacked(original)) return { status: "skipped", note: "already packed" };

    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "library-qpdf-"));
    try {
      const inFile = path.join(dir, "in.pdf");
      const outFile = path.join(dir, "out.pdf");
      await fsp.writeFile(inFile, original);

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

      const data = await fsp.readFile(outFile);
      await ctx.replaceFile(data);
      return { status: "done", note: `${original.length} -> ${data.length} bytes` };
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  },
};
