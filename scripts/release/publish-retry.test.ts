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
import { basename } from "node:path";
const state = JSON.parse(readFileSync(process.env.TEST_STATE, "utf8"));
const args = process.argv.slice(2);
if (args[0] === "api" && args.includes("DELETE")) {
  const id = Number(args.at(-1).split("/").at(-1));
  state.assets = state.assets.filter((asset) => asset.id !== id);
  state.deleted.push(id);
} else if (args[0] === "api") {
  console.log(JSON.stringify([args.at(-1).includes("/assets?") ? state.assets : state.release ? [state.release] : []]));
} else if (args[1] === "create") {
  state.release = { id: 1, tag_name: args[2], draft: args.includes("--draft"), body: readFileSync(args[args.indexOf("--notes-file") + 1], "utf8") };
} else if (args[1] === "upload") {
  const file = args[3];
  const name = basename(file);
  if (name === process.env.FAIL_NAME) {
    state.assets.push({ id: 2, name, size: 0, digest: null, state: "starter" });
    writeFileSync(process.env.TEST_STATE, JSON.stringify(state));
    process.exit(1);
  }
  const data = readFileSync(file);
  state.assets.push({ id: state.nextId++, name, size: data.length, digest: "sha256:" + createHash("sha256").update(data).digest("hex"), state: "uploaded" });
} else if (args[1] === "edit") {
  state.release.draft = false;
} else {
  process.exit(2);
}
writeFileSync(process.env.TEST_STATE, JSON.stringify(state));
`,
);
chmodSync(gh, 0o755);

it("keeps a partial release in draft and resumes with the same bytes", () => {
  const version = "2026.12.1";
  const names = ["x64", "arm64"].map((arch) => `dopusk-vpn-agent-${version}-linux-${arch}`);
  const sums = names.map((name) => {
    writeFileSync(join(directory, name), name);
    return `${createHash("sha256").update(name).digest("hex")}  ${name}`;
  });
  writeFileSync(join(directory, "SHA256SUMS"), `${sums.join("\n")}\n`);
  writeFileSync(join(root, "body.md"), "release notes\n");
  const statePath = join(root, "state.json");
  writeFileSync(statePath, JSON.stringify({ release: null, assets: [], deleted: [], nextId: 10 }));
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
  };
  const run = (failName: string) =>
    Bun.spawnSync([process.execPath, join(import.meta.dir, "publish-agent-assets.ts")], {
      env: { ...env, FAIL_NAME: failName },
      stdout: "pipe",
      stderr: "pipe",
    });
  const first = run(names[1] ?? "");
  expect(first.exitCode).not.toBe(0);
  const partial = JSON.parse(readFileSync(statePath, "utf8"));
  expect(partial.release.draft).toBe(true);
  expect(partial.assets).toHaveLength(2);
  expect(partial.assets[1].state).toBe("starter");
  const original = partial.assets[0];
  const retry = run("");
  if (retry.exitCode !== 0) throw new Error(retry.stderr.toString());
  const complete = JSON.parse(readFileSync(statePath, "utf8"));
  expect(complete.release.draft).toBe(false);
  expect(complete.assets).toHaveLength(3);
  expect(complete.deleted).toEqual([2]);
  expect(
    complete.assets.find((entry: { name: string }) => entry.name === basename(names[0] ?? "")),
  ).toEqual(original);
});
