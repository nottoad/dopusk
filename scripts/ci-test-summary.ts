import { appendFileSync, readFileSync } from "node:fs";

export interface TestCounts {
  pass: number;
  fail: number;
}

// bun test prints the path of a test file before its results; they count toward its package.
export function countByPackage(log: string): Map<string, TestCounts> {
  const byPkg = new Map<string, TestCounts>();
  let currentPkg = "other";

  for (const line of log.split(/\r?\n/)) {
    // Bun repeats the failed tests in a footer after the file results.
    if (/^\d+ tests? failed:$/.test(line)) break;

    const fileMatch = line.match(/^(?:##\[group\])?((?:apps|packages)\/[^/]+|scripts)\//);
    if (fileMatch?.[1]) {
      currentPkg = fileMatch[1];
      if (!byPkg.has(currentPkg)) {
        byPkg.set(currentPkg, { pass: 0, fail: 0 });
      }
    }
    if (/^(?:✓|\(pass\))\s/.test(line)) {
      const entry = byPkg.get(currentPkg) ?? { pass: 0, fail: 0 };
      entry.pass += 1;
      byPkg.set(currentPkg, entry);
    } else if (/^(?:✗|\(fail\))\s/.test(line)) {
      const entry = byPkg.get(currentPkg) ?? { pass: 0, fail: 0 };
      entry.fail += 1;
      byPkg.set(currentPkg, entry);
    }
  }
  return byPkg;
}

if (import.meta.main) {
  const logPath = process.argv[2];
  if (!logPath) {
    console.error("Usage: bun run scripts/ci-test-summary.ts <log-file>");
    process.exit(1);
  }

  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) {
    process.exit(0);
  }

  const log = readFileSync(logPath, "utf8");
  const byPkg = countByPackage(log);

  const totalPass = log.match(/^\s*(\d+)\s+pass$/m)?.[1] ?? "0";
  const totalFail = log.match(/^\s*(\d+)\s+fail$/m)?.[1] ?? "0";
  const ranLine = log.match(/^Ran\s+.+$/m)?.[0] ?? "";
  const covLine =
    log.match(/^All files\s+\|.+$/m)?.[0] ?? "All files | n/a (no source files covered)";

  const rows = [...byPkg.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([pkg, counts]) => `| \`${pkg}\` | ${counts.pass} | ${counts.fail} |`);

  const md = [
    "## Backend test results",
    "",
    "| Package | Pass | Fail |",
    "|---|---:|---:|",
    ...(rows.length > 0 ? rows : ["| (none) | 0 | 0 |"]),
    "",
    `**Total:** ${totalPass} pass, ${totalFail} fail${ranLine ? ` (${ranLine})` : ""}`,
    "",
    `**Coverage:** \`${covLine}\``,
    "",
  ].join("\n");

  appendFileSync(summaryPath, md, "utf8");
}
