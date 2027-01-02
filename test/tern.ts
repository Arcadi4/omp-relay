import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { ternVersion as version } from "../package.json";
import { glue, wasm } from "../scripts/tern-release";
import { fontOrigin, fontPrefix, fontType } from "../src/fonts";
import { assistantEntry, openSession, userEntry } from "./session";

// Keep the candidate local. A single pair of sockets carries the same encrypted
// frames as a real room, without depending on the deployment we are about to update.
const assets = new Map([
  ["/", "dist/index.html"],
  ["/main.js", "dist/main.js"],
  ["/style.css", "dist/style.css"],
  ...[glue, wasm].map((name): [string, string] => [
    `/runtime/${version}/${name}`,
    `.runtime/${version}/${name}`,
  ]),
]);
let answerProbes = true;
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 120,
  fetch(request, server) {
    const url = new URL(request.url);
    if (
      url.pathname.startsWith("/r/") &&
      server.upgrade(request, { data: { guest: url.search === "?role=guest" } })
    )
      return;
    if (url.pathname.startsWith(fontPrefix + "/")) {
      const path = url.pathname.slice(fontPrefix.length);
      if (!url.search && fontType(path)) return fetch(fontOrigin + path);
    }
    const path = assets.get(url.pathname);
    if (!path) return new Response(null, { status: 404 });
    return new Response(Bun.file(path), {
      headers: {
        "Cross-Origin-Opener-Policy": "same-origin",
        "Cross-Origin-Embedder-Policy": "require-corp",
      },
    });
  },
  websocket: {
    data: {} as { guest: boolean },
    open(ws) {
      ws.subscribe("room");
      if (ws.data.guest) ws.publish("room", JSON.stringify({ t: "peer-joined", peer: 1 }));
    },
    message(ws, bytes) {
      if (bytes === "ping" && answerProbes) ws.send("pong");
      if (typeof bytes === "string") return;
      if (ws.data.guest) bytes.writeUInt32BE(1);
      ws.publish("room", bytes);
    },
    close(ws) {
      if (ws.data.guest) ws.publish("room", JSON.stringify({ t: "peer-left", peer: 1 }));
    },
  },
});

try {
  using host = await openSession(server.url.origin);
  const browser = await chromium.launch({
    channel: "chrome",
    args: [
      "--enable-unsafe-webgpu",
      "--enable-unsafe-swiftshader",
      "--use-angle=swiftshader",
      ...(process.platform === "linux"
        ? ["--enable-features=Vulkan", "--use-vulkan=swiftshader", "--disable-vulkan-surface"]
        : []),
    ],
  });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 640 } });
    await page.clock.install();
    const errors: Error[] = [];
    page.on("pageerror", (error) => errors.push(error));
    const rendered = async (text: string) => {
      await page.waitForFunction(
        (target) =>
          document.body.innerText.includes(target) ||
          !document.querySelector("#retry")?.hasAttribute("hidden"),
        text,
        { timeout: 60_000 },
      );
      assert.ok(
        (await page.locator("body").innerText()).includes(text),
        `Tern failed to render ${text}: ${await page.locator("#heading").textContent()}`,
      );
    };
    // The standalone loader must request a static face, not expose codepoints
    // in a daemon lookup or contact GitHub directly from the browser.
    const requests: string[] = [];
    page.on("request", (request) => requests.push(request.url()));
    await page.route("**/stencil_tern_web_bg.wasm", (route) => route.abort("connectionreset"), {
      times: 1,
    });
    const prompt = userEntry("显示连接信息");
    const answer = assistantEntry("The relay is connected", prompt.id);
    const connection = page.waitForEvent("websocket");
    await page.goto(host.url);
    const { peer, readOnly } = await host.welcome([prompt, answer]);
    assert.equal(readOnly, false);
    await rendered("The relay is connected");
    // Tern only caches the font after it verifies the downloaded bytes.
    await page.waitForFunction(
      async () => {
        const cache = await caches.open("tern-fonts");
        return (await cache.keys()).some((key) => key.url.endsWith("/NotoSansCJKsc-Regular.otf"));
      },
      undefined,
      { timeout: 120_000, polling: 250 },
    );
    assert.ok(requests.some((url) => url.endsWith("/NotoSansCJKsc-Regular.otf")));
    for (const url of requests) {
      const asset = new URL(url);
      assert.equal(asset.origin, server.url.origin);
      assert.notEqual(asset.pathname, "/fonts");
      if (asset.pathname.startsWith(fontPrefix + "/")) assert.equal(asset.search, "");
    }
    // The editor is drawn in the canvas, not a DOM input. Focus its first line.
    await page.mouse.click(360, 560);
    await page.keyboard.type("check relay");
    await rendered("check relay");
    await page.keyboard.press("Enter");
    assert.equal((await host.receive("prompt")).frame.text, "check relay");
    await host.send(
      {
        t: "ui-request",
        request: {
          reqId: 1,
          kind: "select",
          title: "Pick transport",
          options: ["HTTP", "WebSocket"],
        },
      },
      peer,
    );
    await rendered("Pick transport");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    const { frame } = await host.receive("ui-response");
    assert.equal(frame.reqId, 1);
    assert.equal(frame.value, "WebSocket");

    // A healthy idle guest must retain the original socket past the probe deadline.
    const socket = await connection;
    const pong = socket.waitForEvent("framereceived", {
      predicate: ({ payload }) => payload === "pong",
      timeout: 5_000,
    });
    await page.clock.fastForward(26_000);
    await pong;
    await page.clock.fastForward(6_000);
    await host.send({ t: "entry", entry: assistantEntry("Still connected") });
    await rendered("Still connected");

    // Leave TCP open but stop answering, as on a lost network.
    answerProbes = false;
    const ping = socket.waitForEvent("framesent", {
      predicate: ({ payload }) => payload === "ping",
      timeout: 5_000,
    });
    await page.clock.fastForward(26_000);
    await ping;
    await page.clock.fastForward(5_100);
    await host.control("peer-left");
    answerProbes = true;
    await host.welcome([prompt, assistantEntry("Session restored", prompt.id)]);
    await rendered("Session restored");

    await page.getByRole("button", { name: "Leave" }).click();
    await host.control("peer-left");
    assert.equal(await page.locator("#stage canvas").count(), 0);
    assert.deepEqual(errors, []);
    console.log(
      `Tern ${version}: rendered transcript, submitted prompt, answered dialog, recovered idle socket and unmounted`,
    );
  } finally {
    await browser.close();
  }
} finally {
  await server.stop(true);
}
