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
  const wasm = new URL("stencil_tern_web_bg.wasm", url);
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    if (attempt) progress(0, wasmBytes);
    const stalled = new AbortController();
    const watch = watchDownload(stalled);
    let received = 0;
    let retryable = true;
    try {
      const response = await fetch(wasm, { signal: AbortSignal.any([signal, stalled.signal]) });
      if (!response.ok || !response.body) {
        retryable = response.status >= 500;
        await response.body?.cancel();
        throw new Error(`Tern download: ${response.status}`);
      }
      // Count decoded bytes as they stream to the compiler. Content-Length can
      // describe the compressed transfer instead.
      const stream = response.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            watch.progress();
            const before = received >>> 20;
            received += chunk.byteLength;
            if (received > wasmBytes) throw new Error("Unexpected Tern download size");
            if (!signal.aborted && (received >>> 20 !== before || received === wasmBytes)) {
              progress(received, wasmBytes);
            }
            controller.enqueue(chunk);
          },
          flush() {
            watch.stop();
            if (received !== wasmBytes) throw new Error("Incomplete Tern download");
          },
        }),
      );
      await runtime.default({
        module_or_path: new Response(stream, { headers: response.headers }),
      });
      break;
    } catch (error) {
      // Retry an interrupted transfer once, never a leave or a complete binary.
      if (
        attempt ||
        signal.aborted ||
        !retryable ||
        received >= wasmBytes ||
        error instanceof WebAssembly.CompileError
      )
        throw error;
    } finally {
      watch.stop();
    }
    if (document.hidden) await waitForForeground(signal);
  }
  routeFonts(window);
  return runtime;
}

function watchDownload(stalled: AbortController) {
  const timeout = 60_000;
  let timer: number | undefined;
  let lastProgress = performance.now();
  function check() {
    if (document.hidden) return;
    const remaining = timeout - (performance.now() - lastProgress);
    if (remaining <= 0) stalled.abort();
    else timer = window.setTimeout(check, remaining);
  }
  function progress() {
    lastProgress = performance.now();
  }
  function visibilityChanged() {
    window.clearTimeout(timer);
    if (!document.hidden) {
      progress();
      timer = window.setTimeout(check, timeout);
    }
  }
  function stop() {
    document.removeEventListener("visibilitychange", visibilityChanged);
    window.clearTimeout(timer);
  }
  document.addEventListener("visibilitychange", visibilityChanged);
  visibilityChanged();
  return { progress, stop };
}

async function waitForForeground(signal: AbortSignal): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const wake = () => resolve();
  signal.addEventListener("abort", wake, { once: true });
  document.addEventListener("visibilitychange", wake, { once: true, signal });
  await promise;
  signal.removeEventListener("abort", wake);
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
