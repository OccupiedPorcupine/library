import { useEffect, useId, useRef, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { CloseIcon, IconButton } from "./Button";
import { cx, focusables } from "./cx";

/** Open dialogs, newest last: Escape closes only the top one. */
const stack: symbol[] = [];

export interface DialogProps {
  onClose: () => void;
  /** Shown in the dialog's bar and used as its accessible name. */
  title: ReactNode;
  children: ReactNode;
  /** Class of the box: "dialog" (centred card) by default; "sheet" for a bottom sheet on phones. */
  className?: string;
  /** What gets focus on open; the dialog itself when not given. */
  initialFocus?: RefObject<HTMLElement>;
  /** Extra content in the bar, before the close button. */
  actions?: ReactNode;
  /** Shows the dialog in this theme whatever the page's (used by the styleguide). */
  themeScope?: "light" | "dark";
}

/**
 * A modal dialog over a dimmed scrim. Focus moves in on open, Tab stays inside, Escape or the scrim closes it,
 * and focus goes back to whatever had it before. Rendered at the end of <body> so no parent clips it.
 */
export function Dialog({ onClose, title, children, className = "dialog", initialFocus, actions, themeScope }: DialogProps) {
  const boxRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const me = Symbol("dialog");
    stack.push(me);
    const before = document.activeElement as HTMLElement | null;
    (initialFocus?.current ?? boxRef.current)?.focus();
    const esc = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || stack[stack.length - 1] !== me) return;
      e.preventDefault();
      closeRef.current();
    };
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("keydown", esc);
      stack.splice(stack.indexOf(me), 1);
      if (before?.isConnected) before.focus();
    };
    // Set up once, on open (the latest onClose is read through closeRef).
  }, []);

  const trap = (e: KeyboardEvent) => {
    if (e.key !== "Tab" || !boxRef.current) return;
    const all = focusables(boxRef.current);
    if (!all.length) return e.preventDefault();
    const first = all[0]!;
    const last = all[all.length - 1]!;
    const at = document.activeElement;
    if (e.shiftKey && (at === first || at === boxRef.current)) (e.preventDefault(), last.focus());
    else if (!e.shiftKey && at === last) (e.preventDefault(), first.focus());
  };

  return createPortal(
    <div className="panel-root" data-theme-scope={themeScope}>
      <div className="panel-scrim" onClick={onClose} aria-hidden />
      <div className={className} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} ref={boxRef} onKeyDown={trap}>
        <div className="panel__bar">
          <span className="panel__kicker" id={titleId}>
            {title}
          </span>
          <span className="dialog__actions">
            {actions}
            <IconButton label="Close" onClick={onClose}>
              <CloseIcon />
            </IconButton>
          </span>
        </div>
        {children}
      </div>
    </div>,
    document.body,
  );
}

/** A dialog that rises from the bottom edge on phones, and floats at the right on wider screens. */
export function Sheet({ className, ...props }: DialogProps) {
  return <Dialog {...props} className={cx("sheet", className)} />;
}
