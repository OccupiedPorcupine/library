import type { NoteHit } from "../lib/api";
import { fromOriginal } from "../lib/convert";

/**
 * Where the reader should open for a highlight: a page number for PDFs, else the CFI. A highlight made in the
 * original of a book now read from its converted copy (#15) points nowhere in that copy: open the book instead.
 */
export const noteTarget = (h: NoteHit): string | undefined =>
  fromOriginal(h.book.convertedAt, h.annotation.createdAt)
    ? undefined
    : h.annotation.locator.startsWith("page:")
      ? h.annotation.locator.slice(5)
      : h.annotation.locator;

/** Highlights and notes, one group per book (hits for the same book are expected to be next to each other). */
export function NoteList({ hits, onOpen, grouped = true }: { hits: NoteHit[]; onOpen: (h: NoteHit) => void; grouped?: boolean }) {
  const groups: { book: NoteHit["book"]; hits: NoteHit[] }[] = [];
  for (const h of hits) {
    const last = groups[groups.length - 1];
    if (grouped && last && last.book.id === h.book.id) last.hits.push(h);
    else groups.push({ book: h.book, hits: [h] });
  }
  return (
    <div className="notelist">
      {groups.map((g, i) => (
        <section key={`${g.book.id}-${i}`} className="notelist__group">
          <h3 className="notelist__book">
            <span className="notelist__spine" style={{ background: g.book.spineColor }} aria-hidden />
            <span>
              {g.book.title}
              {g.book.author && <span className="notelist__author"> · {g.book.author}</span>}
            </span>
          </h3>
          <ul>
            {g.hits.map((h) => (
              <li key={h.annotation.id}>
                <button type="button" className="note" data-color={h.annotation.color ?? "yellow"} onClick={() => onOpen(h)}>
                  {h.annotation.text && <span className="note__quote">{h.annotation.text}</span>}
                  {h.annotation.note && <span className="note__text">{h.annotation.note}</span>}
                </button>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
