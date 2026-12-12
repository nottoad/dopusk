import { readFileSync } from "node:fs";
import { join, posix } from "node:path";

const DOCS_ORIGIN = "https://docs.dopusk.dev";

export interface LineLinkMatch {
  readonly targetStart: number;
  readonly targetEnd: number;
  readonly target: string;
  readonly isImage: boolean;
}

export interface ReleaseMarkdownLink {
  readonly line: number;
  readonly target: string;
  readonly isImage: boolean;
}

function findClosingBackticks(line: string, start: number, fenceLen: number): number {
  let i = start;
  while (i < line.length) {
    if (line[i] !== "`") {
      i += 1;
      continue;
    }
    let len = 1;
    while (line[i + len] === "`") len += 1;
    if (len === fenceLen) return i + len;
    i += len;
  }
  return -1;
}

function findLinkLabelEnd(line: string, openBracket: number): number {
  let i = openBracket + 1;
  while (i < line.length) {
    const ch = line[i];
    if (ch === "\\" && i + 1 < line.length) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let fenceLen = 1;
      while (line[i + fenceLen] === "`") fenceLen += 1;
      const close = findClosingBackticks(line, i + fenceLen, fenceLen);
      i = close !== -1 ? close : i + fenceLen;
      continue;
    }
    if (ch === "[") return -1;
    if (ch === "]") return i;
    i += 1;
  }
  return -1;
}

function parseLinkDestination(
  line: string,
  openParen: number,
): { targetStart: number; targetEnd: number; closeParen: number } | null {
  let targetStart = openParen + 1;
  while (targetStart < line.length && (line[targetStart] === " " || line[targetStart] === "\t")) {
    targetStart += 1;
  }

  let p = targetStart;
  let parenDepth = 0;
  while (p < line.length) {
    const ch = line[p];
    if (ch === "\\" && p + 1 < line.length) {
      p += 2;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      p += 1;
      continue;
    }
    if (ch === ")") {
      if (parenDepth === 0) break;
      parenDepth -= 1;
      p += 1;
      continue;
    }
    if (ch === " " || ch === "\t") break;
    p += 1;
  }

  if (p === targetStart) return null;
  const targetEnd = p;

  while (p < line.length && (line[p] === " " || line[p] === "\t")) p += 1;
  if (p < line.length && (line[p] === '"' || line[p] === "'")) {
    const quote = line[p];
    p += 1;
    while (p < line.length && line[p] !== quote) {
      if (line[p] === "\\" && p + 1 < line.length) p += 2;
      else p += 1;
    }
    if (p >= line.length) return null;
    p += 1;
    while (p < line.length && (line[p] === " " || line[p] === "\t")) p += 1;
  }

  if (line[p] !== ")") return null;
  return { targetStart, targetEnd, closeParen: p };
}

function isUnescapedBangBefore(line: string, index: number): boolean {
  if (index === 0 || line[index - 1] !== "!") return false;
  let backslashes = 0;
  for (let i = index - 2; i >= 0 && line[i] === "\\"; i -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 0;
}

export function findLineLinksOutsideCode(line: string): LineLinkMatch[] {
  const matches: LineLinkMatch[] = [];
  let pos = 0;

  while (pos < line.length) {
    const ch = line[pos];
    if (ch === "\\" && pos + 1 < line.length) {
      pos += 2;
      continue;
    }
    if (ch === "`") {
      let fenceLen = 1;
      while (line[pos + fenceLen] === "`") fenceLen += 1;
      const close = findClosingBackticks(line, pos + fenceLen, fenceLen);
      pos = close !== -1 ? close : pos + fenceLen;
      continue;
    }
    if (ch === "[") {
      const labelEnd = findLinkLabelEnd(line, pos);
      if (labelEnd !== -1 && line[labelEnd + 1] === "(") {
        const dest = parseLinkDestination(line, labelEnd + 1);
        if (dest) {
          matches.push({
            targetStart: dest.targetStart,
            targetEnd: dest.targetEnd,
            target: line.slice(dest.targetStart, dest.targetEnd),
            isImage: isUnescapedBangBefore(line, pos),
          });
          pos = dest.closeParen + 1;
          continue;
        }
      }
    }
    pos += 1;
  }

  return matches;
}

function mapLinesOutsideFences(
  markdown: string,
  visit: (line: string, lineNumber: number) => string,
): string {
  const lines = markdown.split(/\r?\n/);
  let openFence: { char: string; len: number } | null = null;

  return lines
    .map((line, index) => {
      if (openFence) {
        const closeMatch = line.match(/^\s*(`{3,}|~{3,})\s*$/);
        if (
          closeMatch?.[1] &&
          closeMatch[1][0] === openFence.char &&
          closeMatch[1].length >= openFence.len
        ) {
          openFence = null;
        }
        return line;
      }

      const openMatch = line.match(/^\s*(`{3,}|~{3,})/);
      if (openMatch?.[1]) {
        openFence = { char: openMatch[1][0] ?? "`", len: openMatch[1].length };
        return line;
      }

      return visit(line, index + 1);
    })
    .join("\n");
}

export function findReleaseMarkdownLinks(markdown: string): ReleaseMarkdownLink[] {
  const links: ReleaseMarkdownLink[] = [];
  mapLinesOutsideFences(markdown, (line, lineNumber) => {
    for (const match of findLineLinksOutsideCode(line)) {
      links.push({ line: lineNumber, target: match.target, isImage: match.isImage });
    }
    return line;
  });
  return links;
}

function toMintlifyDocsUrl(target: string, docsOrigin: string): string | null {
  if (!target.startsWith("./") && !target.startsWith("../")) return null;
  const hashIdx = target.indexOf("#");
  const rawPath = hashIdx === -1 ? target : target.slice(0, hashIdx);
  const hash = hashIdx === -1 ? "" : target.slice(hashIdx);
  if (!rawPath.endsWith(".md")) return null;

  const normalized = posix.normalize(`releases/${rawPath}`);
  if (normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    return null;
  }

  const page = normalized.slice(0, -3);
  if (page === "index") return `${docsOrigin}/${hash}`;
  if (page.endsWith("/index")) return `${docsOrigin}/${page.slice(0, -6)}/${hash}`;
  return `${docsOrigin}/${page}${hash}`;
}

export function rewriteReleaseDocsLinks(notes: string, docsOrigin = DOCS_ORIGIN): string {
  return mapLinesOutsideFences(notes, (line) => {
    const matches = findLineLinksOutsideCode(line);
    if (matches.length === 0) return line;

    let out = "";
    let cursor = 0;
    for (const match of matches) {
      if (match.isImage) continue;
      const rewritten = toMintlifyDocsUrl(match.target, docsOrigin);
      if (!rewritten) continue;
      out += line.slice(cursor, match.targetStart) + rewritten;
      cursor = match.targetEnd;
    }
    return out + line.slice(cursor);
  });
}

if (import.meta.main) {
  const directory = process.argv[2];
  const {
    IMAGE,
    CHART_REPO,
    CHART_NAME,
    VERSION,
    DIGEST,
    CHART_DIGEST,
    GITHUB_REPOSITORY,
    TAG,
    PREVIOUS,
  } = process.env;

  if (
    !directory ||
    !IMAGE ||
    !CHART_REPO ||
    !CHART_NAME ||
    !VERSION ||
    !DIGEST ||
    !CHART_DIGEST ||
    !GITHUB_REPOSITORY ||
    !TAG
  ) {
    throw new Error("Release notes directory and release metadata are required");
  }

  const notes = rewriteReleaseDocsLinks(readFileSync(join(directory, "notes.md"), "utf8"));
  const changes = readFileSync(join(directory, "changes.md"), "utf8");
  const artifacts = [
    "## Artifacts",
    "",
    `- Image \`${IMAGE}:${VERSION}\`, digest \`${DIGEST}\``,
    `- Chart \`${CHART_REPO}/dopusk\` version \`${VERSION}\`, digest \`${CHART_DIGEST}\``,
    `- Linux VPN agent (glibc): \`dopusk-vpn-agent-${VERSION}-linux-x64\` and \`dopusk-vpn-agent-${VERSION}-linux-arm64\`, with \`SHA256SUMS\``,
    "",
    "Verify the provenance:",
    "",
    "```sh",
    `gh attestation verify oci://${IMAGE}@${DIGEST} --repo ${GITHUB_REPOSITORY} \\`,
    `  --signer-workflow ${GITHUB_REPOSITORY}/.github/workflows/image.yml`,
    `gh attestation verify oci://${CHART_NAME}@${CHART_DIGEST} --repo ${GITHUB_REPOSITORY} \\`,
    `  --signer-workflow ${GITHUB_REPOSITORY}/.github/workflows/release.yml`,
    "```",
    "",
    `Authenticate GitHub CLI with \`gh auth login\` or a securely supplied \`GH_TOKEN\`, then download and verify the VPN agent as described in the [administrator guide](${DOCS_ORIGIN}/ADMIN#download-and-verify-dopusk-vpn-agent):`,
    "",
    "```sh",
    "set -eu",
    `gh release download ${TAG} -R ${GITHUB_REPOSITORY} -p 'dopusk-vpn-agent-${VERSION}-linux-*' -p SHA256SUMS`,
    `sha=$(git ls-remote https://github.com/${GITHUB_REPOSITORY}.git 'refs/tags/${TAG}^{}' | cut -f1)`,
    'test -n "$sha"',
    `for file in dopusk-vpn-agent-${VERSION}-linux-* SHA256SUMS; do`,
    `  gh attestation verify "$file" -R ${GITHUB_REPOSITORY} --signer-workflow ${GITHUB_REPOSITORY}/.github/workflows/image.yml --source-digest "$sha"`,
    "done",
    "sha256sum -c SHA256SUMS",
    "```",
  ].join("\n");

  const body = [notes.trimEnd(), artifacts, changes.trimEnd()];
  if (PREVIOUS) {
    body.push(
      `**Full changelog**: https://github.com/${GITHUB_REPOSITORY}/compare/${PREVIOUS}...${TAG}`,
    );
  }
  process.stdout.write(`${body.join("\n\n")}\n`);
}
