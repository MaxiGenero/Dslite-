import type { HTMLAttributes, ReactNode } from "react";
import "./Alert.css";

export type AlertTone = "info" | "success" | "warning" | "danger";

const ICONS: Record<AlertTone, string> = {
  info: "ℹ",
  success: "✓",
  warning: "⚠",
  danger: "✕",
};

export interface AlertProps extends HTMLAttributes<HTMLDivElement> {
  tone?: AlertTone;
  title?: string;
  onDismiss?: () => void;
  children: ReactNode;
}

export function Alert({ tone = "info", title, onDismiss, className = "", children, ...props }: AlertProps) {
  return (
    <div className={`ds-alert ds-alert--${tone} ${className}`.trim()} role={tone === "danger" ? "alert" : "status"} {...props}>
      <span className="ds-alert__icon" aria-hidden="true">{ICONS[tone]}</span>
      <div className="ds-alert__body">
        {title && <p className="ds-alert__title">{title}</p>}
        <div className="ds-alert__text">{children}</div>
      </div>
      {onDismiss && (
        <button type="button" className="ds-alert__close" onClick={onDismiss} aria-label="Cerrar aviso">✕</button>
      )}
    </div>
  );
}
