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
  upload_url: string;
}

const UPLOAD_ATTEMPTS = 3;
const UPLOAD_RETRY_DELAY_MS = 5000;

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

export function assetUploadUrl(uploadUrl: string, name: string): string {
  const base = uploadUrl.replace(/\{[^}]*\}$/, "");
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    throw new Error(`Invalid release upload URL: ${uploadUrl}`);
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    /[{}]/.test(base) ||
    !url.pathname.endsWith("/assets")
  ) {
    throw new Error(`Invalid release upload URL: ${uploadUrl}`);
  }
  url.searchParams.set("name", name);
  return url.toString();
}

export function parseCreatedDraft(raw: string, tag: string): Release {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Invalid created draft response");
  }
  const candidate = parsed as Partial<Release>;
  if (
    typeof candidate.id !== "number" ||
    !Number.isSafeInteger(candidate.id) ||
    candidate.id <= 0 ||
    candidate.tag_name !== tag ||
    candidate.draft !== true ||
    typeof candidate.body !== "string" ||
    typeof candidate.upload_url !== "string" ||
    !candidate.upload_url
  ) {
    throw new Error("Invalid created draft response");
  }
  assetUploadUrl(candidate.upload_url, "SHA256SUMS");
  return {
    id: candidate.id,
    tag_name: candidate.tag_name,
    draft: candidate.draft,
    body: candidate.body,
    upload_url: candidate.upload_url,
  };
}

function gh(...args: string[]): string {
  return execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
}

function uploadAsset(url: string, path: string): void {
  execFileSync(
    "gh",
    [
      "api",
      "--method",
      "POST",
      url,
      "-H",
      "Content-Type: application/octet-stream",
      "--input",
      path,
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
}

function ghStderr(error: unknown): string {
  const { stderr } = (error ?? {}) as { stderr?: unknown };
  return typeof stderr === "string" ? stderr : "";
}

// gh reports every refused request with "HTTP <status>"; anything else is a transport failure.
export function isRetryableUpload(stderr: string): boolean {
  const status = [...stderr.matchAll(/\bHTTP (\d{3})\b/g)].at(-1)?.[1];
  return status === undefined || Number(status) >= 500;
}

function pages<T>(endpoint: string): T[] {
  return (JSON.parse(gh("api", "--paginate", "--slurp", endpoint)) as T[][]).flat();
}

function verifyTagExists(repo: string, tag: string): void {
  const segments = tag.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new Error(`Invalid tag: ${tag}`);
  }
  const refPath = segments.map(encodeURIComponent).join("/");
  const parsed: unknown = JSON.parse(gh("api", `repos/${repo}/git/ref/tags/${refPath}`));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Tag does not exist: ${tag}`);
  }
  const candidate = parsed as { ref?: unknown; object?: { sha?: unknown } };
  if (
    candidate.ref !== `refs/tags/${tag}` ||
    typeof candidate.object?.sha !== "string" ||
    !candidate.object.sha
  ) {
    throw new Error(`Tag does not exist: ${tag}`);
  }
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
  if (latest !== "true" && latest !== "false") throw new Error(`Invalid LATEST value: ${latest}`);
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
    verifyTagExists(repo, tag);
    const body = `${readFileSync(join(temp, "body.md"), "utf8")}\n${marker}\n`;
    const payload = join(temp, "draft-release.json");
    writeFileSync(
      payload,
      JSON.stringify({
        tag_name: tag,
        name: version,
        body,
        draft: true,
      }),
    );
    release = parseCreatedDraft(
      gh(
        "api",
        "--method",
        "POST",
        `repos/${repo}/releases`,
        "-H",
        "Content-Type: application/json",
        "--input",
        payload,
      ),
      tag,
    );
  }
  if (!Number.isSafeInteger(release.id) || release.id <= 0) {
    throw new Error("Invalid release ID");
  }
  if (release.draft && !release.body?.includes(marker))
    throw new Error("Draft belongs to another run");
  const assets = () => pages<Asset>(`repos/${repo}/releases/${release.id}/assets?per_page=100`);
  const plan = () => planAssets(directory, names, assets(), release.draft);
  const { missing, starters } = plan();
  if (!release.draft && missing.length) throw new Error("Published release is incomplete");
  for (const id of starters) gh("api", "--method", "DELETE", `repos/${repo}/releases/assets/${id}`);
  for (const name of missing) {
    for (let attempt = 1; ; attempt++) {
      try {
        uploadAsset(assetUploadUrl(release.upload_url, name), join(directory, name));
        break;
      } catch (error) {
        const output = ghStderr(error);
        if (!isRetryableUpload(output)) throw error;
        console.error(output.trimEnd());
        if (attempt === UPLOAD_ATTEMPTS)
          throw new Error(`Asset upload failed after ${UPLOAD_ATTEMPTS} attempts: ${name}`);
        console.error(`Retrying upload of ${name} (attempt ${attempt + 1} of ${UPLOAD_ATTEMPTS})`);
      }
      // A failed upload can leave an empty "starter" record that refuses the same name.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, UPLOAD_RETRY_DELAY_MS);
      const retry = plan();
      for (const id of retry.starters)
        gh("api", "--method", "DELETE", `repos/${repo}/releases/assets/${id}`);
      if (!retry.missing.includes(name)) break;
    }
  }
  if (plan().missing.length) throw new Error("Release assets are incomplete");
  if (release.draft) {
    gh(
      "api",
      "--method",
      "PATCH",
      `repos/${repo}/releases/${release.id}`,
      "-f",
      `tag_name=${tag}`,
      "-F",
      "draft=false",
      "-f",
      `make_latest=${latest}`,
    );
  }
  console.log("Release assets verified and published");
}

if (import.meta.main) main();
