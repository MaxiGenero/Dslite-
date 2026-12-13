import { useId, type InputHTMLAttributes } from "react";
import "./Radio.css";

export interface RadioProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "type"> {
  label: string;
  description?: string;
}

export function Radio({ label, description, id, ...props }: RadioProps) {
  const autoId = useId();
  const inputId = id ?? autoId;
  return (
    <label className="ds-radio" htmlFor={inputId}>
      <input id={inputId} type="radio" className="ds-radio__input" {...props} />
      <span className="ds-check__text">
        <span className="ds-check__label">{label}</span>
        {description && <span className="ds-check__desc">{description}</span>}
      </span>
    </label>
  );
}
