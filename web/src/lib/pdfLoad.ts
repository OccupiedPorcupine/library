/**
 * How PDFs are fetched (#69): only the pieces pdf.js asks for, kept on the device.
 *
 * pdf.js normally opens a streaming request for the whole file next to its range requests, and goes
 * on to fetch the rest in the background; for a 500-page scan that is the whole book before page 1
 * shows. Here a `PDFDataRangeTransport` serves every request from the chunk store (memory, then
 * the Cache API, then one range request to the server), so only what is read is downloaded, and
 * reopening a book or jumping back costs no network.
 */
import { api } from "./api";
import { BLOCK, openBook, peek, removeBook } from "./chunkStore";

/** pdf.js range size: one store block. */
export const RANGE_CHUNK = BLOCK;

/** Plain options (no transport): used when the server can't do ranges or the store fails. */
function plainSource(bookId: string) {
  return { url: api.fileUrl(bookId), disableStream: true, disableAutoFetch: true, rangeChunkSize: RANGE_CHUNK };
}

class StaleFileError extends Error {}

/** One range request; returns the bytes and the file's ETag and total size from the response headers. */
async function fetchPart(url: string, start: number, endExclusive: number) {
  const res = await fetch(url, { headers: { Range: `bytes=${start}-${endExclusive - 1}` } });
  if (res.status !== 206) throw new Error(res.status === 200 ? "The server does not support range requests" : `Could not load the file (${res.status})`);
  const total = Number(/\/(\d+)$/.exec(res.headers.get("content-range") ?? "")?.[1]);
  return { data: new Uint8Array(await res.arrayBuffer()), etag: res.headers.get("etag") ?? "", total };
}

/**
 * Source for `pdfjs.getDocument()`. `etagHint` is the file's ETag from the book's details: with it
 * and a stored copy, opening needs no network at all.
 */
export async function pdfSource(bookId: string, etagHint?: string) {
  const url = api.fileUrl(bookId);
  try {
    const { PDFDataRangeTransport } = await import("pdfjs-dist");
    // The first block: from the store if this version was read before, else from the server (which
    // also tells us the size and the ETag that is current now).
    const stored = await peek(bookId);
    let etag: string;
    let length: number;
    let head: Uint8Array | null = null;
    if (stored && etagHint && stored.etag === etagHint) {
      ({ etag, length } = stored);
    } else {
      const part = await fetchPart(url, 0, BLOCK);
      if (!part.etag || !part.total) throw new Error("No ETag or size from the server");
      etag = part.etag;
      length = part.total;
      head = part.data;
    }
    const chunks = await openBook(bookId, etag, length, async (start, end) => {
      const part = await fetchPart(url, start, end);
      if (part.etag !== etag) throw new StaleFileError("The book changed on the server");
      return part.data;
    });
    if (head && head.length === Math.min(BLOCK, length)) chunks.put(0, head);
    const initial = await chunks.getRange(0, Math.min(BLOCK, length));

    class Transport extends PDFDataRangeTransport {
      constructor() {
        super(length, initial);
      }
      requestDataRange(begin: number, end: number) {
        chunks.getRange(begin, end).then(
          (data) => this.onDataRange(begin, data),
          (e) => {
            if (e instanceof StaleFileError) {
              // The server rewrote the file (its background clean-up) while this copy was open:
              // what is stored no longer fits, so drop it and open the book afresh, once.
              void removeBook(bookId);
              const mark = `pdf-reload:${bookId}`;
              if (!sessionStorage.getItem(mark)) (sessionStorage.setItem(mark, "1"), location.reload());
            }
            console.warn("PDF range failed", e);
          },
        );
      }
    }
    return { range: new Transport(), rangeChunkSize: RANGE_CHUNK, disableAutoFetch: true, disableStream: true };
  } catch (e) {
    console.warn("PDF chunk store unavailable, loading directly", e);
    return plainSource(bookId);
  }
}
