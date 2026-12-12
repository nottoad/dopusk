import { afterAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { nextRelease, planRelease, type ReleaseInput, ReleaseRefused } from "./plan";

const DEC = new Date("2026-12-15T12:00:00Z");

function input(overrides: Partial<ReleaseInput>): ReleaseInput {
  const merged = overrides.merged ?? [];
  return {
    ref: "main",
    now: DEC,
    tags: [],
    merged,
    onCommit: [],
    onBranch: true,
    branchTags: merged,
    migrations: [],
    ...overrides,
  };
}

const NOVEMBER = ["v2026.11.1", "v2026.11.2", "v2026.11.3", "v2026.11.4"];

describe("nextRelease", () => {
  it("starts a series at MICRO 1 and continues it", () => {
    expect(nextRelease(input({}))).toEqual({
      version: "2026.12.1",
      tag: "v2026.12.1",
      latest: true,
      previous: undefined,
    });
    const tags = [...NOVEMBER, "v2026.12.1", "v2026.12.2"];
    expect(nextRelease(input({ tags, merged: tags }))).toMatchObject({
      version: "2026.12.3",
      previous: "v2026.12.2",
    });
  });

  it("rolls over to the new month by UTC", () => {
    const tags = ["v2026.12.9", "v2026.12.10"];
    const now = new Date("2026-12-31T23:30:00-02:00");
    expect(nextRelease(input({ tags, merged: tags, now }))).toMatchObject({
      version: "2027.1.1",
      previous: "v2026.12.10",
    });
  });

  it("fixes a past series on its release branch without moving latest", () => {
    const tags = [...NOVEMBER, "v2026.12.1"];
    expect(nextRelease(input({ ref: "release/2026.11", tags, merged: NOVEMBER }))).toEqual({
      version: "2026.11.5",
      tag: "v2026.11.5",
      latest: false,
      previous: "v2026.11.4",
    });
  });

  it("releases main after a fix of a past series that sorts above the last release from main", () => {
    const main = ["v2026.11.1", "v2026.11.2"];
    expect(
      nextRelease(input({ tags: [...main, "v2026.11.3"], merged: main, branchTags: main })),
    ).toMatchObject({ version: "2026.12.1", previous: "v2026.11.2" });
  });

  const refusals: [string, Partial<ReleaseInput>, RegExp][] = [
    ["another branch", { ref: "feat/1-x" }, /release from main or release\/YYYY\.M/],
    ["a commit that is not on the branch", { onBranch: false }, /not on origin\/main/],
    ["an already released commit", { onCommit: ["v2026.12.1"] }, /already released/],
    [
      "an older commit of main behind its last release",
      {
        tags: ["v2026.12.1", "v2026.12.2"],
        merged: ["v2026.12.1"],
        branchTags: ["v2026.12.1", "v2026.12.2"],
      },
      /must contain v2026\.12\.2, the last release from main, found v2026\.12\.1/,
    ],
    [
      "a release branch of the current series",
      { ref: "release/2026.12", tags: ["v2026.12.1"], merged: ["v2026.12.1"] },
      /current series/,
    ],
    ["a release branch without tags", { ref: "release/2026.10", tags: NOVEMBER }, /no v2026\.10/],
    [
      "a release branch behind the last tag of its series",
      { ref: "release/2026.11", tags: NOVEMBER, merged: NOVEMBER.slice(0, 3) },
      /must contain v2026\.11\.4/,
    ],
    [
      "a release branch with a later release merged",
      {
        ref: "release/2026.11",
        tags: [...NOVEMBER, "v2026.12.1"],
        merged: [...NOVEMBER, "v2026.12.1"],
      },
      /found v2026\.12\.1/,
    ],
    [
      "a release branch with a new migration",
      {
        ref: "release/2026.11",
        tags: NOVEMBER,
        merged: NOVEMBER,
        migrations: ["packages/db/src/migrations/009_x.ts"],
      },
      /migrations changed since v2026\.11\.4/,
    ],
  ];
  for (const [name, overrides, message] of refusals) {
    it(`refuses ${name}`, () => {
      expect(() => nextRelease(input(overrides))).toThrow(message);
    });
  }
});

describe("planRelease", () => {
  const repo = mkdtempSync(join(tmpdir(), "dopusk-release-plan-"));
  afterAll(() => rmSync(repo, { recursive: true, force: true }));

  const git = (...args: string[]): string => {
    const res = Bun.spawnSync(["git", ...args], {
      cwd: repo,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr.toString()}`);
    return res.stdout.toString().trim();
  };
  const commit = (subject: string, file: string, content = subject): string => {
    const path = join(repo, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    git("add", file);
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", subject);
    return git("rev-parse", "HEAD");
  };

  git("init", "-q", "--object-format=sha256", "-b", "main");
  commit("feat: first", "a.txt");
  git("tag", "v2026.11.1");
  const notesPath = "docs/releases/2026.12.1.md";
  const missingNotes = commit("docs: prepare the release", "release.txt");
  const missingWhatsNew = commit("docs: add upgrade notes", notesPath, "## Upgrade notes\n");
  const missingUpgradeNotes = commit(
    "docs: add what's new",
    notesPath,
    "## What's new\n\n```md\n## Upgrade notes\n```\n",
  );
  const quotedWhatsNew = commit(
    "docs: quote what's new",
    notesPath,
    "> ## What's new\n\n## Upgrade notes\n",
  );
  const listedUpgradeNotes = commit(
    "docs: list the upgrade notes",
    notesPath,
    "## What's new\n\n- ## Upgrade notes\n",
  );
  const notes =
    "## What's new\n\nThe catalog has a new filter.\n\n## Upgrade notes\n\nNo extra steps.\n";
  const githubBlobLink = commit(
    "docs: add github blob link",
    notesPath,
    "## What's new\n\nSee [Admin](https://github.com/nottoad/dopusk/blob/main/docs/ADMIN.md).\n\n## Upgrade notes\n\nNo extra steps.\n",
  );
  const githubTreeLink = commit(
    "docs: add github tree link",
    notesPath,
    "## What's new\n\nSee [Deploy](https://github.com/nottoad/dopusk/tree/v2026.12.1/deploy).\n\n## Upgrade notes\n\nNo extra steps.\n",
  );
  const openBlock = "leaves a Markdown or HTML block open";
  const unbalancedDetails = "has unbalanced <details> tags";
  const malformedNotes = (
    [
      ["a backtick fence is open", "```sh\ncommand", openBlock],
      ["a tilde fence is open", "~~~sh\ncommand", openBlock],
      ["an HTML comment is open", "<!-- draft", openBlock],
      ["a pre block is open", "<pre>\nexample", openBlock],
      ["a details block is open", "<details><summary>More</summary>", unbalancedDetails],
      ["a details closing tag has no opener", "</details>", unbalancedDetails],
    ] as const
  ).map(
    ([reason, suffix, message]) =>
      [
        reason,
        commit(`docs: draft notes where ${reason}`, notesPath, `${notes}\n${suffix}\n`),
        message,
      ] as const,
  );
  const frontmatter =
    '---\ntitle: "dopusk 2026.12.1"\ndescription: "Summary of the release."\n---\n\n';
  const framedNotes = commit("docs: add the page frontmatter", notesPath, `${frontmatter}${notes}`);
  const openFrontmatter = commit(
    "docs: leave the frontmatter open",
    notesPath,
    `---\ntitle: "dopusk 2026.12.1"\n\n${notes}`,
  );
  commit(
    "docs: write both sections",
    notesPath,
    `${notes}\nThe name \`<details>\` is literal.\n\n\`\`\`md\n<details>\n\`\`\`\n\n` +
      '<!-- Example: <details> -->\n\n<details class="example">\n\nMore information.\n\n</details>\n',
  );
  const fix = commit("fix: second", "b.txt");
  const migration = commit("feat: schema", "packages/db/src/migrations/002_x.ts");
  git("update-ref", "refs/remotes/origin/main", migration);

  it.each([
    ["the file is missing", missingNotes, "Missing docs/releases/2026.12.1.md"],
    ["What's new is missing", missingWhatsNew, "missing the ## What's new heading"],
    ["Upgrade notes is missing", missingUpgradeNotes, "missing the ## Upgrade notes heading"],
    ["What's new is only in a quote", quotedWhatsNew, "missing the ## What's new heading"],
    ["Upgrade notes is only in a list", listedUpgradeNotes, "missing the ## Upgrade notes heading"],
    [
      "a github.com blob link is present",
      githubBlobLink,
      "must not link to github.com/nottoad/dopusk/(blob|tree)/",
    ],
    [
      "a github.com tree link is present",
      githubTreeLink,
      "must not link to github.com/nottoad/dopusk/(blob|tree)/",
    ],
    ["the frontmatter is not closed", openFrontmatter, "never closes it"],
    ...malformedNotes,
  ] as const)("refuses a release when %s", (_reason, sha, message) => {
    const plan = () => planRelease(repo, "refs/heads/main", sha, DEC);
    expect(plan).toThrow(message);
    expect(plan).toThrow(ReleaseRefused);
  });

  it("keeps the page frontmatter out of the published notes", () => {
    const planned = planRelease(repo, "refs/heads/main", framedNotes, DEC);
    expect(planned.notes).toBe(notes);
  });

  it("plans the next release of the commit on origin/main", () => {
    const { release, changes } = planRelease(repo, "refs/heads/main", fix, DEC);
    expect(release).toMatchObject({ version: "2026.12.1", previous: "v2026.11.1" });
    expect(changes).not.toContain("Rollback without restore:");
  });

  it("requires a restore for rollback when the release adds a migration", () => {
    const { changes } = planRelease(repo, "refs/heads/main", migration, DEC);
    expect(changes).toContain("Database migrations: `002_x.ts`.");
    expect(changes).toContain("\nRollback without restore: no\n");
  });

  it("refuses a commit that is not an ancestor of origin/main", () => {
    git("checkout", "-qb", "side");
    const side = commit("feat: unmerged", "c.txt");
    expect(() => planRelease(repo, "refs/heads/main", side, DEC)).toThrow(ReleaseRefused);
    expect(() => planRelease(repo, "refs/heads/main", side, DEC)).toThrow(/not on origin\/main/);
  });

  it("refuses a migration on a release branch", () => {
    git("checkout", "-qb", "release/2026.11", "v2026.11.1");
    const migration = commit("fix: schema", "packages/db/src/migrations/002_x.ts");
    git("update-ref", "refs/remotes/origin/release/2026.11", migration);
    expect(() => planRelease(repo, "refs/heads/release/2026.11", migration, DEC)).toThrow(
      /migrations changed since v2026\.11\.1: packages\/db\/src\/migrations\/002_x\.ts/,
    );
  });

  it("refuses a run from a tag", () => {
    expect(() => planRelease(repo, "refs/tags/main", fix, DEC)).toThrow(
      /release from a branch, not refs\/tags\/main/,
    );
  });

  it("refuses an older commit of main after a later release", () => {
    git("checkout", "-q", "main");
    const later = commit("fix: third", "d.txt");
    git("tag", "v2026.12.1", later);
    git("update-ref", "refs/remotes/origin/main", later);
    expect(() => planRelease(repo, "refs/heads/main", fix, DEC)).toThrow(
      /must contain v2026\.12\.1, the last release from main, found v2026\.11\.1/,
    );
  });
});
