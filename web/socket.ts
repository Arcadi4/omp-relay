// Adapted from Oh My Pi v19.8.14 collab-web (MIT, see /omp-license.txt).
import { ENVELOPE_HEADER_LENGTH, type GuestFrame, type HostFrame } from "@oh-my-pi/pi-wire";
import { open, seal } from "./codec";

const IDLE_MS = 25_000;
// Reconnecting restarts a snapshot from its first entry, so ride out brief stalls.
const SYNC_IDLE_MS = 55_000;
const PROBE_TIMEOUT_MS = 5_000;

const CLOSE_REASONS: Record<number, string> = {
  4001: "room closed",
  4004: "no such room",
  4009: "a host is already connected for this room",
  4029: "room is full",
};

interface SocketOptions {
  wsUrl: string;
  key: Promise<CryptoKey>;
  onOpen(): void;
  syncing(): boolean;
  onFrame(frame: HostFrame): void;
  onClose(reason: string, willReconnect: boolean): void;
}

/** The guest authenticates with a fresh hello on each connection. Never replay a previous peer's writes. */
export class CollabSocket {
  readonly #opts: SocketOptions;
  #ws: WebSocket | null = null;
  #retry: ReturnType<typeof setTimeout> | null = null;
  #attempt = 0;
  #retryMissingRoom = false;
  #sending: Promise<void> = Promise.resolve();
  #heartbeat?: ReturnType<typeof setTimeout>;
  #lastActivity = 0;
  #probing = false;

  constructor(options: SocketOptions) {
    this.#opts = options;
  }

  connect(): void {
    if (this.#ws || this.#retry !== null) return;
    this.#attempt = 0;
    this.#retryMissingRoom = false;
    if (typeof window !== "undefined") {
      document.addEventListener("visibilitychange", this.#visibilityChanged);
      window.addEventListener("online", this.#wake);
      window.addEventListener("focus", this.#wake);
    }
    this.#openSocket();
  }

  close(): void {
    if (typeof window !== "undefined") {
      document.removeEventListener("visibilitychange", this.#visibilityChanged);
      window.removeEventListener("online", this.#wake);
      window.removeEventListener("focus", this.#wake);
    }
    clearTimeout(this.#heartbeat);
    if (this.#retry !== null) {
      clearTimeout(this.#retry);
      this.#retry = null;
    }
    const ws = this.#ws;
    this.#ws = null;
    ws?.close(1000);
  }

  send(frame: GuestFrame): boolean {
    const ws = this.#ws;
    if (ws?.readyState !== WebSocket.OPEN) return false;
    this.#sending = this.#sending.then(async () => {
      if (this.#ws !== ws) return;
      try {
        const envelope = await seal(await this.#opts.key, frame);
        if (this.#ws === ws && ws.readyState === WebSocket.OPEN) {
          ws.send(envelope);
          this.#lastActivity = performance.now();
        }
      } catch {
        if (this.#ws === ws) this.#fail("could not encrypt or send the guest frame");
      }
    });
    return true;
  }

  #visibilityChanged = () => {
    // Background timers can run late. Never expire a foreground probe while
    // hidden, or carry its deadline across suspension.
    if (document.hidden) this.#probing = false;
    else this.#wake();
  };

  #wake = () => {
    if (this.#retry !== null) {
      clearTimeout(this.#retry);
      this.#retry = null;
      this.#openSocket();
    } else if (!this.#probing && !this.#opts.syncing()) {
      // The relay queues a pong behind the snapshot, so a slow sync would look dead.
      // Chunks prove the path instead, and the heartbeat still covers silence.
      this.#probe();
    }
  };

  #probe(): void {
    const ws = this.#ws;
    if (ws?.readyState !== WebSocket.OPEN) return;
    ws.send("ping");
    this.#lastActivity = performance.now();
    this.#probing = typeof document === "undefined" || !document.hidden;
    clearTimeout(this.#heartbeat);
    this.#heartbeat = setTimeout(this.#tick, this.#probing ? PROBE_TIMEOUT_MS : IDLE_MS);
  }

  #tick = () => {
    const ws = this.#ws;
    if (ws?.readyState !== WebSocket.OPEN) return;
    if (this.#probing) {
      // A half-open connection can take minutes to deliver a close event.
      // Retire it now so its late callbacks cannot affect the new peer.
      this.#ws = null;
      ws.close(4000, "relay probe timed out");
      this.#handleClose(4000, "relay probe timed out");
      return;
    }
    const idle = this.#opts.syncing() ? SYNC_IDLE_MS : IDLE_MS;
    const remaining = idle - (performance.now() - this.#lastActivity);
    if (remaining > 0) this.#heartbeat = setTimeout(this.#tick, remaining);
    else this.#probe();
  };

  #openSocket(): void {
    const ws = new WebSocket(`${this.#opts.wsUrl}?role=guest`);
    ws.binaryType = "arraybuffer";
    this.#ws = ws;
    this.#probing = false;
    this.#sending = Promise.resolve();
    ws.onopen = () => {
      if (this.#ws !== ws) return;
      this.#lastActivity = performance.now();
      this.#heartbeat = setTimeout(this.#tick, IDLE_MS);
      this.#opts.onOpen();
    };

    // WebCrypto is asynchronous. Preserve frame order, including a final bye before transport close.
    let receiving = Promise.resolve();
    ws.onmessage = ({ data }: MessageEvent<unknown>) => {
      if (this.#ws !== ws) return;
      // Either a pong or normal inbound traffic proves the path is live.
      this.#lastActivity = performance.now();
      this.#probing = false;
      // Only encrypted envelopes carry session data. Relay control messages are plain text.
      if (!(data instanceof ArrayBuffer) || data.byteLength < ENVELOPE_HEADER_LENGTH) return;
      receiving = receiving.then(async () => {
        if (this.#ws !== ws) return;
        let frame: HostFrame;
        try {
          frame = await open(await this.#opts.key, data);
        } catch {
          if (this.#ws === ws) this.#fail("bad key or corrupted frame");
          return;
        }
        if (this.#ws !== ws) return;
        if (frame.t === "welcome") {
          this.#attempt = 0;
          this.#retryMissingRoom = false;
        }
        this.#opts.onFrame(frame);
      });
    };
    ws.onclose = (event) => {
      void receiving.then(() => {
        if (this.#ws !== ws) return;
        clearTimeout(this.#heartbeat);
        this.#ws = null;
        this.#handleClose(event.code, event.reason);
      });
    };
  }

  #handleClose(code: number, reason: string): void {
    // A host can recreate its room after dropping. A 4004 is transient only in that window.
    if (code === 4001) this.#retryMissingRoom = true;
    const known = CLOSE_REASONS[code];
    if (known && code !== 4001 && !(code === 4004 && this.#retryMissingRoom)) {
      this.#fail(known);
      return;
    }
    const attempt = this.#attempt++;
    const base = attempt === 0 ? 0 : Math.min(250 * 2 ** (attempt - 1), 10_000);
    const delay = Math.min(base * (0.75 + Math.random() * 0.5), 10_000);
    console.debug("Relay disconnected", {
      code,
      hidden: typeof document !== "undefined" && document.hidden,
      retryMs: Math.round(delay),
    });
    this.#retry = setTimeout(() => {
      this.#retry = null;
      this.#openSocket();
    }, delay);
    this.#opts.onClose(known ?? (reason || `connection lost (code ${code})`), true);
  }

  #fail(reason: string): void {
    this.close();
    this.#opts.onClose(reason, false);
  }
}
