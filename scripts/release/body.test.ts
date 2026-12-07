import { afterAll, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const directory = mkdtempSync(join(tmpdir(), "dopusk-release-body-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

writeFileSync(join(directory, "notes.md"), "## Release notes\n\n## Upgrade notes\n");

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

it("renders the release page in order with a link to the repository comparison", () => {
  const details = "<details><summary>All changes since v2026.11.1</summary>";
  const body = render("v2026.11.1", `${details}\n\n- fix: update catalog\n\n</details>\n`);

  expect(body.indexOf("## Release notes")).toBe(0);
  expect(body.indexOf("## Upgrade notes")).toBeGreaterThan(0);
  expect(body.indexOf("## Artifacts")).toBeGreaterThan(body.indexOf("## Upgrade notes"));
  expect(body.indexOf(details)).toBeGreaterThan(body.indexOf("## Artifacts"));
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
