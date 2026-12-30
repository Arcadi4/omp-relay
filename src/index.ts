import { Room } from "./room";
import { serveRuntime } from "./runtime";

export { Room };

interface Env {
  ROOMS: DurableObjectNamespace<Room>;
  LIMITER: RateLimit;
  RUNTIME: R2Bucket;
  ASSETS: Fetcher;
}

const domain = "omp.arcadia.moe";
const roomPath = /^\/r\/([A-Za-z0-9_-]{10,64})$/;
const csp = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  `connect-src 'self' wss://${domain}`,
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

async function relay(request: Request, url: URL, env: Env): Promise<Response> {
  const roomId = roomPath.exec(url.pathname)?.[1];
  if (!roomId || (url.search !== "?role=host" && url.search !== "?role=guest")) {
    return new Response("Not found", { status: 404 });
  }
  if (request.method !== "GET") {
    return new Response(null, { status: 405, headers: { Allow: "GET" } });
  }
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return new Response("WebSocket upgrade required", {
      status: 426,
      headers: { Upgrade: "websocket" },
    });
  }
  // Browsers supply Origin. The CLI can omit it; neither client needs a relay account.
  const origin = request.headers.get("Origin");
  if (url.protocol !== "https:" || (origin !== null && origin !== url.origin)) {
    return new Response("Forbidden", { status: 403 });
  }
  const key = request.headers.get("CF-Connecting-IP") ?? "unknown";
  const { success } = await env.LIMITER.limit({ key });
  if (!success) {
    return new Response("Too many connections", { status: 429, headers: { "Retry-After": "60" } });
  }
  return env.ROOMS.getByName(roomId).fetch(request);
}

async function route(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  if (url.host !== domain) return new Response(null, { status: 421 });
  if (url.pathname.startsWith("/r/")) return relay(request, url, env);
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
  }
  if (url.protocol === "http:") {
    url.protocol = "https:";
    return Response.redirect(url.href, 308);
  }
  if (url.pathname === "/healthz") return new Response("ok\n");
  if (url.pathname.startsWith("/runtime/")) return serveRuntime(request, url, env.RUNTIME, ctx);
  return env.ASSETS.fetch(request);
}

export default {
  async fetch(request, env, ctx) {
    const response = await route(request, env, ctx);
    if (response.webSocket) return response;

    // Responses from the assets binding and the edge cache have immutable headers.
    const result = new Response(request.method === "HEAD" ? null : response.body, response);
    const { headers } = result;
    headers.set("Content-Security-Policy", csp);
    headers.set("Referrer-Policy", "no-referrer");
    headers.set("Strict-Transport-Security", "max-age=31536000");
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("X-Frame-Options", "DENY");
    headers.set("Cross-Origin-Opener-Policy", "same-origin");
    headers.set("Cross-Origin-Embedder-Policy", "require-corp");
    headers.set("Cross-Origin-Resource-Policy", "same-origin");
    headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    if (headers.get("Content-Type")?.startsWith("text/html")) {
      // Prevent edge injection of analytics into the page that receives the invite fragment.
      headers.set("Cache-Control", "no-store, no-transform");
    } else if (!headers.has("Cache-Control")) {
      headers.set("Cache-Control", "no-store");
    }
    return result;
  },
} satisfies ExportedHandler<Env>;
