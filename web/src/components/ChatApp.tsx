import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { Alert, Avatar, Badge, Button, Input, Modal, Select, type BadgeTone } from "@ds/components/index.ts";
import {
  ApiError,
  api,
  getToken,
  websocketUrl,
  type Channel,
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

type SignalKind = "offer" | "answer" | "ice";

interface SignalData {
  from_user_id: number;
  from_client_id: number;
  kind: SignalKind;
  payload: unknown;
}

function peerKey(userId: number, clientId: number): string {
  return `${userId}:${clientId}`;
}

interface ConfirmState {
  title: string;
  body: string;
  action: () => Promise<void>;
}

const ROLE_LABEL: Record<MemberRole, string> = { owner: "Propietario", admin: "Admin", member: "Miembro" };
const ROLE_TONE: Record<MemberRole, BadgeTone> = { owner: "brand", admin: "warning", member: "neutral" };

function initials(name: string): string {
  return name.trim().split(/\s+/).slice(0, 2).map((w) => w[0]?.toUpperCase()).join("") || "?";
}

function formatTime(raw: string): string {
  // SQLite guarda "YYYY-MM-DD HH:MM:SS" en UTC: lo parseamos como tal.
  const date = new Date(raw.includes("T") ? raw : `${raw.replace(" ", "T")}Z`);
  if (Number.isNaN(date.getTime())) return raw;
  return date.toLocaleString("es-AR", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
}

interface ChatAppProps {
  user: User;
  theme: "dark" | "light";
  onToggleTheme: () => void;
  onLogout: () => void;
}

export function ChatApp({ user, theme, onToggleTheme, onLogout }: ChatAppProps) {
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

  const selectedServerIdRef = useRef<number | null>(null);
  const selectedChannelIdRef = useRef<number | null>(null);
  const messagesRef = useRef<HTMLDivElement>(null);
  const forceScrollRef = useRef(false);
  const wsRef = useRef<WebSocket | null>(null);
  const myClientIdRef = useRef<number | null>(null);
  const joinedVoiceRef = useRef<{ serverId: number; channelId: number } | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const peersRef = useRef<Map<string, RTCPeerConnection>>(new Map());

  useEffect(() => { selectedServerIdRef.current = selectedServerId; }, [selectedServerId]);
  useEffect(() => { selectedChannelIdRef.current = selectedChannelId; }, [selectedChannelId]);

  const currentServer = servers.find((s) => s.id === selectedServerId) ?? null;
  const currentChannel = channels.find((c) => c.id === selectedChannelId) ?? null;
  const canManage = currentServer?.role === "owner" || currentServer?.role === "admin";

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

  function closePeer(key: string) {
    const pc = peersRef.current.get(key);
    if (pc) {
      pc.close();
      peersRef.current.delete(key);
    }
    setRemoteStreams((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }

  function createPeerConnection(userId: number, clientId: number, initiator: boolean): RTCPeerConnection {
    const key = peerKey(userId, clientId);
    const existing = peersRef.current.get(key);
    if (existing) return existing;

    const pc = new RTCPeerConnection({ iceServers: [{ urls: "stun:stun.l.google.com:19302" }] });
    peersRef.current.set(key, pc);

    const stream = localStreamRef.current;
    if (stream) stream.getTracks().forEach((track) => pc.addTrack(track, stream));

    pc.onicecandidate = (e) => {
      if (e.candidate) sendSignal(clientId, "ice", e.candidate.toJSON());
    };
    pc.ontrack = (e) => {
      const remote = e.streams[0];
      if (remote) setRemoteStreams((prev) => ({ ...prev, [key]: remote }));
    };

    if (initiator) {
      // Solo quien recién entró inicia la conexión (ver VOICE_PEERS): sin glare.
      void pc.createOffer()
        .then((offer) => pc.setLocalDescription(offer))
        .then(() => {
          if (pc.localDescription) sendSignal(clientId, "offer", pc.localDescription.toJSON());
        })
        .catch(() => setVoiceError("No se pudo iniciar la conexión de voz con un usuario."));
    }
    return pc;
  }

  async function handleSignal(d: SignalData) {
    if (!joinedVoiceRef.current) return;
    const key = peerKey(d.from_user_id, d.from_client_id);
    try {
      if (d.kind === "offer") {
        const pc = peersRef.current.get(key) ?? createPeerConnection(d.from_user_id, d.from_client_id, false);
        await pc.setRemoteDescription(d.payload as RTCSessionDescriptionInit);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        if (pc.localDescription) sendSignal(d.from_client_id, "answer", pc.localDescription.toJSON());
      } else if (d.kind === "answer") {
        const pc = peersRef.current.get(key);
        if (pc) await pc.setRemoteDescription(d.payload as RTCSessionDescriptionInit);
      } else if (d.kind === "ice" && d.payload) {
        const pc = peersRef.current.get(key);
        if (pc) await pc.addIceCandidate(d.payload as RTCIceCandidateInit);
      }
    } catch {
      // Señalización tardía/duplicada (ej.: el otro ya salió): se ignora.
    }
  }

  function leaveVoice() {
    peersRef.current.forEach((pc) => pc.close());
    peersRef.current.clear();
    setRemoteStreams({});
    localStreamRef.current?.getTracks().forEach((track) => track.stop());
    localStreamRef.current = null;
    if (joinedVoiceRef.current) sendWs("VOICE_LEAVE", {});
    joinedVoiceRef.current = null;
    setJoinedVoiceId(null);
    setMuted(false);
    setVoiceUsers((prev) => prev.filter((v) => v.client_id !== myClientIdRef.current));
  }

  async function joinVoice(channel: Channel) {
    const serverId = selectedServerIdRef.current;
    if (!serverId || joiningVoice) return;
    if (joinedVoiceRef.current?.channelId === channel.id) return;
    setVoiceError(null);
    setJoiningVoice(true);
    try {
      if (!localStreamRef.current) {
        localStreamRef.current = await navigator.mediaDevices.getUserMedia({ audio: true });
      }
      // Si venía de otro canal, las conexiones viejas ya no sirven.
      peersRef.current.forEach((pc) => pc.close());
      peersRef.current.clear();
      setRemoteStreams({});
      if (joinedVoiceRef.current) sendWs("VOICE_LEAVE", {});

      joinedVoiceRef.current = { serverId, channelId: channel.id };
      setJoinedVoiceId(channel.id);
      setMuted(false);
      localStreamRef.current.getAudioTracks().forEach((track) => { track.enabled = true; });
      sendWs("VOICE_JOIN", { server_id: serverId, channel_id: channel.id });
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

  function toggleMute() {
    const next = !muted;
    localStreamRef.current?.getAudioTracks().forEach((track) => { track.enabled = !next; });
    setMuted(next);
  }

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

  // ── WebSocket: tiempo real + reconexión simple ─────────────────────────────
  useEffect(() => {
    const token = getToken();
    if (!token) return;
    let ws: WebSocket | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let closed = false;

    const upsertMessage = (m: Message) =>
      setMessages((prev) => {
        if (prev.some((p) => p.id === m.id)) return prev.map((p) => (p.id === m.id ? m : p));
        return m.channel_id === selectedChannelIdRef.current ? [...prev, m] : prev;
      });

    function connect() {
      if (closed) return;
      setWsStatus("connecting");
      ws = new WebSocket(websocketUrl(token!));
      wsRef.current = ws;
      ws.onmessage = (e) => {
        const evt = JSON.parse(String(e.data)) as { type: string; data: unknown };
        const data = evt.data;
        switch (evt.type) {
          case "READY": {
            setWsStatus("connected");
            myClientIdRef.current = (data as { client_id: number }).client_id;
            // Si me reconecto estando en un canal de voz, el socket anterior
            // murió: cierro los peers viejos y re-entro (VOICE_PEERS reinicia
            // las conexiones como cuando me uní por primera vez).
            const joined = joinedVoiceRef.current;
            if (joined) {
              peersRef.current.forEach((pc) => pc.close());
              peersRef.current.clear();
              setRemoteStreams({});
              sendWs("VOICE_JOIN", { server_id: joined.serverId, channel_id: joined.channelId });
            }
            break;
          }
          case "MESSAGE_CREATE":
            upsertMessage(data as Message);
            break;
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
            break;
          }
          case "SERVER_UPDATE": {
            const s = data as Server;
            setServers((prev) => prev.map((sv) => (sv.id === s.id ? { ...sv, name: s.name } : sv)));
            break;
          }
          case "SERVER_MEMBER_ADD": {
            const d = data as { server_id: number; user: User };
            if (d.user.id === user.id) reloadServers().catch(handleError);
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
          case "VOICE_PEERS": {
            const d = data as { server_id: number; channel_id: number; peers: { user_id: number; client_id: number }[] };
            if (d.server_id !== selectedServerIdRef.current || !joinedVoiceRef.current) break;
            setVoiceUsers((prev) => [
              ...prev.filter((v) => v.channel_id !== d.channel_id),
              ...d.peers.map((p) => ({ user_id: p.user_id, client_id: p.client_id, channel_id: d.channel_id })),
            ]);
            // El recién llegado inicia la conexión con cada uno de los presentes.
            d.peers.forEach((p) => {
              if (p.client_id !== myClientIdRef.current) createPeerConnection(p.user_id, p.client_id, true);
            });
            break;
          }
          case "VOICE_STATE": {
            const d = data as { user_id: number; client_id: number; server_id: number; channel_id: number; joined: boolean };
            if (d.server_id !== selectedServerIdRef.current) break;
            if (d.joined) {
              setVoiceUsers((prev) =>
                prev.some((v) => v.client_id === d.client_id)
                  ? prev
                  : [...prev, { user_id: d.user_id, client_id: d.client_id, channel_id: d.channel_id }],
              );
            } else {
              setVoiceUsers((prev) => prev.filter((v) => v.client_id !== d.client_id));
              closePeer(peerKey(d.user_id, d.client_id));
            }
            break;
          }
          case "SIGNAL":
            void handleSignal(data as SignalData);
            break;
          case "VOICE_ERROR": {
            setVoiceError((data as { message: string }).message);
            leaveVoice();
            break;
          }
        }
      };
      ws.onclose = () => {
        if (closed) return;
        setWsStatus("disconnected");
        retry = setTimeout(connect, 2000);
      };
      ws.onerror = () => ws?.close();
    }

    connect();
    return () => {
      closed = true;
      if (retry) clearTimeout(retry);
      wsRef.current = null;
      ws?.close();
    };
  }, [user.id, reloadServers, handleError]);

  // ── Acciones ────────────────────────────────────────────────────────────────
  async function submitCreateServer() {
    if (!newServerName.trim()) return;
    setModalLoading(true);
    setModalError(null);
    try {
      const server = await api.createServer(newServerName.trim());
      setServers((prev) => [...prev, server]);
      setSelectedServerId(server.id);
      setServerModalOpen(false);
      setNewServerName("");
    } catch (err) {
      setModalError(err instanceof ApiError ? err.message : "No se pudo crear el servidor.");
    } finally {
      setModalLoading(false);
    }
  }

  async function submitCreateChannel() {
    if (!selectedServerId || !newChannelName.trim()) return;
    setModalLoading(true);
    setModalError(null);
    try {
      const channel = await api.createChannel(
        selectedServerId, newChannelName.trim(), newChannelType, newChannelTopic.trim(),
      );
      setChannels((prev) => [...prev, channel]);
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
    if (e.key === "Enter") { e.preventDefault(); fn(); }
  };

  const wsBadge =
    wsStatus === "connected" ? { tone: "success" as const, text: "● Conectado" }
    : wsStatus === "connecting" ? { tone: "warning" as const, text: "● Conectando…" }
    : { tone: "danger" as const, text: "● Sin conexión" };

  return (
    <div className="app-shell">
      {/* ── Riel de servidores ─────────────────────────────────────────── */}
      <nav className="server-rail" aria-label="Mis servidores">
        <div className="rail-logo" title="Discord-Lite" aria-hidden="true">💬</div>
        {servers.map((s) => (
          <button
            key={s.id}
            type="button"
            className={`rail-server${s.id === selectedServerId ? " rail-server--active" : ""}`}
            title={s.name}
            aria-label={`Servidor ${s.name}`}
            aria-current={s.id === selectedServerId ? "true" : undefined}
            onClick={() => setSelectedServerId(s.id)}
          >
            {initials(s.name)}
          </button>
        ))}
        <button
          type="button"
          className="rail-server rail-server--add"
          title="Crear servidor"
          aria-label="Crear servidor"
          onClick={() => { setModalError(null); setServerModalOpen(true); }}
        >
          +
        </button>
      </nav>

      {/* ── Sidebar: canales + usuario ─────────────────────────────────── */}
      <aside className="sidebar">
        <div className="sidebar-header">
          <span className="sidebar-title">{currentServer?.name ?? "Discord-Lite"}</span>
          {currentServer?.role && <Badge tone={ROLE_TONE[currentServer.role]}>{ROLE_LABEL[currentServer.role]}</Badge>}
        </div>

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
                  onClick={() => setSelectedChannelId(ch.id)}
                >
                  <span aria-hidden="true">{ch.type === "voice" ? "🔊" : "#"}</span>
                  <span className="channel-name">{ch.name}</span>
                </button>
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
                        <li key={v.client_id} className="voice-users__row">
                          <Avatar name={member?.display_name ?? `Usuario ${v.user_id}`} size="sm" />
                          <span className="voice-users__name">
                            {member?.display_name ?? member?.username ?? `Usuario ${v.user_id}`}
                            {isMe && muted && <span aria-label="Silenciado"> 🔇</span>}
                          </span>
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
          <Avatar name={user.display_name} size="sm" />
          <div className="user-bar__info">
            <span className="user-bar__name">{user.display_name}</span>
            <span className="user-bar__handle">@{user.username}</span>
          </div>
          <button
            type="button"
            className="icon-btn"
            onClick={onToggleTheme}
            title={theme === "dark" ? "Tema claro" : "Tema oscuro"}
            aria-label={theme === "dark" ? "Cambiar a tema claro" : "Cambiar a tema oscuro"}
          >
            {theme === "dark" ? "☀️" : "🌙"}
          </button>
          <Button type="button" variant="ghost" size="sm" onClick={onLogout} aria-label="Cerrar sesión">
            Salir
          </Button>
        </div>
      </aside>

      {/* ── Área principal ─────────────────────────────────────────────── */}
      <main className="main">
        <header className="main-header">
          <div className="main-header__titles">
            <span className="main-header__channel">
              {currentChannel ? `${currentChannel.type === "voice" ? "🔊" : "#"} ${currentChannel.name}` : "Discord-Lite"}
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
                ? "Estás conectado 🎙️ — hablá cuando quieras."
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
                return (
                  <li key={v.client_id} className="voice-lobby__user">
                    <Avatar name={member?.display_name ?? `Usuario ${v.user_id}`} size="md" />
                    <span>
                      {member?.display_name ?? member?.username ?? `Usuario ${v.user_id}`}
                      {isMe ? (muted ? " 🔇 (vos, silenciado)" : " (vos)") : ""}
                    </span>
                  </li>
                );
              })}
            </ul>

            <div className="voice-lobby__actions">
              {joinedVoiceId === currentChannel.id ? (
                <>
                  <Button type="button" variant={muted ? "danger" : "secondary"} onClick={toggleMute}>
                    {muted ? "🔇 Activar micrófono" : "🎙️ Silenciar"}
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

            <p className="voice-lobby__note">
              Audio peer-to-peer (WebRTC) entre los conectados. El navegador va a pedir permiso de micrófono.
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
              {messages.map((m) => {
                const isOwn = m.author_id === user.id;
                const canDelete = isOwn || canManage;
                return (
                  <article key={m.id} className="message">
                    <Avatar name={m.author?.display_name ?? m.author?.username ?? "?"} size="sm" />
                    <div className="message__body">
                      <header className="message__head">
                        <span className="message__author">{m.author?.display_name ?? "Usuario eliminado"}</span>
                        <time className="message__time" dateTime={m.created_at}>{formatTime(m.created_at)}</time>
                        {m.edited_at && <span className="message__edited">(editado)</span>}
                      </header>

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
                );
              })}
            </div>

            <form className="composer" onSubmit={handleSend}>
              <label className="sr-only" htmlFor="composer-input">Escribir mensaje en {currentChannel.name}</label>
              <textarea
                id="composer-input"
                className="composer__input"
                value={draft}
                rows={1}
                maxLength={2000}
                placeholder={`Mensaje en #${currentChannel.name} (Enter para enviar)`}
                onChange={(e) => setDraft(e.target.value)}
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
              <li key={m.id} className="member-row">
                <Avatar name={m.display_name} size="sm" />
                <div className="member-row__info">
                  <span className="member-row__name">
                    {m.display_name}
                    {m.id === user.id && <span className="member-row__you"> (vos)</span>}
                  </span>
                  <span className="member-row__handle">@{m.username}</span>
                </div>
                <Badge tone={ROLE_TONE[m.role]}>{ROLE_LABEL[m.role]}</Badge>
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
            ref={(el) => {
              if (el && el.srcObject !== stream) el.srcObject = stream;
            }}
          />
        ))}
      </div>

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
        <p className="modal-hint">La persona tiene que estar registrada en Discord-Lite.</p>
        <Input
          label="Username" requiredMark autoFocus
          value={inviteUsername}
          onChange={(e) => setInviteUsername(e.target.value)}
          onKeyDown={enterSubmits(() => { void submitInvite(); })}
          placeholder="Ej.: beto"
        />
      </Modal>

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
