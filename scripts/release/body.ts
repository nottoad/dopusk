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
  "",
  "Verify the provenance:",
  "",
  "```sh",
  `gh attestation verify oci://${IMAGE}@${DIGEST} --repo ${GITHUB_REPOSITORY} \\`,
  `  --signer-workflow ${GITHUB_REPOSITORY}/.github/workflows/image.yml`,
  `gh attestation verify oci://${CHART_NAME}@${CHART_DIGEST} --repo ${GITHUB_REPOSITORY} \\`,
  `  --signer-workflow ${GITHUB_REPOSITORY}/.github/workflows/release.yml`,
  "```",
].join("\n");

const body = [notes.trimEnd(), artifacts, changes.trimEnd()];
if (PREVIOUS) {
  body.push(
    `**Full changelog**: https://github.com/${GITHUB_REPOSITORY}/compare/${PREVIOUS}...${TAG}`,
  );
}
process.stdout.write(`${body.join("\n\n")}\n`);
