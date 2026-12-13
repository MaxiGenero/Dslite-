import "./ProgressBar.css";

export interface ProgressBarProps {
  /** 0–100 */
  value: number;
  label?: string;
  tone?: "brand" | "success" | "warning" | "danger";
  showValue?: boolean;
}

export function ProgressBar({ value, label, tone = "brand", showValue = false }: ProgressBarProps) {
  const clamped = Math.min(100, Math.max(0, value));
  return (
    <div>
      {(label || showValue) && (
        <div className="ds-progress__labels">
          {label && <span>{label}</span>}
          {showValue && <span>{Math.round(clamped)}%</span>}
        </div>
      )}
      <div
        className="ds-progress"
        role="progressbar"
        aria-valuenow={Math.round(clamped)}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={label ?? "Progreso"}
      >
        <div className={`ds-progress__bar ds-progress__bar--${tone}`} style={{ width: `${clamped}%` }} />
      </div>
    </div>
  );
}
