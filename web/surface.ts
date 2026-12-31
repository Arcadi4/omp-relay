import { ternVersion as version } from "../package.json";
import { routeFonts } from "./fonts";

declare const wasmBytes: number;

export interface Surface {
  feedTsp(verb: string, body: string): void;
  feedRaw?(bytes: Uint8Array): void;
  putBlob(id: string, mime: string, bytes: Uint8Array): void;
  onTsp(cb: (verb: string, body: string) => void): void;
  onWrite(cb: (bytes: Uint8Array) => void): void;
  onOpenUrl(cb: (url: string) => void): void;
  focus(): void;
  unmount(): void;
}

interface TernRuntime {
  default(options: { module_or_path: Response }): Promise<unknown>;
  mountSurface(canvas: HTMLCanvasElement, options: { theme: string }): Promise<Surface>;
}

type Progress = (loaded: number, total: number) => void;

let glueAttempt = 0;

async function loadRuntime(signal: AbortSignal, progress: Progress): Promise<TernRuntime> {
  progress(0, wasmBytes);
  const url = new URL(`/runtime/${version}/stencil_tern_web.js`, location.origin);
  // A failed module import can stay cached for the lifetime of the page.
  if (glueAttempt) url.searchParams.set("retry", String(glueAttempt));
  const runtime: TernRuntime = await import(url.href).catch((error) => {
    glueAttempt++;
    throw error;
  });
  signal.throwIfAborted();
  const wasm = new URL("stencil_tern_web_bg.wasm", url);
  // The CDN compresses this response, so Content-Length is not the number
  // of bytes the compiler receives. Count decoded bytes without buffering.
  const stalled = new AbortController();
  let received = 0;
  let last = 0;
  const watchdog = setInterval(() => {
    if (received === last) stalled.abort();
    last = received;
  }, 30_000);
  try {
    const response = await fetch(wasm, { signal: AbortSignal.any([signal, stalled.signal]) });
    if (!response.ok || !response.body) throw new Error(`Tern download: ${response.status}`);
    const stream = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          const before = received >>> 20;
          received += chunk.byteLength;
          if (received > wasmBytes) throw new Error("Unexpected Tern download size");
          if (!signal.aborted && (received >>> 20 !== before || received === wasmBytes)) {
            progress(received, wasmBytes);
          }
          controller.enqueue(chunk);
        },
        flush() {
          clearInterval(watchdog);
          if (received !== wasmBytes) throw new Error("Incomplete Tern download");
        },
      }),
    );
    await runtime.default({ module_or_path: new Response(stream, { headers: response.headers }) });
  } finally {
    clearInterval(watchdog);
  }
  routeFonts(window);
  return runtime;
}

let runtime: Promise<TernRuntime | undefined> | undefined;

export async function mount(
  canvas: HTMLCanvasElement,
  signal: AbortSignal,
  progress: Progress,
): Promise<Surface> {
  // A quick rejoin must wait for the aborted init to settle. Reuse it if
  // compilation finished, otherwise only the active session starts a new one.
  let tern: TernRuntime | undefined;
  do {
    signal.throwIfAborted();
    runtime ??= loadRuntime(signal, progress).catch((error) => {
      runtime = undefined;
      if (!signal.aborted) throw error;
      return undefined;
    });
    tern = await runtime;
  } while (!tern);
  signal.throwIfAborted();
  return tern.mountSurface(canvas, { theme: "dark" });
}
