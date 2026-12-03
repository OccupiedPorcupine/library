import type { CSSProperties } from "react";
import { READABLE } from "./Reader";
import type { Book } from "../lib/api";
import { useOnline } from "../lib/online";
import { useKept } from "../lib/useDevice";

/** "Continue reading" (#7): books that are started but not finished, most recently read first. */
export function ContinueReading({ books, onRead }: { books: Book[]; onRead: (b: Book) => void }) {
  const online = useOnline();
  const kept = useKept();
  const seen = new Set<string>();
  const list = books
    .filter((b) => b.progress > 0 && b.progress < 1 && !b.finishedAt && READABLE.has(b.format) && !seen.has(b.id) && !!seen.add(b.id))
    .sort((a, b) => Date.parse(b.progressUpdatedAt ?? "") - Date.parse(a.progressUpdatedAt ?? "") || 0);
  if (list.length === 0) return null;
  return (
    <section className="continue" aria-label="Continue reading">
      <h2 className="continue__title">Continue reading</h2>
      <ul className="continue__row">
        {list.slice(0, 12).map((b) => (
          <li key={b.id}>
            <button type="button" className={`continue__card${!online && !kept.has(b.id) ? " is-unavailable" : ""}`} onClick={() => onRead(b)}>
              <span className="continue__cover" style={{ background: b.spineColor }}>
                {b.coverUrl && <img src={b.coverUrl} alt="" loading="lazy" />}
              </span>
              <span className="continue__meta">
                <span className="continue__name">{b.title}</span>
                <span className="continue__sub">{Math.round(b.progress * 100)}% read</span>
                <span className="meter" style={{ "--p": b.progress } as CSSProperties} />
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
