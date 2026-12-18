// Gate de ruido + medidor del micrófono, en un AudioWorklet (hilo de audio).
//
// Por qué así: hasta la 0.9.5 el detector de voz corría en el hilo principal
// cada 160 ms y miraba solo ~10 ms de audio (un AnalyserNode de 512
// muestras) DESPUÉS de la ganancia. Entre sílabas casi nunca "veía" voz, así
// que el gate se cerraba en medio de las frases: los demás escuchaban
// entrecortado aunque el anillo estuviera prendido, y con la ganancia baja
// (10–50%) era peor. Bajar el umbral (0.9.5) ayudó pero seguía cortando.
// Medido de punta a punta con dos navegadores (ver PR).
//
// Acá el nivel se mide en CADA bloque de audio (128 muestras ≈ 2,7 ms) y
// ANTES de la ganancia (el volumen del micrófono ya no cambia qué se corta):
// - hold: el gate sigue abierto 500 ms después de la última sílaba;
// - lookahead: el audio sale 20 ms demorado, así el gate ya está abierto
//   cuando llega el arranque de cada palabra;
// - sensibilidad automática: sigue el ruido de fondo (baja rápido, sube como
//   mucho 1,5 dB/s) y pone el umbral 15 dB arriba, entre -62 y -32 dBFS.
// Cada ~50 ms manda al hilo principal { db, voice, thresholdDb, floorDb }
// para el anillo de "hablando", el aviso de ruido y el medidor de Ajustes.

export interface MicGateParams {
  /** false = pasa todo (pulsar para hablar, yell, perfil Estudio). */
  enabled: boolean;
  /** true = el umbral sigue solo al ruido de fondo. */
  auto: boolean;
  /** Umbral manual en dBFS (cuando auto = false). */
  thresholdDb: number;
}

export interface MicGateReport {
  /** Nivel más alto del intervalo, en dBFS (antes de la ganancia). */
  db: number;
  /** Hubo voz (nivel sobre el umbral) en el intervalo o sigue el hold. */
  voice: boolean;
  /** Umbral en uso (dBFS). */
  thresholdDb: number;
  /** Ruido de fondo estimado (dBFS). */
  floorDb: number;
}

const PROCESSOR = "dslite-mic-gate";

const WORKLET_CODE = `
const LOOKAHEAD = Math.round(sampleRate * 0.02);
const HOLD = Math.round(sampleRate * 0.5);
const REPORT = Math.round(sampleRate * 0.05);
const ATTACK = 1 - Math.exp(-1 / (sampleRate * 0.003));
const RELEASE = 1 - Math.exp(-1 / (sampleRate * 0.06));
class MicGate extends AudioWorkletProcessor {
  constructor() {
    super();
    this.enabled = true;
    this.auto = true;
    this.manualDb = -50;
    this.delay = new Float32Array(LOOKAHEAD);
    this.pos = 0;
    this.ms = 0;
    this.floorDb = -70;
    this.hold = 0;
    this.g = 1;
    this.maxDb = -120;
    this.voiceSeen = false;
    this.count = 0;
    this.stopped = false;
    this.port.onmessage = (e) => {
      const p = e.data || {};
      if (p.stop) this.stopped = true;
      if (typeof p.enabled === "boolean") this.enabled = p.enabled;
      if (typeof p.auto === "boolean") this.auto = p.auto;
      if (typeof p.thresholdDb === "number") this.manualDb = p.thresholdDb;
    };
  }
  process(inputs, outputs) {
    if (this.stopped) return false;
    const out = outputs[0] && outputs[0][0];
    if (!out) return true;
    const inp = inputs[0] && inputs[0][0];
    const n = out.length;
    let sum = 0;
    if (inp) for (let i = 0; i < n; i++) sum += inp[i] * inp[i];
    // Nivel suavizado (~20 ms) y en dB.
    const a = 1 - Math.exp(-n / (sampleRate * 0.02));
    this.ms += (sum / n - this.ms) * a;
    const db = 10 * Math.log10(this.ms + 1e-12);
    // Ruido de fondo: baja rápido (0,25 s), sube como mucho 1,5 dB/s.
    const dt = n / sampleRate;
    if (db < this.floorDb) this.floorDb += (db - this.floorDb) * Math.min(1, dt / 0.25);
    else this.floorDb = Math.min(db, this.floorDb + 1.5 * dt);
    this.floorDb = Math.max(-100, Math.min(-20, this.floorDb));
    const thr = this.auto ? Math.max(-62, Math.min(-32, this.floorDb + 15)) : this.manualDb;
    if (db > thr) { this.hold = HOLD; this.voiceSeen = true; }
    else this.hold = Math.max(0, this.hold - n);
    const target = !this.enabled || this.hold > 0 ? 1 : 0;
    const d = this.delay;
    for (let i = 0; i < n; i++) {
      const x = inp ? inp[i] : 0;
      const y = d[this.pos];
      d[this.pos] = x;
      this.pos = this.pos + 1 === d.length ? 0 : this.pos + 1;
      this.g += (target - this.g) * (target > this.g ? ATTACK : RELEASE);
      out[i] = y * this.g;
    }
    for (let c = 1; c < outputs[0].length; c++) outputs[0][c].set(out);
    if (db > this.maxDb) this.maxDb = db;
    this.count += n;
    if (this.count >= REPORT) {
      this.port.postMessage({ db: this.maxDb, voice: this.voiceSeen || this.hold > 0, thresholdDb: thr, floorDb: this.floorDb });
      this.count = 0;
      this.maxDb = -120;
      this.voiceSeen = false;
    }
    return true;
  }
}
registerProcessor("${PROCESSOR}", MicGate);
`;

const loaded = new WeakMap<BaseAudioContext, Promise<void>>();

function loadModule(ctx: AudioContext): Promise<void> {
  let p = loaded.get(ctx);
  if (!p) {
    const url = URL.createObjectURL(new Blob([WORKLET_CODE], { type: "application/javascript" }));
    p = ctx.audioWorklet.addModule(url).finally(() => URL.revokeObjectURL(url));
    loaded.set(ctx, p);
  }
  return p;
}

/**
 * Crea el nodo del gate en este AudioContext. Devuelve null si el navegador
 * no soporta AudioWorklet: en ese caso el micrófono queda abierto (sin gate),
 * que es mejor que cortar la voz.
 */
export async function createMicGate(
  ctx: AudioContext,
  params: MicGateParams,
  onReport: (r: MicGateReport) => void,
): Promise<AudioWorkletNode | null> {
  try {
    if (!ctx.audioWorklet) return null;
    await loadModule(ctx);
    const node = new AudioWorkletNode(ctx, PROCESSOR, {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
    });
    node.port.onmessage = (e: MessageEvent<MicGateReport>) => onReport(e.data);
    node.port.postMessage(params);
    return node;
  } catch {
    return null;
  }
}

/** Apaga el procesador (deja de correr en el hilo de audio) y lo desconecta. */
export function stopMicGate(node: AudioWorkletNode | null | undefined): void {
  if (!node) return;
  node.port.postMessage({ stop: true });
  node.disconnect();
}

export function setMicGateParams(node: AudioWorkletNode | null | undefined, params: MicGateParams): void {
  node?.port.postMessage(params);
}
