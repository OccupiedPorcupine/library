import type { ReactNode } from "react";
import { cx } from "./cx";

export type ChipProps =
  /** A quiet label, such as a format. */
  | { children: ReactNode; className?: string; selected?: never; onToggle?: never; onRemove?: never }
  /** A filter that is on or off. */
  | { children: ReactNode; className?: string; selected: boolean; onToggle: () => void; disabled?: boolean; onRemove?: never }
  /** A tag that can be taken off; `removeLabel` names what removing does, e.g. "Remove tag poetry". */
  | { children: ReactNode; className?: string; onRemove: () => void; removeLabel: string; selected?: never; onToggle?: never };

export function Chip(props: ChipProps) {
  if ("onToggle" in props && props.onToggle) {
    return (
      <button type="button" className={cx("pill pill--toggle", props.selected && "is-on", props.className)} aria-pressed={props.selected} disabled={props.disabled} onClick={props.onToggle}>
        {props.children}
      </button>
    );
  }
  if ("onRemove" in props && props.onRemove) {
    return (
      <span className={cx("pill pill--tag", props.className)}>
        {props.children}
        <button type="button" className="pill__x" onClick={props.onRemove} aria-label={props.removeLabel}>
          <svg width="8" height="8" viewBox="0 0 12 12" aria-hidden>
            <path d="m2 2 8 8M10 2l-8 8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
          </svg>
        </button>
      </span>
    );
  }
  return <span className={cx("chip", props.className)}>{props.children}</span>;
}
