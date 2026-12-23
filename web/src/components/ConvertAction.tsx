import { useEffect, useState } from "react";
import type { BookDetail } from "../lib/api";
import { conversion, convertInfo, converting, originalUrl, requestConversion, type Conversion, type ConvertInfo } from "../lib/convert";
import { READABLE } from "./Reader";

type State = Conversion["state"];
const stateOf = (b: BookDetail): State => b.convertState ?? (b.convertedFrom ? "done" : "none");

/**
 * "Convert to EPUB" (#15), in the book panel and in the reader when a book won't open. Shown only when the
 * server has a converter and the book's format can go through it. While the conversion runs it shows a
 * pending line and checks back; when it is done `onDone` reloads the book, which then opens as EPUB.
 * A converted book shows where it came from and a link to its untouched original instead.
 */
export function ConvertAction({ book, onDone, variant = "panel" }: { book: BookDetail; onDone: () => void; variant?: "panel" | "reader" }) {
  const [info, setInfo] = useState<ConvertInfo | null>(null);
  const [state, setState] = useState<State>(stateOf(book));
  const [error, setError] = useState<string | null>(book.convertError ?? null);

  useEffect(() => void convertInfo().then(setInfo), []);
  useEffect(() => {
    setState(stateOf(book));
    setError(book.convertError ?? null);
  }, [book.id, book.convertState, book.convertError, book.convertedFrom]);

  // While it runs, check back every couple of seconds.
  useEffect(() => {
    if (!converting(state)) return;
    let live = true;
    let timer = 0;
    const tick = async () => {
      try {
        const c = await conversion(book.id);
        if (!live) return;
        setState(c.state);
        setError(c.error);
        if (c.state === "done") onDone();
        else if (converting(c.state)) timer = window.setTimeout(tick, 1500);
      } catch {
        if (live) timer = window.setTimeout(tick, 5000);
      }
    };
    timer = window.setTimeout(tick, 1200);
    return () => {
      live = false;
      clearTimeout(timer);
    };
    // onDone changes on every render of the parent; the poll only depends on the book and the state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, book.id]);

  if (book.convertedFrom) {
    if (variant === "reader") return null;
    return (
      <p className="convert convert__note">
        Converted from {book.convertedFrom.toUpperCase()} with Calibre. The reading position and highlights start fresh in this copy; anything made in the
        original stays with it. <a href={originalUrl(book.id)}>Download the original</a>
      </p>
    );
  }
  if (!info?.available || !info.formats.includes(book.format)) return null;

  const start = async () => {
    setError(null);
    setState("queued");
    try {
      const c = await requestConversion(book.id);
      setState(c.state);
      setError(c.error);
      if (c.state === "done") onDone();
    } catch (e) {
      setState("failed");
      setError((e as Error).message);
    }
  };

  const readable = READABLE.has(book.format);
  const fmt = book.format.toUpperCase();
  return (
    <div className={`convert convert--${variant}`}>
      {converting(state) ? (
        <span className="convert__status" role="status">
          <span className="dot-pulse" aria-hidden />
          {state === "queued" ? "Waiting to convert…" : "Converting to EPUB…"} This can take a minute.
        </span>
      ) : (
        <>
          <button type="button" className={`btn${variant === "reader" || !readable ? " btn--primary" : ""}`} onClick={() => void start()}>
            {state === "failed" ? "Try converting again" : "Convert to EPUB"}
          </button>
          <span className={`convert__hint${state === "failed" && error ? " is-error" : ""}`} role={state === "failed" ? "alert" : undefined}>
            {state === "failed" && error
              ? `Conversion failed: ${error}`
              : readable
                ? `Shows badly? Calibre can turn this ${fmt} into an EPUB. The original is kept; your place and highlights in it don’t carry over.`
                : `${fmt} can be read here once it’s converted to EPUB. The original file is kept.`}
            {book.format === "djvu" && state !== "failed" && " Only DJVU files with a text layer convert; plain scans don’t."}
          </span>
        </>
      )}
    </div>
  );
}
