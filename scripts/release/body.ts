import { readFileSync } from "node:fs";
import { join } from "node:path";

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

const notes = readFileSync(join(directory, "notes.md"), "utf8");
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
  "Authenticate GitHub CLI with `gh auth login` or a securely supplied `GH_TOKEN`, then download and verify the VPN agent as described in the [administrator guide](https://github.com/nottoad/dopusk/blob/main/docs/ADMIN.md#download-and-verify-dopusk-vpn-agent):",
  "",
  "```sh",
  "set -eu",
  `gh release download ${TAG} -R ${GITHUB_REPOSITORY} -p 'dopusk-vpn-agent-${VERSION}-linux-*' -p SHA256SUMS`,
  `sha=$(git ls-remote https://github.com/${GITHUB_REPOSITORY}.git 'refs/tags/${TAG}^{}' | cut -f1)`,
  'test -n "$sha"',
  `for file in dopusk-vpn-agent-${VERSION}-linux-* SHA256SUMS; do`,
  `  gh attestation verify "$file" -R ${GITHUB_REPOSITORY} --signer-workflow ${GITHUB_REPOSITORY}/.github/workflows/release.yml --source-digest "$sha"`,
  "done",
  "sha256sum -c SHA256SUMS",
  "```",
  "",
  "An agent from 2026.12.8 or earlier cannot read state containing an adopted peer without a PSK; check the upgrade notes before replacing or rolling back an agent.",
].join("\n");

const body = [notes.trimEnd(), artifacts, changes.trimEnd()];
if (PREVIOUS) {
  body.push(
    `**Full changelog**: https://github.com/${GITHUB_REPOSITORY}/compare/${PREVIOUS}...${TAG}`,
  );
}
process.stdout.write(`${body.join("\n\n")}\n`);
