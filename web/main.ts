import { normalizeRelayOrigin, parseCollabLink } from "@oh-my-pi/pi-wire";
import { GuestClient } from "./guest";
import { present } from "./presenter";
import { mount, type Surface } from "./surface";

const lobby = document.getElementById("lobby")!;
const form = document.querySelector<HTMLFormElement>("#join")!;
const linkInput = document.querySelector<HTMLInputElement>("#link")!;
linkInput.placeholder = `${location.origin}/#…`;
const nameInput = document.querySelector<HTMLInputElement>("#name")!;
const error = document.getElementById("error")!;
const session = document.getElementById("session")!;
const sessionName = document.getElementById("session-name")!;
const status = document.getElementById("status")!;
const stage = document.getElementById("stage")!;
const overlay = document.getElementById("overlay")!;
const heading = document.getElementById("heading")!;
const detail = document.getElementById("detail")!;
const download = document.querySelector<HTMLProgressElement>("#download")!;
const retry = document.getElementById("retry")!;
const leave = document.getElementById("leave")!;

const relay = normalizeRelayOrigin(location.origin);
let invite = "";
let active: { close(): void; start(): void } | undefined;

function showLobby(message = ""): void {
  active?.close();
  invite = "";
  linkInput.value = "";
  session.hidden = true;
  lobby.hidden = false;
  error.textContent = message;
}

function join(input: string): void {
  // Never display parser errors: some include the original secret.
  const invalid = "Check the session link and include the full key from your host.";
  if (input.length > 4096) return showLobby(invalid);
  let link: string;
  try {
    link = decodeURIComponent(input).trim().replace(/^#/, "");
  } catch {
    return showLobby(invalid);
  }
  // Browser links include this page's address. The terminal displays them without a scheme.
  for (const page of [`${location.origin}/#`, `${location.host}/#`]) {
    if (link.startsWith(page)) link = link.slice(page.length);
  }
  const parsed = parseCollabLink(link);
  if ("error" in parsed) return showLobby(invalid);
  if ("error" in relay || new URL(parsed.wsUrl).origin !== relay.origin) {
    return showLobby(`Use a session link hosted on ${location.host}.`);
  }
  if (!isSecureContext || !crypto.subtle || !("gpu" in navigator)) {
    return showLobby("Open this link over HTTPS in a browser with WebGPU enabled.");
  }

  active?.close();
  invite = link;
  linkInput.value = "";
  const client = new GuestClient(link, nameInput.value.trim() || "guest");
  const canvas = document.createElement("canvas");
  canvas.tabIndex = 0;
  canvas.setAttribute("aria-label", "OMP session");
  stage.append(canvas);
  // Keep the stage laid out behind the loading screen for Tern's initial sizing.
  lobby.hidden = true;
  session.hidden = false;
  session.className = "";
  overlay.hidden = false;
  stage.inert = true;

  const controller = new AbortController();
  let surface: Surface | undefined;
  let dispose: (() => void) | undefined;
  const unsubscribe = client.subscribe(update);
  active = { close, start };

  function close(): void {
    active = undefined;
    controller.abort();
    download.hidden = true;
    unsubscribe();
    dispose?.();
    client.close();
    surface?.unmount();
    stage.replaceChildren();
  }

  function fail(title: string, message: string): void {
    if (active?.close !== close) return;
    close();
    session.className = "failed";
    status.textContent = "Disconnected";
    overlay.hidden = false;
    heading.textContent = title;
    detail.textContent = message;
    retry.hidden = false;
    retry.focus();
  }

  function update(): void {
    const { phase, readOnly, endedReason, loading, state } = client.getSnapshot();
    if (phase === "ended") {
      fail("Session ended", endedReason || "Ask the host for a new link, or retry this one.");
      return;
    }
    const name = state?.sessionName || "Shared session";
    if (sessionName.textContent !== name) sessionName.textContent = name;
    const live = phase === "live";
    const label = live
      ? "Live"
      : phase === "reconnecting"
        ? "Reconnecting…"
        : phase === "waiting"
          ? "Waiting for host…"
          : "Connecting…";
    if (status.textContent !== label) {
      status.textContent = label;
      session.classList.toggle("live", live);
    }
    session.classList.toggle("read-only", readOnly);
    if (!surface || overlay.hidden) return;
    if (!live) {
      heading.textContent = loading ? "Syncing session…" : "Joining session…";
      detail.textContent = loading
        ? `${loading.received} of ${loading.total} entries`
        : "Waiting for the host to send the session.";
      return;
    }
    overlay.hidden = true;
    stage.inert = false;
    canvas.focus();
    surface.focus();
  }

  // Defer disposal until Tern returns from its callback into JavaScript.
  canvas.addEventListener("stencil-crash", () => {
    queueMicrotask(() => fail("Tern stopped", "Reload this page to rejoin the session."));
  });
  update();
  start();
  client.connect();

  function progress(loaded: number, total: number): void {
    if (loaded === 0) {
      heading.textContent = "Downloading Tern…";
      download.max = total;
      download.hidden = false;
    }
    download.value = loaded;
    if (loaded === total) heading.textContent = "Starting Tern…";
    const percent = Math.floor((loaded / total) * 100);
    const mib = 1024 * 1024;
    detail.textContent = `${(loaded / mib).toFixed(1)} of ${(total / mib).toFixed(1)} MiB decoded · ${percent}%`;
  }

  async function start(): Promise<void> {
    const { signal } = controller;
    session.classList.remove("failed");
    retry.hidden = true;
    download.hidden = true;
    download.value = 0;
    heading.textContent = "Loading Tern…";
    detail.textContent = "The first download may take a moment.";
    try {
      const mounted = await mount(canvas, signal, progress);
      if (signal.aborted) {
        mounted.unmount();
        return;
      }
      surface = mounted;
      download.hidden = true;
      dispose = present(mounted, client, (reason) => {
        queueMicrotask(() => fail("Cannot display session", reason.message));
      });
      update();
    } catch {
      if (signal.aborted) return;
      if (!surface) {
        // Keep the guest connection and its session snapshot across download attempts.
        session.classList.add("failed");
        download.hidden = true;
        heading.textContent = "Cannot start Tern";
        detail.textContent = "Check your connection and make sure WebGPU is enabled, then retry.";
        retry.hidden = false;
        retry.focus();
        return;
      }
      fail("Cannot display session", "Retry to reconnect to the host.");
    }
  }
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  join(linkInput.value);
  // Keep a pasted session reachable through reload, bookmarks and browser history.
  if (active) history.pushState(null, "", `#${invite}`);
});
linkInput.addEventListener("input", () => {
  error.textContent = "";
});
leave.addEventListener("click", () => {
  // Add an entry, so Back returns to the session.
  history.pushState(null, "", location.pathname);
  showLobby();
  linkInput.focus();
});
retry.addEventListener("click", () => {
  if (active) active.start();
  else join(invite);
});
window.addEventListener("pagehide", () => showLobby());
window.addEventListener("pageshow", (event) => {
  // A page restored from memory does not run this script again.
  if (event.persisted) openFragment();
});

const copyError = document.getElementById("copy-error")!;
for (const field of document.querySelectorAll(".command")) {
  const command = field.querySelector("code")!;
  const copy = field.querySelector("button")!;
  const text = `${command.textContent} wss://${location.host}`;
  command.textContent = text;
  let resetCopy: number | undefined;
  copy.addEventListener("click", async () => {
    window.clearTimeout(resetCopy);
    copyError.textContent = "";
    try {
      await navigator.clipboard.writeText(text);
      copy.textContent = "Copied";
      resetCopy = window.setTimeout(() => {
        copy.textContent = "Copy";
      }, 3000);
    } catch {
      copy.textContent = "Copy";
      window.getSelection()?.selectAllChildren(command);
      copyError.textContent = "Clipboard access is blocked. Copy the selected command manually.";
    }
  });
}

function openFragment(): void {
  // Keep any legacy second '#' as part of the link.
  const link = location.hash.slice(1);
  if (link) join(link);
  else showLobby();
}
window.addEventListener("hashchange", openFragment);
openFragment();
