import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from "react";
import { cx } from "./cx";

export type ButtonVariant = "default" | "primary" | "danger";
export type ButtonSize = "s" | "m" | "l";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
}

/** The porcelain button (.btn): raised, lit from above. Primary is ink-filled, danger is for deleting. */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button({ variant = "default", size = "m", className, type = "button", ...rest }, ref) {
  return <button ref={ref} type={type} className={cx("btn", variant !== "default" && `btn--${variant}`, size !== "m" && `btn--${size}`, className)} {...rest} />;
});

export interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "aria-label" | "children"> {
  /** What the button does, read out by screen readers (it has no visible text). */
  label: string;
  /** m: the 34px round button of the top bar and panels; l: the 44px one under each shelf. */
  size?: "m" | "l";
  children: ReactNode;
}

/** A round button with only an icon. */
export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton({ label, size = "m", className, type = "button", ...rest }, ref) {
  return <button ref={ref} type={type} aria-label={label} className={cx(size === "l" ? "round-btn" : "icon-btn", className)} {...rest} />;
});

/** The cross used by close buttons. */
export function CloseIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden>
      <path d="m2 2 8 8M10 2l-8 8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}
