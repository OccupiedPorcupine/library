import { useEffect, useRef, useState } from "react";

/** What the reader needs from an engine to show page thumbnails (#6). */
export interface ThumbSource {
  count: number;
  /** A small image (data URL) of page `n` (1-based), or null if there is none. Rendered one at a time. */
  render(n: number): Promise<string | null>;
  go(n: number): void;
}

/** A small, serial queue: thumbnails are drawn one after another so reading itself never stalls. */
export function serial() {
  let chain: Promise<unknown> = Promise.resolve();
  return <T,>(job: () => Promise<T>): Promise<T> => {
    const next = chain.then(job, job);
    chain = next.catch(() => {});
    return next;
  };
}

/**
 * A strip of page thumbnails along the bottom of the reader: each page is only drawn when it nears the
 * strip's visible part, the page being read is marked, and a tap jumps to a page. For comics read right
 * to left the strip runs right to left too.
 */
export function ThumbStrip({ source, current, rtl, kind, label }: { source: ThumbSource; current: number; rtl?: boolean; kind: "pdf" | "cbz"; label?: (n: number) => string }) {
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  // Keep the page being read in view, without moving anything else.
  useEffect(() => {
    root?.querySelector<HTMLElement>("[aria-current='page']")?.scrollIntoView({ block: "nearest", inline: "center" });
  }, [root, current]);
  return (
    <div className={`thumbs thumbs--${kind}`} ref={setRoot} dir={rtl ? "rtl" : "ltr"} role="group" aria-label="Pages">
      {Array.from({ length: source.count }, (_, i) => (
        <Thumb key={i} n={i + 1} root={root} source={source} active={i + 1 === current} label={label?.(i + 1)} />
      ))}
    </div>
  );
}

function Thumb({ n, root, source, active, label }: { n: number; root: HTMLElement | null; source: ThumbSource; active: boolean; label?: string }) {
  const ref = useRef<HTMLButtonElement>(null);
  const [src, setSrc] = useState<string | null>(null);
  const asked = useRef(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || !root || asked.current) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting) || asked.current) return;
        asked.current = true;
        io.disconnect();
        source
          .render(n)
          .then(setSrc)
          .catch(() => {});
      },
      { root, rootMargin: "0px 300px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [root, source, n]);
  return (
    <button ref={ref} type="button" className={`thumbs__page${active ? " is-current" : ""}`} aria-current={active ? "page" : undefined} aria-label={`Page ${label ?? n}`} onClick={() => source.go(n)}>
      {src && <img src={src} alt="" draggable={false} />}
      <span className="thumbs__n">{label ?? n}</span>
    </button>
  );
}
