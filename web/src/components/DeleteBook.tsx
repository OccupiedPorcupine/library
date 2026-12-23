import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { api, type BookDetail } from "../lib/api";
import type { Annotation } from "../lib/annotations";
import { useOnline } from "../lib/online";
import { useKept } from "../lib/useDevice";
import { Button } from "./ui";

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * "Its 3 highlights (2 with notes) and 1 bookmark are" (the server lists only ones not deleted), or null when
 * there are none.
 */
function marksText(list: Annotation[]): string | null {
  const highlights = list.filter((a) => a.kind === "highlight");
  const notes = highlights.filter((a) => a.note?.trim()).length;
  const bookmarks = list.length - highlights.length;
  const parts = [
    highlights.length && `${plural(highlights.length, "highlight")}${notes ? ` (${notes === 1 ? "1 with a note" : `${notes} with notes`})` : ""}`,
    bookmarks && plural(bookmarks, "bookmark"),
  ].filter(Boolean);
  if (!parts.length) return null;
  const one = list.length === 1 ? "is" : "are";
  return `Its ${parts.join(" and ")} ${one}`;
}

/** What happens to the file, in one sentence (the server deletes only a file it made). */
export const fileFate = (b: Pick<BookDetail, "fromFolder" | "fileName">) =>
  b.fromFolder
    ? `The file ${b.fileName} stays in your books folder, and Sync won’t add it again. Delete it there if you want it gone.`
    : `The uploaded file, ${b.fileName}, is deleted from the server.`;

/**
 * "Delete book" at the foot of the book's preview. Like deleting a shelf it asks first, in place: the
 * question names the book, says what goes with it (highlights, notes, bookmarks, progress) and what
 * happens to the file. Needs a connection: offline the button is disabled, and a delete is never queued.
 */
export function DeleteBook({ book, onDeleted }: { book: BookDetail; onDeleted: () => void }) {
  const online = useOnline();
  const kept = useKept().has(book.id);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [marks, setMarks] = useState<string | null | undefined>(undefined);
  const openRef = useRef<HTMLButtonElement>(null);
  const keepRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const factsId = useId();
  const hintId = useId();

  // The safe choice gets focus, so Enter or Space straight after opening keeps the book.
  useEffect(() => {
    if (confirming) keepRef.current?.focus();
  }, [confirming]);

  // How many highlights and bookmarks would go, to make the question concrete.
  useEffect(() => {
    if (!confirming) return;
    let alive = true;
    fetch(`/api/books/${book.id}/annotations`)
      .then((r) => (r.ok ? (r.json() as Promise<Annotation[]>) : null))
      .then((list) => alive && list && setMarks(marksText(list)))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [confirming, book.id]);

  const cancel = () => {
    setConfirming(false);
    setError(null);
    requestAnimationFrame(() => openRef.current?.focus());
  };
  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.deleteBook(book.id);
      onDeleted();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || busy) return;
    // Handled here: the panel underneath must not close as well.
    e.preventDefault();
    cancel();
  };

  const offline = <p id={hintId} className="delete-book__hint">You’re offline. Deleting a book needs a connection.</p>;
  return (
    <section className="panel__section delete-book">
      {!confirming ? (
        <>
          <Button ref={openRef} className="delete-book__open" disabled={!online} aria-describedby={online ? undefined : hintId} onClick={() => setConfirming(true)}>
            Delete book
          </Button>
          {!online && offline}
        </>
      ) : (
        <div className="delete-book__confirm" role="group" aria-labelledby={titleId} aria-describedby={factsId} onKeyDown={onKeyDown}>
          <p id={titleId} className="delete-book__title">
            Delete “{book.title}”?
          </p>
          <ul id={factsId} className="delete-book__facts">
            <li>
              {marks === null
                ? "It has no highlights, notes or bookmarks. Your reading progress is deleted with it."
                : `${marks ?? "Its highlights, notes and bookmarks are"} deleted with it on every device, along with your reading progress.`}{" "}
              This can’t be undone.
            </li>
            <li>{fileFate(book)}</li>
            {kept && <li>The copy downloaded to this device is removed too.</li>}
          </ul>
          {!online && offline}
          {error && (
            <p className="delete-book__error" role="alert">
              Couldn’t delete it: {error}
            </p>
          )}
          <div className="delete-book__actions">
            <Button variant="danger" onClick={() => void remove()} disabled={busy || !online}>
              {busy ? "Deleting…" : "Delete"}
            </Button>
            <Button ref={keepRef} onClick={cancel} disabled={busy}>
              Keep
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
