import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  discoverTranslationEntries,
  extractSourceMarker,
  formatFreshnessReport,
  gitBlobSha,
  hasLaggingTranslations,
  main,
} from "./translation-freshness";

let root: string;

function writeFixture(relPath: string, content: string): void {
  const full = join(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "dopusk-translation-freshness-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("translation-freshness", () => {
  it("matches git hash-object blob SHA on UTF-8 and CJK text", () => {
    const sample = "# dopusk\n\n简体中文与 Русский\n";
    writeFixture("sample.md", sample);
    const proc = Bun.spawnSync(["git", "hash-object", "--no-filters", join(root, "sample.md")], {
      cwd: resolve(import.meta.dir, ".."),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);
    expect(gitBlobSha(sample)).toBe(proc.stdout.toString("utf8").trim());
  });

  it("extracts trailing dopusk-en-source markers and ignores malformed lines", () => {
    const sha = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    expect(extractSourceMarker(`# Title\r\n\r\n[//]: # (dopusk-en-source: ${sha})\r\n`)).toBe(sha);
    expect(extractSourceMarker("[//]: # (dopusk-en-source: short)\n")).toBeNull();
    expect(extractSourceMarker("# No marker\n")).toBeNull();
  });

  it("reports current, behind, missing-marker, and standalone translations and skips symlinks", () => {
    const readmeEn = "# dopusk\n";
    const userEnV1 = "# Using dopusk\n";
    const userEnV2 = "# Using dopusk\n\nNew section.\n";
    const installEn = "# Installing dopusk\n";

    writeFixture("README.md", readmeEn);
    writeFixture(
      "README.zh.md",
      `# dopusk\n\n[//]: # (dopusk-en-source: ${gitBlobSha(readmeEn)})\n`,
    );

    writeFixture("docs/index.md", "# Docs\n");
    writeFixture("docs/USER.md", userEnV2);
    writeFixture("docs/INSTALL.md", installEn);

    writeFixture(
      "docs/zh/index.md",
      `# 文档\n\n[//]: # (dopusk-en-source: ${gitBlobSha("# Docs\n")})\n`,
    );
    symlinkSync("index.md", join(root, "docs/zh/README.md"));
    writeFixture(
      "docs/zh/USER.md",
      `# 使用\n\n[//]: # (dopusk-en-source: ${gitBlobSha(userEnV1)})\n`,
    );
    writeFixture("docs/zh/INSTALL.md", "# 安装\n");
    writeFixture("docs/zh/GLOSSARY.md", "# 术语表\n");
    // Non-language directories under docs/ must be ignored.
    writeFixture("docs/adr/0001-example.md", "# ADR\n");

    const entries = discoverTranslationEntries(root, { gitDiff: false });
    const byFile = new Map(entries.map((entry) => [entry.file, entry]));

    expect(byFile.has("docs/zh/README.md")).toBe(false);
    expect(byFile.has("docs/adr/0001-example.md")).toBe(false);

    expect(byFile.get("README.zh.md")?.status).toBe("current");
    expect(byFile.get("docs/zh/index.md")?.status).toBe("current");
    expect(byFile.get("docs/zh/USER.md")?.status).toBe("behind");
    expect(byFile.get("docs/zh/USER.md")?.recordedSha).toBe(gitBlobSha(userEnV1));
    expect(byFile.get("docs/zh/USER.md")?.currentSha).toBe(gitBlobSha(userEnV2));
    expect(byFile.get("docs/zh/INSTALL.md")?.status).toBe("missing-marker");
    expect(byFile.get("docs/zh/GLOSSARY.md")?.status).toBe("standalone");

    expect(hasLaggingTranslations(entries)).toBe(true);

    const report = formatFreshnessReport(entries);
    expect(report).toContain("Behind English source (1):");
    expect(report).toContain("docs/zh/USER.md <- docs/USER.md");
    expect(report).toContain("Missing revision marker (1):");
    expect(report).toContain("docs/zh/INSTALL.md <- docs/INSTALL.md");
    expect(report).toContain("Current (2):");
    expect(report).toContain("Standalone (1, no English source):");
    expect(report).toContain(
      "2 current, 1 behind, 1 missing marker, 0 missing source, 1 standalone",
    );
  });

  it("finds a language directory by its index.md and ignores one that only has README.md", () => {
    const docs = "# Docs\n";
    writeFixture("docs/index.md", docs);
    writeFixture("docs/zh/index.md", `# 文档\n\n[//]: # (dopusk-en-source: ${gitBlobSha(docs)})\n`);
    writeFixture("docs/ru/README.md", "# Документы\n");

    const entries = discoverTranslationEntries(root, { gitDiff: false });

    expect(entries.map((entry) => entry.file)).toEqual(["docs/zh/index.md"]);
  });

  it("reports a translation whose English source is gone as missing-source, not standalone", () => {
    const oldSecurity = "# Security\n";
    writeFixture(
      "README.zh.md",
      `# dopusk\n\n[//]: # (dopusk-en-source: ${gitBlobSha("# dopusk\n")})\n`,
    );
    writeFixture("docs/index.md", "# Docs\n");
    writeFixture(
      "docs/zh/index.md",
      `# 文档\n\n[//]: # (dopusk-en-source: ${gitBlobSha("# Docs\n")})\n`,
    );
    writeFixture(
      "docs/zh/SECURITY-HARDENING.md",
      `# 安全加固\n\n[//]: # (dopusk-en-source: ${gitBlobSha(oldSecurity)})\n`,
    );
    writeFixture("docs/zh/GLOSSARY.md", "# 术语表\n");

    const entries = discoverTranslationEntries(root, { gitDiff: false });
    const byFile = new Map(entries.map((entry) => [entry.file, entry]));

    const readme = byFile.get("README.zh.md");
    expect(readme?.status).toBe("missing-source");
    expect(readme?.englishFile).toBe("README.md");
    const security = byFile.get("docs/zh/SECURITY-HARDENING.md");
    expect(security?.status).toBe("missing-source");
    expect(security?.englishFile).toBe("docs/SECURITY-HARDENING.md");
    expect(security?.recordedSha).toBe(gitBlobSha(oldSecurity));
    expect(security?.currentSha).toBeNull();
    expect(byFile.get("docs/zh/index.md")?.status).toBe("current");
    expect(byFile.get("docs/zh/GLOSSARY.md")?.status).toBe("standalone");

    expect(hasLaggingTranslations(entries)).toBe(true);

    const report = formatFreshnessReport(entries);
    expect(report).toContain("Missing English source (2):");
    expect(report).toContain("README.zh.md <- README.md");
    expect(report).toContain("docs/zh/SECURITY-HARDENING.md <- docs/SECURITY-HARDENING.md");
    expect(report).toContain("Standalone (1, no English source):");
    expect(report).toContain(
      "1 current, 0 behind, 0 missing marker, 2 missing source, 1 standalone",
    );
  });

  it("exits 0 for a report and 1 with --strict when translations lag", () => {
    const docs = "# Docs\n";
    const security = "# Security\n";
    writeFixture("docs/index.md", docs);
    writeFixture("docs/zh/index.md", `# 文档\n\n[//]: # (dopusk-en-source: ${gitBlobSha(docs)})\n`);
    writeFixture(
      "docs/zh/SECURITY.md",
      `# 安全\n\n[//]: # (dopusk-en-source: ${gitBlobSha(security)})\n`,
    );
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(main([], root)).toBe(0);
      expect(main(["--strict"], root)).toBe(1);

      writeFixture("docs/SECURITY.md", security);
      expect(main(["--strict"], root)).toBe(0);

      writeFixture("docs/SECURITY.md", `${security}\nRenamed section.\n`);
      expect(main([], root)).toBe(0);
      expect(main(["--strict"], root)).toBe(1);
    } finally {
      log.mockRestore();
    }
  });

  it("prints the entries as JSON with --json", () => {
    const docs = "# Docs\n";
    writeFixture("docs/index.md", docs);
    writeFixture("docs/zh/index.md", `# 文档\n\n[//]: # (dopusk-en-source: ${gitBlobSha(docs)})\n`);
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(main(["--json"], root)).toBe(0);
      expect(log).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toEqual([
        {
          file: "docs/zh/index.md",
          englishFile: "docs/index.md",
          language: "zh",
          status: "current",
          recordedSha: gitBlobSha(docs),
          currentSha: gitBlobSha(docs),
          diffStat: null,
        },
      ]);
    } finally {
      log.mockRestore();
    }
  });

  it("rejects unknown arguments with exit code 2 and a usage message on stderr", () => {
    const error = spyOn(console, "error").mockImplementation(() => {});
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(main(["--strcit"], root)).toBe(2);
      expect(String(error.mock.calls[0]?.[0])).toContain("--strcit");
      expect(main(["--json", "--verbose"], root)).toBe(2);
      const message = String(error.mock.calls[1]?.[0]);
      expect(message).toContain("--verbose");
      expect(message).toContain("Usage: bun run docs:translations [--strict] [--json]");
      expect(log).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
      log.mockRestore();
    }
  });

  it("exits with code 2 on an unknown argument when run as a script", () => {
    const repoRoot = resolve(import.meta.dir, "..");
    const proc = Bun.spawnSync(
      [process.execPath, "run", join(repoRoot, "scripts/translation-freshness.ts"), "--strcit"],
      { cwd: repoRoot, stdout: "pipe", stderr: "pipe" },
    );
    expect(proc.exitCode).toBe(2);
    expect(proc.stderr.toString("utf8")).toContain("--strcit");
    expect(proc.stdout.toString("utf8")).toBe("");
  });

  it("discovers tracked repository translations without failing when future docs lag", () => {
    const repoRoot = resolve(import.meta.dir, "..");
    const entries = discoverTranslationEntries(repoRoot, { gitDiff: false });
    const files = new Set(entries.map((entry) => entry.file));
    expect(files.has("README.ru.md")).toBe(true);
    expect(files.has("README.zh.md")).toBe(true);
    expect(files.has("docs/ru/index.md")).toBe(true);
    expect(files.has("docs/ru/README.md")).toBe(false);
    expect(files.has("docs/ru/USER.md")).toBe(true);
    expect(files.has("docs/zh/index.md")).toBe(true);
    expect(files.has("docs/zh/README.md")).toBe(false);
    expect(files.has("docs/zh/USER.md")).toBe(true);
    expect(files.has("docs/zh/GLOSSARY.md")).toBe(true);
    expect(files.has("README.ja.md")).toBe(true);
    expect(files.has("docs/ja/index.md")).toBe(true);
    expect(files.has("docs/ja/README.md")).toBe(false);
    expect(files.has("docs/ja/USER.md")).toBe(true);
    expect(files.has("docs/ja/GLOSSARY.md")).toBe(true);
  });
});
