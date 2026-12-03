import { useEffect, useRef } from "react";
import { MAX_HITS, type SearchHit } from "../lib/bookSearch";

/** The reader's "search in this book" panel (#12): a box, and the matches with their surroundings. */
export function ReaderSearch({
  query,
  onQuery,
  hits,
  state,
  progress,
  note,
  onGo,
  onClear,
}: {
  query: string;
  onQuery: (q: string) => void;
  hits: SearchHit[];
  state: "idle" | "searching" | "done";
  progress: number;
  /** Why there are no results, when the book can't be searched (a scanned PDF). */
  note?: string | null;
  onGo: (h: SearchHit) => void;
  onClear: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.select(), []);
  const q = query.trim();
  const status =
    q.length < 2
      ? "Type at least two letters."
      : state === "searching"
        ? `Searching… ${Math.round(progress * 100)}%${hits.length ? ` · ${hits.length} found` : ""}`
        : hits.length === 0
          ? (note ?? "No matches.")
          : `${hits.length >= MAX_HITS ? `First ${MAX_HITS}` : hits.length} ${hits.length === 1 ? "match" : "matches"}`;
  let last = "";
  return (
    <div className="reader__search" data-search-menu role="search" aria-label="Search in this book">
      <div className="reader__search-box">
        <input
          ref={input}
          type="search"
          value={query}
          placeholder="Search in this book"
          aria-label="Search in this book"
          onChange={(e) => onQuery(e.target.value)}
          autoFocus
        />
        {(query || hits.length > 0) && (
          <button type="button" className="reader__search-clear" onClick={onClear} aria-label="Clear search">
            Clear
          </button>
        )}
      </div>
      <p className="reader__search-status" role="status" aria-live="polite">
        {status}
      </p>
      {hits.length > 0 && (
        <ul className="reader__search-list">
          {hits.map((h) => {
            const heading = h.label !== last ? ((last = h.label), h.label) : null;
            return (
              <li key={h.id}>
                {heading && <span className="reader__search-where">{heading}</span>}
                <button type="button" onClick={() => onGo(h)}>
                  {h.pre}
                  <mark>{h.match}</mark>
                  {h.post}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
