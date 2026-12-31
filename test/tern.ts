import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { ternVersion as version } from "../package.json";
import { glue, wasm } from "../scripts/tern-release";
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
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request, server) {
    const url = new URL(request.url);
    if (
      url.pathname.startsWith("/r/") &&
      server.upgrade(request, { data: { guest: url.search === "?role=guest" } })
    )
      return;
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
    const prompt = userEntry("Show connection details");
    const answer = assistantEntry("The relay is connected", prompt.id);
    await page.goto(host.url);
    const { peer, readOnly } = await host.welcome([prompt, answer]);
    assert.equal(readOnly, false);
    await rendered("The relay is connected");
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
    await page.getByRole("button", { name: "Leave" }).click();
    await host.control("peer-left");
    assert.equal(await page.locator("#stage canvas").count(), 0);
    assert.deepEqual(errors, []);
    console.log(
      `Tern ${version}: rendered transcript, submitted prompt, answered dialog and unmounted`,
    );
  } finally {
    await browser.close();
  }
} finally {
  await server.stop(true);
}
