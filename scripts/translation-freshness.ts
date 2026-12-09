import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

export const MARKER_RE = /^\[\/\/\]: # \(dopusk-en-source: ([0-9a-f]{64})\)$/m;

const ROOT_README_TRANSLATION_RE = /^README\.([a-z]{2}(?:-[a-z0-9]+)?)\.md$/i;
const DOCS_LANG_DIR_RE = /^[a-z]{2}(?:-[a-z0-9]+)?$/i;

export type TranslationStatus =
  | "current"
  | "behind"
  | "missing-marker"
  | "missing-source"
  | "standalone";

export interface TranslationEntry {
  file: string;
  englishFile: string | null;
  language: string;
  status: TranslationStatus;
  recordedSha: string | null;
  currentSha: string | null;
  diffStat: string | null;
}

export interface DiscoverOptions {
  gitDiff?: boolean;
}

export function gitBlobSha(content: Uint8Array | string): string {
  const buf = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  return createHash("sha256").update(`blob ${buf.byteLength}\0`).update(buf).digest("hex");
}

export function extractSourceMarker(markdown: string): string | null {
  const match = markdown.replaceAll("\r\n", "\n").match(MARKER_RE);
  return match?.[1] ?? null;
}

function listMarkdownFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir).sort()) {
    const full = join(dir, entry);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      out.push(...listMarkdownFiles(full));
    } else if (stat.isFile() && entry.endsWith(".md")) {
      out.push(full);
    }
  }
  return out;
}

function gitBlobDiffStat(root: string, fromBlob: string, toBlob: string): string | null {
  const proc = Bun.spawnSync(["git", "diff", "--shortstat", fromBlob, toBlob], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) return null;
  const stat = proc.stdout.toString("utf8").trim();
  return stat.length > 0 ? stat : null;
}

function evaluatePair(
  root: string,
  file: string,
  englishFile: string,
  language: string,
  gitDiff: boolean,
): TranslationEntry {
  const recordedSha = extractSourceMarker(readFileSync(join(root, file), "utf8"));
  if (!existsSync(join(root, englishFile))) {
    if (recordedSha) {
      return {
        file,
        englishFile,
        language,
        status: "missing-source",
        recordedSha,
        currentSha: null,
        diffStat: null,
      };
    }
    return {
      file,
      englishFile: null,
      language,
      status: "standalone",
      recordedSha,
      currentSha: null,
      diffStat: null,
    };
  }

  const currentSha = gitBlobSha(readFileSync(join(root, englishFile)));
  if (!recordedSha) {
    return {
      file,
      englishFile,
      language,
      status: "missing-marker",
      recordedSha: null,
      currentSha,
      diffStat: null,
    };
  }

  if (recordedSha === currentSha) {
    return {
      file,
      englishFile,
      language,
      status: "current",
      recordedSha,
      currentSha,
      diffStat: null,
    };
  }

  return {
    file,
    englishFile,
    language,
    status: "behind",
    recordedSha,
    currentSha,
    diffStat: gitDiff ? gitBlobDiffStat(root, recordedSha, currentSha) : null,
  };
}

function isTranslationLangDir(root: string, docsDir: string, entry: string): boolean {
  if (!DOCS_LANG_DIR_RE.test(entry) || entry.toLowerCase() === "en") return false;
  const full = join(docsDir, entry);
  const stat = lstatSync(full);
  if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
  return (
    existsSync(join(full, "index.md")) ||
    existsSync(join(full, "README.md")) ||
    existsSync(join(root, `README.${entry}.md`))
  );
}

export function discoverTranslationEntries(
  root: string,
  options: DiscoverOptions = {},
): TranslationEntry[] {
  const gitDiff = options.gitDiff ?? true;
  const entries: TranslationEntry[] = [];

  for (const name of readdirSync(root).sort()) {
    const match = name.match(ROOT_README_TRANSLATION_RE);
    const lang = match?.[1]?.toLowerCase();
    if (!lang || lang === "en") continue;
    const full = join(root, name);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink() || !stat.isFile()) continue;
    entries.push(evaluatePair(root, name, "README.md", lang, gitDiff));
  }

  const docsDir = join(root, "docs");
  if (existsSync(docsDir) && lstatSync(docsDir).isDirectory()) {
    for (const dirName of readdirSync(docsDir).sort()) {
      if (!isTranslationLangDir(root, docsDir, dirName)) continue;
      const lang = dirName.toLowerCase();
      const langRoot = join(docsDir, dirName);
      for (const fullFile of listMarkdownFiles(langRoot)) {
        const relInRepo = relative(root, fullFile).replaceAll("\\", "/");
        const relInLang = relative(langRoot, fullFile).replaceAll("\\", "/");
        entries.push(evaluatePair(root, relInRepo, `docs/${relInLang}`, lang, gitDiff));
      }
    }
  }

  return entries;
}

export function hasLaggingTranslations(entries: readonly TranslationEntry[]): boolean {
  return entries.some(
    (entry) =>
      entry.status === "behind" ||
      entry.status === "missing-marker" ||
      entry.status === "missing-source",
  );
}

export function formatFreshnessReport(entries: readonly TranslationEntry[]): string {
  const behind = entries.filter((entry) => entry.status === "behind");
  const missing = entries.filter((entry) => entry.status === "missing-marker");
  const missingSource = entries.filter((entry) => entry.status === "missing-source");
  const current = entries.filter((entry) => entry.status === "current");
  const standalone = entries.filter((entry) => entry.status === "standalone");

  const lines: string[] = [];

  if (behind.length > 0) {
    lines.push(`Behind English source (${behind.length}):`);
    for (const entry of behind) {
      const recorded = entry.recordedSha?.slice(0, 10) ?? "none";
      const currentShort = entry.currentSha?.slice(0, 10) ?? "none";
      const stat = entry.diffStat ? ` (${entry.diffStat})` : "";
      lines.push(
        `  - ${entry.file} <- ${entry.englishFile} [recorded ${recorded}, current ${currentShort}]${stat}`,
      );
    }
  }

  if (missing.length > 0) {
    lines.push(`Missing revision marker (${missing.length}):`);
    for (const entry of missing) {
      const currentShort = entry.currentSha?.slice(0, 10) ?? "none";
      lines.push(`  - ${entry.file} <- ${entry.englishFile} [current ${currentShort}]`);
    }
  }

  if (missingSource.length > 0) {
    lines.push(`Missing English source (${missingSource.length}):`);
    for (const entry of missingSource) {
      lines.push(
        `  - ${entry.file} <- ${entry.englishFile} [recorded ${entry.recordedSha?.slice(0, 10)}]`,
      );
    }
  }

  if (current.length > 0) {
    lines.push(`Current (${current.length}):`);
    for (const entry of current) {
      lines.push(`  - ${entry.file} (${entry.recordedSha?.slice(0, 10)})`);
    }
  }

  if (standalone.length > 0) {
    lines.push(`Standalone (${standalone.length}, no English source):`);
    for (const entry of standalone) {
      lines.push(`  - ${entry.file}`);
    }
  }

  lines.push(
    `Translation freshness: ${current.length} current, ${behind.length} behind, ${missing.length} missing marker, ${missingSource.length} missing source, ${standalone.length} standalone`,
  );

  return lines.join("\n");
}

export function main(
  argv: readonly string[],
  root: string = resolve(import.meta.dir, ".."),
): number {
  const unknown = argv.filter((arg) => arg !== "--strict" && arg !== "--json");
  if (unknown.length > 0) {
    console.error(
      `Unknown argument: ${unknown.join(", ")}. Usage: bun run docs:translations [--strict] [--json]`,
    );
    return 2;
  }
  const entries = discoverTranslationEntries(root);

  if (argv.includes("--json")) {
    console.log(JSON.stringify(entries, null, 2));
  } else {
    console.log(formatFreshnessReport(entries));
  }

  return argv.includes("--strict") && hasLaggingTranslations(entries) ? 1 : 0;
}

if (import.meta.main) {
  const exitCode = main(process.argv.slice(2));
  if (exitCode !== 0) process.exit(exitCode);
}
