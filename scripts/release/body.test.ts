import { afterAll, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directory = mkdtempSync(join(tmpdir(), "dopusk-release-body-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const sampleNotes = [
  "> [!IMPORTANT]",
  "> See [Upgrade notes](#upgrade-notes).",
  "",
  "## What's new",
  "",
  "- [Access packages](../ADMIN.md#access-packages) and [API](../API.md).",
  "- [Database restore](../runbooks/database-restore.md), [Runbooks](../runbooks/index.md#requirements), [Home](../index.md), [Previous](./2026.12.10.md).",
  "- Inline code inside labels: [`INSTALL.md`](../INSTALL.md#upgrade) and [Build `dopusk-vpn-agent`](../ADMIN.md#build-dopusk-vpn-agent-from-a-release-checkout).",
  "- Literal `[Keep](../ADMIN.md)` and ``[Keep `code`](../ADMIN.md)`` and code block stay unchanged:",
  "",
  "```md",
  "[Example](../ADMIN.md)",
  "```",
  "",
  "## Upgrade notes",
  "",
  "Follow the [upgrade guide](../INSTALL.md#upgrade).",
  "",
].join("\n");

writeFileSync(join(directory, "notes.md"), sampleNotes);

function render(previous: string, changes: string): string {
  writeFileSync(join(directory, "changes.md"), changes);
  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "body.ts"), directory], {
    env: {
      IMAGE: "ghcr.io/example/project",
      CHART_REPO: "oci://ghcr.io/example/charts",
      CHART_NAME: "ghcr.io/example/charts/dopusk",
      VERSION: "2026.12.1",
      TAG: "v2026.12.1",
      DIGEST: `sha256:${"a".repeat(64)}`,
      CHART_DIGEST: `sha256:${"b".repeat(64)}`,
      GITHUB_REPOSITORY: "example/project",
      PREVIOUS: previous,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString();
}

it("renders the release page in order, rewrites docs links, and drops legacy notices", () => {
  const details = "<details><summary>All changes since v2026.11.1</summary>";
  const body = render("v2026.11.1", `${details}\n\n- fix: update catalog\n\n</details>\n`);

  expect(body.indexOf("## What's new")).toBeGreaterThan(0);
  expect(body.indexOf("## Upgrade notes")).toBeGreaterThan(body.indexOf("## What's new"));
  expect(body.indexOf("## Artifacts")).toBeGreaterThan(body.indexOf("## Upgrade notes"));
  expect(body.indexOf(details)).toBeGreaterThan(body.indexOf("## Artifacts"));
  expect(body).toContain("[Upgrade notes](#upgrade-notes)");
  expect(body).toContain("[Access packages](https://docs.dopusk.dev/ADMIN#access-packages)");
  expect(body).toContain("[API](https://docs.dopusk.dev/API)");
  expect(body).toContain("[Database restore](https://docs.dopusk.dev/runbooks/database-restore)");
  expect(body).toContain("[Runbooks](https://docs.dopusk.dev/runbooks/#requirements)");
  expect(body).toContain("[Home](https://docs.dopusk.dev/)");
  expect(body).toContain("[Previous](https://docs.dopusk.dev/releases/2026.12.10)");
  expect(body).toContain("[upgrade guide](https://docs.dopusk.dev/INSTALL#upgrade)");
  expect(body).toContain("[`INSTALL.md`](https://docs.dopusk.dev/INSTALL#upgrade)");
  expect(body).toContain(
    "[Build `dopusk-vpn-agent`](https://docs.dopusk.dev/ADMIN#build-dopusk-vpn-agent-from-a-release-checkout)",
  );
  expect(body).toContain("Literal `[Keep](../ADMIN.md)`");
  expect(body).toContain("``[Keep `code`](../ADMIN.md)``");
  expect(body).toContain("```md\n[Example](../ADMIN.md)\n```");
  expect(body).toContain("https://docs.dopusk.dev/ADMIN#download-and-verify-dopusk-vpn-agent");
  expect(body).not.toContain("github.com/nottoad/dopusk/");
  expect(body).not.toContain("2026.12.8");
  expect(
    body.endsWith(
      "</details>\n\n**Full changelog**: https://github.com/example/project/compare/v2026.11.1...v2026.12.1\n",
    ),
  ).toBe(true);
});

it("ends the first release page with the first release notice", () => {
  const body = render("", "First public release.\n");

  expect(body).toContain("## Artifacts");
  expect(body.endsWith("\n\nFirst public release.\n")).toBe(true);
  expect(body).not.toContain("**Full changelog**");
});
