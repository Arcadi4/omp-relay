import {
  COLLAB_PROTO,
  encodeBase64Url,
  formatCollabLink,
  generateRoomId,
  normalizeRelayOrigin,
  packEnvelope,
  ROOM_KEY_BYTES,
  unpackEnvelope,
  WRITE_TOKEN_BYTES,
  type AssistantMessage,
  type GuestFrame,
  type HostFrame,
  type MessageEntry,
  type RelayControlToHost,
  type SessionEntry,
  type WireFrame,
} from "@oh-my-pi/pi-wire";

export function userEntry(content: string, parentId: string | null = null): MessageEntry {
  return {
    type: "message",
    id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    parentId,
    message: { role: "user", content, timestamp: Date.now() },
  };
}

export function assistantEntry(
  text: string,
  parentId: string | null = null,
): MessageEntry & { message: AssistantMessage } {
  return {
    type: "message",
    id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    parentId,
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      model: "demo",
      timestamp: Date.now(),
      stopReason: "stop",
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { total: 0 },
      },
    },
  };
}

export async function within<T>(pending: Promise<T>, label: string, timeout = 10_000): Promise<T> {
  const expiry = Promise.withResolvers<never>();
  const timer = setTimeout(
    () => expiry.reject(new Error(`Timed out waiting for ${label}`)),
    timeout,
  );
  try {
    return await Promise.race([pending, expiry.promise]);
  } finally {
    clearTimeout(timer);
  }
}

/** One disposable host. Perform sends and receives sequentially, in wire order. */
export async function openSession(origin = Bun.env.RELAY_ORIGIN) {
  if (!origin) throw new Error("Set RELAY_ORIGIN to the deployment origin");
  const relay = normalizeRelayOrigin(origin);
  if ("error" in relay) throw new Error(relay.error);
  const room = generateRoomId();
  const raw = crypto.getRandomValues(new Uint8Array(ROOM_KEY_BYTES));
  const token = crypto.getRandomValues(new Uint8Array(WRITE_TOKEN_BYTES));
  const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
  const web = relay.origin.replace(/^ws/, "http");
  const url = `${web}/#${formatCollabLink(relay.origin, room, raw, token)}`;
  const viewUrl = `${web}/#${formatCollabLink(relay.origin, room, raw)}`;
  const wsUrl = `${relay.origin}/r/${room}`;
  const socket = new WebSocket(`${wsUrl}?role=host`);
  socket.binaryType = "arraybuffer";
  const opened = Promise.withResolvers<void>();
  const inbox = new ReadableStream<string | ArrayBuffer>({
    start(controller) {
      socket.onopen = () => opened.resolve();
      socket.onmessage = (event) => controller.enqueue(event.data);
      socket.onclose = (event) => {
        const error = new Error(`Host connection closed (${event.code})`);
        opened.reject(error);
        controller.error(error);
      };
    },
  }).getReader();
  function close() {
    socket.close(1000);
  }
  try {
    await within(opened.promise, "host connection");
  } catch (error) {
    close();
    throw error;
  }

  // Independent of the guest codec: 12-byte IV followed by ciphertext and the GCM tag.
  async function envelope(frame: WireFrame, peer = 0) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = new TextEncoder().encode(JSON.stringify(frame));
    const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, data);
    const sealed = new Uint8Array(iv.length + ciphertext.byteLength);
    sealed.set(iv);
    sealed.set(new Uint8Array(ciphertext), iv.length);
    return packEnvelope(peer, sealed);
  }

  async function send(frame: HostFrame, peer = 0) {
    const packet = await envelope(frame, peer);
    if (socket.readyState !== WebSocket.OPEN) throw new Error("Host connection is not open");
    socket.send(packet);
  }

  async function control(type: RelayControlToHost["t"], timeout?: number) {
    const { value } = await within(inbox.read(), type, timeout);
    if (typeof value !== "string") throw new Error(`Expected relay control: ${type}`);
    const message: RelayControlToHost = JSON.parse(value);
    if (message.t !== type) throw new Error(`Expected ${type}, got ${message.t}`);
    return message.peer;
  }

  async function receive<T extends GuestFrame["t"]>(type: T, timeout?: number) {
    const { value } = await within(inbox.read(), type, timeout);
    if (!(value instanceof ArrayBuffer)) throw new Error(`Expected binary ${type} frame`);
    const packet = unpackEnvelope(new Uint8Array(value));
    if (!packet) throw new Error("Missing envelope header");
    const sealed = new Uint8Array(value, packet.payload.byteOffset, packet.payload.byteLength);
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: sealed.subarray(0, 12) },
      key,
      sealed.subarray(12),
    );
    const frame: GuestFrame = JSON.parse(new TextDecoder().decode(plaintext));
    if (frame.t !== type) throw new Error(`Expected ${type}, got ${frame.t}`);
    return { peer: packet.peerId, frame: frame as Extract<GuestFrame, { t: T }> };
  }

  const cwd = "/demo";
  const header = {
    type: "session",
    id: room,
    title: "Relay demo",
    timestamp: new Date().toISOString(),
    cwd,
  } as const;
  async function welcome(entries: SessionEntry[] = [], timeout?: number) {
    const joined = await control("peer-joined", timeout);
    const { peer, frame } = await receive("hello", timeout);
    if (peer !== joined || peer === 0) throw new Error("Hello did not come from the joining guest");
    if (frame.proto !== COLLAB_PROTO) throw new Error(`Unexpected guest protocol ${frame.proto}`);
    const readOnly = frame.writeToken !== encodeBase64Url(token);
    await send(
      {
        t: "welcome",
        proto: COLLAB_PROTO,
        header,
        state: {
          isStreaming: false,
          queuedMessageCount: 0,
          cwd,
          participants: [
            { role: "host", name: "Host" },
            { role: "guest", name: frame.name, readOnly },
          ],
        },
        agents: [],
        entryCount: entries.length,
        readOnly,
      },
      peer,
    );
    for (const [index, entry] of entries.entries()) {
      await send(
        { t: "snapshot-chunk", entries: [entry], final: index === entries.length - 1 },
        peer,
      );
    }
    return { peer, name: frame.name, readOnly };
  }

  return {
    url,
    viewUrl,
    wsUrl,
    welcome,
    receive,
    control,
    send,
    envelope,
    close,
    [Symbol.dispose]: close,
  };
}
