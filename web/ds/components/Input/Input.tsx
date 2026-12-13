import { useId, type InputHTMLAttributes, type ReactNode } from "react";
import "./Input.css";

export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
  label?: string;
  hint?: string;
  error?: string;
  requiredMark?: boolean;
  leftIcon?: ReactNode;
}

export function Input({ label, hint, error, requiredMark, leftIcon, id, className = "", ...props }: InputProps) {
  const autoId = useId();
  const inputId = id ?? autoId;
  const hintId = hint ? `${inputId}-hint` : undefined;
  const errorId = error ? `${inputId}-error` : undefined;

  return (
    <div className={`ds-field ${className}`.trim()}>
      {label && (
        <label className="ds-field__label" htmlFor={inputId}>
          {label}
          {requiredMark && <span aria-hidden="true" className="ds-field__required"> *</span>}
        </label>
      )}
      <div className="ds-field__control-wrap">
        {leftIcon && <span className="ds-field__icon" aria-hidden="true">{leftIcon}</span>}
        <input
          id={inputId}
          className="ds-input"
          aria-invalid={error ? true : undefined}
          aria-describedby={[hintId, errorId].filter(Boolean).join(" ") || undefined}
          {...props}
        />
      </div>
      {error ? (
        <p className="ds-field__error" id={errorId} role="alert">{error}</p>
      ) : hint ? (
        <p className="ds-field__hint" id={hintId}>{hint}</p>
      ) : null}
    </div>
  );
}
