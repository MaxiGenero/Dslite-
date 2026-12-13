import { useId, type InputHTMLAttributes } from "react";
import "./Checkbox.css";

export interface CheckboxProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "type"> {
  label: string;
  description?: string;
}

export function Checkbox({ label, description, id, ...props }: CheckboxProps) {
  const autoId = useId();
  const inputId = id ?? autoId;
  return (
    <label className="ds-check" htmlFor={inputId}>
      <input id={inputId} type="checkbox" className="ds-check__input" {...props} />
      <span className="ds-check__text">
        <span className="ds-check__label">{label}</span>
        {description && <span className="ds-check__desc">{description}</span>}
      </span>
    </label>
  );
}
