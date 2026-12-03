import { useState } from "react";
import type { BookDetail } from "../lib/api";
import { deviceSupported } from "../lib/deviceFiles";
import { keepBook, removeDownload } from "../lib/deviceBooks";
import { useDevice } from "../lib/useDevice";

const size = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);

/**
 * "Keep downloaded" (#13): a switch in the book panel. On: asks the browser to keep our storage, checks
 * there is room, and downloads in the background with a progress bar. Off: deletes the copy.
 */
export function KeepDownloaded({ book }: { book: BookDetail }) {
  const dev = useDevice();
  const [error, setError] = useState<string | null>(null);
  const dl = dev.downloads.get(book.id);
  const kept = dev.kept.has(book.id);
  const on = kept || !!dl;
  const supported = deviceSupported();

  const toggle = async () => {
    setError(null);
    try {
      if (on) await removeDownload(book.id);
      else await keepBook(book);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const status = dl
    ? dl.phase === "failed"
      ? `Download stopped: ${dl.error ?? "unknown error"}`
      : dl.phase === "waiting"
        ? "Waiting for a connection…"
        : `Downloading… ${Math.round(dl.progress * 100)}%`
    : kept
      ? `On this device · ${size(book.size)}`
      : supported
        ? "Read it with no connection"
        : "Not available in this browser";

  return (
    <div className="keep">
      <button type="button" role="switch" aria-checked={on} className="keep__switch" onClick={toggle} disabled={!supported} aria-describedby={`keep-${book.id}`}>
        <span className="keep__knob" aria-hidden />
        <span className="keep__label">Keep downloaded</span>
      </button>
      <span id={`keep-${book.id}`} className="keep__status" role="status">
        {status}
      </span>
      {dl && dl.phase !== "failed" && <span className="meter meter--wide keep__bar" style={{ "--p": dl.progress } as React.CSSProperties} />}
      {dl?.phase === "failed" && (
        <button type="button" className="btn keep__retry" onClick={() => void keepBook(book).catch((e: Error) => setError(e.message))}>
          Try again
        </button>
      )}
      {error && <span className="keep__error">{error}</span>}
      {on && dev.persisted === false && <span className="keep__warn">Your browser may clear this download when space runs low. On iPhone, add the app to your Home Screen.</span>}
    </div>
  );
}
