import { describe, expect, it, spyOn } from "bun:test";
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
  it("prints usage to stderr and exits with code 2 for empty or unknown commands", async () => {
    const cli = createCli({ config: TEST_CONFIG });

    for (const argv of [[], ["migrat"], ["config"], ["unknown", "cmd"]] as const) {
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
