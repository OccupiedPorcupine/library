import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { api } from "../lib/api";
import { useOnline } from "../lib/online";

interface Props {
  count: number;
  /** How many of the picked books came from the books folder (deleting leaves their files there). */
  fromFolder: number;
  shelves: { id: string; name: string }[];
  onTag: (name: string) => Promise<void>;
  onMove: (shelfId: string) => Promise<void>;
  onDelete: () => Promise<void>;
  onClear: () => void;
  onDone: () => void;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What happens to the files of `n` of the `count` picked books: uploads are deleted... */
const uploadedText = (n: number, count: number) =>
  n === count
    ? `${count === 1 ? "The uploaded file is" : "Their uploaded files are"} deleted from the server.`
    : `${plural(n, "uploaded file")} ${n === 1 ? "is" : "are"} deleted from the server.`;
/** ...and files put into the books folder by hand stay there. */
const folderText = (n: number, count: number) =>
  n === count
    ? `${count === 1 ? "The file stays" : "Their files stay"} in your books folder, and Sync won’t add ${n === 1 ? "it" : "them"} again.`
    : `${plural(n, "file")} from your books folder ${n === 1 ? "stays" : "stay"} there, and Sync won’t add ${n === 1 ? "it" : "them"} again.`;

/** The bar at the bottom while picking books: tag them all, move them all to a shelf, or delete them all. */
export function SelectionBar({ count, fromFolder, shelves, onTag, onMove, onDelete, onClear, onDone }: Props) {
  const [mode, setMode] = useState<"tag" | "shelf" | "delete" | null>(null);
  const [value, setValue] = useState("");
  const [known, setKnown] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const online = useOnline();
  const keepRef = useRef<HTMLButtonElement>(null);
  const deleteRef = useRef<HTMLButtonElement>(null);
  const questionId = useId();
  const uploaded = count - fromFolder;

  // Asking to delete: the safe choice gets focus. Closing the question puts focus back on Delete.
  const wasDelete = useRef(false);
  useEffect(() => {
    if (mode === "delete") keepRef.current?.focus();
    else if (wasDelete.current) deleteRef.current?.focus();
    wasDelete.current = mode === "delete";
  }, [mode]);
  // Nothing picked any more (all deleted, or cleared): nothing to ask about.
  useEffect(() => {
    if (!count && mode === "delete") setMode(null);
  }, [count, mode]);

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
          {mode === "delete" ? (
            <div className="delete-book__confirm selbar__delete" role="group" aria-labelledby={questionId}>
              <p id={questionId} className="delete-book__title">
                Delete {plural(count, "book")}?
              </p>
              <ul className="delete-book__facts">
                <li>
                  Their highlights, notes and bookmarks are deleted with them on every device, along with your reading progress. This can’t be undone.
                </li>
                {uploaded > 0 && <li>{uploadedText(uploaded, count)}</li>}
                {fromFolder > 0 && <li>{folderText(fromFolder, count)}</li>}
                <li>Any copies downloaded to this device are removed too.</li>
              </ul>
              {!online && <p className="delete-book__hint">You’re offline. Deleting books needs a connection.</p>}
              <div className="delete-book__actions">
                <button type="button" className="btn btn--danger" disabled={busy || !online} onClick={() => void run(onDelete)}>
                  {busy ? "Deleting…" : `Delete ${plural(count, "book")}`}
                </button>
                <button type="button" className="btn" ref={keepRef} disabled={busy} onClick={() => setMode(null)}>
                  Keep
                </button>
              </div>
            </div>
          ) : mode === "tag" ? (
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
        <button
          type="button"
          ref={deleteRef}
          className="btn delete-book__open"
          disabled={!count}
          onClick={() => setMode(mode === "delete" ? null : "delete")}
          aria-expanded={mode === "delete"}
        >
          Delete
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
