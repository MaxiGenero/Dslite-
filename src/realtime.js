// WebSocket estilo gateway de Discord: al conectar, el socket queda
// suscripto a los servidores del usuario; cada evento de un servidor
// se difunde solo a sus miembros conectados. En memoria, sin Redis.
//
// Voz (WebRTC peer-to-peer): el hub no transporta audio, solo señalización.
// El cliente entra a un canal de voz con VOICE_JOIN, el hub le devuelve
// VOICE_PEERS (los sockets ya conectados ahí) y anuncia VOICE_STATE al
// servidor. Las ofertas/respuestas WebRTC viajan como SIGNAL dirigido a un
// client_id puntual, y el hub solo lo reenvía si emisor y destino están en
// el mismo canal de voz. Cada pestaña/dispositivo es un client_id distinto.
import { WebSocketServer, WebSocket } from "ws";
import { verifyToken } from "./auth.js";
import { db, memberRole, q, serverIdsOf } from "./db.js";

export class RealtimeHub {
  constructor() {
    // { ws, userId, clientId, serverIds:Set<number>, voice:null|{serverId, channelId} }
    this.clients = new Set();
    this.nextClientId = 1;
  }

  attach(httpServer) {
    const wss = new WebSocketServer({ noServer: true });

    httpServer.on("upgrade", (req, socket, head) => {
      const url = new URL(req.url, "http://localhost");
      if (url.pathname !== "/ws") return socket.destroy();

      const payload = verifyToken(url.searchParams.get("token") || "");
      if (!payload) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        return socket.destroy();
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        const client = {
          ws,
          userId: payload.sub,
          clientId: this.nextClientId++,
          serverIds: new Set(serverIdsOf(payload.sub)),
          voice: null,
          voiceForcedMute: false,
          yelling: false,
          speaking: false,
        };
        this.clients.add(client);

        const cleanup = () => {
          this.leaveVoice(client);
          this.clients.delete(client);
        };

        ws.send(JSON.stringify({ type: "READY", data: { user_id: payload.sub, client_id: client.clientId } }));
        ws.on("message", (raw) => this.handleClientMessage(client, raw));
        ws.on("close", cleanup);
        ws.on("error", cleanup);
        ws.on("pong", () => { ws.isAlive = true; });
      });
    });

    // Heartbeat: detecta conexiones muertas (como el heartbeat de Discord).
    // Al terminate() se dispara "close", que limpia la voz si estaba conectado.
    // Además del ping de protocolo mandamos un PING de aplicación: el cliente
    // lo usa como señal de vida para detectar sockets zombies (red muerta
    // sin evento close, compu suspendida, etc.) y reconectar por su cuenta.
    const timer = setInterval(() => {
      for (const client of this.clients) {
        if (client.ws.isAlive === false) {
          client.ws.terminate();
          continue;
        }
        client.ws.isAlive = false;
        client.ws.ping();
        if (client.ws.readyState === WebSocket.OPEN) {
          client.ws.send(JSON.stringify({ type: "PING", data: {} }));
        }
      }
    }, 30_000);
    timer.unref();

    return wss;
  }

  // Cuando un usuario entra/sale de un servidor, actualizamos sus sockets vivos.
  refreshSubscriptions(userId) {
    const ids = new Set(serverIdsOf(userId));
    for (const client of this.clients) {
      if (client.userId === userId) client.serverIds = ids;
    }
  }

  broadcast(serverId, type, data) {
    const message = JSON.stringify({ type, data });
    for (const client of this.clients) {
      if (client.serverIds.has(serverId) && client.ws.readyState === WebSocket.OPEN) {
        client.ws.send(message);
      }
    }
  }

  send(client, type, data) {
    if (client.ws.readyState === WebSocket.OPEN) client.ws.send(JSON.stringify({ type, data }));
  }

  clientById(clientId) {
    for (const client of this.clients) if (client.clientId === clientId) return client;
    return null;
  }

  handleClientMessage(client, raw) {
    let msg;
    try { msg = JSON.parse(String(raw)); } catch { return; }
    if (msg?.type === "PING") this.send(client, "PONG", {});
    else if (msg?.type === "VOICE_JOIN") this.joinVoice(client, msg.data ?? {});
    else if (msg?.type === "VOICE_LEAVE") this.leaveVoice(client);
    else if (msg?.type === "YELL_START") this.startYell(client, msg.data ?? {});
    else if (msg?.type === "YELL_STOP") this.stopYell(client);
    else if (msg?.type === "SIGNAL") this.forwardSignal(client, msg.data ?? {});
    else if (msg?.type === "TYPING") this.relayTyping(client, msg.data ?? {});
    else if (msg?.type === "SPEAKING") this.relaySpeaking(client, msg.data ?? {});
    else if (msg?.type === "VOICE_INVITE") this.inviteToVoice(client, msg.data ?? {});
    else if (msg?.type === "DM_CALL") this.relayDmCall(client, msg.data ?? {});
    else if (msg?.type === "DM_SIGNAL") this.relayToUser(client, msg.data?.to_user_id, "DM_SIGNAL", msg.data ?? {});
    else if (msg?.type === "DM_HANGUP") this.relayToUser(client, msg.data?.to_user_id, "DM_ENDED", msg.data ?? {});
    // Tipos desconocidos se ignoran (el gateway es solo de lectura salvo voz).
  }

  // "Hablando ahora": relay a todo el servidor para que TODOS vean el anillo
  // de quien habla, sin depender del analizador de audio de cada cliente.
  relaySpeaking(client, data) {
    if (!client.voice) return;
    const serverId = Number(data.server_id);
    const channelId = Number(data.channel_id);
    if (serverId !== client.voice.serverId || channelId !== client.voice.channelId) return;
    client.speaking = Boolean(data.speaking);
    this.broadcast(serverId, "SPEAKING", {
      user_id: client.userId, client_id: client.clientId,
      server_id: serverId, channel_id: channelId, speaking: client.speaking,
    });
  }

  // "Escribiendo…": relay efímero a los miembros del servidor (sin persistir).
  relayTyping(client, data) {
    const serverId = Number(data.server_id);
    const channelId = Number(data.channel_id);
    const channel = Number.isInteger(channelId) ? q.channelById.get(channelId) : null;
    if (!channel || channel.server_id !== serverId) return;
    if (!memberRole(serverId, client.userId)) return;
    this.broadcast(serverId, "TYPING", {
      user_id: client.userId, client_id: client.clientId, server_id: serverId, channel_id: channelId,
    });
  }

  joinVoice(client, data) {
    const serverId = Number(data.server_id);
    const channelId = Number(data.channel_id);
    const fail = (message) => this.send(client, "VOICE_ERROR", { message });

    const channel = Number.isInteger(channelId) ? q.channelById.get(channelId) : null;
    if (!channel || channel.type !== "voice" || channel.server_id !== serverId) {
      return fail("Canal de voz no encontrado");
    }
    if (!memberRole(serverId, client.userId)) return fail("No sos miembro de este servidor");

    if (client.voice && (client.voice.serverId !== serverId || client.voice.channelId !== channelId)) {
      this.leaveVoice(client);
    }
    // Una sola sesión de voz por usuario: si el mismo usuario ya estaba en un
    // canal desde otro dispositivo/pestaña, esa sesión anterior sale (si no,
    // se escucha a sí mismo con delay a través de la otra sesión).
    for (const other of [...this.clients]) {
      if (other !== client && other.userId === client.userId && other.voice) {
        const prev = other.voice;
        other.voice = null;
        this.send(other, "VOICE_ERROR", { message: "Tu sesión de voz se movió a otro dispositivo.", kicked: true });
        this.broadcast(prev.serverId, "VOICE_STATE", {
          user_id: other.userId, client_id: other.clientId,
          server_id: prev.serverId, channel_id: prev.channelId, joined: false,
        });
      }
    }
    client.voice = { serverId, channelId };

    const peers = [...this.clients]
      .filter((c) => c !== client && c.voice?.serverId === serverId && c.voice.channelId === channelId)
      .map((c) => ({ user_id: c.userId, client_id: c.clientId }));
    this.send(client, "VOICE_PEERS", { server_id: serverId, channel_id: channelId, peers });
    this.broadcast(serverId, "VOICE_STATE", {
      user_id: client.userId, client_id: client.clientId,
      server_id: serverId, channel_id: channelId, joined: true,
    });
    // Si alguien está gritando (yell) en otro canal, se entera del nuevo usuario
    // para conectarle audio también a él.
    for (const other of this.clients) {
      if (other !== client && other.yelling && other.voice?.serverId === serverId) {
        this.send(other, "YELL_PEER_JOINED", {
          user_id: client.userId, client_id: client.clientId, server_id: serverId, channel_id: channelId,
        });
      }
    }
  }

  // Yell: el cliente pide gritar a todos los canales de voz del servidor.
  // El hub valida membresía/permiso y le pasa la lista de pares; el audio
  // sigue siendo peer-to-peer (el que grita abre una conexión por par).
  startYell(client, data) {
    const serverId = Number(data?.server_id);
    if (!client.voice || client.voice.serverId !== serverId) {
      return this.send(client, "YELL_ERROR", { message: "Unite a un canal de voz para usar yell." });
    }
    const role = memberRole(serverId, client.userId);
    const row = db.prepare("SELECT can_yell FROM server_members WHERE server_id = ? AND user_id = ?").get(serverId, client.userId);
    if (role !== "owner" && role !== "admin" && !row?.can_yell) {
      return this.send(client, "YELL_ERROR", { message: "No tenés permiso de yell en este servidor. Pedile a un administrador que te lo active." });
    }
    client.yelling = true;
    const peers = [...this.clients]
      .filter((c) => c !== client && c.voice?.serverId === serverId)
      .map((c) => ({ user_id: c.userId, client_id: c.clientId, channel_id: c.voice.channelId }));
    this.send(client, "YELL_PEERS", { server_id: serverId, channel_id: client.voice.channelId, peers });
    this.broadcast(serverId, "YELL_STATE", {
      user_id: client.userId, client_id: client.clientId,
      server_id: serverId, channel_id: client.voice.channelId, yelling: true,
    });
  }

  stopYell(client) {
    if (!client.yelling) return;
    client.yelling = false;
    if (client.voice) {
      this.broadcast(client.voice.serverId, "YELL_STATE", {
        user_id: client.userId, client_id: client.clientId,
        server_id: client.voice.serverId, channel_id: client.voice.channelId, yelling: false,
      });
    }
  }

  leaveVoice(client) {
    if (!client.voice) return;
    if (client.speaking) {
      client.speaking = false;
      this.broadcast(client.voice.serverId, "SPEAKING", {
        user_id: client.userId, client_id: client.clientId,
        server_id: client.voice.serverId, channel_id: client.voice.channelId, speaking: false,
      });
    }
    if (client.yelling) {
      client.yelling = false;
      this.broadcast(client.voice.serverId, "YELL_STATE", {
        user_id: client.userId, client_id: client.clientId,
        server_id: client.voice.serverId, channel_id: client.voice.channelId, yelling: false,
      });
    }
    const { serverId, channelId } = client.voice;
    client.voice = null;
    this.broadcast(serverId, "VOICE_STATE", {
      user_id: client.userId, client_id: client.clientId,
      server_id: serverId, channel_id: channelId, joined: false,
    });
  }

  // Invitación a un canal de voz: llega como notificación a las sesiones
  // abiertas del usuario invitado, que decide si se une.
  inviteToVoice(client, data) {
    const serverId = Number(data.server_id);
    const channelId = Number(data.channel_id);
    const toUserId = Number(data.to_user_id);
    const channel = Number.isInteger(channelId) ? q.channelById.get(channelId) : null;
    if (!channel || channel.type !== "voice" || channel.server_id !== serverId) return;
    if (!memberRole(serverId, client.userId) || !memberRole(serverId, toUserId)) return;
    const target = q.userById.get(toUserId);
    if (!target) return;
    const from = q.userById.get(client.userId);
    const server = q.serverById.get(serverId);
    this.sendToUser(toUserId, "VOICE_INVITE", {
      from_user_id: client.userId,
      from_client_id: client.clientId,
      from_name: from?.display_name || from?.username,
      from_avatar_url: from?.avatar_url ?? null,
      from_name_color: from?.name_color ?? null,
      server_id: serverId,
      server_name: server?.name,
      channel_id: channelId,
      channel_name: channel.name,
    });
  }

  // Llamada directa 1:1: el hub solo reenvía la señalización (DM_CALL /
  // DM_SIGNAL / DM_ENDED) a todas las sesiones abiertas del otro usuario.
  relayDmCall(client, data) {
    const toUserId = Number(data.to_user_id);
    if (!Number.isInteger(toUserId) || toUserId === client.userId) return;
    const target = q.userById.get(toUserId);
    if (!target) return;
    const from = q.userById.get(client.userId);
    this.sendToUser(toUserId, "DM_CALL", {
      call_id: data.call_id,
      from_user_id: client.userId,
      from_client_id: client.clientId,
      from_name: from?.display_name || from?.username,
      from_avatar_url: from?.avatar_url ?? null,
      from_name_color: from?.name_color ?? null,
    });
  }

  sendToUser(userId, type, data) {
    for (const client of this.clients) {
      if (client.userId === userId) this.send(client, type, data);
    }
  }

  relayToUser(client, toUserIdRaw, type, data) {
    const toUserId = Number(toUserIdRaw);
    if (!Number.isInteger(toUserId) || toUserId === client.userId) return;
    if (!q.userById.get(toUserId)) return;
    this.sendToUser(toUserId, type, {
      ...data,
      to_user_id: undefined,
      from_user_id: client.userId,
      from_client_id: client.clientId,
    });
  }

  // Mueve a un usuario (todas sus sesiones de voz en este servidor) a otro
  // canal de voz del mismo servidor. Devuelve cuántas sesiones se movieron.
  moveUserVoice(serverId, toUserId, channelId) {
    let moved = 0;
    for (const client of [...this.clients]) {
      if (client.userId !== toUserId || !client.voice || client.voice.serverId !== serverId) continue;
      const prev = client.voice;
      this.broadcast(serverId, "VOICE_STATE", {
        user_id: client.userId, client_id: client.clientId,
        server_id: prev.serverId, channel_id: prev.channelId, joined: false,
      });
      client.voice = { serverId, channelId };
      client.voiceForcedMute = false;
      const peers = [...this.clients]
        .filter((c) => c !== client && c.voice?.serverId === serverId && c.voice.channelId === channelId)
        .map((c) => ({ user_id: c.userId, client_id: c.clientId }));
      this.send(client, "VOICE_MOVED", { server_id: serverId, channel_id: channelId });
      this.send(client, "VOICE_PEERS", { server_id: serverId, channel_id: channelId, peers });
      this.broadcast(serverId, "VOICE_STATE", {
        user_id: client.userId, client_id: client.clientId,
        server_id: serverId, channel_id: channelId, joined: true,
      });
      this.broadcast(serverId, "VOICE_MUTE_STATE", {
        user_id: client.userId, client_id: client.clientId,
        server_id: serverId, channel_id: channelId, muted: false,
      });
      moved++;
    }
    return moved;
  }

  // Silencio forzado por un admin: el servidor no puede apagar el micrófono
  // ajeno (el audio va peer-to-peer), así que le ordena a su cliente apagar
  // el track y a los demás que no reproduzcan su audio (VOICE_MUTE_STATE).
  setUserForcedMute(serverId, toUserId, muted) {
    let changed = 0;
    for (const client of this.clients) {
      if (client.userId !== toUserId || !client.voice || client.voice.serverId !== serverId) continue;
      client.voiceForcedMute = muted;
      this.send(client, "VOICE_FORCE_MUTE", { muted, server_id: serverId, channel_id: client.voice.channelId });
      this.broadcast(serverId, "VOICE_MUTE_STATE", {
        user_id: client.userId, client_id: client.clientId,
        server_id: serverId, channel_id: client.voice.channelId, muted,
      });
      changed++;
    }
    return changed;
  }

  forwardSignal(client, data) {
    if (!client.voice) return;
    if (!["offer", "answer", "ice", "yell-end"].includes(data.kind) || data.payload === undefined) return;
    const target = this.clientById(Number(data.to_client_id));
    if (!target || target === client || !target.voice) return;
    if (target.voice.serverId !== client.voice.serverId) return;
    const sameChannel = target.voice.channelId === client.voice.channelId;
    // Entre canales solo pasa señalización si alguien está gritando (yell).
    if (!sameChannel && !client.yelling && !target.yelling) return;
    this.send(target, "SIGNAL", {
      from_user_id: client.userId,
      from_client_id: client.clientId,
      server_id: client.voice.serverId,
      channel_id: client.voice.channelId,
      kind: data.kind,
      payload: data.payload,
    });
  }
}
