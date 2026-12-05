import { useId, useRef, type KeyboardEvent, type ReactNode } from "react";
import { cx } from "./cx";

/** Arrow keys, Home and End move between the buttons of a one-of-many group (roving focus). */
function useRoving<T extends string>(values: T[], value: T, onChange: (v: T) => void) {
  const refs = useRef(new Map<T, HTMLButtonElement>());
  const onKeyDown = (e: KeyboardEvent) => {
    const i = values.indexOf(value);
    const keys: Record<string, number> = { ArrowRight: i + 1, ArrowDown: i + 1, ArrowLeft: i - 1, ArrowUp: i - 1, Home: 0, End: values.length - 1 };
    if (!(e.key in keys)) return;
    e.preventDefault();
    const next = values[(keys[e.key]! + values.length) % values.length]!;
    onChange(next);
    refs.current.get(next)?.focus();
  };
  const ref = (v: T) => (el: HTMLButtonElement | null) => void (el ? refs.current.set(v, el) : refs.current.delete(v));
  return { onKeyDown, ref };
}

export interface Option<T extends string> {
  value: T;
  label: ReactNode;
}

/** A row of choices where exactly one is on (a radio group), such as Auto / Light / Dark. */
export function Segmented<T extends string>({ label, options, value, onChange, className }: { label: string; options: Option<T>[]; value: T; onChange: (v: T) => void; className?: string }) {
  const roving = useRoving(
    options.map((o) => o.value),
    value,
    onChange,
  );
  return (
    <div className={cx("segmented", className)} role="radiogroup" aria-label={label} onKeyDown={roving.onKeyDown}>
      {options.map((o) => (
        <button
          key={o.value}
          ref={roving.ref(o.value)}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          tabIndex={value === o.value ? 0 : -1}
          className={value === o.value ? "is-on" : undefined}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export interface Tab<T extends string> extends Option<T> {
  content: ReactNode;
}

/** Tabs that switch the panel below them (WAI-ARIA tabs, activated as focus moves). */
export function Tabs<T extends string>({ label, tabs, value, onChange, className }: { label: string; tabs: Tab<T>[]; value: T; onChange: (v: T) => void; className?: string }) {
  const id = useId();
  const roving = useRoving(
    tabs.map((t) => t.value),
    value,
    onChange,
  );
  const current = tabs.find((t) => t.value === value);
  return (
    <div className={cx("ui-tabs", className)}>
      <div className="segmented segmented--tabs" role="tablist" aria-label={label} onKeyDown={roving.onKeyDown}>
        {tabs.map((t) => (
          <button
            key={t.value}
            ref={roving.ref(t.value)}
            type="button"
            role="tab"
            id={`${id}-tab-${t.value}`}
            aria-selected={value === t.value}
            aria-controls={`${id}-panel`}
            tabIndex={value === t.value ? 0 : -1}
            className={value === t.value ? "is-on" : undefined}
            onClick={() => onChange(t.value)}
          >
            {t.label}
          </button>
        ))}
      </div>
      <div className="ui-tabs__panel" role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-tab-${value}`} tabIndex={0}>
        {current?.content}
      </div>
    </div>
  );
}
