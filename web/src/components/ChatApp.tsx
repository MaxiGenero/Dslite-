import { Fragment, useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent as ReactMouseEvent } from "react";
import { Alert, Avatar, Badge, Button, Checkbox, Input, Modal, Select, type BadgeTone } from "@ds/components/index.ts";
import {
  ApiError,
  api,
  getToken,
  websocketUrl,
  type Channel,
  type FriendEntry,
  type Member,
  type MemberRole,
  type Message,
  type Server,
  type User,
} from "../api";

type WsStatus = "connecting" | "connected" | "disconnected";

interface VoiceUser {
  user_id: number;
  client_id: number;
  channel_id: number;
}

type SignalKind = "offer" | "answer" | "ice" | "yell-end";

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

interface AudioSettings {
  micDeviceId: string;
  outputDeviceId: string;
  micGain: number; // 0.5 – 2 (1 = 100%)
  remoteVolume: number; // 0 – 1
  echoCancellation: boolean;
  noiseSuppression: boolean;
  autoGainControl: boolean;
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
    // Teclas de teclado en español: el parser de atajos no conoce "Ñ" ni "|"
    // (no son códigos físicos); su posición física es Semicolon / Backslash
    // (en Windows la VK de esa posición ES la Ñ / la | en layout español).
    if (p === "Ñ") return "Semicolon";
    if (p === "|") return "Backslash";
    if (/^[A-Z]$/.test(p)) return `Key${p}`;
    if (/^\d$/.test(p)) return `Digit${p}`;
    return p;
  }).join("+");
}

// ¿El combo puede registrarse como atajo GLOBAL del sistema? Solo si lleva
// Ctrl, Alt o Meta (Win), o es una tecla de función (F1-F12). Una tecla
// suelta (una letra, Shift+X, la Ñ...) registrada globalmente se traga esa
// tecla en TODAS las apps y deja de poder escribirse: esas quedan solo
// locales (funcionan con DSlite en primer plano; en el resto, escriben).
function isGlobalCombo(combo: string): boolean {
  if (!combo) return false;
  const parts = combo.split("+");
  if (parts.some((p) => p === "Control" || p === "Alt" || p === "Meta")) return true;
  return /^F\d{1,2}$/.test(parts[parts.length - 1]);
}

function isEditableTarget(e: globalThis.KeyboardEvent): boolean {
  const t = e.target as HTMLElement | null;
  return !!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable);
}

function loadAudioSettings(): AudioSettings {
  try {
    const raw = localStorage.getItem(AUDIO_KEY) ?? localStorage.getItem("discord-lite.audio");
    if (!raw) return DEFAULT_AUDIO;
    return { ...DEFAULT_AUDIO, ...(JSON.parse(raw) as Partial<AudioSettings>) };
  } catch {
    return DEFAULT_AUDIO;
  }
}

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

const ROLE_LABEL: Record<MemberRole, string> = { owner: "Propietario", admin: "Administrador", member: "Usuario" };
const ROLE_TONE: Record<MemberRole, BadgeTone> = { owner: "brand", admin: "warning", member: "neutral" };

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

function msgDate(raw: string): Date {
  // SQLite guarda "YYYY-MM-DD HH:MM:SS" en UTC: lo parseamos como tal.
  return new Date(raw.includes("T") ? raw : `${raw.replace(" ", "T")}Z`);
}

function formatTime(raw: string): string {
  const date = msgDate(raw);
  if (Number.isNaN(date.getTime())) return raw;
  return date.toLocaleString("es-AR", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
}

function formatDay(raw: string): string {
  const date = msgDate(raw);
  if (Number.isNaN(date.getTime())) return raw.slice(0, 10);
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
  const inTauriGlobalRef = useRef(false);
  // Combos efectivamente registrados a nivel sistema: el handler local los
  // saltea para no duplicar; el resto (teclas sueltas) se atiende localmente.
  const globalCombosRef = useRef<Set<string>>(new Set());
  // Acción a ejecutar ante un atajo global: se actualiza en cada render para
  // que el listener (registrado una sola vez por cambio de teclas) siempre
  // llame a los toggles con el estado actual, sin re-registrar todo.
  const hotkeyActionRef = useRef<(id: string, state: string) => void>(() => undefined);
  const micAudioSeenRef = useRef<Set<string>>(new Set());
  const voiceMicChainRef = useRef<{ stream: MediaStream; gain: GainNode } | null>(null);
  const dmMicChainRef = useRef<{ stream: MediaStream; gain: GainNode } | null>(null);
  const peerGainNodesRef = useRef<Map<string, { gain: GainNode; source: MediaStreamAudioSourceNode; streamId: string }>>(new Map());
  const dmGainRef = useRef<{ gain: GainNode; source: MediaStreamAudioSourceNode; streamId: string } | null>(null);
  const avatarInputRef = useRef<HTMLInputElement | null>(null);
  const serverIconInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => { selectedServerIdRef.current = selectedServerId; }, [selectedServerId]);
  useEffect(() => { selectedChannelIdRef.current = selectedChannelId; }, [selectedChannelId]);
  useEffect(() => { voiceUsersRef.current = voiceUsers; }, [voiceUsers]);

  const currentServer = servers.find((s) => s.id === selectedServerId) ?? null;
  const currentChannel = channels.find((c) => c.id === selectedChannelId) ?? null;
  const canManage = currentServer?.role === "owner" || currentServer?.role === "admin";
  const selfMember = members.find((m) => m.id === user.id);
  const canYell = currentServer?.role === "owner" || currentServer?.role === "admin" || !!selfMember?.can_yell;

  const typingHere = typingUsers.filter((u) => u.channel_id === selectedChannelId);
  const typingNames = [...new Set(typingHere.map((u) => members.find((m) => m.id === u.user_id)?.display_name ?? "Alguien"))];
  const othersInVoice = currentChannel?.type === "voice"
    ? new Set(voiceUsers.filter((v) => v.channel_id === currentChannel.id && v.client_id !== myClientIdRef.current).map((v) => v.user_id)).size
    : 0;
  const focusedShareKey =
    watchingKey === "me" && screenStream ? "me"
    : watchingKey && remoteVideos[watchingKey] && !hiddenShares[watchingKey] ? watchingKey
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
  const visibleRemoteShares = Object.entries(remoteVideos).filter(([k]) => k !== focusedShareKey && !hiddenShares[k]);
  const anyShares = !!screenStream || Object.keys(remoteVideos).some((k) => !hiddenShares[k]);
  const canPickOutput = typeof HTMLAudioElement !== "undefined" && "setSinkId" in HTMLAudioElement.prototype;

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
    analyser.fftSize = 512;
    if (source instanceof MediaStream) ctx.createMediaStreamSource(source).connect(analyser);
    else source.connect(analyser);
    analysersRef.current.set(key, analyser);
  }

  // Micrófono con la configuración elegida (dispositivo + cancelaciones).
  async function acquireMic(): Promise<MediaStream> {
    return navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: audioSettings.micDeviceId ? { exact: audioSettings.micDeviceId } : undefined,
        echoCancellation: audioSettings.echoCancellation,
        noiseSuppression: audioSettings.noiseSuppression,
        autoGainControl: audioSettings.autoGainControl,
        channelCount: 1,
      },
    });
  }

  // Cadena de ganancia del micrófono: lo que se transmite es el stream
  // procesado (con el volumen elegido), no el crudo.
  function buildMicChain(stream: MediaStream): { stream: MediaStream; gain: GainNode } {
    const ctx = (audioCtxRef.current ??= new AudioContext());
    if (ctx.state === "suspended") void ctx.resume().catch(() => undefined);
    const source = ctx.createMediaStreamSource(stream);
    const gain = ctx.createGain();
    gain.gain.value = audioSettings.micGain;
    const dest = ctx.createMediaStreamDestination();
    source.connect(gain);
    gain.connect(dest);
    return { stream: dest.stream, gain };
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
    const ctx = audioCtxRef.current;
    if (!ctx) return;
    [voiceMicChainRef.current, dmMicChainRef.current].forEach((chain) => {
      chain?.gain.gain.setTargetAtTime(audioSettings.micGain, ctx.currentTime, 0.03);
    });
  }, [audioSettings.micGain]);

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
          setWatchingKey((prev) => (prev === key ? null : prev));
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
    attachScreenTracks(pc);
    // Agregar pistas dispara onnegotiationneeded: quien recién entró (initiator)
    // ofrece; el otro lado crea la conexión al recibir esa oferta.
    return pc;
  }

  async function handleSignal(d: SignalData) {
    if (!joinedVoiceRef.current) return;
    const key = peerKey(d.from_user_id, d.from_client_id);
    if (d.kind === "yell-end") {
      closePeer(key);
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
    setMuted(false);
    setDeafened(false);
    setForcedMute(false);
    setPttHeld(false);
    setMutedPeers({});
    setSpeaking({});
    voiceMicChainRef.current = null;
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
      setMuted(false);
      setDeafened(false);
      if (localStreamRef.current) {
        voiceMicChainRef.current = buildMicChain(localStreamRef.current);
        ensureAnalyser("me", voiceMicChainRef.current.gain);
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
    dmMicChainRef.current = null;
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
    dmStreamRef.current = stream;
    dmMicChainRef.current = buildMicChain(stream);
    ensureAnalyser("me-dm", dmMicChainRef.current.gain);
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
    dmStreamRef.current = stream;
    dmMicChainRef.current = buildMicChain(stream);
    ensureAnalyser("me-dm", dmMicChainRef.current.gain);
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

  // ── Compartir pantalla en el canal de voz ────────────────────────────────────
  function attachScreenTracks(pc: RTCPeerConnection) {
    const st = screenStreamRef.current;
    if (st) st.getTracks().forEach((track) => pc.addTrack(track, st));
  }

  function stopScreenShare() {
    const st = screenStreamRef.current;
    if (!st) return;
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
    setWatchingKey((prev) => (prev === "me" ? null : prev));
  }

  async function toggleScreenShare() {
    if (screenStreamRef.current) {
      stopScreenShare();
      return;
    }
    if (!joinedVoiceRef.current) return;
    try {
      const display = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
      screenStreamRef.current = display;
      setScreenStream(display);
      display.getVideoTracks().forEach((track) => {
        track.onended = () => stopScreenShare();
      });
      peersRef.current.forEach((pc) => attachScreenTracks(pc));
    } catch {
      pushToast({ title: "Compartir pantalla", text: "No se pudo compartir la pantalla (permiso denegado o no soportado por este navegador)." });
    }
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
  }, [muted, forcedMute, deafened, dmMuted, dmDeafened, pttHeld, yellActive, audioSettings.pttEnabled, joinedVoiceId, dmCall?.callId]);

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
            if ("__TAURI_INTERNALS__" in window && !isGlobalCombo(combo)) {
              pushToast({
                title: "Atajo solo local",
                text: `«${combo}» no lleva Ctrl/Alt/Win: funciona con DSlite en primer plano, pero en otras apps la tecla escribe normal (no queda bloqueada). Para segundo plano grabá una combinación con Ctrl o Alt, p. ej. Ctrl+M.`,
                durationMs: 12000,
              });
            }
          }
        }
        return;
      }
      if (e.repeat || isEditableTarget(e)) return;
      const combo = comboFromEvent(e);
      if (!combo) return;
      // En escritorio, los combos registrados globalmente (Ctrl/Alt/Win o
      // F-key, solo durante una llamada) los atiende el registro del
      // sistema —funciona en bandeja—: no duplicar acá. Las teclas sueltas
      // no se registran a propósito (bloquearían la escritura en otras
      // apps), así que esas se atienden acá, solo con DSlite en primer plano.
      if (inTauriGlobalRef.current && globalCombosRef.current.has(combo)) return;
      if (audioSettings.yellToggleKey && combo === audioSettings.yellToggleKey) {
        e.preventDefault();
        if (joinedVoiceRef.current) setYellToggleOn((v) => !v);
      } else if (audioSettings.yellPttKey && combo === audioSettings.yellPttKey) {
        e.preventDefault();
        if (joinedVoiceRef.current) setYellHeld(true);
      } else if (audioSettings.pttEnabled && combo === audioSettings.pttKey) {
        e.preventDefault();
        setPttHeld(true);
      } else if (audioSettings.muteKey && combo === audioSettings.muteKey) {
        e.preventDefault();
        if (dmCallRef.current) toggleDmMute();
        else if (joinedVoiceRef.current) toggleMute();
      }
    }
    function onKeyUp(e: globalThis.KeyboardEvent) {
      const combo = comboFromEvent(e);
      if (audioSettings.pttEnabled && combo === audioSettings.pttKey) setPttHeld(false);
      if (combo && combo === audioSettings.yellPttKey) setYellHeld(false);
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
    if (id === "mute" && state === "pressed") {
      if (dmCallRef.current) toggleDmMute();
      else if (joinedVoiceRef.current) toggleMute();
    } else if (id === "ptt") {
      setPttHeld(state === "pressed");
    } else if (id === "yell-toggle" && state === "pressed" && joinedVoiceRef.current) {
      setYellToggleOn((v) => !v);
    } else if (id === "yell-ptt") {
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
  // Y clave: los atajos globales SOLO se registran mientras estás en una
  // llamada (canal de voz o directa). Fuera de la llamada las teclas quedan
  // totalmente libres en las demás apps (un registro global se las traga
  // aunque la app esté en la bandeja). Todas las acciones ya exigían estar
  // en llamada, así que no se pierde nada.
  // Además, a nivel sistema solo van combos con Ctrl/Alt/Win o F-keys
  // (isGlobalCombo): una tecla suelta registrada globalmente deja de poder
  // escribirse en cualquier otra aplicación, incluso durante la llamada.
  // Las sueltas quedan locales (primer plano) vía el handler de teclado.
  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    (async () => {
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        const { listen } = await import("@tauri-apps/api/event");
        const inCall = joinedVoiceId !== null || dmCall !== null;
        const sentCombos: string[] = [];
        const regCombo = (combo: string, enabled = true): string | null => {
          if (!inCall || !enabled || !combo || !isGlobalCombo(combo)) return null;
          sentCombos.push(combo);
          return toAccelerator(combo);
        };
        const errors = await invoke<string[]>("set_hotkeys", {
          muteKey: capturingKey === "mute" ? null : regCombo(audioSettings.muteKey),
          pttKey: capturingKey === "ptt" ? null : regCombo(audioSettings.pttKey, audioSettings.pttEnabled),
          yellToggleKey: capturingKey === "yell-toggle" ? null : regCombo(audioSettings.yellToggleKey),
          yellPttKey: capturingKey === "yell-ptt" ? null : regCombo(audioSettings.yellPttKey),
        });
        if (cancelled) return;
        globalCombosRef.current = new Set(sentCombos);
        if (errors && errors.length > 0) {
          console.warn("[hotkeys] atajos que no se pudieron registrar:", errors);
          pushToast({
            title: "Atajo de teclado",
            text: `No se pudo registrar globalmente: ${errors.join(" · ")}. Revisá que otra app no esté usando esa combinación.`,
            durationMs: 12000,
          });
        }
        unlisten = await listen<{ id: string; state: string }>("hotkey", (e) => {
          hotkeyActionRef.current(e.payload.id, e.payload.state);
        });
        if (cancelled) {
          unlisten?.();
          return;
        }
        inTauriGlobalRef.current = true;
      } catch (err) {
        // Sin registro global: queda el handler local (solo con la app en primer plano).
        inTauriGlobalRef.current = false;
        globalCombosRef.current = new Set();
        console.warn("[hotkeys] no se pudieron registrar los atajos globales", err);
      }
    })();
    return () => {
      cancelled = true;
      unlisten?.();
      inTauriGlobalRef.current = false;
      globalCombosRef.current = new Set();
    };
  }, [audioSettings.muteKey, audioSettings.pttKey, audioSettings.pttEnabled, audioSettings.yellToggleKey, audioSettings.yellPttKey, capturingKey, joinedVoiceId, dmCall?.callId]);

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
      analysersRef.current.forEach((analyser, key) => {
        const data = new Uint8Array(analyser.frequencyBinCount);
        analyser.getByteTimeDomainData(data);
        let sum = 0;
        for (let i = 0; i < data.length; i++) {
          const v = (data[i] - 128) / 128;
          sum += v * v;
        }
        if (Math.sqrt(sum / data.length) > 0.018) lastSpokeRef.current.set(key, now);
        // Sostén de 350 ms: el anillo no parpadea entre sílabas.
        next[key] = now - (lastSpokeRef.current.get(key) ?? 0) < 350;
      });
      setSpeaking((prev) => {
        const keys = Object.keys(next);
        const same = keys.length === Object.keys(prev).length && keys.every((k) => prev[k] === next[k]);
        return same ? prev : next;
      });
      // Avisar a todo el servidor cuando empiezo/termino de hablar: así el
      // anillo se ve igual para todos, sin depender del analizador local.
      const ownNow = !!next["me"];
      if (ownNow !== ownSpeakingSentRef.current) {
        ownSpeakingSentRef.current = ownNow;
        const joined = joinedVoiceRef.current;
        if (joined) {
          sendWs("SPEAKING", { server_id: joined.serverId, channel_id: joined.channelId, speaking: ownNow });
        }
      }
    }, 160);
    return () => clearInterval(id);
  }, [joinedVoiceId, dmCall?.callId]);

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
            setChannels((prev) => prev.map((c) => (c.id === ch.id ? ch : c)));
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
            const d = data as { server_id: number; channel_id: number; peers: { user_id: number; client_id: number }[] };
            if (d.server_id !== selectedServerIdRef.current || !joinedVoiceRef.current) break;
            setVoiceUsers((prev) => [
              ...prev.filter((v) => v.channel_id !== d.channel_id),
              ...d.peers.map((p) => ({ user_id: p.user_id, client_id: p.client_id, channel_id: d.channel_id })),
            ]);
            // El recién llegado inicia la conexión con cada uno de los presentes
            // (nunca con su propia cuenta desde otra pestaña: se escucharía a sí mismo).
            d.peers.forEach((p) => {
              if (p.client_id !== myClientIdRef.current && p.user_id !== user.id) {
                createPeerConnection(p.user_id, p.client_id, true);
              }
            });
            break;
          }
          case "SPEAKING": {
            const d = data as { user_id: number; client_id: number; speaking: boolean };
            setSpeakingUsers((prev) => ({ ...prev, [peerKey(d.user_id, d.client_id)]: d.speaking }));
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
      const updated = await api.updateChannel(editChannelTarget.id, editChannelName.trim(), editChannelTopic.trim());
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

  async function handleSend(e: FormEvent) {
    e.preventDefault();
    const content = draft.trim();
    if (!selectedChannelId || !content || sending) return;
    setSending(true);
    setError(null);
    try {
      const msg = await api.sendMessage(selectedChannelId, content);
      setDraft("");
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
  const ctxMember = ctxMenu ? members.find((m) => m.id === ctxMenu.snap.id) : undefined;
  const ctxVoice = ctxMenu ? voiceUsers.find((v) => v.user_id === ctxMenu.snap.id) : undefined;
  const ctxFriend = ctxMenu ? friendMap[ctxMenu.snap.id] : undefined;
  const ctxShareKey = ctxVoice
    ? Object.keys(remoteVideos).find((k) => k.startsWith(`${ctxVoice.user_id}:`))
    : undefined;
  const ctxMuted = ctxVoice ? !!mutedPeers[peerKey(ctxVoice.user_id, ctxVoice.client_id)] : false;
  const ctxCanMute = !!ctxMenu && ctxMenu.snap.id !== user.id && canManage && !!ctxVoice &&
    ctxMember?.role !== "owner" && !(currentServer?.role === "admin" && ctxMember?.role === "admin");
  const ctxCanModerate = !!ctxMenu && ctxMenu.snap.id !== user.id && canManage && !!ctxMember && ctxMember.role !== "owner";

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

  return (
    <div className="app-shell">
      {/* ── Riel de servidores ─────────────────────────────────────────── */}
      <nav className="server-rail" aria-label="Mis servidores">
        <div className="rail-logo" title="DSlite" aria-hidden="true"><img src="/logo.png" alt="" /></div>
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
            onClick={() => setSelectedServerId(s.id)}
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
          +
        </button>
        <button
          type="button"
          className="rail-server rail-server--discover"
          title="Descubrir servidores públicos"
          aria-label="Descubrir servidores públicos"
          onClick={() => { void openDiscover(); }}
        >
          🧭
        </button>
        <button
          type="button"
          className="rail-server"
          title="Amigos"
          aria-label="Abrir amigos"
          onClick={() => { setFriendsOpen(true); void loadFriends(); }}
        >
          👥
          {pendingIncomingCount > 0 && (
            <span className="rail-unread" aria-label={`${pendingIncomingCount} solicitudes pendientes`}>
              {pendingIncomingCount}
            </span>
          )}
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
        <div className="sidebar-header">
          {currentServer && <Avatar name={currentServer.name} size="sm" src={currentServer.icon_url ?? undefined} />}
          <span className="sidebar-title">{currentServer?.name ?? "DSlite"}</span>
          {currentServer?.is_public && <Badge tone="info">Público</Badge>}
          {currentServer?.role && <Badge tone={ROLE_TONE[currentServer.role]}>{ROLE_LABEL[currentServer.role]}</Badge>}
        </div>

        {currentServer && (
          <div className="server-actions">
            {canManage && (
              <Button
                type="button" variant="ghost" size="sm"
                onClick={() => { setRenameServerName(currentServer.name); setRenameServerPublic(Boolean(currentServer.is_public)); setModalError(null); setRenameServerOpen(true); }}
              >
                ⚙️ Configuración
              </Button>
            )}
            {currentServer.role !== "owner" && (
              <Button
                type="button" variant="ghost" size="sm" className="server-actions__danger"
                onClick={() =>
                  setConfirm({
                    title: `¿Abandonar “${currentServer.name}”?`,
                    body: "Dejás de ser miembro y perdés acceso a sus canales y mensajes.",
                    action: async () => {
                      const remaining = servers.filter((s) => s.id !== currentServer.id);
                      await api.removeMember(currentServer.id, user.id);
                      setServers(remaining);
                      if (selectedServerId === currentServer.id) setSelectedServerId(remaining[0]?.id ?? null);
                    },
                  })
                }
              >
                Abandonar
              </Button>
            )}
          </div>
        )}

        <div className="sidebar-scroll">
          <div className="sidebar-section-title">
            <span>Canales</span>
            {canManage && (
              <button
                type="button"
                className="icon-btn"
                title="Crear canal"
                aria-label="Crear canal"
                onClick={() => { setModalError(null); setChannelModalOpen(true); }}
              >
                +
              </button>
            )}
          </div>

          {!currentServer && <p className="sidebar-empty">Todavía no tenés servidores.<br />Creá el primero con el botón +.</p>}
          {currentServer && loadingChannels && <p className="sidebar-empty">Cargando canales…</p>}
          {currentServer && !loadingChannels && channels.length === 0 && (
            <p className="sidebar-empty">Este servidor no tiene canales.</p>
          )}

          <ul className="channel-list">
            {channels.map((ch) => (
              <li key={ch.id} className="channel-row-wrap">
                <div className="channel-row-line">
                <button
                  type="button"
                  className={`channel-row${ch.id === selectedChannelId ? " channel-row--active" : ""}`}
                  aria-current={ch.id === selectedChannelId ? "true" : undefined}
                  onClick={() => { setSelectedChannelId(ch.id); setMobileSidebarOpen(false); }}
                  onDoubleClick={() => { if (ch.type === "voice") void joinVoice(ch); }}
                  title={ch.type === "voice" ? "Doble click para unirte al canal de voz" : undefined}
                >
                  <span aria-hidden="true">{ch.type === "voice" ? "🔊" : "#"}</span>
                  <span className="channel-name">{ch.name}</span>
                  {!!unread[ch.id] && (
                    <span className="channel-unread" aria-label={`${unread[ch.id]} sin leer`}>
                      {unread[ch.id] > 99 ? "99+" : unread[ch.id]}
                    </span>
                  )}
                </button>
                {canManage && (
                  <button
                    type="button"
                    className="icon-btn channel-delete"
                    title={`Editar canal ${ch.name}`}
                    aria-label={`Editar canal ${ch.name}`}
                    onClick={() => {
                      setEditChannelTarget(ch);
                      setEditChannelName(ch.name);
                      setEditChannelTopic(ch.topic);
                      setModalError(null);
                    }}
                  >
                    ✏️
                  </button>
                )}
                {canManage && (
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
                    ✕
                  </button>
                )}
                </div>
                {ch.type === "voice" && voiceUsers.some((v) => v.channel_id === ch.id) && (
                  <ul className="voice-users" aria-label={`Conectados en ${ch.name}`}>
                    {voiceUsers.filter((v) => v.channel_id === ch.id).map((v) => {
                      const member = members.find((m) => m.id === v.user_id);
                      const isMe = v.client_id === myClientIdRef.current;
                      return (
                        <li
                          key={v.client_id}
                          className={`voice-users__row${(speaking[v.client_id === myClientIdRef.current ? "me" : peerKey(v.user_id, v.client_id)] || !!speakingUsers[peerKey(v.user_id, v.client_id)]) ? " voice-users__row--speaking" : ""}`}
                          onContextMenu={(e) => openCtxMenu(e, {
                            id: v.user_id,
                            username: member?.username ?? "",
                            display_name: member?.display_name ?? `Usuario ${v.user_id}`,
                            avatar_url: member?.avatar_url,
                            name_color: member?.name_color,
                          })}
                        >
                          <span className={`avatar-wrap${(speaking[v.client_id === myClientIdRef.current ? "me" : peerKey(v.user_id, v.client_id)] || !!speakingUsers[peerKey(v.user_id, v.client_id)]) ? " avatar-wrap--speaking" : ""}`}>
                            <Avatar name={member?.display_name ?? `Usuario ${v.user_id}`} size="sm" src={member?.avatar_url ?? undefined} />
                          </span>
                          {remoteVideos[peerKey(v.user_id, v.client_id)] && (
                            isMe ? (
                              <span className="voice-users__share" aria-label="Compartiendo pantalla">🖥️</span>
                            ) : (
                              <button
                                type="button"
                                className="icon-btn voice-users__share-btn"
                                title={`Ver pantalla de ${member?.display_name ?? "este usuario"}`}
                                aria-label={`Ver pantalla de ${member?.display_name ?? "este usuario"}`}
                                onClick={() => {
                                  setHiddenShares((prev) => ({ ...prev, [peerKey(v.user_id, v.client_id)]: false }));
                                  setWatchingKey(peerKey(v.user_id, v.client_id));
                                  setSelectedChannelId(v.channel_id);
                                }}
                              >
                                🖥️
                              </button>
                            )
                          )}
                          <span className="voice-users__name" style={member?.name_color ? { color: member.name_color } : undefined}>
                            {member?.display_name ?? member?.username ?? `Usuario ${v.user_id}`}
                            {(isMe ? (muted || deafened || forcedMute) : !!mutedPeers[peerKey(v.user_id, v.client_id)]) && <MicIcon off />}
                          </span>
                          {(isMe ? yellActive : !!yellUsers[peerKey(v.user_id, v.client_id)]) && (
                            <span className="voice-users__yell" aria-label="Gritando (yell) a todo el servidor">🗣️</span>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        </div>

        <div className="user-bar">
          <Avatar name={user.display_name} size="sm" src={user.avatar_url ?? undefined} />
          <div className="user-bar__info">
            <span className="user-bar__name" style={user.name_color ? { color: user.name_color } : undefined}>{user.display_name}</span>
            <span className="user-bar__handle">@{user.username}</span>
          </div>
          <button
            type="button"
            className="icon-btn"
            title="Configuración"
            aria-label="Abrir configuración"
            onClick={() => { setAudioSettingsOpen(true); void refreshAudioDevices(); }}
          >
            ⚙️
          </button>
          <Button type="button" variant="ghost" size="sm" onClick={onLogout} aria-label="Cerrar sesión" title="Cerrar sesión">
            ⏻
          </Button>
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
              {currentChannel ? `${currentChannel.type === "voice" ? "🔊" : "#"} ${currentChannel.name}` : "DSlite"}
            </span>
            {currentChannel?.topic && <span className="main-header__topic">{currentChannel.topic}</span>}
          </div>
          <Badge tone={wsBadge.tone}>{wsBadge.text}</Badge>
        </header>

        {error && (
          <div className="main-alert">
            <Alert tone="danger" title="Algo no salió bien" onDismiss={() => setError(null)}>{error}</Alert>
          </div>
        )}



        {!currentServer ? (
          <div className="main-empty">
            <span className="main-empty__emoji" aria-hidden="true">👋</span>
            <h2>Todavía no tenés servidores</h2>
            <p>Creá uno con el botón <strong>+</strong> del riel izquierdo: se crea con un canal <strong>#general</strong> automático.</p>
            <Button type="button" onClick={() => { setModalError(null); setServerModalOpen(true); }}>Crear mi primer servidor</Button>
          </div>
        ) : currentChannel?.type === "voice" ? (
          <div className="voice-lobby">
            <span className="main-empty__emoji" aria-hidden="true">🔊</span>
            <h2>Canal de voz: {currentChannel.name}</h2>
            <p className="voice-lobby__hint">
              {joinedVoiceId === currentChannel.id
                ? othersInVoice > 0
                  ? `Estás conectado con ${othersInVoice} usuario${othersInVoice === 1 ? "" : "s"} 🎙️`
                  : "Estás conectado 🎙️ — esperando a otros…"
                : "Unite para hablar con los demás miembros en vivo."}
            </p>

            {voiceError && (
              <Alert tone="danger" title="Voz" onDismiss={() => setVoiceError(null)}>{voiceError}</Alert>
            )}

            <ul className="voice-lobby__users">
              {voiceUsers.filter((v) => v.channel_id === currentChannel.id).length === 0 && (
                <li className="voice-lobby__empty">Todavía no hay nadie conectado.</li>
              )}
              {voiceUsers.filter((v) => v.channel_id === currentChannel.id).map((v) => {
                const member = members.find((m) => m.id === v.user_id);
                const isMe = v.client_id === myClientIdRef.current;
                const isSpeaking = speaking[isMe ? "me" : peerKey(v.user_id, v.client_id)] || !!speakingUsers[peerKey(v.user_id, v.client_id)];
                // Solo si yo también estoy en este canal tengo conexión con el otro.
                const link = !isMe && joinedVoiceId === currentChannel.id && v.user_id !== user.id
                  ? peerStatus[peerKey(v.user_id, v.client_id)] ?? "new"
                  : null;
                const linkLabel = link === "failed" || link === "disconnected" ? "sin conexión"
                  : link === "new" || link === "connecting" ? "conectando…" : null;
                const peerMuted = !!mutedPeers[peerKey(v.user_id, v.client_id)];
                return (
                  <li
                    key={v.client_id}
                    className={`voice-lobby__user${isSpeaking ? " voice-lobby__user--speaking" : ""}`}
                    onContextMenu={(e) => openCtxMenu(e, {
                      id: v.user_id,
                      username: member?.username ?? "",
                      display_name: member?.display_name ?? `Usuario ${v.user_id}`,
                      avatar_url: member?.avatar_url,
                      name_color: member?.name_color,
                    })}
                  >
                    <span className={`avatar-wrap${isSpeaking ? " avatar-wrap--speaking" : ""}`}>
                      <Avatar name={member?.display_name ?? `Usuario ${v.user_id}`} size="md" src={member?.avatar_url ?? undefined} />
                    </span>
                    <span className="voice-lobby__user-name" style={member?.name_color ? { color: member.name_color } : undefined}>
                      {member?.display_name ?? member?.username ?? `Usuario ${v.user_id}`}
                      {isMe ? " (vos)" : ""}
                    </span>
                    {linkLabel && (
                      <span className={`voice-lobby__link voice-lobby__link--${link === "failed" || link === "disconnected" ? "bad" : "pending"}`}>
                        {linkLabel}
                      </span>
                    )}
                    {(isMe ? yellActive : !!yellUsers[peerKey(v.user_id, v.client_id)]) && (
                      <span className="voice-lobby__yell-badge">🗣️ YELL</span>
                    )}
                    {remoteVideos[peerKey(v.user_id, v.client_id)] && (
                      isMe ? (
                        <span className="voice-lobby__share-badge">🖥️ Compartiendo</span>
                      ) : (
                        <button
                          type="button" className="voice-lobby__share-btn"
                          title={`Ver la pantalla de ${member?.display_name ?? "este usuario"}`}
                          aria-label={`Ver la pantalla de ${member?.display_name ?? "este usuario"}`}
                          onClick={() => {
                            setHiddenShares((prev) => ({ ...prev, [peerKey(v.user_id, v.client_id)]: false }));
                            setWatchingKey(peerKey(v.user_id, v.client_id));
                          }}
                        >
                          🖥️ {hiddenShares[peerKey(v.user_id, v.client_id)] ? "Mostrar pantalla" : "Ver pantalla"}
                        </button>
                      )
                    )}
                    {!isMe && canManage && member && !(currentServer?.role === "admin" && member.role === "owner") && (
                      <span className="voice-lobby__user-actions">
                        {!(currentServer?.role === "admin" && member.role === "admin") && (
                          <button
                            type="button"
                            className={`icon-btn${peerMuted ? " icon-btn--danger" : ""}`}
                            title={peerMuted ? `Reactivar el micrófono a ${member.display_name}` : `Silenciar a ${member.display_name}`}
                            aria-label={peerMuted ? `Reactivar el micrófono a ${member.display_name}` : `Silenciar a ${member.display_name}`}
                            onClick={() => { void toggleUserMute(v.user_id, !peerMuted); }}
                          >
                            <MicIcon off={peerMuted} />
                          </button>
                        )}
                        <button
                          type="button"
                          className="icon-btn"
                          title={`Mover a ${member.display_name} a otro canal`}
                          aria-label={`Mover a ${member.display_name} a otro canal`}
                          onClick={() => openMoveModal(v)}
                        >
                          ➡️
                        </button>
                      </span>
                    )}
                    {isMe && (
                      <span className="voice-lobby__user-actions">
                        <button
                          type="button"
                          className={`icon-btn${muted || deafened || forcedMute ? " icon-btn--danger" : ""}`}
                          disabled={deafened || forcedMute}
                          title={muted ? "Activar micrófono" : "Silenciar micrófono"}
                          aria-label={muted ? "Activar micrófono" : "Silenciar micrófono"}
                          onClick={toggleMute}
                        >
                          <MicIcon off={muted || deafened || forcedMute} />
                        </button>
                        <button
                          type="button"
                          className={`icon-btn${deafened ? " icon-btn--danger" : ""}`}
                          title={deafened ? "Volver a escuchar" : "Ensordecer (sin audio)"}
                          aria-label={deafened ? "Volver a escuchar" : "Ensordecer (sin audio)"}
                          onClick={toggleDeafen}
                        >
                          <SpeakerIcon off={deafened} />
                        </button>
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>

            {anyShares && (
              <div className="voice-stage-wrap">
                {focusedStream && focusedShareKey && (
                  <div className="voice-stage" ref={stageRef}>
                    <video
                      className="voice-stage__video"
                      autoPlay
                      muted={focusedShareKey === "me"}
                      playsInline
                      ref={(el) => { if (el && el.srcObject !== focusedStream) el.srcObject = focusedStream; }}
                    />
                    <div className="voice-stage__bar">
                      <span className={`avatar-wrap${focusedShareKey && (speaking[focusedShareKey === "me" ? "me" : focusedShareKey] || !!speakingUsers[focusedShareKey]) ? " avatar-wrap--speaking" : ""}`}>
                        <Avatar name={focusedName} size="sm" src={focusedAvatar ?? undefined} />
                      </span>
                      <span style={focusedColor ? { color: focusedColor } : undefined}>{focusedName}</span>
                      <span className="voice-stage__spacer" />
                      {focusedShareKey !== "me" && (
                        <input
                          type="range"
                          className="voice-stage__volume"
                          min={0} max={100} step={1}
                          value={Math.round((screenVolumes[Number(focusedShareKey.split(":")[0])] ?? 1) * 100)}
                          aria-label="Volumen de esta transmisión"
                          title="Volumen de esta transmisión"
                          onChange={(e) => {
                            const uid = Number(focusedShareKey.split(":")[0]);
                            setScreenVolumes((prev) => ({ ...prev, [uid]: parseFloat(e.target.value) / 100 }));
                          }}
                        />
                      )}
                      <button
                        type="button" className="icon-btn" title="Pantalla completa" aria-label="Ver en pantalla completa"
                        onClick={() => {
                          const el = stageRef.current;
                          if (!el) return;
                          if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
                          else void el.requestFullscreen().catch(() => undefined);
                        }}
                      >
                        ⛶
                      </button>
                      <button type="button" className="icon-btn" title="Dejar de ver" aria-label="Dejar de ver" onClick={() => setWatchingKey(null)}>
                        ✕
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
                            <Avatar name={user.display_name} size="sm" src={user.avatar_url ?? undefined} />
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
                            onClick={() => setWatchingKey(key)}
                          >
                            <video
                              autoPlay playsInline
                              ref={(el) => { if (el && el.srcObject !== stream) el.srcObject = stream; }}
                            />
                            <span className="voice-video-tile__label">
                              <Avatar name={owner?.display_name ?? nameOf(Number(key.split(":")[0]))} size="sm" src={owner?.avatar_url ?? undefined} />
                              <span style={owner?.name_color ? { color: owner.name_color } : undefined}>
                                {owner?.display_name ?? nameOf(Number(key.split(":")[0]))}
                              </span>
                            </span>
                          </button>
                          <button
                            type="button" className="icon-btn voice-video-tile__hide" title="Ocultar pantalla" aria-label={`Ocultar pantalla de ${nameOf(Number(key.split(":")[0]))}`}
                            onClick={() => setHiddenShares((prev) => ({ ...prev, [key]: true }))}
                          >
                            🙈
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
                            {(screenVolumes[Number(key.split(":")[0])] ?? 1) === 0 ? "🔇" : "🔊"}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            )}

            <div className="voice-lobby__actions">
              {joinedVoiceId === currentChannel.id ? (
                <>
                  <Button type="button" variant={muted ? "danger" : "secondary"} disabled={deafened || forcedMute} onClick={toggleMute}>
                    <MicIcon off={muted} /> {muted ? "Activar micrófono" : "Silenciar"}
                  </Button>
                  <Button type="button" variant={deafened ? "danger" : "secondary"} onClick={toggleDeafen}>
                    <SpeakerIcon off={deafened} /> {deafened ? "Dejar de ensordecer" : "Ensordecer"}
                  </Button>
                  <Button
                    type="button" variant={screenStream ? "danger" : "secondary"}
                    onClick={() => { void toggleScreenShare(); }}
                  >
                    {screenStream ? "⏹️ Dejar de compartir" : "🖥️ Compartir pantalla"}
                  </Button>
                  <Button type="button" variant="danger" onClick={() => leaveVoice()}>
                    Salir del canal
                  </Button>
                </>
              ) : (
                <Button type="button" loading={joiningVoice} onClick={() => { void joinVoice(currentChannel); }}>
                  {joinedVoiceId !== null ? "Cambiarme a este canal" : "Unirme al canal de voz"}
                </Button>
              )}
            </div>

            <Button
              type="button" variant="outline"
              onClick={() => { setInviteTargetId(null); setModalError(null); setInviteOpen(true); }}
            >
              📨 Invitar a un usuario a este canal
            </Button>

            <p className="voice-lobby__note">
              Audio peer-to-peer (WebRTC) entre los conectados. El navegador va a pedir permiso de micrófono.
              Tip: doble click en el canal de la lista también te une directo.
              Compartiendo una <strong>pestaña</strong>, su audio también se escucha; pantalla/ventana no traen audio del sistema.
              {audioSettings.pttEnabled && (
                <> Estás en modo <strong>pulsar para hablar</strong> ({audioSettings.pttKey || "sin tecla asignada"}): mantenela para que te escuchen.</>
              )}
            </p>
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
                const canDelete = isOwn || canManage;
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
                    className={`message${grouped ? " message--grouped" : ""}`}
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
                          {msgDate(m.created_at).toLocaleTimeString("es-AR", { hour: "2-digit", minute: "2-digit" })}
                        </time>
                      </span>
                    ) : (
                      <Avatar name={m.author?.display_name ?? m.author?.username ?? "?"} size="sm" src={m.author?.avatar_url ?? undefined} />
                    )}
                    <div className="message__body">
                      {!grouped && (
                      <header className="message__head">
                        <span className="message__author" style={m.author?.name_color ? { color: m.author.name_color } : undefined}>{m.author?.display_name ?? "Usuario eliminado"}</span>
                        <time className="message__time" dateTime={m.created_at}>{formatTime(m.created_at)}</time>
                        {m.edited_at && <span className="message__edited">(editado)</span>}
                      </header>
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
                        <p className="message__content">{m.content}</p>
                      )}

                      {editingId !== m.id && (isOwn || canDelete) && (
                        <div className="message__actions">
                          {isOwn && (
                            <Button
                              type="button" variant="ghost" size="sm"
                              onClick={() => { setEditingId(m.id); setEditDraft(m.content); }}
                            >
                              Editar
                            </Button>
                          )}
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
                ✍️{" "}
                {typingNames.length === 1
                  ? `${typingNames[0]} está escribiendo…`
                  : typingNames.length === 2
                    ? `${typingNames[0]} y ${typingNames[1]} están escribiendo…`
                    : `${typingNames[0]} y ${typingNames.length - 1} más están escribiendo…`}
              </p>
            )}

            <form className="composer" onSubmit={handleSend}>
              <label className="sr-only" htmlFor="composer-input">Escribir mensaje en {currentChannel.name}</label>
              <textarea
                id="composer-input"
                className="composer__input"
                value={draft}
                rows={1}
                maxLength={2000}
                placeholder={`Mensaje en #${currentChannel.name} (Enter para enviar)`}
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
              <span className="composer__count" aria-hidden="true">{draft.length}/2000</span>
              <Button type="submit" loading={sending} disabled={!draft.trim()}>Enviar</Button>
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
          {canManage && (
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
                <Avatar name={m.display_name} size="sm" src={m.avatar_url ?? undefined} />
                <div className="member-row__info">
                  <span className="member-row__name" style={m.name_color ? { color: m.name_color } : undefined}>
                    {m.display_name}
                    {m.id === user.id && <span className="member-row__you"> (vos)</span>}
                  </span>
                  <span className="member-row__handle">@{m.username}</span>
                  <span className={`member-row__role member-row__role--${m.role}`}>{ROLE_LABEL[m.role]}</span>
                </div>
                {canManage && m.id !== user.id && m.role !== "owner" && (
                  <button
                    type="button"
                    className={`icon-btn${m.can_yell ? " icon-btn--active" : ""}`}
                    title={m.can_yell ? `Quitar yell a ${m.display_name}` : `Dar permiso de yell a ${m.display_name}`}
                    aria-label={m.can_yell ? `Quitar yell a ${m.display_name}` : `Dar permiso de yell a ${m.display_name}`}
                    aria-pressed={!!m.can_yell}
                    onClick={() => { void toggleYellGrant(m); }}
                  >
                    🗣️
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
                    📞
                  </button>
                )}
                {canManage && m.id !== user.id && m.role !== "owner" && (
                  <button
                    type="button"
                    className={`icon-btn${m.role === "admin" ? " icon-btn--active" : ""}`}
                    title={m.role === "admin" ? `Quitar administrador a ${m.display_name}` : `Hacer administrador a ${m.display_name}`}
                    aria-label={m.role === "admin" ? `Quitar administrador a ${m.display_name}` : `Hacer administrador a ${m.display_name}`}
                    aria-pressed={m.role === "admin"}
                    onClick={() => { void toggleMemberRole(m); }}
                  >
                    {m.role === "admin" ? "🛡️" : "👑"}
                  </button>
                )}
                {canManage && m.id !== user.id && (
                  <button
                    type="button"
                    className="icon-btn"
                    title={`Expulsar a ${m.display_name}`}
                    aria-label={`Expulsar a ${m.display_name}`}
                    onClick={() =>
                      setConfirm({
                        title: `¿Expulsar a ${m.display_name}?`,
                        body: `@${m.username} dejará de ser miembro de ${currentServer.name}.`,
                        action: async () => {
                          await api.removeMember(currentServer.id, m.id);
                          setMembers((prev) => prev.filter((p) => p.id !== m.id));
                        },
                      })
                    }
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
            <Avatar name={dmCall.peerName} size="lg" src={dmCall.peerAvatar ?? undefined} />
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
      </Modal>

      <Modal
        open={audioSettingsOpen}
        onClose={() => setAudioSettingsOpen(false)}
        title="Configuración"
        footer={
          <Button type="button" onClick={() => setAudioSettingsOpen(false)}>Listo</Button>
        }
      >
        <div className="audio-settings">
          <span className="profile-field-label">Perfil</span>
          <div className="profile-avatar-row">
            <Avatar name={user.display_name} size="lg" src={user.avatar_url ?? undefined} />
            <div className="profile-avatar-row__actions">
              <Button
                type="button" variant="secondary" size="sm"
                onClick={() => {
                  setProfileName(user.display_name);
                  setProfileColor(user.name_color ?? null);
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

          <span className="profile-field-label">Sonido</span>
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
          {canPickOutput && (
            <Select
              label="Parlantes / salida de audio"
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
          )}

          <div className="audio-settings__row">
            <label htmlFor="audio-mic-gain">Ganancia del micrófono</label>
            <span>{Math.round(audioSettings.micGain * 100)}%</span>
          </div>
          <input
            id="audio-mic-gain"
            type="range" min={0.5} max={2} step={0.05}
            value={audioSettings.micGain}
            onChange={(e) => setAudioSettings((s) => ({ ...s, micGain: parseFloat(e.target.value) }))}
          />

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
            description="Iguala tu volumen automáticamente. Desactivála si te escuchan muy bajo."
            checked={audioSettings.autoGainControl}
            onChange={(e) => setAudioSettings((s) => ({ ...s, autoGainControl: e.target.checked }))}
          />

          <div className="audio-settings__section">
            <span className="profile-field-label">Modo de micrófono</span>
            <label className="audio-settings__radio">
              <input
                type="radio" name="mic-mode"
                checked={!audioSettings.pttEnabled}
                onChange={() => setAudioSettings((s) => ({ ...s, pttEnabled: false }))}
              />
              Siempre abierto (se escucha cuando no estás silenciado)
            </label>
            <label className="audio-settings__radio">
              <input
                type="radio" name="mic-mode"
                checked={audioSettings.pttEnabled}
                onChange={() => setAudioSettings((s) => ({ ...s, pttEnabled: true }))}
              />
              Pulsar para hablar (push-to-talk)
            </label>
          </div>

          <p className="modal-hint">
            Para que un atajo funcione con DSlite en segundo plano (bandeja), combinálo con Ctrl o Alt (p. ej. Ctrl+M) o usá una tecla F. Las teclas sueltas no se bloquean en otras apps: funcionan solo con DSlite en primer plano.
          </p>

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
          <Avatar name={profileName || user.display_name} size="lg" src={user.avatar_url ?? undefined} />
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
                  <Avatar name={m.display_name} size="sm" src={m.avatar_url ?? undefined} />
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
                <Avatar name={f.user.display_name} size="md" src={f.user.avatar_url ?? undefined} />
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
              <Avatar name={ctxMenu.snap.display_name} size="sm" src={ctxMenu.snap.avatar_url ?? undefined} />
              <div className="ctx-menu__head-info">
                <strong style={ctxMenu.snap.name_color ? { color: ctxMenu.snap.name_color } : undefined}>{ctxMenu.snap.display_name}</strong>
                <span>@{ctxMenu.snap.username}{ctxMember ? ` · ${ROLE_LABEL[ctxMember.role]}` : ""}</span>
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
                  setHiddenShares((prev) => ({ ...prev, [ctxShareKey]: false }));
                  setWatchingKey(ctxShareKey);
                  if (ctxVoice) setSelectedChannelId(ctxVoice.channel_id);
                })}
                {ctxCanMute && ctxItem(ctxMuted ? "🔊 Reactivar micrófono de usuario" : "🔇 Silenciar usuario", () => {
                  void toggleUserMute(ctxMenu.snap.id, !ctxMuted);
                })}
                {ctxCanModerate && ctxVoice && ctxItem("➡️ Mover de canal", () => openMoveModal(ctxVoice))}
                {ctxCanModerate && ctxItem(
                  ctxMember?.role === "admin" ? "🛡️ Quitar administrador" : "👑 Hacer administrador",
                  () => { if (ctxMember) void toggleMemberRole(ctxMember); },
                )}
                {ctxCanModerate && ctxItem(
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
