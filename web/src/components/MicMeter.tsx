import { useEffect, useState } from "react";
import type { MicGateReport } from "../audio/micGate";

// Medidor del micrófono (Configuración → Voz), al estilo de Discord: barras
// con el nivel que entra, de color si se envía y grises si el gate lo filtra
// como ruido, y una marca en el umbral de la sensibilidad. Es un componente
// aparte para que sus ~20 actualizaciones por segundo no redibujen ChatApp.

const BARS = 36;
const MIN_DB = -75;
const MAX_DB = -5;
const toFrac = (db: number) => Math.max(0, Math.min(1, (db - MIN_DB) / (MAX_DB - MIN_DB)));

interface MicMeterProps {
  subscribe: (fn: (r: MicGateReport) => void) => () => void;
  /** Hay gate (perfil con detección de voz y micrófono abierto): mostrar umbral y ruido en gris. */
  gated: boolean;
  /** Hay un micrófono midiendo (prueba o llamada); si no, el medidor queda vacío. */
  active: boolean;
}

export function MicMeter({ subscribe, gated, active }: MicMeterProps) {
  const [report, setReport] = useState<MicGateReport | null>(null);
  useEffect(() => subscribe(setReport), [subscribe]);
  useEffect(() => {
    if (!active) setReport(null);
  }, [active]);

  const r = active ? report : null;
  const lit = r ? Math.round(toFrac(r.db) * BARS) : 0;
  const sending = !!r && (!gated || r.voice);
  const mark = gated && r ? toFrac(r.thresholdDb) : null;
  const text = !r
    ? "sin micrófono activo"
    : `${Math.round(r.db)} dB${gated ? `, umbral ${Math.round(r.thresholdDb)} dB, ${r.voice ? "se envía" : "se filtra"}` : ""}`;

  return (
    <div
      className={`mic-meter${r ? "" : " mic-meter--idle"}`}
      role="meter"
      aria-label="Nivel del micrófono"
      aria-valuemin={MIN_DB}
      aria-valuemax={MAX_DB}
      aria-valuenow={r ? Math.round(Math.max(MIN_DB, Math.min(MAX_DB, r.db))) : MIN_DB}
      aria-valuetext={text}
    >
      {Array.from({ length: BARS }, (_, i) => (
        <span
          key={i}
          className={`mic-meter__bar${i < lit ? (sending ? " mic-meter__bar--send" : " mic-meter__bar--filtered") : ""}`}
        />
      ))}
      {mark !== null && <span className="mic-meter__mark" style={{ left: `${mark * 100}%` }} aria-hidden="true" />}
    </div>
  );
}
