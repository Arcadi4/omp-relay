import { ternVersion as version } from "../package.json";
import { fontOrigin, fontPrefix, fontType } from "./fonts";

const immutable = "public, max-age=31536000, immutable";
const contentTypes: Record<string, string> = {
  [`/runtime/${version}/stencil_tern_web.js`]: "text/javascript; charset=utf-8",
  [`/runtime/${version}/stencil_tern_web_bg.wasm`]: "application/wasm",
};

function matches(tags: string, etag: string | null, weak: boolean): boolean {
  if (tags === "*") return true;
  if (!etag) return false;
  // Edge compression can weaken the ETag seen by the browser.
  const expected = weak ? etag.replace(/^W\//, "") : etag;
  if (!weak && etag.startsWith("W/")) return false;
  for (const tag of tags.split(",")) {
    const value = tag.trim();
    if (value === expected || (weak && value === `W/${expected}`)) return true;
  }
  return false;
}

// Apply the same validator precedence on cache hits, origin misses, GET and HEAD.
function precondition(request: Headers, resource: Headers): 304 | 412 | undefined {
  const match = request.get("If-Match");
  const unmodified = request.get("If-Unmodified-Since");
  if (match !== null) {
    if (!matches(match, resource.get("ETag"), false)) return 412;
  } else if (unmodified && Date.parse(resource.get("Last-Modified")!) > Date.parse(unmodified)) {
    return 412;
  }
  const noneMatch = request.get("If-None-Match");
  const modified = request.get("If-Modified-Since");
  if (noneMatch !== null) {
    if (matches(noneMatch, resource.get("ETag"), true)) return 304;
  } else if (modified && Date.parse(resource.get("Last-Modified")!) <= Date.parse(modified)) {
    return 304;
  }
}

export async function serveRuntime(
  request: Request,
  url: URL,
  ctx: ExecutionContext,
): Promise<Response> {
  const font = url.pathname.startsWith(fontPrefix + "/")
    ? url.pathname.slice(fontPrefix.length)
    : undefined;
  const type = font ? fontType(font) : contentTypes[url.pathname];
  if (!type) return new Response("Not found", { status: 404 });

  // Use only the canonical GET key. Never let a query, Range, or client validator
  // change the representation stored in the shared cache.
  const cacheKey = `${url.origin}/stencil${url.pathname}`;
  const cached = await caches.default.match(cacheKey);
  const head = request.method === "HEAD";
  let response = cached;
  if (!response) {
    const source = font
      ? fontOrigin + font
      : `https://build.stencil.so/web/tern/${url.pathname.slice("/runtime/".length)}`;
    const asset = await fetch(source, {
      method: request.method,
      headers: { "Accept-Encoding": "identity" },
      redirect: "manual",
    }).catch(() => null);
    if (asset?.status !== 200 || (!head && !asset.body)) {
      await asset?.body?.cancel();
      return new Response("Tern runtime unavailable", { status: 502 });
    }
    const headers = new Headers({ "Content-Type": type, "Cache-Control": immutable });
    for (const name of ["Content-Length", "ETag", "Last-Modified"]) {
      const value = asset.headers.get(name);
      if (value) headers.set(name, value);
    }
    response = new Response(asset.body, { headers });
  }

  const status = precondition(request.headers, response.headers);
  if (head || status) {
    await response.body?.cancel();
    if (status === 412) return new Response(null, { status });
    return new Response(null, { status: status ?? 200, headers: response.headers });
  }
  if (cached) return cached;
  ctx.waitUntil(caches.default.put(cacheKey, response.clone()));
  return response;
}
