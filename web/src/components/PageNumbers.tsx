import { useState } from "react";
import { api, type BookDetail } from "../lib/api";
import type { LabelInfo, LabelSource } from "../lib/pageLabels";

const SOURCE: Record<LabelSource, string> = {
  manual: "set by you",
  pdf: "from the PDF",
  detected: "detected from the text",
  none: "none found, so pages are counted from the cover",
};

/**
 * A PDF's printed page numbers (#76): where they come from, and the owner's correction
 * ("printed page 1 is PDF page N"), which overrides both the PDF's own and the detected ones.
 */
export function PageNumbers({ book }: { book: BookDetail }) {
  const [info, setInfo] = useState<Pick<LabelInfo, "source" | "pages" | "numbered" | "override"> | null>(book.pageLabels ?? null);
  const [first, setFirst] = useState(String(info?.override?.first ?? ""));
  const [roman, setRoman] = useState(info?.override?.roman ?? false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (book.format !== "pdf") return null;
  const pages = info?.pages ?? book.pageCount ?? 0;
  const n = Number(first);
  const valid = Number.isInteger(n) && n >= 1 && (!pages || n <= pages);

  const run = async (job: () => Promise<Pick<LabelInfo, "source" | "pages" | "numbered" | "override"> | null>) => {
    setBusy(true);
    setError(null);
    try {
      const next = await job();
      setInfo(next);
      setFirst(String(next?.override?.first ?? ""));
      setRoman(next?.override?.roman ?? false);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="panel__section">
      <h3 className="panel__h">Page numbers</h3>
      <p className="pagenums__source">
        {info ? `${info.numbered.toLocaleString()} of ${info.pages.toLocaleString()} pages numbered, ${SOURCE[info.source]}.` : "Not worked out yet."}
      </p>
      <form
        className="pagenums__form"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) void run(() => api.setPageLabels(book.id, n, roman));
        }}
      >
        <label>
          Printed page 1 is PDF page{" "}
          <input type="number" min={1} max={pages || undefined} inputMode="numeric" value={first} onChange={(e) => setFirst(e.target.value)} aria-label="PDF page that is printed page 1" />
        </label>
        <label className="pagenums__roman">
          <input type="checkbox" checked={roman} onChange={(e) => setRoman(e.target.checked)} /> Pages before it use roman numerals (i, ii, iii…)
        </label>
        <div className="pagenums__actions">
          <button type="submit" className="btn" disabled={!valid || busy}>
            Use these numbers
          </button>
          {info?.source === "manual" && (
            <button type="button" className="btn" disabled={busy} onClick={() => void run(async () => (await api.clearPageLabels(book.id), api.pageLabels(book.id)))}>
              Back to automatic numbers
            </button>
          )}
        </div>
        {error && <p className="notice">{error}</p>}
      </form>
    </section>
  );
}
