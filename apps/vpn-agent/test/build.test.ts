import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createVpnConnector } from "@dopusk/connector-vpn";
import { vpnConnectorContext } from "@dopusk/connector-vpn/testing";
import { resolveReleaseVersion } from "../scripts/build";
import { runCli } from "../src/cli";
import { certificate } from "./fixture";

const agentDir = resolve(import.meta.dir, "..");
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolveReady, rejectReady) => {
    server.once("error", rejectReady);
    server.listen(0, "127.0.0.1", () => resolveReady());
  });
  const address = server.address();
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  if (!address || typeof address === "string") throw new Error("Unable to allocate port");
  return address.port;
}

async function waitForListening(stream: ReadableStream<Uint8Array>): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const deadline = Date.now() + 10_000;
  try {
    while (Date.now() < deadline) {
      const result = await Promise.race([
        reader.read(),
        Bun.sleep(Math.max(1, deadline - Date.now())).then(() => null),
      ]);
      if (result === null) break;
      if (result.done) throw new Error(`Agent exited before listening: ${buffer}`);
      buffer += decoder.decode(result.value, { stream: true });
      for (const line of buffer.split("\n")) {
        if (line.trim() === '{"event":"listening"}') return;
      }
    }
    throw new Error(`Timed out waiting for agent listener: ${buffer}`);
  } finally {
    reader.releaseLock();
  }
}

function runGit(cwd: string, args: string[]): void {
  const result = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString("utf8")}`);
  }
}

describe("VPN agent release build", () => {
  test("compiles the requested release version so worker check matches without mismatch warning", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "vpn-agent-build-"));
    cleanups.push(() => rm(workDir, { recursive: true, force: true }));

    const binary = join(workDir, "dopusk-vpn-agent");
    const releaseVersion = "2026.12.4";
    const built = Bun.spawnSync(
      [
        "env",
        `DOPUSK_VERSION=${releaseVersion}`,
        process.execPath,
        "run",
        "build",
        "--",
        "--outfile",
        binary,
      ],
      { cwd: agentDir, stdout: "pipe", stderr: "pipe" },
    );
    expect(built.exitCode).toBe(0);

    const printedVersion = Bun.spawnSync([binary, "--version"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(printedVersion.exitCode).toBe(0);
    expect(printedVersion.stdout.toString("utf8").trim()).toBe(releaseVersion);

    const gateway = certificate("gateway");
    const client = certificate("worker-2026-12");
    const certFile = join(workDir, "agent.crt");
    const keyFile = join(workDir, "agent.key");
    const trustedClientsFile = join(workDir, "worker-clients.pem");
    const stateDir = join(workDir, "state");
    const configFile = join(workDir, "config.json");
    const port = await freePort();

    await mkdir(stateDir, { mode: 0o700 });
    await chmod(stateDir, 0o700);
    await writeFile(certFile, gateway.cert);
    await writeFile(keyFile, gateway.key, { mode: 0o600 });
    await chmod(keyFile, 0o600);
    await writeFile(trustedClientsFile, client.cert);
    await writeFile(
      configFile,
      JSON.stringify({
        listen: `127.0.0.1:${port}`,
        tls: { certFile, keyFile },
        trustedClientsFile,
        stateFile: join(stateDir, "state.json"),
        endpoints: [{ id: "wg", protocol: "wireguard", interface: "wg0", mode: "enforce" }],
      }),
    );

    const child = Bun.spawn([binary, "serve", "--config", configFile], {
      stdout: "pipe",
      stderr: "pipe",
    });
    cleanups.push(async () => {
      child.kill("SIGTERM");
      await child.exited;
    });

    await waitForListening(child.stdout);

    const connector = createVpnConnector(
      vpnConnectorContext(`https://127.0.0.1:${port}`, gateway.cert, client, {
        wg: { protocol: "wireguard" },
      }),
      releaseVersion,
    );
    expect(await connector.check()).toEqual({
      reachable: true,
      missingPermissions: [],
      warnings: [],
      version: releaseVersion,
    });
  });

  test("resolves the release tag from a release checkout and fails closed when untagged, invalid, or ambiguous", async () => {
    const repo = await mkdtemp(join(tmpdir(), "vpn-agent-git-"));
    cleanups.push(() => rm(repo, { recursive: true, force: true }));

    runGit(repo, ["init"]);
    runGit(repo, [
      "-c",
      "commit.gpgsign=false",
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "init",
    ]);

    expect(() => resolveReleaseVersion(undefined, repo)).toThrow("No release tag");
    expect(resolveReleaseVersion("v2026.12.4", repo)).toBe("2026.12.4");
    expect(() => resolveReleaseVersion("0.0.0", repo)).toThrow("Invalid release version");
    expect(() => resolveReleaseVersion("2026.01.1", repo)).toThrow("Invalid release version");

    runGit(repo, ["tag", "v2026.12.4"]);
    expect(resolveReleaseVersion(undefined, repo)).toBe("2026.12.4");

    runGit(repo, ["tag", "v2026.12.5"]);
    expect(() => resolveReleaseVersion(undefined, repo)).toThrow("Multiple release tags");
    expect(resolveReleaseVersion("2026.12.5", repo)).toBe("2026.12.5");
  });

  test("prints version via --version and rejects combining --version with commands", async () => {
    const lines: string[] = [];
    await runCli(["--version"], "2026.12.4", {
      write: (line) => lines.push(line),
      log: () => {},
    });
    expect(lines).toEqual(["2026.12.4"]);
    await expect(
      runCli(["serve", "--version"], "2026.12.4", { write: () => {}, log: () => {} }),
    ).rejects.toThrow("Usage:");
  });
});
