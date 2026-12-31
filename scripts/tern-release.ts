import { createVerify } from "node:crypto";

// Stencil's production SPKI pin from stencil-hq/tern v1.0.8 app/tern/src/signed.rs.
// A key rotation requires review here, not a download from the release server.
const releaseKey = `-----BEGIN PUBLIC KEY-----
MIIBojANBgkqhkiG9w0BAQEFAAOCAY8AMIIBigKCAYEA2TicY6aI2WCeyXRkWzQi
GpiMU4R7kFR0bF2oj1zlZaG8zlftHHxmlAuJix+AUsalrkBKrJhmsjI3nr1c9aWb
vVhDJsiSh7z9u3BEoiGjgqFOp9XwkcCjKeG8MkkoMlWXLEsAk0XqeI3U+7j1CU+0
nKabtTHUM1yF/gh2MAOW1p/4Gi1JH+GaB+RR6u0WfxRDxvdNNlgeZ6GW/xGDn/9N
eEzFcf6ZH40E4NYrlxDsQrxJvX3Q6pwA47MH1k0cbzOMWp5JK/UC6wDDPtZoCgkS
KM3+qMdfOJS5J0CoALTRm4caW5iecqPB/CA+aTY+MM9iRGvcWbWndcUZnMr9Ux+1
K94E5/tVkTnCsPUwaYHEpB2tsXjfqLldV4XTeEzI1RXt0xf7cgdmDOyvze49ub6Q
DpC9u9oPwOa+sAeydeYpBuFPC9PL53xMtmrsfYCTo0OgJJaDdNxM1tLPf4BPxGoQ
c6riTAkyoC9llu8ohDNiAp5oZsvM+cAk/3QK/ZsLUD97AgMBAAE=
-----END PUBLIC KEY-----`;

export const glue = "stencil_tern_web.js";
export const wasm = "stencil_tern_web_bg.wasm";

export function verifyManifest(
  manifest: Uint8Array,
  signature: Uint8Array,
  version: string,
  expectedCommit?: string,
) {
  const verifier = createVerify("RSA-SHA256");
  verifier.update("stencil.build-manifest.v1\n");
  verifier.update(manifest);
  if (!verifier.verify(releaseKey, signature)) {
    throw new Error("Invalid Stencil release signature");
  }

  const text = new TextDecoder().decode(manifest);
  const commit = /^source stencil-hq\/tern@([a-f0-9]{40})$/m.exec(text)?.[1];
  const header = `product tern\nversion ${version}\nchannel stable\nsource stencil-hq/tern@${commit}\n`;
  if (
    !commit ||
    (expectedCommit && commit !== expectedCommit) ||
    !text.startsWith(header) ||
    !text.endsWith("\n")
  ) {
    throw new Error(
      `Expected a stable Tern ${version} manifest from stencil-hq/tern@${expectedCommit ?? "a valid commit"}`,
    );
  }

  const files = new Map<string, { size: number; sha256: string }>();
  for (const line of text.slice(header.length, -1).split("\n")) {
    if (line.startsWith("tree ")) continue;
    const match = /^file ([a-f0-9]{64}) ([1-9]\d*) (\S+) (\S+)$/.exec(line);
    if (!match) throw new Error(`Malformed Tern manifest record: ${line}`);
    const [, sha256, bytes, target, name] = match;
    if (name !== glue && name !== wasm) continue;
    const size = Number(bytes);
    if (target !== "web-wasm32" || !Number.isSafeInteger(size) || files.has(name)) {
      throw new Error(`Invalid or duplicate manifest entry for ${name}`);
    }
    files.set(name, { size, sha256 });
  }
  const js = files.get(glue);
  const binary = files.get(wasm);
  if (!js || !binary) throw new Error("Missing Tern web runtime in signed manifest");
  return { commit, files: { [glue]: js, [wasm]: binary } };
}
