import { $ } from "bun";
import { appendFile } from "node:fs/promises";
import project from "../package.json";

const pinned = project.ternVersion;
const { GITHUB_REPOSITORY: repo, GITHUB_SHA: base } = process.env;
if (!repo || !base) throw new Error("Run the Promote Tern workflow on main");
const upstream = "repos/stencil-hq/tern";
async function stage(output: string) {
  const tag = (await $`gh api ${upstream}/releases/latest --jq .tag_name`.text()).trim();
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error(`Unexpected stable tag: ${tag}`);
  const version = tag.slice(1);
  // Manual runs can recheck the current runtime without creating an empty commit.
  const recheck = version === pinned && process.env.GITHUB_EVENT_NAME === "workflow_dispatch";
  if (!recheck && Bun.semver.order(version, pinned) <= 0) {
    console.log(`No newer Tern release than ${pinned}`);
    return;
  }
  const commit = (await $`gh api ${upstream}/commits/${tag} --jq .sha`.text()).trim();
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error(`Missing upstream commit for ${tag}`);
  if (!recheck) {
    const next = { ...project, ternVersion: version };
    await Bun.write("package.json", JSON.stringify(next, null, 2) + "\n");
  }
  await appendFile(output, `commit=${commit}\npromote=${!recheck}\n`);
  console.log(`Prepared Tern ${version} for browser testing`);
}

async function promote() {
  // Do not advance a different revision if main moved during the browser test.
  const input = {
    branch: { repositoryNameWithOwner: repo, branchName: "main" },
    expectedHeadOid: base,
    message: { headline: `chore: pin Tern ${pinned}` },
    fileChanges: {
      additions: [
        {
          path: "package.json",
          contents: Buffer.from(await Bun.file("package.json").bytes()).toString("base64"),
        },
      ],
    },
  };
  const query = `mutation($input: CreateCommitOnBranchInput!) {
    createCommitOnBranch(input: $input) { commit { url } }
  }`;
  const request = Buffer.from(JSON.stringify({ query, variables: { input } }));
  await $`gh api graphql --input - --jq .data.createCommitOnBranch.commit.url < ${request}`;
}

const mode = Bun.argv[2];
if (mode === "prepare" && process.env.GITHUB_OUTPUT) await stage(process.env.GITHUB_OUTPUT);
else if (mode === "promote") await promote();
else throw new Error("Run the Promote Tern workflow on main");
