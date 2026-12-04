/**
 * FictionBook 2 (FB2) metadata and cover (#3).
 *
 * An FB2 file is one XML document: <description><title-info> holds the title, authors, annotation,
 * language, series (<sequence>) and a <coverpage> link to a base64 <binary> at the end of the file.
 * Only the description and the cover binary are read with targeted matches, so a large book body
 * (or its other images) is never parsed as a whole.
 */
import { parseIsbn } from "../metadata/isbn.js";
import type { ExtractedMeta } from "./index.js";
import { sniffImage } from "./images.js";

/** About one printed page of a typical trade paperback (same as EPUB). */
const CHARS_PER_PAGE = 1800;

/** Decodes the file with the encoding its XML declaration names (often windows-1251). */
function decode(data: Buffer): string {
  if (data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf) return data.subarray(3).toString("utf8");
  if (data[0] === 0xff && data[1] === 0xfe) return new TextDecoder("utf-16le").decode(data.subarray(2));
  if (data[0] === 0xfe && data[1] === 0xff) return new TextDecoder("utf-16be").decode(data.subarray(2));
  const enc = /<\?xml[^>]*encoding=["']([\w.:-]+)["']/i.exec(data.subarray(0, 200).toString("latin1"))?.[1];
  try {
    return new TextDecoder(enc ?? "utf-8").decode(data);
  } catch {
    return data.toString("utf8");
  }
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const entities = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1));
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
/** Plain text of an XML fragment; paragraphs become line breaks. */
const plain = (s: string) =>
  entities(s.replace(/<\/(?:\w+:)?(p|v|subtitle|title)>/gi, "\n").replace(/<[^>]*>/g, ""))
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n");

/** Inner XML of every <name> element (any namespace prefix). */
function all(src: string, name: string): string[] {
  const re = new RegExp(`<(?:\\w+:)?${name}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:\\w+:)?${name}>`, "gi");
  return [...src.matchAll(re)].map((m) => m[1]!);
}
const one = (src: string, name: string) => all(src, name)[0];
const textOf = (src: string | undefined, name: string) => {
  const v = src === undefined ? undefined : one(src, name);
  return v === undefined ? undefined : plain(v) || undefined;
};
/** Attributes of the first <name ...> tag (including self-closing ones), namespace prefixes removed. */
function attrs(src: string, name: string): Record<string, string> | undefined {
  const tag = new RegExp(`<(?:\\w+:)?${name}(\\s[^>]*)?/?>`, "i").exec(src);
  if (!tag) return undefined;
  const out: Record<string, string> = {};
  for (const m of (tag[1] ?? "").matchAll(/([\w:-]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) {
    out[m[1]!.replace(/^[\w-]+:/, "")] = entities(m[3] ?? m[4] ?? "");
  }
  return out;
}

export async function extractFb2(data: Buffer): Promise<ExtractedMeta> {
  const xml = decode(data);
  const description = one(xml, "description");
  if (description === undefined) return {};
  const info = one(description, "title-info") ?? "";
  const publish = one(description, "publish-info");
  const meta: ExtractedMeta = {};

  meta.title = textOf(info, "book-title");
  const authors = all(info, "author")
    .map((a) => {
      const name = ["first-name", "middle-name", "last-name"].map((p) => textOf(a, p)).filter(Boolean).join(" ");
      return name || textOf(a, "nickname");
    })
    .filter((a): a is string => !!a);
  if (authors.length) meta.author = [...new Set(authors)].join(", ");
  const annotation = one(info, "annotation");
  if (annotation) meta.description = plain(annotation) || undefined;
  meta.language = textOf(info, "lang");

  const seq = attrs(info, "sequence");
  if (seq?.name?.trim()) {
    meta.series = seq.name.trim();
    const n = Number(seq.number);
    if (seq.number && Number.isFinite(n) && n > 0) meta.seriesIndex = n;
  }
  const keywords = textOf(info, "keywords");
  if (keywords) meta.subjects = [...new Set(keywords.split(/[,;]/).map((k) => k.trim()).filter(Boolean))];

  if (publish) {
    meta.publisher = textOf(publish, "publisher");
    const isbn = parseIsbn(textOf(publish, "isbn"));
    if (isbn) {
      meta.isbn13 = isbn.isbn13;
      meta.isbn10 = isbn.isbn10;
    }
  }
  // The edition's year when known, else the date the work was written.
  const date = attrs(info, "date")?.value || textOf(info, "date");
  meta.published = (publish && textOf(publish, "year")) || date?.slice(0, 10) || undefined;

  // Cover: <coverpage><image l:href="#id"/></coverpage> → <binary id="id">base64</binary>
  const coverpage = one(info, "coverpage");
  const href = coverpage ? attrs(coverpage, "image")?.href : undefined;
  if (href?.startsWith("#")) {
    const id = href.slice(1).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const bin = new RegExp(`<(?:\\w+:)?binary\\b[^>]*\\bid=["']${id}["'][^>]*>([^<]*)<`, "i").exec(xml);
    if (bin) {
      const bytes = Buffer.from(bin[1]!.replace(/\s+/g, ""), "base64");
      const type = sniffImage(bytes);
      if (type) meta.cover = { data: bytes, ...type };
    }
  }

  // Opening text for the AI pass, and a page estimate from the length of the body text.
  const bodyStart = xml.search(/<(?:\w+:)?body[\s>]/i);
  if (bodyStart >= 0) {
    const bodyEnd = xml.search(/<(?:\w+:)?binary[\s>]/i);
    const text = plain(xml.slice(bodyStart, bodyEnd > bodyStart ? bodyEnd : undefined).replace(/<(?:\w+:)?binary[\s\S]*?<\/(?:\w+:)?binary>/gi, ""));
    meta.sampleText = text.slice(0, 8000) || undefined;
    if (text.length) {
      meta.pageCount = Math.max(1, Math.round(text.length / CHARS_PER_PAGE));
      meta.pageCountEstimated = true;
    }
  }
  return meta;
}
