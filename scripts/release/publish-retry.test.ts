import { afterAll, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "dopusk-release-retry-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const bin = join(root, "bin");
const directory = join(root, "agent");
mkdirSync(bin);
mkdirSync(directory);
const gh = join(bin, "gh");
writeFileSync(
  gh,
  `#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
const state = JSON.parse(readFileSync(process.env.TEST_STATE, "utf8"));
const args = process.argv.slice(2);
if (args[0] !== "api") process.exit(2);
const methodIndex = args.indexOf("--method");
const method = methodIndex >= 0 ? args[methodIndex + 1] : "GET";
const endpoint = args.find((arg, index) => {
  if (index === 0 || arg.startsWith("-")) return false;
  return !["--method", "-H", "--input", "-f", "-F"].includes(args[index - 1]);
});
if (!endpoint) process.exit(2);
const inputPath = args.includes("--input") ? args[args.indexOf("--input") + 1] : null;
if (method === "GET" && endpoint.includes("/git/ref/tags/")) {
  const tag = decodeURIComponent(endpoint.split("/git/ref/tags/")[1] ?? "");
  state.tagChecks.push(tag);
  if (!state.tagExists) {
    writeFileSync(process.env.TEST_STATE, JSON.stringify(state));
    process.exit(1);
  }
  console.log(JSON.stringify({ ref: "refs/tags/" + tag, object: { sha: process.env.GITHUB_SHA } }));
} else if (method === "DELETE" && endpoint.includes("/releases/assets/")) {
  const id = Number(endpoint.split("/").at(-1));
  state.assets = state.assets.filter((asset) => asset.id !== id);
  state.deleted.push(id);
  state.events.push("delete:" + id);
} else if (method === "GET" && endpoint.includes("/assets?")) {
  if (!state.release || !endpoint.includes("/releases/" + state.release.id + "/assets?")) process.exit(1);
  console.log(JSON.stringify([state.assets]));
} else if (method === "GET" && endpoint.includes("/releases?")) {
  state.listCalls++;
  const visible = process.env.LAG_LIST === "1" ? [] : state.release ? [state.release] : [];
  console.log(JSON.stringify([visible]));
} else if (method === "POST" && endpoint.endsWith("/releases")) {
  if (!inputPath || !args.includes("Content-Type: application/json")) process.exit(2);
  const payload = JSON.parse(readFileSync(inputPath, "utf8"));
  state.release = {
    id: 1,
    tag_name: payload.tag_name,
    name: payload.name,
    draft: payload.draft,
    body: payload.body,
    upload_url: "https://uploads.github.com/repos/example/project/releases/1/assets{?name,label}",
  };
  console.log(JSON.stringify(state.release));
} else if (method === "POST" && endpoint.startsWith("https://uploads.github.com/")) {
  if (!inputPath || !state.release || !args.includes("Content-Type: application/octet-stream")) process.exit(2);
  const url = new URL(endpoint);
  if (!url.pathname.endsWith("/releases/" + state.release.id + "/assets")) process.exit(1);
  const name = url.searchParams.get("name");
  if (!name) process.exit(2);
  const save = () => writeFileSync(process.env.TEST_STATE, JSON.stringify(state));
  const refuse = (message, status) => {
    save();
    console.error("gh: " + message + " (HTTP " + status + ")");
    process.exit(1);
  };
  state.events.push("upload:" + name);
  if (state.assets.some((asset) => asset.name === name)) refuse("Validation Failed", 422);
  const attempts = state.events.filter((entry) => entry === "upload:" + name).length;
  const failing = name === process.env.FAIL_NAME && (process.env.FAIL_MODE === "always" || attempts === 1);
  if (failing && process.env.FAIL_STATUS !== "413") {
    state.assets.push({ id: 2, name, size: 0, digest: null, state: "starter" });
    refuse("Bad Gateway", 502);
  }
  if (failing) refuse("Payload Too Large", 413);
  const data = readFileSync(inputPath);
  state.assets.push({ id: state.nextId++, name, size: data.length, digest: "sha256:" + createHash("sha256").update(data).digest("hex"), state: "uploaded" });
  console.log(JSON.stringify(state.assets.at(-1)));
} else if (method === "PATCH" && endpoint.includes("/releases/")) {
  if (!state.release || !endpoint.endsWith("/releases/" + state.release.id)) process.exit(1);
  const rawFields = {};
  const typedFields = {};
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] === "-f") {
      const [key, ...rest] = args[i + 1].split("=");
      rawFields[key] = rest.join("=");
    } else if (args[i] === "-F") {
      const [key, ...rest] = args[i + 1].split("=");
      typedFields[key] = rest.join("=");
    }
  }
  if (rawFields.tag_name !== state.release.tag_name || typedFields.draft !== "false") process.exit(1);
  state.release.draft = false;
  state.release.make_latest = rawFields.make_latest;
  state.events.push("publish");
  console.log(JSON.stringify(state.release));
} else {
  process.exit(2);
}
writeFileSync(process.env.TEST_STATE, JSON.stringify(state));
`,
);
chmodSync(gh, 0o755);

const version = "2026.12.1";
const x64 = `dopusk-vpn-agent-${version}-linux-x64`;
const arm64 = `dopusk-vpn-agent-${version}-linux-arm64`;
const names = [x64, arm64];
const sums = names.map((name) => {
  writeFileSync(join(directory, name), name);
  return `${createHash("sha256").update(name).digest("hex")}  ${name}`;
});
writeFileSync(join(directory, "SHA256SUMS"), `${sums.join("\n")}\n`);
writeFileSync(join(root, "body.md"), "release notes\n");

function createHarness(
  stateName: string,
  initial: { tagExists?: boolean } = {},
  extraEnv: Record<string, string> = {},
) {
  const statePath = join(root, stateName);
  writeFileSync(
    statePath,
    JSON.stringify({
      release: null,
      assets: [],
      deleted: [],
      nextId: 10,
      listCalls: 0,
      tagChecks: [],
      events: [],
      tagExists: initial.tagExists ?? true,
    }),
  );
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    GITHUB_REPOSITORY: "example/project",
    GITHUB_RUN_ID: "123",
    GITHUB_SHA: "a".repeat(40),
    TAG: `v${version}`,
    VERSION: version,
    LATEST: "true",
    RUNNER_TEMP: root,
    TEST_STATE: statePath,
    ...extraEnv,
  };
  const run = (failName: string) =>
    Bun.spawnSync([process.execPath, join(import.meta.dir, "publish-agent-assets.ts")], {
      env: { ...env, FAIL_NAME: failName },
      stdout: "pipe",
      stderr: "pipe",
    });
  return { statePath, run };
}

it("keeps a partial release in draft and resumes with the same bytes", () => {
  const { statePath, run } = createHarness("state-retry.json", {}, { FAIL_MODE: "always" });
  const first = run(arm64);
  expect(first.exitCode).not.toBe(0);
  expect(first.stderr.toString()).toContain(`Asset upload failed after 3 attempts: ${arm64}`);
  const partial = JSON.parse(readFileSync(statePath, "utf8"));
  expect(partial.listCalls).toBe(1);
  expect(partial.tagChecks).toEqual([`v${version}`]);
  expect(partial.release.draft).toBe(true);
  expect(partial.events).toEqual([
    `upload:${x64}`,
    `upload:${arm64}`,
    "delete:2",
    `upload:${arm64}`,
    "delete:2",
    `upload:${arm64}`,
  ]);
  expect(partial.assets).toHaveLength(2);
  expect(partial.assets[1].state).toBe("starter");
  const original = partial.assets[0];
  const retry = run("");
  if (retry.exitCode !== 0) throw new Error(retry.stderr.toString());
  const complete = JSON.parse(readFileSync(statePath, "utf8"));
  expect(complete.release.draft).toBe(false);
  expect(complete.release.make_latest).toBe("true");
  expect(complete.assets).toHaveLength(3);
  expect(complete.events.at(-1)).toBe("publish");
  expect(
    complete.assets.find((entry: { name: string }) => entry.name === basename(names[0] ?? "")),
  ).toEqual(original);
}, 30_000);

it("removes the empty record left by a failed upload and retries it", () => {
  const { statePath, run } = createHarness("state-retry-once.json");
  const result = run(arm64);
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  expect(result.stderr.toString()).toContain(`Retrying upload of ${arm64} (attempt 2 of 3)`);
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  expect(state.events).toEqual([
    `upload:${x64}`,
    `upload:${arm64}`,
    "delete:2",
    `upload:${arm64}`,
    "upload:SHA256SUMS",
    "publish",
  ]);
  expect(state.assets.map((entry: { state: string }) => entry.state)).toEqual([
    "uploaded",
    "uploaded",
    "uploaded",
  ]);
  expect(state.release.draft).toBe(false);
}, 30_000);

it("does not retry an upload that GitHub refuses", () => {
  const { statePath, run } = createHarness("state-refused.json", {}, { FAIL_STATUS: "413" });
  const result = run(arm64);
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr.toString()).toContain("(HTTP 413)");
  expect(result.stderr.toString()).not.toContain("Retrying upload");
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  expect(state.events).toEqual([`upload:${x64}`, `upload:${arm64}`]);
  expect(state.release.draft).toBe(true);
});

it("publishes using the create response when the release list lags", () => {
  const { statePath, run } = createHarness("state-lag.json", {}, { LAG_LIST: "1" });
  const result = run("");
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  expect(state.listCalls).toBe(1);
  expect(state.tagChecks).toEqual([`v${version}`]);
  expect(state.release.draft).toBe(false);
  expect(state.release.make_latest).toBe("true");
  expect(state.release.body).toContain(`<!-- dopusk-release-run=123 sha=${"a".repeat(40)} -->`);
  expect(state.assets).toHaveLength(3);
});

it("refuses to create a draft when the tag does not exist", () => {
  const { statePath, run } = createHarness("state-missing-tag.json", { tagExists: false });
  const result = run("");
  expect(result.exitCode).not.toBe(0);
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  expect(state.listCalls).toBe(1);
  expect(state.tagChecks).toEqual([`v${version}`]);
  expect(state.release).toBeNull();
  expect(state.assets).toHaveLength(0);
});
