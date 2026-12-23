/**
 * Conversion to EPUB with Calibre's `ebook-convert` (#15), for books the reader can't open (DOCX, RTF, DJVU...)
 * or renders badly (old MOBI, odd AZW3). Two ways to reach it, both optional:
 *
 * - **Sidecar** (`CONVERTER_URL`): the small container in converter/ of this repo. It gets only the bytes of
 *   one book in a POST and answers with the EPUB; it has no access to the library's storage or the network.
 * - **Local** (`EBOOK_CONVERT_PATH`): an ebook-convert installed on this machine, run in a temporary folder.
 *
 * Either way a conversion has a time limit, a size cap on what goes in and on what comes out, and only one
 * runs at a time (`serial`). Untrusted files go through Calibre, so the sidecar is the recommended setup.
 */
import { spawn } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export type ConvertErrorCode = "failed" | "timeout" | "too-large" | "unreachable" | "aborted";

export class ConvertError extends Error {
  constructor(
    public code: ConvertErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export interface ConvertRequest {
  data: Buffer;
  /** Input format, which is also the file extension Calibre goes by ("docx", "mobi"...). */
  from: string;
  /** Aborts the conversion (the server is shutting down). */
  signal?: AbortSignal;
}

export interface Converter {
  readonly kind: "sidecar" | "local";
  /** Resolves with the EPUB's bytes, or rejects with a ConvertError. */
  convert(req: ConvertRequest): Promise<Buffer>;
}

export interface ConverterLimits {
  timeoutMs: number;
  maxInputBytes: number;
  maxOutputBytes: number;
}

export interface ConverterConfig extends ConverterLimits {
  url?: string;
  command?: string;
}

/** Arguments for every conversion: no made-up cover for books without one (the shelf draws its own). */
export const EBOOK_CONVERT_ARGS = ["--no-default-epub-cover"];

const FROM = /^[a-z0-9]{2,5}$/;
const mb = (n: number) => `${Math.round(n / 1024 / 1024)} MB`;

function checkInput(req: ConvertRequest, limits: ConverterLimits) {
  if (!FROM.test(req.from)) throw new ConvertError("failed", `Can't convert from ${req.from}`);
  if (req.data.length > limits.maxInputBytes) throw new ConvertError("too-large", `The file is bigger than the converter takes (${mb(limits.maxInputBytes)}).`);
}

const tooBig = (limits: ConverterLimits) => new ConvertError("too-large", `The converted book came out bigger than allowed (${mb(limits.maxOutputBytes)}).`);

function checkOutput(out: Buffer, limits: ConverterLimits): Buffer {
  if (out.length > limits.maxOutputBytes) throw tooBig(limits);
  // An EPUB is a zip that starts with its mimetype entry; anything else is refused.
  if (out.subarray(0, 4).toString("latin1") !== "PK\x03\x04" || !out.subarray(30, 58).toString("latin1").startsWith("mimetypeapplication/epub+zip")) {
    throw new ConvertError("failed", "The converter didn't return an EPUB.");
  }
  return out;
}

/** The converter sidecar: POST /convert?from=<format> with the file as the body; the EPUB comes back. */
export class SidecarConverter implements Converter {
  readonly kind = "sidecar";
  constructor(
    private url: string,
    private limits: ConverterLimits,
    private fetchImpl: typeof fetch = fetch,
  ) {}

  async convert(req: ConvertRequest): Promise<Buffer> {
    checkInput(req, this.limits);
    const timeout = AbortSignal.timeout(this.limits.timeoutMs);
    const signal = req.signal ? AbortSignal.any([timeout, req.signal]) : timeout;
    const failed = (e: unknown): never => {
      if (e instanceof ConvertError) throw e;
      if (req.signal?.aborted) throw new ConvertError("aborted", "Stopped");
      if (timeout.aborted) throw new ConvertError("timeout", `The conversion took longer than ${Math.round(this.limits.timeoutMs / 1000)} s.`);
      throw new ConvertError("unreachable", "The converter isn't reachable.");
    };
    let res: Response;
    try {
      const target = new URL("convert", this.url.endsWith("/") ? this.url : `${this.url}/`);
      target.searchParams.set("from", req.from);
      res = await this.fetchImpl(target, {
        method: "POST",
        body: req.data as unknown as BodyInit,
        headers: { "content-type": "application/octet-stream" },
        signal,
      });
    } catch (e) {
      return failed(e);
    }
    try {
      if (!res.ok) {
        const text = (await res.text()).slice(0, 2000);
        let message = text;
        try {
          message = (JSON.parse(text) as { error?: string }).error ?? text;
        } catch {
          // plain text
        }
        if (res.status === 504) throw new ConvertError("timeout", message || "The conversion took too long.");
        if (res.status === 413) throw new ConvertError("too-large", message || "The file is too big for the converter.");
        throw new ConvertError("failed", message.trim() || `The converter answered ${res.status}.`);
      }
      const declared = Number(res.headers.get("content-length"));
      if (declared > this.limits.maxOutputBytes) throw tooBig(this.limits);
      // Read with a running count, so an endless answer is cut off at the cap.
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const c of res.body ?? []) {
        size += c.length;
        if (size > this.limits.maxOutputBytes) {
          void res.body?.cancel().catch(() => {});
          throw tooBig(this.limits);
        }
        chunks.push(Buffer.from(c));
      }
      return checkOutput(Buffer.concat(chunks), this.limits);
    } catch (e) {
      return failed(e);
    }
  }
}

/** ebook-convert on this machine, run in a fresh temporary folder that is removed afterwards. */
export class LocalConverter implements Converter {
  readonly kind = "local";
  constructor(
    private command: string,
    private limits: ConverterLimits,
  ) {}

  async convert(req: ConvertRequest): Promise<Buffer> {
    checkInput(req, this.limits);
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "library-convert-"));
    try {
      const input = path.join(dir, `book.${req.from}`);
      const output = path.join(dir, "book.epub");
      await fsp.writeFile(input, req.data);
      await this.run([input, output, ...EBOOK_CONVERT_ARGS], dir, req.signal);
      const st = await fsp.stat(output).catch(() => null);
      if (!st) throw new ConvertError("failed", "The converter made no EPUB.");
      if (st.size > this.limits.maxOutputBytes) throw tooBig(this.limits);
      return checkOutput(await fsp.readFile(output), this.limits);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  }

  private run(args: string[], cwd: string, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      // Its own process group, so a timeout also stops the helpers Calibre starts.
      const child = spawn(this.command, args, {
        cwd,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, QT_QPA_PLATFORM: "offscreen", HOME: cwd },
      });
      try {
        if (child.pid) os.setPriority(child.pid, 19);
      } catch {
        // not allowed here: normal priority
      }
      let err = "";
      let why: ConvertError | null = null;
      const kill = (e: ConvertError) => {
        why ??= e;
        try {
          if (child.pid) process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      };
      const timer = setTimeout(() => kill(new ConvertError("timeout", `The conversion took longer than ${Math.round(this.limits.timeoutMs / 1000)} s.`)), this.limits.timeoutMs);
      const onAbort = () => kill(new ConvertError("aborted", "Stopped"));
      signal?.addEventListener("abort", onAbort, { once: true });
      // Calibre logs to both; only the end matters (the reason it stopped).
      const keep = (d: Buffer) => {
        err = (err + d.toString()).slice(-8000);
      };
      child.stdout.on("data", keep);
      child.stderr.on("data", keep);
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      child.on("error", (e: NodeJS.ErrnoException) => {
        done();
        reject(new ConvertError(e.code === "ENOENT" ? "unreachable" : "failed", e.code === "ENOENT" ? `${this.command} was not found.` : e.message));
      });
      child.on("close", (code) => {
        done();
        if (why) reject(why);
        else if (code === 0) resolve();
        else reject(new ConvertError("failed", lastLine(err) || `ebook-convert exited with ${code}.`));
      });
    });
  }
}

/** The most telling line of Calibre's error output (the last non-empty one). */
export function lastLine(s: string): string {
  const lines = s.split("\n").map((l) => l.trim()).filter(Boolean);
  // The message of the exception that stopped Calibre, without the traceback around it.
  for (const l of [...lines].reverse()) {
    const m = /^[\w.]*(?:Error|Exception): (.+)$/.exec(l);
    if (m) return m[1]!.slice(0, 500);
  }
  return (lines.at(-1) ?? "").slice(0, 500);
}

/** Lets one conversion run at a time; the others wait their turn. */
export function serial(c: Converter): Converter {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    kind: c.kind,
    convert(req) {
      const run = tail.then(() => c.convert(req));
      tail = run.catch(() => {});
      return run;
    },
  };
}

/** The configured converter, or null when conversion is off (neither CONVERTER_URL nor EBOOK_CONVERT_PATH). */
export function createConverter(cfg: ConverterConfig, fetchImpl?: typeof fetch): Converter | null {
  if (cfg.url) return serial(new SidecarConverter(cfg.url, cfg, fetchImpl));
  if (cfg.command) return serial(new LocalConverter(cfg.command, cfg));
  return null;
}
