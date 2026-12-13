import "./Spinner.css";

export function Spinner({ label = "Cargando", size = 20 }: { label?: string; size?: number }) {
  return (
    <span className="ds-spinner-wrap" role="status">
      <span className="ds-spinner" style={{ width: size, height: size }} aria-hidden="true" />
      <span className="ds-spinner__label">{label}…</span>
    </span>
  );
}
