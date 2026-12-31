import { $, S3Client } from "bun";
import { createHash } from "node:crypto";
import { version as pinned } from "../src/tern";
import { prepare, type Runtime } from "./runtime";
import { glue, wasm } from "./tern-release";

const { GITHUB_REPOSITORY: repo, GITHUB_SHA: base } = process.env;
if (!repo || !base) throw new Error("Run the Mirror Tern workflow on main");
const api = `repos/${repo}`;
const upstream = "repos/stencil-hq/tern";
const bucket = "omp-relay-runtime";
type Release = {
  tag_name: string;
  draft: boolean;
  assets: { name: string; digest: string; size: number }[];
};

async function mirrorR2({ version, files, dir }: Runtime) {
  // Object-only credentials are accepted by R2's S3 API, not its management API.
  const { R2_ACCESS_KEY_ID, R2_MIRROR_TOKEN, CLOUDFLARE_ACCOUNT_ID } = process.env;
  if (!R2_ACCESS_KEY_ID || !R2_MIRROR_TOKEN || !CLOUDFLARE_ACCOUNT_ID) {
    throw new Error("Missing R2 mirror credentials");
  }
  const r2 = new S3Client({
    bucket,
    endpoint: `https://${CLOUDFLARE_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    region: "auto",
    accessKeyId: R2_ACCESS_KEY_ID,
    secretAccessKey: createHash("sha256").update(R2_MIRROR_TOKEN).digest("hex"),
  });
  for (const name of [glue, wasm] as const) {
    const key = `runtime/${version}/${name}`;
    const object = r2.file(key);
    if (!(await object.exists())) {
      const mime = name === wasm ? "application/wasm" : "application/javascript";
      const response = await fetch(object.presign({ method: "PUT" }), {
        method: "PUT",
        headers: { "If-None-Match": "*", "Content-Type": mime },
        body: Bun.file(`${dir}/${name}`),
      });
      if (!response.ok) throw new Error(`R2 upload ${key}: ${response.status}`);
    }
    const hash = createHash("sha256");
    for await (const chunk of object.stream()) hash.update(chunk);
    if (hash.digest("hex") !== files[name].sha256) throw new Error(`R2 digest mismatch: ${key}`);
    console.log(`Verified ${key} in R2`);
  }
}

async function mirror(runtime: Runtime, release?: Release) {
  const { version, files, commit, names, dir } = runtime;
  const tag = `tern-v${version}`;
  const notes = `Web runtime mirrored from https://github.com/stencil-hq/tern/releases/tag/v${version} (${commit}). See the attached license and third-party notices.`;
  await mirrorR2(runtime);
  if (!release) {
    await $`gh release create ${tag} --repo ${repo} --draft --target ${base} --title ${`Tern ${version}`} --notes ${notes}`;
  }
  const missing = names.filter((name) => !release?.assets.some((a) => a.name === name));
  if (missing.length) {
    const paths = missing.map((name) => `${dir}/${name}`);
    await $`gh release upload ${tag} ${paths} --repo ${repo}`;
  }
  const assets: Release["assets"] =
    await $`gh release view ${tag} --repo ${repo} --json assets --jq .assets`.json();
  for (const [name, { size, sha256 }] of Object.entries(files)) {
    const asset = assets.find((a) => a.name === name);
    if (asset?.size !== size || asset.digest !== `sha256:${sha256}`) {
      throw new Error(`GitHub digest mismatch: ${tag}/${name}`);
    }
  }
  // A public release is the completion marker for both stores.
  await $`gh release edit ${tag} --repo ${repo} --draft=false --latest=false`;
  return assets;
}

async function propose(version: string, branch: string, assets: Release["assets"]) {
  const binary = assets.find((a) => a.name === wasm);
  if (
    !binary ||
    !/^sha256:[a-f0-9]{64}$/.test(binary.digest) ||
    !Number.isSafeInteger(binary.size)
  ) {
    throw new Error("Missing GitHub WASM metadata");
  }
  const next = `export const version = "${version}";\nexport const wasmBytes = ${binary.size};\nexport const wasmSha256 = "${binary.digest.slice(7)}";\n`;
  const title = `chore: pin Tern ${version}`;
  const ref = `refs/heads/${branch}`;
  const refs = await $`gh api ${`${api}/git/matching-refs/heads/${branch}`}`.json();
  if (!refs.some((entry: { ref: string }) => entry.ref === ref)) {
    await $`gh api ${api}/git/refs -f ref=${ref} -f sha=${base} --silent`;
  }
  const file = `${api}/contents/src/tern.ts`;
  const current = await $`gh api ${`${file}?ref=${branch}`}`.json();
  const text = Buffer.from(current.content, "base64").toString();
  if (text !== next) {
    if (text !== (await Bun.file("src/tern.ts").text()))
      throw new Error(`Unexpected pin on ${branch}`);
    const content = Buffer.from(next).toString("base64");
    await $`gh api -X PUT ${file} -f branch=${branch} -f sha=${current.sha} -f message=${title} -f content=${content} --silent`;
  }
  const body = `Review the [mirrored runtime](https://github.com/${repo}/releases/tag/tern-v${version}) before promoting it to production.`;
  const pr =
    await $`gh api ${api}/pulls -f base=main -f head=${branch} -f title=${title} -f body=${body} --jq .html_url`
      .nothrow()
      .quiet();
  if (pr.exitCode === 0) console.log(pr.text());
  else if (pr.stderr.includes("not permitted to create or approve pull requests")) {
    console.warn(
      `::warning::Actions cannot open pull requests. Review https://github.com/${repo}/compare/main...${branch}?expand=1`,
    );
  } else throw new Error(pr.stderr.toString());
}

const tag = (await $`gh api ${upstream}/releases/latest --jq .tag_name`.text()).trim();
if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error(`Unexpected stable tag: ${tag}`);
const latest = tag.slice(1);
const releases: Release[] = (await $`gh api ${api}/releases --paginate --slurp`.json()).flat();
const versions: string[] = [pinned];
if (Bun.semver.order(latest, pinned) > 0) versions.push(latest);
for (const version of versions) {
  const release = releases.find((item) => item.tag_name === `tern-v${version}`);
  let assets: Release["assets"];
  if (release && !release.draft) {
    console.log(`Tern ${version} already mirrored`);
    if (version === pinned) continue;
    assets = release.assets;
  } else {
    const commit = (await $`gh api ${upstream}/commits/v${version} --jq .sha`.text()).trim();
    assets = await mirror(await prepare(version, commit), release);
  }
  if (version !== pinned) {
    const branch = `automation/tern-${version}`;
    const head = `${repo.split("/")[0]}:${branch}`;
    const pulls =
      await $`gh api -X GET ${api}/pulls -f state=all -f head=${head} -f base=main`.json();
    if (pulls.length) continue;
    await propose(version, branch, assets);
  }
}
