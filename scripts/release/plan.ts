import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

const TAG = /^v(\d{4})\.([1-9]|1[0-2])\.([1-9]\d*)$/;
export const RELEASE_BRANCH = /^release\/(\d{4}\.(?:[1-9]|1[0-2]))$/;
const MIGRATIONS = "packages/db/src/migrations";
const HEADS = "refs/heads/";

export class ReleaseRefused extends Error {}

export interface ReleaseInput {
  readonly ref: string;
  readonly now: Date;
  /** Every tag of the repository. */
  readonly tags: readonly string[];
  /** Tags reachable from the commit. */
  readonly merged: readonly string[];
  /** Tags that point at the commit. */
  readonly onCommit: readonly string[];
  /** The commit is an ancestor of `origin/<ref>`. */
  readonly onBranch: boolean;
  /** Tags reachable from `origin/<ref>`. */
  readonly branchTags: readonly string[];
  /** Migration files changed between the previous release and the commit. */
  readonly migrations: readonly string[];
}

export interface Release {
  readonly version: string;
  readonly tag: string;
  readonly latest: boolean;
  readonly previous: string | undefined;
}

export interface CalVer {
  readonly tag: string;
  readonly series: string;
  readonly micro: number;
  readonly order: readonly number[];
}

export function parseTag(tag: string): CalVer | undefined {
  const m = TAG.exec(tag);
  if (!m) return undefined;
  const [year, month, micro] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return { tag, series: `${year}.${month}`, micro, order: [year, month, micro] };
}

export function newest(tags: readonly string[]): CalVer | undefined {
  let best: CalVer | undefined;
  for (const tag of tags) {
    const v = parseTag(tag);
    if (!v) continue;
    if (!best || compare(v.order, best.order) > 0) best = v;
  }
  return best;
}

export function compare(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < a.length; i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

function previousRelease(merged: readonly string[]): string | undefined {
  return newest(merged)?.tag;
}

export function nextRelease(input: ReleaseInput): Release {
  const branch = RELEASE_BRANCH.exec(input.ref);
  if (input.ref !== "main" && !branch) {
    throw new ReleaseRefused(`release from main or release/YYYY.M, not ${input.ref}`);
  }
  if (!input.onBranch) {
    throw new ReleaseRefused(`the commit is not on origin/${input.ref}`);
  }
  const released = input.onCommit.find((tag) => TAG.test(tag));
  if (released) {
    throw new ReleaseRefused(`the commit is already released as ${released}`);
  }

  const current = `${input.now.getUTCFullYear()}.${input.now.getUTCMonth() + 1}`;
  const series = branch?.[1] ?? current;
  if (branch && series === current) {
    throw new ReleaseRefused(`${series} is the current series: release it from main`);
  }
  const micros = input.tags.flatMap((tag) => {
    const v = parseTag(tag);
    return v && v.series === series ? [v.micro] : [];
  });
  const previous = previousRelease(input.merged);

  if (branch) {
    if (micros.length === 0) {
      throw new ReleaseRefused(`no v${series}.* tag to fix`);
    }
    // A fix must contain the last release of its series and nothing released after it,
    // or upgrading to it would drop changes the installation already runs.
    const last = `v${series}.${Math.max(...micros)}`;
    if (previous !== last) {
      throw new ReleaseRefused(
        `${input.ref} must contain ${last} and no later release, found ${previous ?? "none"}`,
      );
    }
    // Out-of-order migrations break the upgrade to the next series.
    if (input.migrations.length > 0) {
      throw new ReleaseRefused(
        `migrations changed since ${last}: ${input.migrations.join(", ")}; ship them from main`,
      );
    }
  } else {
    // An older commit of main, e.g. a re-run of an old run, would release without changes
    // that are already out and move latest back.
    const last = previousRelease(input.branchTags);
    if (previous !== last) {
      throw new ReleaseRefused(
        `the commit must contain ${last}, the last release from main, found ${previous ?? "none"}`,
      );
    }
  }

  const version = `${series}.${Math.max(0, ...micros) + 1}`;
  return { version, tag: `v${version}`, latest: !branch, previous };
}

interface Commit {
  readonly subject: string;
  readonly body: string;
}

const HEADER = /^(?<type>[a-z]+)(?:\((?<scope>[^)]*)\))?(?<bang>!)?: (?<text>.+)$/;
const SECTIONS = [
  ["breaking", "Breaking changes"],
  ["feat", "Features"],
  ["fix", "Fixes"],
  ["perf", "Performance"],
] as const;

function section(commit: Commit): string {
  const m = HEADER.exec(commit.subject);
  if (m?.groups?.bang || /^BREAKING[ -]CHANGE: /m.test(commit.body)) return "breaking";
  const type = m?.groups?.type ?? "";
  return SECTIONS.some(([key]) => key === type) ? type : "maintenance";
}

function renderChanges(
  release: Release,
  commits: readonly Commit[],
  addedMigrations: readonly string[],
): string {
  if (!release.previous) return "First public release.\n";
  const groups = new Map<string, string[]>();
  for (const commit of commits) {
    const key = section(commit);
    groups.set(key, [...(groups.get(key) ?? []), `- ${commit.subject}`]);
  }
  const out: string[] = [`<details><summary>All changes since ${release.previous}</summary>`, ""];
  for (const [key, title] of SECTIONS) {
    const lines = groups.get(key);
    if (lines) out.push(`## ${title}`, "", ...lines, "");
  }
  const maintenance = groups.get("maintenance");
  if (maintenance) {
    out.push(
      `<details><summary>Maintenance (${maintenance.length})</summary>`,
      "",
      ...maintenance,
      "",
      "</details>",
      "",
    );
  }
  if (addedMigrations.length > 0) {
    const names = addedMigrations.map((file) => `\`${file.split("/").pop()}\``).join(", ");
    out.push(
      `Database migrations: ${names}. Rolling back to an earlier version needs a restore from a backup.`,
      "",
      "Rollback without restore: no",
      "",
    );
  }
  out.push("</details>", "");
  return out.join("\n");
}

function git(cwd: string, ...args: string[]): { ok: boolean; out: string } {
  const res = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  return { ok: res.exitCode === 0, out: res.stdout.toString() };
}

function gitLines(cwd: string, ...args: string[]): string[] {
  const res = git(cwd, ...args);
  if (!res.ok) throw new Error(`git ${args.join(" ")} failed`);
  return res.out.split("\n").filter(Boolean);
}

function hasBalancedDetails(notes: string): boolean {
  const html = Bun.markdown.html(notes);
  const tokens = /<!--[\s\S]*?-->|<(\/?)([a-z][\w:-]*)(?=[\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>/gi;
  let depth = 0;
  for (const [, closing, tag] of html.matchAll(tokens)) {
    if (tag?.toLowerCase() !== "details") continue;
    depth += closing ? -1 : 1;
    if (depth < 0) return false;
  }
  return depth === 0;
}

// The notes file is also a documentation page; its frontmatter must not reach the release body.
function withoutFrontmatter(path: string, notes: string): string {
  if (!/^---[ \t]*\r?\n/.test(notes)) return notes;
  const block = notes.match(/^---[ \t]*\r?\n(?:[A-Za-z][\w-]*:[^\n]*\n)+---[ \t]*(?:\r?\n|$)/);
  if (!block) {
    throw new ReleaseRefused(
      `${path} opens frontmatter with --- but never closes it with --- after key: value lines.`,
    );
  }
  return notes.slice(block[0].length).replace(/^(?:[ \t]*\r?\n)+/, "");
}

const GITHUB_REPO_LINK = /https?:\/\/github\.com\/nottoad\/dopusk\/(?:blob|tree)\//i;

function readWrittenNotes(cwd: string, sha: string, version: string): string {
  const path = `docs/releases/${version}.md`;
  const result = git(cwd, "show", `${sha}:${path}`);
  if (!result.ok) {
    throw new ReleaseRefused(
      `Missing ${path} at the release commit. Add it in the release pull request.`,
    );
  }
  const notes = withoutFrontmatter(path, result.out);
  const required = ["What's new", "Upgrade notes"];
  const boundary = `Release artifacts ${crypto.randomUUID()}`;
  const recognized = [...required, boundary];
  const omit = () => "";
  const headings = new Set(
    Bun.markdown
      .render(`${notes.trimEnd()}\n\n## ${boundary}\n`, {
        heading(text, { level }) {
          return level === 2 && recognized.includes(text) ? `${text}\n` : "";
        },
        paragraph: omit,
        blockquote: omit,
        list: omit,
        code: omit,
        html: omit,
        table: omit,
      })
      .split("\n"),
  );
  if (!headings.has(boundary)) {
    throw new ReleaseRefused(`${path} leaves a Markdown or HTML block open before Artifacts.`);
  }
  if (!hasBalancedDetails(notes)) {
    throw new ReleaseRefused(`${path} has unbalanced <details> tags.`);
  }
  if (GITHUB_REPO_LINK.test(notes)) {
    throw new ReleaseRefused(
      `${path} must not link to github.com/nottoad/dopusk/(blob|tree)/; use relative ../...md links to docs/ or backticks for repository paths.`,
    );
  }
  for (const heading of required) {
    if (!headings.has(heading)) {
      throw new ReleaseRefused(`${path} is missing the ## ${heading} heading.`);
    }
  }
  return notes;
}

export function planRelease(
  cwd: string,
  ref: string,
  sha: string,
  now: Date,
): { release: Release; notes: string; changes: string } {
  if (!ref.startsWith(HEADS)) {
    throw new ReleaseRefused(`release from a branch, not ${ref}`);
  }
  const branch = ref.slice(HEADS.length);
  const remote = `refs/remotes/origin/${branch}`;
  const merged = gitLines(cwd, "tag", "--merged", sha);
  const previous = previousRelease(merged);
  const changed = (filter: string[]) =>
    previous
      ? gitLines(cwd, "diff", "--name-only", ...filter, previous, sha, "--", MIGRATIONS)
      : [];
  const onBranch = git(cwd, "merge-base", "--is-ancestor", sha, remote).ok;
  const release = nextRelease({
    ref: branch,
    now,
    tags: gitLines(cwd, "tag", "--list"),
    merged,
    onCommit: gitLines(cwd, "tag", "--points-at", sha),
    onBranch,
    branchTags: onBranch ? gitLines(cwd, "tag", "--merged", remote) : [],
    migrations: changed([]),
  });
  const notes = readWrittenNotes(cwd, sha, release.version);
  const commits = previous
    ? git(cwd, "log", "--no-merges", "--format=%s%x1f%b%x1e", `${previous}..${sha}`)
        .out.split("\x1e")
        .map((entry) => entry.replace(/^\n/, ""))
        .filter(Boolean)
        .map((entry) => {
          const [subject = "", body = ""] = entry.split("\x1f");
          return { subject, body };
        })
    : [];
  return { release, notes, changes: renderChanges(release, commits, changed(["--diff-filter=A"])) };
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      ref: { type: "string" },
      sha: { type: "string" },
      notes: { type: "string" },
    },
    strict: true,
  });
  if (!values.ref || !values.sha || !values.notes) {
    console.error(
      "Usage: bun scripts/release/plan.ts --ref refs/heads/<branch> --sha <commit> --notes <directory>",
    );
    process.exit(2);
  }
  try {
    const { release, notes, changes } = planRelease(
      process.cwd(),
      values.ref,
      values.sha,
      new Date(),
    );
    mkdirSync(values.notes, { recursive: true });
    writeFileSync(join(values.notes, "notes.md"), notes);
    writeFileSync(join(values.notes, "changes.md"), changes);
    console.log(`version=${release.version}`);
    console.log(`tag=${release.tag}`);
    console.log(`latest=${release.latest}`);
    console.log(`previous=${release.previous ?? ""}`);
  } catch (error) {
    if (!(error instanceof ReleaseRefused)) throw error;
    console.error(`::error::${error.message}`);
    process.exit(1);
  }
}
