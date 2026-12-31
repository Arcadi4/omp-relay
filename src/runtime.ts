import { version } from "./tern";

const contentTypes: Record<string, string> = {
  [`/runtime/${version}/stencil_tern_web.js`]: "text/javascript; charset=utf-8",
  [`/runtime/${version}/stencil_tern_web_bg.wasm`]: "application/wasm",
};

function matches(tags: string, etag: string, weak: boolean): boolean {
  if (tags === "*") return true;
  // Edge compression can weaken the ETag seen by the browser.
  const expected = weak ? etag.replace(/^W\//, "") : etag;
  if (!weak && etag.startsWith("W/")) return false;
  for (const tag of tags.split(",")) {
    const value = tag.trim();
    if (value === expected || (weak && value === `W/${expected}`)) return true;
  }
  return false;
}

// Apply the same validator precedence on cache hits, R2 misses, GET and HEAD.
function precondition(request: Headers, resource: Headers): 304 | 412 | undefined {
  const match = request.get("If-Match");
  const unmodified = request.get("If-Unmodified-Since");
  if (match !== null) {
    if (!matches(match, resource.get("ETag")!, false)) return 412;
  } else if (unmodified && Date.parse(resource.get("Last-Modified")!) > Date.parse(unmodified)) {
    return 412;
  }
  const noneMatch = request.get("If-None-Match");
  const modified = request.get("If-Modified-Since");
  if (noneMatch !== null) {
    if (matches(noneMatch, resource.get("ETag")!, true)) return 304;
  } else if (modified && Date.parse(resource.get("Last-Modified")!) <= Date.parse(modified)) {
    return 304;
  }
}

export async function serveRuntime(
  request: Request,
  url: URL,
  bucket: R2Bucket,
  ctx: ExecutionContext,
): Promise<Response> {
  const type = contentTypes[url.pathname];
  if (!type) return new Response("Not found", { status: 404 });

  // Use only the canonical GET key. Never let a query, Range, or client validator
  // change the representation stored in the shared cache.
  const cacheKey = url.origin + url.pathname;
  const cached = await caches.default.match(cacheKey);
  const head = request.method === "HEAD";
  let response = cached;
  if (!response) {
    const key = url.pathname.slice(1);
    const data = head ? null : await bucket.get(key);
    const object = head ? await bucket.head(key) : data;
    if (!object) return new Response("Not found", { status: 404 });
    response = new Response(data?.body ?? null, {
      headers: {
        "Content-Type": type,
        "Content-Length": String(object.size),
        "Cache-Control": "public, max-age=31536000, immutable",
        "Last-Modified": object.uploaded.toUTCString(),
        ETag: object.httpEtag,
      },
    });
  }

  const status = precondition(request.headers, response.headers);
  if (head || status) {
    await response.body?.cancel();
    if (status === 412) return new Response(null, { status });
    return new Response(null, { status: status ?? 200, headers: response.headers });
  }
  if (!cached) {
    // Workerd tees the native stream with backpressure. Start both consumers
    // together instead of waiting for the entire WASM file before responding.
    ctx.waitUntil(caches.default.put(cacheKey, response.clone()));
  }
  return response;
}
