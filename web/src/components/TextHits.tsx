import type { TextHit } from "../lib/api";

/** Pages (PDF) or chapters (EPUB, #71) inside books that contain the search words ("In the text", #70): book, where, and the passage. */
export function TextHits({ hits, onOpen }: { hits: TextHit[]; onOpen: (h: TextHit) => void }) {
  return (
    <ul className="texthits">
      {hits.map((h) => (
        <li key={`${h.book.id}:${h.page}`}>
          <button type="button" className="texthit" onClick={() => onOpen(h)}>
            <span className="texthit__where">
              <span className="notelist__spine" style={{ background: h.book.spineColor }} aria-hidden />
              <span>
                {h.book.title} · {h.chapter ?? `p. ${h.page}`}
              </span>
            </span>
            <span className="texthit__text">
              {h.pre}
              <mark>{h.match}</mark>
              {h.post}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}
