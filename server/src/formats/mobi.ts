/**
 * MOBI / AZW3 (KF8) metadata and cover (#3).
 *
 * Layout: a PalmDB header (78 bytes) and record list, then record 0 holds a PalmDOC header (16 bytes),
 * the MOBI header and, when flagged, an EXTH block of tagged metadata. Images are stored as records
 * from the MOBI header's "first image" index on; EXTH 201 points at the cover relative to it.
 */
import { parseIsbn } from "../metadata/isbn.js";
import type { ExtractedMeta } from "./index.js";
import { sniffImage } from "./images.js";

/** About one printed page of a typical trade paperback (same as EPUB). */
const CHARS_PER_PAGE = 1800;
const NO_INDEX = 0xffffffff;

export interface MobiHeader {
  /** Offset of every PalmDB record in the file. */
  records: number[];
  /** PalmDOC compression: 1 none, 2 PalmDOC LZ77, 17480 HUFF/CDIC. */
  compression: number;
  textLength: number;
  textRecords: number;
  /** 0 none, 1 old Mobipocket, 2 Mobipocket DRM. */
  encryption: number;
  /** Offset of the MOBI header in the file (record 0 + 16), or -1 when there is none. */
  mobi: number;
  mobiLength: number;
  encoding: number;
}

/** Bounds of record i (up to the next record, or the end of the file). */
function record(data: Buffer, h: MobiHeader, i: number): Buffer | null {
  const start = h.records[i];
  if (start === undefined || start >= data.length) return null;
  const end = Math.min(h.records[i + 1] ?? data.length, data.length);
  return end > start ? data.subarray(start, end) : null;
}

export function isMobi(data: Buffer): boolean {
  return data.length >= 78 && data.toString("latin1", 60, 68) === "BOOKMOBI";
}

/** Reads the PalmDB record list and the record 0 headers. Throws on a file too damaged to read. */
export function readMobiHeader(data: Buffer): MobiHeader {
  if (!isMobi(data)) throw new Error("Not a MOBI file");
  const count = data.readUInt16BE(76);
  if (78 + count * 8 > data.length) throw new Error("Damaged MOBI record list");
  const records = Array.from({ length: count }, (_, i) => data.readUInt32BE(78 + i * 8));
  const r0 = records[0];
  if (r0 === undefined || r0 + 16 > data.length) throw new Error("Damaged MOBI header");
  const hasMobi = r0 + 24 <= data.length && data.toString("latin1", r0 + 16, r0 + 20) === "MOBI";
  return {
    records,
    compression: data.readUInt16BE(r0),
    textLength: data.readUInt32BE(r0 + 4),
    textRecords: data.readUInt16BE(r0 + 8),
    encryption: data.readUInt16BE(r0 + 12),
    mobi: hasMobi ? r0 + 16 : -1,
    mobiLength: hasMobi ? data.readUInt32BE(r0 + 20) : 0,
    encoding: hasMobi && r0 + 32 <= data.length ? data.readUInt32BE(r0 + 28) : 1252,
  };
}

/** True when the book is DRM-protected (any Mobipocket encryption). */
export function mobiEncrypted(data: Buffer): boolean {
  return readMobiHeader(data).encryption !== 0;
}

/** Windows LCIDs (low byte of the MOBI locale) for the languages most books are in. */
const LANGS: Record<number, string> = {
  1: "ar", 2: "bg", 3: "ca", 4: "zh", 5: "cs", 6: "da", 7: "de", 8: "el", 9: "en", 10: "es", 11: "fi", 12: "fr",
  13: "he", 14: "hu", 15: "is", 16: "it", 17: "ja", 18: "ko", 19: "nl", 20: "no", 21: "pl", 22: "pt", 24: "ro",
  25: "ru", 26: "hr", 27: "sk", 29: "sv", 30: "th", 31: "tr", 33: "id", 34: "uk", 37: "et", 38: "lv", 39: "lt",
  41: "fa", 42: "vi", 57: "hi",
};

const decoder = (encoding: number) => {
  try {
    return new TextDecoder(encoding === 65001 ? "utf-8" : "windows-1252");
  } catch {
    return new TextDecoder("latin1");
  }
};

/** PalmDOC LZ77 decompression of one text record. */
export function palmDocDecompress(src: Buffer): Buffer {
  const out: number[] = [];
  for (let i = 0; i < src.length; ) {
    const c = src[i++]!;
    if (c >= 1 && c <= 8) {
      for (let n = 0; n < c && i < src.length; n++) out.push(src[i++]!);
    } else if (c < 0x80) {
      out.push(c);
    } else if (c >= 0xc0) {
      out.push(0x20, c ^ 0x80);
    } else if (i < src.length) {
      const pair = (c << 8) | src[i++]!;
      const dist = (pair >> 3) & 0x7ff;
      const len = (pair & 7) + 3;
      if (dist === 0 || dist > out.length) break;
      for (let n = 0; n < len; n++) out.push(out[out.length - dist]!);
    }
  }
  return Buffer.from(out);
}

/** Removes the trailing entries KF8 and later MOBI files append to each text record. */
function trimTrailing(rec: Buffer, flags: number): Buffer {
  let end = rec.length;
  for (let bit = 1; bit < 16; bit++) {
    if (!(flags & (1 << bit))) continue;
    let size = 0;
    for (let i = Math.max(0, end - 4); i < end; i++) {
      if (rec[i]! & 0x80) size = 0;
      size = (size << 7) | (rec[i]! & 0x7f);
    }
    end = Math.max(0, end - size);
  }
  if (flags & 1 && end > 0) end = Math.max(0, end - ((rec[end - 1]! & 3) + 1));
  return rec.subarray(0, end);
}

const stripHtml = (s: string) =>
  s
    .replace(/<(head|style|script)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/\s+/g, " ")
    .trim();

export async function extractMobi(data: Buffer): Promise<ExtractedMeta> {
  const h = readMobiHeader(data);
  if (h.mobi < 0) return {};
  const at = (off: number) => (h.mobi + off + 4 <= data.length ? data.readUInt32BE(h.mobi + off) : NO_INDEX);
  const r0 = h.records[0]!;
  const dec = decoder(h.encoding);
  const meta: ExtractedMeta = {};

  // Full name, from record 0.
  const nameOff = at(0x44);
  const nameLen = at(0x48);
  if (nameOff !== NO_INDEX && nameLen > 0 && r0 + nameOff + nameLen <= data.length) {
    meta.title = dec.decode(data.subarray(r0 + nameOff, r0 + nameOff + nameLen)).trim() || undefined;
  }
  const locale = at(0x4c);
  if (locale !== NO_INDEX) meta.language = LANGS[locale & 0xff];
  const firstImage = at(0x5c);

  // EXTH records (flag 0x40), right after the MOBI header.
  const authors: string[] = [];
  const subjects: string[] = [];
  let coverOffset: number | undefined;
  let thumbOffset: number | undefined;
  if (at(0x70) !== NO_INDEX && at(0x70) & 0x40) {
    let p = h.mobi + h.mobiLength;
    if (p + 12 <= data.length && data.toString("latin1", p, p + 4) === "EXTH") {
      const count = data.readUInt32BE(p + 8);
      p += 12;
      for (let i = 0; i < count && p + 8 <= data.length; i++) {
        const type = data.readUInt32BE(p);
        const len = data.readUInt32BE(p + 4);
        if (len < 8 || p + len > data.length) break;
        const body = data.subarray(p + 8, p + len);
        const str = () => dec.decode(body).trim();
        switch (type) {
          case 100:
            if (str()) authors.push(str());
            break;
          case 101:
            meta.publisher = str() || undefined;
            break;
          case 103:
            meta.description = stripHtml(str()) || undefined;
            break;
          case 104: {
            const isbn = parseIsbn(str());
            if (isbn) {
              meta.isbn13 = isbn.isbn13;
              meta.isbn10 = isbn.isbn10;
            }
            break;
          }
          case 105:
            for (const s of str().split(/;/)) if (s.trim()) subjects.push(s.trim());
            break;
          case 106:
            meta.published = str().slice(0, 10) || undefined;
            break;
          case 201:
            if (body.length >= 4) coverOffset = body.readUInt32BE(0);
            break;
          case 202:
            if (body.length >= 4) thumbOffset = body.readUInt32BE(0);
            break;
          case 503:
            meta.title = str() || meta.title;
            break;
          case 524:
            meta.language = str() || meta.language;
            break;
        }
        p += len;
      }
    }
  }
  if (authors.length) meta.author = [...new Set(authors)].join(", ");
  if (subjects.length) meta.subjects = [...new Set(subjects)];

  // Cover: EXTH 201 (else the thumbnail, 202), counted from the first image record.
  if (firstImage !== NO_INDEX) {
    for (const off of [coverOffset, thumbOffset]) {
      if (off === undefined || off === NO_INDEX) continue;
      const img = record(data, h, firstImage + off);
      const type = img && sniffImage(img);
      if (img && type) {
        meta.cover = { data: Buffer.from(img), ...type };
        break;
      }
    }
  }

  // The opening text for the AI pass, and a page estimate: the text length scaled by how much of the
  // sample is text rather than markup. HUFF/CDIC compression is rare and not read.
  if (h.encryption === 0 && (h.compression === 1 || h.compression === 2)) {
    const flags = h.mobiLength >= 0xe4 && h.mobi + 0xe4 <= data.length ? data.readUInt16BE(h.mobi + 0xe2) : 0;
    let html = "";
    for (let i = 1; i <= h.textRecords && i < h.records.length && html.length < 16000; i++) {
      const rec = record(data, h, i);
      if (!rec) break;
      const raw = trimTrailing(rec, flags);
      html += dec.decode(h.compression === 2 ? palmDocDecompress(raw) : raw);
    }
    const text = stripHtml(html);
    meta.sampleText = text.slice(0, 8000) || undefined;
    if (text && h.textLength > 0) {
      meta.pageCount = Math.max(1, Math.round((h.textLength * Math.min(1, text.length / html.length)) / CHARS_PER_PAGE));
      meta.pageCountEstimated = true;
    }
  }
  return meta;
}
