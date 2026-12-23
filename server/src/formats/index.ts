import path from "node:path";
import type { ConvertOnlyFormat, Format } from "../db.js";
import { extractEpub } from "./epub.js";
import { extractFb2 } from "./fb2.js";
import { extractCbz } from "./cbz.js";
import { extractMobi } from "./mobi.js";
import { extractPdf } from "./pdf.js";

/** One table-of-contents line. `href` is used by reflowable formats, `page` (1-based) by fixed-layout ones. */
export interface TocEntry {
  title: string;
  level: number;
  href?: string;
  page?: number;
}

export interface ExtractedMeta {
  title?: string;
  subtitle?: string;
  author?: string;
  series?: string;
  seriesIndex?: number;
  description?: string;
  publisher?: string;
  published?: string;
  pageCount?: number;
  /** pageCount is an estimate from the text length, not the printed page count. */
  pageCountEstimated?: boolean;
  language?: string;
  isbn10?: string | null;
  isbn13?: string;
  subjects?: string[];
  toc?: TocEntry[];
  /** Text from the opening pages (title and copyright pages), for the AI pass. */
  sampleText?: string;
  cover?: { data: Buffer; ext: string; contentType: string };
}

export const CONTENT_TYPES: Record<Format, string> = {
  epub: "application/epub+zip",
  pdf: "application/pdf",
  cbz: "application/vnd.comicbook+zip",
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  mobi: "application/x-mobipocket-ebook",
  azw3: "application/vnd.amazon.ebook",
  fb2: "application/x-fictionbook+xml",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  odt: "application/vnd.oasis.opendocument.text",
  rtf: "application/rtf",
  djvu: "image/vnd.djvu",
  lit: "application/x-ms-reader",
  pdb: "application/vnd.palm",
  chm: "application/vnd.ms-htmlhelp",
};

const EXT: Record<string, Format> = {
  ".epub": "epub",
  ".pdf": "pdf",
  ".cbz": "cbz",
  ".txt": "txt",
  ".md": "md",
  ".markdown": "md",
  ".mobi": "mobi",
  ".azw3": "azw3",
  ".azw": "azw3",
  ".fb2": "fb2",
};

/** Formats only a converter can make readable (#15). They are imported only when one is set up. */
const CONVERT_EXT: Record<string, ConvertOnlyFormat> = {
  ".docx": "docx",
  ".odt": "odt",
  ".rtf": "rtf",
  ".djvu": "djvu",
  ".djv": "djvu",
  ".lit": "lit",
  ".pdb": "pdb",
  ".chm": "chm",
};

const CONVERT_ONLY = new Set<string>(Object.values(CONVERT_EXT));
export const isConvertOnly = (f: string): f is ConvertOnlyFormat => CONVERT_ONLY.has(f);

/** Detects the format from magic bytes, falling back to the extension. */
export function detectFormat(fileName: string, head: Buffer): Format | null {
  const lower = path.extname(fileName).toLowerCase();
  const ext = EXT[lower] ?? CONVERT_EXT[lower] ?? null;
  const latin = (from: number, to: number) => head.subarray(from, to).toString("latin1");
  if (latin(0, 5) === "%PDF-") return "pdf";
  if (head.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) {
    // ZIP container: EPUB and ODT declare their mimetype as the first entry.
    if (latin(30, 58) === "mimetypeapplication/epub+zip") return "epub";
    if (latin(30, 77) === "mimetypeapplication/vnd.oasis.opendocument.text") return "odt";
    // A Word file is a zip too; without this it would be taken for a comic.
    if (ext === "docx" || ext === "odt") return ext;
    return ext === "epub" ? "epub" : "cbz";
  }
  if (latin(60, 68) === "BOOKMOBI") return ext === "azw3" ? "azw3" : "mobi";
  // Formats only the converter reads (#15), told apart by their own signatures where they have one.
  if (latin(0, 5) === "{\\rtf") return "rtf";
  if (latin(0, 8) === "AT&TFORM") return "djvu";
  if (latin(0, 8) === "ITOLITLS") return "lit";
  if (latin(0, 4) === "ITSF") return "chm";
  return ext;
}

export function titleFromFileName(fileName: string): string {
  return path
    .basename(fileName, path.extname(fileName))
    .replace(/[_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export async function extractMeta(format: Format, data: Buffer): Promise<ExtractedMeta> {
  try {
    switch (format) {
      case "epub":
        return await extractEpub(data);
      case "cbz":
        return await extractCbz(data);
      case "pdf":
        return await extractPdf(data);
      case "mobi":
      case "azw3":
        return await extractMobi(data);
      case "fb2":
        return await extractFb2(data);
      case "txt":
      case "md":
        return { sampleText: data.subarray(0, 8000).toString("utf8") };
      default:
        return {};
    }
  } catch {
    // Broken metadata should never block an upload.
    return {};
  }
}

/** Whether a file name looks importable; with a converter set up (#15), formats only it can read count too. */
export function isSupported(fileName: string, withConverter = false): boolean {
  const ext = path.extname(fileName).toLowerCase();
  return ext in EXT || (withConverter && ext in CONVERT_EXT);
}
