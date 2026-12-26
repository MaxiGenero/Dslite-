import { Fragment, useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode, type CSSProperties } from "react";
import { Alert, Avatar, Badge, Button, Checkbox, Input, Modal, Select, Switch } from "@ds/components/index.ts";
import { createMicGate, setMicGateParams, stopMicGate, type MicGateParams, type MicGateReport } from "../audio/micGate";
import { MicMeter } from "./MicMeter";
import {
  ApiError,
  api,
  getServerUrl,
  getToken,
  websocketUrl,
  type BanEntry,
  type Channel,
  type DmMessage,
  type FriendEntry,
  type Invite,
  type Member,
  type MemberRole,
  type Message,
  type Role,
  type Server,
  type User,
  type UserStatus,
  type VoiceLocation,
} from "../api";

type WsStatus = "connecting" | "connected" | "disconnected";

interface VoiceUser {
  user_id: number;
  client_id: number;
  channel_id: number;
}

type SignalKind = "offer" | "answer" | "ice" | "yell-end" | "screen-watch" | "screen-avail";

interface SignalData {
  from_user_id: number;
  from_client_id: number;
  kind: SignalKind;
  payload: unknown;
}

interface DmSignalData {
  call_id: string;
  from_user_id: number;
  from_client_id: number;
  kind: SignalKind;
  payload: unknown;
}

interface ContextSnap {
  id: number;
  username: string;
  display_name: string;
  avatar_url?: string | null;
  name_color?: string | null;
}

interface DmCall {
  callId: string;
  peerUserId: number;
  peerName: string;
  peerAvatar?: string | null;
  peerColor?: string | null;
  phase: "ringing-out" | "ringing-in" | "connecting" | "connected";
}

interface Toast {
  id: number;
  title: string;
  text: string;
  actionLabel?: string;
  onAction?: () => void;
  durationMs?: number;
}

// Perfil de entrada, como en Discord: Aislamiento de voz (filtros + gate con
// sensibilidad automática), Estudio (audio puro) o Personalizado.
type InputProfile = "isolation" | "studio" | "custom";

interface AudioSettings {
  micDeviceId: string;
  outputDeviceId: string;
  micGain: number; // 0 – 2 (1 = 100%; 0 = no se envía nada, como silenciado)
  remoteVolume: number; // 0 – 1
  echoCancellation: boolean;
  noiseSuppression: boolean;
  autoGainControl: boolean;
  inputProfile: InputProfile;
  autoSensitivity: boolean; // Personalizado: umbral automático según el ruido de fondo
  enhancedFiltering: boolean; // Personalizado: filtro espectral anti-ruido (ventilador/fondo)
  sensitivityDb: number; // Personalizado: umbral manual de la detección de voz (dBFS)
  voiceJoinSound: boolean; // tonito cuando alguien entra a un canal de voz
  voiceLeaveSound: boolean; // tonito cuando alguien sale de un canal de voz
  pttEnabled: boolean; // push-to-talk en vez de micrófono abierto
  muteKey: string; // combo tipo "Control+Shift+M" ("" = sin atajo)
  pttKey: string; // combo para hablar manteniéndola pulsada
  yellToggleKey: string; // combo toggle de yell ("" = sin asignar)
  yellPttKey: string; // combo de yell pulsante (mantener)
}

const AUDIO_KEY = "dslite.audio";
const DEFAULT_AUDIO: AudioSettings = {
  micDeviceId: "",
  outputDeviceId: "",
  micGain: 1,
  remoteVolume: 1,
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
  inputProfile: "isolation",
  autoSensitivity: true,
  enhancedFiltering: true,
  sensitivityDb: -50,
  voiceJoinSound: true,
  voiceLeaveSound: true,
  pttEnabled: false,
  muteKey: "",
  pttKey: "V",
  yellToggleKey: "",
  yellPttKey: "B",
};

function comboFromEvent(e: globalThis.KeyboardEvent): string | null {
  if (["Control", "Alt", "Shift", "Meta"].includes(e.key)) return null;
  const mods: string[] = [];
  if (e.ctrlKey) mods.push("Control");
  if (e.altKey) mods.push("Alt");
  if (e.shiftKey) mods.push("Shift");
  if (e.metaKey) mods.push("Meta");
  let k = e.key === " " ? "Space" : e.key;
  if (k.length === 1) k = k.toUpperCase();
  return [...mods, k].join("+");
}

function toAccelerator(combo: string): string | null {
  if (!combo) return null;
  return combo.split("+").map((p) => {
    if (p === "Control") return "Ctrl";
    if (p === "Meta") return "Super";
    if (p === "Ñ") return "Semicolon";
    if (p === "|") return "Backslash";
    if (/^[A-Z]$/.test(p)) return `Key${p}`;
    if (/^\d$/.test(p)) return `Digit${p}`;
    return p;
  }).join("+");
}

// Combos que además se registran por RegisterHotKey (respaldo del hook):
// solo con Ctrl/Alt/Meta o teclas F, que no bloquean escritura normal.
function isGlobalCombo(combo: string): boolean {
  if (!combo) return false;
  const parts = combo.split("+");
  if (parts.some((p) => p === "Control" || p === "Alt" || p === "Meta")) return true;
  return /^F\d{1,2}$/.test(parts[parts.length - 1]);
}

// Campos donde se escribe (o se elige tecleando): ahí una tecla suelta
// (U, V, Ñ) es para el campo y no dispara el atajo. Deslizadores, casillas,
// opciones y botones NO cuentan: con el foco en ellos el atajo tiene que
// andar igual (antes cualquier <input> lo frenaba, incluidos los de
// Configuración → Sonido, y con DSlite al frente el atajo "no andaba").
const NON_TEXT_INPUT_TYPES = new Set(["button", "checkbox", "color", "file", "image", "radio", "range", "reset", "submit"]);
function isTextEntry(el: EventTarget | Element | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (el.isContentEditable || el.tagName === "TEXTAREA" || el.tagName === "SELECT") return true;
  return el instanceof HTMLInputElement && !NON_TEXT_INPUT_TYPES.has(el.type);
}

// ¿El atajo frena porque estás escribiendo? Solo si es una tecla que
// escribe: con Ctrl/Alt/Win o una F se dispara igual (no escribe nada y,
// con el respaldo de RegisterHotKey, Windows ni siquiera se la pasa al campo).
function blockedByTyping(combo: string, target: EventTarget | Element | null): boolean {
  return isTextEntry(target) && !isGlobalCombo(combo);
}

function loadAudioSettings(): AudioSettings {
  try {
    const raw = localStorage.getItem(AUDIO_KEY) ?? localStorage.getItem("discord-lite.audio");
    if (!raw) return DEFAULT_AUDIO;
    const saved = JSON.parse(raw) as Partial<AudioSettings>;
    const merged = { ...DEFAULT_AUDIO, ...saved };
    // De antes de los perfiles: si alguien había apagado un filtro, se respeta
    // como "Personalizado" (si no, queda en Aislamiento de voz).
    if (!saved.inputProfile && (saved.echoCancellation === false || saved.noiseSuppression === false || saved.autoGainControl === false)) {
      merged.inputProfile = "custom";
    }
    return merged;
  } catch {
    return DEFAULT_AUDIO;
  }
}

const INPUT_PROFILES: { id: InputProfile; title: string; desc: string }[] = [
  { id: "isolation", title: "Aislamiento de voz", desc: "Solo tu voz: filtra el ruido de fondo y el eco, y ajusta la sensibilidad solo." },
  { id: "studio", title: "Estudio", desc: "Audio puro: micrófono abierto, sin filtros ni detección de voz." },
  { id: "custom", title: "Personalizado", desc: "Elegís vos cada filtro y la sensibilidad." },
];

// Lo que realmente se usa según el perfil de entrada.
function effectiveInput(s: AudioSettings) {
  if (s.inputProfile === "studio") {
    return { echoCancellation: false, noiseSuppression: false, autoGainControl: false, gate: false, auto: true, thresholdDb: s.sensitivityDb, enhanced: false };
  }
  if (s.inputProfile === "custom") {
    return {
      echoCancellation: s.echoCancellation,
      noiseSuppression: s.noiseSuppression,
      autoGainControl: s.autoGainControl,
      gate: true,
      auto: s.autoSensitivity,
      thresholdDb: s.sensitivityDb,
      enhanced: s.enhancedFiltering,
    };
  }
  return { echoCancellation: true, noiseSuppression: true, autoGainControl: true, gate: true, auto: true, thresholdDb: s.sensitivityDb, enhanced: true };
}

// Cadena del micrófono propio: fuente → gate (AudioWorklet) → volumen → envío.
interface MicChain {
  stream: MediaStream;
  source: MediaStreamAudioSourceNode;
  gain: GainNode;
  gate: AudioWorkletNode | null;
}

// "Está hablando" para las voces que llegan (ya filtradas por el gate de cada uno).
const REMOTE_VOICE_RMS = 10 ** (-45 / 20);

function peerKey(userId: number, clientId: number): string {
  return `${userId}:${clientId}`;
}

// Solo STUN: alcanza cuando las dos redes permiten conexión directa. Si el
// servidor tiene TURN configurado, GET /rtc/config lo agrega (ver DEPLOY.md).
const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] },
];

interface PeerNegotiation {
  polite: boolean;      // ante dos ofertas cruzadas, el "educado" cede la suya
  makingOffer: boolean;
  ignoreOffer: boolean;
  initiator: boolean;   // quién inició esta conexión (para recrearla si muere)
  sendMic: boolean;     // si esta conexión envía mi micrófono (false = solo escuchar, ej. yell cruzado)
  restartAttempts: number; // reinicios de ICE ya intentados en esta conexión
  restartTimer?: ReturnType<typeof setTimeout>; // espera tras pasar a "disconnected"
}

interface ConfirmState {
  title: string;
  body: string;
  action: () => Promise<void>;
}

const NAME_COLORS = [
  { value: "#39ff39", label: "Verde neón" },
  { value: "#38bdf8", label: "Celeste" },
  { value: "#a78bfa", label: "Violeta" },
  { value: "#f472b6", label: "Rosa" },
  { value: "#fb923c", label: "Naranja" },
  { value: "#facc15", label: "Amarillo" },
  { value: "#f87171", label: "Rojo" },
  { value: "#f8fafc", label: "Blanco" },
];

// Bits de permiso (mismos valores que el servidor, src/db.js).
const PERMS = {
  SEND_MESSAGES: 1 << 0,
  SPEAK: 1 << 1,
  SHARE_SCREEN: 1 << 2,
  MANAGE_CHANNELS: 1 << 3,
  MANAGE_MESSAGES: 1 << 4,
  PIN_MESSAGES: 1 << 5,
  KICK_MEMBERS: 1 << 6,
  BAN_MEMBERS: 1 << 7,
  MANAGE_ROLES: 1 << 8,
  MANAGE_SERVER: 1 << 9,
} as const;
const PERM_ALL = Object.values(PERMS).reduce((a, b) => a | b, 0);
const PERM_DEFAULT_MEMBER = PERMS.SEND_MESSAGES | PERMS.SPEAK | PERMS.SHARE_SCREEN;
const PERM_DEFS: { bit: number; label: string; hint: string }[] = [
  { bit: PERMS.SEND_MESSAGES, label: "Enviar mensajes", hint: "Escribir en canales de texto" },
  { bit: PERMS.SPEAK, label: "Hablar en voz", hint: "Unirse a canales de voz" },
  { bit: PERMS.SHARE_SCREEN, label: "Compartir pantalla", hint: "Transmitir video en voz" },
  { bit: PERMS.MANAGE_CHANNELS, label: "Gestionar canales", hint: "Crear, editar y borrar canales; modo lento" },
  { bit: PERMS.MANAGE_MESSAGES, label: "Gestionar mensajes", hint: "Borrar mensajes de otros" },
  { bit: PERMS.PIN_MESSAGES, label: "Fijar mensajes", hint: "Fijar mensajes en el canal" },
  { bit: PERMS.KICK_MEMBERS, label: "Expulsar y mover", hint: "Echar miembros, moverlos de voz y silenciarlos forzado" },
  { bit: PERMS.BAN_MEMBERS, label: "Banear", hint: "Banear y desbanear usuarios" },
  { bit: PERMS.MANAGE_ROLES, label: "Gestionar roles", hint: "Crear roles, asignarlos e invitar miembros" },
  { bit: PERMS.MANAGE_SERVER, label: "Gestionar servidor", hint: "Nombre, ícono y visibilidad del servidor" },
];

const ROLE_LABEL: Record<MemberRole, string> = { owner: "Propietario", admin: "Administrador", member: "Usuario" };
const SCREEN_QUALITY_LABEL: Record<string, string> = {
  "480p15": "480p · 15 fps",
  "720p30": "720p · 30 fps",
  "1080p30": "1080p · 30 fps",
  "1080p60": "1080p · 60 fps",
};

function initials(name: string): string {
  return name.trim().split(/\s+/).slice(0, 2).map((w) => w[0]?.toUpperCase()).join("") || "?";
}

// Micrófono / bocina de estado: silenciado se muestra el MISMO glifo con una
// barra diagonal roja (nunca el emoji de bocina muteada para el micrófono).
function MicIcon({ off = false }: { off?: boolean }) {
  return (
    <svg className="state-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="9" y="2.5" width="6" height="11" rx="3" fill="currentColor" stroke="none" opacity={off ? 0.45 : 1} />
      <path d="M5.5 11a6.5 6.5 0 0 0 13 0" />
      <path d="M12 17.5V21M8.5 21h7" />
      {off && <path d="M4 3.5L20 20.5" stroke="#e5322d" strokeWidth="2.4" />}
    </svg>
  );
}

function SpeakerIcon({ off = false }: { off?: boolean }) {
  return (
    <svg className="state-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 9.5v5h3.5L13 19V5L7.5 9.5H4z" fill="currentColor" stroke="none" opacity={off ? 0.45 : 1} />
      {!off && (
        <>
          <path d="M16 9a4.2 4.2 0 0 1 0 6" />
          <path d="M18.6 6.4a8 8 0 0 1 0 11.2" />
        </>
      )}
      {off && <path d="M4 3.5L20 20.5" stroke="#e5322d" strokeWidth="2.4" />}
    </svg>
  );
}

// Íconos de línea para controles y canales (reemplazan emojis sueltos).
function LineIcon({ children }: { children: ReactNode }) {
  return (
    <svg className="state-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  );
}

function HashIcon() {
  return <LineIcon><path d="M5 9h15M4 15h15M10 3 8 21M16 3l-2 18" /></LineIcon>;
}

// Canal de voz de la barra lateral (bocina de línea, como en el lienzo).
function VoiceChannelIcon() {
  return <LineIcon><path d="M11 5 6 9H3v6h3l5 4z" /><path d="M15.5 8.5a5 5 0 0 1 0 7" /></LineIcon>;
}

function ChevronDownIcon() {
  return <LineIcon><path d="m6 9 6 6 6-6" /></LineIcon>;
}

function PlusIcon() {
  return <LineIcon><path d="M12 5v14M5 12h14" /></LineIcon>;
}

function GearIcon() {
  return (
    <LineIcon>
      <circle cx="12" cy="12" r="3.2" />
      <path d="M12 2.8v3M12 18.2v3M2.8 12h3M18.2 12h3M5.5 5.5l2.1 2.1M16.4 16.4l2.1 2.1M18.5 5.5l-2.1 2.1M7.6 16.4l-2.1 2.1" />
    </LineIcon>
  );
}

function MonitorIcon() {
  return <LineIcon><rect x="3" y="4" width="18" height="12" rx="2" /><path d="M8 20h8M12 16v4" /></LineIcon>;
}

function MaximizeIcon() {
  return <LineIcon><path d="M8 3H3v5M16 3h5v5M8 21H3v-5M16 21h5v-5" /></LineIcon>;
}

function XIcon() {
  return <LineIcon><path d="M6 6l12 12M18 6L6 18" /></LineIcon>;
}

function ArrowRightIcon() {
  return <LineIcon><path d="M4 12h15M13 6l6 6-6 6" /></LineIcon>;
}

function SearchIcon() {
  return <LineIcon><circle cx="11" cy="11" r="7" /><path d="m20 20-4.3-4.3" /></LineIcon>;
}

function PinIcon() {
  return <LineIcon><path d="M12 17v4M9 3h6l1 6.5L19 12H5l3-2.5L9 3z" /></LineIcon>;
}

function ReplyIcon() {
  return <LineIcon><path d="m9 17-5-5 5-5" /><path d="M4 12h9.5a6.5 6.5 0 0 1 6.5 6.5V20" /></LineIcon>;
}

function LockIcon() {
  return <LineIcon><rect x="5" y="11" width="14" height="9" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></LineIcon>;
}

function UserPlusIcon() {
  return <LineIcon><circle cx="9" cy="8" r="4" /><path d="M2 21a7 7 0 0 1 14 0M19 8v6M16 11h6" /></LineIcon>;
}

function LeaveIcon() {
  return <LineIcon><path d="M15 4h4a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-4M10 17l-5-5 5-5M5 12h11" /></LineIcon>;
}

function JoinIcon() {
  return <LineIcon><path d="M15 4h4a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-4M10 17l5-5-5-5M15 12H4" /></LineIcon>;
}

// Micrófono y auriculares de línea (la barra de voz): apagados llevan la diagonal.
function MicLineIcon({ off = false }: { off?: boolean }) {
  return (
    <LineIcon>
      <path d="M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3z" />
      <path d="M19 11a7 7 0 0 1-14 0M12 18v3" />
      {off && <path d="M3 3l18 18" />}
    </LineIcon>
  );
}

function HeadphonesIcon({ off = false }: { off?: boolean }) {
  return (
    <LineIcon>
      <path d="M4 15v-3a8 8 0 0 1 16 0v3" />
      <rect x="3" y="14" width="5" height="7" rx="1" />
      <rect x="16" y="14" width="5" height="7" rx="1" />
      {off && <path d="M3 3l18 18" />}
    </LineIcon>
  );
}

function SpeakerXIcon() {
  return <LineIcon><path d="M11 5 6 9H3v6h3l5 4z" /><path d="M16 9l6 6M22 9l-6 6" /></LineIcon>;
}

function EyeIcon() {
  return <LineIcon><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z" /><circle cx="12" cy="12" r="3" /></LineIcon>;
}

function NoiseIcon() {
  return <LineIcon><path d="M3 12h2M7 8v8M11 5v14M15 9v6M19 11v2" /></LineIcon>;
}

function PauseIcon() {
  return <LineIcon><path d="M9 5v14M15 5v14" /></LineIcon>;
}

function PlayIcon() {
  return <LineIcon><path d="M7 4.5v15l12-7.5z" /></LineIcon>;
}

function HelpIcon() {
  return <LineIcon><circle cx="12" cy="12" r="9" /><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6v.6M12 17.5h0" /></LineIcon>;
}

function UsersIcon() {
  return <LineIcon><circle cx="9" cy="8" r="4" /><path d="M2 21a7 7 0 0 1 14 0M16 4a4 4 0 0 1 0 8M22 21a7 7 0 0 0-4-6.3" /></LineIcon>;
}

function SlidersIcon() {
  return (
    <LineIcon>
      <path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12" />
      <circle cx="16" cy="6" r="2" /><circle cx="10" cy="12" r="2" /><circle cx="18" cy="18" r="2" />
    </LineIcon>
  );
}

function CompassIcon() {
  return <LineIcon><circle cx="12" cy="12" r="9" /><path d="m15.5 8.5-2 5-5 2 2-5z" /></LineIcon>;
}

function PencilIcon() {
  return <LineIcon><path d="M12 20h9" /><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" /></LineIcon>;
}

function PhoneIcon() {
  return <LineIcon><path d="M5 4h4l2 5-2.5 1.5a12 12 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2z" /></LineIcon>;
}

function MegaphoneIcon() {
  return <LineIcon><path d="m3 11 18-6v14L3 13v-2z" /><path d="M11.6 16.8a3 3 0 1 1-5.8-1.6" /></LineIcon>;
}

function ShieldIcon({ active = false }: { active?: boolean }) {
  return (
    <LineIcon>
      <path d="M12 3l7 3v5c0 5-3.5 8.2-7 9.5C8.5 19.2 5 16 5 11V6z" />
      {active && <path d="m9 11.5 2.2 2.2L15.5 9.5" />}
    </LineIcon>
  );
}

// Cada persona tiene siempre el mismo tono de avatar (los del lienzo Rob Run
// primero). Sale del id, así se ve igual en todas las computadoras.
const AVATAR_TONES = ["#3d5a35", "#5b3366", "#4a4a48", "#6b5a1e", "#2f4a66", "#6b2f3c", "#2f5a55", "#5a3f2a"];

function avatarTone(userId: number | null | undefined, name: string): string {
  const n = typeof userId === "number" && userId > 0
    ? userId - 1
    : [...name].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
  return AVATAR_TONES[n % AVATAR_TONES.length];
}

// Avatar del DS + el tono de la persona (lo pinta el CSS del tema).
function UserAvatar({ userId, name, src, size }: { userId?: number | null; name: string; src?: string; size?: "sm" | "md" | "lg" }) {
  return (
    <span className="user-avatar" style={{ "--avatar-tono": avatarTone(userId, name) } as CSSProperties}>
      <Avatar name={name} src={src} size={size} />
    </span>
  );
}

const STATUS_LABEL: Record<UserStatus, string> = {
  online: "En línea",
  idle: "Ausente",
  dnd: "No molestar",
  invisible: "Invisible",
};

function StatusDot({ status }: { status?: UserStatus | string }) {
  const s = status ?? "online";
  return <span className={`status-dot status-dot--${s}`} aria-hidden="true" />;
}

function msgDate(raw: string): Date {
  // SQLite guarda "YYYY-MM-DD HH:MM:SS" en UTC: lo parseamos como tal.
  return new Date(raw.includes("T") ? raw : `${raw.replace(" ", "T")}Z`);
}

function formatClock(date: Date): string {
  return date.toLocaleTimeString("es-AR", { hour: "2-digit", minute: "2-digit", hour12: false });
}

function dayDiff(date: Date): number {
  const now = new Date();
  const startOf = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  return Math.round((startOf(now) - startOf(date)) / 86400000);
}

function formatTime(raw: string): string {
  const date = msgDate(raw);
  if (Number.isNaN(date.getTime())) return raw;
  const time = formatClock(date);
  const diff = dayDiff(date);
  if (diff === 0) return `Hoy ${time}`;
  if (diff === 1) return `Ayer ${time}`;
  return `${date.toLocaleDateString("es-AR", { day: "2-digit", month: "short" })} ${time}`;
}

function formatDay(raw: string): string {
  const date = msgDate(raw);
  if (Number.isNaN(date.getTime())) return raw.slice(0, 10);
  const diff = dayDiff(date);
  if (diff === 0) return "Hoy";
  if (diff === 1) return "Ayer";
  return date.toLocaleDateString("es-AR", { weekday: "long", day: "numeric", month: "long" });
}

interface ChatAppProps {
  user: User;
  theme: "dark" | "light" | "winamp" | "robrun";
  onToggleTheme: () => void;
  onThemeChange?: (theme: "dark" | "light" | "winamp" | "robrun") => void;
  onLogout: () => void;
  onUserUpdated?: (user: User) => void;
}

interface TypingUser {
  user_id: number;
  client_id: number;
  channel_id: number;
  until: number;
}

export function ChatApp({ user, theme, onThemeChange, onLogout, onUserUpdated }: ChatAppProps) {
  const [servers, setServers] = useState<Server[]>([]);
  const [selectedServerId, setSelectedServerId] = useState<number | null>(null);
  const [channels, setChannels] = useState<Channel[]>([]);
  const [selectedChannelId, setSelectedChannelId] = useState<number | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [hasOlder, setHasOlder] = useState(false);
  const [loadingChannels, setLoadingChannels] = useState(false);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [wsStatus, setWsStatus] = useState<WsStatus>("connecting");
  const [voiceUsers, setVoiceUsers] = useState<VoiceUser[]>([]);
  // Micrófono/auriculares que cada uno apagó por su cuenta (por client_id).
  const [peerSelf, setPeerSelf] = useState<Record<number, { muted: boolean; deafened: boolean }>>({});
  const [joinedVoiceId, setJoinedVoiceId] = useState<number | null>(null);
  const [muted, setMuted] = useState(false);
  const [joiningVoice, setJoiningVoice] = useState(false);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [remoteStreams, setRemoteStreams] = useState<Record<string, MediaStream>>({});
  const [remoteScreenAudio, setRemoteScreenAudio] = useState<Record<string, MediaStream>>({});
  const [unread, setUnread] = useState<Record<number, number>>({});
  const [channelServer, setChannelServer] = useState<Record<number, number>>({});
  const [typingUsers, setTypingUsers] = useState<TypingUser[]>([]);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [deafened, setDeafened] = useState(false);
  const [speaking, setSpeaking] = useState<Record<string, boolean>>({});
  const [speakingUsers, setSpeakingUsers] = useState<Record<string, boolean>>({});
  const [pttHeld, setPttHeld] = useState(false);
  const [capturingKey, setCapturingKey] = useState<"mute" | "ptt" | "yell-toggle" | "yell-ptt" | null>(null);
  const [yellToggleOn, setYellToggleOn] = useState(false);
  const [yellHeld, setYellHeld] = useState(false);
  const [yellActive, setYellActive] = useState(false);
  const [yellUsers, setYellUsers] = useState<Record<string, boolean>>({});
  const [hiddenShares, setHiddenShares] = useState<Record<string, boolean>>({});
  const [userVolumes, setUserVolumes] = useState<Record<number, number>>(() => {
    try { return JSON.parse(localStorage.getItem("dslite.userVolumes") || "{}") as Record<number, number>; }
    catch { return {}; }
  });
  const [screenVolumes, setScreenVolumes] = useState<Record<number, number>>(() => {
    try { return JSON.parse(localStorage.getItem("dslite.screenVolumes") || "{}") as Record<number, number>; }
    catch { return {}; }
  });
  const [friends, setFriends] = useState<FriendEntry[]>([]);
  const [friendsOpen, setFriendsOpen] = useState(false);
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; snap: ContextSnap } | null>(null);
  const [forcedMute, setForcedMute] = useState(false);
  const [mutedPeers, setMutedPeers] = useState<Record<string, boolean>>({});
  const [moveTarget, setMoveTarget] = useState<{ userId: number; name: string; fromChannelId: number } | null>(null);
  const [moveDestId, setMoveDestId] = useState<number | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [dmCall, setDmCall] = useState<DmCall | null>(null);
  const [dmRemoteStream, setDmRemoteStream] = useState<MediaStream | null>(null);
  const [dmMuted, setDmMuted] = useState(false);
  const [dmDeafened, setDmDeafened] = useState(false);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteTargetId, setInviteTargetId] = useState<number | null>(null);
  const [audioSettings, setAudioSettings] = useState<AudioSettings>(loadAudioSettings);
  const [audioSettingsOpen, setAudioSettingsOpen] = useState(false);
  const [membersHidden, setMembersHidden] = useState(() => {
    try { return localStorage.getItem("dslite.membersHidden") === "1"; } catch { return false; }
  });
  const [hookStatus, setHookStatus] = useState("");
  // Menú del servidor (la flechita de la cabecera de canales)
  const [serverMenuOpen, setServerMenuOpen] = useState(false);
  const serverMenuBtnRef = useRef<HTMLButtonElement | null>(null);
  // Inicio / amigos / mensajes directos
  const [homeOpen, setHomeOpen] = useState(false);
  const [homeTab, setHomeTab] = useState<"online" | "all" | "pending" | "add">("online");
  const [friendSearch, setFriendSearch] = useState("");
  const [friendResults, setFriendResults] = useState<User[]>([]);
  const [dmPeer, setDmPeer] = useState<User | null>(null);
  const [dmMessages, setDmMessages] = useState<DmMessage[]>([]);
  const [dmDraft, setDmDraft] = useState("");
  const [dmReplyTo, setDmReplyTo] = useState<DmMessage | null>(null);
  const [dmEditId, setDmEditId] = useState<number | null>(null);
  const [dmEditDraft, setDmEditDraft] = useState("");
  const [sendingDm, setSendingDm] = useState(false);
  const [dmUnread, setDmUnread] = useState<Record<number, number>>({});
  // Canal: respuesta, fijados, búsqueda
  const [replyTo, setReplyTo] = useState<Message | null>(null);
  const [pinnedOpen, setPinnedOpen] = useState(false);
  const [pinnedMessages, setPinnedMessages] = useState<Message[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<Message[]>([]);
  const [searchOpen, setSearchOpen] = useState(false);
  const [highlightId, setHighlightId] = useState<number | null>(null);
  const [recentDmPeers, setRecentDmPeers] = useState<User[]>(() => {
    try {
      return JSON.parse(localStorage.getItem("dslite.recentDmPeers") || "[]") as User[];
    } catch {
      return [];
    }
  });
  const [inviteMaxUses, setInviteMaxUses] = useState("0");
  const [inviteExpiry, setInviteExpiry] = useState("0");
  // Servidor: roles, invitaciones, bans, canal privado/modo lento
  const [serverRoles, setServerRoles] = useState<Role[]>([]);
  const [bans, setBans] = useState<BanEntry[]>([]);
  const [myInvites, setMyInvites] = useState<Invite[]>([]);
  const [roleName, setRoleName] = useState("");
  const [rolePerms, setRolePerms] = useState<number>(PERM_DEFAULT_MEMBER);
  const [editingRoleId, setEditingRoleId] = useState<number | null>(null);
  const [newChannelPrivate, setNewChannelPrivate] = useState(false);
  const [newChannelSlowmode, setNewChannelSlowmode] = useState(0);
  const [newChannelMembers, setNewChannelMembers] = useState<number[]>([]);
  const [editChannelPrivate, setEditChannelPrivate] = useState(false);
  const [editChannelSlowmode, setEditChannelSlowmode] = useState(0);
  const [editChannelMembers, setEditChannelMembers] = useState<number[]>([]);
  const [discoverInviteCode, setDiscoverInviteCode] = useState("");
  const [inviteJoin, setInviteJoin] = useState<{ code: string; server: Server } | null>(null);
  const [speakingLevel, setSpeakingLevel] = useState<Record<string, string>>({});
  const [ownLevel, setOwnLevel] = useState("silent");
  // Pantalla compartida selectiva
  const [shareAvail, setShareAvail] = useState<Record<string, boolean>>({});
  const [watchingShares, setWatchingShares] = useState<Record<string, boolean>>({});
  const [pausedShares, setPausedShares] = useState<Record<string, boolean>>({});
  // Copia para callbacks de WebRTC (si el video se corta por una pausa mía,
  // el escenario queda abierto con "Pausado para vos").
  const pausedSharesRef = useRef<Record<string, boolean>>({});
  useEffect(() => { pausedSharesRef.current = pausedShares; }, [pausedShares]);
  const [screenPausedSelf, setScreenPausedSelf] = useState(false);
  const [screenQuality, setScreenQuality] = useState("720p30");
  const [showVoiceHelp, setShowVoiceHelp] = useState(false);
  const [audioDevices, setAudioDevices] = useState<{ mics: MediaDeviceInfo[]; outputs: MediaDeviceInfo[] }>({ mics: [], outputs: [] });
  const [screenStream, setScreenStream] = useState<MediaStream | null>(null);
  const [remoteVideos, setRemoteVideos] = useState<Record<string, MediaStream>>({});
  const [watchingKey, setWatchingKey] = useState<string | null>(null);
  // Estado de la conexión WebRTC con cada par (para avisar si no logra conectar).
  const [peerStatus, setPeerStatus] = useState<Record<string, RTCPeerConnectionState>>({});

  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editDraft, setEditDraft] = useState("");

  const [serverModalOpen, setServerModalOpen] = useState(false);
  const [newServerName, setNewServerName] = useState("");
  const [channelModalOpen, setChannelModalOpen] = useState(false);
  const [newChannelName, setNewChannelName] = useState("");
  const [newChannelType, setNewChannelType] = useState<"text" | "voice">("text");
  const [newChannelTopic, setNewChannelTopic] = useState("");
  const [inviteModalOpen, setInviteModalOpen] = useState(false);
  const [inviteUsername, setInviteUsername] = useState("");
  const [modalError, setModalError] = useState<string | null>(null);
  const [modalLoading, setModalLoading] = useState(false);
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [confirmLoading, setConfirmLoading] = useState(false);
  const [renameServerOpen, setRenameServerOpen] = useState(false);
  const [renameServerName, setRenameServerName] = useState("");
  const [editChannelTarget, setEditChannelTarget] = useState<Channel | null>(null);
  const [editChannelName, setEditChannelName] = useState("");
  const [editChannelTopic, setEditChannelTopic] = useState("");
  const [profileOpen, setProfileOpen] = useState(false);
  const [profileName, setProfileName] = useState("");
  const [profileColor, setProfileColor] = useState<string | null>(null);
  const [profileStatus, setProfileStatus] = useState<UserStatus>("online");
  const [profileStatusText, setProfileStatusText] = useState("");
  const [createServerPublic, setCreateServerPublic] = useState(false);
  const [renameServerPublic, setRenameServerPublic] = useState(false);
  const [discoverOpen, setDiscoverOpen] = useState(false);
  const [discoverQuery, setDiscoverQuery] = useState("");
  const [discoverResults, setDiscoverResults] = useState<Server[]>([]);
  const [discoverLoading, setDiscoverLoading] = useState(false);

  const selectedServerIdRef = useRef<number | null>(null);
  const selectedChannelIdRef = useRef<number | null>(null);
  const messagesRef = useRef<HTMLDivElement>(null);
  const forceScrollRef = useRef(false);
  const wsRef = useRef<WebSocket | null>(null);
  const myClientIdRef = useRef<number | null>(null);
  const joinedVoiceRef = useRef<{ serverId: number; channelId: number } | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const peersRef = useRef<Map<string, RTCPeerConnection>>(new Map());
  // "Perfect negotiation" por par: cualquiera de los dos puede renegociar
  // (ej. compartir pantalla con la llamada ya conectada) sin que choquen ofertas.
  const negotiationRef = useRef<Map<string, PeerNegotiation>>(new Map());
  // Veces que recreamos una conexión muerta por par (tope antes de avisar).
  const iceRecreateRef = useRef<Map<string, number>>(new Map());
  // STUN/TURN que entrega el servidor (GET /rtc/config). Sin TURN, dos redes
  // que bloquean la conexión directa no se escuchan.
  const iceServersRef = useRef<RTCIceServer[]>(DEFAULT_ICE_SERVERS);
  const lastTypingSentRef = useRef(0);
  const analysersRef = useRef<Map<string, AnalyserNode>>(new Map());
  const lastSpokeRef = useRef<Map<string, number>>(new Map());
  const ownSpeakingSentRef = useRef(false);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const dmCallRef = useRef<DmCall | null>(null);
  const dmStreamRef = useRef<MediaStream | null>(null);
  const dmPcRef = useRef<RTCPeerConnection | null>(null);
  const pendingDmOfferRef = useRef<unknown>(null);
  const pendingDmIceRef = useRef<unknown[]>([]);
  const screenStreamRef = useRef<MediaStream | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const voiceUsersRef = useRef<VoiceUser[]>([]);
  const yellActiveRef = useRef(false);
  const dmPeerRef = useRef<User | null>(null);
  const dmScrollRef = useRef<HTMLDivElement | null>(null);
  const screenWatchersRef = useRef<Map<number, boolean>>(new Map());
  const ownLevelSentRef = useRef("silent");
  const softSinceRef = useRef(0);
  const lastNoiseToastRef = useRef(0);
  // Acción a ejecutar ante un atajo global: se actualiza en cada render para
  // que el listener (registrado una sola vez por cambio de teclas) siempre
  // llame a los toggles con el estado actual, sin re-registrar todo.
  const hotkeyActionRef = useRef<(id: string, state: string) => void>(() => undefined);
  const lastHotkeyRef = useRef<Map<string, number>>(new Map());
  const micAudioSeenRef = useRef<Set<string>>(new Set());
  const voiceMicChainRef = useRef<MicChain | null>(null);
  const dmMicChainRef = useRef<MicChain | null>(null);
  // Último informe del gate propio ("me" = canal de voz, "me-dm" = llamada
  // directa, "test" = prueba de micrófono) y quién lo escucha (el medidor).
  const micReportRef = useRef<Map<string, MicGateReport & { at: number }>>(new Map());
  const micMeterListenersRef = useRef<Set<(r: MicGateReport) => void>>(new Set());
  const micTestRef = useRef<{ ctx: AudioContext; stream: MediaStream; chain: MicChain } | null>(null);
  const [micTestOn, setMicTestOn] = useState(false);
  // Mientras se abre el micrófono de la prueba (puede haber un aviso de
  // permiso): el botón espera y cerrar Configuración la cancela.
  const [micTestStarting, setMicTestStarting] = useState(false);
  const micTestStartingRef = useRef(false);
  const micTestSeqRef = useRef(0);
  // Sube cuando se cambia el micrófono en plena llamada: reaplica mute/PTT y el gate.
  const [micEpoch, setMicEpoch] = useState(0);
  const subscribeMicMeter = useCallback((fn: (r: MicGateReport) => void) => {
    micMeterListenersRef.current.add(fn);
    return () => { micMeterListenersRef.current.delete(fn); };
  }, []);
  const peerGainNodesRef = useRef<Map<string, { gain: GainNode; source: MediaStreamAudioSourceNode; streamId: string }>>(new Map());
  const dmGainRef = useRef<{ gain: GainNode; source: MediaStreamAudioSourceNode; streamId: string } | null>(null);
  const avatarInputRef = useRef<HTMLInputElement | null>(null);
  const serverIconInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => { selectedServerIdRef.current = selectedServerId; }, [selectedServerId]);
  // El menú del servidor se cierra al cambiar de servidor o ir al inicio,
  // y al abrirse pone el foco en su primera opción (teclado).
  useEffect(() => { setServerMenuOpen(false); }, [selectedServerId, homeOpen]);
  useEffect(() => {
    if (serverMenuOpen) document.querySelector<HTMLButtonElement>('.server-menu [role="menuitem"]')?.focus();
  }, [serverMenuOpen]);
  useEffect(() => {
    try { localStorage.setItem("dslite.membersHidden", membersHidden ? "1" : "0"); } catch { /* sin storage */ }
  }, [membersHidden]);
  // Los demás ven mi micrófono/auriculares apagados en mi tarjeta. Se reenvía
  // al entrar a una sala y al reconectar (VOICE_JOIN sale antes que esto).
  useEffect(() => {
    if (joinedVoiceId === null || wsStatus !== "connected") return;
    sendWs("VOICE_SELF", { muted: muted || forcedMute, deafened });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [muted, deafened, forcedMute, joinedVoiceId, wsStatus]);
  useEffect(() => { dmPeerRef.current = dmPeer; }, [dmPeer]);
  useEffect(() => {
    const el = dmScrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [dmMessages, dmPeer]);
  useEffect(() => {
    if (!highlightId) return;
    const el = document.getElementById(`msg-${highlightId}`);
    if (!el) return;
    el.scrollIntoView({ block: "center" });
    const t = setTimeout(() => setHighlightId(null), 2500);
    return () => clearTimeout(t);
  }, [messages, highlightId]);
  useEffect(() => { selectedChannelIdRef.current = selectedChannelId; }, [selectedChannelId]);
  useEffect(() => { voiceUsersRef.current = voiceUsers; }, [voiceUsers]);

  const currentServer = servers.find((s) => s.id === selectedServerId) ?? null;
  const currentChannel = channels.find((c) => c.id === selectedChannelId) ?? null;
  const selfMember = members.find((m) => m.id === user.id);
  const myPerms =
    currentServer?.role === "owner" || currentServer?.role === "admin"
      ? PERM_ALL
      : (selfMember?.permissions ?? currentServer?.permissions ?? (currentServer ? PERM_DEFAULT_MEMBER : 0));
  const hasMyPerm = (bit: number) => (myPerms & bit) !== 0;
  const canManage = hasMyPerm(PERMS.MANAGE_SERVER);
  const canManageChannels = hasMyPerm(PERMS.MANAGE_CHANNELS);
  const canManageRoles = hasMyPerm(PERMS.MANAGE_ROLES);
  const canKick = hasMyPerm(PERMS.KICK_MEMBERS);
  const canBan = hasMyPerm(PERMS.BAN_MEMBERS);
  const canPin = hasMyPerm(PERMS.PIN_MESSAGES);
  const canManageMessages = hasMyPerm(PERMS.MANAGE_MESSAGES);
  const canYell = currentServer?.role === "owner" || currentServer?.role === "admin" || !!selfMember?.can_yell;

  const typingHere = typingUsers.filter((u) => u.channel_id === selectedChannelId);
  const typingNames = [...new Set(typingHere.map((u) => members.find((m) => m.id === u.user_id)?.display_name ?? "Alguien"))];
  const othersInVoice = currentChannel?.type === "voice"
    ? new Set(voiceUsers.filter((v) => v.channel_id === currentChannel.id && v.client_id !== myClientIdRef.current).map((v) => v.user_id)).size
    : 0;
  const focusedShareKey =
    watchingKey === "me" && screenStream ? "me"
    // Pausado para mí: el video deja de llegar, pero el escenario sigue
    // abierto con el cartel "Pausado para vos" (y el botón Reanudar).
    : watchingKey && !hiddenShares[watchingKey]
      && ((watchingShares[watchingKey] && remoteVideos[watchingKey]) || (pausedShares[watchingKey] && shareAvail[watchingKey]))
      ? watchingKey
    : null;
  const focusedStream = focusedShareKey === "me" ? screenStream : focusedShareKey ? remoteVideos[focusedShareKey] : null;
  const focusedMember = focusedShareKey && focusedShareKey !== "me"
    ? members.find((m) => m.id === Number(focusedShareKey.split(":")[0]))
    : undefined;
  const focusedName =
    focusedShareKey === "me" ? "Tu pantalla (vos)"
    : focusedMember?.display_name ?? (focusedShareKey ? nameOf(Number(focusedShareKey.split(":")[0])) : "");
  const focusedAvatar = focusedShareKey === "me" ? user.avatar_url : focusedMember?.avatar_url;
  const focusedColor = focusedShareKey === "me" ? user.name_color : focusedMember?.name_color;
  const visibleRemoteShares = Object.entries(remoteVideos).filter(
    ([k]) => k !== focusedShareKey && watchingShares[k] && !hiddenShares[k],
  );
  // Sala de voz abierta: quiénes están y si hay una transmisión a la vista
  // (con escenario, las tarjetas pasan a una fila de fichas).
  const roomUsers = currentChannel?.type === "voice" ? voiceUsers.filter((v) => v.channel_id === currentChannel.id) : [];
  const stageOn = !!focusedShareKey;
  const thumbsOn = (!!screenStream && focusedShareKey !== "me") || visibleRemoteShares.length > 0;
  const roomCols = roomUsers.length <= 1 ? 1 : roomUsers.length <= 4 ? 2 : roomUsers.length <= 9 ? 3 : 4;
  const canPickOutput = typeof HTMLAudioElement !== "undefined" && "setSinkId" in HTMLAudioElement.prototype;
  const inputNow = effectiveInput(audioSettings);
  const micConstraintsKey = [audioSettings.micDeviceId, inputNow.echoCancellation, inputNow.noiseSuppression, inputNow.autoGainControl].join("|");
  const micConstraintsRef = useRef(micConstraintsKey);

  const handleError = useCallback((err: unknown) => {
    if (err instanceof ApiError && err.status === 401) {
      onLogout();
      return;
    }
    setError(err instanceof ApiError ? err.message : "Algo salió mal, probá de nuevo.");
  }, [onLogout]);

  const reloadServers = useCallback(async () => {
    const rows = await api.listServers();
    setServers(rows);
    setSelectedServerId((prev) => prev ?? rows[0]?.id ?? null);
    // Índice canal→servidor para los badges de no leídos del riel (sin esto
    // solo conoceríamos los canales del servidor abierto).
    const idx: Record<number, number> = {};
    await Promise.allSettled(
      rows.map(async (s) => {
        const chs = await api.listChannels(s.id);
        chs.forEach((c) => { idx[c.id] = s.id; });
      }),
    );
    setChannelServer((prev) => ({ ...prev, ...idx }));
    return rows;
  }, []);

  const reloadChannelsAndMembers = useCallback(async (serverId: number) => {
    const [chs, mems] = await Promise.all([api.listChannels(serverId), api.listMembers(serverId)]);
    setChannels(chs);
    setMembers(mems);
    const firstText = chs.find((c) => c.type === "text") ?? chs[0];
    setSelectedChannelId(firstText?.id ?? null);
    setMessages([]);
  }, []);

  // ── Voz WebRTC (peer-to-peer, señalización por el mismo WebSocket) ─────────
  function sendWs(type: string, data: unknown) {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type, data }));
    }
  }

  function sendSignal(toClientId: number, kind: SignalKind, payload: unknown) {
    sendWs("SIGNAL", { to_client_id: toClientId, kind, payload });
  }

  // Analizador de nivel de audio (desde un stream o desde un nodo, ej. la ganancia).
  function ensureAnalyser(key: string, source: MediaStream | AudioNode) {
    if (analysersRef.current.has(key)) return;
    const ctx = (audioCtxRef.current ??= new AudioContext());
    if (ctx.state === "suspended") void ctx.resume().catch(() => undefined);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048; // ~43 ms por lectura (antes ~10 ms: se perdía la voz entre lecturas)
    if (source instanceof MediaStream) ctx.createMediaStreamSource(source).connect(analyser);
    else source.connect(analyser);
    analysersRef.current.set(key, analyser);
  }

  // Micrófono con la configuración elegida (dispositivo + cancelaciones).
  async function acquireMic(): Promise<MediaStream> {
    return navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: audioSettings.micDeviceId ? { exact: audioSettings.micDeviceId } : undefined,
        echoCancellation: inputNow.echoCancellation,
        noiseSuppression: inputNow.noiseSuppression,
        autoGainControl: inputNow.autoGainControl,
        channelCount: 1,
      },
    });
  }

  // Cadena del micrófono: fuente → gate (AudioWorklet: mide la voz ANTES del
  // volumen, en cada bloque de audio; ver audio/micGate.ts) → volumen del
  // micrófono → lo que se transmite. Con toSpeakers (prueba de micrófono) la
  // salida va a tus parlantes: te escuchás como te escuchan los demás.
  async function buildMicChain(
    stream: MediaStream,
    reportKey: "me" | "me-dm" | "test",
    opts: { ctx?: AudioContext; toSpeakers?: boolean } = {},
  ): Promise<MicChain> {
    const ctx = opts.ctx ?? (audioCtxRef.current ??= new AudioContext());
    if (ctx.state === "suspended") void ctx.resume().catch(() => undefined);
    const source = ctx.createMediaStreamSource(stream);
    const gain = ctx.createGain();
    gain.gain.value = audioSettings.micGain;
    const gate = await createMicGate(ctx, gateParamsFor(reportKey), (r) => onOwnMicReport(reportKey, r));
    if (gate) {
      source.connect(gate);
      gate.connect(gain);
    } else {
      // Sin AudioWorklet: micrófono abierto (mejor que cortar) y el anillo
      // sale del analizador de siempre (la prueba usa otro AudioContext: sin anillo).
      source.connect(gain);
      if (!opts.ctx) ensureAnalyser(reportKey, source);
    }
    if (opts.toSpeakers) {
      gain.connect(ctx.destination);
      return { stream, source, gain, gate };
    }
    const dest = ctx.createMediaStreamDestination();
    gain.connect(dest);
    return { stream: dest.stream, source, gain, gate };
  }

  function disposeMicChain(chain: MicChain | null) {
    if (!chain) return;
    chain.source.disconnect();
    stopMicGate(chain.gate);
    chain.gain.disconnect();
  }

  // Gate activo solo con micrófono abierto: en pulsar-para-hablar y con yell
  // hablar es intencional (pasa todo), y el perfil Estudio no tiene gate.
  function gateParamsFor(key: "me" | "me-dm" | "test"): MicGateParams {
    const eff = effectiveInput(audioSettings);
    const enabled = eff.gate && (key === "test" || (!audioSettings.pttEnabled && !(key === "me" && yellActiveRef.current)));
    return { enabled, auto: eff.auto, thresholdDb: eff.thresholdDb, enhanced: eff.enhanced };
  }

  function onOwnMicReport(key: string, r: MicGateReport) {
    micReportRef.current.set(key, { ...r, at: Date.now() });
    // El medidor muestra la prueba si está corriendo; si no, la llamada.
    if ((key === "test") === !!micTestRef.current) micMeterListenersRef.current.forEach((fn) => fn(r));
  }

  // Prueba de micrófono (Configuración → Voz): misma cadena que en una
  // llamada, pero a tus parlantes, en un AudioContext aparte.
  async function startMicTest() {
    if (micTestRef.current || micTestStartingRef.current) return;
    const seq = ++micTestSeqRef.current;
    const cancelled = () => seq !== micTestSeqRef.current;
    micTestStartingRef.current = true;
    setMicTestStarting(true);
    let stream: MediaStream | null = null;
    let ctx: AudioContext | null = null;
    try {
      stream = await acquireMic();
      if (cancelled()) return;
      ctx = new AudioContext();
      const setSink = (ctx as AudioContext & { setSinkId?: (id: string) => Promise<void> }).setSinkId;
      if (setSink && audioSettings.outputDeviceId) await setSink.call(ctx, audioSettings.outputDeviceId).catch(() => undefined);
      if (cancelled()) return;
      const chain = await buildMicChain(stream, "test", { ctx, toSpeakers: true });
      if (cancelled()) {
        disposeMicChain(chain);
        return;
      }
      micTestRef.current = { ctx, stream, chain };
      stream = null; // ahora son de la prueba: no se cierran abajo
      ctx = null;
      setMicTestOn(true);
      void refreshAudioDevices();
    } catch {
      if (!cancelled()) pushToast({ title: "Prueba de micrófono", text: "No se pudo abrir el micrófono (permiso denegado o sin dispositivo)." });
    } finally {
      stream?.getTracks().forEach((t) => t.stop());
      if (ctx) void ctx.close().catch(() => undefined);
      // Si la cancelaron, stopMicTest ya liberó el botón (y puede haber otra en camino).
      if (!cancelled()) {
        micTestStartingRef.current = false;
        setMicTestStarting(false);
      }
    }
  }

  function stopMicTest() {
    micTestSeqRef.current++; // cancela una prueba que todavía se está abriendo
    micTestStartingRef.current = false;
    setMicTestStarting(false);
    const test = micTestRef.current;
    if (!test) return;
    micTestRef.current = null;
    disposeMicChain(test.chain);
    test.stream.getTracks().forEach((t) => t.stop());
    void test.ctx.close().catch(() => undefined);
    micReportRef.current.delete("test");
    setMicTestOn(false);
  }

  async function refreshAudioDevices() {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      setAudioDevices({
        mics: devices.filter((d) => d.kind === "audioinput"),
        outputs: devices.filter((d) => d.kind === "audiooutput"),
      });
    } catch {
      // Sin permiso todavía: la lista puede venir sin etiquetas.
    }
  }

  function applyAudioOutput(el: HTMLAudioElement | null) {
    if (!el) return;
    // El audio de pantalla tiene su propio regulador por persona; el resto
    // de las voces usa el volumen general de voces.
    const screenOwner = el.dataset.screenOwner;
    el.volume = screenOwner ? (screenVolumes[Number(screenOwner)] ?? 1) : audioSettings.remoteVolume;
    const setSink = (el as HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> }).setSinkId;
    if (setSink && audioSettings.outputDeviceId) {
      void setSink.call(el, audioSettings.outputDeviceId).catch(() => undefined);
    }
  }

  useEffect(() => {
    localStorage.setItem(AUDIO_KEY, JSON.stringify(audioSettings));
  }, [audioSettings]);

  useEffect(() => {
    try { localStorage.setItem("dslite.screenVolumes", JSON.stringify(screenVolumes)); } catch { /* sin storage */ }
  }, [screenVolumes]);

  useEffect(() => {
    try { localStorage.setItem("dslite.userVolumes", JSON.stringify(userVolumes)); } catch { /* sin storage */ }
  }, [userVolumes]);

  useEffect(() => {
    const apply = (chain: MicChain | null | undefined, ctx: BaseAudioContext | null | undefined) => {
      if (chain && ctx) chain.gain.gain.setTargetAtTime(audioSettings.micGain, ctx.currentTime, 0.03);
    };
    apply(voiceMicChainRef.current, audioCtxRef.current);
    apply(dmMicChainRef.current, audioCtxRef.current);
    apply(micTestRef.current?.chain, micTestRef.current?.ctx);
  }, [audioSettings.micGain]);

  // Perfil, sensibilidad, PTT y yell se aplican al gate en vivo.
  useEffect(() => {
    setMicGateParams(voiceMicChainRef.current?.gate, gateParamsFor("me"));
    setMicGateParams(dmMicChainRef.current?.gate, gateParamsFor("me-dm"));
    setMicGateParams(micTestRef.current?.chain?.gate, gateParamsFor("test"));
    // gateParamsFor lee los ajustes del render actual (incluidos en deps).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [audioSettings.inputProfile, audioSettings.autoSensitivity, audioSettings.sensitivityDb, audioSettings.enhancedFiltering, audioSettings.pttEnabled, yellActive, joinedVoiceId, dmCall?.callId, micTestOn, micEpoch]);

  // Cambiar de micrófono o de perfil (filtros del navegador) en plena
  // llamada: se pide el micrófono de nuevo y se engancha a la MISMA cadena,
  // así la pista que reciben los demás no cambia y no hay que renegociar.
  useEffect(() => {
    if (micConstraintsRef.current === micConstraintsKey) return;
    micConstraintsRef.current = micConstraintsKey;
    void (async () => {
      const swap = async (key: "me" | "me-dm", chain: MicChain | null, oldRaw: MediaStream | null, store: (s: MediaStream) => void) => {
        if (!chain || !oldRaw) return;
        let fresh: MediaStream;
        try {
          fresh = await acquireMic();
        } catch {
          pushToast({ title: "Micrófono", text: "No se pudo abrir el micrófono elegido; sigue el anterior." });
          return;
        }
        const ctx = chain.source.context as AudioContext;
        const source = ctx.createMediaStreamSource(fresh);
        chain.source.disconnect();
        source.connect(chain.gate ?? chain.gain);
        chain.source = source;
        if (!chain.gate) {
          analysersRef.current.delete(key);
          ensureAnalyser(key, source);
        }
        oldRaw.getTracks().forEach((t) => t.stop());
        store(fresh);
      };
      await swap("me", voiceMicChainRef.current, localStreamRef.current, (st) => { localStreamRef.current = st; });
      await swap("me-dm", dmMicChainRef.current, dmStreamRef.current, (st) => { dmStreamRef.current = st; });
      if (micTestRef.current || micTestStartingRef.current) {
        stopMicTest();
        await startMicTest();
      }
      setMicEpoch((n) => n + 1);
    })();
    // Solo cuando cambia el micrófono o sus filtros.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [micConstraintsKey]);

  useEffect(() => {
    document.querySelectorAll<HTMLAudioElement>("audio[data-voice-volume]").forEach((el) => applyAudioOutput(el));
    // Se reaplica al montar audios nuevos (cambio de canal/llamada).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [audioSettings.remoteVolume, audioSettings.outputDeviceId, screenVolumes, joinedVoiceId, dmCall?.callId]);

  async function loadIceServers() {
    try {
      const cfg = await api.rtcConfig();
      if (Array.isArray(cfg.ice_servers) && cfg.ice_servers.length > 0) iceServersRef.current = cfg.ice_servers;
    } catch {
      // Servidor viejo sin /rtc/config o sin red: seguimos con STUN.
    }
  }

  // Cierra todas las conexiones de voz (al cambiar de canal, salir o reconectar).
  function closeAllPeers() {
    peersRef.current.forEach((pc) => pc.close());
    peersRef.current.clear();
    negotiationRef.current.clear();
    setRemoteStreams({});
    setRemoteVideos({});
    setRemoteScreenAudio({});
    peerGainNodesRef.current.forEach((entry) => { entry.gain.disconnect(); entry.source.disconnect(); });
    peerGainNodesRef.current.clear();
    micAudioSeenRef.current.clear();
    setPeerStatus({});
    setWatchingKey((prev) => (prev === "me" ? prev : null));
  }

  // Volumen por usuario (0–200%) aplicado con un GainNode por par: el
  // <audio> solo llega a 100%, la ganancia permite pasar de ahí.
  function effectiveVoiceGain(userId: number): number {
    return Math.min(2, Math.max(0, (userVolumes[userId] ?? 1) * audioSettings.remoteVolume));
  }

  function connectPeerGain(key: string, stream: MediaStream, userId: number) {
    const ctx = (audioCtxRef.current ??= new AudioContext());
    if (ctx.state === "suspended") void ctx.resume().catch(() => undefined);
    const existing = peerGainNodesRef.current.get(key);
    if (existing && existing.streamId === stream.id) {
      ensureAnalyser(key, existing.source);
      return;
    }
    existing?.gain.disconnect();
    existing?.source.disconnect();
    const source = ctx.createMediaStreamSource(stream);
    const gain = ctx.createGain();
    gain.gain.value = effectiveVoiceGain(userId);
    source.connect(gain);
    gain.connect(ctx.destination);
    peerGainNodesRef.current.set(key, { gain, source, streamId: stream.id });
    ensureAnalyser(key, source);
  }

  function connectDmGain(stream: MediaStream, peerUserId: number, callId: string) {
    const ctx = (audioCtxRef.current ??= new AudioContext());
    if (ctx.state === "suspended") void ctx.resume().catch(() => undefined);
    const existing = dmGainRef.current;
    if (existing && existing.streamId === stream.id) {
      ensureAnalyser(`dm:${callId}`, existing.source);
      return;
    }
    existing?.gain.disconnect();
    existing?.source.disconnect();
    const source = ctx.createMediaStreamSource(stream);
    const gain = ctx.createGain();
    gain.gain.value = effectiveVoiceGain(peerUserId);
    source.connect(gain);
    gain.connect(ctx.destination);
    dmGainRef.current = { gain, source, streamId: stream.id };
    ensureAnalyser(`dm:${callId}`, source);
  }

  // Cuando cambian volumen por usuario, volumen general, salida o mutes,
  // se reaplica la ganancia de cada par (y de la llamada directa).
  useEffect(() => {
    const ctx = audioCtxRef.current;
    if (!ctx) return;
    const setSink = (ctx as AudioContext & { setSinkId?: (id: string) => Promise<void> }).setSinkId;
    if (setSink && audioSettings.outputDeviceId) {
      void setSink.call(ctx, audioSettings.outputDeviceId).catch(() => undefined);
    }
    peerGainNodesRef.current.forEach((entry, key) => {
      const uid = Number(key.split(":")[0]);
      const v = deafened || mutedPeers[key] ? 0 : effectiveVoiceGain(uid);
      entry.gain.gain.setTargetAtTime(v, ctx.currentTime, 0.03);
    });
    const dmCallNow = dmCallRef.current;
    if (dmGainRef.current && dmCallNow) {
      const v = dmDeafened ? 0 : effectiveVoiceGain(dmCallNow.peerUserId);
      dmGainRef.current.gain.gain.setTargetAtTime(v, ctx.currentTime, 0.03);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userVolumes, audioSettings.remoteVolume, audioSettings.outputDeviceId, deafened, mutedPeers, dmDeafened, dmCall?.callId]);

  function closePeer(key: string) {
    const pc = peersRef.current.get(key);
    if (pc) {
      pc.close();
      peersRef.current.delete(key);
    }
    const neg = negotiationRef.current.get(key);
    if (neg?.restartTimer) clearTimeout(neg.restartTimer);
    negotiationRef.current.delete(key);
    const pg = peerGainNodesRef.current.get(key);
    if (pg) {
      pg.gain.disconnect();
      pg.source.disconnect();
      peerGainNodesRef.current.delete(key);
    }
    setPeerStatus((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    setRemoteStreams((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    setRemoteVideos((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    setRemoteScreenAudio((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
    micAudioSeenRef.current.delete(key);
    setWatchingKey((prev) => (prev === key ? null : prev));
  }

  function createPeerConnection(
    userId: number,
    clientId: number,
    initiator: boolean,
    opts?: { sendMic?: boolean },
  ): RTCPeerConnection {
    const key = peerKey(userId, clientId);
    const existing = peersRef.current.get(key);
    if (existing) return existing;

    const pc = new RTCPeerConnection({ iceServers: iceServersRef.current });
    peersRef.current.set(key, pc);
    // Regla fija y simétrica (los dos lados llegan a la misma conclusión).
    const neg: PeerNegotiation = {
      polite: (myClientIdRef.current ?? 0) < clientId,
      makingOffer: false,
      ignoreOffer: false,
      initiator,
      sendMic: opts?.sendMic !== false,
      restartAttempts: 0,
    };
    negotiationRef.current.set(key, neg);

    // Cualquier cambio de pistas (micrófono al entrar, pantalla al compartir o
    // dejar de compartir) dispara una nueva oferta. Antes la pantalla se
    // agregaba sin renegociar y al otro nunca le llegaba el video.
    pc.onnegotiationneeded = async () => {
      try {
        neg.makingOffer = true;
        await pc.setLocalDescription();
        const desc = pc.localDescription;
        if (desc) sendSignal(clientId, desc.type === "answer" ? "answer" : "offer", desc.toJSON());
      } catch {
        // La conexión se cerró a mitad de camino: no hay nada que negociar.
      } finally {
        neg.makingOffer = false;
      }
    };

    pc.onicecandidate = (e) => {
      if (e.candidate) sendSignal(clientId, "ice", e.candidate.toJSON());
    };

    // Reconexión ICE por escalones: "disconnected" suele recuperarse solo
    // en segundos (esperamos 5 s); si pasa a "failed" reiniciamos ICE hasta
    // 3 veces (la red pudo cambiar: wifi ↔ datos, candidato tardío) y, si
    // nada funciona, recreamos la conexión desde cero (máx. 2 recreadas
    // por par; al conectar bien el contador se resetea).
    const clearRestartTimer = () => {
      if (neg.restartTimer) {
        clearTimeout(neg.restartTimer);
        neg.restartTimer = undefined;
      }
    };
    const attemptIceRestart = () => {
      clearRestartTimer();
      if (peersRef.current.get(key) !== pc) return;
      if (neg.restartAttempts < 3) {
        neg.restartAttempts += 1;
        try { pc.restartIce(); } catch { /* la conexión ya se cerró */ }
        return;
      }
      const recreations = iceRecreateRef.current.get(key) ?? 0;
      const wasInitiator = neg.initiator;
      const wasSendMic = neg.sendMic;
      closePeer(key);
      if (recreations >= 2) {
        pushToast({
          title: "Voz sin conexión",
          text: `No se pudo conectar el audio con ${nameOf(userId)}. Sus redes bloquean la conexión directa: el servidor necesita un TURN configurado (ver DEPLOY.md).`,
          durationMs: 15000,
        });
        return;
      }
      iceRecreateRef.current.set(key, recreations + 1);
      createPeerConnection(userId, clientId, wasInitiator, { sendMic: wasSendMic });
    };

    pc.onconnectionstatechange = () => {
      if (peersRef.current.get(key) !== pc) return;
      const state = pc.connectionState;
      setPeerStatus((prev) => (prev[key] === state ? prev : { ...prev, [key]: state }));
      if (state === "connected") {
        neg.restartAttempts = 0;
        iceRecreateRef.current.delete(key);
        clearRestartTimer();
      } else if (state === "disconnected") {
        clearRestartTimer();
        neg.restartTimer = setTimeout(() => {
          neg.restartTimer = undefined;
          if (peersRef.current.get(key) === pc && pc.connectionState !== "connected") attemptIceRestart();
        }, 5000);
      } else if (state === "failed") {
        attemptIceRestart();
      }
    };

    pc.ontrack = (e) => {
      const remote = e.streams[0];
      if (!remote) return;
      if (e.track.kind === "video") {
        setRemoteVideos((prev) => ({ ...prev, [key]: remote }));
        // Cuando el otro deja de compartir, la pista se quita de su stream.
        remote.onremovetrack = () => {
          if (remote.getVideoTracks().length > 0) return;
          setRemoteVideos((prev) => {
            if (prev[key] !== remote) return prev;
            const next = { ...prev };
            delete next[key];
            return next;
          });
          if (!pausedSharesRef.current[key]) setWatchingKey((prev) => (prev === key ? null : prev));
        };
        return;
      }
      // Primer stream de audio de este par = su micrófono. El segundo (si
      // aparece) es el audio de la pantalla compartida: va en su propio mapa
      // para no pisarle el micrófono al primero.
      if (!micAudioSeenRef.current.has(key)) {
        micAudioSeenRef.current.add(key);
        e.track.onended = () => { micAudioSeenRef.current.delete(key); };
        connectPeerGain(key, remote, userId);
        setRemoteStreams((prev) => ({ ...prev, [key]: remote }));
      } else {
        setRemoteScreenAudio((prev) => ({ ...prev, [key]: remote }));
        e.track.onended = () => {
          setRemoteScreenAudio((prev) => {
            if (prev[key] !== remote) return prev;
            const next = { ...prev };
            delete next[key];
            return next;
          });
        };
      }
    };

    const stream = voiceMicChainRef.current?.stream ?? localStreamRef.current;
    if (stream && opts?.sendMic !== false) stream.getTracks().forEach((track) => pc.addTrack(track, stream));
    else if (initiator) pc.addTransceiver("audio", { direction: "recvonly" }); // igual quiero escuchar
    if (screenWatchersRef.current.get(clientId)) attachScreenTracks(pc);
    // Agregar pistas dispara onnegotiationneeded: quien recién entró (initiator)
    // ofrece; el otro lado crea la conexión al recibir esa oferta.
    // Si ya estoy compartiendo, avisale a este par recién conectado.
    if (screenStreamRef.current) sendSignal(clientId, "screen-avail", { available: true });
    return pc;
  }

  async function handleSignal(d: SignalData) {
    if (!joinedVoiceRef.current) return;
    const key = peerKey(d.from_user_id, d.from_client_id);
    if (d.kind === "yell-end") {
      closePeer(key);
      return;
    }
    if (d.kind === "screen-watch") {
      // Alguien quiere (o deja de querer) ver mi pantalla: le mando (o le
      // corto) el video solo a ese par.
      const watching = !!(d.payload as { watching?: boolean } | null)?.watching;
      screenWatchersRef.current.set(d.from_client_id, watching);
      const pc = peersRef.current.get(key);
      if (pc) applyScreenToPeer(pc, watching);
      return;
    }
    if (d.kind === "screen-avail") {
      const available = (d.payload as { available?: boolean } | null)?.available !== false;
      setShareAvail((prev) => ({ ...prev, [key]: available }));
      if (!available) {
        setWatchingShares((prev) => {
          if (!prev[key]) return prev;
          const n = { ...prev };
          delete n[key];
          return n;
        });
        setPausedShares((prev) => {
          if (!prev[key]) return prev;
          const n = { ...prev };
          delete n[key];
          return n;
        });
      }
      return;
    }
    try {
      if (d.kind === "offer" || d.kind === "answer") {
        const description = d.payload as RTCSessionDescriptionInit;
        // Oferta desde otro canal = alguien gritando (yell): conecto solo
        // para escucharlo, sin enviarle mi micrófono por esta conexión.
        const senderPresence = voiceUsersRef.current.find((v) => v.client_id === d.from_client_id);
        const crossChannel = !!senderPresence && senderPresence.channel_id !== joinedVoiceRef.current.channelId;
        const pc = peersRef.current.get(key)
          ?? (description.type === "offer"
            ? createPeerConnection(d.from_user_id, d.from_client_id, false, { sendMic: !crossChannel })
            : null);
        const neg = negotiationRef.current.get(key);
        if (!pc || !neg) return;
        // Dos ofertas cruzadas (los dos renegociaron a la vez): el "educado"
        // descarta la suya y acepta la del otro; el otro ignora la entrante.
        const collision = description.type === "offer" && (neg.makingOffer || pc.signalingState !== "stable");
        neg.ignoreOffer = !neg.polite && collision;
        if (neg.ignoreOffer) return;
        await pc.setRemoteDescription(description);
        if (description.type === "offer") {
          await pc.setLocalDescription();
          if (pc.localDescription) sendSignal(d.from_client_id, "answer", pc.localDescription.toJSON());
        }
      } else if (d.kind === "ice" && d.payload) {
        const pc = peersRef.current.get(key);
        const neg = negotiationRef.current.get(key);
        if (!pc) return;
        try {
          await pc.addIceCandidate(d.payload as RTCIceCandidateInit);
        } catch (err) {
          if (!neg?.ignoreOffer) throw err;
        }
      }
    } catch {
      // Señalización tardía/duplicada (ej.: el otro ya salió): se ignora.
    }
  }

  function leaveVoice() {
    if (joinedVoiceRef.current) playTone("leave");
    deactivateYell();
    setYellToggleOn(false);
    stopScreenShare();
    closeAllPeers();
    localStreamRef.current?.getTracks().forEach((track) => track.stop());
    localStreamRef.current = null;
    if (ownSpeakingSentRef.current && joinedVoiceRef.current) {
      ownSpeakingSentRef.current = false;
      sendWs("SPEAKING", { server_id: joinedVoiceRef.current.serverId, channel_id: joinedVoiceRef.current.channelId, speaking: false });
    }
    if (joinedVoiceRef.current) sendWs("VOICE_LEAVE", {});
    joinedVoiceRef.current = null;
    setJoinedVoiceId(null);
    setForcedMute(false);
    setPttHeld(false);
    setMutedPeers({});
    setSpeaking({});
    voiceMicChainRef.current = null;
    micReportRef.current.delete("me");
    analysersRef.current.clear();
    void audioCtxRef.current?.close().catch(() => undefined);
    audioCtxRef.current = null;
    setVoiceUsers((prev) => prev.filter((v) => v.client_id !== myClientIdRef.current));
  }

  async function joinVoice(channel: Channel) {
    const serverId = selectedServerIdRef.current;
    if (!serverId || joiningVoice) return;
    if (joinedVoiceRef.current?.channelId === channel.id) return;
    if (dmCallRef.current) {
      pushToast({ title: "Canal de voz", text: "Terminá la llamada directa actual antes de unirte a un canal de voz." });
      return;
    }
    setVoiceError(null);
    setJoiningVoice(true);
    stopMicTest();
    try {
      if (!localStreamRef.current) {
        localStreamRef.current = await acquireMic();
      }
      await loadIceServers();
      // Si venía de otro canal, las conexiones viejas ya no sirven.
      stopScreenShare();
      closeAllPeers();
      if (joinedVoiceRef.current) sendWs("VOICE_LEAVE", {});

      joinedVoiceRef.current = { serverId, channelId: channel.id };
      setJoinedVoiceId(channel.id);
      // Micrófono y auriculares se mantienen como los dejaste en el panel de
      // abajo (si entrás silenciado, seguís silenciado), como en Discord.
      if (localStreamRef.current) {
        voiceMicChainRef.current = await buildMicChain(localStreamRef.current, "me");
      }
      sendWs("VOICE_JOIN", { server_id: serverId, channel_id: channel.id });
      playTone("join");
    } catch (err) {
      const denied = err instanceof Error && err.name === "NotAllowedError";
      setVoiceError(
        denied
          ? "Permiso de micrófono denegado. Permitilo en el navegador para unirte al canal de voz."
          : "No se pudo acceder al micrófono. La voz necesita HTTPS (o localhost) y un micrófono disponible.",
      );
    } finally {
      setJoiningVoice(false);
    }
  }

  // Los toggles solo cambian estado; un efecto central aplica el track
  // según mute/ensordecer/forzado/PTT (única fuente de verdad).
  function toggleMute() {
    if (deafened || forcedMute) return;
    const next = !muted;
    setMuted(next);
    playTone(next ? "mute" : "unmute");
  }

  function toggleDeafen() {
    // Ensordecer = no escuchar a nadie y micrófono apagado (estilo Discord).
    const next = !deafened;
    setDeafened(next);
    playTone(next ? "deafen" : "undeafen");
  }

  // ── Notificaciones toast ───────────────────────────────────────────────────
  function pushToast(t: Omit<Toast, "id">) {
    const id = Date.now() + Math.random();
    setToasts((prev) => [...prev.slice(-3), { ...t, id }]);
    setTimeout(() => setToasts((prev) => prev.filter((x) => x.id !== id)), t.durationMs ?? 10000);
  }

  function dismissToast(id: number) {
    setToasts((prev) => prev.filter((x) => x.id !== id));
  }

  // ── Llamada directa 1:1 (señalización DM_* por el hub) ──────────────────────
  function updateDmCall(next: DmCall | null) {
    dmCallRef.current = next;
    setDmCall(next);
  }

  function nameOf(userId: number, fallback?: string): string {
    return members.find((m) => m.id === userId)?.display_name ?? fallback ?? `Usuario ${userId}`;
  }

  function cleanupDmCall() {
    dmPcRef.current?.close();
    dmPcRef.current = null;
    dmStreamRef.current?.getTracks().forEach((track) => track.stop());
    dmStreamRef.current = null;
    pendingDmOfferRef.current = null;
    pendingDmIceRef.current = [];
    analysersRef.current.delete("me-dm");
    [...analysersRef.current.keys()].filter((k) => k.startsWith("dm:")).forEach((k) => analysersRef.current.delete(k));
    dmGainRef.current?.gain.disconnect();
    dmGainRef.current?.source.disconnect();
    dmGainRef.current = null;
    disposeMicChain(dmMicChainRef.current);
    dmMicChainRef.current = null;
    micReportRef.current.delete("me-dm");
    setDmRemoteStream(null);
    setDmMuted(false);
    setDmDeafened(false);
    updateDmCall(null);
  }

  function endDmCall(reason: string) {
    const call = dmCallRef.current;
    if (call) sendWs("DM_HANGUP", { to_user_id: call.peerUserId, call_id: call.callId, reason });
    cleanupDmCall();
  }

  function createDmPeer(peerUserId: number, callId: string, initiator: boolean): RTCPeerConnection {
    const pc = new RTCPeerConnection({ iceServers: iceServersRef.current });
    dmPcRef.current = pc;
    const stream = dmMicChainRef.current?.stream ?? dmStreamRef.current;
    if (stream) stream.getTracks().forEach((track) => pc.addTrack(track, stream));
    pc.onicecandidate = (e) => {
      if (e.candidate) {
        sendWs("DM_SIGNAL", { to_user_id: peerUserId, call_id: callId, kind: "ice", payload: e.candidate.toJSON() });
      }
    };
    pc.ontrack = (e) => {
      const remote = e.streams[0];
      if (remote) {
        connectDmGain(remote, peerUserId, callId);
        setDmRemoteStream(remote);
        const call = dmCallRef.current;
        if (call && call.phase !== "connected") updateDmCall({ ...call, phase: "connected" });
      }
    };
    // Misma escalera de reconexión ICE que en los canales de voz.
    let dmRestartAttempts = 0;
    let dmRestartTimer: ReturnType<typeof setTimeout> | undefined;
    const dmAttemptRestart = () => {
      if (dmRestartTimer) {
        clearTimeout(dmRestartTimer);
        dmRestartTimer = undefined;
      }
      if (dmPcRef.current !== pc) return;
      if (dmRestartAttempts < 3) {
        dmRestartAttempts += 1;
        try { pc.restartIce(); } catch { /* la conexión ya se cerró */ }
        return;
      }
      pushToast({ title: "Llamada sin conexión", text: `No se pudo conectar el audio con ${nameOf(peerUserId)}. Las redes bloquean la conexión directa y el servidor no tiene TURN configurado.` });
      endDmCall("ended");
    };
    pc.onconnectionstatechange = () => {
      if (dmPcRef.current !== pc) return;
      const state = pc.connectionState;
      if (state === "connected") {
        dmRestartAttempts = 0;
        if (dmRestartTimer) {
          clearTimeout(dmRestartTimer);
          dmRestartTimer = undefined;
        }
      } else if (state === "disconnected") {
        if (dmRestartTimer) clearTimeout(dmRestartTimer);
        dmRestartTimer = setTimeout(() => {
          dmRestartTimer = undefined;
          if (dmPcRef.current === pc && pc.connectionState !== "connected") dmAttemptRestart();
        }, 5000);
      } else if (state === "failed") {
        dmAttemptRestart();
      }
    };
    if (initiator) {
      void pc.createOffer()
        .then((offer) => pc.setLocalDescription(offer))
        .then(() => {
          if (pc.localDescription) {
            sendWs("DM_SIGNAL", { to_user_id: peerUserId, call_id: callId, kind: "offer", payload: pc.localDescription.toJSON() });
          }
        })
        .catch(() => pushToast({ title: "Llamada", text: "No se pudo iniciar la conexión de voz." }));
    }
    return pc;
  }

  async function startDmCall(target: Member) {
    if (dmCallRef.current) return;
    if (joinedVoiceRef.current) {
      pushToast({ title: "Llamada directa", text: "Salí del canal de voz actual antes de hacer una llamada directa." });
      return;
    }
    let stream: MediaStream;
    try {
      stream = await acquireMic();
    } catch {
      pushToast({ title: "Llamada directa", text: "No se pudo acceder al micrófono (permiso denegado o sin HTTPS)." });
      return;
    }
    await loadIceServers();
    stopMicTest();
    dmStreamRef.current = stream;
    dmMicChainRef.current = await buildMicChain(stream, "me-dm");
    const callId = `dm-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    updateDmCall({
      callId, peerUserId: target.id, peerName: target.display_name,
      peerAvatar: target.avatar_url ?? null, peerColor: target.name_color ?? null, phase: "ringing-out",
    });
    createDmPeer(target.id, callId, true);
    sendWs("DM_CALL", { to_user_id: target.id, call_id: callId });
  }

  async function acceptDmCall() {
    const call = dmCallRef.current;
    if (!call || call.phase !== "ringing-in") return;
    let stream: MediaStream;
    try {
      stream = await acquireMic();
    } catch {
      pushToast({ title: "Llamada directa", text: "No se pudo acceder al micrófono (permiso denegado o sin HTTPS)." });
      endDmCall("declined");
      return;
    }
    await loadIceServers();
    stopMicTest();
    dmStreamRef.current = stream;
    dmMicChainRef.current = await buildMicChain(stream, "me-dm");
    updateDmCall({ ...call, phase: "connecting" });
    const pc = createDmPeer(call.peerUserId, call.callId, false);
    const offer = pendingDmOfferRef.current;
    pendingDmOfferRef.current = null;
    if (offer) {
      try {
        await pc.setRemoteDescription(offer as RTCSessionDescriptionInit);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        if (pc.localDescription) {
          sendWs("DM_SIGNAL", { to_user_id: call.peerUserId, call_id: call.callId, kind: "answer", payload: pc.localDescription.toJSON() });
        }
        for (const ice of pendingDmIceRef.current) await pc.addIceCandidate(ice as RTCIceCandidateInit).catch(() => undefined);
        pendingDmIceRef.current = [];
      } catch {
        pushToast({ title: "Llamada directa", text: "No se pudo establecer la conexión de voz." });
        endDmCall("ended");
      }
    }
  }

  async function handleDmSignal(d: DmSignalData) {
    if (d.from_user_id === user.id) return; // nunca audio de mi propia cuenta (otra pestaña)
    const call = dmCallRef.current;
    if (!call || call.callId !== d.call_id) return;
    try {
      if (d.kind === "offer") {
        // Antes de atender, la oferta queda guardada sin aplicar.
        if (call.phase === "ringing-in") {
          pendingDmOfferRef.current = d.payload;
          return;
        }
        const pc = dmPcRef.current;
        if (!pc) return;
        await pc.setRemoteDescription(d.payload as RTCSessionDescriptionInit);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        if (pc.localDescription) {
          sendWs("DM_SIGNAL", { to_user_id: call.peerUserId, call_id: call.callId, kind: "answer", payload: pc.localDescription.toJSON() });
        }
      } else if (d.kind === "answer") {
        const pc = dmPcRef.current;
        if (pc) await pc.setRemoteDescription(d.payload as RTCSessionDescriptionInit);
      } else if (d.kind === "ice" && d.payload) {
        const pc = dmPcRef.current;
        if (pc) await pc.addIceCandidate(d.payload as RTCIceCandidateInit);
        else pendingDmIceRef.current.push(d.payload);
      }
    } catch {
      // Señalización tardía/duplicada: se ignora.
    }
  }

  // Tonitos sintetizados (sin archivos): presencia en voz y confirmación al
  // alternar silencios. Silenciar baja el tono; reactivar lo sube.
  function playTone(kind: "join" | "leave" | "mute" | "unmute" | "deafen" | "undeafen", force = false) {
    if (!force) {
      if (kind === "join" && !audioSettings.voiceJoinSound) return;
      if (kind === "leave" && !audioSettings.voiceLeaveSound) return;
    }
    try {
      const ctx = new AudioContext();
      if (ctx.state === "suspended") void ctx.resume().catch(() => undefined);
      const notes: Record<typeof kind, number[]> = {
        join: [659.25, 880],
        leave: [880, 659.25],
        mute: [587.33, 440],
        unmute: [440, 587.33],
        deafen: [392, 261.63],
        undeafen: [261.63, 392],
      };
      const seq = notes[kind];
      const t0 = ctx.currentTime;
      seq.forEach((freq, i) => {
        const osc = ctx.createOscillator();
        osc.type = "sine";
        osc.frequency.value = freq;
        const g = ctx.createGain();
        const start = t0 + i * 0.11;
        g.gain.setValueAtTime(0.0001, start);
        g.gain.exponentialRampToValueAtTime(0.18, start + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, start + 0.16);
        osc.connect(g);
        g.connect(ctx.destination);
        osc.start(start);
        osc.stop(start + 0.2);
        if (i === seq.length - 1) osc.onended = () => { void ctx.close().catch(() => undefined); };
      });
    } catch {
      // Sin WebAudio disponible: silencio.
    }
  }

  function toggleDmMute() {
    if (dmDeafened) return;
    const next = !dmMuted;
    setDmMuted(next);
    playTone(next ? "mute" : "unmute");
  }

  function toggleDmDeafen() {
    const next = !dmDeafened;
    setDmDeafened(next);
    playTone(next ? "deafen" : "undeafen");
  }

  // ── Yell: que te escuchen en TODOS los canales de voz del servidor ──────────
  function activateYell() {
    const joined = joinedVoiceRef.current;
    if (!joined || yellActiveRef.current || !canYell) return;
    yellActiveRef.current = true;
    setYellActive(true);
    sendWs("YELL_START", { server_id: joined.serverId });
  }

  function deactivateYell() {
    if (!yellActiveRef.current) return;
    const joined = joinedVoiceRef.current;
    if (joined) {
      // Primero aviso a los pares de otros canales para que cierren su lado.
      for (const key of peersRef.current.keys()) {
        const presence = voiceUsersRef.current.find((v) => peerKey(v.user_id, v.client_id) === key);
        if (presence && presence.channel_id !== joined.channelId) sendSignal(presence.client_id, "yell-end", null);
      }
    }
    sendWs("YELL_STOP", {});
    yellActiveRef.current = false;
    setYellActive(false);
    for (const key of [...peersRef.current.keys()]) {
      const presence = voiceUsersRef.current.find((v) => peerKey(v.user_id, v.client_id) === key);
      if (!presence || presence.channel_id !== joined?.channelId) closePeer(key);
    }
  }

  useEffect(() => {
    const shouldYell = !!joinedVoiceId && canYell && (yellToggleOn || yellHeld);
    if (shouldYell) activateYell();
    else deactivateYell();
    // activate/deactivate leen refs y estado ya incluidos vía shouldYell.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [yellToggleOn, yellHeld, joinedVoiceId, canYell]);

  // Unirme a un canal de voz de otro servidor (desde una invitación recibida).
  async function joinVoiceById(serverId: number, channelId: number) {
    if (dmCallRef.current) {
      pushToast({ title: "Canal de voz", text: "Terminá la llamada directa actual antes de unirte a un canal de voz." });
      return;
    }
    try {
      if (selectedServerIdRef.current !== serverId) {
        selectedServerIdRef.current = serverId; // joinVoice lee el ref: lo adelanto
        setSelectedServerId(serverId);
        const chs = await api.listChannels(serverId);
        setChannels(chs);
        setChannelServer((prev) => ({ ...prev, ...Object.fromEntries(chs.map((c) => [c.id, serverId])) }));
        const ch = chs.find((c) => c.id === channelId);
        if (ch) {
          setSelectedChannelId(ch.id);
          await joinVoice(ch);
        }
      } else {
        const ch = channels.find((c) => c.id === channelId);
        if (ch) await joinVoice(ch);
      }
    } catch (err) {
      handleError(err);
    }
  }

  function submitVoiceInvite() {
    if (!currentServer || currentChannel?.type !== "voice" || inviteTargetId === null) return;
    sendWs("VOICE_INVITE", {
      to_user_id: inviteTargetId,
      server_id: currentServer.id,
      channel_id: currentChannel.id,
    });
    setInviteOpen(false);
    pushToast({
      title: "Invitación enviada",
      text: `Invitamos a ${nameOf(inviteTargetId)} a 🔊 ${currentChannel.name} (si está conectado, la ve al instante).`,
      durationMs: 6000,
    });
  }

  // ── Compartir pantalla en el canal de voz (selectiva) ──────────────────────
  function attachScreenTracks(pc: RTCPeerConnection) {
    const st = screenStreamRef.current;
    if (st) st.getTracks().forEach((track) => pc.addTrack(track, st));
  }

  // Manda (o corta) mi video SOLO hacia el par que lo pidió mirar.
  function applyScreenToPeer(pc: RTCPeerConnection, watching: boolean) {
    const st = screenStreamRef.current;
    if (!st) return;
    const screenTracks = st.getTracks();
    if (watching) {
      const sending = new Set(pc.getSenders().map((s) => s.track).filter(Boolean));
      screenTracks.forEach((t) => {
        if (!sending.has(t)) pc.addTrack(t, st);
      });
    } else {
      pc.getSenders()
        .filter((s) => s.track && screenTracks.includes(s.track))
        .forEach((s) => pc.removeTrack(s));
    }
  }

  function announceScreenAvailable(available: boolean) {
    peersRef.current.forEach((_pc, key) => {
      const clientId = Number(key.split(":")[1]);
      if (clientId) sendSignal(clientId, "screen-avail", { available });
    });
  }

  function screenConstraints(quality: string) {
    const m = quality.match(/^(\d+)p(\d+)$/);
    const res = m?.[1] === "480" ? [854, 480] : m?.[1] === "1080" ? [1920, 1080] : [1280, 720];
    const fps = m ? parseInt(m[2], 10) || 30 : 30;
    return { width: { ideal: res[0] }, height: { ideal: res[1] }, frameRate: { ideal: fps } };
  }

  function stopScreenShare() {
    const st = screenStreamRef.current;
    if (!st) return;
    announceScreenAvailable(false);
    screenWatchersRef.current.clear();
    peersRef.current.forEach((pc) => {
      pc.getSenders()
        .filter((s) => s.track && st.getTracks().includes(s.track))
        .forEach((s) => pc.removeTrack(s));
    });
    st.getTracks().forEach((track) => {
      track.onended = null;
      track.stop();
    });
    screenStreamRef.current = null;
    setScreenStream(null);
    setScreenPausedSelf(false);
    setWatchingKey((prev) => (prev === "me" ? null : prev));
  }

  async function toggleScreenShare() {
    if (screenStreamRef.current) {
      stopScreenShare();
      return;
    }
    if (!joinedVoiceRef.current) return;
    if (!hasMyPerm(PERMS.SHARE_SCREEN)) {
      pushToast({ title: "Compartir pantalla", text: "Tu rol no tiene permiso para compartir pantalla en este servidor." });
      return;
    }
    try {
      const display = await navigator.mediaDevices.getDisplayMedia({ video: screenConstraints(screenQuality), audio: true });
      screenStreamRef.current = display;
      setScreenStream(display);
      setScreenPausedSelf(false);
      display.getVideoTracks().forEach((track) => {
        track.onended = () => stopScreenShare();
      });
      // Al video no lo mando a nadie todavía: cada uno lo pide con
      // "Ver transmisión" y recién ahí se activa la pista hacia ese par.
      announceScreenAvailable(true);
      // Mi pantalla se abre en el escenario (Pausar, Cambiar, Calidad a mano),
      // salvo que ya esté mirando la de otro.
      setWatchingKey((prev) => prev ?? "me");
    } catch {
      pushToast({ title: "Compartir pantalla", text: "No se pudo compartir la pantalla (permiso denegado o no soportado por este navegador)." });
    }
  }

  async function replaceScreenSource() {
    const old = screenStreamRef.current;
    if (!old) return;
    try {
      const display = await navigator.mediaDevices.getDisplayMedia({ video: screenConstraints(screenQuality), audio: true });
      old.getTracks().forEach((t) => {
        t.onended = null;
      });
      peersRef.current.forEach((pc) => {
        pc.getSenders()
          .filter((s) => s.track && old.getTracks().includes(s.track))
          .forEach((s) => {
            const replacement = display.getTracks().find((t) => t.kind === s.track?.kind);
            if (replacement) {
              void s.replaceTrack(replacement).catch(() => undefined);
            } else {
              pc.removeTrack(s);
            }
          });
      });
      old.getTracks().forEach((t) => t.stop());
      screenStreamRef.current = display;
      setScreenStream(display);
      display.getVideoTracks().forEach((track) => {
        track.onended = () => stopScreenShare();
      });
      pushToast({ title: "Pantalla", text: "Cambiaste qué estás compartiendo.", durationMs: 5000 });
    } catch {
      pushToast({ title: "Compartir pantalla", text: "No se pudo cambiar la fuente compartida." });
    }
  }

  function toggleSelfScreenPause() {
    const st = screenStreamRef.current;
    if (!st) return;
    const next = !screenPausedSelf;
    st.getTracks().forEach((t) => {
      t.enabled = !next;
    });
    setScreenPausedSelf(next);
  }

  async function applyScreenQuality(q: string) {
    setScreenQuality(q);
    const st = screenStreamRef.current;
    if (!st) return;
    try {
      await Promise.all(st.getVideoTracks().map((t) => t.applyConstraints(screenConstraints(q))));
    } catch {
      pushToast({ title: "Calidad", text: "No se pudo aplicar esa calidad a la transmisión actual." });
    }
  }

  function requestWatch(key: string) {
    const clientId = Number(key.split(":")[1]);
    if (clientId) sendSignal(clientId, "screen-watch", { watching: true });
    setWatchingShares((prev) => ({ ...prev, [key]: true }));
    setPausedShares((prev) => {
      if (!prev[key]) return prev;
      const n = { ...prev };
      delete n[key];
      return n;
    });
    setHiddenShares((prev) => ({ ...prev, [key]: false }));
    setWatchingKey(key);
  }

  function pauseWatchForMe(key: string) {
    const clientId = Number(key.split(":")[1]);
    if (clientId) sendSignal(clientId, "screen-watch", { watching: false });
    setWatchingShares((prev) => {
      const n = { ...prev };
      delete n[key];
      return n;
    });
    pausedSharesRef.current = { ...pausedSharesRef.current, [key]: true };
    setPausedShares((prev) => ({ ...prev, [key]: true }));
    // El escenario queda abierto mostrando el overlay "Pausado para vos".
  }

  function leaveWatch(key: string) {
    const clientId = Number(key.split(":")[1]);
    if (clientId) sendSignal(clientId, "screen-watch", { watching: false });
    setWatchingShares((prev) => {
      if (!prev[key]) return prev;
      const n = { ...prev };
      delete n[key];
      return n;
    });
    setPausedShares((prev) => {
      if (!prev[key]) return prev;
      const n = { ...prev };
      delete n[key];
      return n;
    });
    setWatchingKey((prev) => (prev === key ? null : prev));
  }

  // Aplica el estado del micrófono (voz y llamada directa) en un solo lugar:
  // abierto, mute, ensordecer, forzado por admin o pulsar-para-hablar.
  useEffect(() => {
    // Yell activo manda: se escucha en todos los canales aunque el modo
    // normal sea push-to-talk o estés silenciado con el toggle (salvo forzado/ensordecer).
    const voiceOn = yellActive
      ? !forcedMute && !deafened
      : audioSettings.pttEnabled
        ? pttHeld && !forcedMute && !deafened
        : !muted && !forcedMute && !deafened;
    localStreamRef.current?.getAudioTracks().forEach((track) => { track.enabled = voiceOn; });
    const dmOn = audioSettings.pttEnabled
      ? pttHeld && !dmDeafened
      : !dmMuted && !dmDeafened;
    dmStreamRef.current?.getAudioTracks().forEach((track) => { track.enabled = dmOn; });
  }, [muted, forcedMute, deafened, dmMuted, dmDeafened, pttHeld, yellActive, audioSettings.pttEnabled, joinedVoiceId, dmCall?.callId, micEpoch]);

  // Cerrar Configuración apaga "Grabar tecla": si no, la captura quedaba
  // prendida (el atajo dejaba de andar, incluso en segundo plano) y la
  // próxima tecla en cualquier lado se grababa como atajo (Borrar lo borraba).
  useEffect(() => {
    if (!audioSettingsOpen) {
      setCapturingKey(null);
      stopMicTest();
    }
    // stopMicTest solo usa refs y setters estables.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [audioSettingsOpen]);

  // Atajos de teclado: grabar tecla (en el panel de sonido) + PTT / mute rápido.
  // No actúan mientras se escribe en un campo de texto.
  useEffect(() => {
    function onKeyDown(e: globalThis.KeyboardEvent) {
      if (capturingKey) {
        e.preventDefault();
        if (e.key === "Escape") {
          setCapturingKey(null);
        } else if (e.key === "Backspace" || e.key === "Delete") {
          const field = capturingKey === "mute" ? "muteKey" : capturingKey === "ptt" ? "pttKey" : capturingKey === "yell-toggle" ? "yellToggleKey" : "yellPttKey";
          setAudioSettings((s) => ({ ...s, [field]: "" }));
          setCapturingKey(null);
        } else {
          const combo = comboFromEvent(e);
          if (combo) {
            const field = capturingKey === "mute" ? "muteKey" : capturingKey === "ptt" ? "pttKey" : capturingKey === "yell-toggle" ? "yellToggleKey" : "yellPttKey";
            setAudioSettings((s) => ({ ...s, [field]: combo }));
            setCapturingKey(null);
          }
        }
        return;
      }
      if (e.repeat) return;
      const combo = comboFromEvent(e);
      if (!combo || blockedByTyping(combo, e.target)) return;
      // Con DSlite al frente la tecla la atiende SIEMPRE la ventana, también
      // en escritorio: el hook de Rust no recibe las teclas de nuestra propia
      // ventana enfocada (en la PC de Lucas, con la app al frente, el hook.log
      // no registró ni la tecla que se estaba grabando), y antes acá se
      // salteaban "porque las atiende el hook", así que nadie las tomaba.
      // Si el hook también la ve, hotkeyActionRef descarta el aviso repetido.
      const id = audioSettings.yellToggleKey && combo === audioSettings.yellToggleKey ? "yell-toggle"
        : audioSettings.yellPttKey && combo === audioSettings.yellPttKey ? "yell-ptt"
          : audioSettings.pttEnabled && combo === audioSettings.pttKey ? "ptt"
            : audioSettings.muteKey && combo === audioSettings.muteKey ? "mute"
              : null;
      if (!id) return;
      e.preventDefault();
      hotkeyActionRef.current(id, "pressed");
    }
    function onKeyUp(e: globalThis.KeyboardEvent) {
      const combo = comboFromEvent(e);
      if (audioSettings.pttEnabled && combo === audioSettings.pttKey) hotkeyActionRef.current("ptt", "released");
      if (combo && combo === audioSettings.yellPttKey) hotkeyActionRef.current("yell-ptt", "released");
    }
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
    // toggleMute/toggleDmMute leen estado del render actual (incluidos en deps).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [capturingKey, audioSettings.muteKey, audioSettings.pttKey, audioSettings.pttEnabled, audioSettings.yellToggleKey, audioSettings.yellPttKey, muted, deafened, forcedMute, dmMuted, dmDeafened]);

  // Acción del atajo global, siempre con el estado del último render: el
  // listener no necesita re-registrarse cuando cambia el muteo.
  hotkeyActionRef.current = (id, state) => {
    // Una misma pulsación puede avisar por dos vías casi a la vez (ventana +
    // hook, o hook + RegisterHotKey). En las teclas que ALTERNAN (silencio,
    // yell fijo) el segundo aviso en <400 ms se descarta para no alternar dos
    // veces. Las de mantener (PTT, yell PTT) no lo necesitan —marcar
    // "apretada" dos veces da lo mismo— y descartar ahí se comía una
    // re-pulsación rápida: soltar y volver a apretar dejaba el micrófono cerrado.
    if (state === "pressed" && (id === "mute" || id === "yell-toggle")) {
      const nowTs = Date.now();
      if (nowTs - (lastHotkeyRef.current.get(id) ?? 0) < 400) return;
      lastHotkeyRef.current.set(id, nowTs);
    }
    // Escribiendo en un campo de la propia app CON FOCO, la tecla es para
    // el texto: no disparar la acción (el hook la deja pasar igual al
    // campo). En un juego u otra app al frente —aunque DSlite quede visible
    // detrás con el campo retenido— el foco lo tiene la otra app y la
    // acción sí se dispara, igual que en Discord.
    if (state === "pressed" && document.visibilityState === "visible" && document.hasFocus()) {
      const combo = id === "mute" ? audioSettings.muteKey
        : id === "ptt" ? audioSettings.pttKey
          : id === "yell-toggle" ? audioSettings.yellToggleKey
            : audioSettings.yellPttKey;
      if (blockedByTyping(combo, document.activeElement)) return;
    }
    if (id === "mute" && state === "pressed") {
      if (dmCallRef.current) toggleDmMute();
      else if (joinedVoiceRef.current) toggleMute();
    } else if (id === "ptt") {
      setPttHeld(state === "pressed");
    } else if (id === "yell-toggle" && state === "pressed" && joinedVoiceRef.current) {
      setYellToggleOn((v) => !v);
    } else if (id === "yell-ptt" && (state !== "pressed" || joinedVoiceRef.current)) {
      setYellHeld(state === "pressed");
    }
  };

  // Atajos globales del sistema (solo app de escritorio): funcionan con la
  // ventana oculta en la bandeja o minimizada. Se (re)registran SOLO cuando
  // cambian las teclas configuradas (o al grabar una nueva): antes este
  // efecto dependía del estado de muteo y cada toggle desregistraba y
  // re-registraba todo, con carreras que dejaban los atajos muertos en
  // segundo plano. Al grabar una tecla nueva se desregistra temporalmente
  // ese slot para capturarla en el front. La tecla de PTT solo se registra
  // si el push-to-talk está activado.
  // Y clave: el hook solo observa mientras estás en una llamada (canal de
  // voz o directa). Fuera de la llamada no hay bindings y no dispara nada.
  // El hook NUNCA suprime la tecla: llega a la app enfocada (escribe/actúa)
  // y además ejecuta la acción acá, como el push-to-talk de Discord. Por
  // eso cualquier tecla sirve, incluso sueltas (Ñ, |, una letra).
  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    (async () => {
      for (let attempt = 0; attempt < 3 && !cancelled; attempt++) {
        try {
          const { invoke } = await import("@tauri-apps/api/core");
          const { listen } = await import("@tauri-apps/api/event");
          const inCall = joinedVoiceId !== null || dmCall !== null;
          const regCombo = (combo: string, enabled = true): string | null => {
            if (!inCall || !enabled || !combo) return null;
            return combo; // el hook de Rust mapea el combo lógico a VK
          };
          const errors = await invoke<string[]>("set_hook_keys", {
            muteKey: capturingKey === "mute" ? null : regCombo(audioSettings.muteKey),
            pttKey: capturingKey === "ptt" ? null : regCombo(audioSettings.pttKey, audioSettings.pttEnabled),
            yellToggleKey: capturingKey === "yell-toggle" ? null : regCombo(audioSettings.yellToggleKey),
            yellPttKey: capturingKey === "yell-ptt" ? null : regCombo(audioSettings.yellPttKey),
          });
          if (cancelled) return;
          if (attempt === 0 && errors && errors.length > 0) {
            console.warn("[hotkeys] atajos que no se pudieron registrar:", errors);
            pushToast({
              title: "Atajo de teclado",
              text: `No se pudo registrar globalmente: ${errors.join(" · ")}. Revisá que otra app no esté usando esa combinación.`,
              durationMs: 12000,
            });
          }
          // Respaldo por RegisterHotKey SOLO para combos con Ctrl/Alt/F
          // (mismo evento "hotkey"; el handler deduplica si disparan las
          // dos vías). Si el hook fallara en esta PC, el muteo en segundo
          // plano sigue funcionando para esas combinaciones.
          const regGlobal = (combo: string, enabled = true): string | null =>
            !inCall || !enabled || !combo || !isGlobalCombo(combo) ? null : toAccelerator(combo);
          try {
            await invoke("set_hotkeys", {
              muteKey: capturingKey === "mute" ? null : regGlobal(audioSettings.muteKey),
              pttKey: capturingKey === "ptt" ? null : regGlobal(audioSettings.pttKey, audioSettings.pttEnabled),
              yellToggleKey: capturingKey === "yell-toggle" ? null : regGlobal(audioSettings.yellToggleKey),
              yellPttKey: capturingKey === "yell-ptt" ? null : regGlobal(audioSettings.yellPttKey),
            });
          } catch {
            // El respaldo es opcional: el hook es la vía principal.
          }
          if (cancelled) return;
          unlisten = await listen<{ id: string; state: string }>("hotkey", (e) => {
            hotkeyActionRef.current(e.payload.id, e.payload.state);
          });
          if (cancelled) {
            unlisten?.();
            return;
          }
          break;
        } catch (err) {
          if (attempt < 2 && !cancelled) {
            await new Promise((r) => setTimeout(r, 1500));
            continue;
          }
          // Sin registro global: queda el handler local (solo con la app en primer plano).
          console.warn("[hotkeys] no se pudieron registrar los atajos globales", err);
        }
      }
    })();
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [audioSettings.muteKey, audioSettings.pttKey, audioSettings.pttEnabled, audioSettings.yellToggleKey, audioSettings.yellPttKey, capturingKey, joinedVoiceId, dmCall?.callId]);

  // Estado del hook de teclado (diagnóstico visible en Sonido): lectura
  // inicial del último estado + eventos en vivo desde Rust.
  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    (async () => {
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        const { listen } = await import("@tauri-apps/api/event");
        const initial = await invoke<string>("get_hook_status");
        if (!cancelled && initial) {
          setHookStatus(initial);
          if (initial.startsWith("FALLÓ")) {
            pushToast({ title: "Teclado global", text: initial, durationMs: 15000 });
          }
        }
        unlisten = await listen<{ status: string }>("hook_status", (e) => {
          setHookStatus(e.payload.status);
        });
        if (cancelled) unlisten?.();
      } catch {
        // Sin Tauri o sin el comando: el texto queda vacío y no se muestra.
      }
    })();
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  // Icono de la bandeja segun el estado del microfono (solo escritorio):
  // normal / muteado (microfono con barra roja) / ensordecido (bocina con barra).
  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    const trayState = deafened || dmDeafened ? "deafened" : muted || dmMuted || forcedMute ? "muted" : "normal";
    import("@tauri-apps/api/core")
      .then(({ invoke }) => invoke("set_tray_state", { state: trayState }))
      .catch(() => undefined);
  }, [muted, deafened, forcedMute, dmMuted, dmDeafened]);

  // Nivel de audio en vivo: marca quién está hablando (propio y remotos).
  useEffect(() => {
    if (joinedVoiceId === null && !dmCall) return;
    const id = setInterval(() => {
      const ctx = audioCtxRef.current;
      if (ctx?.state === "suspended") void ctx.resume().catch(() => undefined);
      const now = Date.now();
      const next: Record<string, boolean> = {};
      let ownLevelNow = "silent";
      // Los demás: nivel de lo que llega (ya filtrado por el gate de cada uno).
      analysersRef.current.forEach((analyser, key) => {
        if (key === "me" || key === "me-dm") return;
        const data = new Float32Array(analyser.fftSize);
        analyser.getFloatTimeDomainData(data);
        let sum = 0;
        for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
        if (Math.sqrt(sum / data.length) > REMOTE_VOICE_RMS) lastSpokeRef.current.set(key, now);
        // Sostén de 350 ms: el anillo no parpadea entre sílabas.
        next[key] = now - (lastSpokeRef.current.get(key) ?? 0) < 350;
      });
      // Yo: lo informa el gate del micrófono (voz = sobre el umbral; "ruido"
      // = cerca del umbral sin llegar). Sin AudioWorklet, el analizador.
      for (const key of ["me", "me-dm"]) {
        const rep = micReportRef.current.get(key);
        let voice = false;
        let soft = false;
        if (rep && now - rep.at < 400) {
          voice = rep.voice;
          soft = !voice && rep.db > rep.thresholdDb - 5;
        } else if (analysersRef.current.has(key)) {
          const analyser = analysersRef.current.get(key)!;
          const data = new Float32Array(analyser.fftSize);
          analyser.getFloatTimeDomainData(data);
          let sum = 0;
          for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
          const db = 10 * Math.log10(sum / data.length + 1e-12);
          if (db > -45) lastSpokeRef.current.set(key, now);
          voice = now - (lastSpokeRef.current.get(key) ?? 0) < 500;
          soft = !voice && db > -53;
        } else {
          continue;
        }
        if (audioSettings.micGain <= 0) { voice = false; soft = false; }
        next[key] = voice;
        const lvl = voice ? "loud" : soft ? "soft" : "silent";
        if (lvl === "loud" || ownLevelNow === "silent") ownLevelNow = lvl;
        else if (lvl === "soft" && ownLevelNow !== "loud") ownLevelNow = "soft";
      }
      setSpeaking((prev) => {
        const keys = Object.keys(next);
        const same = keys.length === Object.keys(prev).length && keys.every((k) => prev[k] === next[k]);
        return same ? prev : next;
      });
      // Avisar al servidor mi nivel (voz / ruido / silencio) cuando cambia:
      // el anillo y la etiqueta "ruido" se ven igual para todos.
      const ownNow = ownLevelNow !== "silent";
      if (ownLevelNow !== ownLevelSentRef.current || ownNow !== ownSpeakingSentRef.current) {
        ownLevelSentRef.current = ownLevelNow;
        ownSpeakingSentRef.current = ownNow;
        setOwnLevel(ownLevelNow);
        const joined = joinedVoiceRef.current;
        if (joined) {
          sendWs("SPEAKING", { server_id: joined.serverId, channel_id: joined.channelId, speaking: ownNow, level: ownLevelNow });
        }
      }
      // Ruido constante propio sin llegar a voz: avisar (máx. 1/min).
      if (ownLevelNow === "soft") {
        if (!softSinceRef.current) softSinceRef.current = now;
        else if (now - softSinceRef.current > 4000 && now - lastNoiseToastRef.current > 60000) {
          lastNoiseToastRef.current = now;
          pushToast({
            title: "Ruido de fondo",
            text: "Tu micrófono está mandando ruido constante. Bajá la sensibilidad en Configuración → Sonido o alejalo de la fuente de ruido.",
            durationMs: 10000,
          });
        }
      } else {
        softSinceRef.current = 0;
      }
    }, 160);
    return () => clearInterval(id);
  }, [joinedVoiceId, dmCall?.callId, audioSettings.micGain]);

  // Sin respuesta después de 30 s: corto la llamada que esté sonando.
  useEffect(() => {
    if (!dmCall || (dmCall.phase !== "ringing-out" && dmCall.phase !== "ringing-in")) return;
    const phase = dmCall.phase;
    const id = setTimeout(() => {
      endDmCall(phase === "ringing-out" ? "no-answer" : "declined");
      pushToast({ title: "Llamada sin respuesta", text: `Nadie atendió la llamada${phase === "ringing-in" ? " entrante" : ""}.` });
    }, 30000);
    return () => clearTimeout(id);
    // Solo al cambiar de fase/llamada, no en cada render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dmCall?.callId, dmCall?.phase]);

  // Limpieza de "escribiendo…" vencidos.
  useEffect(() => {
    const id = setInterval(() => {
      setTypingUsers((prev) => {
        const now = Date.now();
        const next = prev.filter((u) => u.until > now);
        return next.length === prev.length ? prev : next;
      });
    }, 700);
    return () => clearInterval(id);
  }, []);

  // Al desmontar (logout), apagamos micrófono y conexiones.
  useEffect(() => () => {
    peersRef.current.forEach((pc) => pc.close());
    localStreamRef.current?.getTracks().forEach((track) => track.stop());
  }, []);

  // ── Carga inicial: mis servidores ──────────────────────────────────────────
  useEffect(() => {
    reloadServers().catch(handleError);
    // Solo al montar (user no cambia durante la sesión).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    loadFriends();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (selectedServerId) void loadServerExtras(selectedServerId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedServerId]);

  // Link de invitación (?invite=CÓDIGO): mostrar el servidor para confirmar.
  useEffect(() => {
    const code = new URLSearchParams(window.location.search).get("invite");
    if (!code) return;
    api
      .inviteInfo(code)
      .then((info) => setInviteJoin({ code, server: info.server }))
      .catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!ctxMenu) return;
    const fn = (e: globalThis.KeyboardEvent) => { if (e.key === "Escape") setCtxMenu(null); };
    window.addEventListener("keydown", fn);
    return () => window.removeEventListener("keydown", fn);
  }, [ctxMenu]);

  // ── Al cambiar de servidor: canales + miembros ────────────────────────────
  useEffect(() => {
    // La voz pertenece al servidor anterior: salgo y limpio la presencia.
    if (joinedVoiceRef.current && joinedVoiceRef.current.serverId !== selectedServerId) leaveVoice();
    setVoiceUsers([]);
    // Quién ya está en voz acá (si el socket todavía no abrió, lo pide READY).
    if (selectedServerId !== null) sendWs("VOICE_ROSTER", { server_id: selectedServerId });
    if (selectedServerId === null) {
      setChannels([]);
      setMembers([]);
      setSelectedChannelId(null);
      setMessages([]);
      return;
    }
    setLoadingChannels(true);
    reloadChannelsAndMembers(selectedServerId)
      .catch(handleError)
      .finally(() => setLoadingChannels(false));
  }, [selectedServerId, reloadChannelsAndMembers, handleError]);

  // ── Al cambiar de canal: historial ─────────────────────────────────────────
  useEffect(() => {
    if (selectedChannelId === null || currentChannel?.type === "voice") {
      setMessages([]);
      setHasOlder(false);
      return;
    }
    setUnread((prev) => {
      if (!(selectedChannelId in prev)) return prev;
      const next = { ...prev };
      delete next[selectedChannelId];
      return next;
    });
    setLoadingMessages(true);
    forceScrollRef.current = true;
    api.listMessages(selectedChannelId)
      .then((rows) => { setMessages(rows); setHasOlder(rows.length === 50); })
      .catch(handleError)
      .finally(() => setLoadingMessages(false));
    // currentChannel?.type se deriva de selectedChannelId; alcanza con el id.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedChannelId]);

  // ── Scroll: siempre al final si estoy cerca del final (o cambio de canal) ─
  useEffect(() => {
    const el = messagesRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 160;
    if (forceScrollRef.current || nearBottom) el.scrollTop = el.scrollHeight;
    forceScrollRef.current = false;
  }, [messages]);

  // ── WebSocket: tiempo real + reconexión con backoff y watchdog ─────────────
  useEffect(() => {
    const token = getToken();
    if (!token) return;
    let ws: WebSocket | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let watchdog: ReturnType<typeof setInterval> | undefined;
    let closed = false;
    let attempt = 0;
    let lastMsgAt = Date.now();

    // Backoff exponencial con jitter (1s → 30s): al caer el servidor o
    // cambiar de red no martillamos cada 2s; al conectar (READY) se resetea.
    function scheduleRetry() {
      if (closed || retry) return;
      const base = Math.min(1000 * 2 ** attempt, 30000);
      attempt += 1;
      const delay = Math.round(base / 2 + Math.random() * (base / 2));
      retry = setTimeout(() => {
        retry = undefined;
        connect();
      }, delay);
    }

    const upsertMessage = (m: Message) =>
      setMessages((prev) => {
        if (prev.some((p) => p.id === m.id)) return prev.map((p) => (p.id === m.id ? m : p));
        return m.channel_id === selectedChannelIdRef.current ? [...prev, m] : prev;
      });

    function connect() {
      if (closed) return;
      // Token vencido (7 días): reintentar para siempre solo parpadea el
      // badge "sin conexión". Cortamos y volvemos al login.
      let exp: number | undefined;
      try {
        exp = (JSON.parse(atob(token!.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))) as { exp?: number }).exp;
      } catch { /* token opaco: probamos igual */ }
      if (exp && exp * 1000 < Date.now()) {
        onLogout();
        return;
      }
      setWsStatus("connecting");
      ws = new WebSocket(websocketUrl(token!));
      wsRef.current = ws;
      ws.onmessage = (e) => {
        lastMsgAt = Date.now();
        const evt = JSON.parse(String(e.data)) as { type: string; data: unknown };
        const data = evt.data;
        switch (evt.type) {
          case "PING":
          case "PONG":
            break; // señal de vida para el watchdog (lastMsgAt ya se actualizó)
          case "READY": {
            attempt = 0;
            setWsStatus("connected");
            myClientIdRef.current = (data as { client_id: number }).client_id;
            // Foto de quién está en voz en el servidor abierto: sin esto, al
            // entrar o reconectar las salas se ven vacías hasta que alguien se mueve.
            if (selectedServerIdRef.current !== null) {
              sendWs("VOICE_ROSTER", { server_id: selectedServerIdRef.current });
            }
            // Si me reconecto estando en un canal de voz, el socket anterior
            // murió: cierro los peers viejos y re-entro (VOICE_PEERS reinicia
            // las conexiones como cuando me uní por primera vez).
            const joined = joinedVoiceRef.current;
            if (joined) {
              closeAllPeers();
              sendWs("VOICE_JOIN", { server_id: joined.serverId, channel_id: joined.channelId });
            }
            break;
          }
          case "MESSAGE_CREATE": {
            const m = data as Message;
            upsertMessage(m);
            if (m.channel_id !== selectedChannelIdRef.current && m.author_id !== user.id) {
              setUnread((prev) => ({ ...prev, [m.channel_id]: (prev[m.channel_id] ?? 0) + 1 }));
              if (m.mentions?.includes(user.id)) {
                pushToast({
                  title: "Te mencionaron",
                  text: `${m.author?.display_name ?? "Alguien"} te mencionó en un mensaje.`,
                  durationMs: 10000,
                  actionLabel: "Ir",
                  onAction: () => {
                    setHomeOpen(false);
                    setSelectedChannelId(m.channel_id);
                  },
                });
              }
            }
            break;
          }
          case "MESSAGE_UPDATE": {
            const m = data as Message;
            setMessages((prev) => prev.map((p) => (p.id === m.id ? m : p)));
            break;
          }
          case "MESSAGE_DELETE": {
            const d = data as { id: number; channel_id: number };
            setMessages((prev) => prev.filter((p) => p.id !== d.id));
            break;
          }
          case "CHANNEL_CREATE": {
            const ch = data as Channel;
            setChannelServer((prev) => ({ ...prev, [ch.id]: ch.server_id }));
            if (ch.server_id === selectedServerIdRef.current) {
              setChannels((prev) => (prev.some((c) => c.id === ch.id) ? prev : [...prev, ch]));
            }
            break;
          }
          case "CHANNEL_UPDATE": {
            const ch = data as Channel;
            if (ch.server_id === selectedServerIdRef.current) {
              setChannels((prev) =>
                prev.some((c) => c.id === ch.id)
                  ? prev.map((c) => (c.id === ch.id ? ch : c))
                  : [...prev, ch].sort((a, b) => a.position - b.position || a.id - b.id),
              );
            }
            break;
          }
          case "CHANNEL_DELETE": {
            const d = data as { id: number; server_id: number };
            setChannels((prev) => prev.filter((c) => c.id !== d.id));
            if (selectedChannelIdRef.current === d.id) {
              setSelectedChannelId(null);
              setMessages([]);
            }
            if (joinedVoiceRef.current?.channelId === d.id) leaveVoice();
            setUnread((prev) => {
              if (!(d.id in prev)) return prev;
              const next = { ...prev };
              delete next[d.id];
              return next;
            });
            break;
          }
          case "SERVER_UPDATE": {
            const s = data as Server;
            setServers((prev) => prev.map((sv) => (sv.id === s.id ? { ...sv, name: s.name } : sv)));
            break;
          }
          case "SERVER_MEMBER_ADD": {
            const d = data as { server_id: number; user: User };
            if (d.user.id === user.id) {
              reloadServers()
                .then((rows) => {
                  const s = rows.find((r) => r.id === d.server_id);
                  pushToast({
                    title: "Nueva invitación",
                    text: s ? `Te agregaron al servidor “${s.name}”.` : "Te agregaron a un servidor nuevo.",
                    actionLabel: "Abrir servidor",
                    onAction: () => setSelectedServerId(d.server_id),
                  });
                })
                .catch(handleError);
            }
            else if (d.server_id === selectedServerIdRef.current && selectedServerIdRef.current !== null) {
              api.listMembers(selectedServerIdRef.current).then(setMembers).catch(handleError);
            }
            break;
          }
          // Amistades en vivo: así el contador del logo se actualiza solo.
          case "FRIEND_REQUEST":
          case "FRIEND_ACCEPTED":
          case "FRIEND_REMOVED":
            void loadFriends();
            break;
          case "SERVER_MEMBER_REMOVE": {
            const d = data as { server_id: number; user_id: number };
            if (d.user_id === user.id) {
              reloadServers().then((rows) => {
                if (selectedServerIdRef.current !== null && !rows.some((r) => r.id === selectedServerIdRef.current)) {
                  setSelectedServerId(rows[0]?.id ?? null);
                }
              }).catch(handleError);
            } else if (d.server_id === selectedServerIdRef.current) {
              setMembers((prev) => prev.filter((m) => m.id !== d.user_id));
            }
            break;
          }
          case "DM_CALL": {
            const d = data as { call_id: string; from_user_id: number; from_name?: string; from_avatar_url?: string | null; from_name_color?: string | null };
            if (dmCallRef.current) {
              sendWs("DM_HANGUP", { to_user_id: d.from_user_id, call_id: d.call_id, reason: "busy" });
              break;
            }
            pendingDmOfferRef.current = null;
            pendingDmIceRef.current = [];
            updateDmCall({
              callId: d.call_id,
              peerUserId: d.from_user_id,
              peerName: d.from_name ?? nameOf(d.from_user_id),
              peerAvatar: d.from_avatar_url ?? null,
              peerColor: d.from_name_color ?? null,
              phase: "ringing-in",
            });
            break;
          }
          case "DM_SIGNAL":
            void handleDmSignal(data as DmSignalData);
            break;
          case "DM_ENDED": {
            const d = data as { call_id: string; reason?: string };
            const call = dmCallRef.current;
            if (call && call.callId === d.call_id) {
              cleanupDmCall();
              pushToast({
                title: "Llamada finalizada",
                text:
                  d.reason === "declined" ? `${call.peerName} rechazó la llamada.`
                  : d.reason === "busy" ? `${call.peerName} está en otra llamada.`
                  : d.reason === "no-answer" ? `Sin respuesta de ${call.peerName}.`
                  : `${call.peerName} cortó la llamada.`,
              });
            }
            break;
          }
          case "VOICE_INVITE": {
            const d = data as {
              from_name?: string; server_id: number; server_name?: string;
              channel_id: number; channel_name?: string;
            };
            pushToast({
              title: "Invitación a canal de voz",
              text: `${d.from_name ?? "Alguien"} te invita a 🔊 ${d.channel_name ?? "un canal de voz"} (${d.server_name ?? "un servidor"}).`,
              durationMs: 20000,
              actionLabel: "Unirme",
              onAction: () => { void joinVoiceById(d.server_id, d.channel_id); },
            });
            break;
          }
          case "SERVER_MEMBER_UPDATE": {
            const d = data as { server_id: number; user_id: number; role: MemberRole; can_yell?: boolean };
            setMembers((prev) => prev.map((m) => (m.id === d.user_id ? { ...m, role: d.role, ...(d.can_yell !== undefined ? { can_yell: d.can_yell } : {}) } : m)));
            if (d.user_id === user.id && d.server_id === selectedServerIdRef.current) {
              setServers((prev) => prev.map((s) => (s.id === d.server_id ? { ...s, role: d.role } : s)));
              pushToast({
                title: "Tu rol cambió",
                text: `Ahora sos ${ROLE_LABEL[d.role]} en este servidor.`,
                durationMs: 8000,
              });
            }
            break;
          }
          case "VOICE_MOVED": {
            const d = data as { server_id: number; channel_id: number };
            if (joinedVoiceRef.current?.serverId !== d.server_id) break;
            // Me movió un admin: cierro los pares viejos; VOICE_PEERS (que sigue)
            // inicia las conexiones con los del canal nuevo. Mi micrófono sigue.
            stopScreenShare();
            peersRef.current.forEach((pc) => pc.close());
            peersRef.current.clear();
            setRemoteStreams({});
            setRemoteVideos({});
            setRemoteScreenAudio({});
            micAudioSeenRef.current.clear();
            joinedVoiceRef.current = { serverId: d.server_id, channelId: d.channel_id };
            setJoinedVoiceId(d.channel_id);
            break;
          }
          case "VOICE_FORCE_MUTE": {
            const d = data as { muted: boolean };
            if (d.muted) {
              setMuted(true);
              setForcedMute(true);
              pushToast({ title: "Micrófono silenciado", text: "Un administrador te silenció en este canal. Solo él puede reactivarte." });
            } else {
              setForcedMute(false);
              pushToast({ title: "Micrófono desbloqueado", text: "Ya podés activar tu micrófono cuando quieras.", durationMs: 6000 });
            }
            break;
          }
          case "VOICE_MUTE_STATE": {
            const d = data as { user_id: number; client_id: number; muted: boolean };
            setMutedPeers((prev) => ({ ...prev, [peerKey(d.user_id, d.client_id)]: d.muted }));
            break;
          }
          case "YELL_PEERS": {
            const d = data as { server_id: number; peers: { user_id: number; client_id: number }[] };
            if (d.server_id !== joinedVoiceRef.current?.serverId) break;
            // Soy quien grita: inicio conexión con los de otros canales
            // (los del mío ya están: createPeerConnection devuelve el existente).
            d.peers.forEach((p) => {
              if (p.client_id !== myClientIdRef.current && p.user_id !== user.id) {
                createPeerConnection(p.user_id, p.client_id, true);
              }
            });
            break;
          }
          case "YELL_PEER_JOINED": {
            const d = data as { user_id: number; client_id: number; channel_id: number };
            const joined = joinedVoiceRef.current;
            if (!joined || d.user_id === user.id) break;
            if (d.channel_id !== joined.channelId) createPeerConnection(d.user_id, d.client_id, true);
            break;
          }
          case "YELL_STATE": {
            const d = data as { user_id: number; client_id: number; yelling: boolean };
            setYellUsers((prev) => ({ ...prev, [peerKey(d.user_id, d.client_id)]: d.yelling }));
            break;
          }
          case "YELL_ERROR": {
            const d = data as { message: string };
            yellActiveRef.current = false;
            setYellActive(false);
            setYellToggleOn(false);
            setYellHeld(false);
            pushToast({ title: "Yell no disponible", text: d.message, durationMs: 8000 });
            break;
          }
          case "VOICE_PEERS": {
            const d = data as { server_id: number; channel_id: number; peers: { user_id: number; client_id: number; muted?: boolean; deafened?: boolean }[] };
            if (d.server_id !== selectedServerIdRef.current || !joinedVoiceRef.current) break;
            setVoiceUsers((prev) => [
              ...prev.filter((v) => v.channel_id !== d.channel_id),
              ...d.peers.map((p) => ({ user_id: p.user_id, client_id: p.client_id, channel_id: d.channel_id })),
            ]);
            setPeerSelf((prev) => {
              const next = { ...prev };
              for (const p of d.peers) next[p.client_id] = { muted: !!p.muted, deafened: !!p.deafened };
              return next;
            });
            // El recién llegado inicia la conexión con cada uno de los presentes
            // (nunca con su propia cuenta desde otra pestaña: se escucharía a sí mismo).
            d.peers.forEach((p) => {
              if (p.client_id !== myClientIdRef.current && p.user_id !== user.id) {
                createPeerConnection(p.user_id, p.client_id, true);
              }
            });
            break;
          }
          case "VOICE_ROSTER": {
            // El hub la arma en el momento: reemplaza la lista entera (los
            // VOICE_STATE que lleguen después ya son posteriores a la foto).
            const d = data as { server_id: number; users: (VoiceUser & { muted?: boolean; deafened?: boolean })[] };
            if (d.server_id !== selectedServerIdRef.current) break;
            setVoiceUsers(d.users.map((u) => ({ user_id: u.user_id, client_id: u.client_id, channel_id: u.channel_id })));
            setPeerSelf(Object.fromEntries(d.users.map((u) => [u.client_id, { muted: !!u.muted, deafened: !!u.deafened }])));
            break;
          }
          case "VOICE_SELF": {
            const d = data as { client_id: number; muted: boolean; deafened: boolean };
            setPeerSelf((prev) => ({ ...prev, [d.client_id]: { muted: !!d.muted, deafened: !!d.deafened } }));
            break;
          }
          case "SPEAKING": {
            const d = data as { user_id: number; client_id: number; speaking: boolean; level?: string };
            const k = peerKey(d.user_id, d.client_id);
            setSpeakingUsers((prev) => ({ ...prev, [k]: d.speaking }));
            const lvl = d.level ?? (d.speaking ? "loud" : "silent");
            setSpeakingLevel((prev) => (prev[k] === lvl ? prev : { ...prev, [k]: lvl }));
            break;
          }
          case "VOICE_STATE": {
            const d = data as { user_id: number; client_id: number; server_id: number; channel_id: number; joined: boolean };
            if (d.server_id !== selectedServerIdRef.current) {
              // Estoy en voz en un servidor pero mirando otro: igual corto la
              // conexión con quien se fue (si no, queda colgada).
              if (!d.joined && joinedVoiceRef.current?.serverId === d.server_id) closePeer(peerKey(d.user_id, d.client_id));
              break;
            }
            if (d.joined) {
              if (d.user_id !== user.id) playTone("join");
              setVoiceUsers((prev) =>
                prev.some((v) => v.client_id === d.client_id)
                  ? prev
                  : [...prev, { user_id: d.user_id, client_id: d.client_id, channel_id: d.channel_id }],
              );
            } else {
              if (d.user_id !== user.id) playTone("leave");
              setVoiceUsers((prev) => prev.filter((v) => v.client_id !== d.client_id));
              setPeerSelf((prev) => {
                if (!(d.client_id in prev)) return prev;
                const next = { ...prev };
                delete next[d.client_id];
                return next;
              });
              closePeer(peerKey(d.user_id, d.client_id));
              setSpeakingUsers((prev) => {
                const k = peerKey(d.user_id, d.client_id);
                if (!(k in prev)) return prev;
                const next = { ...prev };
                delete next[k];
                return next;
              });
            }
            break;
          }
          case "USER_STATUS": {
            const d = data as { user_id: number; status: UserStatus; status_text: string };
            setMembers((prev) => prev.map((m) => (m.id === d.user_id ? { ...m, status: d.status, status_text: d.status_text } : m)));
            setFriends((prev) => prev.map((f) => (f.user.id === d.user_id ? { ...f, online: d.status === "invisible" ? false : f.online, user: { ...f.user, status: d.status, status_text: d.status_text } } : f)));
            break;
          }
          case "USER_PRESENCE": {
            const d = data as { user_id: number; online: boolean; voice: VoiceLocation | null };
            setFriends((prev) => prev.map((f) => (f.user.id === d.user_id ? { ...f, online: d.online, voice: d.voice } : f)));
            break;
          }
          case "DM_MESSAGE": {
            const m = data as DmMessage;
            const peer = dmPeerRef.current;
            const inOpen =
              peer &&
              ((m.from_user_id === peer.id && m.to_user_id === user.id) ||
                (m.from_user_id === user.id && m.to_user_id === peer.id));
            if (inOpen) {
              setDmMessages((prev) => (prev.some((p) => p.id === m.id) ? prev : [...prev, m]));
            } else if (m.from_user_id !== user.id) {
              setDmUnread((prev) => ({ ...prev, [m.from_user_id]: (prev[m.from_user_id] ?? 0) + 1 }));
            }
            break;
          }
          case "DM_MESSAGE_UPDATE": {
            const m = data as DmMessage;
            setDmMessages((prev) => prev.map((p) => (p.id === m.id ? m : p)));
            break;
          }
          case "DM_MESSAGE_DELETE": {
            const d = data as { id: number };
            setDmMessages((prev) => prev.filter((p) => p.id !== d.id));
            break;
          }
          case "ROLE_CREATE":
          case "ROLE_UPDATE": {
            const d = data as { server_id: number; role: Role };
            if (d.server_id === selectedServerIdRef.current) {
              void loadServerExtras(d.server_id);
              api.listMembers(d.server_id).then(setMembers).catch(() => undefined);
            }
            break;
          }
          case "ROLE_DELETE": {
            const d = data as { server_id: number; role_id: number };
            if (d.server_id === selectedServerIdRef.current) {
              void loadServerExtras(d.server_id);
              api.listMembers(d.server_id).then(setMembers).catch(() => undefined);
            }
            break;
          }
          case "SIGNAL": {
            const sd = data as SignalData;
            if (sd.from_user_id !== user.id) void handleSignal(sd);
            break;
          }
          case "TYPING": {
            const d = data as { user_id: number; client_id: number; server_id: number; channel_id: number };
            if (d.server_id !== selectedServerIdRef.current || d.client_id === myClientIdRef.current) break;
            setTypingUsers((prev) => [
              ...prev.filter((u) => u.client_id !== d.client_id),
              { user_id: d.user_id, client_id: d.client_id, channel_id: d.channel_id, until: Date.now() + 3000 },
            ]);
            break;
          }
          case "VOICE_ERROR": {
            const d = data as { message: string; kicked?: boolean };
            setVoiceError(d.message);
            leaveVoice();
            if (d.kicked) {
              pushToast({ title: "Sesión de voz movida", text: "Entraste al canal de voz desde otro dispositivo o pestaña: esta sesión salió del canal." });
            }
            break;
          }
        }
      };
      ws.onclose = () => {
        if (closed) return;
        setWsStatus("disconnected");
        if (wsRef.current === ws) wsRef.current = null;
        scheduleRetry();
      };
      ws.onerror = () => ws?.close();
    }

    // Watchdog: socket zombie (sin mensajes y sin evento close: sleep de la
    // compu, cambio de red, túnel) → forzar cierre para reconectar; al
    // reconectar, READY re-entra solo al canal de voz. Con la pestaña oculta
    // exigimos 120s (los timers se estrangulan en segundo plano).
    watchdog = setInterval(() => {
      if (closed) return;
      const silentFor = Date.now() - lastMsgAt;
      if (ws?.readyState === WebSocket.OPEN) {
        if (silentFor > 45_000 && (document.visibilityState === "visible" || silentFor > 120_000)) {
          ws.close();
        }
      } else if (ws?.readyState !== WebSocket.CONNECTING && !retry) {
        scheduleRetry();
      }
    }, 5000);

    // Al volver la red o la ventana a primer plano, reconectar ya en vez de
    // esperar el próximo intento del backoff.
    const wakeReconnect = () => {
      if (closed) return;
      if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
        if (retry) {
          clearTimeout(retry);
          retry = undefined;
        }
        connect();
      } else if (
        ws.readyState === WebSocket.OPEN &&
        Date.now() - lastMsgAt > 15_000 &&
        document.visibilityState === "visible"
      ) {
        ws.close();
      }
    };
    window.addEventListener("online", wakeReconnect);
    document.addEventListener("visibilitychange", wakeReconnect);

    connect();
    return () => {
      closed = true;
      if (retry) clearTimeout(retry);
      if (watchdog) clearInterval(watchdog);
      window.removeEventListener("online", wakeReconnect);
      document.removeEventListener("visibilitychange", wakeReconnect);
      wsRef.current = null;
      ws?.close();
    };
  }, [user.id, reloadServers, handleError]);

  // ── Acciones ────────────────────────────────────────────────────────────────
  async function submitCreateServer() {
    if (!newServerName.trim() || modalLoading) return;
    setModalLoading(true);
    setModalError(null);
    try {
      const server = await api.createServer(newServerName.trim(), createServerPublic);
      setServers((prev) => [...prev, server]);
      setSelectedServerId(server.id);
      setServerModalOpen(false);
      setNewServerName("");
      setCreateServerPublic(false);
    } catch (err) {
      setModalError(err instanceof ApiError ? err.message : "No se pudo crear el servidor.");
    } finally {
      setModalLoading(false);
    }
  }

  async function submitCreateChannel() {
    if (!selectedServerId || !newChannelName.trim() || modalLoading) return;
    setModalLoading(true);
    setModalError(null);
    try {
      const channel = await api.createChannel(
        selectedServerId, newChannelName.trim(), newChannelType, newChannelTopic.trim(),
        {
          is_private: newChannelPrivate,
          slowmode_seconds: newChannelSlowmode,
          member_ids: newChannelPrivate ? newChannelMembers : undefined,
        },
      );
      // El hub también difunde CHANNEL_CREATE a esta misma sesión: deduplicar por id
      // (el evento WS puede llegar antes que esta respuesta).
      setChannels((prev) => (prev.some((c) => c.id === channel.id) ? prev : [...prev, channel]));
      if (channel.type === "text") setSelectedChannelId(channel.id);
      setChannelModalOpen(false);
      setNewChannelName("");
      setNewChannelTopic("");
      setNewChannelType("text");
    } catch (err) {
      setModalError(err instanceof ApiError ? err.message : "No se pudo crear el canal.");
    } finally {
      setModalLoading(false);
    }
  }

  async function submitInvite() {
    if (!selectedServerId || !inviteUsername.trim()) return;
    setModalLoading(true);
    setModalError(null);
    try {
      await api.inviteMember(selectedServerId, inviteUsername.trim());
      setMembers(await api.listMembers(selectedServerId));
      setInviteModalOpen(false);
      setInviteUsername("");
    } catch (err) {
      setModalError(err instanceof ApiError ? err.message : "No se pudo invitar al usuario.");
    } finally {
      setModalLoading(false);
    }
  }

  async function submitRenameServer() {
    if (!currentServer || !renameServerName.trim()) return;
    setModalLoading(true);
    setModalError(null);
    try {
      const updated = await api.renameServer(currentServer.id, renameServerName.trim(), renameServerPublic);
      setServers((prev) => prev.map((s) => (s.id === updated.id ? { ...s, ...updated } : s)));
      setRenameServerOpen(false);
    } catch (err) {
      setModalError(err instanceof ApiError ? err.message : "No se pudo renombrar el servidor.");
    } finally {
      setModalLoading(false);
    }
  }

  async function submitEditChannel() {
    if (!editChannelTarget || !editChannelName.trim()) return;
    setModalLoading(true);
    setModalError(null);
    try {
      const updated = await api.updateChannel(editChannelTarget.id, editChannelName.trim(), editChannelTopic.trim(), {
        is_private: editChannelPrivate,
        slowmode_seconds: editChannelSlowmode,
        member_ids: editChannelPrivate ? editChannelMembers : undefined,
      });
      setChannels((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
      setEditChannelTarget(null);
    } catch (err) {
      setModalError(err instanceof ApiError ? err.message : "No se pudo editar el canal.");
    } finally {
      setModalLoading(false);
    }
  }

  async function submitProfile() {
    if (!profileName.trim()) return;
    setModalLoading(true);
    setModalError(null);
    try {
      const updated = await api.updateMe(profileName.trim(), profileColor);
      onUserUpdated?.(updated);
      setProfileOpen(false);
    } catch (err) {
      setModalError(err instanceof ApiError ? err.message : "No se pudo guardar tu nombre.");
    } finally {
      setModalLoading(false);
    }
  }

  async function loadDiscover(q: string) {
    setDiscoverLoading(true);
    setModalError(null);
    try {
      setDiscoverResults(await api.discoverServers(q));
    } catch (err) {
      setModalError(err instanceof ApiError ? err.message : "No se pudo buscar servidores.");
    } finally {
      setDiscoverLoading(false);
    }
  }

  async function openDiscover() {
    setDiscoverOpen(true);
    setDiscoverQuery("");
    await loadDiscover("");
  }

  async function joinDiscovered(server: Server) {
    setModalLoading(true);
    setModalError(null);
    try {
      const joined = await api.joinServer(server.id);
      setDiscoverOpen(false);
      await reloadServers();
      setSelectedServerId(joined.id);
      pushToast({ title: "Servidor nuevo", text: `Te uniste a “${joined.name}”. ¡A explorar!`, durationMs: 6000 });
    } catch (err) {
      setModalError(err instanceof ApiError ? err.message : "No te pudiste unir a este servidor.");
    } finally {
      setModalLoading(false);
    }
  }

  // Recorte cuadrado centrado y achicado a 256px (el tamaño de los globos).
  async function imageFileToSquareDataUrl(file: File): Promise<string> {
    const objectUrl = URL.createObjectURL(file);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const i = new Image();
        i.onload = () => resolve(i);
        i.onerror = () => reject(new Error("No se pudo leer la imagen"));
        i.src = objectUrl;
      });
      const side = Math.min(img.naturalWidth, img.naturalHeight);
      const out = Math.min(side, 256);
      const canvas = document.createElement("canvas");
      canvas.width = out;
      canvas.height = out;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Canvas no disponible");
      ctx.drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, out, out);
      return canvas.toDataURL("image/jpeg", 0.85);
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }

  async function handleAvatarFile(file: File) {
    if (!file.type.startsWith("image/")) {
      setModalError("El archivo tiene que ser una imagen.");
      return;
    }
    setModalLoading(true);
    setModalError(null);
    try {
      const updated = await api.uploadAvatar(await imageFileToSquareDataUrl(file));
      onUserUpdated?.(updated);
      pushToast({ title: "Foto de perfil", text: "Tu foto se actualizó.", durationMs: 6000 });
    } catch (err) {
      setModalError(err instanceof ApiError ? err.message : "No se pudo subir la foto.");
    } finally {
      setModalLoading(false);
    }
  }

  async function handleServerIconFile(file: File) {
    if (!currentServer) return;
    if (!file.type.startsWith("image/")) {
      setModalError("El archivo tiene que ser una imagen.");
      return;
    }
    setModalLoading(true);
    setModalError(null);
    try {
      const updated = await api.setServerIcon(currentServer.id, await imageFileToSquareDataUrl(file));
      setServers((prev) => prev.map((s) => (s.id === updated.id ? { ...s, ...updated } : s)));
      pushToast({ title: "Ícono del servidor", text: "El ícono se actualizó para todos los miembros.", durationMs: 6000 });
    } catch (err) {
      setModalError(err instanceof ApiError ? err.message : "No se pudo subir el ícono.");
    } finally {
      setModalLoading(false);
    }
  }

  async function removeServerIcon() {
    if (!currentServer) return;
    setModalLoading(true);
    setModalError(null);
    try {
      const updated = await api.removeServerIcon(currentServer.id);
      setServers((prev) => prev.map((s) => (s.id === updated.id ? { ...s, ...updated } : s)));
    } catch (err) {
      setModalError(err instanceof ApiError ? err.message : "No se pudo quitar el ícono.");
    } finally {
      setModalLoading(false);
    }
  }

  async function removeAvatar() {
    setModalLoading(true);
    setModalError(null);
    try {
      const updated = await api.removeAvatar();
      onUserUpdated?.(updated);
    } catch (err) {
      setModalError(err instanceof ApiError ? err.message : "No se pudo quitar la foto.");
    } finally {
      setModalLoading(false);
    }
  }

  async function toggleMemberRole(m: Member) {
    if (!currentServer) return;
    const newRole = m.role === "admin" ? "member" : "admin";
    try {
      const res = await api.setMemberRole(currentServer.id, m.id, newRole);
      setMembers((prev) => prev.map((x) => (x.id === res.user_id ? { ...x, role: res.role as MemberRole } : x)));
      pushToast({
        title: "Rol actualizado",
        text: `${m.display_name} ahora es ${ROLE_LABEL[res.role as MemberRole]}.`,
        durationMs: 6000,
      });
    } catch (err) {
      handleError(err);
    }
  }

  async function toggleYellGrant(m: Member) {
    if (!currentServer) return;
    try {
      const res = await api.setYellPermission(currentServer.id, m.id, !m.can_yell);
      setMembers((prev) => prev.map((x) => (x.id === res.user_id ? { ...x, can_yell: res.can_yell } : x)));
      pushToast({
        title: "Permiso de yell",
        text: res.can_yell ? `${m.display_name} ya puede usar yell en este servidor.` : `Le quitamos el yell a ${m.display_name}.`,
        durationMs: 6000,
      });
    } catch (err) {
      handleError(err);
    }
  }

  async function toggleUserMute(targetUserId: number, muted: boolean) {
    if (!currentServer) return;
    try {
      await api.setVoiceMute(currentServer.id, targetUserId, muted);
    } catch (err) {
      handleError(err);
    }
  }

  function openMoveModal(v: VoiceUser) {
    const dest = channels.find((c) => c.type === "voice" && c.id !== v.channel_id);
    setMoveTarget({ userId: v.user_id, name: nameOf(v.user_id), fromChannelId: v.channel_id });
    setMoveDestId(dest?.id ?? null);
    setModalError(null);
  }

  async function submitMoveUser() {
    if (!currentServer || !moveTarget || moveDestId === null || modalLoading) return;
    setModalLoading(true);
    setModalError(null);
    try {
      await api.moveVoiceUser(currentServer.id, moveTarget.userId, moveDestId);
      const dest = channels.find((c) => c.id === moveDestId);
      setMoveTarget(null);
      pushToast({
        title: "Usuario movido",
        text: `${moveTarget.name} ahora está en 🔊 ${dest?.name ?? "otro canal"}.`,
        durationMs: 6000,
      });
    } catch (err) {
      setModalError(err instanceof ApiError ? err.message : "No se pudo mover al usuario.");
    } finally {
      setModalLoading(false);
    }
  }

  async function loadFriends() {
    try {
      setFriends(await api.listFriends());
    } catch {
      // Sin conexión al inicio: el panel de Amigos reintenta al abrirse.
    }
  }

  async function sendFriendRequest(userId: number) {
    try {
      const res = await api.sendFriendRequest(userId);
      await loadFriends();
      pushToast({
        title: res.status === "accepted" ? "¡Nueva amistad!" : "Solicitud enviada",
        text: res.status === "accepted" ? `Ahora ${res.user.display_name} es tu amigo.` : `Le enviamos la solicitud a ${res.user.display_name}.`,
        durationMs: 6000,
      });
    } catch (err) {
      handleError(err);
    }
  }

  async function acceptFriendRequest(userId: number) {
    await api.acceptFriendRequest(userId);
    await loadFriends();
  }

  async function removeFriend(userId: number) {
    try {
      await api.removeFriend(userId);
      await loadFriends();
    } catch (err) {
      handleError(err);
    }
  }

  // ── Inicio: mensajes directos, búsqueda, fijados, invites, roles, bans ─────
  async function openDm(peer: User) {
    setHomeOpen(true);
    setDmPeer(peer);
    setRecentDmPeers((prev) => {
      const next = [peer, ...prev.filter((p) => p.id !== peer.id)].slice(0, 20);
      try {
        localStorage.setItem("dslite.recentDmPeers", JSON.stringify(next));
      } catch { /* sin storage */ }
      return next;
    });
    setDmUnread((prev) => {
      if (!prev[peer.id]) return prev;
      const next = { ...prev };
      delete next[peer.id];
      return next;
    });
    try {
      setDmMessages(await api.listDm(peer.id));
    } catch (err) {
      handleError(err);
    }
  }

  async function submitDmSend(e: FormEvent) {
    e.preventDefault();
    const peer = dmPeer;
    const content = dmDraft.trim();
    if (!peer || !content || sendingDm) return;
    setSendingDm(true);
    try {
      const msg = await api.sendDm(peer.id, content, dmReplyTo?.id ?? null);
      setDmMessages((prev) => (prev.some((p) => p.id === msg.id) ? prev : [...prev, msg]));
      setDmDraft("");
      setDmReplyTo(null);
    } catch (err) {
      handleError(err);
    } finally {
      setSendingDm(false);
    }
  }

  async function submitDmEdit(id: number) {
    const content = dmEditDraft.trim();
    if (!content) return;
    try {
      const updated = await api.editDm(id, content);
      setDmMessages((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
      setDmEditId(null);
    } catch (err) {
      handleError(err);
    }
  }

  async function searchFriends() {
    if (!friendSearch.trim()) {
      setFriendResults([]);
      return;
    }
    try {
      setFriendResults(await api.searchUsers(friendSearch.trim()));
    } catch (err) {
      handleError(err);
    }
  }

  // "Silenciar para mí": volumen 0 reversible (guarda el volumen anterior).
  function toggleMuteForMe(userId: number) {
    const cur = userVolumes[userId] ?? 1;
    const readPrev = (): Record<string, number> => {
      try { return JSON.parse(localStorage.getItem("dslite.mutedForMePrev") || "{}") as Record<string, number>; }
      catch { return {}; }
    };
    if (cur === 0) {
      const prev = readPrev()[userId] ?? 1;
      setUserVolumes((p) => ({ ...p, [userId]: prev === 0 ? 1 : prev }));
    } else {
      const prevMap = readPrev();
      prevMap[userId] = cur;
      try { localStorage.setItem("dslite.mutedForMePrev", JSON.stringify(prevMap)); } catch { /* sin storage */ }
      setUserVolumes((p) => ({ ...p, [userId]: 0 }));
    }
  }

  async function loadServerExtras(serverId: number) {
    try { setServerRoles(await api.listRoles(serverId)); } catch { setServerRoles([]); }
    try { setBans(await api.listBans(serverId)); } catch { setBans([]); }
    try { setMyInvites(await api.listInvites(serverId)); } catch { setMyInvites([]); }
  }

  async function createInviteLink() {
    if (!currentServer) return;
    try {
      const maxUses = parseInt(inviteMaxUses, 10);
      const expiryHours = parseFloat(inviteExpiry);
      const inv = await api.createInvite(currentServer.id, {
        max_uses: maxUses > 0 ? maxUses : null,
        expires_in_hours: expiryHours > 0 ? expiryHours : null,
      });
      const link = `${getServerUrl() || window.location.origin}/?invite=${inv.code}`;
      try { await navigator.clipboard.writeText(link); } catch { /* clipboard no disponible */ }
      pushToast({ title: "Invitación creada", text: `Link copiado: ${link}`, durationMs: 12000 });
      void loadServerExtras(currentServer.id);
    } catch (err) {
      handleError(err);
    }
  }

  async function joinWithCode(codeRaw: string) {
    const code = codeRaw.trim().replace(/.*invite=/, "").split(/[/?#\s]/)[0];
    if (!code) return;
    try {
      const srv = await api.joinByInvite(code);
      await reloadServers();
      setSelectedServerId(srv.id);
      setHomeOpen(false);
      setDiscoverOpen(false);
      setDiscoverInviteCode("");
      pushToast({ title: "Servidor", text: `Te uniste a “${srv.name}”. ¡A explorar!`, durationMs: 6000 });
    } catch (err) {
      handleError(err);
    }
  }

  async function togglePinMessage(m: Message) {
    try {
      const updated = await api.setMessagePinned(m.id, !m.pinned_at);
      setMessages((prev) => prev.map((x) => (x.id === updated.id ? updated : x)));
      setPinnedMessages((prev) =>
        prev.some((p) => p.id === updated.id)
          ? updated.pinned_at
            ? prev.map((p) => (p.id === updated.id ? updated : p))
            : prev.filter((p) => p.id !== updated.id)
          : updated.pinned_at
            ? [updated, ...prev]
            : prev,
      );
    } catch (err) {
      handleError(err);
    }
  }

  async function openPinned() {
    if (!selectedChannelId) return;
    try {
      setPinnedMessages(await api.listPinned(selectedChannelId));
      setPinnedOpen(true);
    } catch (err) {
      handleError(err);
    }
  }

  async function submitSearch() {
    if (!currentServer || !searchQuery.trim()) {
      setSearchResults([]);
      return;
    }
    try {
      setSearchResults(await api.searchMessages(currentServer.id, searchQuery.trim()));
      setSearchOpen(true);
    } catch (err) {
      handleError(err);
    }
  }

  async function assignMemberRole(member: Member, value: string) {
    if (!currentServer) return;
    try {
      if (value.startsWith("role:")) {
        await api.setMemberCustomRole(currentServer.id, member.id, Number(value.slice(5)));
      } else if (value === "__none") {
        await api.setMemberCustomRole(currentServer.id, member.id, null);
      } else {
        await api.setMemberRole(currentServer.id, member.id, value as "admin" | "member");
      }
      setMembers(await api.listMembers(currentServer.id));
      setServers(await api.listServers());
    } catch (err) {
      handleError(err);
    }
  }

  async function saveRoleForm() {
    if (!currentServer || !roleName.trim()) return;
    setModalLoading(true);
    setModalError(null);
    try {
      if (editingRoleId) {
        await api.updateRole(currentServer.id, editingRoleId, { name: roleName.trim(), permissions: rolePerms });
      } else {
        await api.createRole(currentServer.id, roleName.trim(), rolePerms);
      }
      setRoleName("");
      setEditingRoleId(null);
      setRolePerms(PERM_DEFAULT_MEMBER);
      await loadServerExtras(currentServer.id);
      setMembers(await api.listMembers(currentServer.id));
    } catch (err) {
      setModalError(err instanceof ApiError ? err.message : "No se pudo guardar el rol.");
    } finally {
      setModalLoading(false);
    }
  }

  function deleteRoleById(role: Role) {
    if (!currentServer) return;
    const srv = currentServer;
    setConfirm({
      title: `¿Borrar el rol ${role.name}?`,
      body: "Los miembros con este rol vuelven a Usuario común.",
      action: async () => {
        await api.deleteRole(srv.id, role.id);
        await loadServerExtras(srv.id);
        setMembers(await api.listMembers(srv.id));
      },
    });
  }

  function openCtxMenu(e: ReactMouseEvent, snap: ContextSnap) {
    e.preventDefault();
    setCtxMenu({
      x: Math.min(e.clientX, window.innerWidth - 250),
      y: Math.min(e.clientY, window.innerHeight - 430),
      snap,
    });
  }

  async function runConfirm() {
    if (!confirm) return;
    setConfirmLoading(true);
    try {
      await confirm.action();
      setConfirm(null);
    } catch (err) {
      handleError(err);
      setConfirm(null);
    } finally {
      setConfirmLoading(false);
    }
  }

  // Contenido con @menciones resaltadas (ids que resolvió el servidor).
  function renderContent(m: Message) {
    const ids = new Set(m.mentions ?? []);
    if (!ids.size || !m.content.includes("@")) return m.content;
    const byName = new Map<string, number>();
    for (const u of members) byName.set(u.username.toLowerCase(), u.id);
    if (m.author) byName.set(m.author.username.toLowerCase(), m.author.id);
    return m.content.split(/(@[A-Za-z0-9_.]+)/g).map((part, i) => {
      if (part === "@everyone") {
        return (
          <span key={i} className="mention">
            {part}
          </span>
        );
      }
      if (part.startsWith("@")) {
        const uid = byName.get(part.slice(1).toLowerCase());
        if (uid !== undefined && ids.has(uid)) {
          return (
            <span key={i} className="mention">
              {part}
            </span>
          );
        }
      }
      return part;
    });
  }

  async function handleSend(e: FormEvent) {
    e.preventDefault();
    const content = draft.trim();
    if (!selectedChannelId || !content || sending) return;
    setSending(true);
    setError(null);
    try {
      const msg = await api.sendMessage(selectedChannelId, content, replyTo?.id ?? null);
      setDraft("");
      setReplyTo(null);
      // El WS también lo va a difundir a esta misma sesión: upsert por id evita duplicar.
      setMessages((prev) => (prev.some((p) => p.id === msg.id) ? prev : [...prev, msg]));
    } catch (err) {
      handleError(err);
    } finally {
      setSending(false);
    }
  }

  function onComposerKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      e.currentTarget.form?.requestSubmit();
    }
  }

  async function submitEdit(messageId: number) {
    const content = editDraft.trim();
    if (!content) return;
    try {
      const updated = await api.editMessage(messageId, content);
      setMessages((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
      setEditingId(null);
    } catch (err) {
      handleError(err);
    }
  }

  async function loadOlder() {
    if (!selectedChannelId || messages.length === 0) return;
    try {
      const rows = await api.listMessages(selectedChannelId, messages[0].id);
      setMessages((prev) => [...rows.filter((r) => !prev.some((p) => p.id === r.id)), ...prev]);
      setHasOlder(rows.length === 50);
    } catch (err) {
      handleError(err);
    }
  }

  const enterSubmits = (fn: () => void) => (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter" && !e.repeat) { e.preventDefault(); fn(); }
  };

  const friendMap: Record<number, FriendEntry> = Object.fromEntries(friends.map((f) => [f.user.id, f]));
  const pendingIncomingCount = friends.filter((f) => f.status === "pending" && f.requested_by !== user.id).length;
  const dmUnreadTotal = Object.values(dmUnread).reduce((sum, n) => sum + n, 0);
  // El logo junta solicitudes de amistad y mensajes directos sin leer (como el lienzo).
  const homeBadgeCount = dmUnreadTotal + pendingIncomingCount;
  const homeBadgeLabel = [
    pendingIncomingCount > 0 ? `${pendingIncomingCount} ${pendingIncomingCount === 1 ? "solicitud" : "solicitudes"}` : "",
    dmUnreadTotal > 0 ? `${dmUnreadTotal} ${dmUnreadTotal === 1 ? "mensaje sin leer" : "mensajes sin leer"}` : "",
  ].filter(Boolean).join(" y ");
  const homeFriendsAccepted = friends.filter((f) => f.status === "accepted");
  const homeFriendsPendingIn = friends.filter((f) => f.status === "pending" && f.requested_by !== user.id);
  const homeFriendsPendingOut = friends.filter((f) => f.status === "pending" && f.requested_by === user.id);
  const dmSidebarEntries: FriendEntry[] = [
    ...homeFriendsAccepted,
    ...recentDmPeers
      .filter((p) => !friendMap[p.id])
      .map((u) => ({ user: u, status: "accepted" as const, requested_by: u.id, online: u.status !== "invisible", voice: null })),
  ];
  const ctxMember = ctxMenu ? members.find((m) => m.id === ctxMenu.snap.id) : undefined;
  const ctxVoice = ctxMenu ? voiceUsers.find((v) => v.user_id === ctxMenu.snap.id) : undefined;
  const ctxFriend = ctxMenu ? friendMap[ctxMenu.snap.id] : undefined;
  const ctxShareKey = ctxVoice
    ? Object.keys(remoteVideos).find((k) => k.startsWith(`${ctxVoice.user_id}:`))
    : undefined;
  const ctxMuted = ctxVoice ? !!mutedPeers[peerKey(ctxVoice.user_id, ctxVoice.client_id)] : false;
  const ctxCanMute = !!ctxMenu && ctxMenu.snap.id !== user.id && canKick && !!ctxVoice &&
    ctxMember?.role !== "owner" && !(currentServer?.role === "admin" && ctxMember?.role === "admin");
  const ctxCanModerate = !!ctxMenu && ctxMenu.snap.id !== user.id && canKick && !!ctxMember && ctxMember.role !== "owner";
  const ctxCanRoles = !!ctxMenu && ctxMenu.snap.id !== user.id && canManageRoles && !!ctxMember && ctxMember.role !== "owner";

  function ctxItem(label: string, onClick: () => void, opts?: { danger?: boolean }) {
    return (
      <button
        type="button"
        role="menuitem"
        className={`ctx-menu__item${opts?.danger ? " ctx-menu__item--danger" : ""}`}
        onClick={() => { setCtxMenu(null); onClick(); }}
      >
        {label}
      </button>
    );
  }

  const wsBadge =
    wsStatus === "connected" ? { tone: "success" as const, text: "● Conectado" }
    : wsStatus === "connecting" ? { tone: "warning" as const, text: "● Conectando…" }
    : { tone: "danger" as const, text: "● Sin conexión" };

  // ── Barra de canales (lienzo Rob Run): menú del servidor, filas y panel ────
  function openNewChannel(kind: "text" | "voice") {
    setModalError(null);
    setNewChannelType(kind);
    setNewChannelPrivate(false);
    setNewChannelSlowmode(0);
    setNewChannelMembers([]);
    setChannelModalOpen(true);
  }

  function askLeaveServer() {
    const srv = currentServer;
    if (!srv) return;
    setRenameServerOpen(false);
    setConfirm({
      title: `¿Abandonar “${srv.name}”?`,
      body: "Dejás de ser miembro y perdés acceso a sus canales y mensajes.",
      action: async () => {
        const remaining = servers.filter((s) => s.id !== srv.id);
        if (joinedVoiceRef.current?.serverId === srv.id) leaveVoice();
        await api.removeMember(srv.id, user.id);
        setServers(remaining);
        setHomeOpen(false);
        if (selectedServerId === srv.id) setSelectedServerId(remaining[0]?.id ?? null);
      },
    });
  }

  function closeServerMenu(returnFocus = true) {
    setServerMenuOpen(false);
    if (returnFocus) serverMenuBtnRef.current?.focus();
  }

  function serverMenuItem(label: string, icon: ReactNode, onClick: () => void, opts?: { danger?: boolean }) {
    return (
      <button
        type="button"
        role="menuitem"
        className={`ctx-menu__item server-menu__item${opts?.danger ? " ctx-menu__item--danger" : ""}`}
        onClick={() => { closeServerMenu(false); onClick(); }}
      >
        {icon}
        <span>{label}</span>
      </button>
    );
  }

  // Flechas/Inicio/Fin recorren el menú; Escape lo cierra y vuelve a la flechita.
  function onServerMenuKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const items = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    let next = -1;
    if (e.key === "Escape" || e.key === "Tab") { e.preventDefault(); closeServerMenu(); return; }
    if (e.key === "ArrowDown") next = at < 0 ? 0 : (at + 1) % items.length;
    else if (e.key === "ArrowUp") next = at <= 0 ? items.length - 1 : at - 1;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = items.length - 1;
    if (next >= 0) { e.preventDefault(); items[next]?.focus(); }
  }

  // El panel de abajo maneja la llamada directa si hay una; si no, la voz del canal.
  const inDmCall = !!dmCall && !joinedVoiceId;
  const panelMicOff = inDmCall ? dmMuted || dmDeafened : muted || deafened || forcedMute;
  const panelDeafened = inDmCall ? dmDeafened : deafened;
  const panelMicLocked = inDmCall ? dmDeafened : deafened || forcedMute;
  const panelToggleMute = inDmCall ? toggleDmMute : toggleMute;
  const panelToggleDeafen = inDmCall ? toggleDmDeafen : toggleDeafen;
  const myStatus: UserStatus = (user.status as UserStatus | undefined) ?? "online";

  function renderChannelRow(ch: Channel) {
    const active = ch.id === selectedChannelId;
    const unreadN = unread[ch.id] ?? 0;
    const inRoom = ch.type === "voice" ? voiceUsers.filter((v) => v.channel_id === ch.id) : [];
    return (
      <li key={ch.id} className="channel-row-wrap">
        <div className="channel-row-line">
          <button
            type="button"
            className={`channel-row${active ? " channel-row--active" : ""}${unreadN > 0 && !active ? " channel-row--unread" : ""}`}
            aria-current={active ? "true" : undefined}
            onClick={() => { setSelectedChannelId(ch.id); setMobileSidebarOpen(false); }}
            onDoubleClick={() => { if (ch.type === "voice") void joinVoice(ch); }}
            title={ch.type === "voice" ? "Doble click para unirte al canal de voz" : undefined}
          >
            <span aria-hidden="true" className="channel-row__icon">{ch.type === "voice" ? <VoiceChannelIcon /> : <HashIcon />}</span>
            <span className="channel-name">{ch.name}</span>
            {ch.is_private && <span className="channel-private" title="Canal privado" aria-label="Canal privado"><LockIcon /></span>}
            {unreadN > 0 && (
              <span className="channel-unread" aria-label={`${unreadN} sin leer`}>
                {unreadN > 99 ? "99+" : unreadN}
              </span>
            )}
            {inRoom.length > 0 && (
              <span className="channel-row__count" aria-label={`${inRoom.length} en la sala`}>{inRoom.length}</span>
            )}
          </button>
          {canManageChannels && (
            <span className="channel-row__tools">
              <button
                type="button"
                className="icon-btn channel-delete"
                title={`Editar canal ${ch.name}`}
                aria-label={`Editar canal ${ch.name}`}
                onClick={() => {
                  setEditChannelTarget(ch);
                  setEditChannelName(ch.name);
                  setEditChannelTopic(ch.topic);
                  setEditChannelPrivate(Boolean(ch.is_private));
                  setEditChannelSlowmode(ch.slowmode_seconds ?? 0);
                  setEditChannelMembers(ch.member_ids ?? []);
                  setModalError(null);
                }}
              >
                <PencilIcon />
              </button>
              <button
                type="button"
                className="icon-btn channel-delete"
                title={`Borrar canal ${ch.name}`}
                aria-label={`Borrar canal ${ch.name}`}
                onClick={() =>
                  setConfirm({
                    title: `¿Borrar #${ch.name}?`,
                    body: "Se eliminan el canal y todos sus mensajes. Esta acción no se puede deshacer.",
                    action: async () => {
                      await api.deleteChannel(ch.id);
                      setChannels((prev) => prev.filter((c) => c.id !== ch.id));
                      if (selectedChannelId === ch.id) { setSelectedChannelId(null); setMessages([]); }
                      if (joinedVoiceId === ch.id) leaveVoice();
                    },
                  })
                }
              >
                <XIcon />
              </button>
            </span>
          )}
        </div>
        {inRoom.length > 0 && (
          <ul className="voice-users" aria-label={`Conectados en ${ch.name}`}>
            {inRoom.map((v) => {
              const member = members.find((m) => m.id === v.user_id);
              const isMe = v.client_id === myClientIdRef.current;
              const key = peerKey(v.user_id, v.client_id);
              const name = member?.display_name ?? member?.username ?? `Usuario ${v.user_id}`;
              const talking = !!speaking[isMe ? "me" : key] || !!speakingUsers[key];
              const noisy = isMe ? ownLevel === "soft" : speakingLevel[key] === "soft";
              const sharing = isMe ? !!screenStream : !!(shareAvail[key] || remoteVideos[key]);
              const selfDeaf = isMe ? deafened : !!peerSelf[v.client_id]?.deafened;
              const byAdmin = !isMe && !!mutedPeers[key];
              const selfMuted = isMe ? muted || forcedMute : byAdmin || !!peerSelf[v.client_id]?.muted;
              const mutedForMe = !isMe && (userVolumes[v.user_id] ?? 1) === 0;
              const yelling = isMe ? yellActive : !!yellUsers[key];
              return (
                <li
                  key={v.client_id}
                  className={`voice-users__row${talking ? " voice-users__row--speaking" : ""}${noisy ? " voice-users__row--noisy" : ""}`}
                  onContextMenu={(e) => openCtxMenu(e, {
                    id: v.user_id,
                    username: member?.username ?? "",
                    display_name: member?.display_name ?? `Usuario ${v.user_id}`,
                    avatar_url: member?.avatar_url,
                    name_color: member?.name_color,
                  })}
                >
                  <span className={`avatar-wrap${talking ? " avatar-wrap--speaking" : ""}`}>
                    <UserAvatar userId={v.user_id} name={name} size="sm" src={member?.avatar_url ?? undefined} />
                  </span>
                  <span className="voice-users__name" style={member?.name_color ? { color: member.name_color } : undefined}>
                    {name}
                  </span>
                  {sharing && (
                    isMe ? (
                      <span className="voice-users__live" title="Estás compartiendo pantalla">VIVO</span>
                    ) : (
                      <button
                        type="button"
                        className="voice-users__live"
                        title={`Ver la pantalla de ${name}`}
                        aria-label={`Ver la pantalla de ${name} (en vivo)`}
                        onClick={() => {
                          requestWatch(key);
                          setSelectedChannelId(v.channel_id);
                        }}
                      >
                        VIVO
                      </button>
                    )
                  )}
                  {yelling && (
                    <span className="voice-users__icon voice-users__icon--yell" role="img" aria-label="Gritando a todo el servidor" title="Gritando (yell) a todo el servidor"><MegaphoneIcon /></span>
                  )}
                  {noisy && (
                    <span className="voice-users__icon voice-users__icon--noise" role="img" aria-label="Ruido de fondo" title="Ruido de fondo"><NoiseIcon /></span>
                  )}
                  {mutedForMe && (
                    <span className="voice-users__icon voice-users__icon--off" role="img" aria-label="Silenciado para vos" title="Silenciado para vos"><SpeakerXIcon /></span>
                  )}
                  {selfDeaf ? (
                    <span className="voice-users__icon voice-users__icon--off" role="img" aria-label="Ensordecido" title="Ensordecido"><HeadphonesIcon off /></span>
                  ) : selfMuted ? (
                    <span className="voice-users__icon voice-users__icon--off" role="img" aria-label={byAdmin ? "Silenciado por un admin" : "Micrófono apagado"} title={byAdmin ? "Silenciado por un admin" : "Micrófono apagado"}><MicLineIcon off /></span>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </li>
    );
  }

  return (
    <div className={`app-shell${membersHidden ? " app-shell--sin-miembros" : ""}`}>
      {/* ── Riel de servidores ─────────────────────────────────────────── */}
      <nav className="server-rail" aria-label="Mis servidores">
        <button
          type="button"
          className={`rail-logo rail-logo--btn${homeOpen ? " rail-logo--active" : ""}`}
          title="Inicio (amigos y mensajes directos)"
          aria-label={`Inicio: amigos y mensajes${homeBadgeLabel ? `, ${homeBadgeLabel}` : ""}`}
          aria-current={homeOpen ? "true" : undefined}
          onClick={() => { setHomeOpen(true); setDmPeer(null); void loadFriends(); }}
        >
          <img src="/logo.png" alt="" />
          {homeBadgeCount > 0 && (
            <span className="rail-unread rail-unread--home" aria-hidden="true">
              {homeBadgeCount > 99 ? "99+" : homeBadgeCount}
            </span>
          )}
        </button>
        <span className="rail-separator" aria-hidden="true" />
        {servers.map((s) => {
          const unreadCount = Object.entries(unread).reduce(
            (sum, [cid, n]) => (channelServer[Number(cid)] === s.id ? sum + n : sum), 0,
          );
          return (
          <button
            key={s.id}
            type="button"
            className={`rail-server${s.id === selectedServerId ? " rail-server--active" : ""}`}
            title={s.name}
            aria-label={`Servidor ${s.name}`}
            aria-current={s.id === selectedServerId ? "true" : undefined}
            onClick={() => { setSelectedServerId(s.id); setHomeOpen(false); }}
          >
            {s.icon_url ? <img className="rail-server__img" src={s.icon_url} alt="" /> : initials(s.name)}
            {unreadCount > 0 && (
              <span className="rail-unread" aria-label={`${unreadCount} sin leer`}>
                {unreadCount > 99 ? "99+" : unreadCount}
              </span>
            )}
          </button>
          );
        })}
        <button
          type="button"
          className="rail-server rail-server--add"
          title="Crear servidor"
          aria-label="Crear servidor"
          onClick={() => { setModalError(null); setServerModalOpen(true); }}
        >
          <PlusIcon />
        </button>
        <button
          type="button"
          className="rail-server rail-server--discover"
          title="Explorar servidores públicos"
          aria-label="Explorar servidores"
          onClick={() => { void openDiscover(); }}
        >
          <CompassIcon />
        </button>
      </nav>

      {/* ── Sidebar: canales + usuario ─────────────────────────────────── */}
      {mobileSidebarOpen && (
        <button
          type="button"
          className="sidebar-backdrop"
          aria-label="Cerrar canales"
          onClick={() => setMobileSidebarOpen(false)}
        />
      )}
      <aside className={`sidebar${mobileSidebarOpen ? " sidebar--open" : ""}`}>
        {homeOpen ? (
          <>
            <div className="sidebar-header">
              <span className="sidebar-title">Mensajes directos</span>
            </div>
            <div className="sidebar-scroll">
              <ul className="dm-list">
                {dmSidebarEntries.map((f) => (
                    <li key={f.user.id}>
                      <button
                        type="button"
                        className={`dm-list__item${dmPeer?.id === f.user.id ? " dm-list__item--active" : ""}`}
                        onClick={() => { void openDm(f.user); setMobileSidebarOpen(false); }}
                      >
                        <span className="avatar-wrap">
                          <UserAvatar userId={f.user.id} name={f.user.display_name} size="sm" src={f.user.avatar_url ?? undefined} />
                          <StatusDot status={f.online ? (f.user.status ?? "online") : "offline"} />
                        </span>
                        <span className="dm-list__info">
                          <span className="dm-list__name" style={f.user.name_color ? { color: f.user.name_color } : undefined}>
                            {f.user.display_name}
                          </span>
                          <span className="dm-list__sub">
                            {f.voice
                              ? `En voz: ${f.voice.channel_name ?? "canal"} · ${f.voice.server_name ?? ""}`
                              : f.online
                                ? f.user.status_text || `@${f.user.username}`
                                : "Desconectado"}
                          </span>
                        </span>
                        {!!dmUnread[f.user.id] && (
                          <span className="rail-unread" aria-label={`${dmUnread[f.user.id]} sin leer`}>
                            {dmUnread[f.user.id] > 99 ? "99+" : dmUnread[f.user.id]}
                          </span>
                        )}
                      </button>
                    </li>
                  ))}
              </ul>
              {dmSidebarEntries.length === 0 && (
                <p className="sidebar-empty">Todavía no tenés amigos.<br />Buscalos en Inicio → Agregar.</p>
              )}
            </div>
          </>
        ) : (
          <>
        <div className="sidebar-header">
          <h2 className="sidebar-title" title={currentServer?.name}>{currentServer?.name ?? "DSlite"}</h2>
          {currentServer && (
            <button
              ref={serverMenuBtnRef}
              type="button"
              className="sidebar-header__menu"
              title="Menú del servidor"
              aria-label="Menú del servidor: invitar, ajustes y abandonar"
              aria-haspopup="menu"
              aria-expanded={serverMenuOpen}
              onClick={() => setServerMenuOpen((v) => !v)}
            >
              <ChevronDownIcon />
            </button>
          )}
          {currentServer && serverMenuOpen && (
            <>
              <div className="ctx-overlay" onMouseDown={() => setServerMenuOpen(false)} />
              <div
                className="server-menu"
                role="menu"
                aria-label={`Menú de ${currentServer.name}`}
                onKeyDown={onServerMenuKeyDown}
              >
                <p className="server-menu__info">
                  {currentServer.role ? ROLE_LABEL[currentServer.role] : "Miembro"} · {currentServer.is_public ? "Servidor público" : "Servidor privado"}
                </p>
                {serverMenuItem("Invitar gente", <UserPlusIcon />, () => { void createInviteLink(); })}
                {canManage && serverMenuItem("Ajustes del servidor", <GearIcon />, () => {
                  setRenameServerName(currentServer.name);
                  setRenameServerPublic(Boolean(currentServer.is_public));
                  setModalError(null);
                  setRenameServerOpen(true);
                  void loadServerExtras(currentServer.id);
                })}
                {canManageChannels && serverMenuItem("Crear canal", <PlusIcon />, () => openNewChannel("text"))}
                {currentServer.role !== "owner" && serverMenuItem("Abandonar servidor", <LeaveIcon />, askLeaveServer, { danger: true })}
              </div>
            </>
          )}
        </div>

        <div className="sidebar-scroll">
          {!currentServer && <p className="sidebar-empty">Todavía no tenés servidores.<br />Creá el primero con el botón +.</p>}
          {currentServer && loadingChannels && <p className="sidebar-empty">Cargando canales…</p>}
          {currentServer && !loadingChannels && channels.length === 0 && (
            <p className="sidebar-empty">Este servidor no tiene canales.</p>
          )}

          {currentServer && !loadingChannels && (["text", "voice"] as const).map((kind) => {
            const list = channels.filter((ch) => ch.type === kind);
            if (list.length === 0 && !canManageChannels) return null;
            const label = kind === "text" ? "Texto" : "Voz";
            return (
              <section key={kind} className="channel-section" aria-label={`Canales de ${label.toLowerCase()}`}>
                <div className="sidebar-section-title">
                  <span>{label}</span>
                  {canManageChannels && (
                    <button
                      type="button"
                      className="icon-btn sidebar-section-title__add"
                      title={kind === "text" ? "Crear canal de texto" : "Crear canal de voz"}
                      aria-label={kind === "text" ? "Crear canal de texto" : "Crear canal de voz"}
                      onClick={() => openNewChannel(kind)}
                    >
                      <PlusIcon />
                    </button>
                  )}
                </div>
                <ul className="channel-list">
                  {list.map(renderChannelRow)}
                </ul>
              </section>
            );
          })}
        </div>
          </>
        )}

        <div className="user-bar user-panel">
          <UserAvatar userId={user.id} name={user.display_name} size="md" src={user.avatar_url ?? undefined} />
          <div className="user-panel__info">
            <span className="user-panel__name" style={user.name_color ? { color: user.name_color } : undefined}>{user.display_name}</span>
            <span className={`user-panel__status user-panel__status--${myStatus}`} title={`@${user.username}`}>
              {user.status_text || STATUS_LABEL[myStatus]}
            </span>
          </div>
          <button
            type="button"
            className={`user-panel__btn${panelMicOff ? " user-panel__btn--off" : ""}`}
            title={panelMicOff ? "Activar micrófono" : "Silenciar micrófono"}
            aria-label="Silenciar micrófono"
            aria-pressed={panelMicOff}
            disabled={panelMicLocked}
            onClick={panelToggleMute}
          >
            <MicLineIcon off={panelMicOff} />
          </button>
          <button
            type="button"
            className={`user-panel__btn${panelDeafened ? " user-panel__btn--off" : ""}`}
            title={panelDeafened ? "Dejar de ensordecer" : "Ensordecer"}
            aria-label="Ensordecer"
            aria-pressed={panelDeafened}
            onClick={panelToggleDeafen}
          >
            <HeadphonesIcon off={panelDeafened} />
          </button>
          <button
            type="button"
            className="user-panel__btn"
            title="Ajustes: perfil, apariencia, audio y sesión"
            aria-label="Ajustes"
            onClick={() => { setAudioSettingsOpen(true); void refreshAudioDevices(); }}
          >
            <SlidersIcon />
          </button>
        </div>
      </aside>

      {/* ── Área principal ─────────────────────────────────────────────── */}
      <main className="main">
        <header className="main-header">
          <button
            type="button"
            className="icon-btn main-menu-btn"
            aria-label="Mostrar u ocultar canales"
            onClick={() => setMobileSidebarOpen((v) => !v)}
          >
            ☰
          </button>
          <div className="main-header__titles">
            <span className="main-header__channel">
              {currentChannel ? (
                <>
                  <span className="channel-row__icon">{currentChannel.type === "voice" ? <SpeakerIcon /> : <HashIcon />}</span>{" "}
                  {currentChannel.name}
                  {currentChannel.is_private && <span className="channel-private" title="Canal privado"><LockIcon /></span>}
                </>
              ) : (
                "DSlite"
              )}
            </span>
            {currentChannel?.topic && <span className="main-header__topic">{currentChannel.topic}</span>}
          </div>
          {!homeOpen && currentChannel?.type === "voice" && (
            <>
              <span className="main-header__meta">
                {focusedShareKey && focusedShareKey !== "me"
                  ? `Mirando la pantalla de ${focusedName}`
                  : `${roomUsers.length} en la sala`}
              </span>
              <span className="main-header__spacer" />
              <button
                type="button"
                className="main-header__btn main-header__members"
                aria-pressed={!membersHidden}
                title={membersHidden ? "Mostrar la lista de miembros" : "Ocultar la lista de miembros"}
                onClick={() => setMembersHidden((v) => !v)}
              >
                <UsersIcon /> Miembros
              </button>
              <button
                type="button"
                className="main-header__btn main-header__btn--icon"
                aria-label="Ayuda de la sala de voz"
                title="Ayuda de la sala de voz"
                aria-expanded={showVoiceHelp}
                onClick={() => setShowVoiceHelp((v) => !v)}
              >
                <HelpIcon />
              </button>
            </>
          )}
          {!homeOpen && currentServer && currentChannel?.type === "text" && (
            <div className="main-search">
              <SearchIcon />
              <input
                className="main-search__input"
                value={searchQuery}
                placeholder="Buscar en el servidor"
                aria-label="Buscar mensajes en el servidor"
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  if (!e.target.value.trim()) setSearchOpen(false);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void submitSearch();
                  }
                  if (e.key === "Escape") setSearchOpen(false);
                }}
              />
              {searchOpen && (
                <div className="search-results" role="listbox" aria-label="Resultados de búsqueda">
                  {searchResults.length === 0 ? (
                    <p className="search-results__empty">Sin resultados para “{searchQuery}”.</p>
                  ) : (
                    searchResults.map((m) => (
                      <button
                        key={m.id}
                        type="button"
                        className="search-results__item"
                        onClick={() => {
                          setHomeOpen(false);
                          setSelectedChannelId(m.channel_id);
                          setHighlightId(m.id);
                          setSearchOpen(false);
                        }}
                      >
                        <strong>{m.author?.display_name ?? "Usuario"}</strong>
                        <span>{m.content.slice(0, 110)}</span>
                        <time>{formatTime(m.created_at)}</time>
                      </button>
                    ))
                  )}
                </div>
              )}
            </div>
          )}
          {!homeOpen && currentChannel?.type === "text" && (
            <button type="button" className="icon-btn" title="Mensajes fijados" aria-label="Ver mensajes fijados" onClick={() => { void openPinned(); }}>
              <PinIcon />
            </button>
          )}
          {wsStatus !== "connected" && <Badge tone={wsBadge.tone}>{wsBadge.text}</Badge>}
        </header>

        {error && (
          <div className="main-alert">
            <Alert tone="danger" title="Algo no salió bien" onDismiss={() => setError(null)}>{error}</Alert>
          </div>
        )}



        {homeOpen ? (
          <div className="home">
            {dmPeer ? (
              <div className="dm-chat">
                <header className="dm-chat__header">
                  <UserAvatar userId={dmPeer.id} name={dmPeer.display_name} size="sm" src={dmPeer.avatar_url ?? undefined} />
                  <strong style={dmPeer.name_color ? { color: dmPeer.name_color } : undefined}>{dmPeer.display_name}</strong>
                  <span className="dm-chat__handle">@{dmPeer.username}</span>
                  <span className="voice-stage__spacer" />
                  <Button
                    type="button" variant="secondary" size="sm"
                    onClick={() => {
                      void startDmCall({
                        id: dmPeer.id, username: dmPeer.username, display_name: dmPeer.display_name,
                        avatar_url: dmPeer.avatar_url, name_color: dmPeer.name_color, role: "member",
                      } as Member);
                    }}
                  >
                    📞 Llamar
                  </Button>
                  <button type="button" className="icon-btn" aria-label="Volver a amigos" title="Volver" onClick={() => setDmPeer(null)}><XIcon /></button>
                </header>
                <div className="dm-chat__messages" ref={dmScrollRef}>
                  {dmMessages.length === 0 && <p className="sidebar-empty">Todavía no hay mensajes con {dmPeer.display_name}. ¡Saludá!</p>}
                  {dmMessages.map((m) => {
                    const own = m.from_user_id === user.id;
                    return (
                      <div key={m.id} className={`dm-msg${own ? " dm-msg--own" : ""}`}>
                        <UserAvatar userId={m.from_user_id} name={m.author?.display_name ?? "?"} size="sm" src={m.author?.avatar_url ?? undefined} />
                        <div className="message__body">
                          <div className="message__head">
                            <span className="message__author" style={m.author?.name_color ? { color: m.author.name_color } : undefined}>
                              {m.author?.display_name ?? "Usuario"}
                            </span>
                            <time className="message__time">{formatTime(m.created_at)}</time>
                            {m.edited_at && <span className="message__edited">(editado)</span>}
                          </div>
                          {m.reply && (
                            <div className="message__reply">
                              <ReplyIcon />
                              <span><strong>{m.reply.author_name ?? "Usuario"}</strong> {m.reply.content.slice(0, 90)}</span>
                            </div>
                          )}
                          {dmEditId === m.id ? (
                            <div className="message__edit">
                              <textarea
                                className="message__edit-input" value={dmEditDraft} rows={2} maxLength={2000} autoFocus
                                aria-label="Editar mensaje directo"
                                onChange={(e) => setDmEditDraft(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void submitDmEdit(m.id); }
                                  if (e.key === "Escape") setDmEditId(null);
                                }}
                              />
                              <div className="message__edit-actions">
                                <Button type="button" size="sm" onClick={() => { void submitDmEdit(m.id); }}>Guardar</Button>
                                <Button type="button" size="sm" variant="ghost" onClick={() => setDmEditId(null)}>Cancelar</Button>
                              </div>
                            </div>
                          ) : (
                            <p className="message__content">{m.content}</p>
                          )}
                          <div className="dm-msg__actions">
                            <button type="button" onClick={() => setDmReplyTo(m)}>Responder</button>
                            {own && (
                              <>
                                <button type="button" onClick={() => { setDmEditId(m.id); setDmEditDraft(m.content); }}>Editar</button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    void api.deleteDm(m.id)
                                      .then(() => setDmMessages((prev) => prev.filter((p) => p.id !== m.id)))
                                      .catch(handleError);
                                  }}
                                >
                                  Borrar
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
                {dmReplyTo && (
                  <div className="composer__reply-bar">
                    <ReplyIcon />
                    <span>Respondiendo a <strong>{dmReplyTo.author?.display_name}</strong>: {dmReplyTo.content.slice(0, 80)}</span>
                    <button type="button" className="icon-btn" aria-label="Cancelar respuesta" onClick={() => setDmReplyTo(null)}><XIcon /></button>
                  </div>
                )}
                <form className="composer" onSubmit={submitDmSend}>
                  <label className="sr-only" htmlFor="dm-composer-input">Mensaje para {dmPeer.display_name}</label>
                  <textarea
                    id="dm-composer-input"
                    className="composer__input"
                    value={dmDraft}
                    rows={1}
                    maxLength={2000}
                    placeholder={`Mensaje para ${dmPeer.display_name} (Enter para enviar)`}
                    onChange={(e) => setDmDraft(e.target.value)}
                    onKeyDown={onComposerKeyDown}
                  />
                  {dmDraft.length >= 1800 && <span className="composer__count" aria-hidden="true">{dmDraft.length}/2000</span>}
                  <Button type="submit" loading={sendingDm} disabled={!dmDraft.trim()}>Enviar</Button>
                </form>
              </div>
            ) : (
              <div className="home__friends">
                <h2>Amigos</h2>
                <div className="home__tabs" role="tablist" aria-label="Secciones de amigos">
                  {(
                    [
                      { id: "online", label: "En línea" },
                      { id: "all", label: "Todos" },
                      { id: "pending", label: "Pendientes" },
                      { id: "add", label: "Agregar" },
                    ] as const
                  ).map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      role="tab"
                      aria-selected={homeTab === t.id}
                      className={`home__tab${homeTab === t.id ? " home__tab--active" : ""}`}
                      onClick={() => setHomeTab(t.id)}
                    >
                      {t.label}
                      {t.id === "pending" && pendingIncomingCount > 0 && <span className="rail-unread">{pendingIncomingCount}</span>}
                    </button>
                  ))}
                </div>
                {homeTab === "add" ? (
                  <div className="home__add">
                    <form
                      className="home__add-form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void searchFriends();
                      }}
                    >
                      <input
                        className="home__add-input"
                        value={friendSearch}
                        placeholder="Buscar por username o nombre…"
                        aria-label="Buscar usuario para agregar"
                        onChange={(e) => setFriendSearch(e.target.value)}
                      />
                      <Button type="submit" size="sm">Buscar</Button>
                    </form>
                    <ul className="home__list">
                      {friendResults.map((u) => {
                        const existing = friendMap[u.id];
                        return (
                          <li key={u.id} className="home__row">
                            <span className="avatar-wrap">
                              <UserAvatar userId={u.id} name={u.display_name} size="sm" src={u.avatar_url ?? undefined} />
                              <StatusDot status={u.status} />
                            </span>
                            <span className="home__row-info">
                              <strong style={u.name_color ? { color: u.name_color } : undefined}>{u.display_name}</strong>
                              <span>@{u.username}</span>
                            </span>
                            {existing?.status === "accepted" ? (
                              <span className="home__row-note">Ya son amigos</span>
                            ) : existing?.status === "pending" ? (
                              <span className="home__row-note">Pendiente</span>
                            ) : (
                              <Button type="button" size="sm" variant="secondary" onClick={() => { void sendFriendRequest(u.id); }}>
                                Agregar
                              </Button>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                    {friendSearch.trim() && friendResults.length === 0 && (
                      <p className="sidebar-empty">Sin resultados para “{friendSearch}”.</p>
                    )}
                  </div>
                ) : (
                  <ul className="home__list">
                    {(homeTab === "online"
                      ? homeFriendsAccepted.filter((f) => f.online)
                      : homeTab === "all"
                        ? homeFriendsAccepted
                        : homeFriendsPendingIn
                    ).map((f) => (
                      <li key={f.user.id} className="home__row">
                        <span className="avatar-wrap">
                          <UserAvatar userId={f.user.id} name={f.user.display_name} size="sm" src={f.user.avatar_url ?? undefined} />
                          <StatusDot status={f.online ? (f.user.status ?? "online") : "offline"} />
                        </span>
                        <span className="home__row-info">
                          <strong style={f.user.name_color ? { color: f.user.name_color } : undefined}>{f.user.display_name}</strong>
                          <span>
                            {f.status === "pending"
                              ? `@${f.user.username}`
                              : f.voice
                                ? `En voz: ${f.voice.channel_name ?? "canal"} · ${f.voice.server_name ?? ""}`
                                : f.online
                                  ? f.user.status_text || `@${f.user.username}`
                                  : "Desconectado"}
                          </span>
                        </span>
                        {f.status === "pending" ? (
                          <>
                            <Button type="button" size="sm" onClick={() => { void acceptFriendRequest(f.user.id).catch(handleError); }}>Aceptar</Button>
                            <Button type="button" size="sm" variant="ghost" onClick={() => { void removeFriend(f.user.id); }}>Rechazar</Button>
                          </>
                        ) : (
                          <>
                            <Button type="button" size="sm" variant="secondary" onClick={() => { void openDm(f.user); }}>Mensaje</Button>
                            <Button
                              type="button" size="sm" variant="ghost"
                              onClick={() => {
                                void startDmCall({
                                  id: f.user.id, username: f.user.username, display_name: f.user.display_name,
                                  avatar_url: f.user.avatar_url, name_color: f.user.name_color, role: "member",
                                } as Member);
                              }}
                            >
                              📞
                            </Button>
                          </>
                        )}
                      </li>
                    ))}
                    {homeTab === "pending" &&
                      homeFriendsPendingOut.map((f) => (
                        <li key={`out-${f.user.id}`} className="home__row">
                          <span className="avatar-wrap">
                            <UserAvatar userId={f.user.id} name={f.user.display_name} size="sm" src={f.user.avatar_url ?? undefined} />
                          </span>
                          <span className="home__row-info">
                            <strong>{f.user.display_name}</strong>
                            <span>Esperando que acepte (@{f.user.username})</span>
                          </span>
                          <Button type="button" size="sm" variant="ghost" onClick={() => { void removeFriend(f.user.id); }}>Cancelar</Button>
                        </li>
                      ))}
                  </ul>
                )}
                {homeTab === "online" && homeFriendsAccepted.filter((f) => f.online).length === 0 && (
                  <p className="sidebar-empty">Ningún amigo en línea ahora mismo.</p>
                )}
                {homeTab === "all" && homeFriendsAccepted.length === 0 && (
                  <p className="sidebar-empty">Todavía no tenés amigos. Buscalos en la pestaña Agregar.</p>
                )}
                {homeTab === "pending" && homeFriendsPendingIn.length === 0 && homeFriendsPendingOut.length === 0 && (
                  <p className="sidebar-empty">No tenés solicitudes pendientes.</p>
                )}
              </div>
            )}
          </div>
        ) : !currentServer ? (
          <div className="main-empty">
            <span className="main-empty__emoji" aria-hidden="true">👋</span>
            <h2>Todavía no tenés servidores</h2>
            <p>Creá uno con el botón <strong>+</strong> del riel izquierdo: se crea con un canal <strong>#general</strong> automático.</p>
            <Button type="button" onClick={() => { setModalError(null); setServerModalOpen(true); }}>Crear mi primer servidor</Button>
          </div>
        ) : currentChannel?.type === "voice" ? (
          <div className={`voice-room${stageOn ? " voice-room--stage" : ""}`}>
            <section className="voice-room__floor" aria-label={stageOn ? "Transmisión" : "Participantes"}>
              <span className="voice-room__mark" aria-hidden="true"><span>{currentChannel.name}</span></span>

              {showVoiceHelp && (
                <div className="voice-room__help" id="ayuda-sala-voz">
                  <p className="voice-room__hint">
                    {joinedVoiceId === currentChannel.id
                      ? othersInVoice > 0
                        ? `Estás conectado con ${othersInVoice} usuario${othersInVoice === 1 ? "" : "s"}.`
                        : "Estás conectado — esperando a otros…"
                      : "Unite para hablar con los demás miembros en vivo. Doble click en el canal o el botón de abajo."}
                  </p>
                  <p className="voice-room__note">
                    Audio peer-to-peer (WebRTC) entre los conectados. El navegador va a pedir permiso de micrófono.
                    Tip: doble click en el canal de la lista también te une directo.
                    Compartiendo una <strong>pestaña</strong>, su audio también se escucha; pantalla/ventana no traen audio del sistema.
                    {audioSettings.pttEnabled && (
                      <> Estás en modo <strong>pulsar para hablar</strong> ({audioSettings.pttKey || "sin tecla asignada"}): mantenela para que te escuchen.</>
                    )}
                  </p>
                </div>
              )}

              {voiceError && (
                <Alert tone="danger" title="Voz" onDismiss={() => setVoiceError(null)}>{voiceError}</Alert>
              )}

              {(stageOn || thumbsOn) && (
                <div className={`voice-stage-wrap${stageOn ? " voice-stage-wrap--stage" : ""}`}>
                  {focusedShareKey && (
                    <div className="voice-stage" ref={stageRef}>
                      {focusedStream && (
                        <video
                          className="voice-stage__video"
                          autoPlay
                          muted={focusedShareKey === "me"}
                          playsInline
                          ref={(el) => { if (el && el.srcObject !== focusedStream) el.srcObject = focusedStream; }}
                        />
                      )}
                      <span className="voice-stage__live">
                        <span className="voice-live-dot" aria-hidden="true" />
                        {focusedShareKey === "me"
                          ? `En vivo · ${SCREEN_QUALITY_LABEL[screenQuality] ?? screenQuality}${screenPausedSelf ? " · pausada" : ""}`
                          : "En vivo"}
                      </span>
                      {focusedShareKey !== "me" && pausedShares[focusedShareKey] && (
                        <div className="voice-stage__paused">
                          <PauseIcon />
                          <p className="voice-stage__paused-title">Pausado para vos</p>
                          <p className="voice-stage__paused-text">Mientras está en pausa no se descarga el video; la voz sigue igual.</p>
                          <button type="button" className="voice-btn voice-btn--go" onClick={() => requestWatch(focusedShareKey)}>
                            <PlayIcon /> Reanudar
                          </button>
                        </div>
                      )}
                      <div className="voice-stage__bar">
                        <span className={`avatar-wrap${(speaking[focusedShareKey === "me" ? "me" : focusedShareKey] || !!speakingUsers[focusedShareKey]) ? " avatar-wrap--speaking" : ""}`}>
                          <UserAvatar userId={focusedShareKey === "me" ? user.id : Number(focusedShareKey.split(":")[0])} name={focusedShareKey === "me" ? user.display_name : focusedName} size="sm" src={focusedAvatar ?? undefined} />
                        </span>
                        <strong className="voice-stage__who" style={focusedColor ? { color: focusedColor } : undefined}>{focusedName}</strong>
                        <span className="voice-stage__spacer" />
                        {focusedShareKey === "me" ? (
                          <>
                            <button type="button" className="voice-btn" aria-pressed={screenPausedSelf} onClick={toggleSelfScreenPause}>
                              {screenPausedSelf ? <PlayIcon /> : <PauseIcon />} {screenPausedSelf ? "Reanudar" : "Pausar"}
                            </button>
                            <button type="button" className="voice-btn" onClick={() => { void replaceScreenSource(); }}>
                              <MonitorIcon /> Cambiar pantalla
                            </button>
                            <select
                              className="voice-stage__quality"
                              value={screenQuality}
                              aria-label="Calidad de la transmisión"
                              title="Calidad de la transmisión"
                              onChange={(e) => { void applyScreenQuality(e.target.value); }}
                            >
                              {Object.entries(SCREEN_QUALITY_LABEL).map(([value, label]) => (
                                <option key={value} value={value}>{label}</option>
                              ))}
                            </select>
                          </>
                        ) : (
                          <>
                            {pausedShares[focusedShareKey] ? (
                              <button type="button" className="voice-btn" onClick={() => requestWatch(focusedShareKey)}>
                                <PlayIcon /> Reanudar
                              </button>
                            ) : (
                              <button type="button" className="voice-btn" onClick={() => pauseWatchForMe(focusedShareKey)}>
                                <PauseIcon /> Pausar para mí
                              </button>
                            )}
                            <label className="voice-stage__volume">
                              Volumen
                              <input
                                type="range"
                                min={0} max={100} step={1}
                                value={Math.round((screenVolumes[Number(focusedShareKey.split(":")[0])] ?? 1) * 100)}
                                onChange={(e) => {
                                  const uid = Number(focusedShareKey.split(":")[0]);
                                  setScreenVolumes((prev) => ({ ...prev, [uid]: parseFloat(e.target.value) / 100 }));
                                }}
                              />
                            </label>
                          </>
                        )}
                        <button
                          type="button" className="voice-btn voice-btn--square" title="Pantalla completa" aria-label="Ver en pantalla completa"
                          onClick={() => {
                            const el = stageRef.current;
                            if (!el) return;
                            if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
                            else void el.requestFullscreen().catch(() => undefined);
                          }}
                        >
                          <MaximizeIcon />
                        </button>
                        <button
                          type="button" className="voice-btn voice-btn--leave"
                          onClick={() => {
                            if (focusedShareKey !== "me") leaveWatch(focusedShareKey);
                            else setWatchingKey(null);
                          }}
                        >
                          <XIcon /> {focusedShareKey === "me" ? "Cerrar vista" : "Dejar de mirar"}
                        </button>
                      </div>
                    </div>
                  )}
                  {(screenStream && focusedShareKey !== "me") || visibleRemoteShares.length > 0 ? (
                    <div className="voice-videos" aria-label="Pantallas compartidas">
                      {screenStream && focusedShareKey !== "me" && (
                        <div className={`voice-video-tile${speaking["me"] ? " voice-video-tile--speaking" : ""}`}>
                          <button
                            type="button" className="voice-video-tile__main" title="Ver en grande"
                            onClick={() => setWatchingKey("me")}
                          >
                            <video
                              autoPlay muted playsInline
                              ref={(el) => { if (el && el.srcObject !== screenStream) el.srcObject = screenStream; }}
                            />
                            <span className="voice-video-tile__label">
                              <UserAvatar userId={user.id} name={user.display_name} size="sm" src={user.avatar_url ?? undefined} />
                              <span style={user.name_color ? { color: user.name_color } : undefined}>Tu pantalla (vos)</span>
                            </span>
                          </button>
                        </div>
                      )}
                      {visibleRemoteShares.map(([key, stream]) => {
                        const owner = members.find((m) => m.id === Number(key.split(":")[0]));
                        return (
                          <div key={key} className={`voice-video-tile${(speaking[key] || !!speakingUsers[key]) ? " voice-video-tile--speaking" : ""}`}>
                            <button
                              type="button" className="voice-video-tile__main" title="Ver en grande"
                              onClick={() => {
                                if (!watchingShares[key]) requestWatch(key);
                                else setWatchingKey(key);
                              }}
                            >
                              <video
                                autoPlay playsInline
                                ref={(el) => { if (el && el.srcObject !== stream) el.srcObject = stream; }}
                              />
                              <span className="voice-video-tile__label">
                                <UserAvatar userId={Number(key.split(":")[0])} name={owner?.display_name ?? nameOf(Number(key.split(":")[0]))} size="sm" src={owner?.avatar_url ?? undefined} />
                                <span style={owner?.name_color ? { color: owner.name_color } : undefined}>
                                  {owner?.display_name ?? nameOf(Number(key.split(":")[0]))}
                                </span>
                              </span>
                            </button>
                            <button
                              type="button" className="icon-btn voice-video-tile__hide" title="Dejar de mirar" aria-label={`Dejar de mirar la pantalla de ${nameOf(Number(key.split(":")[0]))}`}
                              onClick={() => leaveWatch(key)}
                            >
                              <XIcon />
                            </button>
                            <button
                              type="button" className="icon-btn voice-video-tile__vol"
                              title={(screenVolumes[Number(key.split(":")[0])] ?? 1) === 0 ? `Escuchar la pantalla de ${nameOf(Number(key.split(":")[0]))}` : `Silenciar la pantalla de ${nameOf(Number(key.split(":")[0]))}`}
                              aria-label={(screenVolumes[Number(key.split(":")[0])] ?? 1) === 0 ? `Escuchar la pantalla de ${nameOf(Number(key.split(":")[0]))}` : `Silenciar la pantalla de ${nameOf(Number(key.split(":")[0]))}`}
                              onClick={() => {
                                const uid = Number(key.split(":")[0]);
                                setScreenVolumes((prev) => ({ ...prev, [uid]: (prev[uid] ?? 1) === 0 ? 1 : 0 }));
                              }}
                            >
                              <SpeakerIcon off={(screenVolumes[Number(key.split(":")[0])] ?? 1) === 0} />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  ) : null}
                </div>
              )}

              {roomUsers.length === 0 ? (
                <p className="voice-room__empty">Todavía no hay nadie en la sala.</p>
              ) : (
                <div className="voice-room__people">
                  <ul className="voice-cards" style={{ "--cols": roomCols } as CSSProperties}>
                    {roomUsers.map((v) => {
                      const member = members.find((m) => m.id === v.user_id);
                      const isMe = v.client_id === myClientIdRef.current;
                      const key = peerKey(v.user_id, v.client_id);
                      const name = member?.display_name ?? member?.username ?? `Usuario ${v.user_id}`;
                      const isSpeaking = speaking[isMe ? "me" : key] || !!speakingUsers[key];
                      // Solo si yo también estoy en este canal tengo conexión con el otro.
                      const link = !isMe && joinedVoiceId === currentChannel.id && v.user_id !== user.id
                        ? peerStatus[key] ?? "new"
                        : null;
                      const linkBad = link === "failed" || link === "disconnected";
                      const linkLabel = linkBad ? "sin conexión" : link === "new" || link === "connecting" ? "conectando…" : null;
                      const peerMuted = !!mutedPeers[key];
                      const isNoisy = !isSpeaking && (isMe ? ownLevel === "soft" : speakingLevel[key] === "soft");
                      const isSharing = !!(shareAvail[key] || remoteVideos[key]);
                      const theirDeaf = isMe ? deafened : !!peerSelf[v.client_id]?.deafened;
                      const micOff = isMe ? muted || deafened || forcedMute : peerMuted || theirDeaf || !!peerSelf[v.client_id]?.muted;
                      const offLabel = theirDeaf ? "Ensordecido" : "Micrófono apagado";
                      const mutedForMe = !isMe && (userVolumes[v.user_id] ?? 1) === 0;
                      const yelling = isMe ? yellActive : !!yellUsers[key];
                      const roleLabel = member?.role === "owner" ? ROLE_LABEL.owner
                        : member?.role === "admin" ? member.role_name ?? ROLE_LABEL.admin
                        : null;
                      return (
                        <li
                          key={v.client_id}
                          className={`voice-card${isSpeaking ? " voice-card--speaking" : ""}${isNoisy ? " voice-card--noisy" : ""}`}
                          onContextMenu={(e) => openCtxMenu(e, {
                            id: v.user_id,
                            username: member?.username ?? "",
                            display_name: member?.display_name ?? `Usuario ${v.user_id}`,
                            avatar_url: member?.avatar_url,
                            name_color: member?.name_color,
                          })}
                        >
                          {(isSharing || isNoisy || yelling) && (
                            <span className="voice-card__flags">
                              {isSharing && (
                                <span className="voice-card__live">
                                  <span className="voice-live-dot" aria-hidden="true" />
                                  {isMe ? (screenPausedSelf ? "Tu pantalla · pausada" : "En vivo · tu pantalla") : "En vivo · comparte pantalla"}
                                </span>
                              )}
                              {isNoisy && <span className="voice-card__noise"><NoiseIcon /> Ruido de fondo</span>}
                              {yelling && <span className="voice-card__yell">Yell</span>}
                            </span>
                          )}
                          {!isMe && (
                            <span className="voice-card__admin">
                              {/* Silenciar solo para mí (0.9.1 de Maxi): a cualquiera, no solo al que hace ruido */}
                              <button
                                type="button"
                                className={`icon-btn${mutedForMe ? " icon-btn--danger" : ""}`}
                                title={mutedForMe ? `Escuchar de nuevo a ${name} (para mí)` : `Silenciar a ${name} solo para mí`}
                                aria-label={mutedForMe ? `Escuchar de nuevo a ${name}` : `Silenciar para mí a ${name}`}
                                aria-pressed={mutedForMe}
                                onClick={() => toggleMuteForMe(v.user_id)}
                              >
                                <SpeakerXIcon />
                              </button>
                              {canKick && member && !(currentServer?.role === "admin" && member.role === "owner") && (
                              <>
                              {!(currentServer?.role === "admin" && member.role === "admin") && (
                                <button
                                  type="button"
                                  className={`icon-btn${peerMuted ? " icon-btn--danger" : ""}`}
                                  title={peerMuted ? `Reactivar el micrófono a ${member.display_name}` : `Silenciar a ${member.display_name}`}
                                  aria-label={peerMuted ? `Reactivar el micrófono a ${member.display_name}` : `Silenciar a ${member.display_name}`}
                                  onClick={() => { void toggleUserMute(v.user_id, !peerMuted); }}
                                >
                                  <MicLineIcon off={peerMuted} />
                                </button>
                              )}
                              <button
                                type="button"
                                className="icon-btn"
                                title={`Mover a ${member.display_name} a otro canal`}
                                aria-label={`Mover a ${member.display_name} a otro canal`}
                                onClick={() => openMoveModal(v)}
                              >
                                <ArrowRightIcon />
                              </button>
                              </>
                              )}
                            </span>
                          )}
                          <span className="voice-card__avatar">
                            <UserAvatar userId={v.user_id} name={member?.display_name ?? `Usuario ${v.user_id}`} size="lg" src={member?.avatar_url ?? undefined} />
                            {micOff && (
                              <span className="voice-card__off" role="img" aria-label={offLabel}>
                                {theirDeaf ? <HeadphonesIcon off /> : <MicLineIcon off />}
                              </span>
                            )}
                          </span>
                          <p className="voice-card__name">
                            <span style={member?.name_color ? { color: member.name_color } : undefined}>{name}</span>
                            {isMe && <span className="voice-card__you"> (vos)</span>}
                            {roleLabel && <span className="voice-card__role">{roleLabel}</span>}
                          </p>
                          {micOff ? (
                            <p className="voice-card__sub">{offLabel}</p>
                          ) : (
                            <span className={`voice-card__meter${isNoisy ? " voice-card__meter--noise" : ""}`} aria-hidden="true">
                              <span style={{ width: isSpeaking ? "72%" : isNoisy ? "28%" : "6%" }} />
                            </span>
                          )}
                          {linkLabel && (
                            <p className={`voice-card__link voice-card__link--${linkBad ? "bad" : "pending"}`}>{linkLabel}</p>
                          )}
                          {isNoisy && !isMe && !mutedForMe && <p className="voice-card__sub">Sonido constante que no parece voz</p>}
                          {mutedForMe && <p className="voice-card__sub">Silenciado para vos</p>}
                          {(isNoisy || mutedForMe) && !isMe && (
                            <button type="button" className="voice-btn voice-card__mute-me" aria-pressed={mutedForMe} onClick={() => toggleMuteForMe(v.user_id)}>
                              <SpeakerXIcon /> {mutedForMe ? "Escuchar de nuevo" : "Silenciar para mí"}
                            </button>
                          )}
                          {!isMe && isSharing && (
                            watchingShares[key] ? (
                              <span className="voice-card__row">
                                <button type="button" className="voice-btn" onClick={() => setWatchingKey(key)}>
                                  <EyeIcon /> Mirando
                                </button>
                                <button
                                  type="button" className="voice-btn voice-btn--square"
                                  title="Dejar de mirar" aria-label={`Dejar de mirar la pantalla de ${name}`}
                                  onClick={() => leaveWatch(key)}
                                >
                                  <XIcon />
                                </button>
                              </span>
                            ) : pausedShares[key] ? (
                              <button type="button" className="voice-btn voice-btn--go" onClick={() => requestWatch(key)}>
                                <PlayIcon /> Reanudar transmisión
                              </button>
                            ) : (
                              <button
                                type="button" className="voice-btn voice-btn--go"
                                aria-label={`Ver la transmisión de ${name}`}
                                onClick={() => requestWatch(key)}
                              >
                                <EyeIcon /> Ver transmisión
                              </button>
                            )
                          )}
                        </li>
                      );
                    })}
                  </ul>
                  {stageOn && <p className="voice-room__tip">Si no mirás, no se descarga el video: solo llega la voz.</p>}
                </div>
              )}
            </section>

            <footer className="voice-dock" aria-label="Controles de voz">
              <div className="voice-dock__status">
                <p className={`voice-dock__state${joinedVoiceId === null ? " voice-dock__state--off" : ""}`}>
                  {joinedVoiceId === null ? "Sin conectar" : "Voz conectada"}
                </p>
                <p className="voice-dock__where">
                  {(channels.find((c) => c.id === joinedVoiceId) ?? currentChannel).name} / {currentServer?.name}
                </p>
              </div>
              <div className="voice-dock__buttons">
                {joinedVoiceId === currentChannel.id ? (
                  <>
                    <button
                      type="button"
                      className={`voice-dock__btn${muted || forcedMute ? " voice-dock__btn--off" : ""}`}
                      aria-label="Silenciar micrófono"
                      aria-pressed={muted || forcedMute}
                      disabled={deafened || forcedMute}
                      title={forcedMute ? "Un admin te silenció el micrófono" : muted ? "Activar el micrófono" : "Silenciar el micrófono"}
                      onClick={toggleMute}
                    >
                      <MicLineIcon off={muted || deafened || forcedMute} />
                      Micrófono
                    </button>
                    <button
                      type="button"
                      className={`voice-dock__btn${deafened ? " voice-dock__btn--off" : ""}`}
                      aria-label="Ensordecer: apagar auriculares"
                      aria-pressed={deafened}
                      title={deafened ? "Volver a escuchar" : "Ensordecer: no escuchás a nadie y se apaga tu micrófono"}
                      onClick={toggleDeafen}
                    >
                      <HeadphonesIcon off={deafened} />
                      Auriculares
                    </button>
                    <button
                      type="button"
                      className={`voice-dock__btn${screenStream ? " voice-dock__btn--on" : ""}`}
                      aria-pressed={!!screenStream}
                      title={screenStream ? "Dejar de compartir la pantalla" : "Compartir una pestaña, ventana o pantalla"}
                      onClick={() => { void toggleScreenShare(); }}
                    >
                      <MonitorIcon />
                      {screenStream ? "Compartiendo" : "Compartir"}
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="voice-dock__btn voice-dock__btn--on"
                    disabled={joiningVoice}
                    title={joinedVoiceId !== null ? "Salir de la otra sala y entrar a esta" : "Entrar a la sala de voz"}
                    onClick={() => { void joinVoice(currentChannel); }}
                  >
                    <JoinIcon />
                    {joiningVoice ? "Entrando…" : joinedVoiceId !== null ? "Cambiarme" : "Unirme"}
                  </button>
                )}
                <button
                  type="button"
                  className="voice-dock__btn"
                  title="Invitar a un usuario a este canal"
                  onClick={() => { setInviteTargetId(null); setModalError(null); setInviteOpen(true); }}
                >
                  <UserPlusIcon />
                  Invitar
                </button>
                {joinedVoiceId === currentChannel.id && (
                  <button
                    type="button"
                    className="voice-dock__btn voice-dock__btn--leave"
                    title="Salir del canal de voz"
                    onClick={() => leaveVoice()}
                  >
                    <LeaveIcon />
                    Salir
                  </button>
                )}
              </div>
              <div className="voice-dock__side">
                <button
                  type="button"
                  className="voice-dock__audio"
                  title="Micrófono, sensibilidad y ruido de fondo"
                  onClick={() => { setAudioSettingsOpen(true); void refreshAudioDevices(); }}
                >
                  <SlidersIcon /> <span className="voice-dock__audio-text">Audio y ruido</span>
                </button>
              </div>
            </footer>
          </div>
        ) : currentChannel ? (
          <>
            <div className="messages" ref={messagesRef} aria-live="polite" aria-label={`Mensajes de ${currentChannel.name}`}>
              {hasOlder && (
                <div className="messages-older">
                  <Button type="button" variant="outline" size="sm" onClick={() => { void loadOlder(); }}>
                    Cargar mensajes anteriores
                  </Button>
                </div>
              )}
              {loadingMessages && <p className="messages-status">Cargando mensajes…</p>}
              {!loadingMessages && messages.length === 0 && (
                <div className="messages-welcome">
                  <span className="messages-welcome__hash" aria-hidden="true">#</span>
                  <h2>¡Bienvenido a #{currentChannel.name}!</h2>
                  <p>Este es el comienzo del canal. Escribí el primer mensaje 👇</p>
                </div>
              )}
              {messages.map((m, idx) => {
                const isOwn = m.author_id === user.id;
                const canDelete = isOwn || canManageMessages;
                const prev = messages[idx - 1];
                const newDay = !prev || prev.created_at.slice(0, 10) !== m.created_at.slice(0, 10);
                const grouped =
                  !!prev &&
                  !newDay &&
                  prev.author_id === m.author_id &&
                  editingId !== m.id &&
                  msgDate(m.created_at).getTime() - msgDate(prev.created_at).getTime() < 5 * 60 * 1000;
                return (
                  <Fragment key={m.id}>
                    {newDay && (
                      <div className="day-separator" role="separator">
                        <span>{formatDay(m.created_at)}</span>
                      </div>
                    )}
                  <article
                    id={`msg-${m.id}`}
                    className={`message${grouped ? " message--grouped" : ""}${highlightId === m.id ? " message--highlight" : ""}`}
                    onContextMenu={(e) => {
                      if (!m.author) return;
                      if ((e.target as HTMLElement).closest(".message__head, .ds-avatar")) {
                        openCtxMenu(e, {
                          id: m.author.id,
                          username: m.author.username,
                          display_name: m.author.display_name,
                          avatar_url: m.author.avatar_url,
                          name_color: m.author.name_color,
                        });
                      }
                    }}
                  >
                    {grouped ? (
                      <span className="message__gutter" aria-hidden="true">
                        <time className="message__time-hover" dateTime={m.created_at}>
                          {formatClock(msgDate(m.created_at))}
                        </time>
                      </span>
                    ) : (
                      <UserAvatar userId={m.author_id} name={m.author?.display_name ?? m.author?.username ?? "?"} size="sm" src={m.author?.avatar_url ?? undefined} />
                    )}
                    <div className="message__body">
                      {!grouped && (
                      <header className="message__head">
                        <span className="message__author" style={m.author?.name_color ? { color: m.author.name_color } : undefined}>{m.author?.display_name ?? "Usuario eliminado"}</span>
                        <time className="message__time" dateTime={m.created_at}>{formatTime(m.created_at)}</time>
                        {m.edited_at && <span className="message__edited">(editado)</span>}
                        {m.pinned_at && (
                          <span className="message__pinned">
                            <PinIcon /> Fijado
                          </span>
                        )}
                      </header>
                      )}

                      {m.reply && (
                        <div className="message__reply">
                          <ReplyIcon />
                          <span>
                            <strong>{m.reply.author_name}</strong> {m.reply.content.slice(0, 90)}
                          </span>
                        </div>
                      )}

                      {editingId === m.id ? (
                        <div className="message__edit">
                          <textarea
                            className="message__edit-input"
                            value={editDraft}
                            rows={2}
                            maxLength={2000}
                            autoFocus
                            aria-label="Editar mensaje"
                            onChange={(e) => setEditDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void submitEdit(m.id); }
                              if (e.key === "Escape") setEditingId(null);
                            }}
                          />
                          <div className="message__edit-actions">
                            <Button type="button" size="sm" onClick={() => { void submitEdit(m.id); }}>Guardar</Button>
                            <Button type="button" size="sm" variant="ghost" onClick={() => setEditingId(null)}>Cancelar</Button>
                          </div>
                        </div>
                      ) : (
                        <p className="message__content">{renderContent(m)}</p>
                      )}

                      {editingId !== m.id && (
                        <div className="message__actions">
                          <Button
                            type="button" variant="ghost" size="sm"
                            onClick={() => setReplyTo(m)}
                          >
                            Responder
                          </Button>
                          {canPin && (
                            <Button
                              type="button" variant="ghost" size="sm"
                              onClick={() => { void togglePinMessage(m); }}
                            >
                              {m.pinned_at ? "Desfijar" : "Fijar"}
                            </Button>
                          )}
                          {isOwn && (
                            <Button
                              type="button" variant="ghost" size="sm"
                              onClick={() => { setEditingId(m.id); setEditDraft(m.content); }}
                            >
                              Editar
                            </Button>
                          )}
                          {canDelete && (
                            <Button
                              type="button" variant="ghost" size="sm"
                              onClick={() =>
                                setConfirm({
                                  title: "¿Borrar este mensaje?",
                                  body: "El mensaje se elimina para todos los miembros del servidor.",
                                  action: async () => {
                                    await api.deleteMessage(m.id);
                                    setMessages((prev) => prev.filter((p) => p.id !== m.id));
                                  },
                                })
                              }
                            >
                              Borrar
                            </Button>
                          )}
                        </div>
                      )}
                    </div>
                  </article>
                  </Fragment>
                );
              })}
            </div>

            {typingNames.length > 0 && (
              <p className="typing-indicator" aria-live="polite">
                {" "}
                {typingNames.length === 1
                  ? `${typingNames[0]} está escribiendo…`
                  : typingNames.length === 2
                    ? `${typingNames[0]} y ${typingNames[1]} están escribiendo…`
                    : `${typingNames[0]} y ${typingNames.length - 1} más están escribiendo…`}
              </p>
            )}

            {replyTo && (
              <div className="composer__reply-bar">
                <ReplyIcon />
                <span>
                  Respondiendo a <strong>{replyTo.author?.display_name ?? "Usuario"}</strong>: {replyTo.content.slice(0, 80)}
                </span>
                <button type="button" className="icon-btn" aria-label="Cancelar respuesta" onClick={() => setReplyTo(null)}><XIcon /></button>
              </div>
            )}
            {currentChannel.slowmode_seconds && currentChannel.slowmode_seconds > 0 ? (
              <p className="composer__slowmode">Modo lento: un mensaje cada {currentChannel.slowmode_seconds}s</p>
            ) : null}
            <form className="composer" onSubmit={handleSend}>
              <label className="sr-only" htmlFor="composer-input">Escribir mensaje en {currentChannel.name}</label>
              <textarea
                id="composer-input"
                className="composer__input"
                value={draft}
                rows={1}
                maxLength={2000}
                disabled={!hasMyPerm(PERMS.SEND_MESSAGES)}
                placeholder={
                  hasMyPerm(PERMS.SEND_MESSAGES)
                    ? `Mensaje en #${currentChannel.name} (Enter para enviar)`
                    : "Sin permiso para enviar mensajes en este servidor"
                }
                onChange={(e) => {
                  setDraft(e.target.value);
                  const now = Date.now();
                  if (
                    e.target.value &&
                    now - lastTypingSentRef.current > 2500 &&
                    selectedServerIdRef.current &&
                    selectedChannelIdRef.current
                  ) {
                    lastTypingSentRef.current = now;
                    sendWs("TYPING", {
                      server_id: selectedServerIdRef.current,
                      channel_id: selectedChannelIdRef.current,
                    });
                  }
                }}
                onKeyDown={onComposerKeyDown}
              />
              {draft.length >= 1800 && (
                <span className="composer__count" aria-hidden="true">{draft.length}/2000</span>
              )}
              <Button type="submit" loading={sending} disabled={!draft.trim() || !hasMyPerm(PERMS.SEND_MESSAGES)}>Enviar</Button>
            </form>
          </>
        ) : (
          <div className="main-empty">
            <span className="main-empty__emoji" aria-hidden="true">👈</span>
            <h2>Elegí un canal</h2>
            <p>Seleccioná un canal de la izquierda para ver sus mensajes.</p>
          </div>
        )}
      </main>

      {/* ── Panel de miembros ──────────────────────────────────────────── */}
      <aside className="members" aria-label="Miembros del servidor">
        <div className="sidebar-section-title members__title">
          <span>Miembros — {members.length}</span>
          {canManageRoles && (
            <Button
              type="button" variant="ghost" size="sm"
              onClick={() => { setModalError(null); setInviteModalOpen(true); }}
            >
              + Invitar
            </Button>
          )}
        </div>
        {currentServer && members.length === 0 && <p className="sidebar-empty">Cargando miembros…</p>}
        <ul className="member-list">
          {[...members]
            .sort((a, b) => {
              const order: Record<MemberRole, number> = { owner: 0, admin: 1, member: 2 };
              return order[a.role] - order[b.role];
            })
            .map((m) => (
              <li key={m.id} className="member-row" onContextMenu={(e) => openCtxMenu(e, m)}>
                <span className="avatar-wrap">
                  <UserAvatar userId={m.id} name={m.display_name} size="sm" src={m.avatar_url ?? undefined} />
                  <StatusDot status={m.status} />
                </span>
                <div className="member-row__info">
                  <span className="member-row__name" style={m.name_color ? { color: m.name_color } : undefined}>
                    {m.display_name}
                    {m.id === user.id && <span className="member-row__you"> (vos)</span>}
                  </span>
                  <span className="member-row__handle">@{m.username}</span>
                  <span
                    className={`member-row__role member-row__role--${m.role}`}
                    style={m.role_color ? { color: m.role_color } : undefined}
                  >
                    {m.role_name ?? ROLE_LABEL[m.role]}
                  </span>
                </div>
                {canManageRoles && m.id !== user.id && m.role !== "owner" && (
                  <button
                    type="button"
                    className={`icon-btn${m.can_yell ? " icon-btn--active" : ""}`}
                    title={m.can_yell ? `Quitar yell a ${m.display_name}` : `Dar permiso de yell a ${m.display_name}`}
                    aria-label={m.can_yell ? `Quitar yell a ${m.display_name}` : `Dar permiso de yell a ${m.display_name}`}
                    aria-pressed={!!m.can_yell}
                    onClick={() => { void toggleYellGrant(m); }}
                  >
                    <MegaphoneIcon />
                  </button>
                )}
                {m.id !== user.id && (
                  <button
                    type="button"
                    className="icon-btn"
                    title={`Llamar a ${m.display_name}`}
                    aria-label={`Llamar a ${m.display_name}`}
                    onClick={() => { void startDmCall(m); }}
                  >
                    <PhoneIcon />
                  </button>
                )}
                {canManageRoles && m.id !== user.id && m.role !== "owner" && (
                  <button
                    type="button"
                    className={`icon-btn${m.role === "admin" ? " icon-btn--active" : ""}`}
                    title={m.role === "admin" ? `Quitar administrador a ${m.display_name}` : `Hacer administrador a ${m.display_name}`}
                    aria-label={m.role === "admin" ? `Quitar administrador a ${m.display_name}` : `Hacer administrador a ${m.display_name}`}
                    aria-pressed={m.role === "admin"}
                    onClick={() => { void toggleMemberRole(m); }}
                  >
                    <ShieldIcon active={m.role === "admin"} />
                  </button>
                )}
                {canKick && m.id !== user.id && (
                  <button
                    type="button"
                    className="icon-btn"
                    title={`Expulsar a ${m.display_name}`}
                    aria-label={`Expulsar a ${m.display_name}`}
                    onClick={() => {
                      if (!currentServer) return;
                      const srv = currentServer;
                      setConfirm({
                        title: `¿Expulsar a ${m.display_name}?`,
                        body: `@${m.username} dejará de ser miembro de ${srv.name}.`,
                        action: async () => {
                          await api.removeMember(srv.id, m.id);
                          setMembers((prev) => prev.filter((p) => p.id !== m.id));
                        },
                      });
                    }}
                  >
                    ✕
                  </button>
                )}
              </li>
            ))}
        </ul>
      </aside>

      {/* Salidas de audio de los demás (WebRTC): siempre montadas, aunque
          esté mirando otro canal, para no cortar la voz al navegar. */}
      <div hidden aria-hidden="true">
        {Object.entries(remoteStreams).map(([key, stream]) => (
          <audio
            key={key}
            autoPlay
            muted={true}
            data-voice-volume="true"
            ref={(el) => {
              if (el && el.srcObject !== stream) el.srcObject = stream;
              applyAudioOutput(el);
            }}
          />
        ))}
        {/* Audio de las pantallas compartidas (stream aparte del micrófono) */}
        {Object.entries(remoteScreenAudio).map(([key, stream]) => (
          <audio
            key={`screen-${key}`}
            autoPlay
            muted={deafened}
            data-voice-volume="true"
            data-screen-owner={key.split(":")[0]}
            ref={(el) => {
              if (el && el.srcObject !== stream) el.srcObject = stream;
              applyAudioOutput(el);
            }}
          />
        ))}
      </div>

      {/* Notificaciones (invitaciones, llamadas, avisos) */}
      <div className="toasts" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className="toast" role="status">
            <div className="toast__body">
              <strong>{t.title}</strong>
              <p>{t.text}</p>
            </div>
            {t.actionLabel && t.onAction && (
              <Button
                type="button" size="sm"
                onClick={() => { t.onAction?.(); dismissToast(t.id); }}
              >
                {t.actionLabel}
              </Button>
            )}
            <button type="button" className="icon-btn" aria-label="Descartar notificación" onClick={() => dismissToast(t.id)}>
              ✕
            </button>
          </div>
        ))}
      </div>

      {/* Panel de llamada directa 1:1 */}
      {dmCall && (
        <div className="dm-call" role="dialog" aria-label="Llamada directa">
          <span className={speaking[`dm:${dmCall.callId}`] || speaking["me-dm"] ? "dm-call__avatar dm-call__avatar--speaking" : "dm-call__avatar"}>
            <UserAvatar userId={dmCall.peerUserId} name={dmCall.peerName} size="lg" src={dmCall.peerAvatar ?? undefined} />
          </span>
          <div className="dm-call__info">
            <strong style={dmCall.peerColor ? { color: dmCall.peerColor } : undefined}>{dmCall.peerName}</strong>
            <span>
              {dmCall.phase === "ringing-out" && "Llamando…"}
              {dmCall.phase === "ringing-in" && "Te está llamando…"}
              {dmCall.phase === "connecting" && "Conectando…"}
              {dmCall.phase === "connected" && "En llamada"}
            </span>
          </div>
          {dmCall.phase === "ringing-in" ? (
            <>
              <Button type="button" onClick={() => { void acceptDmCall(); }}>Aceptar</Button>
              <Button type="button" variant="danger" onClick={() => endDmCall("declined")}>Rechazar</Button>
            </>
          ) : (
            <>
              {dmCall.phase === "connected" && (
                <>
                  <Button type="button" variant={dmMuted ? "danger" : "secondary"} disabled={dmDeafened} onClick={toggleDmMute}>
                    <MicIcon off={dmMuted || dmDeafened} />
                  </Button>
                  <Button type="button" variant={dmDeafened ? "danger" : "secondary"} onClick={toggleDmDeafen}>
                    <SpeakerIcon off={dmDeafened} />
                  </Button>
                </>
              )}
              <Button type="button" variant="danger" onClick={() => endDmCall(dmCall.phase === "ringing-out" ? "cancelled" : "ended")}>
                {dmCall.phase === "ringing-out" ? "Cancelar" : "Colgar"}
              </Button>
            </>
          )}
          <audio
            autoPlay
            muted={true}
            data-voice-volume="true"
            ref={(el) => {
              if (el && dmRemoteStream && el.srcObject !== dmRemoteStream) el.srcObject = dmRemoteStream;
              applyAudioOutput(el);
            }}
          />
        </div>
      )}

      {/* ── Modales ────────────────────────────────────────────────────── */}
      <Modal
        open={serverModalOpen}
        onClose={() => setServerModalOpen(false)}
        title="Crear servidor"
        footer={
          <>
            <Button type="button" variant="ghost" onClick={() => setServerModalOpen(false)}>Cancelar</Button>
            <Button type="button" loading={modalLoading} disabled={!newServerName.trim()} onClick={() => { void submitCreateServer(); }}>
              Crear
            </Button>
          </>
        }
      >
        {modalError && <Alert tone="danger">{modalError}</Alert>}
        <p className="modal-hint">Se crea con un canal <strong>#general</strong> y vos como propietario.</p>
        <Input
          label="Nombre del servidor" requiredMark autoFocus
          value={newServerName}
          onChange={(e) => setNewServerName(e.target.value)}
          onKeyDown={enterSubmits(() => { void submitCreateServer(); })}
          placeholder="Ej.: Mi Comunidad"
        />
        <Checkbox
          label="Servidor público"
          description="Cualquiera puede encontrarlo en Descubrir y unirse sin invitación."
          checked={createServerPublic}
          onChange={(e) => setCreateServerPublic(e.target.checked)}
        />
      </Modal>

      <Modal
        open={channelModalOpen}
        onClose={() => setChannelModalOpen(false)}
        title="Crear canal"
        footer={
          <>
            <Button type="button" variant="ghost" onClick={() => setChannelModalOpen(false)}>Cancelar</Button>
            <Button type="button" loading={modalLoading} disabled={!newChannelName.trim()} onClick={() => { void submitCreateChannel(); }}>
              Crear canal
            </Button>
          </>
        }
      >
        {modalError && <Alert tone="danger">{modalError}</Alert>}
        <Input
          label="Nombre" requiredMark autoFocus
          value={newChannelName}
          onChange={(e) => setNewChannelName(e.target.value)}
          onKeyDown={enterSubmits(() => { void submitCreateChannel(); })}
          placeholder="Ej.: anuncios"
        />
        <Select
          label="Tipo"
          options={[
            { value: "text", label: "# Texto" },
            { value: "voice", label: "🔊 Voz" },
          ]}
          defaultValue="text"
          onChange={(e) => setNewChannelType(e.target.value as "text" | "voice")}
        />
        <Input
          label="Tema (opcional)"
          value={newChannelTopic}
          onChange={(e) => setNewChannelTopic(e.target.value)}
          placeholder="¿De qué se habla acá?"
        />
        <Checkbox
          label="Canal privado"
          description="Solo lo ven las personas elegidas abajo (y el propietario/admins)."
          checked={newChannelPrivate}
          onChange={(e) => setNewChannelPrivate(e.target.checked)}
        />
        {newChannelPrivate && (
          <div className="channel-members-picker" aria-label="Miembros del canal privado">
            {members.map((m) => (
              <label key={m.id} className="channel-members-picker__item">
                <input
                  type="checkbox"
                  checked={newChannelMembers.includes(m.id)}
                  onChange={(e) =>
                    setNewChannelMembers((prev) =>
                      e.target.checked ? [...prev, m.id] : prev.filter((id) => id !== m.id),
                    )
                  }
                />
                <span>{m.display_name}</span>
              </label>
            ))}
          </div>
        )}
        <Select
          label="Modo lento (segundos entre mensajes)"
          options={[
            { value: "0", label: "Sin modo lento" },
            { value: "5", label: "5 segundos" },
            { value: "10", label: "10 segundos" },
            { value: "30", label: "30 segundos" },
            { value: "60", label: "60 segundos" },
            { value: "120", label: "120 segundos" },
          ]}
          value={String(newChannelSlowmode)}
          onChange={(e) => setNewChannelSlowmode(parseInt(e.target.value, 10) || 0)}
        />
      </Modal>

      <Modal
        open={inviteModalOpen}
        onClose={() => setInviteModalOpen(false)}
        title="Invitar miembro"
        footer={
          <>
            <Button type="button" variant="ghost" onClick={() => setInviteModalOpen(false)}>Cancelar</Button>
            <Button type="button" loading={modalLoading} disabled={!inviteUsername.trim()} onClick={() => { void submitInvite(); }}>
              Invitar
            </Button>
          </>
        }
      >
        {modalError && <Alert tone="danger">{modalError}</Alert>}
        <p className="modal-hint">La persona tiene que estar registrada en DSlite. Escribí su <strong>username</strong> (no el nombre para mostrar); las mayúsculas no importan.</p>
        <Input
          label="Username" requiredMark autoFocus
          value={inviteUsername}
          onChange={(e) => setInviteUsername(e.target.value)}
          onKeyDown={enterSubmits(() => { void submitInvite(); })}
          placeholder="Ej.: beto"
        />
      </Modal>

      <Modal
        open={renameServerOpen}
        onClose={() => setRenameServerOpen(false)}
        title="Configuración del servidor"
        footer={
          <>
            <Button type="button" variant="ghost" onClick={() => setRenameServerOpen(false)}>Cancelar</Button>
            <Button type="button" loading={modalLoading} disabled={!renameServerName.trim()} onClick={() => { void submitRenameServer(); }}>
              Guardar
            </Button>
          </>
        }
      >
        {modalError && <Alert tone="danger">{modalError}</Alert>}
        <div className="profile-avatar-row">
          <Avatar name={currentServer?.name ?? "?"} size="lg" src={currentServer?.icon_url ?? undefined} />
          <div className="profile-avatar-row__actions">
            <Button type="button" variant="secondary" size="sm" loading={modalLoading} onClick={() => serverIconInputRef.current?.click()}>
              🖼️ Subir ícono
            </Button>
            {currentServer?.icon_url && (
              <Button type="button" variant="ghost" size="sm" onClick={() => { void removeServerIcon(); }}>
                Quitar ícono
              </Button>
            )}
            <p className="modal-hint">Se recorta cuadrado a 256px y se ve en el riel, el buscador y la cabecera.</p>
          </div>
          <input
            ref={serverIconInputRef}
            type="file"
            accept="image/*"
            hidden
            aria-label="Elegir ícono del servidor"
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (f) void handleServerIconFile(f);
            }}
          />
        </div>
        <Input
          label="Nombre del servidor" requiredMark autoFocus
          value={renameServerName}
          onChange={(e) => setRenameServerName(e.target.value)}
          onKeyDown={enterSubmits(() => { void submitRenameServer(); })}
        />
        <Checkbox
          label="Servidor público"
          description="Cualquiera puede encontrarlo en Descubrir y unirse sin invitación."
          checked={renameServerPublic}
          onChange={(e) => setRenameServerPublic(e.target.checked)}
        />
        {currentServer && currentServer.role !== "owner" && (
          <div className="server-settings-danger">
            <span className="server-settings-danger__title">Abandonar servidor</span>
            <p>Dejás de ser miembro y perdés acceso a sus canales y mensajes.</p>
            <Button type="button" variant="danger" size="sm" onClick={askLeaveServer}>
              Abandonar servidor
            </Button>
          </div>
        )}

        {currentServer && canManageRoles && (
          <>
            <span className="profile-field-label">Roles a medida</span>
            {serverRoles.map((r) => (
              <div key={r.id} className="role-row">
                <span className="role-row__name" style={r.color ? { color: r.color } : undefined}>{r.name}</span>
                <span className="role-row__perms">
                  {PERM_DEFS.filter((d) => (r.permissions & d.bit) !== 0).map((d) => d.label).join(" · ") || "sin permisos"}
                </span>
                <Button type="button" variant="ghost" size="sm" onClick={() => { setEditingRoleId(r.id); setRoleName(r.name); setRolePerms(r.permissions); }}>
                  Editar
                </Button>
                <Button type="button" variant="ghost" size="sm" onClick={() => deleteRoleById(r)}>
                  Borrar
                </Button>
              </div>
            ))}
            <Input
              label={editingRoleId ? "Editar rol" : "Nuevo rol"}
              value={roleName}
              onChange={(e) => setRoleName(e.target.value)}
              placeholder="Ej.: Moderador"
            />
            <div className="perm-grid">
              {PERM_DEFS.map((d) => (
                <Checkbox
                  key={d.bit}
                  label={d.label}
                  description={d.hint}
                  checked={(rolePerms & d.bit) !== 0}
                  onChange={(e) =>
                    setRolePerms((p) => (e.target.checked ? p | d.bit : p & ~d.bit))
                  }
                />
              ))}
            </div>
            <div className="role-form-actions">
              <Button type="button" variant="secondary" size="sm" loading={modalLoading} disabled={!roleName.trim()} onClick={() => { void saveRoleForm(); }}>
                {editingRoleId ? "Guardar rol" : "Crear rol"}
              </Button>
              {editingRoleId && (
                <Button
                  type="button" variant="ghost" size="sm"
                  onClick={() => { setEditingRoleId(null); setRoleName(""); setRolePerms(PERM_DEFAULT_MEMBER); }}
                >
                  Cancelar edición
                </Button>
              )}
            </div>

            <span className="profile-field-label">Rol de cada miembro</span>
            {members
              .filter((m) => m.role !== "owner")
              .map((m) => (
                <div key={m.id} className="role-assign-row">
                  <span>{m.display_name}</span>
                  <Select
                    label={`Rol de ${m.display_name}`}
                    value={m.role_id ? `role:${m.role_id}` : m.role}
                    onChange={(e) => { void assignMemberRole(m, e.target.value); }}
                    options={[
                      { value: "member", label: "Usuario" },
                      { value: "admin", label: "Administrador" },
                      ...serverRoles.map((r) => ({ value: `role:${r.id}`, label: r.name })),
                    ]}
                  />
                </div>
              ))}

            <span className="profile-field-label">Invitaciones</span>
            <div className="role-form-actions">
              <Button type="button" variant="secondary" size="sm" onClick={() => { void createInviteLink(); }}>
                Crear invitación (copia el link)
              </Button>
              <select
                className="voice-stage__quality"
                value={inviteMaxUses}
                aria-label="Usos máximos de la invitación"
                title="Usos máximos de la invitación"
                onChange={(e) => setInviteMaxUses(e.target.value)}
              >
                <option value="0">Usos: ilimitados</option>
                <option value="1">1 uso</option>
                <option value="5">5 usos</option>
                <option value="10">10 usos</option>
                <option value="25">25 usos</option>
              </select>
              <select
                className="voice-stage__quality"
                value={inviteExpiry}
                aria-label="Vencimiento de la invitación"
                title="Vencimiento de la invitación"
                onChange={(e) => setInviteExpiry(e.target.value)}
              >
                <option value="0">Sin vencimiento</option>
                <option value="1">Vence en 1 hora</option>
                <option value="24">Vence en 1 día</option>
                <option value="168">Vence en 7 días</option>
              </select>
            </div>
            {myInvites.map((inv) => (
              <div key={inv.code} className="role-row">
                <span className="role-row__name">/{inv.code}</span>
                <span className="role-row__perms">
                  Usos: {inv.uses}
                  {inv.max_uses !== null ? `/${inv.max_uses}` : ""}
                  {inv.expires_at ? ` · vence ${formatTime(inv.expires_at)}` : ""}
                </span>
                <Button
                  type="button" variant="ghost" size="sm"
                  onClick={() => {
                    const link = `${getServerUrl() || window.location.origin}/?invite=${inv.code}`;
                    void navigator.clipboard?.writeText(link).catch(() => undefined);
                    pushToast({ title: "Invitación", text: link, durationMs: 8000 });
                  }}
                >
                  Copiar
                </Button>
                <Button
                  type="button" variant="ghost" size="sm"
                  onClick={() => {
                    if (!currentServer) return;
                    const srvId = currentServer.id;
                    void api.revokeInvite(srvId, inv.code).then(() => loadServerExtras(srvId)).catch(handleError);
                  }}
                >
                  Revocar
                </Button>
              </div>
            ))}
          </>
        )}

        {currentServer && canBan && (
          <>
            <span className="profile-field-label">Baneados</span>
            {bans.length === 0 ? (
              <p className="modal-hint">No hay usuarios baneados.</p>
            ) : (
              bans.map((b) => (
                <div key={b.user.id} className="role-row">
                  <span className="role-row__name">{b.user.display_name}</span>
                  <span className="role-row__perms">@{b.user.username}</span>
                  <Button
                    type="button" variant="ghost" size="sm"
                    onClick={() => {
                      if (!currentServer) return;
                      const srvId = currentServer.id;
                      void api.unbanMember(srvId, b.user.id).then(() => loadServerExtras(srvId)).catch(handleError);
                    }}
                  >
                    Quitar baneo
                  </Button>
                </div>
              ))
            )}
          </>
        )}

        {currentServer?.role === "owner" && (
          <div className="server-settings-danger">
            <span className="server-settings-danger__title">Zona de peligro</span>
            <p>Borrar el servidor elimina sus canales, mensajes e ícono para todos. No se puede deshacer.</p>
            <Button
              type="button" variant="danger" size="sm"
              onClick={() => {
                const srv = currentServer;
                setRenameServerOpen(false);
                setConfirm({
                  title: `¿Borrar “${srv.name}”?`,
                  body: "Se eliminan el servidor y todos sus canales y mensajes, para todos. No se puede deshacer.",
                  action: async () => {
                    const remaining = servers.filter((s) => s.id !== srv.id);
                    await api.deleteServer(srv.id);
                    setServers(remaining);
                    if (selectedServerId === srv.id) setSelectedServerId(remaining[0]?.id ?? null);
                  },
                });
              }}
            >
              Borrar servidor
            </Button>
          </div>
        )}
      </Modal>

      <Modal
        open={editChannelTarget !== null}
        onClose={() => setEditChannelTarget(null)}
        title="Editar canal"
        footer={
          <>
            <Button type="button" variant="ghost" onClick={() => setEditChannelTarget(null)}>Cancelar</Button>
            <Button type="button" loading={modalLoading} disabled={!editChannelName.trim()} onClick={() => { void submitEditChannel(); }}>
              Guardar
            </Button>
          </>
        }
      >
        {modalError && <Alert tone="danger">{modalError}</Alert>}
        <Input
          label="Nombre" requiredMark autoFocus
          value={editChannelName}
          onChange={(e) => setEditChannelName(e.target.value)}
          onKeyDown={enterSubmits(() => { void submitEditChannel(); })}
        />
        <Input
          label="Tema (opcional)"
          value={editChannelTopic}
          onChange={(e) => setEditChannelTopic(e.target.value)}
          placeholder="¿De qué se habla acá?"
        />
        <Checkbox
          label="Canal privado"
          description="Solo lo ven las personas elegidas abajo (y el propietario/admins)."
          checked={editChannelPrivate}
          onChange={(e) => setEditChannelPrivate(e.target.checked)}
        />
        {editChannelPrivate && (
          <div className="channel-members-picker" aria-label="Miembros del canal privado">
            {members.map((m) => (
              <label key={m.id} className="channel-members-picker__item">
                <input
                  type="checkbox"
                  checked={editChannelMembers.includes(m.id)}
                  onChange={(e) =>
                    setEditChannelMembers((prev) =>
                      e.target.checked ? [...prev, m.id] : prev.filter((id) => id !== m.id),
                    )
                  }
                />
                <span>{m.display_name}</span>
              </label>
            ))}
          </div>
        )}
        <Select
          label="Modo lento (segundos entre mensajes)"
          options={[
            { value: "0", label: "Sin modo lento" },
            { value: "5", label: "5 segundos" },
            { value: "10", label: "10 segundos" },
            { value: "30", label: "30 segundos" },
            { value: "60", label: "60 segundos" },
            { value: "120", label: "120 segundos" },
          ]}
          value={String(editChannelSlowmode)}
          onChange={(e) => setEditChannelSlowmode(parseInt(e.target.value, 10) || 0)}
        />
      </Modal>

      <Modal
        open={audioSettingsOpen}
        onClose={() => setAudioSettingsOpen(false)}
        title="Configuración"
        footer={
          <>
            <Button type="button" variant="ghost" className="settings-logout" leftIcon={<LeaveIcon />} onClick={onLogout}>
              Cerrar sesión
            </Button>
            <Button type="button" onClick={() => setAudioSettingsOpen(false)}>Listo</Button>
          </>
        }
      >
        <div className="audio-settings">
          <span className="profile-field-label">Perfil</span>
          <div className="profile-avatar-row">
            <UserAvatar userId={user.id} name={user.display_name} size="lg" src={user.avatar_url ?? undefined} />
            <div className="profile-avatar-row__actions">
              <Button
                type="button" variant="secondary" size="sm"
                onClick={() => {
                  setProfileName(user.display_name);
                  setProfileColor(user.name_color ?? null);
                  setProfileStatus(user.status ?? "online");
                  setProfileStatusText(user.status_text ?? "");
                  setModalError(null);
                  setProfileOpen(true);
                }}
              >
                ✏️ Editar perfil (foto, nombre y color)
              </Button>
              <p className="modal-hint">
                @{user.username}{user.email ? ` · ${user.email}` : ""}
              </p>
            </div>
          </div>

          <span className="profile-field-label">Apariencia</span>
          <div className="audio-settings__section" role="radiogroup" aria-label="Tema de la app">
            <label className="audio-settings__radio">
              <input
                type="radio" name="app-theme"
                checked={theme === "dark"}
                onChange={() => onThemeChange?.("dark")}
              />
              🌙 Oscuro
            </label>
            <label className="audio-settings__radio">
              <input
                type="radio" name="app-theme"
                checked={theme === "light"}
                onChange={() => onThemeChange?.("light")}
              />
              ☀️ Claro
            </label>
            <label className="audio-settings__radio">
              <input
                type="radio" name="app-theme"
                checked={theme === "winamp"}
                onChange={() => onThemeChange?.("winamp")}
              />
              🎛️ Winamp clásico
            </label>
            <label className="audio-settings__radio">
              <input
                type="radio" name="app-theme"
                checked={theme === "robrun"}
                onChange={() => onThemeChange?.("robrun")}
              />
              🚓 RobRun (atraco urbano)
            </label>
          </div>

          <span className="profile-field-label">Voz</span>
          <div className="voice-settings__grid">
            <Select
              label="Micrófono"
              options={[
                { value: "", label: "Predeterminado del sistema" },
                ...audioDevices.mics.map((d, i) => ({
                  value: d.deviceId,
                  label: d.label || `Micrófono ${i + 1}`,
                })),
              ]}
              defaultValue={audioSettings.micDeviceId}
              onChange={(e) => setAudioSettings((s) => ({ ...s, micDeviceId: e.target.value }))}
            />
            {canPickOutput ? (
              <Select
                label="Parlantes"
                options={[
                  { value: "", label: "Predeterminado del sistema" },
                  ...audioDevices.outputs.map((d, i) => ({
                    value: d.deviceId,
                    label: d.label || `Salida ${i + 1}`,
                  })),
                ]}
                defaultValue={audioSettings.outputDeviceId}
                onChange={(e) => setAudioSettings((s) => ({ ...s, outputDeviceId: e.target.value }))}
              />
            ) : (
              <div aria-hidden="true" />
            )}
            <div className="voice-settings__slider">
              <div className="audio-settings__row">
                <label htmlFor="audio-mic-gain">Volumen del micrófono</label>
                <span>{Math.round(audioSettings.micGain * 100)}%</span>
              </div>
              <input
                id="audio-mic-gain"
                type="range" min={0} max={2} step={0.05}
                value={audioSettings.micGain}
                onChange={(e) => setAudioSettings((s) => ({ ...s, micGain: parseFloat(e.target.value) }))}
              />
            </div>
            <div className="voice-settings__slider">
              <div className="audio-settings__row">
                <label htmlFor="audio-remote-volume">Volumen de las voces</label>
                <span>{Math.round(audioSettings.remoteVolume * 100)}%</span>
              </div>
              <input
                id="audio-remote-volume"
                type="range" min={0} max={1} step={0.01}
                value={audioSettings.remoteVolume}
                onChange={(e) => setAudioSettings((s) => ({ ...s, remoteVolume: parseFloat(e.target.value) }))}
              />
            </div>
          </div>
          {audioSettings.micGain === 0 && (
            <p className="modal-hint">En 0% no te escucha nadie, como si estuvieras silenciado.</p>
          )}

          <div className="mic-test">
            <Button
              type="button" size="sm"
              variant={micTestOn ? "secondary" : "primary"}
              disabled={micTestStarting}
              onClick={() => { if (micTestOn) stopMicTest(); else void startMicTest(); }}
            >
              {micTestOn ? "Detener prueba" : micTestStarting ? "Abriendo micrófono…" : "Prueba de micrófono"}
            </Button>
            <MicMeter
              subscribe={subscribeMicMeter}
              gated={inputNow.gate && (micTestOn || !audioSettings.pttEnabled)}
              active={micTestOn || joinedVoiceId !== null || dmCall !== null}
            />
          </div>
          <p className="modal-hint">
            {micTestOn
              ? "Hablá: te escuchás tal como te escuchan los demás. Las barras de color son voz que se envía; las grises, ruido que se filtra."
              : "Tocá la prueba y hablá: te vas a escuchar tal como te escuchan los demás (mejor con auriculares, para que no se acople)."}
          </p>

          <div className="audio-settings__section" role="radiogroup" aria-labelledby="input-profile-title">
            <span className="profile-field-label" id="input-profile-title">Perfil de entrada</span>
            {INPUT_PROFILES.map((p) => (
              <label key={p.id} className="audio-settings__radio audio-settings__radio--desc">
                <input
                  type="radio" name="input-profile"
                  checked={audioSettings.inputProfile === p.id}
                  onChange={() => setAudioSettings((s) => ({ ...s, inputProfile: p.id }))}
                />
                <span>
                  <span className="audio-settings__radio-title">{p.title}</span>
                  <span className="audio-settings__radio-desc">{p.desc}</span>
                </span>
              </label>
            ))}
          </div>

          {audioSettings.inputProfile === "custom" && (
            <div className="voice-settings__custom">
              <Checkbox
                label="Cancelación de eco"
                description="Evita que tu voz vuelva por tus parlantes (recomendado)."
                checked={audioSettings.echoCancellation}
                onChange={(e) => setAudioSettings((s) => ({ ...s, echoCancellation: e.target.checked }))}
              />
              <Checkbox
                label="Supresión de ruido"
                description="Reduce ruidos de fondo (ventilador, teclado)."
                checked={audioSettings.noiseSuppression}
                onChange={(e) => setAudioSettings((s) => ({ ...s, noiseSuppression: e.target.checked }))}
              />
              <Checkbox
                label="Ganancia automática"
                description="Iguala tu volumen automáticamente. Desactivala si te escuchan muy bajo."
                checked={audioSettings.autoGainControl}
                onChange={(e) => setAudioSettings((s) => ({ ...s, autoGainControl: e.target.checked }))}
              />
              <Checkbox
                label="Filtro anti-ruido (ventilador y fondo)"
                description="Supresión espectral automática: baja el ventilador y el murmullo de fondo sin tocar tu voz."
                checked={audioSettings.enhancedFiltering}
                onChange={(e) => setAudioSettings((s) => ({ ...s, enhancedFiltering: e.target.checked }))}
              />
              <Switch
                label="Sensibilidad automática"
                checked={audioSettings.autoSensitivity}
                onChange={(e) => setAudioSettings((s) => ({ ...s, autoSensitivity: e.target.checked }))}
              />
              {!audioSettings.autoSensitivity && (
                <div className="voice-settings__slider">
                  <div className="audio-settings__row">
                    <label htmlFor="audio-mic-sensitivity">Umbral de voz</label>
                    <span>{audioSettings.sensitivityDb} dB</span>
                  </div>
                  <input
                    id="audio-mic-sensitivity"
                    type="range" min={-80} max={-10} step={1}
                    value={audioSettings.sensitivityDb}
                    onChange={(e) => setAudioSettings((s) => ({ ...s, sensitivityDb: parseInt(e.target.value, 10) }))}
                  />
                  <p className="modal-hint">Lo que pase la marca del medidor se envía; lo de abajo se filtra como ruido. Hablá normal y dejala justo debajo de las barras de tu voz.</p>
                </div>
              )}
            </div>
          )}

          <Switch
            label="Pulsar para hablar"
            checked={audioSettings.pttEnabled}
            onChange={(e) => setAudioSettings((s) => ({ ...s, pttEnabled: e.target.checked }))}
          />
          <p className="modal-hint">
            {audioSettings.pttEnabled
              ? "Solo se te escucha mientras mantenés apretada la tecla de pulsar para hablar (abajo)."
              : "Micrófono abierto: se te escucha cuando hablás y no estás silenciado."}
          </p>

          <Checkbox
            label="Sonido al entrar a un canal de voz"
            description="Un tonito cuando alguien entra a un canal de voz de este servidor (y cuando entrás vos)."
            checked={audioSettings.voiceJoinSound}
            onChange={(e) => setAudioSettings((s) => ({ ...s, voiceJoinSound: e.target.checked }))}
          />
          <Checkbox
            label="Sonido al salir de un canal de voz"
            description="Un tonito cuando alguien sale (y cuando salís vos)."
            checked={audioSettings.voiceLeaveSound}
            onChange={(e) => setAudioSettings((s) => ({ ...s, voiceLeaveSound: e.target.checked }))}
          />
          <Button
            type="button" variant="secondary" size="sm"
            onClick={() => {
              playTone("join", true);
              setTimeout(() => playTone("leave", true), 450);
            }}
          >
            🔊 Probar sonidos
          </Button>

          <p className="modal-hint">
            Las teclas asignadas funcionan en DSlite y en otras aplicaciones mientras dure la llamada: la tecla llega a la app que estás usando (escribe/actúa normal) y además dispara la acción en DSlite, como en Discord. Fuera de una llamada ninguna tecla queda interceptada.
          </p>
          {hookStatus && <p className="modal-hint">Teclado global (hook): {hookStatus}</p>}

          <div className="audio-settings__row">
            <span>Atajo de silencio</span>
            <span className="audio-settings__key-actions">
              <Button
                type="button" variant="secondary" size="sm"
                onClick={() => setCapturingKey(capturingKey === "mute" ? null : "mute")}
              >
                {capturingKey === "mute" ? "Tocá una tecla… (Esc cancela)" : (audioSettings.muteKey || "Grabar tecla")}
              </Button>
              {audioSettings.muteKey && (
                <button
                  type="button" className="icon-btn" aria-label="Quitar atajo de silencio"
                  onClick={() => setAudioSettings((s) => ({ ...s, muteKey: "" }))}
                >
                  ✕
                </button>
              )}
            </span>
          </div>

          <div>
            <span className="profile-field-label">Yell — gritar a todo el servidor 📣</span>
            <p className="modal-hint" style={{ marginBottom: "var(--ds-space-2)" }}>
              {canYell
                ? "Tenés permiso de yell en este servidor: quien te escuche puede estar en cualquier canal de voz."
                : "En este servidor solo el propietario o un administrador puede darte permiso de yell."}
            </p>
          </div>

          <div className="audio-settings__row">
            <span>Atajo de yell (activar/desactivar)</span>
            <span className="audio-settings__key-actions">
              <Button
                type="button" variant="secondary" size="sm"
                onClick={() => setCapturingKey(capturingKey === "yell-toggle" ? null : "yell-toggle")}
              >
                {capturingKey === "yell-toggle" ? "Tocá una tecla… (Esc cancela)" : (audioSettings.yellToggleKey || "Grabar tecla")}
              </Button>
              {audioSettings.yellToggleKey && (
                <button
                  type="button" className="icon-btn" aria-label="Quitar atajo de yell"
                  onClick={() => setAudioSettings((s) => ({ ...s, yellToggleKey: "" }))}
                >
                  ✕
                </button>
              )}
            </span>
          </div>

          <div className="audio-settings__row">
            <span>Tecla de yell pulsante</span>
            <span className="audio-settings__key-actions">
              <Button
                type="button" variant="secondary" size="sm"
                onClick={() => setCapturingKey(capturingKey === "yell-ptt" ? null : "yell-ptt")}
              >
                {capturingKey === "yell-ptt" ? "Tocá una tecla… (Esc cancela)" : (audioSettings.yellPttKey || "Grabar tecla")}
              </Button>
              {audioSettings.yellPttKey && (
                <button
                  type="button" className="icon-btn" aria-label="Quitar tecla de yell pulsante"
                  onClick={() => setAudioSettings((s) => ({ ...s, yellPttKey: "" }))}
                >
                  ✕
                </button>
              )}
            </span>
          </div>

          <div className="audio-settings__row">
            <span>Tecla push-to-talk</span>
            <span className="audio-settings__key-actions">
              <Button
                type="button" variant="secondary" size="sm"
                onClick={() => setCapturingKey(capturingKey === "ptt" ? null : "ptt")}
              >
                {capturingKey === "ptt" ? "Tocá una tecla… (Esc cancela)" : (audioSettings.pttKey || "Grabar tecla")}
              </Button>
              {audioSettings.pttKey && (
                <button
                  type="button" className="icon-btn" aria-label="Quitar tecla push-to-talk"
                  onClick={() => setAudioSettings((s) => ({ ...s, pttKey: "" }))}
                >
                  ✕
                </button>
              )}
            </span>
          </div>

          <p className="modal-hint">
            El dispositivo, el eco y el ruido se aplican al (re)unirte a un canal o llamada;
            la ganancia y el volumen son inmediatos. Tip anti-eco: auriculares y una sola
            sesión abierta a la vez (pestaña o app, no las dos a la vez).
          </p>
        </div>
      </Modal>
      <Modal
        open={profileOpen}
        onClose={() => setProfileOpen(false)}
        title="Tu perfil"
        footer={
          <>
            <Button type="button" variant="ghost" onClick={() => setProfileOpen(false)}>Cancelar</Button>
            <Button type="button" loading={modalLoading} disabled={!profileName.trim()} onClick={() => { void submitProfile(); }}>
              Guardar
            </Button>
          </>
        }
      >
        {modalError && <Alert tone="danger">{modalError}</Alert>}
        <p className="modal-hint">Tu nombre para mostrar en servidores y mensajes. Tu usuario de acceso sigue siendo <strong>@{user.username}</strong>.</p>
        <div className="profile-avatar-row">
          <UserAvatar userId={user.id} name={profileName || user.display_name} size="lg" src={user.avatar_url ?? undefined} />
          <div className="profile-avatar-row__actions">
            <Button type="button" variant="secondary" size="sm" loading={modalLoading} onClick={() => avatarInputRef.current?.click()}>
              📷 Subir foto
            </Button>
            {user.avatar_url && (
              <Button type="button" variant="ghost" size="sm" onClick={() => { void removeAvatar(); }}>
                Quitar foto
              </Button>
            )}
            <p className="modal-hint">Se recorta cuadrada y se achica a 256px.</p>
          </div>
          <input
            ref={avatarInputRef}
            type="file"
            accept="image/*"
            hidden
            aria-label="Elegir foto de perfil"
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (f) void handleAvatarFile(f);
            }}
          />
        </div>
        <Input
          label="Nombre para mostrar" requiredMark autoFocus
          value={profileName}
          onChange={(e) => setProfileName(e.target.value)}
          onKeyDown={enterSubmits(() => { void submitProfile(); })}
        />
        <Select
          label="Estado"
          options={[
            { value: "online", label: "En línea" },
            { value: "idle", label: "Ausente" },
            { value: "dnd", label: "No molestar" },
            { value: "invisible", label: "Invisible" },
          ]}
          value={profileStatus}
          onChange={(e) => setProfileStatus(e.target.value as UserStatus)}
        />
        <Input
          label="Texto de estado (opcional)"
          value={profileStatusText}
          onChange={(e) => setProfileStatusText(e.target.value)}
          placeholder="Ej.: jugando, estudiando…"
        />
        <div>
          <Button
            type="button" variant="secondary" size="sm"
            onClick={() => {
              void api
                .updateMyStatus(profileStatus, profileStatusText)
                .then((updated) => {
                  onUserUpdated?.(updated);
                  pushToast({ title: "Estado", text: "Tu estado se actualizó.", durationMs: 5000 });
                })
                .catch(handleError);
            }}
          >
            Guardar estado
          </Button>
        </div>
        <div>
          <span className="profile-field-label">Color de tu nombre</span>
          <div className="color-palette" role="radiogroup" aria-label="Color de tu nombre">
            <button
              type="button"
              className={`color-swatch color-swatch--default${profileColor === null ? " color-swatch--selected" : ""}`}
              title="Sin color (el del tema)"
              aria-label="Sin color de nombre"
              aria-checked={profileColor === null}
              role="radio"
              onClick={() => setProfileColor(null)}
            />
            {NAME_COLORS.map((c) => (
              <button
                key={c.value}
                type="button"
                className={`color-swatch${profileColor === c.value ? " color-swatch--selected" : ""}`}
                style={{ background: c.value }}
                title={c.label}
                aria-label={c.label}
                aria-checked={profileColor === c.value}
                role="radio"
                onClick={() => setProfileColor(c.value)}
              >
                {profileColor === c.value ? "✓" : ""}
              </button>
            ))}
          </div>
        </div>
        <p className="modal-hint">
          Usuario: <strong>@{user.username}</strong>
          {user.email
            ? <> · Email registrado: <strong>{user.email}</strong> (a este mail llegan los links para restablecer la contraseña).</>
            : <> · Esta cuenta no tiene email cargado: no podrás restablecer la contraseña por mail.</>}
        </p>
      </Modal>

      <Modal
        open={inviteOpen}
        onClose={() => setInviteOpen(false)}
        title={`Invitar a 🔊 ${currentChannel?.name ?? "canal de voz"}`}
        footer={
          <>
            <Button type="button" variant="ghost" onClick={() => setInviteOpen(false)}>Cancelar</Button>
            <Button type="button" disabled={inviteTargetId === null} onClick={() => submitVoiceInvite()}>
              Enviar invitación
            </Button>
          </>
        }
      >
        <p className="modal-hint">Le llega una notificación si está conectado. Al aceptarla se une directo a este canal.</p>
        <ul className="invite-list">
          {members.filter((m) => m.id !== user.id).length === 0 && (
            <li className="invite-empty">No hay otros miembros en este servidor.</li>
          )}
          {members.filter((m) => m.id !== user.id).map((m) => {
            const already = voiceUsers.some((v) => v.channel_id === currentChannel?.id && v.user_id === m.id);
            return (
              <li key={m.id}>
                <button
                  type="button"
                  className={`invite-row${inviteTargetId === m.id ? " invite-row--selected" : ""}`}
                  disabled={already}
                  aria-pressed={inviteTargetId === m.id}
                  onClick={() => setInviteTargetId(m.id)}
                >
                  <UserAvatar userId={m.id} name={m.display_name} size="sm" src={m.avatar_url ?? undefined} />
                  <span style={m.name_color ? { color: m.name_color } : undefined}>{m.display_name} <span className="invite-row__handle">@{m.username}</span></span>
                  {already && <span className="invite-row__already">ya está en el canal</span>}
                </button>
              </li>
            );
          })}
        </ul>
      </Modal>


      <Modal
        open={discoverOpen}
        onClose={() => setDiscoverOpen(false)}
        title="Descubrir servidores públicos"
        footer={
          <Button type="button" variant="ghost" onClick={() => setDiscoverOpen(false)}>Cerrar</Button>
        }
      >
        {modalError && <Alert tone="danger">{modalError}</Alert>}
        <div className="discover-search">
          <Input
            label="Buscar por nombre"
            autoFocus
            value={discoverQuery}
            onChange={(e) => setDiscoverQuery(e.target.value)}
            onKeyDown={enterSubmits(() => { void loadDiscover(discoverQuery); })}
            placeholder="Ej.: música, gaming, estudio…"
          />
          <Button type="button" loading={discoverLoading} onClick={() => { void loadDiscover(discoverQuery); }}>
            Buscar
          </Button>
        </div>
        <div className="discover-invite">
          <Input
            label="Unirme con un enlace o código"
            value={discoverInviteCode}
            onChange={(e) => setDiscoverInviteCode(e.target.value)}
            onKeyDown={enterSubmits(() => { void joinWithCode(discoverInviteCode); })}
            placeholder="Pegá el link de invitación…"
          />
          <Button
            type="button" variant="secondary" loading={modalLoading} disabled={!discoverInviteCode.trim()}
            onClick={() => { void joinWithCode(discoverInviteCode); }}
          >
            Unirme
          </Button>
        </div>
        {discoverLoading && <p className="modal-hint">Buscando servidores públicos…</p>}
        {!discoverLoading && discoverResults.length === 0 && (
          <p className="modal-hint">Sin resultados. Probá con otro nombre o dejá el buscador vacío para ver todos.</p>
        )}
        <ul className="discover-list">
          {discoverResults.map((s) => (
            <li key={s.id} className="discover-row">
              <span className="discover-initials" aria-hidden="true">
                {s.icon_url ? <img src={s.icon_url} alt="" /> : initials(s.name)}
              </span>
              <div className="discover-row__info">
                <strong>{s.name}</strong>
                <span>{s.member_count ?? 0} miembro{(s.member_count ?? 0) === 1 ? "" : "s"}</span>
              </div>
              <Badge tone="info">Público</Badge>
              <Button type="button" size="sm" loading={modalLoading} onClick={() => { void joinDiscovered(s); }}>
                Unirme
              </Button>
            </li>
          ))}
        </ul>
      </Modal>

      <Modal
        open={moveTarget !== null}
        onClose={() => setMoveTarget(null)}
        title={`Mover a ${moveTarget?.name ?? "usuario"}`}
        footer={
          <>
            <Button type="button" variant="ghost" onClick={() => setMoveTarget(null)}>Cancelar</Button>
            <Button type="button" loading={modalLoading} disabled={moveDestId === null} onClick={() => { void submitMoveUser(); }}>
              Mover de canal
            </Button>
          </>
        }
      >
        {modalError && <Alert tone="danger">{modalError}</Alert>}
        <p className="modal-hint">Elegí el canal de voz de destino. La persona mantiene su micrófono y entra directo.</p>
        <ul className="invite-list">
          {channels.filter((c) => c.type === "voice" && c.id !== moveTarget?.fromChannelId).length === 0 && (
            <li className="invite-empty">No hay otro canal de voz en este servidor.</li>
          )}
          {channels.filter((c) => c.type === "voice" && c.id !== moveTarget?.fromChannelId).map((c) => (
            <li key={c.id}>
              <button
                type="button"
                className={`invite-row${moveDestId === c.id ? " invite-row--selected" : ""}`}
                aria-pressed={moveDestId === c.id}
                onClick={() => setMoveDestId(c.id)}
              >
                <span aria-hidden="true">🔊</span>
                <span>{c.name}</span>
              </button>
            </li>
          ))}
        </ul>
      </Modal>

      <Modal
        open={inviteJoin !== null}
        onClose={() => setInviteJoin(null)}
        title="Invitación a un servidor"
        footer={
          <>
            <Button type="button" variant="ghost" onClick={() => setInviteJoin(null)}>Cancelar</Button>
            <Button
              type="button" loading={modalLoading} disabled={!inviteJoin}
              onClick={() => {
                if (!inviteJoin) return;
                const code = inviteJoin.code;
                setInviteJoin(null);
                void joinWithCode(code);
              }}
            >
              Unirme
            </Button>
          </>
        }
      >
        {inviteJoin && (
          <div className="discover-row">
            <span className="discover-initials" aria-hidden="true">
              {inviteJoin.server.icon_url ? <img src={inviteJoin.server.icon_url} alt="" /> : initials(inviteJoin.server.name)}
            </span>
            <div className="discover-row__info">
              <strong>{inviteJoin.server.name}</strong>
              <span>Te invitaron a este servidor (código {inviteJoin.code})</span>
            </div>
          </div>
        )}
      </Modal>

      <Modal
        open={pinnedOpen}
        onClose={() => setPinnedOpen(false)}
        title={`Mensajes fijados${currentChannel ? ` · #${currentChannel.name}` : ""}`}
        footer={
          <Button type="button" variant="ghost" onClick={() => setPinnedOpen(false)}>Cerrar</Button>
        }
      >
        {pinnedMessages.length === 0 ? (
          <p className="modal-hint">Todavía no hay mensajes fijados en este canal.</p>
        ) : (
          <ul className="pinned-list">
            {pinnedMessages.map((m) => (
              <li key={m.id} className="pinned-item">
                <UserAvatar userId={m.author_id} name={m.author?.display_name ?? "?"} size="sm" src={m.author?.avatar_url ?? undefined} />
                <div className="pinned-item__body">
                  <strong style={m.author?.name_color ? { color: m.author.name_color } : undefined}>
                    {m.author?.display_name ?? "Usuario"}
                  </strong>
                  <span className="pinned-item__time">{formatTime(m.created_at)}</span>
                  <p className="message__content">{m.content}</p>
                </div>
                {canPin && (
                  <Button type="button" variant="ghost" size="sm" onClick={() => { void togglePinMessage(m); }}>
                    Desfijar
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </Modal>

      <Modal
        open={friendsOpen}
        onClose={() => setFriendsOpen(false)}
        title="Amigos"
        footer={
          <Button type="button" variant="ghost" onClick={() => setFriendsOpen(false)}>Cerrar</Button>
        }
      >
        {modalError && <Alert tone="danger">{modalError}</Alert>}
        <p className="modal-hint">Agregá amigos desde el menú de click derecho sobre cualquier usuario, en todo DSlite.</p>
        {friends.length === 0 && <p className="modal-hint">Todavía no tenés amigos. Buscá un usuario en cualquier servidor y hacé click derecho sobre su nombre.</p>}
        <ul className="discover-list">
          {friends.map((f) => {
            const incoming = f.status === "pending" && f.requested_by !== user.id;
            const outgoing = f.status === "pending" && f.requested_by === user.id;
            return (
              <li key={f.user.id} className="discover-row">
                <UserAvatar userId={f.user.id} name={f.user.display_name} size="md" src={f.user.avatar_url ?? undefined} />
                <div className="discover-row__info">
                  <strong style={f.user.name_color ? { color: f.user.name_color } : undefined}>{f.user.display_name}</strong>
                  <span>@{f.user.username} · {f.status === "accepted" ? "Amigo" : incoming ? "Te envió solicitud" : "Solicitud enviada"}</span>
                </div>
                {incoming && (
                  <>
                    <Button type="button" size="sm" onClick={() => { void acceptFriendRequest(f.user.id).then(() => pushToast({ title: "Amigos 🎉", text: `${f.user.display_name} aceptó tu solicitud.`, durationMs: 6000 })).catch(handleError); }}>
                      Aceptar
                    </Button>
                    <Button type="button" variant="ghost" size="sm" onClick={() => { void removeFriend(f.user.id); }}>
                      Rechazar
                    </Button>
                  </>
                )}
                {f.status === "accepted" && (
                  <>
                    <button
                      type="button" className="icon-btn" title={`Llamar a ${f.user.display_name}`} aria-label={`Llamar a ${f.user.display_name}`}
                      onClick={() => { setFriendsOpen(false); void startDmCall({ ...f.user, role: "member" }); }}
                    >
                      📞
                    </button>
                    <Button type="button" variant="ghost" size="sm" onClick={() => { void removeFriend(f.user.id); }}>
                      Quitar
                    </Button>
                  </>
                )}
                {outgoing && (
                  <Button type="button" variant="ghost" size="sm" onClick={() => { void removeFriend(f.user.id); }}>
                    Cancelar
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      </Modal>

      {ctxMenu && (
        <>
          <div className="ctx-overlay" onMouseDown={() => setCtxMenu(null)} />
          <div className="ctx-menu" style={{ left: ctxMenu.x, top: ctxMenu.y }} role="menu" onMouseDown={(e) => e.stopPropagation()}>
            <div className="ctx-menu__header">
              <UserAvatar userId={ctxMenu.snap.id} name={ctxMenu.snap.display_name} size="sm" src={ctxMenu.snap.avatar_url ?? undefined} />
              <div className="ctx-menu__head-info">
                <strong style={ctxMenu.snap.name_color ? { color: ctxMenu.snap.name_color } : undefined}>{ctxMenu.snap.display_name}</strong>
                <span>@{ctxMenu.snap.username}{ctxMember ? ` · ${ctxMember.role_name ?? ROLE_LABEL[ctxMember.role]}` : ""}</span>
              </div>
            </div>
            {ctxMenu.snap.id !== user.id && (
              <>
                {ctxItem("📞 Llamada directa", () => {
                  void startDmCall({
                    id: ctxMenu.snap.id,
                    username: ctxMenu.snap.username,
                    display_name: ctxMenu.snap.display_name,
                    avatar_url: ctxMenu.snap.avatar_url,
                    name_color: ctxMenu.snap.name_color,
                    role: ctxMember?.role ?? "member",
                    can_yell: ctxMember?.can_yell,
                  });
                })}
                <div className="ctx-volume">
                  <span>🔊 Voz</span>
                  <input
                    type="range"
                    min={0} max={200} step={5}
                    value={Math.round((userVolumes[ctxMenu.snap.id] ?? 1) * 100)}
                    aria-label={`Volumen de voz de ${ctxMenu.snap.display_name}`}
                    title="Volumen de voz de este usuario (0% a 200%)"
                    onChange={(e) => setUserVolumes((prev) => ({ ...prev, [ctxMenu.snap.id]: parseFloat(e.target.value) / 100 }))}
                  />
                  <span>{Math.round((userVolumes[ctxMenu.snap.id] ?? 1) * 100)}%</span>
                </div>
                {ctxShareKey && ctxItem("🖥️ Ver pantalla", () => {
                  requestWatch(ctxShareKey);
                  if (ctxVoice) setSelectedChannelId(ctxVoice.channel_id);
                })}
                {ctxItem(
                  (userVolumes[ctxMenu.snap.id] ?? 1) === 0 ? "🔊 Escuchar usuario (para mí)" : "🔇 Silenciar para mí",
                  () => toggleMuteForMe(ctxMenu.snap.id),
                )}
                {ctxItem("💬 Mensaje directo", () => {
                  void openDm({
                    id: ctxMenu.snap.id,
                    username: ctxMenu.snap.username,
                    display_name: ctxMenu.snap.display_name,
                    avatar_url: ctxMenu.snap.avatar_url,
                    name_color: ctxMenu.snap.name_color,
                  } as User);
                })}
                {ctxCanMute && ctxItem(ctxMuted ? "🔊 Reactivar micrófono de usuario" : "🔇 Silenciar usuario", () => {
                  void toggleUserMute(ctxMenu.snap.id, !ctxMuted);
                })}
                {ctxCanModerate && ctxVoice && ctxItem("➡️ Mover de canal", () => openMoveModal(ctxVoice))}
                {ctxCanRoles && ctxItem(
                  ctxMember?.role === "admin" ? "🛡️ Quitar administrador" : "👑 Hacer administrador",
                  () => { if (ctxMember) void toggleMemberRole(ctxMember); },
                )}
                {ctxCanRoles && ctxItem(
                  ctxMember?.can_yell ? "🗣️ Quitar permiso de yell" : "🗣️ Dar permiso de yell",
                  () => { if (ctxMember) void toggleYellGrant(ctxMember); },
                )}
                {!ctxFriend && ctxItem("👥 Agregar amigo", () => { void sendFriendRequest(ctxMenu.snap.id); })}
                {ctxFriend?.status === "pending" && ctxFriend.requested_by === user.id &&
                  ctxItem("👥 Cancelar solicitud enviada", () => { void removeFriend(ctxMenu.snap.id); })}
                {ctxFriend?.status === "pending" && ctxFriend.requested_by !== user.id &&
                  ctxItem("👥 Aceptar solicitud de amistad", () => {
                    void acceptFriendRequest(ctxMenu.snap.id)
                      .then(() => pushToast({ title: "Amigos 🎉", text: `Ahora ${ctxMenu.snap.display_name} es tu amigo.`, durationMs: 6000 }))
                      .catch(handleError);
                  })}
                {ctxFriend?.status === "accepted" &&
                  ctxItem("👥 Quitar amistad", () => { void removeFriend(ctxMenu.snap.id); }, { danger: true })}
                {ctxCanModerate && ctxItem("🚪 Expulsar del servidor", () => {
                  if (!ctxMember || !currentServer) return;
                  setConfirm({
                    title: `¿Expulsar a ${ctxMember.display_name}?`,
                    body: `@${ctxMember.username} dejará de ser miembro de ${currentServer.name}.`,
                    action: async () => {
                      await api.removeMember(currentServer.id, ctxMember.id);
                      setMembers((prev) => prev.filter((p) => p.id !== ctxMember.id));
                    },
                  });
                }, { danger: true })}
                {canBan && ctxMember && ctxMember.role !== "owner" && ctxItem("⛔ Banear del servidor", () => {
                  if (!currentServer) return;
                  const srv = currentServer;
                  const target = ctxMember;
                  setConfirm({
                    title: `¿Banear a ${target.display_name}?`,
                    body: `@${target.username} quedará expulsado y no podrá volver con invitaciones ni unirse de nuevo.`,
                    action: async () => {
                      await api.banMember(srv.id, target.id);
                      setMembers((prev) => prev.filter((p) => p.id !== target.id));
                      await loadServerExtras(srv.id);
                    },
                  });
                }, { danger: true })}
              </>
            )}
          </div>
        </>
      )}

      <Modal
        open={confirm !== null}
        onClose={() => setConfirm(null)}
        title={confirm?.title ?? ""}
        footer={
          <>
            <Button type="button" variant="ghost" onClick={() => setConfirm(null)}>Cancelar</Button>
            <Button type="button" variant="danger" loading={confirmLoading} onClick={() => { void runConfirm(); }}>
              Sí, confirmar
            </Button>
          </>
        }
      >
        <p>{confirm?.body}</p>
      </Modal>
    </div>
  );
}
