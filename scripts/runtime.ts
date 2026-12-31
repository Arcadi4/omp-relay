import { createHash } from "node:crypto";
import { mkdir, rename, rm } from "node:fs/promises";
import { $ } from "bun";
import { version, wasmBytes } from "../src/tern";

// Tern 1.0.7, e66a2e03e3953996fdecf3edcadeae647b37aa78. Pin both halves
// of the wasm-bindgen ABI to the release manifest, not a moving CDN URL.
const files = [
  [
    "stencil_tern_web.js",
    "0bee51867003649c8d589498a375204b0138caa183d6ec0c779686f8049e505a",
    "application/javascript",
  ],
  [
    "stencil_tern_web_bg.wasm",
    "c5c6b38d5d66523ccd3f92529f7f9b5c07c584594875c781a72777dd235ee78d",
    "application/wasm",
  ],
] as const;

async function verified(path: string, source: string, digest: string) {
  async function matches(name: string) {
    const file = Bun.file(name);
    if (!(await file.exists())) return false;
    const hash = createHash("sha256");
    for await (const chunk of file.stream()) hash.update(chunk);
    return hash.digest("hex") === digest;
  }
  if (await matches(path)) return;
  const temp = `${path}.${process.pid}.tmp`;
  try {
    const response = await fetch(source, {
      headers: { Accept: "application/vnd.github.raw+json" },
    });
    if (!response.ok) throw new Error(`Download ${source}: ${response.status}`);
    await Bun.write(temp, response);
    if (!(await matches(temp))) throw new Error(`Incorrect release checksum for ${path}`);
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

const blobs = "https://api.github.com/repos/stencil-hq/tern/git/blobs/";
await Promise.all([
  verified(
    "public/tern-license.txt",
    blobs + "d90a6ea82277f531056af45928102fa58d71ae0c",
    "048c9ebb09976a1c2e895d23f91dbe9114bd7858bfd7ff3b6a8f957feccbdfeb",
  ),
  verified(
    "public/tern-notices.txt",
    blobs + "a86e1a4f24ea51a64e7acfa89a4d2107a2cd01f7",
    "6fb8e4779c24910cbab7a92e9c06d58089debc00bf94feda4d314ee6090decb2",
  ),
]);
if (!Bun.argv.includes("--notices-only")) {
  await mkdir(`.runtime/${version}`, { recursive: true });
  for (const [name, digest, mime] of files) {
    const key = `runtime/${version}/${name}`;
    const path = `.${key}`;
    await verified(path, `https://build.stencil.so/web/tern/${version}/${name}`, digest);
    if (mime === "application/wasm" && Bun.file(path).size !== wasmBytes) {
      throw new Error(`Incorrect WASM payload size for Tern ${version}`);
    }
    if (Bun.argv.includes("--upload")) {
      await $`cf r2 objects put ${key} --bucket-name omp-relay-runtime --content-type ${mime} --file ${path}`;
    }
  }
}
