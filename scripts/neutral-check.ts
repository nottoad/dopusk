import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";

const ALLOWED_EMAIL_DOMAINS = new Set([
  "example.com",
  "example.org",
  "example.net",
  "users.noreply.github.com",
]);
const EMAIL_EXEMPT_FILES = new Set(["NOTICE", "funding.json"]);

const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
// Exclude CJK characters from token boundaries so Latin/digit org names embedded in CJK text without spaces are still tokenized.
const NON_CJK_TOKEN_RE =
  /(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])[\p{L}\p{N}-])+/gu;
const EMAIL_RE = /[a-zA-Z0-9._%+-]+@([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*\.[a-zA-Z]{2,})/g;
const IPV4_RE = /(?<![\d.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![\d.])/g;
// Dispatch and task variables and labels that carry a prefix other than the project's own.
const FOREIGN_DISPATCH_ENV_RE =
  /(?<![A-Za-z0-9_])([A-Z][A-Z0-9]*)_(?:DISPATCH|TASK)_ID(?![A-Za-z0-9_])/g;
const FOREIGN_DISPATCH_LABEL_RE =
  /(?<![A-Za-z0-9_.-])([a-z][a-z0-9-]*)\.dispatch(?![A-Za-z0-9_-])/g;
const PROJECT_PREFIX = "dopusk";
const INTERNAL_HOST_RE =
  /(?<![a-zA-Z0-9.-])[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*\.(?:local|internal|corp|lan)(?![a-zA-Z0-9-])/gi;

export function loadForbiddenWords(wordsFilePath?: string): Set<string> {
  const trimmedPath = wordsFilePath?.trim();
  if (!trimmedPath) {
    return new Set();
  }
  const words = new Set<string>();
  for (const rawLine of readFileSync(trimmedPath, "utf8").split(/\r?\n/)) {
    const word = rawLine.trim().toLowerCase();
    if (word.length > 0) {
      words.add(word);
    }
  }
  return words;
}

function isComposeOrEnvExample(filePath: string): boolean {
  const base = basename(filePath);
  return base === ".env.example" || /^(?:docker-)?compose.*\.ya?ml$/i.test(base);
}

function isAllowedIpv4(octets: [number, number, number, number], filePath: string): boolean {
  const [o1, o2, o3] = octets;
  if (o1 === 127) return true;
  if (o1 === 0 && o2 === 0 && o3 === 0 && octets[3] === 0) return true;
  if (o1 === 192 && o2 === 0 && o3 === 2) return true;
  if (o1 === 198 && o2 === 51 && o3 === 100) return true;
  if (o1 === 203 && o2 === 0 && o3 === 113) return true;

  if (isComposeOrEnvExample(filePath)) {
    if (o1 === 10) return true;
    if (o1 === 172 && o2 >= 16 && o2 <= 31) return true;
    if (o1 === 192 && o2 === 168) return true;
  }

  return false;
}

function listTrackedFiles(): string[] {
  const proc = Bun.spawnSync(["git", "ls-files", "-z"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git ls-files failed: ${proc.stderr.toString()}`);
  }
  return proc.stdout
    .toString("utf8")
    .split("\0")
    .filter((entry) => entry.length > 0);
}

function shouldSkip(filePath: string): boolean {
  if (filePath === "LICENSE" || filePath === "bun.lock") return true;
  if (filePath.startsWith("docs/design/logo/")) return true;
  return !existsSync(filePath);
}

export function checkText(
  filePath: string,
  text: string,
  forbiddenWords: ReadonlySet<string> = new Set(),
): string[] {
  const findings: string[] = [];
  const lines = text.split(/\r?\n/);
  const nonCjkForbidden = new Set<string>();
  const cjkForbidden: string[] = [];
  for (const word of forbiddenWords) {
    if (CJK_CHAR_RE.test(word)) {
      cjkForbidden.push(word);
    } else {
      nonCjkForbidden.add(word);
    }
  }

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx] ?? "";
    const lineNo = idx + 1;

    if (nonCjkForbidden.size > 0) {
      for (const match of line.matchAll(NON_CJK_TOKEN_RE)) {
        const token = match[0].toLowerCase();
        if (nonCjkForbidden.has(token)) {
          findings.push(`${filePath}:${lineNo}: forbidden word`);
        }
      }
    }

    if (cjkForbidden.length > 0) {
      const lowerLine = line.toLowerCase();
      for (const word of cjkForbidden) {
        if (lowerLine.includes(word)) {
          findings.push(`${filePath}:${lineNo}: forbidden word`);
        }
      }
    }

    if (!EMAIL_EXEMPT_FILES.has(filePath)) {
      for (const match of line.matchAll(EMAIL_RE)) {
        const domain = match[1]?.toLowerCase() ?? "";
        if (!ALLOWED_EMAIL_DOMAINS.has(domain)) {
          findings.push(`${filePath}:${lineNo}: forbidden email address (${match[0]})`);
        }
      }
    }

    for (const match of line.matchAll(IPV4_RE)) {
      const octets: [number, number, number, number] = [
        Number(match[1]),
        Number(match[2]),
        Number(match[3]),
        Number(match[4]),
      ];
      if (octets.some((n) => n < 0 || n > 255)) {
        continue;
      }
      if (!isAllowedIpv4(octets, filePath)) {
        findings.push(`${filePath}:${lineNo}: forbidden IPv4 address (${match[0]})`);
      }
    }

    for (const [pattern, kind] of [
      [FOREIGN_DISPATCH_ENV_RE, "environment variable"],
      [FOREIGN_DISPATCH_LABEL_RE, "label"],
    ] as const) {
      for (const match of line.matchAll(pattern)) {
        if (match[1]?.toLowerCase() !== PROJECT_PREFIX) {
          findings.push(`${filePath}:${lineNo}: foreign prefix in ${kind} (${match[0]})`);
        }
      }
    }

    for (const match of line.matchAll(INTERNAL_HOST_RE)) {
      findings.push(`${filePath}:${lineNo}: forbidden internal domain (${match[0]})`);
    }
  }

  return findings;
}

function checkFile(filePath: string, forbiddenWords: ReadonlySet<string> = new Set()): string[] {
  const raw = readFileSync(filePath);
  if (raw.includes(0)) {
    return [];
  }
  return checkText(filePath, raw.toString("utf8"), forbiddenWords);
}

function main(): void {
  const forbiddenWords = loadForbiddenWords(process.env.DOPUSK_NEUTRAL_WORDS_FILE);
  const findings: string[] = [];
  for (const filePath of listTrackedFiles()) {
    if (shouldSkip(filePath)) continue;
    findings.push(...checkFile(filePath, forbiddenWords));
  }

  if (findings.length > 0) {
    for (const finding of findings) {
      console.error(finding);
    }
    process.exit(1);
  }
}

if (import.meta.main) {
  main();
}
