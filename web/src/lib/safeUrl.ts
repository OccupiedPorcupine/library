/**
 * Which links a Markdown file may keep (#5). The book frame shares the app's origin and can run
 * script, so an href is only kept when it is plainly harmless; everything else becomes "#".
 *
 * An allowlist, applied the way a browser reads the attribute: HTML entities are decoded first
 * (`jav&#97;script:`), then ASCII control characters and whitespace are dropped (`java\tscript:`),
 * and only then is the scheme looked at. No imports, so a plain Node test can load it.
 */

const NAMED: Record<string, string> = {
  colon: ":",
  tab: "\t",
  newline: "\n",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  sol: "/",
  lpar: "(",
  rpar: ")",
};

const fromCodePoint = (n: number) => (Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "�");

/** Decode numeric and the few named entities that matter here. Repeats, so double encoding can't hide a scheme. */
export function decodeEntities(s: string): string {
  let cur = s;
  for (let i = 0; i < 3; i++) {
    const next = cur.replace(/&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|([a-zA-Z][a-zA-Z0-9]*));?/g, (m, dec?: string, hex?: string, name?: string) => {
      if (dec) return fromCodePoint(parseInt(dec, 10));
      if (hex) return fromCodePoint(parseInt(hex, 16));
      return NAMED[name!.toLowerCase()] ?? m;
    });
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

/** The href itself when it is a #fragment, relative, or uses an allowed scheme; otherwise "#". */
export function safeUrl(href: string | null | undefined, schemes: readonly string[] = ["http", "https", "mailto"]): string {
  if (!href) return "#";
  // ASCII control characters and every kind of whitespace, as a browser drops them from a URL.
  const STRIP = new RegExp("[\\u0000-\\u0020\\u007f-\\u00a0\\u1680\\u2000-\\u200f\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff]", "g");
  const cleaned = decodeEntities(href).replace(STRIP, "");
  if (!cleaned) return "#";
  if (cleaned.startsWith("#")) return href;
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(cleaned)?.[1];
  if (!scheme) return href;
  return schemes.includes(scheme.toLowerCase()) ? href : "#";
}
