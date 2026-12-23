import { useCallback, useEffect, useMemo, useState } from "react";
import { cacheAnnotation, cachedAnnotations, pullAnnotations, uncacheAnnotation } from "./annotationCache";
import { queueOp, SYNCED_EVENT } from "./outbox";
import { fromOriginal } from "./convert";

/**
 * Highlights, notes and bookmarks (#48): the API client, a hook that keeps a book's list in
 * step with the server, and the colours both reader engines draw with.
 *
 * Where an annotation points:
 * - EPUB, MOBI/AZW3, FB2, CBZ: `locator` is a CFI.
 * - PDF: `locator` is "page:<n>" and `rects` are [x, y, w, h] as fractions of the page.
 */
export type AnnotationKind = "highlight" | "bookmark";
export const COLORS = ["yellow", "green", "blue", "pink", "purple"] as const;
export type AnnotationColor = (typeof COLORS)[number];
export type PageRect = [number, number, number, number];

export interface Annotation {
  id: string;
  bookId: string;
  kind: AnnotationKind;
  locator: string;
  page: number | null;
  rects: PageRect[];
  text: string | null;
  note: string | null;
  color: AnnotationColor | null;
  label: string | null;
  fraction: number;
  createdAt: string;
  updatedAt: string;
}

export type NewAnnotation = Pick<Annotation, "kind" | "locator"> &
  Partial<Pick<Annotation, "page" | "rects" | "text" | "note" | "color" | "label" | "fraction">>;

/** Screen position of a selection or highlight, for placing the toolbar next to it. */
export interface ScreenRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** Text the reader has just selected, ready to become a highlight. */
export type Selected = Omit<NewAnnotation, "kind" | "color"> & { at: ScreenRect };

/** What a reader engine needs from the annotations layer. */
export interface MarksBridge {
  /** Everything to draw (highlights; engines ignore bookmarks). */
  list: Annotation[];
  /** New text selected, or the selection went away (null). */
  select(s: Selected | null): void;
  /** The page was touched: close whatever toolbar is open. */
  dismiss(): void;
  /** An existing highlight was tapped. */
  pick(a: Annotation, at: ScreenRect): void;
}

/** Highlight colours, tuned to read through the page in each theme. */
export const SWATCH: Record<AnnotationColor, { light: string; dark: string; name: string }> = {
  yellow: { light: "#f4cf3f", dark: "#d9b43a", name: "Yellow" },
  green: { light: "#86cf7d", dark: "#6fae67", name: "Green" },
  blue: { light: "#7fb2ee", dark: "#6a98d0", name: "Blue" },
  pink: { light: "#f193bb", dark: "#d27ca0", name: "Pink" },
  purple: { light: "#b99aee", dark: "#9c82cc", name: "Purple" },
};
export const swatch = (c: AnnotationColor | null, dark: boolean) => SWATCH[c ?? "yellow"][dark ? "dark" : "light"];

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error((body as { error?: string }).error ?? `${res.status} ${res.statusText}`);
  }
  return res.json() as Promise<T>;
}
const send = (method: string, body: unknown) => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

const byPosition = (a: Annotation, b: Annotation) => a.fraction - b.fraction || a.createdAt.localeCompare(b.createdAt);

/**
 * A book's annotations, kept sorted by position. Changes show at once and are saved to this device, then
 * sent to the server through the outbox (#13), so they work with no connection. Other devices' changes
 * are pulled when the book opens and whenever the outbox has just sent something.
 */
/**
 * `convertedAt`: the book is read from a converted EPUB made then (#15). Highlights and bookmarks made
 * before it point into the original file, so they are left out here (they stay on the server).
 */
export function useAnnotations(bookId: string, convertedAt?: string | null) {
  const [list, setList] = useState<Annotation[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setList([]);
    const show = (l: Annotation[]) => live && setList([...l].sort(byPosition));
    // What this device has first, then whatever the server has that is newer.
    const refresh = () =>
      pullAnnotations(bookId)
        .then(show)
        .catch((e: Error) => {
          // Offline is fine: the stored copy stays on screen.
          if (live && navigator.onLine) setError(e.message);
        });
    void cachedAnnotations(bookId)
      .then(show)
      .then(refresh);
    addEventListener(SYNCED_EVENT, refresh);
    addEventListener("online", refresh);
    return () => {
      live = false;
      removeEventListener(SYNCED_EVENT, refresh);
      removeEventListener("online", refresh);
    };
  }, [bookId]);

  const create = useCallback(
    async (a: NewAnnotation) => {
      const at = new Date().toISOString();
      const made: Annotation = {
        id: crypto.randomUUID(),
        bookId,
        kind: a.kind,
        locator: a.locator,
        page: a.page ?? null,
        rects: a.rects ?? [],
        text: a.text ?? null,
        note: a.note ?? null,
        color: a.kind === "highlight" ? (a.color ?? "yellow") : null,
        label: a.label ?? null,
        fraction: Math.min(1, Math.max(0, a.fraction ?? 0)),
        createdAt: at,
        updatedAt: at,
      };
      setList((l) => [...l, made].sort(byPosition));
      await cacheAnnotation(made);
      await queueOp({ kind: "ann-create", bookId, id: made.id, body: a, at }).catch((e: Error) => setError(e.message));
      return made;
    },
    [bookId],
  );

  const update = useCallback(
    (id: string, patch: Partial<Pick<Annotation, "note" | "color">>) => {
      const at = new Date().toISOString();
      let next: Annotation | undefined;
      setList((l) => l.map((x) => (x.id === id ? (next = { ...x, ...patch, updatedAt: at }) : x)));
      void (async () => {
        if (next) await cacheAnnotation(next);
        await queueOp({ kind: "ann-update", bookId, id, patch, at });
      })().catch((e: Error) => setError(e.message));
    },
    [bookId],
  );

  const remove = useCallback(
    (id: string) => {
      setList((l) => l.filter((x) => x.id !== id));
      void uncacheAnnotation(id)
        .then(() => queueOp({ kind: "ann-delete", bookId, id, at: new Date().toISOString() }))
        .catch((e: Error) => setError(e.message));
    },
    [bookId],
  );

  const shown = useMemo(() => (convertedAt ? list.filter((a) => !fromOriginal(convertedAt, a.createdAt)) : list), [list, convertedAt]);
  return { list: shown, error, clearError: () => setError(null), create, update, remove };
}
