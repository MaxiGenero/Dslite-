// Cliente de la API de DSlite (ver ../README.md para el detalle de rutas).
// En desarrollo todo va al mismo origen: Vite proxea a 127.0.0.1:3000 (vite.config.ts).

export type UserStatus = "online" | "idle" | "dnd" | "invisible";

export interface User {
  id: number;
  username: string;
  display_name: string;
  email?: string | null; // solo viene en las respuestas del propio usuario
  avatar_url?: string | null;
  name_color?: string | null;
  status?: UserStatus;
  status_text?: string;
  created_at?: string;
}

export interface VoiceLocation {
  server_id: number;
  channel_id: number;
  server_name: string | null;
  channel_name: string | null;
}

export type MemberRole = "owner" | "admin" | "member";

export interface Server {
  id: number;
  name: string;
  owner_id: number;
  is_public?: boolean;
  icon_url?: string | null;
  member_count?: number;
  role?: MemberRole;
  permissions?: number;
  created_at?: string;
}

export interface Channel {
  id: number;
  server_id: number;
  name: string;
  type: "text" | "voice";
  topic: string;
  position: number;
  is_private?: boolean;
  slowmode_seconds?: number;
  member_ids?: number[];
  created_at?: string;
}

export interface ReplyPreview {
  id: number;
  content: string;
  author_id: number;
  author_name?: string;
}

export interface Message {
  id: number;
  channel_id: number;
  author_id: number;
  author: User | null;
  content: string;
  reply_to_id?: number | null;
  reply?: ReplyPreview | null;
  pinned_at?: string | null;
  mentions?: number[];
  created_at: string;
  edited_at: string | null;
}

export interface DmMessage {
  id: number;
  from_user_id: number;
  to_user_id: number;
  author: User | null;
  content: string;
  reply_to_id?: number | null;
  reply?: ReplyPreview | null;
  created_at: string;
  edited_at: string | null;
}

export interface Role {
  id: number;
  server_id: number;
  name: string;
  color: string | null;
  permissions: number;
  created_at?: string;
}

export interface Invite {
  code: string;
  server_id: number;
  created_by: number;
  uses: number;
  max_uses: number | null;
  expires_at: string | null;
  link?: string;
  created_at?: string;
}

export interface Member extends User {
  role: MemberRole;
  role_id?: number | null;
  role_name?: string | null;
  role_color?: string | null;
  permissions?: number;
  can_yell?: boolean;
  joined_at?: string;
}

export interface FriendEntry {
  user: User;
  status: "pending" | "accepted";
  requested_by: number;
  online?: boolean;
  voice?: VoiceLocation | null;
}

export interface BanEntry {
  user: User;
  banned_at: string;
}

export interface AuthResponse {
  user: User;
  token: string;
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const TOKEN_KEY = "dslite.token";
const USER_KEY = "dslite.user";
const SERVER_KEY = "dslite.serverUrl";
// Claves previas al renombre a DSlite: se migran solas al leer (no se pierde la sesión).
const LEGACY_KEYS = {
  token: "discord-lite.token",
  user: "discord-lite.user",
  serverUrl: "discord-lite.serverUrl",
};

function storageGet(key: string, legacyKey: string): string | null {
  const value = localStorage.getItem(key);
  if (value !== null) return value;
  const legacy = localStorage.getItem(legacyKey);
  if (legacy !== null) {
    localStorage.setItem(key, legacy);
    localStorage.removeItem(legacyKey);
  }
  return legacy;
}

// URL del servidor API. Orden: lo guardado en el login > VITE_API_URL (build) > mismo origen ("").
// En la web (dev 5173 y producción :3000) queda vacío y todo sigue relativo, como siempre;
// en la app de escritorio (Tauri) se compila con VITE_API_URL=https://<tu-servidor>
// o el usuario lo puede cambiar en la pantalla de acceso.
function normalizeServerUrl(raw: string): string {
  let s = raw.trim().replace(/\/*$/, "");
  if (!s) return "";
  if (!/^(https?|wss?):\/\//i.test(s)) s = `https://${s}`;
  return s;
}

const DEAD_HOST_SUFFIXES = [".onrender.com", ".loca.lt", ".trycloudflare.com"];

function isDeadLegacyUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return DEAD_HOST_SUFFIXES.some((s) => host === s.slice(1) || host.endsWith(s));
  } catch {
    return false;
  }
}

export function getServerUrl(): string {
  // Instalador oficial: el servidor compilado (VITE_API_URL) siempre manda
  // sobre cualquier URL guardada en versiones anteriores.
  const envUrl = normalizeServerUrl(import.meta.env.VITE_API_URL ?? "");
  if (envUrl) return envUrl;
  const stored = storageGet(SERVER_KEY, LEGACY_KEYS.serverUrl);
  if (stored !== null) {
    const normalized = normalizeServerUrl(stored);
    // URLs temporales/muertas (túneles, Render suspendido) se descartan solas.
    if (normalized && isDeadLegacyUrl(normalized)) {
      localStorage.removeItem(SERVER_KEY);
      localStorage.removeItem(LEGACY_KEYS.serverUrl);
      return "";
    }
    return normalized;
  }
  return "";
}

export function setServerUrl(url: string): void {
  localStorage.setItem(SERVER_KEY, normalizeServerUrl(url));
}

function apiBase(): string {
  return getServerUrl();
}

export function getToken(): string | null {
  return storageGet(TOKEN_KEY, LEGACY_KEYS.token);
}

export function getSavedUser(): User | null {
  try {
    const raw = storageGet(USER_KEY, LEGACY_KEYS.user);
    return raw ? (JSON.parse(raw) as User) : null;
  } catch {
    return null;
  }
}

export function saveSession(token: string, user: User): void {
  localStorage.setItem(TOKEN_KEY, token);
  localStorage.setItem(USER_KEY, JSON.stringify(user));
}

export function clearSession(): void {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
  localStorage.removeItem(LEGACY_KEYS.token);
  localStorage.removeItem(LEGACY_KEYS.user);
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const token = getToken();
  const doFetch = () =>
    fetch(`${apiBase()}${path}`, {
      ...init,
      headers: {
        // Sin body (DELETE/GET) no se manda content-type: Fastify rechaza
        // "Body cannot be empty when content-type is set to 'application/json'".
        ...(init?.body ? { "content-type": "application/json" } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...init?.headers,
      },
    });
  let res: Response;
  try {
    res = await doFetch();
  } catch {
    // Corte transitorio (reinicio del servidor, parpadeo de red): un reintento
    // para los métodos idempotentes antes de mostrar error al usuario.
    const method = (init?.method || "GET").toUpperCase();
    if (method === "GET" || method === "PATCH" || method === "DELETE") {
      await new Promise((r) => setTimeout(r, 900));
      try {
        res = await doFetch();
      } catch {
        throw new ApiError(0, "No se pudo conectar con el servidor. Revisá tu conexión e intentá de nuevo.");
      }
    } else {
      throw new ApiError(0, "No se pudo conectar con el servidor. Revisá tu conexión e intentá de nuevo.");
    }
  }
  if (res.status === 204) return undefined as T;
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new ApiError(res.status, data.error ?? `Error ${res.status}`);
  return data as T;
}

const json = (body: unknown): RequestInit => ({ method: "POST", body: JSON.stringify(body) });

export const api = {
  register: (username: string, password: string, displayName: string, email: string) =>
    request<AuthResponse>("/auth/register", json({ username, password, display_name: displayName || undefined, email })),
  login: (username: string, password: string) =>
    request<AuthResponse>("/auth/login", json({ username, password })),
  forgotPassword: (email: string) =>
    request<{ ok: boolean }>("/auth/forgot-password", json({ email })),
  resetPassword: (token: string, newPassword: string) =>
    request<{ ok: boolean }>("/auth/reset-password", json({ token, new_password: newPassword })),
  listFriends: () => request<FriendEntry[]>("/users/me/friends"),
  searchUsers: (q: string) => request<User[]>(`/users/search?q=${encodeURIComponent(q)}`),
  updateMyStatus: (status: UserStatus, statusText: string) =>
    request<User>("/users/me/status", { method: "PATCH", body: JSON.stringify({ status, status_text: statusText }) }),
  listDm: (peerId: number) => request<DmMessage[]>(`/users/me/dm/${peerId}`),
  sendDm: (peerId: number, content: string, replyToId?: number | null) =>
    request<DmMessage>(`/users/me/dm/${peerId}`, json({ content, reply_to_id: replyToId ?? null })),
  editDm: (id: number, content: string) =>
    request<DmMessage>(`/users/me/dm/${id}`, { method: "PATCH", body: JSON.stringify({ content }) }),
  deleteDm: (id: number) => request<void>(`/users/me/dm/${id}`, { method: "DELETE" }),
  sendFriendRequest: (userId: number) =>
    request<{ status: string; user: User }>(`/users/${userId}/friend-request`, { method: "POST", body: "{}" }),
  acceptFriendRequest: (userId: number) =>
    request<{ status: string; user: User }>(`/users/${userId}/friend-accept`, { method: "POST", body: "{}" }),
  removeFriend: (userId: number) => request<void>(`/users/${userId}/friend`, { method: "DELETE" }),
  me: () => request<User>("/users/me"),
  updateMe: (displayName: string, nameColor?: string | null) =>
    request<User>("/users/me", {
      method: "PATCH",
      body: JSON.stringify(nameColor === undefined ? { display_name: displayName } : { display_name: displayName, name_color: nameColor }),
    }),
  uploadAvatar: (dataUrl: string) =>
    request<User>("/users/me/avatar", { method: "PATCH", body: JSON.stringify({ data_url: dataUrl }) }),
  removeAvatar: () => request<User>("/users/me/avatar", { method: "DELETE" }),

  listServers: () => request<Server[]>("/servers"),
  discoverServers: (search: string) =>
    request<Server[]>(`/servers/discover?limit=50${search.trim() ? `&search=${encodeURIComponent(search.trim())}` : ""}`),
  joinServer: (serverId: number) => request<Server>(`/servers/${serverId}/join`, { method: "POST", body: "{}" }),
  createServer: (name: string, isPublic = false) =>
    request<Server>("/servers", json({ name, is_public: isPublic })),
  renameServer: (serverId: number, name: string, isPublic?: boolean) =>
    request<Server>(`/servers/${serverId}`, {
      method: "PATCH",
      body: JSON.stringify(isPublic === undefined ? { name } : { name, is_public: isPublic }),
    }),
  deleteServer: (serverId: number) =>
    request<void>(`/servers/${serverId}`, { method: "DELETE" }),
  setServerIcon: (serverId: number, dataUrl: string) =>
    request<Server>(`/servers/${serverId}/icon`, { method: "PATCH", body: JSON.stringify({ data_url: dataUrl }) }),
  removeServerIcon: (serverId: number) =>
    request<Server>(`/servers/${serverId}/icon`, { method: "DELETE" }),

  listChannels: (serverId: number) => request<Channel[]>(`/servers/${serverId}/channels`),
  createChannel: (
    serverId: number,
    name: string,
    type: "text" | "voice",
    topic: string,
    opts?: { is_private?: boolean; slowmode_seconds?: number; member_ids?: number[] },
  ) => request<Channel>(`/servers/${serverId}/channels`, json({ name, type, topic, ...(opts ?? {}) })),
  deleteChannel: (channelId: number) =>
    request<void>(`/channels/${channelId}`, { method: "DELETE" }),
  updateChannel: (
    channelId: number,
    name: string,
    topic: string,
    opts?: { is_private?: boolean; slowmode_seconds?: number; member_ids?: number[] },
  ) =>
    request<Channel>(`/channels/${channelId}`, {
      method: "PATCH",
      body: JSON.stringify({ name, topic, ...(opts ?? {}) }),
    }),

  listMembers: (serverId: number) => request<Member[]>(`/servers/${serverId}/members`),
  inviteMember: (serverId: number, username: string) =>
    request<{ server_id: number; user: User; role: MemberRole }>(
      `/servers/${serverId}/members`,
      json({ username }),
    ),
  removeMember: (serverId: number, userId: number) =>
    request<void>(`/servers/${serverId}/members/${userId}`, { method: "DELETE" }),
  setMemberRole: (serverId: number, userId: number, role: "admin" | "member") =>
    request<{ server_id: number; user_id: number; role: string }>(
      `/servers/${serverId}/members/${userId}/role`,
      { method: "PATCH", body: JSON.stringify({ role }) },
    ),
  setMemberCustomRole: (serverId: number, userId: number, roleId: number | null) =>
    request<{ server_id: number; user_id: number; role: string; role_id: number | null; permissions: number }>(
      `/servers/${serverId}/members/${userId}/role`,
      { method: "PATCH", body: JSON.stringify({ role_id: roleId }) },
    ),
  listRoles: (serverId: number) => request<Role[]>(`/servers/${serverId}/roles`),
  createRole: (serverId: number, name: string, permissions: number, color?: string | null) =>
    request<Role>(`/servers/${serverId}/roles`, json({ name, permissions, color: color ?? null })),
  updateRole: (serverId: number, roleId: number, patch: { name?: string; permissions?: number; color?: string | null }) =>
    request<Role>(`/servers/${serverId}/roles/${roleId}`, { method: "PATCH", body: JSON.stringify(patch) }),
  deleteRole: (serverId: number, roleId: number) =>
    request<void>(`/servers/${serverId}/roles/${roleId}`, { method: "DELETE" }),
  listBans: (serverId: number) => request<BanEntry[]>(`/servers/${serverId}/bans`),
  banMember: (serverId: number, userId: number) =>
    request<{ ok: boolean }>(`/servers/${serverId}/members/${userId}/ban`, { method: "POST", body: "{}" }),
  unbanMember: (serverId: number, userId: number) =>
    request<void>(`/servers/${serverId}/members/${userId}/ban`, { method: "DELETE" }),
  createInvite: (serverId: number, opts?: { max_uses?: number | null; expires_in_hours?: number | null }) =>
    request<Invite>(`/servers/${serverId}/invites`, json(opts ?? {})),
  listInvites: (serverId: number) => request<Invite[]>(`/servers/${serverId}/invites`),
  revokeInvite: (serverId: number, code: string) =>
    request<void>(`/servers/${serverId}/invites/${code}`, { method: "DELETE" }),
  inviteInfo: (code: string) =>
    request<{ code: string; server: Server; uses: number; max_uses: number | null }>(`/invites/${code}`),
  joinByInvite: (code: string) => request<Server>(`/invites/${code}/join`, { method: "POST", body: "{}" }),
  setYellPermission: (serverId: number, userId: number, canYell: boolean) =>
    request<{ server_id: number; user_id: number; can_yell: boolean }>(
      `/servers/${serverId}/members/${userId}/yell`,
      { method: "PATCH", body: JSON.stringify({ can_yell: canYell }) },
    ),
  moveVoiceUser: (serverId: number, userId: number, channelId: number) =>
    request<{ ok: boolean }>(`/servers/${serverId}/members/${userId}/move-voice`, json({ channel_id: channelId })),
  setVoiceMute: (serverId: number, userId: number, muted: boolean) =>
    request<{ ok: boolean; muted: boolean }>(`/servers/${serverId}/members/${userId}/voice-mute`, json({ muted })),

  listMessages: (channelId: number, before?: number) =>
    request<Message[]>(`/channels/${channelId}/messages?limit=50${before ? `&before=${before}` : ""}`),
  sendMessage: (channelId: number, content: string, replyToId?: number | null) =>
    request<Message>(`/channels/${channelId}/messages`, json({ content, reply_to_id: replyToId ?? null })),
  editMessage: (messageId: number, content: string) =>
    request<Message>(`/messages/${messageId}`, { method: "PATCH", body: JSON.stringify({ content }) }),
  deleteMessage: (messageId: number) =>
    request<void>(`/messages/${messageId}`, { method: "DELETE" }),
  setMessagePinned: (messageId: number, pinned: boolean) =>
    request<Message>(`/messages/${messageId}/pin`, json({ pinned })),
  listPinned: (channelId: number) => request<Message[]>(`/channels/${channelId}/pinned`),
  searchMessages: (serverId: number, q: string) =>
    request<Message[]>(`/servers/${serverId}/search?q=${encodeURIComponent(q)}`),

  /** Servidores STUN/TURN para la voz y la pantalla compartida. */
  rtcConfig: () => request<{ ice_servers: RTCIceServer[] }>("/rtc/config"),
};

/** URL del gateway WebSocket: mismo origen que la API configurada. */
export function websocketUrl(token: string): string {
  const base = getServerUrl();
  if (base) {
    const url = new URL(base);
    const protocol = url.protocol === "http:" || url.protocol === "ws:" ? "ws:" : "wss:";
    return `${protocol}//${url.host}/ws?token=${encodeURIComponent(token)}`;
  }
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}/ws?token=${encodeURIComponent(token)}`;
}
