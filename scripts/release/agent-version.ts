import { parseArgs } from "node:util";
import { type CalVer, compare, newest, nextRelease, parseTag, RELEASE_BRANCH } from "./plan";

const HEADS = "refs/heads/";
const NOTE_FILE = /^(?:docs\/releases\/)?(\d{4}\.(?:[1-9]|1[0-2])\.[1-9]\d{0,2})\.md$/;

export interface AgentVersionInput {
  readonly ref: string;
  readonly baseRef?: string;
  readonly now: Date;
  readonly tags: readonly string[];
  readonly merged: readonly string[];
  readonly onCommit: readonly string[];
  readonly noteFiles: readonly string[];
}

function targetBranch(ref: string, baseRef?: string): string {
  if (baseRef) {
    return baseRef.startsWith(HEADS) ? baseRef.slice(HEADS.length) : baseRef;
  }
  if (ref.startsWith(HEADS)) {
    return ref.slice(HEADS.length);
  }
  throw new Error(`Unsupported ref for VPN agent version: ${ref}`);
}

/** Resolve the CalVer version compiled into the VPN agent binary for a commit. */
export function resolveAgentVersion(input: AgentVersionInput): string {
  const tagged = newest(input.onCommit);
  if (tagged) return tagged.tag.slice(1);

  const branch = targetBranch(input.ref, input.baseRef);
  const branchSeries = RELEASE_BRANCH.exec(branch)?.[1];
  const existingTags = new Set(input.tags);

  let bestNote: CalVer | undefined;
  for (const file of input.noteFiles) {
    const match = NOTE_FILE.exec(file);
    if (!match?.[1]) continue;
    const parsed = parseTag(`v${match[1]}`);
    if (!parsed || existingTags.has(parsed.tag)) continue;
    if (branchSeries && parsed.series !== branchSeries) continue;
    if (!bestNote || compare(parsed.order, bestNote.order) > 0) {
      bestNote = parsed;
    }
  }
  if (bestNote) return bestNote.tag.slice(1);

  return nextRelease({
    ref: branchSeries ? branch : "main",
    now: input.now,
    tags: input.tags,
    merged: input.merged,
    onCommit: input.onCommit,
    onBranch: true,
    branchTags: input.merged,
    migrations: [],
  }).version;
}

function gitLines(cwd: string, ...args: string[]): string[] {
  const res = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString().trim()}`);
  }
  return res.stdout.toString().split("\n").filter(Boolean);
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      ref: { type: "string" },
      "base-ref": { type: "string" },
      sha: { type: "string" },
    },
    strict: true,
  });
  if (!values.ref) {
    console.error(
      "Usage: bun scripts/release/agent-version.ts --ref <ref> [--base-ref <branch>] [--sha <commit>]",
    );
    process.exit(2);
  }
  const cwd = process.cwd();
  const [sha] = gitLines(cwd, "rev-parse", "--verify", `${values.sha ?? "HEAD"}^{commit}`);
  if (!sha) throw new Error("Unable to resolve commit SHA");
  const [committedAt] = gitLines(cwd, "show", "-s", "--format=%cI", sha);
  const now = new Date(committedAt ?? "");
  if (!Number.isFinite(now.getTime())) {
    throw new Error(`Invalid commit timestamp for ${sha}: ${committedAt ?? ""}`);
  }
  const version = resolveAgentVersion({
    ref: values.ref,
    baseRef: values["base-ref"],
    now,
    tags: gitLines(cwd, "tag", "--list"),
    merged: gitLines(cwd, "tag", "--merged", sha),
    onCommit: gitLines(cwd, "tag", "--points-at", sha),
    noteFiles: gitLines(cwd, "ls-tree", "-r", "--name-only", sha, "--", "docs/releases"),
  });
  console.log(version);
}
