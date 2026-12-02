/** Reading settings for reflowable books (#5), kept per device in localStorage. */

export type TypeFont = "book" | "serif" | "sans";
export type TypeMargin = "narrow" | "normal" | "wide";
export type TypeFlow = "paginated" | "scrolled";

export interface Typography {
  /** "book" keeps the font the book ships with. */
  font: TypeFont;
  lineHeight: number;
  margin: TypeMargin;
  justify: boolean;
  flow: TypeFlow;
}

export const DEFAULT_TYPOGRAPHY: Typography = { font: "book", lineHeight: 1.6, margin: "normal", justify: false, flow: "paginated" };

export const FONT_STACK: Record<Exclude<TypeFont, "book">, string> = {
  serif: `"Iowan Old Style", "Palatino Linotype", Palatino, Georgia, "Times New Roman", serif`,
  sans: `system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif`,
};

/** Page margin and the widest a line of text may get, per setting. */
export const MARGINS: Record<TypeMargin, { margin: number; maxInline: number }> = {
  narrow: { margin: 24, maxInline: 820 },
  normal: { margin: 56, maxInline: 680 },
  wide: { margin: 96, maxInline: 560 },
};

export const LINE_HEIGHT = { min: 1.3, max: 2.0, step: 0.1 };

const KEY = "reader:typography";

export function loadTypography(): Typography {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<Typography> | null;
    if (!raw) return DEFAULT_TYPOGRAPHY;
    const d = DEFAULT_TYPOGRAPHY;
    return {
      font: raw.font === "serif" || raw.font === "sans" || raw.font === "book" ? raw.font : d.font,
      lineHeight: typeof raw.lineHeight === "number" ? Math.min(LINE_HEIGHT.max, Math.max(LINE_HEIGHT.min, raw.lineHeight)) : d.lineHeight,
      margin: raw.margin === "narrow" || raw.margin === "wide" || raw.margin === "normal" ? raw.margin : d.margin,
      justify: raw.justify === true,
      flow: raw.flow === "scrolled" ? "scrolled" : "paginated",
    };
  } catch {
    return DEFAULT_TYPOGRAPHY;
  }
}

export function saveTypography(t: Typography) {
  try {
    localStorage.setItem(KEY, JSON.stringify(t));
  } catch {
    /* private mode */
  }
}
