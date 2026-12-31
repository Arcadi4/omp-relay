import { createHash } from "node:crypto";
import { mkdir, rename, rm } from "node:fs/promises";
import { $ } from "bun";
import { version, wasmBytes, wasmSha256 } from "../src/tern";
import { glue, verifyManifest, wasm } from "./tern-release";

const manifest = "tern-build-manifest.txt";
const signature = "tern-build-manifest.txt.sig";
type Digest = { size: number; sha256: string };
export interface Runtime {
  version: string;
  commit: string;
  dir: string;
  files: Record<typeof glue | typeof wasm, Digest>;
  names: string[];
}

async function acquire(path: string, url: string, expected: Digest | number) {
  const limit = typeof expected === "number" ? expected : expected.size;
  if (typeof expected !== "number") {
    const file = Bun.file(path);
    if ((await file.exists()) && file.size === expected.size) {
      const hash = createHash("sha256");
      for await (const chunk of file.stream()) hash.update(chunk);
      if (hash.digest("hex") === expected.sha256) return;
    }
  }

  const temp = `${path}.${process.pid}.tmp`;
  try {
    const response = await fetch(url);
    if (response.status !== 200 || !response.body) {
      throw new Error(`Download ${url}: ${response.status}`);
    }
    const hash = typeof expected === "number" ? null : createHash("sha256");
    const writer = Bun.file(temp).writer();
    let size = 0;
    try {
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > limit) throw new Error(`Download exceeds ${limit} bytes: ${url}`);
        hash?.update(chunk);
        writer.write(chunk);
      }
    } finally {
      await writer.end();
    }
    if (
      !size ||
      (typeof expected !== "number" &&
        (size !== expected.size || hash!.digest("hex") !== expected.sha256))
    ) {
      throw new Error(`Incorrect release size or SHA-256 for ${path}`);
    }
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

async function notices(ref: string, dir: string) {
  const source = `https://raw.githubusercontent.com/stencil-hq/tern/${ref}`;
  await mkdir(dir, { recursive: true });
  await Promise.all([
    acquire(
      `${dir}/${dir === "public" ? "tern-license.txt" : "LICENSE"}`,
      `${source}/LICENSE`,
      64 * 1024,
    ),
    acquire(
      `${dir}/${dir === "public" ? "tern-notices.txt" : "THIRD_PARTY_NOTICES"}`,
      `${source}/THIRD-PARTY-NOTICES.txt`,
      16 * 1024 * 1024,
    ),
  ]);
}

export async function prepare(release: string, commit: string): Promise<Runtime> {
  if (!/^\d+\.\d+\.\d+$/.test(release) || !/^[a-f0-9]{40}$/.test(commit)) {
    throw new Error("Expected a stable version and upstream commit SHA");
  }
  const dir = `.runtime/${release}`;
  const build = `https://build.stencil.so/web/tern/${release}`;
  await mkdir(dir, { recursive: true });
  await Promise.all([
    acquire(`${dir}/${manifest}`, `${build}/${manifest}`, 64 * 1024),
    acquire(`${dir}/${signature}`, `${build}/${signature}`, 1024),
  ]);
  const files = verifyManifest(
    await Bun.file(`${dir}/${manifest}`).bytes(),
    await Bun.file(`${dir}/${signature}`).bytes(),
    release,
    commit,
  );
  if (
    release === version &&
    (files[wasm].size !== wasmBytes || files[wasm].sha256 !== wasmSha256)
  ) {
    throw new Error("Pinned Tern WASM changed upstream");
  }
  for (const name of [glue, wasm] as const) {
    await acquire(`${dir}/${name}`, `${build}/${name}`, files[name]);
  }
  await notices(commit, dir);
  const names = [glue, wasm, manifest, signature, "LICENSE", "THIRD_PARTY_NOTICES"];
  return { version: release, commit, dir, files, names };
}

if (import.meta.main) {
  const [mode, extra] = Bun.argv.slice(2);
  if (
    extra !== undefined ||
    (mode !== undefined && mode !== "--notices-only" && mode !== "--upload")
  ) {
    throw new Error("Usage: bun scripts/runtime.ts [--notices-only | --upload]");
  }
  if (mode === "--notices-only") {
    await notices(`v${version}`, "public");
  } else {
    const response = await fetch(
      `https://api.github.com/repos/stencil-hq/tern/commits/v${version}`,
    );
    if (!response.ok) throw new Error(`Tern commit lookup failed: ${response.status}`);
    const { sha } = (await response.json()) as { sha: string };
    const { dir } = await prepare(version, sha);
    await Promise.all([
      Bun.write("public/tern-license.txt", Bun.file(`${dir}/LICENSE`)),
      Bun.write("public/tern-notices.txt", Bun.file(`${dir}/THIRD_PARTY_NOTICES`)),
    ]);
    if (mode === "--upload") {
      for (const name of [glue, wasm]) {
        const key = `runtime/${version}/${name}`;
        const mime = name === wasm ? "application/wasm" : "application/javascript";
        const path = `${dir}/${name}`;
        await $`cf r2 objects put ${key} --bucket-name omp-relay-runtime --content-type ${mime} --file ${path}`;
      }
    }
  }
}
