/**
 * Printed page numbers for PDFs (#76). Locators stay physical (`page:N`); this only changes what is
 * shown and what a typed page number means.
 */
export type LabelSource = "manual" | "pdf" | "detected" | "none";

export interface LabelInfo {
  source: LabelSource;
  pages: number;
  numbered: number;
  override: { first: number; roman: boolean } | null;
  /** The label of each page, "" where a page has none. */
  labels: string[];
}

export class PageLabels {
  constructor(private info: LabelInfo) {}

  get source() {
    return this.info.source;
  }

  /** Whether any page has a printed number worth showing. */
  get active() {
    return this.info.numbered > 0;
  }

  /** The printed number of a page, or "" for an unnumbered one. */
  of(page: number): string {
    return this.info.labels[page - 1] ?? "";
  }

  /** What to call a page in a list: its printed number, else its place in the file. */
  short(page: number): string {
    return this.of(page) || String(page);
  }

  /** "p. 45 (67 of 612)": the printed number first, the file position only when it differs. */
  line(page: number, total: number): string {
    const l = this.of(page);
    return l && l !== String(page) ? `p. ${l} (${page} of ${total})` : `p. ${page} / ${total}`;
  }

  /**
   * The page a typed number means: a printed number if the book has it ("45", "xii"), else that
   * physical page. Null when it is neither.
   */
  find(input: string, total: number): number | null {
    const t = input.trim().toLowerCase();
    if (!t) return null;
    const i = this.info.labels.findIndex((l) => l.toLowerCase() === t);
    if (i >= 0) return i + 1;
    return /^\d+$/.test(t) && Number(t) >= 1 && Number(t) <= total ? Number(t) : null;
  }
}
