import { useEffect, useId, useRef, useState } from "react";
import { api, type ScanResult } from "../lib/api";
import { autoKeepNote, setKeepReading } from "../lib/autoKeep";
import { authApi } from "../lib/auth";
import { deviceUsage, removeAllDownloads, requestPersistence } from "../lib/deviceBooks";
import { deviceSupported } from "../lib/deviceFiles";
import { setAutoPrefs } from "../lib/devicePrefs";
import { useAutoPrefs } from "../lib/devicePrefs";
import { useDevice } from "../lib/useDevice";
import { getDimByProgress, setDimByProgress } from "../lib/settings";
import { getTheme, setTheme, type ThemeChoice } from "../lib/theme";

const size = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(0, Math.round(n / 1e3))} KB`);

const THEMES: { value: ThemeChoice; label: string }[] = [
  { value: "system", label: "Auto" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const baseName = (key: string) => key.split("/").pop() || key;

/** Looks for books put into the storage folder without an upload (#3); the server also does this on a timer. */
function StorageScan({ onScanned }: { onScanned?: (imported: number) => void }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ScanResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const scan = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api.scanLibrary();
      setResult(r);
      onScanned?.(r.imported);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const problems = result ? [...result.rejected, ...result.errors] : [];
  return (
    <div className="settings__scan">
      <p className="settings__label">Library files</p>
      <span className="switch-row__hint">New files in the storage folder are added automatically from time to time.</span>
      <button type="button" className="btn" disabled={busy} onClick={() => void scan()}>
        {busy ? "Scanning…" : "Scan storage now"}
      </button>
      {error && <p className="settings__warn">Couldn’t scan: {error}</p>}
      {result && (
        <p className="settings__warn" role="status">
          {[
            result.imported ? `Added ${plural(result.imported, "book")}` : "No new books",
            result.skipped && `${result.skipped} already in the library`,
            result.rejected.length && `${result.rejected.length} can’t be imported`,
            result.errors.length && `${plural(result.errors.length, "file")} couldn’t be read`,
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
      )}
      {problems.length > 0 && (
        <ul className="settings__problems">
          {problems.slice(0, 5).map((p) => (
            <li key={p.file} title={p.file}>
              <strong>{baseName(p.file)}</strong>: {p.reason}
            </li>
          ))}
          {problems.length > 5 && <li>and {problems.length - 5} more</li>}
        </ul>
      )}
    </div>
  );
}

/** Display settings: theme and the reading-progress dimming of books. */
export function SettingsMenu({ onScanned }: { onScanned?: (imported: number) => void } = {}) {
  const [open, setOpen] = useState(false);
  const [theme, setThemeState] = useState<ThemeChoice>(getTheme);
  const [dim, setDim] = useState(getDimByProgress);
  const ref = useRef<HTMLDivElement>(null);
  const panelId = useId();
  const prefs = useAutoPrefs();
  const device = useDevice();
  const [usage, setUsage] = useState<Awaited<ReturnType<typeof deviceUsage>> | null>(null);
  // Space is read when the panel opens and whenever a book is added or removed.
  useEffect(() => {
    if (open && deviceSupported()) void deviceUsage().then(setUsage);
  }, [open, device.kept]);

  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => ref.current?.contains(e.target as Node) || setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);

  const signOut = async (everywhere: boolean) => {
    if (everywhere && !confirm("Sign out of every device, including this one?")) return;
    try {
      await (everywhere ? authApi.logoutAll() : authApi.logout());
    } finally {
      location.reload();
    }
  };

  return (
    <div className="settings" ref={ref}>
      <button
        type="button"
        className="icon-btn"
        aria-label="Display settings"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((o) => !o)}
      >
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden>
          <path d="M2 4.5h7M12 4.5h2M2 11.5h2M7 11.5h7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          <circle cx="10.5" cy="4.5" r="1.6" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <circle cx="5.5" cy="11.5" r="1.6" fill="none" stroke="currentColor" strokeWidth="1.5" />
        </svg>
      </button>
      <div className={`settings__panel${open ? " is-open" : ""}`} id={panelId} role="dialog" aria-label="Display settings" hidden={!open}>
        <p className="settings__label">Appearance</p>
        <div className="segmented" role="radiogroup" aria-label="Theme">
          {THEMES.map((t) => (
            <button
              key={t.value}
              type="button"
              role="radio"
              aria-checked={theme === t.value}
              className={theme === t.value ? "is-on" : undefined}
              onClick={() => (setTheme(t.value), setThemeState(t.value))}
            >
              {t.label}
            </button>
          ))}
        </div>
        <label className="switch-row">
          <span>
            <span className="switch-row__title">Dim by reading progress</span>
            <span className="switch-row__hint">Unread books start dim and light up as you read.</span>
          </span>
          <input
            type="checkbox"
            role="switch"
            className="switch"
            checked={dim}
            onChange={(e) => (setDimByProgress(e.target.checked), setDim(e.target.checked))}
          />
        </label>
        {deviceSupported() && (
          <div className="settings__device">
            <p className="settings__label">On this device</p>
            <label className="switch-row">
              <span>
                <span className="switch-row__title">Keep the books I’m reading downloaded</span>
                <span className="switch-row__hint">The Continue reading row stays readable offline. Shelves can be kept too, in Edit shelves.</span>
              </span>
              <input type="checkbox" role="switch" className="switch" checked={prefs.keepReading} onChange={(e) => setKeepReading(e.target.checked)} />
            </label>
            <span>
              {usage ? (
                <>
                  {usage.books} {usage.books === 1 ? "book" : "books"} kept · {size(usage.bytes)}
                  {usage.usage != null && <> · this app uses {size(usage.usage)}{usage.quota ? ` of ${size(usage.quota)} available` : ""}</>}
                </>
              ) : (
                "Checking…"
              )}
            </span>
            {autoKeepNote && <p className="settings__warn">Automatic downloads stopped: {autoKeepNote}</p>}
            {device.persisted === false && (
              <p className="settings__warn">
                Your browser hasn’t promised to keep downloads, so it may clear them when space runs low. On iPhone, add the app to your Home Screen.{" "}
                <button type="button" className="link" onClick={() => void requestPersistence()}>
                  Ask again
                </button>
              </p>
            )}
            <button
              type="button"
              className="btn"
              disabled={!usage?.books}
              onClick={async () => {
                if (!confirm("Remove every downloaded book from this device? Your library on the server is not touched. Automatic downloading is turned off.")) return;
                setAutoPrefs({ keepReading: false, shelves: [] });
                await removeAllDownloads();
                setUsage(await deviceUsage());
              }}
            >
              Remove all downloads
            </button>
          </div>
        )}
        <StorageScan onScanned={onScanned} />
        <div className="settings__session">
          <button type="button" className="btn" onClick={() => void signOut(false)}>
            Log out
          </button>
          <button type="button" className="btn" onClick={() => void signOut(true)}>
            Log out everywhere
          </button>
        </div>
      </div>
    </div>
  );
}
