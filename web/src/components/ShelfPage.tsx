import { useCallback, useSyncExternalStore, type ReactNode } from "react";
import type { Book } from "../lib/api";
import type { BookDrop } from "../lib/bookDrag";
import { useKept } from "../lib/useDevice";
import { Shelf3D } from "./Shelf3D";
import { ShelfGrid } from "./ShelfGrid";

type View = "shelf" | "grid";
const VIEW_KEY = "library:shelf-view";
const listeners = new Set<() => void>();
const readView = (): View => {
  try {
    return localStorage.getItem(VIEW_KEY) === "grid" ? "grid" : "shelf";
  } catch {
    return "shelf";
  }
};
let view = readView();
/** Shelf or grid, remembered per device (a phone and a laptop may want different ones). */
function setView(v: View) {
  view = v;
  try {
    localStorage.setItem(VIEW_KEY, v);
  } catch {
    /* private mode: applies for this visit */
  }
  listeners.forEach((l) => l());
}
const useView = () =>
  useSyncExternalStore(
    (l) => (listeners.add(l), () => void listeners.delete(l)),
    () => view,
  );

interface Props {
  /** The shelf, with the filters and search already applied; null when it no longer exists. */
  shelf: { id: string; name: string; books: Book[] } | null;
  /** Books on the shelf before filtering. */
  total: number;
  /** The format and status chips (shared with the home page). */
  filters: ReactNode;
  filtering: boolean;
  onBack: () => void;
  onDetails: (book: Book) => void;
  onRead: (book: Book, from?: Element | null) => void;
  onMove?: (drop: BookDrop) => void;
  available: (book: Book) => boolean;
  selecting: boolean;
  selected: ReadonlySet<string>;
  onToggle: (book: Book) => void;
}

/** One shelf on its own ("View all"): the 3D shelf or a plain grid of covers, with the filter chips. */
export default function ShelfPage({ shelf, total, filters, filtering, onBack, onDetails, onRead, onMove, available, selecting, selected, onToggle }: Props) {
  const v = useView();
  const kept = useKept();
  const unavailable = useCallback((b: Book) => !available(b), [available]);
  const open = useCallback((b: Book) => (selecting ? onToggle(b) : onDetails(b)), [selecting, onToggle, onDetails]);
  const n = shelf?.books.length ?? 0;
  const reading = shelf?.books.filter((b) => b.progress > 0 && !b.finishedAt).length ?? 0;

  return (
    <div className="spage">
      <a
        className="spage__back"
        href={location.pathname + location.search}
        onClick={(e) => {
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
          e.preventDefault();
          onBack();
        }}
      >
        <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden>
          <path d="M8.5 3 4.5 7l4 4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        All shelves
      </a>
      <header className="spage__head">
        <h1 className="spage__title">{shelf?.name ?? "Shelf not found"}</h1>
        {shelf && (
          <p className="spage__sub">
            {filtering && n !== total ? `${n} of ${total}` : n} {(filtering ? total : n) === 1 ? "book" : "books"}
            {reading > 0 && <> · {reading} in progress</>}
          </p>
        )}
      </header>
      {shelf && (
        <>
          <div className="spage__bar">
            {filters}
            <div className="seg" role="group" aria-label="View">
              <button type="button" className="seg__btn" aria-pressed={v === "shelf"} onClick={() => setView("shelf")}>
                <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden>
                  <path d="M3 2.5v9M6 2.5v9M9.5 3l2.3 8.4M1.5 13.5h13" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
                </svg>
                Shelf
              </button>
              <button type="button" className="seg__btn" aria-pressed={v === "grid"} onClick={() => setView("grid")}>
                <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden>
                  <rect x="2" y="2" width="5" height="5" rx="1" fill="none" stroke="currentColor" strokeWidth="1.4" />
                  <rect x="9" y="2" width="5" height="5" rx="1" fill="none" stroke="currentColor" strokeWidth="1.4" />
                  <rect x="2" y="9" width="5" height="5" rx="1" fill="none" stroke="currentColor" strokeWidth="1.4" />
                  <rect x="9" y="9" width="5" height="5" rx="1" fill="none" stroke="currentColor" strokeWidth="1.4" />
                </svg>
                Grid
              </button>
            </div>
          </div>
          {n === 0 ? (
            <p className="notice">No books on this shelf match these filters.</p>
          ) : v === "grid" ? (
            <ShelfGrid books={shelf.books} onOpen={open} unavailable={unavailable} kept={kept} selected={selecting ? selected : undefined} />
          ) : (
            <div className="shelves spage__shelf">
              <Shelf3D
                key={shelf.id}
                index={0}
                id={shelf.id}
                name={shelf.name}
                books={shelf.books}
                heading={false}
                onDetails={onDetails}
                onRead={onRead}
                onMove={onMove}
                selecting={selecting}
                selected={selected}
                onToggle={onToggle}
              />
            </div>
          )}
        </>
      )}
    </div>
  );
}
