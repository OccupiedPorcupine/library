/**
 * Storage timing for experiment #74 (is a server-side cache in front of NAS/S3 worth it?), off by default.
 *
 * With STORAGE_TIMING=true every storage read made while answering a request is timed: how long until the
 * first byte came back from storage (local disk, NAS mount or S3), how long the whole read took, and how many
 * bytes it returned. The totals go out as a `Server-Timing` header, so the browser (devtools, Resource Timing,
 * the harness in scripts/perf) can set them against the time the whole request took end to end. With
 * STORAGE_TIMING_LOG=true each request with storage reads also gets a log line.
 *
 * It wraps the Storage interface, so every driver is covered, and requests are told apart with
 * AsyncLocalStorage. Background work (jobs, scans) runs outside any request and is not timed.
 *
 * Ranged reads up to BUFFER_MAX are read in full before the response starts, so the header can carry their
 * total read time. That moves the storage read in front of the response headers; the bytes and the total time
 * are the same. Bigger or whole-file reads are streamed as usual: the header then has only the time to open
 * them, and the log line (written when the response is done) has the full numbers.
 *
 * When off, nothing here runs: the storage is not wrapped and no hooks are added.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { PassThrough, pipeline, Transform } from "node:stream";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ByteRange, Storage, StoredObject } from "./storage/index.js";

export interface StorageTimingOptions {
  /** Add the Server-Timing header. */
  header: boolean;
  /** Also log one line per request that read from storage. */
  log: boolean;
}

export interface StorageRead {
  key: string;
  range?: ByteRange;
  /** Until the driver handed back a stream (stat / S3 GetObject response headers). */
  openMs: number;
  /** Until the first byte arrived, counted from the start of the read; null while unknown. */
  ttfbMs: number | null;
  /** Until the last byte arrived; null while the read is still streaming. */
  readMs: number | null;
  bytes: number;
}

interface RequestTiming {
  t0: number;
  reads: StorageRead[];
}

/** Ranged reads up to this size are read whole before the response starts (pdf.js asks for 256 KB blocks). */
export const BUFFER_MAX = 16 * 1024 * 1024;

const als = new AsyncLocalStorage<RequestTiming>();
const now = () => performance.now();
const ms = (n: number) => Math.round(n * 10) / 10;

/** Times `get()` of the given storage while a request is being answered; everything else passes through. */
export function timedStorage(inner: Storage): Storage {
  const timed: Storage = {
    name: inner.name,
    check: () => inner.check(),
    put: (key, body, type) => inner.put(key, body, type),
    head: (key) => inner.head(key),
    delete: (key) => inner.delete(key),
    list: (prefix) => inner.list(prefix),
    get: (key, range) => {
      const ctx = als.getStore();
      return ctx ? timedGet(inner, ctx, key, range) : inner.get(key, range);
    },
  };
  if (inner.putFile) timed.putFile = (key, file, type) => inner.putFile!(key, file, type);
  if (inner.watch) timed.watch = (onChange) => inner.watch!(onChange);
  if (inner.removeEmptyFolder) timed.removeEmptyFolder = (prefix) => inner.removeEmptyFolder!(prefix);
  return timed;
}

async function timedGet(inner: Storage, ctx: RequestTiming, key: string, range?: ByteRange): Promise<StoredObject> {
  const t0 = now();
  const obj = await inner.get(key, range);
  const read: StorageRead = { key, range, openMs: now() - t0, ttfbMs: null, readMs: null, bytes: 0 };
  ctx.reads.push(read);
  const length = range ? range.end - range.start + 1 : obj.size;
  if (range && length <= BUFFER_MAX) {
    const chunks: Buffer[] = [];
    for await (const c of obj.stream) {
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array);
      if (read.ttfbMs === null) read.ttfbMs = now() - t0;
      chunks.push(buf);
      read.bytes += buf.length;
    }
    read.readMs = now() - t0;
    read.ttfbMs ??= read.readMs;
    return { ...obj, stream: new PassThrough().end(Buffer.concat(chunks)) };
  }
  const meter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      if (read.ttfbMs === null) read.ttfbMs = now() - t0;
      read.bytes += chunk.length;
      cb(null, chunk);
    },
    flush(cb) {
      read.readMs = now() - t0;
      cb();
    },
  });
  // The client going away destroys the meter, which closes the storage stream too.
  pipeline(obj.stream, meter, () => {});
  return { ...obj, stream: meter };
}

/** Sums the reads of one request; reads still streaming count only what is known so far. */
export function summarize(reads: StorageRead[]) {
  const finished = reads.filter((r) => r.readMs !== null);
  return {
    reads: reads.length,
    streaming: reads.length - finished.length,
    bytes: reads.reduce((s, r) => s + r.bytes, 0),
    // The reads of one request run one after another (zip tail, directory, entry), so their times add up.
    readMs: finished.reduce((s, r) => s + r.readMs!, 0),
    openMs: reads.reduce((s, r) => s + r.openMs, 0),
    ttfbMs: reads[0]?.ttfbMs ?? null,
  };
}

/** The Server-Timing value for one request's reads, e.g. `storage;dur=4.2;desc="reads=1 bytes=262144", storage-ttfb;dur=1.3, app;dur=6.0`. */
export function serverTimingHeader(reads: StorageRead[], appMs: number): string {
  const s = summarize(reads);
  const parts: string[] = [];
  if (s.streaming === 0) parts.push(`storage;dur=${ms(s.readMs)};desc="reads=${s.reads} bytes=${s.bytes}"`);
  else parts.push(`storage-open;dur=${ms(s.openMs)};desc="reads=${s.reads} streaming=${s.streaming}"`);
  if (s.ttfbMs !== null) parts.push(`storage-ttfb;dur=${ms(s.ttfbMs)}`);
  parts.push(`app;dur=${ms(appMs)}`);
  return parts.join(", ");
}

const timings = new WeakMap<FastifyRequest, RequestTiming>();

/** Adds the hooks: one timing context per request, the header on the way out, and the optional log line. */
export function registerStorageTiming(app: FastifyInstance, opts: StorageTimingOptions) {
  app.addHook("onRequest", (req, _reply, done) => {
    const ctx: RequestTiming = { t0: now(), reads: [] };
    timings.set(req, ctx);
    als.run(ctx, done);
  });
  if (opts.header) {
    app.addHook("onSend", async (req, reply, payload) => {
      const ctx = timings.get(req);
      if (ctx?.reads.length) reply.header("Server-Timing", serverTimingHeader(ctx.reads, now() - ctx.t0));
      return payload;
    });
  }
  if (opts.log) {
    app.addHook("onResponse", async (req, reply) => {
      const ctx = timings.get(req);
      if (!ctx?.reads.length) return;
      const s = summarize(ctx.reads);
      req.log.info(
        {
          storageTiming: {
            url: req.url,
            status: reply.statusCode,
            reads: s.reads,
            bytes: s.bytes,
            ttfbMs: s.ttfbMs === null ? null : ms(s.ttfbMs),
            readMs: ms(s.readMs),
            totalMs: ms(now() - ctx.t0),
          },
        },
        "storage timing",
      );
    });
  }
}
