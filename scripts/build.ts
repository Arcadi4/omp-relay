import { cp, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { prepareBuild } from "./runtime";

const root = resolve(import.meta.dir, "..");
const dist = resolve(root, "dist");
const output = resolve(root, ".cloudflare/output");
const worker = `${output}/v1/workers/default`;
const name = "omp-relay";
const hostname = (await Bun.file(resolve(root, "CNAME")).text()).trim();
if (!hostname || new URL(`https://${hostname}`).hostname !== hostname) {
  throw new Error("CNAME must contain a single hostname");
}

// Cloudflare Build Output v1. Keep the Worker bundle outside the public assets.
const config = {
  name,
  compatibilityDate: "2026-12-01",
  domains: [{ hostname, production: true, previews: false }],
  workersDev: false,
  previewUrls: false,
  assets: { runWorkerFirst: true },
  exports: {
    Room: { type: "durable-object", storage: "sqlite" },
  },
  env: {
    ROOMS: { type: "durable-object", worker: name, exportName: "Room" },
    ASSETS: { type: "assets" },
    LIMITER: { type: "rate-limit", namespace: "42719603", simple: { limit: 60, period: 60 } },
  },
  manifest: {
    type: "complete",
    mainModule: "index.js",
    modules: { "index.js": { type: "esm" } },
  },
};

const wasmBytes = String(await prepareBuild(process.env.TERN_COMMIT));
await Promise.all([dist, output].map((path) => rm(path, { recursive: true, force: true })));
await cp(resolve(root, "public"), dist, { recursive: true });
await Promise.all([
  cp(new URL(import.meta.resolve("daisyui/LICENSE")), `${dist}/daisyui-license.txt`),
  Bun.build({
    entrypoints: [resolve(root, "web/main.ts"), resolve(root, "web/style.css")],
    outdir: dist,
    target: "browser",
    format: "esm",
    define: { wasmBytes },
    minify: true,
  }),
  Bun.build({
    entrypoints: [resolve(root, "src/index.ts")],
    outdir: `${worker}/bundle`,
    target: "browser",
    format: "esm",
    define: { RELAY_HOST: JSON.stringify(hostname) },
    external: ["cloudflare:workers"],
  }),
]);

await cp(dist, `${worker}/assets`, { recursive: true });
await Bun.write(`${worker}/worker.config.json`, JSON.stringify(config, null, 2));
// Let cf deploy --prebuilt resolve CLOUDFLARE_ACCOUNT_ID at deployment time.
await Bun.write(`${output}/v1/config.json`, JSON.stringify({ buildContext: { isPreview: false } }));
