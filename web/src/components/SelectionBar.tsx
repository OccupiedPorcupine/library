import { useEffect, useState, type FormEvent } from "react";
import { api } from "../lib/api";

interface Props {
  count: number;
  shelves: { id: string; name: string }[];
  onTag: (name: string) => Promise<void>;
  onMove: (shelfId: string) => Promise<void>;
  onClear: () => void;
  onDone: () => void;
}

/** The bar at the bottom while picking books: tag them all, or move them all to a shelf. */
export function SelectionBar({ count, shelves, onTag, onMove, onClear, onDone }: Props) {
  const [mode, setMode] = useState<"tag" | "shelf" | null>(null);
  const [value, setValue] = useState("");
  const [known, setKnown] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (mode !== "tag") return;
    api
      .tags()
      .then((t) => setKnown(t.map((x) => x.name)))
      .catch(() => {});
  }, [mode]);

  useEffect(() => {
    const esc = (e: KeyboardEvent) => e.key === "Escape" && (mode ? setMode(null) : onDone());
    document.addEventListener("keydown", esc);
    return () => document.removeEventListener("keydown", esc);
  }, [mode, onDone]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
      setMode(null);
      setValue("");
    } finally {
      setBusy(false);
    }
  };
  const submitTag = (e: FormEvent) => {
    e.preventDefault();
    if (value.trim()) void run(() => onTag(value.trim()));
  };

  return (
    <div className="selbar" role="region" aria-label="Selected books">
      {mode && (
        <div className="selbar__sheet">
          {mode === "tag" ? (
            <>
              <form className="tag-add" onSubmit={submitTag}>
                <input
                  className="field__input"
                  value={value}
                  onChange={(e) => setValue(e.target.value)}
                  maxLength={40}
                  placeholder={`Tag for ${count} ${count === 1 ? "book" : "books"}`}
                  aria-label="Tag name"
                  autoFocus
                />
                <button type="submit" className="btn btn--primary" disabled={busy || !value.trim()}>
                  Add tag
                </button>
              </form>
              {known.length > 0 && (
                <div className="pills">
                  {known.map((k) => (
                    <button key={k} type="button" className="pill pill--toggle" disabled={busy} onClick={() => void run(() => onTag(k))}>
                      {k}
                    </button>
                  ))}
                </div>
              )}
            </>
          ) : shelves.length ? (
            <div className="pills" role="group" aria-label="Move to shelf">
              {shelves.map((s) => (
                <button key={s.id} type="button" className="pill pill--toggle" disabled={busy} onClick={() => void run(() => onMove(s.id))}>
                  {s.name}
                </button>
              ))}
            </div>
          ) : (
            <p className="selbar__empty">Create a shelf first.</p>
          )}
        </div>
      )}
      <div className="selbar__row">
        <span className="selbar__count" aria-live="polite">
          {count} selected
        </span>
        <button type="button" className="btn" disabled={!count} onClick={() => setMode(mode === "tag" ? null : "tag")} aria-expanded={mode === "tag"}>
          Add tag
        </button>
        <button type="button" className="btn" disabled={!count} onClick={() => setMode(mode === "shelf" ? null : "shelf")} aria-expanded={mode === "shelf"}>
          Move to shelf
        </button>
        <button type="button" className="btn selbar__done" onClick={onDone}>
          Done
        </button>
        {count > 0 && (
          <button type="button" className="selbar__clear" onClick={onClear}>
            Clear
          </button>
        )}
      </div>
    </div>
  );
}
