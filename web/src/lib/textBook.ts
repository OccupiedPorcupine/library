/**
 * TXT and Markdown for the reader (#5): turned into a book object foliate-js can open, so they
 * paginate, scroll, take highlights and follow the same typography settings as an EPUB.
 *
 * foliate's `open()` accepts any object with the book shape (sections that load a URL, a TOC,
 * a few resolver hooks), which is how its own comic and FB2 loaders work. That is lighter and more
 * reliable than packing a throwaway EPUB zip in the browser. Long files are cut into sections of
 * about SECTION_CHARS, at paragraph (TXT) or heading (Markdown) boundaries, so a whole novel is
 * never one giant document to lay out. The Markdown parser is imported only when one is opened.
 */

export interface TextBook {
  metadata: { title: string };
  dir: "ltr";
  rendition: Record<string, never>;
  sections: { id: string; load: () => string; unload: () => void; size: number; linear: "yes"; createDocument: () => Document }[];
  toc: { label: string; href: string }[];
  resolveHref: (href: string) => { index: number };
  splitTOCHref: (href: string) => [string, null];
  getTOCFragment: (doc: Document) => HTMLElement;
  destroy: () => void;
}

import { safeUrl } from "./safeUrl";

const SECTION_CHARS = 60_000;

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Paragraphs from plain text: blank lines separate them; a wrapped paragraph's line breaks are joined. */
export function textToParagraphs(text: string): string[] {
  const lines = text.replace(/\r\n?/g, "\n").replace(/\t/g, "    ").split("\n");
  const blocks = text.replace(/\r\n?/g, "\n").split(/\n[ \t]*\n/).map((b) => b.trim()).filter(Boolean);
  // No blank lines at all: every line is its own paragraph.
  if (blocks.length <= 1 && lines.filter((l) => l.trim()).length > 1) return lines.map((l) => l.trim()).filter(Boolean);
  return blocks.map((b) => b.split("\n").map((l) => l.trim()).join(" "));
}

/** Cut a list of blocks into runs of about SECTION_CHARS. */
function chunk<T>(items: T[], size: (t: T) => number, startsNew?: (t: T) => boolean): T[][] {
  const out: T[][] = [];
  let cur: T[] = [];
  let n = 0;
  for (const it of items) {
    if (cur.length && (n >= SECTION_CHARS || (startsNew?.(it) && n > SECTION_CHARS / 4))) {
      out.push(cur);
      cur = [];
      n = 0;
    }
    cur.push(it);
    n += size(it);
  }
  if (cur.length) out.push(cur);
  return out.length ? out : [[]];
}

const page = (title: string, body: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head><body>${body}</body></html>`;

/** Markdown to HTML with raw HTML and any link outside the allowlist neutralised: a file you open is not trusted. */
async function markdownToHtml(src: string): Promise<string> {
  const { Marked } = await import("marked");
  const md = new Marked({
    walkTokens(t) {
      const tok = t as { type: string; raw?: string; text?: string; href?: string };
      if (tok.type === "html") {
        tok.type = "text";
        tok.text = escapeHtml(tok.raw ?? tok.text ?? "");
      }
      // Allowlist, not blocklist (see safeUrl): links keep http(s), mailto, relative and #fragments.
      if (tok.type === "link") tok.href = safeUrl(tok.href);
      if (tok.type === "image") tok.href = safeUrl(tok.href, ["http", "https"]);
    },
  });
  return md.parse(src, { async: false }) as string;
}

export async function makeTextBook(text: string, kind: "txt" | "md", title: string): Promise<TextBook> {
  const htmls: { html: string; label: string }[] = [];
  if (kind === "md") {
    // Split the source at top-level headings so each part is a section, then render each part.
    const parts = chunk(text.replace(/\r\n?/g, "\n").split(/^(?=#{1,2} )/m), (s) => s.length, (s) => /^#{1,2} /.test(s));
    for (const p of parts) {
      const src = p.join("");
      const label = /^#{1,2} +(.+)$/m.exec(src)?.[1]?.trim() ?? title;
      htmls.push({ html: await markdownToHtml(src), label });
    }
  } else {
    for (const p of chunk(textToParagraphs(text), (s) => s.length)) {
      htmls.push({ html: p.map((s) => `<p>${escapeHtml(s)}</p>`).join("\n"), label: title });
    }
  }

  const urls = new Map<number, string>();
  const docs = htmls.map((h) => page(h.label, h.html));
  const sections = docs.map((doc, i) => ({
    id: String(i),
    load: () => {
      if (!urls.has(i)) urls.set(i, URL.createObjectURL(new Blob([doc], { type: "text/html" })));
      return urls.get(i)!;
    },
    unload: () => {
      const u = urls.get(i);
      if (u) URL.revokeObjectURL(u);
      urls.delete(i);
    },
    size: doc.length,
    linear: "yes" as const,
    createDocument: () => new DOMParser().parseFromString(doc, "text/html"),
  }));

  return {
    metadata: { title },
    dir: "ltr",
    rendition: {},
    sections,
    toc: kind === "md" ? htmls.map((h, i) => ({ label: h.label, href: String(i) })) : [],
    resolveHref: (href) => ({ index: sections.findIndex((s) => s.id === href) }),
    // foliate needs these two to work out progress through the book.
    splitTOCHref: (href) => [href, null],
    getTOCFragment: (doc) => doc.documentElement,
    destroy: () => sections.forEach((s) => s.unload()),
  };
}
