import { readFileSync } from "node:fs";
import { join, posix } from "node:path";

const DOCS_ORIGIN = "https://docs.dopusk.dev";
const RELATIVE_MD_LINK = /(!?\[[^\]]*\]\()(\.\.?\/[^)\s]+?)((?:\s+"[^"]*")?\))/g;

function toMintlifyDocsUrl(target: string, docsOrigin: string): string | null {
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

function rewriteLineOutsideCode(line: string, docsOrigin: string): string {
  let out = "";
  let pos = 0;

  while (pos < line.length) {
    const tickStart = line.indexOf("`", pos);
    if (tickStart === -1) {
      out += line.slice(pos).replace(RELATIVE_MD_LINK, (full, prefix, target, suffix) => {
        if (prefix.startsWith("!")) return full;
        const rewritten = toMintlifyDocsUrl(target, docsOrigin);
        return rewritten ? `${prefix}${rewritten}${suffix}` : full;
      });
      break;
    }

    if (tickStart > pos) {
      out += line
        .slice(pos, tickStart)
        .replace(RELATIVE_MD_LINK, (full, prefix, target, suffix) => {
          if (prefix.startsWith("!")) return full;
          const rewritten = toMintlifyDocsUrl(target, docsOrigin);
          return rewritten ? `${prefix}${rewritten}${suffix}` : full;
        });
    }

    let ticks = 1;
    while (line[tickStart + ticks] === "`") ticks += 1;
    const fence = "`".repeat(ticks);
    const tickEnd = line.indexOf(fence, tickStart + ticks);
    if (tickEnd === -1) {
      out += line.slice(tickStart);
      break;
    }
    out += line.slice(tickStart, tickEnd + ticks);
    pos = tickEnd + ticks;
  }

  return out;
}

export function rewriteReleaseDocsLinks(notes: string, docsOrigin = DOCS_ORIGIN): string {
  const lines = notes.split("\n");
  let openFence: { char: string; len: number } | null = null;

  return lines
    .map((line) => {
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

      return rewriteLineOutsideCode(line, docsOrigin);
    })
    .join("\n");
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
