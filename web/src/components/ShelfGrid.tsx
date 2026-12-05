import { memo, type CSSProperties } from "react";
import type { Book } from "../lib/api";
import { isLight } from "../lib/color";

interface Props {
  books: Book[];
  /** Same as clicking a book on a shelf: the details panel (or a toggle in selection mode). */
  onOpen: (book: Book) => void;
  /** Offline and not kept on this device: shown greyed out (#13). */
  unavailable: (book: Book) => boolean;
  kept: ReadonlySet<string>;
  selected?: ReadonlySet<string>;
}

/**
 * A plain grid of covers with title, author and progress: the other view of the single-shelf page.
 * Each card skips layout and paint while off screen (content-visibility) and its cover loads lazily,
 * so a shelf of hundreds of books stays light without a virtual list.
 */
export function ShelfGrid({ books, onOpen, unavailable, kept, selected }: Props) {
  return (
    <ul className="grid">
      {books.map((b) => (
        <GridCard key={b.id} book={b} onOpen={onOpen} unavailable={unavailable(b)} kept={kept.has(b.id)} selected={!!selected?.has(b.id)} />
      ))}
    </ul>
  );
}

const GridCard = memo(function GridCard({
  book: b,
  onOpen,
  unavailable,
  kept,
  selected,
}: {
  book: Book;
  onOpen: (book: Book) => void;
  unavailable: boolean;
  kept: boolean;
  selected: boolean;
}) {
  const moving = b.transfer !== undefined;
  const p = moving ? b.transfer! : b.finishedAt ? 1 : b.progress;
  const pct = Math.round(p * 100);
  const label = moving ? (pct < 100 ? `Uploading ${pct}%` : "Adding…") : b.finishedAt ? "Finished" : pct ? `${pct}% read` : "Not started";
  return (
    <li className="grid__item">
      <button
        type="button"
        className={`gcard${unavailable ? " is-unavailable" : ""}${selected ? " is-selected" : ""}`}
        onClick={() => onOpen(b)}
        disabled={moving}
        aria-pressed={selected || undefined}
      >
        <span className="gcard__cover" style={{ "--bg": b.spineColor, "--fg": isLight(b.spineColor) ? "var(--spine-ink-on-light)" : "var(--spine-ink-on-dark)" } as CSSProperties}>
          {b.coverUrl ? (
            <img src={b.coverUrl} alt="" loading="lazy" decoding="async" draggable={false} />
          ) : (
            <span className="gcard__plain">
              <span className="gcard__kicker">{b.format.toUpperCase()}</span>
              <span className="gcard__ptitle">{b.title}</span>
            </span>
          )}
          {kept && <span className="tape__kept" title="On this device" />}
        </span>
        <span className="gcard__title">{b.title}</span>
        <span className="gcard__author">{b.author ?? "Unknown author"}</span>
        <span className="gcard__progress">
          <span className="meter" style={{ "--p": p } as CSSProperties} />
          {label}
        </span>
      </button>
    </li>
  );
});
