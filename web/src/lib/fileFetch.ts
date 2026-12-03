/** Range requests for a book's file, shared by the PDF loader (#69) and the offline downloader (#13). */

/** The server's copy changed (its ETag is not the one we started with). */
export class StaleFileError extends Error {}

/** One range request; returns the bytes and the file's ETag and total size from the response headers. */
export async function fetchPart(url: string, start: number, endExclusive: number, signal?: AbortSignal) {
  const res = await fetch(url, { headers: { Range: `bytes=${start}-${endExclusive - 1}` }, signal });
  if (res.status !== 206) throw new Error(res.status === 200 ? "The server does not support range requests" : `Could not load the file (${res.status})`);
  const total = Number(/\/(\d+)$/.exec(res.headers.get("content-range") ?? "")?.[1]);
  return { data: new Uint8Array(await res.arrayBuffer()), etag: res.headers.get("etag") ?? "", total };
}
