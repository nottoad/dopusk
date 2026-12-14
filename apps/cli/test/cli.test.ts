import { describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadConfig } from "@dopusk/config";
import { createCli } from "../src/index";

const TEST_CONFIG = loadConfig(
  { DOPUSK_ENV: "test" },
  {
    profile: "none",
    yaml: [
      "app:",
      "  baseUrl: https://dopusk.example.com",
      "auth:",
      "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
      "  identitySystem: keycloak",
    ].join("\n"),
  },
);

describe("dopusk CLI top-level dispatch", () => {
  it("prints usage to stdout and exits with code 0 for help and empty commands", async () => {
    const cli = createCli({ config: TEST_CONFIG });

    for (const argv of [[], ["--help"], ["-h"]] as const) {
      const stdout = spyOn(console, "log").mockImplementation(() => {});
      try {
        const exitCode = await cli.run(argv);
        expect(exitCode).toBe(0);
        expect(String(stdout.mock.calls[0]?.[0])).toContain("Usage: dopusk");
      } finally {
        stdout.mockRestore();
      }
    }
  });

  it("prints usage without loading the configuration from an empty directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "dopusk-cli-help-"));
    const mainPath = resolve(import.meta.dir, "../src/main.ts");
    try {
      for (const args of [[], ["--help"], ["-h"]] as const) {
        const proc = Bun.spawnSync([process.execPath, mainPath, ...args], {
          cwd: dir,
          env: { ...process.env, DOPUSK_ENV: "test" },
          stdout: "pipe",
          stderr: "pipe",
        });
        expect(proc.exitCode).toBe(0);
        expect(proc.stdout.toString()).toContain("Usage: dopusk");
        expect(proc.stderr.toString()).not.toContain("Invalid configuration");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prints usage to stderr and exits with code 2 for unknown commands", async () => {
    const cli = createCli({ config: TEST_CONFIG });

    for (const argv of [["migrat"], ["config"], ["unknown", "cmd"]] as const) {
      const stderr = spyOn(console, "error").mockImplementation(() => {});
      try {
        const exitCode = await cli.run(argv);
        expect(exitCode).toBe(2);
        expect(stderr.mock.calls.length).toBeGreaterThan(0);
        expect(String(stderr.mock.calls[0]?.[0])).toContain("Usage: dopusk");
      } finally {
        stderr.mockRestore();
      }
    }
  });
});
