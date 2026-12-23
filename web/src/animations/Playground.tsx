/**
 * The animation playground (#18), at #playground: every module for every slot, each previewed on demand
 * on a small stand-in (a book and a reader, a page, a shelf), and picked with one click. The switch for
 * experimental modules lives here. Loaded on demand, like the styleguide.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { setPref, usePrefs } from "../lib/prefs";
import { Button, Chip, Toggle } from "../components/ui";
import { modulesFor, pick, SLOT_NAMES } from "./registry";
import { lowPower, reducedMotion } from "./runtime";
import { SLOT_PREF, SLOTS, type AnimationModule, type Impls, type Slot } from "./slots";
import "../styles/styleguide.css";
import "./animations.css";

type ModuleOf<S extends Slot> = Extract<AnimationModule, { slot: S }>;
const loadImpl = async <S extends Slot>(m: ModuleOf<S>): Promise<Impls[S]> => (await m.load()).default as Impls[S];

const PAGES = [
  "It was a bright cold day in April, and the clocks were striking thirteen. The hallway smelt of boiled cabbage and old rag mats.",
  "Call me Ishmael. Some years ago, never mind how long precisely, having little or no money in my purse, I thought I would sail about a little.",
  "Happy families are all alike; every unhappy family is unhappy in its own way. Everything was in confusion in the Oblonskys’ house.",
  "In my younger and more vulnerable years my father gave me some advice that I’ve been turning over in my mind ever since.",
];
const SPINES = ["#2f4b6e", "#7a2e35", "#2f5a46", "#5b4a7a", "#8a6a3a", "#3a3d44", "#6e3b2f", "#2f566e"];

/** The stand-in reader: plays the module on itself as it mounts, before its first paint. */
function MockReader({ impl, from }: { impl: Impls["open"]; from: () => DOMRect | null }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => void impl.play(ref.current!, from()), [impl, from]);
  return (
    <div className="play__reader" ref={ref} aria-hidden>
      <div className="play__bar" />
      <div className="play__lines">
        {Array.from({ length: 7 }, (_, i) => (
          <span key={i} style={{ width: `${92 - ((i * 17) % 30)}%` }} />
        ))}
      </div>
    </div>
  );
}

/** A book on a ledge and, when previewing, a stand-in reader that opens from it. */
function OpenStage({ impl, run }: { impl: Impls["open"] | null; run: number }) {
  const bookRef = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState(0);
  useEffect(() => {
    if (!run) return;
    setShown(run);
    const t = setTimeout(() => setShown(0), 1600);
    return () => clearTimeout(t);
  }, [run]);
  const from = useRef(() => bookRef.current?.getBoundingClientRect() ?? null).current;
  return (
    <div className="play__stage play__stage--open">
      <div className="play__ledge" aria-hidden />
      <div className="play__book" ref={bookRef} aria-hidden>
        <span>The Waves</span>
      </div>
      {impl && shown > 0 && <MockReader key={shown} impl={impl} from={from} />}
    </div>
  );
}

/** A page with arrows either side; each turn plays the module on it. */
function TurnStage({ impl, run }: { impl: Impls["turn"] | null; run: number }) {
  const pageRef = useRef<HTMLDivElement>(null);
  const [n, setN] = useState(0);
  const turn = useRef<-1 | 1 | null>(null);
  const last = useRef<Animation | void>(undefined);
  const go = (side: -1 | 1) => {
    turn.current = side;
    setN((v) => v + side);
  };
  // A preview is one turn forward.
  useEffect(() => {
    if (run) go(1);
  }, [run]);
  // The new page is in place but not painted yet: animate it in.
  useLayoutEffect(() => {
    const side = turn.current;
    turn.current = null;
    if (!side || !impl || !pageRef.current) return;
    last.current?.cancel();
    // In a book a slide follows your finger within a chapter; here it plays as a chapter change.
    last.current = impl.play?.(pageRef.current, { side, chapter: impl.slide });
  }, [n, impl]);
  const text = PAGES[((n % PAGES.length) + PAGES.length) % PAGES.length];
  return (
    <div className="play__stage play__stage--turn">
      <Button size="s" aria-label="Previous page" onClick={() => go(-1)}>
        ‹
      </Button>
      <div className="play__page-frame">
        <div className="play__page" ref={pageRef}>
          <p>{text}</p>
          <span className="play__folio">{n + 1}</span>
        </div>
      </div>
      <Button size="s" aria-label="Next page" onClick={() => go(1)}>
        ›
      </Button>
    </div>
  );
}

/** A short shelf of spines with the ambience module mounted on it. */
function ShelfStage({ impl }: { impl: Impls["shelf"] | null }) {
  const stageRef = useRef<HTMLDivElement>(null);
  useEffect(() => (impl && stageRef.current ? impl.mount?.(stageRef.current) : undefined), [impl]);
  return (
    <div className="play__stage play__stage--shelf" ref={stageRef}>
      <div className="stage__books play__spines" aria-hidden>
        {SPINES.map((c, i) => (
          <span key={c} style={{ background: c, height: `${70 + ((i * 13) % 26)}%` }} />
        ))}
      </div>
    </div>
  );
}

function SlotSection<S extends Slot>({ slot, labs }: { slot: S; labs: boolean }) {
  const prefs = usePrefs();
  const list = modulesFor(slot, labs) as ModuleOf<S>[];
  const inUse = pick(slot, prefs[SLOT_PREF[slot]], { labs, reducedMotion: false, lowPower: false }).id;
  const [preview, setPreview] = useState<{ module: ModuleOf<S>; impl: Impls[S]; run: number } | null>(null);
  const play = async (m: ModuleOf<S>) => {
    const impl = await loadImpl(m);
    setPreview((p) => ({ module: m, impl, run: (p?.run ?? 0) + 1 }));
  };
  const current = preview?.module ?? null;
  const impl = preview?.impl ?? null;
  const run = preview?.run ?? 0;
  return (
    <section className="sg__section play__slot" aria-labelledby={`play-${slot}`}>
      <h2 className="sg__h" id={`play-${slot}`}>
        {SLOT_NAMES[slot]}
      </h2>
      <div className="play__body">
        {slot === "open" ? (
          <OpenStage impl={impl as Impls["open"] | null} run={run} />
        ) : slot === "turn" ? (
          <TurnStage impl={impl as Impls["turn"] | null} run={run} />
        ) : (
          <ShelfStage impl={impl as Impls["shelf"] | null} />
        )}
        <ul className="play__modules">
          {list.map((m) => (
            <li key={m.id} className={`play__module${current?.id === m.id ? " is-previewing" : ""}`}>
              <div className="play__name">
                <strong>{m.name}</strong>
                {m.experimental && <Chip>Experimental</Chip>}
                {inUse === m.id && <span className="play__in-use">In use</span>}
              </div>
              {m.description && <p className="sg__use">{m.description}</p>}
              <div className="play__actions">
                <Button size="s" onClick={() => void play(m)}>
                  Preview
                </Button>
                <Button size="s" variant={inUse === m.id ? "default" : "primary"} disabled={inUse === m.id} onClick={() => setPref(SLOT_PREF[slot], m.id)}>
                  {inUse === m.id ? "Chosen" : "Use"}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

export default function Playground({ onClose }: { onClose: () => void }) {
  const { labs } = usePrefs();
  const off = reducedMotion() || lowPower();
  return (
    <div className="sg play">
      <header className="sg__head">
        <button type="button" className="link-btn" onClick={onClose}>
          ← Library
        </button>
        <h1 className="sg__title">Animation playground</h1>
        <p className="sg__intro">
          Every animation the app can play, by where it plays. Preview one, then use it. Each is a module in <code>web/src/animations</code>: one file and a
          line in <code>registry.ts</code>.
        </p>
        {off && (
          <p className="sg__note play__off">
            {reducedMotion() ? "This device asks for reduced motion" : "Low power is on"}, so the app keeps animations off. Previews still play when you ask.
          </p>
        )}
        <Toggle className="play__labs" label="Show experimental animations" hint="Lists modules still being tried out, here and in Settings." checked={labs} onChange={(on) => setPref("labs", on)} />
      </header>
      <div className="play__slots">
        {SLOTS.map((slot) => (
          <SlotSection key={`${slot}:${labs}`} slot={slot} labs={labs} />
        ))}
      </div>
    </div>
  );
}
