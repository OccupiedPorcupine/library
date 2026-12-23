/**
 * The conversion fallback (#15) on the client: whether a converter is set up, asking for a conversion and
 * following it, and the rule for what belongs to the original file once a book is read from its EPUB.
 */
export interface ConvertInfo {
  available: boolean;
  kind: "sidecar" | "local" | null;
  onImport: boolean;
  /** Original formats that can be converted. */
  formats: string[];
}

export interface Conversion {
  state: "none" | "queued" | "converting" | "failed" | "done";
  error: string | null;
  convertedAt: string | null;
  from: string;
  canConvert: boolean;
}

/** A 401 is already handled by the fetch wrapper in ./auth (back to the login page). */
async function json<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `${res.status} ${res.statusText}`);
  }
  return res.json() as Promise<T>;
}

let info: Promise<ConvertInfo> | null = null;
/** Asked once per page load: whether the server has a converter (the Convert action is hidden otherwise). */
export function convertInfo(): Promise<ConvertInfo> {
  info ??= fetch("/api/convert")
    .then((r) => json<ConvertInfo>(r))
    .catch(() => {
      info = null;
      return { available: false, kind: null, onImport: false, formats: [] };
    });
  return info;
}

export const conversion = (id: string) => fetch(`/api/books/${id}/conversion`).then((r) => json<Conversion>(r));

export const requestConversion = (id: string) =>
  fetch(`/api/books/${id}/convert`, { method: "POST" }).then((r) => json<Conversion>(r));

export const originalUrl = (id: string) => `/api/books/${id}/original`;

/** True while a conversion is waiting or running. */
export const converting = (s: string | null | undefined) => s === "queued" || s === "converting";

/**
 * Whether something saved at `at` (a highlight, a bookmark, a reading position) belongs to the book's
 * original file rather than to its converted copy. The two are different documents: a CFI from one points
 * somewhere else, or nowhere, in the other, so the reader leaves those out of the converted copy.
 */
export function fromOriginal(convertedAt: string | null | undefined, at: string | number | null | undefined): boolean {
  if (!convertedAt || at == null) return false;
  const t = typeof at === "number" ? at : Date.parse(at);
  return Number.isFinite(t) && t < Date.parse(convertedAt);
}
