import type { ReactNode } from "react";
import { cx } from "./cx";

export interface ToastProps {
  /** What to say; nothing hides the toast. */
  message: ReactNode | null;
  /** One action offered with it, such as Undo. */
  action?: { label: string; run: () => void } | null;
}

/**
 * A short message at the bottom of the screen. It is a polite live region that is always in the page,
 * so screen readers announce each new message without moving focus.
 */
export function Toast({ message, action }: ToastProps) {
  const shown = message !== null && message !== undefined && message !== "";
  return (
    <div className={cx("toast", shown && "is-visible", shown && action && "has-action")} role="status">
      {message}
      {shown && action && (
        <button type="button" className="toast__action" onClick={action.run}>
          {action.label}
        </button>
      )}
    </div>
  );
}
