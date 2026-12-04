/** Small MOBI files built in memory for tests (not a test file itself). */

export interface MobiOptions {
  /** Full name stored in record 0. */
  name?: string;
  /** EXTH records: [type, value]. Numbers are stored as 4-byte integers. */
  exth?: [number, string | number][];
  /** Text record contents (already compressed as `compression` says). */
  text?: Buffer[];
  compression?: number;
  /** Uncompressed text length for the PalmDOC header (defaults to the sum of `text`). */
  textLength?: number;
  /** Image records, after the text. */
  images?: Buffer[];
  encryption?: number;
  /** Windows LCID of the book's language (9 = English). */
  locale?: number;
  /** 65001 (UTF-8) or 1252. */
  encoding?: number;
  /** Extra record data flags; each text record then needs matching trailing bytes. */
  extraFlags?: number;
  /** Database name in the PalmDB header. */
  dbName?: string;
}

const MOBI_HEADER_LENGTH = 0xe8;

export function mobi(o: MobiOptions = {}): Buffer {
  const enc = o.encoding ?? 65001;
  const str = (s: string) => (enc === 65001 ? Buffer.from(s, "utf8") : Buffer.from(s, "latin1"));
  const text = o.text ?? [Buffer.from("<html><body><p>Hello reader.</p></body></html>")];
  const images = o.images ?? [];

  // EXTH block
  const exthRecs = (o.exth ?? []).map(([type, v]) => {
    const body = typeof v === "number" ? Buffer.alloc(4) : str(v);
    if (typeof v === "number") body.writeUInt32BE(v);
    const head = Buffer.alloc(8);
    head.writeUInt32BE(type, 0);
    head.writeUInt32BE(8 + body.length, 4);
    return Buffer.concat([head, body]);
  });
  let exth = Buffer.alloc(0);
  if (exthRecs.length) {
    const recs = Buffer.concat(exthRecs);
    const pad = (4 - (recs.length % 4)) % 4;
    const head = Buffer.alloc(12);
    head.write("EXTH", 0, "latin1");
    head.writeUInt32BE(12 + recs.length + pad, 4);
    head.writeUInt32BE(exthRecs.length, 8);
    exth = Buffer.concat([head, recs, Buffer.alloc(pad)]);
  }

  const name = str(o.name ?? "Untitled");
  const r0 = Buffer.alloc(16 + MOBI_HEADER_LENGTH + exth.length + name.length + 4);
  // PalmDOC header
  r0.writeUInt16BE(o.compression ?? 1, 0);
  r0.writeUInt32BE(o.textLength ?? text.reduce((n, t) => n + t.length, 0), 4);
  r0.writeUInt16BE(text.length, 8);
  r0.writeUInt16BE(4096, 10);
  r0.writeUInt16BE(o.encryption ?? 0, 12);
  // MOBI header
  const m = 16;
  r0.write("MOBI", m, "latin1");
  r0.writeUInt32BE(MOBI_HEADER_LENGTH, m + 4);
  r0.writeUInt32BE(2, m + 8);
  r0.writeUInt32BE(enc, m + 12);
  r0.writeUInt32BE(6, m + 20);
  r0.writeUInt32BE(16 + MOBI_HEADER_LENGTH + exth.length, m + 0x44);
  r0.writeUInt32BE(name.length, m + 0x48);
  r0.writeUInt32BE(o.locale ?? 9, m + 0x4c);
  r0.writeUInt32BE(images.length ? 1 + text.length : 0xffffffff, m + 0x5c);
  r0.writeUInt32BE(exth.length ? 0x40 : 0, m + 0x70);
  r0.writeUInt16BE(o.extraFlags ?? 0, m + 0xe2);
  exth.copy(r0, m + MOBI_HEADER_LENGTH);
  name.copy(r0, m + MOBI_HEADER_LENGTH + exth.length);

  const records = [r0, ...text, ...images];
  const listEnd = 78 + records.length * 8 + 2;
  const header = Buffer.alloc(listEnd);
  header.write((o.dbName ?? "Untitled").slice(0, 31), 0, "latin1");
  header.write("BOOKMOBI", 60, "latin1");
  header.writeUInt16BE(records.length, 76);
  let off = listEnd;
  records.forEach((r, i) => {
    header.writeUInt32BE(off, 78 + i * 8);
    header.writeUInt32BE(i * 2, 78 + i * 8 + 4);
    off += r.length;
  });
  return Buffer.concat([header, ...records]);
}
