import { DurableObject } from "cloudflare:workers";

const MAX_GUESTS = 16;
const MIB = 1024 * 1024;
const MAX_BACKLOG = 32 * MIB;
// A full guest queue pauses the whole room, so reopen often enough to admit joins and
// departures. The runtime resets a room that stays closed for 30 seconds. The edge
// releases queued data in lumps, so judge a guest's progress over a longer time.
const PAUSE_MS = 10_000;
const STALL_MS = 60_000;
const DRAIN_POLL_MS = 100;

interface Budget {
  credit: number;
  updatedAt: number;
}

interface Host extends Budget {
  role: "host";
  epoch: string;
  nextPeer: number;
}

interface Guest extends Budget {
  role: "guest";
  epoch: string;
  peer: number;
  /** When a full queue last shrank, or first became full. */
  progressAt: number;
}

// Charge both the sender and the room, so reconnecting doesn't reset the limit.
// One guest can burst up to the Workers message limit (including image prompts).
// The minimum charge also bounds streams of tiny or malformed frames.
const GUEST_BURST = 32 * MIB;
const ROOM_BURST = 64 * MIB;
const MIN_CHARGE = 64 * 1024;
const JOIN_CHARGE = 512 * 1024;

function spend(state: Host | Guest, bytes: number, now: number): boolean {
  const room = state.role === "host";
  const rate = room ? 4 * MIB : MIB;
  const available = Math.min(
    room ? ROOM_BURST : GUEST_BURST,
    state.credit + (Math.max(0, now - state.updatedAt) * rate) / 1000,
  );
  if (bytes > available) return false;
  state.credit = available - bytes;
  state.updatedAt = now;
  return true;
}

function isOpen(socket: WebSocket): boolean {
  return socket.readyState === WebSocket.OPEN;
}

function send(socket: WebSocket, data: string | ArrayBuffer): boolean {
  if (!isOpen(socket)) return false;
  try {
    socket.send(data);
    return true;
  } catch (error) {
    // A Close frame can race the readyState check. Don't interrupt fan-out.
    if (!(error instanceof TypeError)) throw error;
    return false;
  }
}

function closeRoomFor(guest: WebSocket): void {
  guest.serializeAttachment(null);
  send(guest, '{"t":"room-closed"}');
  guest.close(4001, "room closed");
}

/** One object per room ID. Only socket metadata survives hibernation. */
export class Room extends DurableObject {
  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    // Browser WebSockets cannot send protocol pings. Answer exact text probes
    // without waking the room, charging its message budget or contacting OMP.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  fetch(request: Request): Response {
    const { 0: client, 1: server } = new WebSocketPair();
    const host = this.#host();
    if (new URL(request.url).searchParams.get("role") === "host") {
      if (host) {
        this.#reject(server, 4009, "a host is already connected for this room");
      } else {
        // The previous host may be CLOSING with its close event still queued.
        for (const guest of this.ctx.getWebSockets("guest")) {
          if (isOpen(guest)) closeRoomFor(guest);
        }
        const epoch = crypto.randomUUID();
        this.ctx.acceptWebSocket(server, ["host", `host:${epoch}`]);
        server.serializeAttachment({
          role: "host",
          epoch,
          nextPeer: 1,
          credit: ROOM_BURST,
          updatedAt: Date.now(),
        } satisfies Host);
      }
    } else if (!host) {
      this.#reject(server, 4004, "no such room");
    } else {
      this.#join(server, host);
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  #host(epoch?: string): WebSocket | undefined {
    return this.ctx.getWebSockets(epoch ? `host:${epoch}` : "host").find(isOpen);
  }

  #reject(socket: WebSocket, code: number, reason: string): void {
    // Clients need the close code after upgrade to decide whether to retry.
    // No tags or attachment: a late close cannot affect room membership.
    this.ctx.acceptWebSocket(socket);
    socket.close(code, reason);
  }

  #join(guest: WebSocket, host: WebSocket): void {
    const state = host.deserializeAttachment() as Host;
    const now = Date.now();
    const { epoch } = state;
    let active = 0;
    for (const socket of this.ctx.getWebSockets(epoch)) {
      if (isOpen(socket)) active++;
    }
    if (active >= MAX_GUESTS || state.nextPeer > 0xffff_ffff || !spend(state, JOIN_CHARGE, now)) {
      this.#reject(guest, 4029, "room is full");
      return;
    }

    // The host remembers retired IDs. Never derive the counter from live peers
    // or wrap it back to zero (broadcast). Admission is synchronous throughout.
    const peer = state.nextPeer++;
    host.serializeAttachment(state);
    this.ctx.acceptWebSocket(guest, ["guest", epoch, `${epoch}:${peer}`]);
    guest.serializeAttachment({
      role: "guest",
      epoch,
      peer,
      credit: GUEST_BURST,
      progressAt: now,
      updatedAt: now,
    } satisfies Guest);
    if (!send(host, JSON.stringify({ t: "peer-joined", peer }))) this.webSocketError(host);
  }

  webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): void | Promise<void> {
    // Protocol pings are answered by Workers without waking the object. TEXT
    // controls are relay-only. The only plaintext in a binary frame is a u32 BE.
    if (!isOpen(socket)) return;
    const state = socket.deserializeAttachment() as Host | Guest | null;
    if (!state) return;
    if (state.role === "host") {
      if (typeof message === "string" || message.byteLength < 4) return;
      const peer = new DataView(message).getUint32(0);
      const tag = peer === 0 ? state.epoch : `${state.epoch}:${peer}`;
      const full: WebSocket[] = [];
      for (const guest of this.ctx.getWebSockets(tag)) {
        if (!isOpen(guest)) continue;
        const hadRoom = guest.bufferedAmount < MAX_BACKLOG;
        // Bound queued data, not frame size. Never silently skip a snapshot chunk.
        if (guest.bufferedAmount >= 2 * MAX_BACKLOG || !send(guest, message)) {
          this.webSocketError(guest);
        } else if (guest.bufferedAmount >= MAX_BACKLOG) {
          full.push(guest);
          if (hadRoom) {
            const guestState = guest.deserializeAttachment() as Guest;
            guestState.progressAt = Date.now();
            guest.serializeAttachment(guestState);
          }
        }
      }
      // Close the input gate so the runtime stops reading and the host's own socket
      // backpressure paces it. Awaiting here without the gate does not stop delivery.
      if (full.length) return this.ctx.blockConcurrencyWhile(() => this.#drain(full, socket));
      return;
    }

    const host = this.#host(state.epoch);
    if (!host) {
      closeRoomFor(socket);
      return;
    }
    const room = host.deserializeAttachment() as Host;
    const now = Date.now();
    const charge = Math.max(
      MIN_CHARGE,
      typeof message === "string" ? message.length : message.byteLength,
    );
    if (
      host.bufferedAmount >= MAX_BACKLOG ||
      !spend(state, charge, now) ||
      !spend(room, charge, now)
    ) {
      this.#leave(socket);
      socket.close(4029, "room is full");
      return;
    }
    socket.serializeAttachment(state);
    host.serializeAttachment(room);
    if (typeof message === "string" || message.byteLength < 4) return;
    new DataView(message).setUint32(0, state.peer);
    if (!send(host, message)) this.webSocketError(host);
  }

  /**
   * Wait for slow guests to catch up. Closing one instead would restart its snapshot
   * from the first entry, so a large session would never finish syncing.
   */
  async #drain(guests: WebSocket[], host: WebSocket): Promise<void> {
    // Protocol pings queue unread behind the paused frames. Any text shows the host
    // that its connection is alive; stock OMP ignores this one.
    send(host, "pong");
    const deadline = Date.now() + PAUSE_MS;
    const queues = guests.map((guest) => ({ guest, before: guest.bufferedAmount }));
    for (const { guest, before } of queues) {
      const isFull = () => isOpen(guest) && guest.bufferedAmount >= MAX_BACKLOG;
      while (isFull() && Date.now() < deadline) await scheduler.wait(DRAIN_POLL_MS);
      if (!isFull()) continue;
      const state = guest.deserializeAttachment() as Guest;
      if (guest.bufferedAmount < before) {
        state.progressAt = Date.now();
        guest.serializeAttachment(state);
      } else if (Date.now() - state.progressAt >= STALL_MS) {
        this.webSocketError(guest);
      }
    }
  }

  #leave(socket: WebSocket): void {
    const state = socket.deserializeAttachment() as Host | Guest | null;
    if (!state) return;
    // Retire once, including when an error is followed by a close callback.
    socket.serializeAttachment(null);
    if (state.role === "host") {
      for (const guest of this.ctx.getWebSockets(state.epoch)) {
        if (isOpen(guest)) closeRoomFor(guest);
      }
    } else {
      const host = this.#host(state.epoch);
      if (host && !send(host, JSON.stringify({ t: "peer-left", peer: state.peer })))
        this.webSocketError(host);
    }
  }

  webSocketClose(socket: WebSocket, code: number, reason: string): void {
    this.#leave(socket);
    // Complete the handshake without trying to send a reserved status (e.g. 1006).
    if (code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code)) {
      socket.close(code, reason);
    } else {
      socket.close();
    }
  }

  webSocketError(socket: WebSocket): void {
    this.#leave(socket);
    socket.close(1011, "relay connection failed");
  }
}
