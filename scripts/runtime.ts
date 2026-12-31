import { createHash } from "node:crypto";
import { mkdir, rename, rm } from "node:fs/promises";
import { ternVersion as version } from "../package.json";
import { glue, verifyManifest, wasm } from "./tern-release";

const manifest = "tern-build-manifest.txt";
const signature = "tern-build-manifest.txt.sig";
type Digest = { size: number; sha256: string };

export async function acquire(path: string, url: string, expected: Digest | number) {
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

export async function prepareBuild(expectedCommit?: string) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Expected a stable Tern version");
  const dir = `.runtime/${version}`;
  const build = `https://build.stencil.so/web/tern/${version}`;
  await mkdir(dir, { recursive: true });
  await Promise.all([
    acquire(`${dir}/${manifest}`, `${build}/${manifest}`, 64 * 1024),
    acquire(`${dir}/${signature}`, `${build}/${signature}`, 1024),
  ]);
  const { commit, files } = verifyManifest(
    await Bun.file(`${dir}/${manifest}`).bytes(),
    await Bun.file(`${dir}/${signature}`).bytes(),
    version,
    expectedCommit,
  );
  const source = `https://raw.githubusercontent.com/stencil-hq/tern/${commit}`;
  await Promise.all([
    acquire("public/tern-license.txt", `${source}/LICENSE`, 64 * 1024),
    acquire("public/tern-notices.txt", `${source}/THIRD-PARTY-NOTICES.txt`, 16 * 1024 * 1024),
  ]);
  // Only the local browser test needs a copy of the binaries.
  if (expectedCommit || import.meta.main) {
    for (const name of [glue, wasm] as const) {
      await acquire(`${dir}/${name}`, `${build}/${name}`, files[name]);
    }
  }
  return files[wasm].size;
}

if (import.meta.main) await prepareBuild();
