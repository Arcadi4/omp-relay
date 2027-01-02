# OMP Relay

This is a self-hosted relay and browser guest for **stock [OMP](https://github.com/can1357/oh-my-pi)**. The host runs OMP and owns the session. The browser runs [Tern](https://github.com/stencil-hq/tern) as a WASM/WebGPU renderer. Cloudflare routes encrypted traffic. A host should not need a patched CLI, a Tern daemon, or a relay account.

## Project decisions

- Keep the deployment small and stateless. Use one origin for the shell, WebSocket, runtime and fonts. `CNAME` is the hostname source for Cloudflare, request validation and CSP. Derive browser URLs from `location`.
- Use Bun for tooling, bundling and tests. OMP's `@oh-my-pi/pi-wire` ships TypeScript and targets Bun. Production runs compiled JavaScript in Workers and browsers. Keep Bun-only APIs out of both bundles. Use the pinned TypeScript and retain `bun.lock`.
- Keep the HTML shell thin: plain TypeScript, native controls and locally bundled daisyUI CSS. Neutral black and white, compact spacing, descriptive labels, no logo or React. Keep separate copyable commands for **Read-only** (`/collab view`) and **Full permission** (`/collab`), each followed by the relay's `wss://` origin.
- Render session content and input through Tern, not a second DOM chat UI. Use the official web build rather than compiling a fork. Keep upstream attribution and ship the license and notice files.

## Protocol and privacy

- Treat the entire invitation as a secret, including view-only links. The fragment contains the room key and may include a write token. Keep it in the address bar and browser history so a session survives reload and can be found again. Never put it in logs, screenshots, errors, analytics, page storage or server requests. Upstream parser errors can include the original link.
- The host decides write access. A token alone cannot override a read-only welcome. Keep writes disabled until the snapshot is complete. Do not replay prompts, approvals or control actions on reconnect.
- Keep the Durable Object unaware of transcript contents. Preserve hibernation: store room membership on socket attachments, not in process-local maps. The relay assigns guest IDs, overwrites claimed IDs and reserves zero for broadcast. Never reuse a retired ID under the same host or let late callbacks affect a replacement host.
- Keep browser traffic same-origin and preserve CSP, cross-origin isolation and the HTML `no-transform` policy. CLI clients may omit `Origin`. Browser clients must match the relay origin.
- Font selection stays in the browser. Tern's `fontUrl` daemon lookup would send missing Unicode codepoints, potentially revealing session text. Route only recognized static font requests through the Worker. This also avoids requiring direct GitHub access from mainland China. Preserve Tern's digest checks and cache. Revisit the narrow fetch override when [Tern #2147](https://github.com/stencil-hq/tern/issues/2147) has an upstream solution.

## Debugging a session

- Distinguish the encrypted OMP connection (`web/socket.ts`, `web/guest.ts`) from the local Tern surface protocol (`web/presenter.ts`, `web/frames.ts`). The guest joins while WASM downloads. Retrying the renderer should keep a healthy guest and its snapshot. Leave must cancel both.
- **Reconnecting does not prove a socket closed.** A host can request a fresh snapshot on the same connection. Record close code, visibility, host resync and time to welcome vs. final snapshot separately, without payloads. `4001` means the host room closed. A following `4004` can be transient while the host recreates it. An initial `4004` means no such room.
- Test tab switching separately from navigation (`pagehide` leaves the session). The background timeout policy in `web/surface.ts` covers the WASM transfer only. Measure stalls by foreground inactivity, not total download time. Show decoded bytes against the signed manifest size, not the potentially compressed `Content-Length`.
- Tern draws the editor on a canvas. Respect frame credits, diff against the last **sent** view, and wait for acknowledgment before accepting Return for a new dialog. Otherwise an in-flight keystroke can approve a request the user has not seen.

## Development and verification

Run from the repository root. Use the Bun version in `.github/workflows/sync-tern.yml` and `bun install --frozen-lockfile`. Choose checks for the change:

| Command                                                | Coverage and prerequisites                                                                                                                                                              |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun run check`                                        | Type-check both the browser/tooling and Worker targets.                                                                                                                                 |
| `bun test test/release.test.ts`                        | Local release download and digest checks.                                                                                                                                               |
| `bun run build`                                        | Build `dist/` and `.cloudflare/output/`. Requires network access to Stencil and GitHub for the signed manifest and notices.                                                             |
| `bun run runtime && bun run build && bun test/tern.ts` | Fetch verified local binaries, build, then exercise the candidate in installed Google Chrome via `playwright-core`. No separate Chromium download. The font check needs network access. |
| `RELAY_ORIGIN="https://$(cat CNAME)" bun run test:e2e` | **Live deployment**: creates disposable rooms against the configured host. Use an authorized deployment. Without `RELAY_ORIGIN` the integration tests skip.                             |

The Chrome test uses a local Bun socket pair, **not** the Worker or Durable Object. The live relay suite uses a fixture host, **not** a real browser. For interoperability changes, also exercise a disposable stock OMP session in Chrome with both permission levels. For asset changes, check actual GETs through the deployed Worker. A successful local mount or `/healthz` cannot verify edge delivery.

## Releases and deployment

- **Pushing to `main` triggers a production Cloudflare Workers Build.** Use `cf`, not Wrangler. GitHub Actions promotes Tern only. Do not add a second deployment workflow. `bun run deploy` performs a real manual deployment via `cf deploy --prebuilt`, not a local check.
- `package.json` → `ternVersion` is the only Tern pin. No separate Tern lockfile, committed binaries, R2 bucket, GitHub release mirror or download-source switch. `.runtime/`, build outputs and downloaded Tern notices are generated.
- **Promote Tern** checks stable releases every six hours. Manual dispatch on `main` rechecks an unchanged latest pin **or promotes a newer release**. It verifies the signed manifest against the tag commit, checks JS/WASM sizes and SHA-256, then runs Chrome before committing only the version change directly to `main`. If `main` moved, rerun against the new head. Use current major tags for Actions, not commit SHAs.
- Normal builds verify the manifest and obtain notices but do not bundle the large runtime. On a cache miss the Worker streams the pinned files from `build.stencil.so`. This depends on upstream availability and does not rehash each response. Keep JS and WASM version-matched. Review signing-key changes independently against upstream source.
- Cloudflare previously rejected `redirect: "error"` before contacting Stencil, producing a 502 that local tests missed. Keep `redirect: "manual"` and require HTTP 200. Cache only complete canonical GET representations, never a client's range or conditional response.
