import { useEffect, useRef, useState } from "react";
import { api, type NoteHit } from "../lib/api";
import { COLORS, SWATCH, type AnnotationColor } from "../lib/annotations";
import { ExportNotes } from "./ExportNotes";
import { NoteList } from "./NoteList";

/** Every highlight and note across the library, grouped by book; filter by colour or search the text. */
export default function NotesPanel({ onClose, onOpen }: { onClose: () => void; onOpen: (h: NoteHit) => void }) {
  const [q, setQ] = useState("");
  const [color, setColor] = useState<AnnotationColor | "">("");
  const [hits, setHits] = useState<NoteHit[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const ctl = new AbortController();
    const t = setTimeout(
      () =>
        api
          .notes({ q: q.trim(), color }, ctl.signal)
          .then((r) => (setHits(r.notes), setError(null)))
          .catch((e: Error) => e.name !== "AbortError" && setError(e.message)),
      q ? 200 : 0,
    );
    return () => (clearTimeout(t), ctl.abort());
  }, [q, color]);

  useEffect(() => {
    closeRef.current?.focus();
    const esc = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", esc);
    return () => document.removeEventListener("keydown", esc);
  }, [onClose]);

  return (
    <div className="panel-root">
      <div className="panel-scrim" onClick={onClose} aria-hidden />
      <div className="panel notes-panel" role="dialog" aria-modal="true" aria-label="All notes">
        <div className="panel__bar">
          <span className="panel__kicker">All notes</span>
          <button type="button" className="icon-btn" ref={closeRef} onClick={onClose} aria-label="Close">
            <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden>
              <path d="m2 2 8 8M10 2l-8 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            </svg>
          </button>
        </div>
        <div className="notes-panel__tools">
          <input
            type="search"
            className="field__input"
            placeholder="Search highlights and notes"
            aria-label="Search highlights and notes"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
          <div className="pills" role="group" aria-label="Colour">
            <button type="button" className={`pill pill--toggle${color === "" ? " is-on" : ""}`} aria-pressed={color === ""} onClick={() => setColor("")}>
              All
            </button>
            {COLORS.map((c) => (
              <button
                key={c}
                type="button"
                className={`pill pill--toggle${color === c ? " is-on" : ""}`}
                aria-pressed={color === c}
                onClick={() => setColor(color === c ? "" : c)}
              >
                <span className="swatch-dot" style={{ background: SWATCH[c].light }} aria-hidden />
                {SWATCH[c].name}
              </button>
            ))}
          </div>
          {/* Everything, whatever the filter; hidden only when there is nothing to export. */}
          {hits && (hits.length > 0 || q || color) && <ExportNotes title="Export all notes" />}
        </div>
        <div className="panel__body notes-panel__body">
          {error && <p className="notice">Couldn’t load notes: {error}</p>}
          {hits && hits.length === 0 && <p className="marks-panel__empty">{q || color ? "No highlights match." : "No highlights yet. Select text while reading to add one."}</p>}
          {hits && hits.length > 0 && <NoteList hits={hits} onOpen={onOpen} grouped={!q.trim()} />}
        </div>
      </div>
    </div>
  );
}
