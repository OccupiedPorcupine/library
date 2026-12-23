import { lazy, Suspense, useEffect, useState } from "react";
import { api, type ScanResult } from "../lib/api";
import { autoKeepNote, setKeepReading } from "../lib/autoKeep";
import { authApi } from "../lib/auth";
import { deviceUsage, removeAllDownloads, requestPersistence } from "../lib/deviceBooks";
import { deviceSupported } from "../lib/deviceFiles";
import { setAutoPrefs } from "../lib/devicePrefs";
import { useAutoPrefs } from "../lib/devicePrefs";
import { useDevice } from "../lib/useDevice";
import { setPref, usePrefs } from "../lib/prefs";
import type { ThemeChoice } from "../lib/theme";
import { Button, IconButton, Segmented, Toggle, usePopover } from "./ui";

// Animation modules (#18): loaded when the panel opens.
const AnimationSettings = lazy(() => import("../animations/AnimationSettings"));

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
      <span className="switch-row__hint">Uploads and new files in the storage folder are synced automatically.</span>
      <Button disabled={busy} onClick={() => void scan()}>
        {busy ? "Syncing…" : "Sync now"}
      </Button>
      {error && <p className="settings__warn">Couldn’t sync: {error}</p>}
      {result && (
        <p className="settings__warn" role="status">
          {[
            result.imported ? `Added ${plural(result.imported, "book")}` : "No new books",
            result.copying && `${plural(result.copying, "file")} still copying`,
            result.skipped && `${result.skipped} already in the library`,
            result.deleted && `${plural(result.deleted, "file")} of deleted books left out`,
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
  const { open, close, rootRef, triggerProps, panelProps } = usePopover();
  const { theme, dimByProgress: dim } = usePrefs();
  const prefs = useAutoPrefs();
  const device = useDevice();
  const [usage, setUsage] = useState<Awaited<ReturnType<typeof deviceUsage>> | null>(null);
  // Space is read when the panel opens and whenever a book is added or removed.
  useEffect(() => {
    if (open && deviceSupported()) void deviceUsage().then(setUsage);
  }, [open, device.kept]);

  const signOut = async (everywhere: boolean) => {
    if (everywhere && !confirm("Sign out of every device, including this one?")) return;
    try {
      await (everywhere ? authApi.logoutAll() : authApi.logout());
    } finally {
      location.reload();
    }
  };

  return (
    <div className="settings" ref={rootRef}>
      <IconButton label="Display settings" {...triggerProps}>
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden>
          <path d="M2 4.5h7M12 4.5h2M2 11.5h2M7 11.5h7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          <circle cx="10.5" cy="4.5" r="1.6" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <circle cx="5.5" cy="11.5" r="1.6" fill="none" stroke="currentColor" strokeWidth="1.5" />
        </svg>
      </IconButton>
      <div className={`settings__panel${open ? " is-open" : ""}`} role="dialog" aria-label="Display settings" {...panelProps}>
        <p className="settings__label">Appearance</p>
        <Segmented label="Theme" options={THEMES} value={theme} onChange={(t) => setPref("theme", t)} />
        <Toggle
          label="Dim by reading progress"
          hint="Unread books start dim and light up as you read."
          checked={dim}
          onChange={(on) => setPref("dimByProgress", on)}
        />
        {open && (
          <Suspense fallback={null}>
            <AnimationSettings onLeave={() => close(false)} />
          </Suspense>
        )}
        {deviceSupported() && (
          <div className="settings__device">
            <p className="settings__label">On this device</p>
            <Toggle
              label="Keep the books I’m reading downloaded"
              hint="The Continue reading row stays readable offline. Shelves can be kept too, in Edit shelves."
              checked={prefs.keepReading}
              onChange={setKeepReading}
            />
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
            <Button
              disabled={!usage?.books}
              onClick={async () => {
                if (!confirm("Remove every downloaded book from this device? Your library on the server is not touched. Automatic downloading is turned off.")) return;
                setAutoPrefs({ keepReading: false, shelves: [] });
                await removeAllDownloads();
                setUsage(await deviceUsage());
              }}
            >
              Remove all downloads
            </Button>
          </div>
        )}
        <StorageScan onScanned={onScanned} />
        <div className="settings__session">
          <Button onClick={() => void signOut(false)}>Log out</Button>
          <Button onClick={() => void signOut(true)}>Log out everywhere</Button>
        </div>
        <a className="settings__styleguide" href="#styleguide" onClick={() => close(false)}>
          Styleguide
        </a>
      </div>
    </div>
  );
}
