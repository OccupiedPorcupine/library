/**
 * The styleguide (#19), at #styleguide: every design token and base component, in light and dark side by
 * side. Each side sets its theme on itself (data-theme-scope), so looking never changes your saved theme.
 * Loaded on demand: nothing here is in the shelf page's bundle. #playground (the animation playground,
 * #18) is opened through here too, as its own lazy chunk.
 */
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import "../styles/styleguide.css";
import { Button, Chip, Dialog, Field, IconButton, Menu, Segmented, Sheet, Tabs, Toast, Toggle } from "./ui";

const Playground = lazy(() => import("../animations/Playground"));
const playgroundFromHash = () => new URLSearchParams(location.hash.slice(1)).has("playground");

type Scheme = "light" | "dark";

const COLOURS: { group: string; tokens: [string, string][] }[] = [
  {
    group: "Surfaces",
    tokens: [
      ["wall", "Page background"],
      ["wall-top", "Top of the page, top bar"],
      ["surface", "Inputs, quiet cards"],
      ["surface-raised", "Buttons, panels, menus"],
      ["surface-inset", "Wells, tracks, hover"],
      ["hairline", "Dividers"],
      ["hairline-strong", "Control edges"],
    ],
  },
  {
    group: "Ink",
    tokens: [
      ["ink", "Text"],
      ["ink-soft", "Secondary text"],
      ["ink-faint", "Hints and labels"],
    ],
  },
  {
    group: "Accent and state",
    tokens: [
      ["accent", "Focus, selection, primary"],
      ["accent-ink", "Text on accent"],
      ["danger", "Errors, delete"],
      ["danger-ink", "Text on danger"],
      ["warn", "Offline"],
      ["glow", "Reading light, current"],
      ["overlay", "Label over images"],
      ["mark-search", "Matched words"],
    ],
  },
];

const RADII = ["radius-s", "radius-m", "radius-l", "radius-pill"];
const SPACES = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `space-${n}`);
const TYPE: [string, string, boolean][] = [
  ["text-display", "Your shelves", true],
  ["text-xl", "A book serif for titles", true],
  ["text-l", "Section heading", true],
  ["text-base", "Body text in the clean sans the interface uses.", false],
  ["text-m", "Buttons, menus and controls", false],
  ["text-s", "Hints under controls", false],
  ["text-xs", "LABELS AND COUNTS", false],
];

/** The value each token has inside `el`, read once laid out. */
function useTokenValues(names: string[]) {
  const ref = useRef<HTMLDivElement>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  useLayoutEffect(() => {
    const style = ref.current && getComputedStyle(ref.current);
    if (style) setValues(Object.fromEntries(names.map((n) => [n, style.getPropertyValue(`--${n}`).trim()])));
    // The names are constants.
  }, []);
  return { ref, values };
}

const ALL_TOKENS = [...COLOURS.flatMap((g) => g.tokens.map(([n]) => n)), ...RADII, ...SPACES, ...TYPE.map(([n]) => n), "fast", "med", "ease", "shadow-1", "shadow-2", "shadow-3", "highlight-top"];

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="sg__section">
      <h3 className="sg__h">{title}</h3>
      {children}
    </section>
  );
}

function Pane({ scheme }: { scheme: Scheme }) {
  const { ref, values } = useTokenValues(ALL_TOKENS);
  const [primaryOn, setPrimaryOn] = useState(true);
  const [toggle, setToggle] = useState(true);
  const [seg, setSeg] = useState<"system" | "light" | "dark">("system");
  const [tab, setTab] = useState<"shelves" | "notes" | "files">("shelves");
  const [chip, setChip] = useState(true);
  const [tags, setTags] = useState(["poetry", "to lend"]);
  const [dialog, setDialog] = useState<"dialog" | "sheet" | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [moved, setMoved] = useState(false);
  const [picked, setPicked] = useState("Title");
  const name = scheme === "light" ? "Light" : "Dark";
  const Box = dialog === "sheet" ? Sheet : Dialog;
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 4000);
    return () => clearTimeout(t);
  }, [toast]);

  return (
    <div className="sg__pane" data-theme-scope={scheme} ref={ref}>
      <h2 className="sg__pane-title">{name}</h2>

      <Section title="Colour">
        {COLOURS.map((g) => (
          <div key={g.group} className="sg__group">
            <p className="sg__label">{g.group}</p>
            <ul className="sg__swatches">
              {g.tokens.map(([n, use]) => (
                <li key={n} className="sg__swatch">
                  <span className="sg__chip" style={{ background: `var(--${n})` }} />
                  <span>
                    <code>--{n}</code>
                    <span className="sg__use">{use}</span>
                    <span className="sg__value">{values[n]}</span>
                  </span>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </Section>

      <Section title="Elevation: lit from above">
        <div className="sg__row sg__elev">
          {[1, 2, 3].map((n) => (
            <div key={n} className="sg__card" style={{ boxShadow: `var(--shadow-${n}), var(--highlight-top)` }}>
              <strong>Level {n}</strong>
              <code>--shadow-{n}</code>
              <span className="sg__use">{n === 1 ? "Buttons, chips" : n === 2 ? "Hover, tabs, toast" : "Panels, menus, dialogs"}</span>
            </div>
          ))}
        </div>
        <p className="sg__note">
          Each level pairs a downward shadow with <code>--highlight-top</code>, a bright top edge. Shelves catch the light on their ledge:
        </p>
        <div className="sg__ledge" aria-hidden>
          <div className="empty__ledge" />
        </div>
      </Section>

      <Section title="Radius">
        <div className="sg__row">
          {RADII.map((r) => (
            <div key={r} className="sg__radius" style={{ borderRadius: `var(--${r})` }}>
              <code>--{r}</code>
              <span className="sg__value">{values[r]}</span>
            </div>
          ))}
        </div>
      </Section>

      <Section title="Spacing">
        <ul className="sg__spaces">
          {SPACES.map((s) => (
            <li key={s}>
              <code>--{s}</code>
              <span className="sg__bar" style={{ width: `var(--${s})` }} />
              <span className="sg__value">{values[s]}</span>
            </li>
          ))}
        </ul>
      </Section>

      <Section title="Type">
        <ul className="sg__type">
          {TYPE.map(([t, sample, serif]) => (
            <li key={t}>
              <span className="sg__sample" style={{ fontSize: `var(--${t})`, fontFamily: serif ? "var(--font-serif)" : "var(--font-sans)" }}>
                {sample}
              </span>
              <code>
                --{t} · {serif ? "serif" : "sans"}
              </code>
            </li>
          ))}
        </ul>
      </Section>

      <Section title="Motion">
        <p className="sg__note">
          Calm and short, ease-out, no bounce: <code>--fast</code> {values.fast}, <code>--med</code> {values.med}. Both are 0 with reduced motion.
        </p>
        <div className="sg__row">
          <Button size="s" onClick={() => setMoved((m) => !m)}>
            Play
          </Button>
          <span className="sg__track">
            <span className={`sg__dot${moved ? " is-moved" : ""}`} style={{ transitionDuration: "var(--fast)" }} />
          </span>
          <span className="sg__track">
            <span className={`sg__dot${moved ? " is-moved" : ""}`} style={{ transitionDuration: "var(--med)" }} />
          </span>
        </div>
      </Section>

      <Section title="Button">
        <div className="sg__row">
          <Button variant="primary">Primary</Button>
          <Button>Default</Button>
          <Button variant="danger">Delete</Button>
          <Button disabled>Disabled</Button>
        </div>
        <div className="sg__row">
          <Button size="s">Small</Button>
          <Button>Medium</Button>
          <Button size="l">Large</Button>
          <Button variant="primary" size="s" aria-pressed={primaryOn} onClick={() => setPrimaryOn((o) => !o)}>
            {primaryOn ? "Pressed" : "Press me"}
          </Button>
        </div>
      </Section>

      <Section title="Icon button">
        <div className="sg__row">
          <IconButton label="All notes">
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden>
              <path d="M3.5 2.5h9v11l-4.5-2.5-4.5 2.5z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
            </svg>
          </IconButton>
          <IconButton label="Disabled" disabled>
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden>
              <path d="M3.5 2.5h9v11l-4.5-2.5-4.5 2.5z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
            </svg>
          </IconButton>
          <IconButton label="Next book" size="l">
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden>
              <path d="m6 3 5 5-5 5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </IconButton>
        </div>
      </Section>

      <Section title="Field">
        <div className="sg__fields">
          <Field label="Title" placeholder="The Waves" />
          <Field label="Author" defaultValue="Virginia Woolf" hint="As printed on the cover." />
          <Field label="ISBN" defaultValue="12345" error="An ISBN has 10 or 13 digits." />
          <Field label="File" defaultValue="the-waves.epub" disabled />
        </div>
      </Section>

      <Section title="Toggle">
        <Toggle label="Dim by reading progress" hint="Unread books start dim and light up as you read." checked={toggle} onChange={setToggle} />
        <Toggle label="Off" checked={false} onChange={() => {}} />
        <Toggle label="Disabled" checked disabled onChange={() => {}} />
      </Section>

      <Section title="Segmented and tabs">
        <Segmented
          label="Theme"
          options={[
            { value: "system", label: "Auto" },
            { value: "light", label: "Light" },
            { value: "dark", label: "Dark" },
          ]}
          value={seg}
          onChange={setSeg}
        />
        <Tabs
          label="Library"
          value={tab}
          onChange={setTab}
          tabs={[
            { value: "shelves", label: "Shelves", content: <p className="sg__note">Arrow keys move between tabs.</p> },
            { value: "notes", label: "Notes", content: <p className="sg__note">Every highlight and note.</p> },
            { value: "files", label: "Files", content: <p className="sg__note">Storage and downloads.</p> },
          ]}
        />
      </Section>

      <Section title="Chip">
        <div className="sg__row">
          <Chip>EPUB</Chip>
          <Chip selected={chip} onToggle={() => setChip((c) => !c)}>
            Reading
          </Chip>
          <Chip selected={false} onToggle={() => {}}>
            Finished
          </Chip>
          {tags.map((t) => (
            <Chip key={t} onRemove={() => setTags((all) => all.filter((x) => x !== t))} removeLabel={`Remove tag ${t}`}>
              {t}
            </Chip>
          ))}
        </div>
      </Section>

      <Section title="Menu">
        <Menu
          label="Sort by"
          align="start"
          trigger={(p) => (
            <button type="button" className="btn" {...p}>
              Sort by {picked.toLowerCase()}
            </button>
          )}
          items={[
            ...["Title", "Author", "Recently added"].map((l) => ({ label: l, checked: picked === l, onSelect: () => setPicked(l) })),
            { label: "Delete shelf", danger: true, onSelect: () => setToast("Nothing was deleted: this is the styleguide") },
          ]}
        />
      </Section>

      <Section title="Dialog, sheet and toast">
        <div className="sg__row">
          <Button onClick={() => setDialog("dialog")}>Open dialog</Button>
          <Button onClick={() => setDialog("sheet")}>Open sheet</Button>
          <Button onClick={() => setToast(`A toast in ${name.toLowerCase()}`)}>Show toast</Button>
        </div>
        <div className="toast is-visible has-action sg__toast">
          Moved “The Waves” to Fiction
          <button type="button" className="toast__action">
            Undo
          </button>
        </div>
      </Section>

      {dialog && (
        <Box themeScope={scheme} title={dialog === "sheet" ? "A sheet" : "A dialog"} onClose={() => setDialog(null)}>
          <div className="dialog__body">
            <p>
              {dialog === "sheet"
                ? "On a phone this rises from the bottom edge; on a wider screen it floats at the right."
                : "Focus stays inside until it closes. Escape, the close button or the dim area behind close it, and focus goes back to the button that opened it."}
            </p>
            <Field label="Shelf name" placeholder="Poetry" />
          </div>
          <div className="dialog__foot">
            <Button onClick={() => setDialog(null)}>Cancel</Button>
            <Button variant="primary" onClick={() => setDialog(null)}>
              Save
            </Button>
          </div>
        </Box>
      )}
      <div data-theme-scope={scheme}>
        <Toast message={toast} />
      </div>
    </div>
  );
}

export default function Styleguide({ onClose }: { onClose: () => void }) {
  const [playground, setPlayground] = useState(playgroundFromHash);
  useEffect(() => {
    const sync = () => setPlayground(playgroundFromHash());
    addEventListener("hashchange", sync);
    return () => removeEventListener("hashchange", sync);
  }, []);
  if (playground)
    return (
      <Suspense fallback={null}>
        <Playground onClose={onClose} />
      </Suspense>
    );
  return (
    <div className="sg">
      <header className="sg__head">
        <button type="button" className="link-btn" onClick={onClose}>
          ← Library
        </button>
        <h1 className="sg__title">Styleguide</h1>
        <p className="sg__intro">
          The porcelain gallery&rsquo;s tokens and base components, in light and dark. Tokens live in <code>web/src/styles/tokens.css</code>, components
          in <code>web/src/components/ui</code>. Viewing this page doesn&rsquo;t change your theme. Animations have their own{" "}
          <a href="#playground">playground</a>.
        </p>
      </header>
      <div className="sg__panes">
        <Pane scheme="light" />
        <Pane scheme="dark" />
      </div>
    </div>
  );
}
