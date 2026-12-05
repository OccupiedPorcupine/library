import { forwardRef, useId, type InputHTMLAttributes, type ReactNode } from "react";
import { cx } from "./cx";

/** A text box on an inset porcelain well (.field__input). */
export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function Input({ className, ...rest }, ref) {
  return <input ref={ref} className={cx("field__input", className)} {...rest} />;
});

export interface FieldProps extends InputHTMLAttributes<HTMLInputElement> {
  label: ReactNode;
  /** Help under the box, linked to it for screen readers. */
  hint?: ReactNode;
  /** Shown under the box in the danger colour; marks the box invalid. */
  error?: ReactNode;
  /** Spans both columns of a two-column form grid. */
  wide?: boolean;
}

/** A labelled input with optional hint and error. */
export const Field = forwardRef<HTMLInputElement, FieldProps>(function Field({ label, hint, error, wide, className, id, ...rest }, ref) {
  const auto = useId();
  const inputId = id ?? auto;
  const hintId = hint ? `${inputId}-hint` : undefined;
  const errorId = error ? `${inputId}-error` : undefined;
  return (
    <div className={cx("field", wide && "field--wide", className)}>
      <label className="field__label" htmlFor={inputId}>
        {label}
      </label>
      <Input
        ref={ref}
        id={inputId}
        aria-invalid={error ? true : undefined}
        aria-describedby={[hintId, errorId].filter(Boolean).join(" ") || undefined}
        {...rest}
      />
      {hint && (
        <span className="field__hint" id={hintId}>
          {hint}
        </span>
      )}
      {error && (
        <span className="field__error" id={errorId} role="alert">
          {error}
        </span>
      )}
    </div>
  );
});
