import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquire } from "../scripts/runtime";

const expected = { size: 4, sha256: createHash("sha256").update("wasm").digest("hex") };

test("reject truncated and same-size substitutions before installing the runtime", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tern-"));
  try {
    const path = join(dir, "runtime.wasm");
    for (const data of ["was", "evil"]) {
      await expect(acquire(path, `data:,${data}`, expected)).rejects.toThrow("SHA-256");
      expect(await Bun.file(path).exists()).toBe(false);
    }
    await Bun.write(path, "evil");
    await acquire(path, "data:,wasm", expected);
    expect(await Bun.file(path).text()).toBe("wasm");
  } finally {
    await rm(dir, { recursive: true });
  }
});
