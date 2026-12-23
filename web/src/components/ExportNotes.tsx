import { useOnline } from "../lib/online";
import "../styles/export.css";

/** The download address of the notes export (#17): one book's, or every book's (Markdown as a zip). */
export const exportUrl = (format: "md" | "json", bookId?: string) =>
  `/api/notes/export?${new URLSearchParams(bookId ? { format, book: bookId } : { format })}`;

/**
 * Download links for highlights, notes and bookmarks (#17): Markdown for Obsidian and similar (with
 * frontmatter and a link back to each highlight) and JSON with everything. Plain links, so nothing heavy loads:
 * the server builds the files.
 */
export function ExportNotes({ bookId, title }: { bookId?: string; title: string }) {
  const online = useOnline();
  return (
    <div className="export-notes" role="group" aria-label={title}>
      <span className="export-notes__title">{title}</span>
      {online ? (
        <span className="export-notes__links">
          <a className="btn btn--s" href={exportUrl("md", bookId)} download>
            {bookId ? "Markdown" : "Markdown (.zip)"}
          </a>
          <a className="btn btn--s" href={exportUrl("json", bookId)} download>
            JSON
          </a>
        </span>
      ) : (
        <span className="export-notes__offline">Needs a connection</span>
      )}
    </div>
  );
}
