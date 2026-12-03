import { useEffect, useId, useRef, useState } from "react";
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

/** Display settings: theme and the reading-progress dimming of books. */
export function SettingsMenu() {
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
