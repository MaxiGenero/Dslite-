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
  /** false = solo gate de nivel (sin filtro espectral). */
  enhanced?: boolean;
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
  /** true si la cadena tiene filtro espectral aplicado (modo Estudio: false). */
  enhanced?: boolean;
}

const PROCESSOR = "dslite-mic-gate";

const WORKLET_CODE = `
const LOOKAHEAD = Math.round(sampleRate * 0.02);
const HOLD = Math.round(sampleRate * 0.5);
const REPORT = Math.round(sampleRate * 0.05);
const ATTACK = 1 - Math.exp(-1 / (sampleRate * 0.003));
const RELEASE = 1 - Math.exp(-1 / (sampleRate * 0.06));
// --- Filtro espectral ligero (ventilador/gente de fondo) ---
const FFT = 512;
const HOP = 128;
const WIN = new Float32Array(FFT);
for (let i = 0; i < FFT; i++) WIN[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FFT - 1));
const COS = new Float32Array(FFT); const SIN = new Float32Array(FFT);
for (let k = 0; k < FFT; k++) { COS[k] = Math.cos((2 * Math.PI * k) / FFT); SIN[k] = -Math.sin((2 * Math.PI * k) / FFT); }
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { const tr = re[i]; re[i] = re[j]; re[j] = tr; const ti = im[i]; im[i] = im[j]; im[j] = ti; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cwr = 1, cwi = 0;
      for (let j = 0; j < len / 2; j++) {
        const ur = re[i + j], ui = im[i + j];
        const vr = re[i + j + len / 2] * cwr - im[i + j + len / 2] * cwi;
        const vi = re[i + j + len / 2] * cwi + im[i + j + len / 2] * cwr;
        re[i + j] = ur + vr; im[i + j] = ui + vi;
        re[i + j + len / 2] = ur - vr; im[i + j + len / 2] = ui - vi;
        const nwr = cwr * wr - cwi * wi; cwi = cwr * wi + cwi * wr; cwr = nwr;
      }
    }
  }
}
function ifft(re, im) {
  for (let i = 0; i < re.length; i++) im[i] = -im[i];
  fft(re, im);
  for (let i = 0; i < re.length; i++) { re[i] /= re.length; im[i] = -im[i] / re.length; }
}
class MicGate extends AudioWorkletProcessor {
  constructor() {
    super();
    this.enabled = true;
    this.auto = true;
    this.manualDb = -50;
    this.enhanced = true;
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
    // Estado del filtro espectral
    this.ring = new Float32Array(FFT);
    this.ringPos = 0;
    this.hopCount = 0;
    this.outQ = new Float32Array(FFT * 4);
    this.outQHead = 0;
    this.outQTail = 0;
    this.outQCount = 0;
    this.noiseMag = new Float32Array(FFT / 2 + 1).fill(0.0001);
    this.olaNorm = new Float32Array(FFT);
    this.prevIn = null; this.prevOut = null;
    this.port.onmessage = (e) => {
      const p = e.data || {};
      if (p.stop) this.stopped = true;
      if (typeof p.enabled === "boolean") this.enabled = p.enabled;
      if (typeof p.auto === "boolean") this.auto = p.auto;
      if (typeof p.thresholdDb === "number") this.manualDb = p.thresholdDb;
      if (typeof p.enhanced === "boolean") this.enhanced = p.enhanced;
    };
  }
  // Una trama de 512 con solape del 75%: resta el piso de ruido por banda.
  filterFrame(frame) {
    const re = new Float32Array(FFT); const im = new Float32Array(FFT);
    for (let i = 0; i < FFT; i++) re[i] = frame[i] * WIN[i];
    fft(re, im);
    const mag = new Float32Array(FFT / 2 + 1);
    for (let k = 0; k <= FFT / 2; k++) mag[k] = Math.hypot(re[k], im[k]);
    this.noiseMag[0] = 0.0001;
    for (let k = 1; k <= FFT / 2; k++) {
      if (mag[k] < this.noiseMag[k]) this.noiseMag[k] += (mag[k] - this.noiseMag[k]) * 0.15;
      else this.noiseMag[k] += (mag[k] - this.noiseMag[k]) * 0.004;
    }
    for (let k = 0; k <= FFT / 2; k++) {
      const alpha = 1.7;
      const target = alpha * this.noiseMag[k];
      const gain = mag[k] > 0 ? Math.max(0.08, 1 - target / mag[k]) : 0.08;
      // Por debajo de 200 Hz (ronroneo del ventilador) atenuar casi del todo.
      const freq = (k * sampleRate) / FFT;
      let g = gain;
      if (freq < 200) g *= 0.25;
      else if (freq < 300) g *= 0.6;
      re[k] *= g; im[k] *= g;
      if (k > 0 && k < FFT / 2) { re[FFT - k] *= g; im[FFT - k] *= g; }
    }
    ifft(re, im);
    const out = new Float32Array(FFT);
    for (let i = 0; i < FFT; i++) out[i] = re[i] * WIN[i];
    return out;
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
    // Piso adaptativo solo en silencio: baja a razón de 8 dB/s, sube 1,5 dB/s.
    const dt = n / sampleRate;
    const openThr = this.auto ? Math.max(-64, Math.min(-30, this.floorDb + 18)) : this.manualDb;
    const closeThr = this.auto ? Math.max(-70, Math.min(-38, this.floorDb + 10)) : this.manualDb - 8;
    if (this.hold <= 0) {
      if (db < this.floorDb) this.floorDb -= Math.min(this.floorDb - db, 8 * dt);
      else this.floorDb = Math.min(db, this.floorDb + 1.5 * dt);
    }
    this.floorDb = Math.max(-100, Math.min(-20, this.floorDb));
    const thr = openThr;
    if (db > openThr) { this.hold = HOLD; this.voiceSeen = true; }
    else if (db < closeThr) this.hold = Math.max(0, this.hold - n);
    const target = !this.enabled || this.hold > 0 ? 1 : 0;
    const d = this.delay;
    for (let i = 0; i < n; i++) {
      let x = inp ? inp[i] : 0;
      if (this.enhanced && inp) {
        this.ring[this.ringPos] = x;
        this.ringPos = (this.ringPos + 1) % FFT;
        this.hopCount++;
        if (this.hopCount >= HOP) {
          this.hopCount = 0;
          const frame = new Float32Array(FFT);
          const start = (this.ringPos + HOP + FFT) % FFT;
          for (let j = 0; j < FFT; j++) frame[j] = this.ring[(start + j) % FFT];
          const clean = this.filterFrame(frame);
          for (let j = 0; j < FFT; j++) {
            const idx = (this.ringPos + j) % FFT;
            this.outQ[this.outQTail] = clean[j];
            this.outQTail = (this.outQTail + 1) % this.outQ.length;
            this.outQCount++;
            this.olaNorm[idx] += WIN[j];
          }
        }
        if (this.outQCount >= FFT) {
          x = this.outQ[this.outQHead];
          this.outQHead = (this.outQHead + 1) % this.outQ.length;
          this.outQCount--;
        } else x = 0;
      }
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
      this.port.postMessage({ db: this.maxDb, voice: this.voiceSeen || this.hold > 0, thresholdDb: thr, floorDb: this.floorDb, enhanced: this.enhanced });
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
