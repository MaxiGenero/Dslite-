import { useId, type InputHTMLAttributes } from "react";
import "./Switch.css";

export interface SwitchProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "type"> {
  label: string;
}

export function Switch({ label, id, ...props }: SwitchProps) {
  const autoId = useId();
  const inputId = id ?? autoId;
  return (
    <label className="ds-switch" htmlFor={inputId}>
      <input id={inputId} type="checkbox" role="switch" className="ds-switch__input" {...props} />
      <span className="ds-switch__track" aria-hidden="true"><span className="ds-switch__thumb" /></span>
      <span className="ds-check__label">{label}</span>
    </label>
  );
}
