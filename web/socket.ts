// Adapted from Oh My Pi v19.8.14 collab-web (MIT, see /omp-license.txt).
import { ENVELOPE_HEADER_LENGTH, type GuestFrame, type HostFrame } from "@oh-my-pi/pi-wire";
import { open, seal } from "./codec";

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

  constructor(options: SocketOptions) {
    this.#opts = options;
  }

  connect(): void {
    if (this.#ws || this.#retry !== null) return;
    this.#attempt = 0;
    this.#retryMissingRoom = false;
    this.#openSocket();
  }

  close(): void {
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
        if (this.#ws === ws && ws.readyState === WebSocket.OPEN) ws.send(envelope);
      } catch {
        if (this.#ws === ws) this.#fail("could not encrypt or send the guest frame");
      }
    });
    return true;
  }

  #openSocket(): void {
    const ws = new WebSocket(`${this.#opts.wsUrl}?role=guest`);
    ws.binaryType = "arraybuffer";
    this.#ws = ws;
    this.#sending = Promise.resolve();
    ws.onopen = () => {
      if (this.#ws === ws) this.#opts.onOpen();
    };

    // WebCrypto is asynchronous. Preserve frame order, including a final bye before transport close.
    let receiving = Promise.resolve();
    ws.onmessage = ({ data }: MessageEvent<unknown>) => {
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
        this.#attempt = 0;
        this.#retryMissingRoom = false;
        this.#opts.onFrame(frame);
      });
    };
    ws.onclose = (event) => {
      void receiving.then(() => {
        if (this.#ws !== ws) return;
        this.#ws = null;
        this.#handleClose(event);
      });
    };
  }

  #handleClose({ code, reason }: CloseEvent): void {
    // A host can recreate its room after dropping. A 4004 is transient only in that window.
    if (code === 4001) this.#retryMissingRoom = true;
    const known = CLOSE_REASONS[code];
    if (known && code !== 4001 && !(code === 4004 && this.#retryMissingRoom)) {
      this.#fail(known);
      return;
    }
    // Same jitter and exponential backoff as pi-wire's Bun-specific RelayRetry timer.
    const base = Math.min(1_000 * 2 ** this.#attempt++, 30_000);
    this.#retry = setTimeout(
      () => {
        this.#retry = null;
        this.#openSocket();
      },
      base * (0.75 + Math.random() * 0.5),
    );
    this.#opts.onClose(known ?? (reason || `connection lost (code ${code})`), true);
  }

  #fail(reason: string): void {
    this.close();
    this.#opts.onClose(reason, false);
  }
}
