import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { cx } from "./cx";

/**
 * A panel that drops from a button (settings, menus): closes on Escape (focus goes back to the button),
 * on a press outside, and when the button is pressed again. Spread `triggerProps` on the button and
 * `panelProps` on the panel; `rootRef` goes on an element holding both.
 */
export function usePopover() {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const close = useCallback((refocus = true) => {
    setOpen(false);
    if (refocus) triggerRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => rootRef.current?.contains(e.target as Node) || setOpen(false);
    const esc = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      close();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", esc);
    };
  }, [open, close]);

  return {
    open,
    setOpen,
    close,
    rootRef,
    triggerProps: {
      ref: triggerRef,
      "aria-expanded": open,
      "aria-controls": panelId,
      onClick: () => setOpen((o) => !o),
    },
    panelProps: { id: panelId, hidden: !open },
  };
}

export interface MenuItem {
  label: ReactNode;
  onSelect: () => void;
  /** Makes the item a radio choice that shows a tick when true. */
  checked?: boolean;
  disabled?: boolean;
  danger?: boolean;
}

export interface MenuProps {
  /** The menu's accessible name. */
  label: string;
  /** The button that opens it; spread the given props onto a <button>. */
  trigger: (props: ReturnType<typeof usePopover>["triggerProps"] & { "aria-haspopup": "menu"; onKeyDown: (e: KeyboardEvent) => void }) => ReactNode;
  items: MenuItem[];
  /** Which edge of the button the menu lines up with. */
  align?: "start" | "end";
}

/**
 * A menu of actions (WAI-ARIA menu button): arrow keys move, Home/End jump, Enter or Space picks,
 * Escape closes and Tab leaves. Opening with the keyboard focuses the first item (ArrowUp: the last).
 */
export function Menu({ label, trigger, items, align = "end" }: MenuProps) {
  const pop = usePopover();
  const listRef = useRef<HTMLUListElement>(null);
  const want = useRef<"first" | "last" | null>(null);

  const buttons = () => [...(listRef.current?.querySelectorAll<HTMLButtonElement>("[role^=menuitem]:not(:disabled)") ?? [])];
  useEffect(() => {
    if (!pop.open) return;
    const all = buttons();
    (want.current === "last" ? all[all.length - 1] : all[0])?.focus();
    want.current = null;
  }, [pop.open]);

  const onTriggerKey = (e: KeyboardEvent) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      want.current = e.key === "ArrowUp" ? "last" : "first";
      pop.setOpen(true);
    }
  };
  const onListKey = (e: KeyboardEvent) => {
    const all = buttons();
    const i = all.indexOf(document.activeElement as HTMLButtonElement);
    const go = (j: number) => (e.preventDefault(), all[(j + all.length) % all.length]?.focus());
    if (e.key === "ArrowDown") go(i + 1);
    else if (e.key === "ArrowUp") go(i - 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(all.length - 1);
    else if (e.key === "Tab") pop.close(false);
  };

  return (
    <div className="menu-root" ref={pop.rootRef}>
      {trigger({ ...pop.triggerProps, "aria-haspopup": "menu", onKeyDown: onTriggerKey })}
      <ul className={cx("menu", align === "start" && "menu--start")} role="menu" aria-label={label} ref={listRef} onKeyDown={onListKey} {...pop.panelProps}>
        {items.map((item, i) => (
          <li key={i} role="none">
            <button
              type="button"
              role={item.checked === undefined ? "menuitem" : "menuitemradio"}
              aria-checked={item.checked}
              tabIndex={-1}
              disabled={item.disabled}
              className={cx("menu__item", item.danger && "is-danger")}
              onClick={() => {
                pop.close();
                item.onSelect();
              }}
            >
              <span className="menu__check" aria-hidden>
                {item.checked && (
                  <svg width="12" height="12" viewBox="0 0 12 12">
                    <path d="M2.5 6.5 5 9l4.5-6" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                )}
              </span>
              {item.label}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
