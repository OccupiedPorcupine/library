import { useState, useSyncExternalStore, type CSSProperties } from "react";
import { isActive, uploads, type UploadItem } from "../lib/uploads";

interface Props {
  minimised: boolean;
  onMinimise: (m: boolean) => void;
  /** Hide the panel (only offered once nothing is running). */
  onClose: () => void;
  shelves: { id: string; name: string }[];
  /** Put these books on a shelf. */
  onPlace: (bookIds: string[], shelfId: string) => Promise<void>;
  /** Scroll to the new books. */
  onShow: () => void;
}

const mb = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${Math.round(n / 1e5) / 10} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);

function label(it: UploadItem) {
  switch (it.status) {
    case "queued":
      return "Queued";
    case "uploading":
      return `Uploading ${Math.round(frac(it) * 100)}%`;
    case "processing":
      return "Processing";
    case "added":
      return "Added";
    case "duplicate":
      return "Already in library";
    case "cancelled":
      return "Cancelled";
    case "failed":
      return it.rejected ? "Can’t import" : "Failed";
  }
}
const frac = (it: UploadItem) => (it.status === "queued" ? 0 : it.status === "processing" || it.status === "added" || it.status === "duplicate" ? 1 : Math.min(1, it.loaded / (it.total || 1)));

/** Lists every file in the upload queue with its progress and status; minimises to a pill. */
export default function UploadPanel({ minimised, onMinimise, onClose, shelves, onPlace, onShow }: Props) {
  const items = useSyncExternalStore(uploads.subscribe, uploads.getSnapshot);
  const [placed, setPlaced] = useState<string | null>(null);
  const [placing, setPlacing] = useState(false);

  const active = items.filter((i) => isActive(i.status));
  const done = items.filter((i) => !isActive(i.status));
  const added = items.filter((i) => i.status === "added");
  const dup = items.filter((i) => i.status === "duplicate").length;
  const failed = items.filter((i) => i.status === "failed" && !i.rejected).length;
  const rejected = items.filter((i) => i.status === "failed" && i.rejected).length;
  const finished = items.length > 0 && active.length === 0;
  const total = items.reduce((n, i) => n + i.total, 0);
  const sent = items.reduce((n, i) => n + (isActive(i.status) ? Math.min(i.loaded, i.total) : i.status === "added" || i.status === "duplicate" ? i.total : 0), 0);
  const running = items.filter((i) => i.status === "uploading" || i.status === "processing").length;

  const summary = finished
    ? [added.length && `${added.length} added`, dup && `${dup} already in library`, rejected && `${rejected} can’t be imported`, failed && `${failed} failed`].filter(Boolean).join(", ") || "Nothing uploaded"
    : `Uploading ${done.length + Math.max(running, 1)} of ${items.length} · ${mb(sent)} of ${mb(total)}`;
  const overall = total ? sent / total : 0;

  if (!finished && placed) setPlaced(null);
  if (!items.length) return null;

  if (minimised) {
    return (
      <button type="button" className="upill" onClick={() => onMinimise(false)} aria-label={`Upload progress: ${summary}. Open`}>
        <span className="meter upill__meter" style={{ "--p": finished ? 1 : overall } as CSSProperties} aria-hidden />
        <span>{summary}</span>
      </button>
    );
  }

  const place = async (shelfId: string) => {
    setPlacing(true);
    try {
      await onPlace(
        added.flatMap((i) => (i.bookId ? [i.bookId] : [])),
        shelfId,
      );
      setPlaced(shelves.find((s) => s.id === shelfId)?.name ?? "the shelf");
    } finally {
      setPlacing(false);
    }
  };

  return (
    <aside className="uploads" role="dialog" aria-label="Uploads">
      <header className="uploads__head">
        <div className="uploads__summary" aria-live="polite">
          <strong>{summary}</strong>
          {!finished && <span className="meter meter--wide" style={{ "--p": overall } as CSSProperties} aria-hidden />}
        </div>
        {!finished && (
          <button type="button" className="btn" onClick={() => uploads.cancelAll()}>
            Cancel all
          </button>
        )}
        <button type="button" className="icon-btn" onClick={() => (finished ? (uploads.clear(), onClose()) : onMinimise(true))} aria-label={finished ? "Close" : "Minimise"}>
          <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden>
            <path d={finished ? "m2 2 8 8M10 2l-8 8" : "M2 8.5h8"} stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          </svg>
        </button>
      </header>

      {finished && added.length > 0 && (
        <div className="uploads__done">
          {placed ? (
            <p>Put {added.length === 1 ? "it" : `${added.length} books`} on {placed}.</p>
          ) : (
            <>
              {shelves.length > 0 && (
                <label className="uploads__place">
                  <span>Put the new {added.length === 1 ? "book" : "books"} on</span>
                  <select className="field__input" defaultValue="" disabled={placing} onChange={(e) => e.target.value && void place(e.target.value)}>
                    <option value="" disabled>
                      Choose a shelf…
                    </option>
                    {shelves.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </>
          )}
          <button type="button" className="btn btn--primary" onClick={() => (onShow(), onMinimise(true))}>
            Show new books
          </button>
        </div>
      )}

      <ul className="uploads__list">
        {items.map((it) => (
          <li key={it.id} className={`urow is-${it.status}`}>
            <div className="urow__main">
              <span className="urow__name" title={it.file.name}>
                {it.title ?? it.file.name}
              </span>
              <span className="urow__meta">
                {mb(it.file.size)} · <span className="urow__status">{label(it)}</span>
              </span>
              {it.status === "failed" && it.error && <span className="urow__error">{it.error}</span>}
              <span className="meter urow__meter" style={{ "--p": frac(it) } as CSSProperties} aria-hidden />
            </div>
            {(it.status === "queued" || it.status === "uploading") && (
              <button type="button" className="btn urow__btn" onClick={() => uploads.cancel(it.id)} aria-label={`Cancel ${it.file.name}`}>
                Cancel
              </button>
            )}
            {((it.status === "failed" && !it.rejected) || it.status === "cancelled") && (
              <button type="button" className="btn urow__btn" onClick={() => uploads.retry(it.id)} aria-label={`Retry ${it.file.name}`}>
                Retry
              </button>
            )}
          </li>
        ))}
      </ul>
    </aside>
  );
}
