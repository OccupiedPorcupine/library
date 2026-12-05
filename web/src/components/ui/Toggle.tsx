import { useId, type InputHTMLAttributes, type ReactNode } from "react";
import { cx } from "./cx";

export interface ToggleProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "onChange" | "checked"> {
  checked: boolean;
  onChange: (on: boolean) => void;
  /** With a label, the whole row is the click target; without one, pass aria-label. */
  label?: ReactNode;
  hint?: ReactNode;
}

/** An on/off switch (a checkbox with role="switch", so it is a real form control with keyboard support). */
export function Toggle({ checked, onChange, label, hint, className, ...rest }: ToggleProps) {
  const hintId = useId();
  const input = (
    <input
      type="checkbox"
      role="switch"
      className={cx("switch", !label && className)}
      checked={checked}
      aria-describedby={label && hint ? hintId : undefined}
      onChange={(e) => onChange(e.target.checked)}
      {...rest}
    />
  );
  if (!label) return input;
  return (
    <label className={cx("switch-row", className)}>
      <span>
        <span className="switch-row__title">{label}</span>
        {hint && (
          <span className="switch-row__hint" id={hintId}>
            {hint}
          </span>
        )}
      </span>
      {input}
    </label>
  );
}
