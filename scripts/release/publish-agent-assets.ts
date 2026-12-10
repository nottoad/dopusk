import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { verifyAgentAssets } from "./agent-assets";

interface Asset {
  id: number;
  name: string;
  size: number;
  digest: string | null;
  state: string;
}

interface Release {
  id: number;
  tag_name: string;
  draft: boolean;
  body: string | null;
}

export function planAssets(
  directory: string,
  names: readonly string[],
  remote: Asset[],
  allowStarter = false,
): { missing: string[]; starters: number[] } {
  if (new Set(remote.map((asset) => asset.name)).size !== remote.length) {
    throw new Error("Duplicate remote asset");
  }
  const starters: number[] = [];
  for (const asset of remote) {
    if (!names.includes(asset.name)) throw new Error(`Unexpected remote asset: ${asset.name}`);
    if (
      allowStarter &&
      asset.state === "starter" &&
      asset.size === 0 &&
      asset.digest === null &&
      Number.isSafeInteger(asset.id) &&
      asset.id > 0
    ) {
      starters.push(asset.id);
      continue;
    }
    const path = join(directory, asset.name);
    const digest = createHash("sha256").update(readFileSync(path)).digest("hex");
    if (
      asset.state !== "uploaded" ||
      asset.size !== statSync(path).size ||
      asset.digest !== `sha256:${digest}`
    ) {
      throw new Error(`Remote asset differs: ${asset.name}`);
    }
  }
  return {
    missing: names.filter(
      (name) => !remote.some((asset) => asset.name === name && asset.state === "uploaded"),
    ),
    starters,
  };
}

function gh(...args: string[]): string {
  return execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
}

function pages<T>(endpoint: string): T[] {
  return (JSON.parse(gh("api", "--paginate", "--slurp", endpoint)) as T[][]).flat();
}

function main(): void {
  const {
    GITHUB_REPOSITORY: repo,
    GITHUB_RUN_ID: run,
    GITHUB_SHA: sha,
    TAG: tag,
    VERSION: version,
    LATEST: latest,
    RUNNER_TEMP: temp,
  } = process.env;
  if (!repo || !run || !sha || !tag || !version || !latest || !temp)
    throw new Error("Missing release metadata");
  const directory = join(temp, "agent");
  verifyAgentAssets(directory, version);
  const names = [
    `dopusk-vpn-agent-${version}-linux-x64`,
    `dopusk-vpn-agent-${version}-linux-arm64`,
    "SHA256SUMS",
  ];
  const marker = `<!-- dopusk-release-run=${run} sha=${sha} -->`;
  const releases = pages<Release>(`repos/${repo}/releases?per_page=100`).filter(
    (release) => release.tag_name === tag,
  );
  if (releases.length > 1) throw new Error("Multiple releases for tag");
  let release = releases[0];
  if (!release) {
    const body = join(temp, "body.md");
    writeFileSync(body, `${readFileSync(body, "utf8")}\n${marker}\n`);
    gh(
      "release",
      "create",
      tag,
      "--repo",
      repo,
      "--verify-tag",
      "--draft",
      "--title",
      version,
      "--notes-file",
      body,
    );
    release = pages<Release>(`repos/${repo}/releases?per_page=100`).find(
      (item) => item.tag_name === tag,
    );
    if (!release) throw new Error("Created draft is missing");
  }
  if (release.draft && !release.body?.includes(marker))
    throw new Error("Draft belongs to another run");
  const assets = () => pages<Asset>(`repos/${repo}/releases/${release.id}/assets?per_page=100`);
  const { missing, starters } = planAssets(directory, names, assets(), release.draft);
  if (!release.draft && missing.length) throw new Error("Published release is incomplete");
  for (const id of starters) gh("api", "--method", "DELETE", `repos/${repo}/releases/assets/${id}`);
  for (const name of missing) gh("release", "upload", tag, join(directory, name), "--repo", repo);
  if (planAssets(directory, names, assets()).missing.length)
    throw new Error("Release assets are incomplete");
  if (release.draft)
    gh("release", "edit", tag, "--repo", repo, "--draft=false", `--latest=${latest}`);
  console.log("Release assets verified and published");
}

if (import.meta.main) main();
