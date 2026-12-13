import { useId, type SelectHTMLAttributes } from "react";
import "./Select.css";

export interface SelectOption { value: string; label: string; disabled?: boolean }

export interface SelectProps extends Omit<SelectHTMLAttributes<HTMLSelectElement>, "children"> {
  label?: string;
  hint?: string;
  error?: string;
  options: SelectOption[];
  placeholder?: string;
}

export function Select({ label, hint, error, options, placeholder, id, className = "", ...props }: SelectProps) {
  const autoId = useId();
  const selectId = id ?? autoId;
  return (
    <div className={`ds-field ${className}`.trim()}>
      {label && <label className="ds-field__label" htmlFor={selectId}>{label}</label>}
      <div className="ds-select-wrap">
        <select
          id={selectId}
          className="ds-select"
          aria-invalid={error ? true : undefined}
          defaultValue={placeholder ? "" : undefined}
          {...props}
        >
          {placeholder && <option value="" disabled>{placeholder}</option>}
          {options.map((o) => (
            <option key={o.value} value={o.value} disabled={o.disabled}>{o.label}</option>
          ))}
        </select>
        <span className="ds-select__chevron" aria-hidden="true">▾</span>
      </div>
      {error ? <p className="ds-field__error" role="alert">{error}</p> : hint ? <p className="ds-field__hint">{hint}</p> : null}
    </div>
  );
}
