import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const RELEASE_VERSION_RE = /^v?(\d{4}\.(?:1[0-2]|[1-9])\.[1-9]\d{0,2})$/;

const agentDir = resolve(import.meta.dir, "..");
const defaultEntrypoint = join(agentDir, "src", "main.ts");
const defaultOutfile = join(agentDir, "dist", "dopusk-vpn-agent");

export function resolveReleaseVersion(explicitVersion: string | undefined, gitCwd: string): string {
  if (explicitVersion !== undefined && explicitVersion.trim() !== "") {
    const match = RELEASE_VERSION_RE.exec(explicitVersion.trim());
    if (!match?.[1]) {
      throw new Error(
        `Invalid release version "${explicitVersion}". Expected CalVer YYYY.M.MICRO (for example 2026.12.4).`,
      );
    }
    return match[1];
  }

  const tags = Bun.spawnSync(["git", "tag", "--points-at", "HEAD"], {
    cwd: gitCwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (tags.exitCode !== 0) {
    throw new Error(
      "Unable to determine release version from git HEAD. Check out a release tag (vYYYY.M.MICRO) or pass --version <YYYY.M.MICRO> (or DOPUSK_VERSION=<YYYY.M.MICRO>).",
    );
  }

  const releaseVersions = tags.stdout
    .toString("utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((tag) => tag.startsWith("v"))
    .map((tag) => RELEASE_VERSION_RE.exec(tag)?.[1])
    .filter((value): value is string => value !== undefined);

  if (releaseVersions.length > 1) {
    throw new Error(
      `Multiple release tags point to HEAD (${releaseVersions.join(", ")}). Pass --version <YYYY.M.MICRO> or DOPUSK_VERSION=<YYYY.M.MICRO>.`,
    );
  }
  const [releaseVersion] = releaseVersions;
  if (!releaseVersion) {
    throw new Error(
      "No release tag (vYYYY.M.MICRO) points to HEAD. Check out a release tag or pass --version <YYYY.M.MICRO> (or DOPUSK_VERSION=<YYYY.M.MICRO>).",
    );
  }
  return releaseVersion;
}

export function buildAgent(
  argv: string[],
  cwd: string = process.cwd(),
): { version: string; outfile: string } {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      version: { type: "string" },
      outfile: { type: "string" },
      target: { type: "string" },
    },
  });

  const version = resolveReleaseVersion(values.version, cwd);
  const outfile = values.outfile ? resolve(cwd, values.outfile) : defaultOutfile;
  const args = [
    "build",
    "--compile",
    "--minify",
    "--no-compile-autoload-dotenv",
    "--no-compile-autoload-bunfig",
    "--define",
    `DOPUSK_VERSION=${JSON.stringify(version)}`,
    ...(values.target ? ["--target", values.target] : []),
    defaultEntrypoint,
    "--outfile",
    outfile,
  ];

  const result = Bun.spawnSync([process.execPath, ...args], {
    cwd: agentDir,
    stdout: "inherit",
    stderr: "inherit",
  });
  if (result.exitCode !== 0) {
    throw new Error(`bun build failed with exit code ${result.exitCode}`);
  }
  return { version, outfile };
}

if (import.meta.main) {
  try {
    const { version, outfile } = buildAgent(Bun.argv.slice(2));
    console.log(`Built dopusk-vpn-agent ${version} -> ${outfile}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
