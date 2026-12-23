/**
 * EPUB text for search (#71). The reader loads chapters on demand, so searching in the browser means
 * fetching every chapter. Instead this job step stores each spine section's plain text in the same FTS5
 * index as PDF pages (`page_text`, with "page" = the section's index), and the reader then loads only the
 * sections that have hits.
 *
 * The index MUST be the section's position in foliate-js's `book.sections` (epub.js `init()`): every spine
 * `<itemref>` in document order, `linear="no"` ones included, minus itemrefs whose idref has no manifest
 * item. Paths are resolved the way foliate resolves them (`resolveURL` against the OPF path).
 *
 * Entries are read with range reads through Storage (the same capped reader as the entry route), so a big
 * image-heavy EPUB is not loaded whole. Markup is stripped with a linear scanner; nothing is executed or
 * parsed as a DOM. Anything unusual (zip64, a missing OPF, a section over the size cap) skips the book: its
 * status row is never written, so the reader keeps searching in the browser as before.
 */
import { XMLParser } from "fast-xml-parser";
import type { Db } from "./db.js";
import { readDirectory, readEntry, storageRange, ZipUnsupported, type ReadRange, type ZipDirectory } from "./entries.js";
import type { TocEntry } from "./formats/index.js";
import type { JobStep } from "./jobs.js";
import { tidy } from "./pageText.js";

/** Rows are written in batches of this many, so a 2,000-section book doesn't hold all its text at once. */
const BATCH = 25;
/** More spine items than this is not a book. */
const MAX_SECTIONS = 10_000;
/** container.xml and the OPF. */
const MAX_PACKAGE_BYTES = 8 * 1024 * 1024;
/** A single section document. Bigger ones skip the book (searching it in the browser still works). */
const MAX_SECTION_BYTES = 16 * 1024 * 1024;
/** All text of one book. */
const MAX_BOOK_CHARS = 64 * 1024 * 1024;

/** Book is not indexed; the reader keeps searching in the browser. */
class Skip extends Error {}

// No entity processing: a DOCTYPE can't expand anything, and the few attribute values we read are decoded by hand.
const xml = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@",
  removeNSPrefix: true,
  processEntities: false,
  parseTagValue: false,
  isArray: (name) => ["rootfile", "item", "itemref", "manifest", "spine"].includes(name),
});
type Node = Record<string, unknown>;
const arr = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const xmlAttr = (v: unknown): string | undefined =>
  typeof v === "string" ? v.replace(/&(lt|gt|quot|apos|amp);/g, (_, e: string) => ({ lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" })[e]!) : undefined;

/** foliate-js epub.js `resolveURL`, so section paths match the names foliate asks the loader for. */
export function resolveURL(url: string, relativeTo: string): string | null {
  try {
    url = url.replace(/%2c/, ",");
    // foliate returns a URL object here, which no entry is named after.
    if (relativeTo.includes(":") && !relativeTo.startsWith("OEBPS")) return null;
    const root = "https://invalid.invalid/";
    const obj = new URL(url, root + relativeTo);
    obj.search = "";
    return decodeURI(obj.href.replace(root, ""));
  } catch {
    return url;
  }
}

export interface SpineSection {
  /** Archive path, as foliate's `section.id`; null when foliate couldn't load it either. */
  href: string | null;
  mediaType: string;
}

/** The package document's path, from META-INF/container.xml (foliate takes the first OPF rootfile). */
export function opfPathOf(containerXml: string): string {
  const rootfiles = arr(((xml.parse(containerXml)?.container as Node | undefined)?.rootfiles as Node | undefined)?.rootfile as Node[]);
  const opfPath = xmlAttr(rootfiles.find((r) => r["@media-type"] === "application/oebps-package+xml")?.["@full-path"]);
  if (!opfPath) throw new Skip("no package document");
  return opfPath;
}

/** The sections of an EPUB in foliate's `book.sections` order. */
export function spineSections(opfPath: string, opfText: string): SpineSection[] {
  const pkg = xml.parse(opfText)?.package as Node | undefined;
  const manifest = arr((arr(pkg?.manifest as Node[])[0] as Node | undefined)?.item as Node[]);
  const itemrefs = arr((arr(pkg?.spine as Node[])[0] as Node | undefined)?.itemref as Node[]);
  if (itemrefs.length > MAX_SECTIONS) throw new Skip("too many sections");
  const byId = new Map<string, Node>();
  for (const it of manifest) {
    const id = xmlAttr(it["@id"]);
    if (id !== undefined && !byId.has(id)) byId.set(id, it); // foliate: manifest.find(), the first one wins
  }
  const sections: SpineSection[] = [];
  for (const ref of itemrefs) {
    const item = byId.get(xmlAttr(ref["@idref"]) ?? "");
    if (!item) continue; // foliate drops these, so later indices shift down
    const href = xmlAttr(item["@href"]);
    sections.push({ href: href === undefined ? null : resolveURL(href, opfPath), mediaType: xmlAttr(item["@media-type"]) ?? "" });
  }
  return sections;
}

// --- markup to text ---------------------------------------------------------------------------------------

/** Tags that separate words; any other tag joins the text either side (as foliate's search sees it). */
const BLOCK = new Set(
  "address article aside blockquote body br caption dd details div dl dt figcaption figure footer h1 h2 h3 h4 h5 h6 header hr li main nav ol p pre section summary table tbody td tfoot th thead title tr ul".split(" "),
);
/** Elements whose content is never text (foliate's text walker rejects script and style). */
const SKIP = new Set(["script", "style", "head", "template"]);

const LATIN1 =
  "nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml";
const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'",
  mdash: "—", ndash: "–", hellip: "…", lsquo: "‘", rsquo: "’", sbquo: "‚", ldquo: "“",
  rdquo: "”", bdquo: "„", bull: "•", trade: "™", euro: "€", OElig: "Œ", oelig: "œ",
  Scaron: "Š", scaron: "š", Yuml: "Ÿ", fnof: "ƒ", circ: "ˆ", tilde: "˜", ensp: " ",
  emsp: " ", thinsp: " ", zwnj: "‌", zwj: "‍", lrm: "‎", rlm: "‏", dagger: "†",
  Dagger: "‡", permil: "‰", lsaquo: "‹", rsaquo: "›", prime: "′", Prime: "″",
};
LATIN1.split(" ").forEach((name, i) => (ENTITIES[name] = String.fromCharCode(160 + i)));

const decodeEntities = (s: string) =>
  s.indexOf("&") < 0
    ? s
    : s.replace(/&(#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});/g, (all, e: string) => {
        if (e[0] !== "#") return ENTITIES[e] ?? all;
        const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return n > 0 && n <= 0x10ffff && (n < 0xd800 || n > 0xdfff) ? String.fromCodePoint(n) : "";
      });

/** Index just past the `>` that ends the tag starting before `from`; quotes only count after `=`. */
function tagEnd(src: string, from: number): number {
  let quote = "";
  let afterEq = false;
  for (let k = from; k < src.length; k++) {
    const ch = src[k]!;
    if (quote) {
      if (ch === quote) quote = "";
    } else if ((ch === '"' || ch === "'") && afterEq) quote = ch;
    else if (ch === ">") return k + 1;
    if (!quote && ch !== " " && ch !== "\t" && ch !== "\n" && ch !== "\r") afterEq = ch === "=";
  }
  return src.length;
}

/**
 * The text of an (X)HTML or SVG document the way foliate's in-book search sees it: the text of `<body>` (the
 * whole document when it has none), without script, style or comments, entities decoded, whitespace
 * collapsed. Invisible format characters (soft hyphens, zero-width spaces) are dropped, as foliate's search
 * ignores them. Linear in the input, whatever it contains.
 */
export function markupText(src: string): string {
  const lower = src.toLowerCase();
  let i = 0;
  let end = src.length;
  const body = lower.indexOf("<body");
  if (body >= 0) {
    i = tagEnd(src, body + 5);
    const close = lower.lastIndexOf("</body");
    if (close >= i) end = close;
  }
  const out: string[] = [];
  while (i < end) {
    const lt = src.indexOf("<", i);
    const stop = lt < 0 || lt >= end ? end : lt;
    if (stop > i) out.push(decodeEntities(src.slice(i, stop)));
    if (stop >= end) break;
    i = stop;
    if (src.startsWith("<!--", i)) {
      const c = src.indexOf("-->", i + 4);
      i = c < 0 ? end : c + 3;
      continue;
    }
    if (src.startsWith("<![CDATA[", i)) {
      const c = src.indexOf("]]>", i + 9);
      out.push(src.slice(i + 9, c < 0 ? end : Math.min(c, end)));
      i = c < 0 ? end : c + 3;
      continue;
    }
    if (src[i + 1] === "!" || src[i + 1] === "?") {
      const c = src.indexOf(">", i);
      i = c < 0 ? end : c + 1;
      continue;
    }
    const m = /^<(\/?)([A-Za-z][\w:.-]{0,63})/.exec(src.slice(i, i + 66));
    if (!m) {
      out.push("<"); // a lone "<" is text
      i++;
      continue;
    }
    const rawName = m[2]!.toLowerCase();
    const name = rawName.slice(rawName.lastIndexOf(":") + 1);
    const gt = tagEnd(src, i + m[0].length);
    const selfClosing = src[gt - 2] === "/";
    i = gt;
    if (!m[1] && !selfClosing && SKIP.has(name)) {
      const c = lower.indexOf(`</${rawName}`, i);
      i = c < 0 ? end : tagEnd(src, c + 2 + rawName.length);
      continue;
    }
    if (BLOCK.has(name)) out.push(" ");
  }
  return tidy(out.join("").replace(/\p{Cf}/gu, ""));
}

// --- the job step -----------------------------------------------------------------------------------------

const TEXT_TYPES = /^(application\/xhtml\+xml|text\/html|application\/xml|text\/xml|image\/svg\+xml)$/;

/** Each section's text, one at a time. Throws Skip when the book can't be indexed completely. */
export async function* sectionTexts(read: ReadRange, fileSize: number): AsyncGenerator<{ index: number; sections: SpineSection[]; text: string }> {
  let dir: ZipDirectory;
  try {
    dir = await readDirectory(read, fileSize);
  } catch (e) {
    if (e instanceof ZipUnsupported) throw new Skip(e.message);
    throw e;
  }
  const text = async (name: string, cap: number): Promise<string | null> => {
    const entry = dir.byName.get(name);
    if (!entry) return null;
    if (entry.size > cap) throw new Skip(`${name} is too large`);
    try {
      return (await readEntry(read, fileSize, entry)).toString("utf8");
    } catch (e) {
      if (e instanceof ZipUnsupported) throw new Skip(`${name}: ${e.message}`);
      throw e;
    }
  };
  const parsed = <T>(what: string, f: () => T): T => {
    try {
      return f();
    } catch (e) {
      if (e instanceof Skip) throw e;
      throw new Skip(`${what} does not parse`);
    }
  };
  const container = await text("META-INF/container.xml", MAX_PACKAGE_BYTES);
  if (!container) throw new Skip("no container.xml");
  const opfPath = parsed("container.xml", () => opfPathOf(container));
  const opfText = await text(opfPath, MAX_PACKAGE_BYTES);
  if (!opfText) throw new Skip("package document missing");
  const sections = parsed("package document", () => spineSections(opfPath, opfText));
  let total = 0;
  for (let index = 0; index < sections.length; index++) {
    const s = sections[index]!;
    let t = "";
    if (s.href && TEXT_TYPES.test(s.mediaType)) {
      const src = await text(s.href, MAX_SECTION_BYTES);
      t = src ? markupText(src) : "";
    }
    total += t.length;
    if (total > MAX_BOOK_CHARS) throw new Skip("too much text");
    yield { index, sections, text: t };
  }
}

/** Replaces a book's stored section text. Safe to run twice, and copes with the book being deleted meanwhile. */
export async function storeSectionText(db: Db, bookId: string, read: ReadRange, fileSize: number): Promise<{ sections: number; withText: number } | { skipped: string }> {
  const exists = () => !!db.prepare("SELECT 1 FROM books WHERE id = ?").get(bookId);
  const forget = () =>
    db.transaction(() => {
      db.prepare("DELETE FROM page_text WHERE book_id = ?").run(bookId);
      db.prepare("DELETE FROM page_text_status WHERE book_id = ?").run(bookId);
    })();
  const insert = db.prepare("INSERT INTO page_text (book_id, page, text) VALUES (?, ?, ?)");
  forget();
  let sections: SpineSection[] = [];
  let withText = 0;
  let batch: { page: number; text: string }[] = [];
  const flush = () => {
    if (!batch.length || !exists()) return void (batch = []);
    const rows = batch;
    batch = [];
    db.transaction(() => rows.forEach((r) => insert.run(bookId, r.page, r.text)))();
  };
  try {
    for await (const s of sectionTexts(read, fileSize)) {
      sections = s.sections;
      if (!s.text) continue;
      withText++;
      batch.push({ page: s.index, text: s.text });
      if (batch.length >= BATCH) flush();
    }
  } catch (e) {
    // A partial index would hide hits the reader would otherwise find: no rows and no status, so it searches in the browser.
    forget();
    if (e instanceof Skip) return { skipped: e.message };
    throw e;
  }
  flush();
  if (exists()) {
    db.prepare(
      `INSERT INTO page_text_status (book_id, pages, with_text, sections) VALUES (?, ?, ?, ?)
       ON CONFLICT(book_id) DO UPDATE SET pages = excluded.pages, with_text = excluded.with_text, sections = excluded.sections,
         at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`,
    ).run(bookId, sections.length, withText, JSON.stringify(sections.map((s) => s.href)));
  }
  return { sections: sections.length, withText };
}

/**
 * What to call section `index` in a list of hits: the TOC entry for its file, else the last TOC entry of an
 * earlier section (the chapter it belongs to), else "Section N".
 */
export function sectionLabel(toc: TocEntry[], hrefs: (string | null)[], index: number): string {
  return sectionChapter(toc, hrefs, index) ?? `Section ${index + 1}`;
}

/** The chapter section `index` belongs to (as `sectionLabel`), or null when the TOC doesn't say. */
export function sectionChapter(toc: TocEntry[], hrefs: (string | null)[], index: number): string | null {
  const byFile = new Map<string, string[]>();
  for (const t of toc) {
    const file = t.href?.split("#")[0];
    if (!file) continue;
    const list = byFile.get(file) ?? [];
    list.push(t.title);
    byFile.set(file, list);
  }
  for (let j = Math.min(index, hrefs.length - 1); j >= 0; j--) {
    const titles = hrefs[j] ? byFile.get(hrefs[j]!.split("#")[0]!) : undefined;
    if (titles?.length) return j === index ? titles[0]! : titles[titles.length - 1]!;
  }
  return null;
}

/** Job step (#71): extract each EPUB section's text into the search index. */
export const sectionTextStep: JobStep = {
  name: "epub-text",
  version: 1,
  appliesTo: (b) => b.format === "epub",
  async run(ctx) {
    const r = await storeSectionText(ctx.db, ctx.book.id, storageRange(ctx.storage, ctx.book.file_key), ctx.book.file_size);
    if ("skipped" in r) return { status: "skipped", note: r.skipped };
    return r.withText ? { status: "done", note: `${r.withText} of ${r.sections} sections` } : { status: "done", note: "no text" };
  },
};
