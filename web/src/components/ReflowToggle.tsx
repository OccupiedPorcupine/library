import { useEffect, useState } from "react";
import { api } from "../lib/api";
import "../styles/reflow.css";

/**
 * The PDF reflow switch (#16): original pages or the text reflowed like an EPUB. Remembered per book,
 * because whether reflow reads well depends on the book's layout, not on the reader.
 * Hidden for PDFs with no text layer (scans), as the server's page text says (#70).
 */

/** What the reader treats a reflowed PDF as, for text size and the settings it shows. */
export const REFLOW_FORMAT = "pdf-reflow";
export const REFLOW_NOTE = "Best effort: tables, maths and complex layouts may not come through. Highlights are made in page view.";

const key = (id: string) => `reader:reflow:${id}`;

export function useReflow(bookId: string, isPdf: boolean) {
  const [saved, setSaved] = useState(() => {
    try {
      return localStorage.getItem(key(bookId)) === "1";
    } catch {
      return false;
    }
  });
  const [text, setText] = useState<"ready" | "pending" | "none" | null>(null);
  // Where to open after a switch: the page being read, not the link the reader was opened with.
  const [at, setAt] = useState<string | null>(null);
  useEffect(() => {
    if (!isPdf) return;
    let live = true;
    // An empty query only asks whether the text is extracted, and whether there is any.
    api
      .bookSearch(bookId, "")
      .then((r) => live && setText(r.state))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [bookId, isPdf]);
  const available = isPdf && text !== "none";
  const set = (on: boolean, here: string) => {
    setSaved(on);
    setAt(here || null);
    try {
      localStorage.setItem(key(bookId), on ? "1" : "0");
    } catch {
      /* private mode */
    }
  };
  return { available, on: available && saved, at, set };
}

/** In the PDF's View menu (`menu`) and in the reading settings while reflowed (`panel`). */
export function ReflowToggle({ on, onChange, variant }: { on: boolean; onChange: (on: boolean) => void; variant: "menu" | "panel" }) {
  if (variant === "menu")
    return (
      <>
        <button type="button" role="menuitemcheckbox" aria-checked={on} aria-describedby="reflow-note" className="reader__fit-toggle" onClick={() => onChange(!on)}>
          Reflow text
          <span aria-hidden>{on ? "On" : "Off"}</span>
        </button>
        <p className="reflow-hint" id="reflow-note">
          {REFLOW_NOTE}
        </p>
      </>
    );
  return (
    <div className="reader__type-row reflow-row" role="group" aria-label="PDF view">
      <span className="reader__type-label">View</span>
      <div className="reader__seg">
        <button type="button" aria-pressed={!on} onClick={() => onChange(false)}>
          Pages
        </button>
        <button type="button" aria-pressed={on} onClick={() => onChange(true)}>
          Reflow
        </button>
      </div>
      <p className="reflow-hint">{REFLOW_NOTE}</p>
    </div>
  );
}
