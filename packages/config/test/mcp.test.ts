import { describe, expect, it } from "bun:test";
import { ConfigError, loadConfig } from "../src/index";

const ENV = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "directory",
};

function load(mcp: string) {
  return loadConfig(ENV, {
    yaml: `
auth: { providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }] }
systems:
  - code: directory
    name: Directory
    type: keycloak
    connection: { baseUrl: https://idp.example.com, realm: main }
${mcp}`,
    warn: () => {},
  });
}

describe("mcp.allowedOrigins", () => {
  it("is empty by default and keeps exact origins as written", () => {
    expect(load("").mcp.allowedOrigins).toEqual([]);
    expect(
      load("mcp: { allowedOrigins: ['https://agent.example.com', 'http://localhost:6274'] }").mcp
        .allowedOrigins,
    ).toEqual(["https://agent.example.com", "http://localhost:6274"]);
  });

  it.each([
    "https://agent.example.com/",
    "https://agent.example.com/path",
    "agent.example.com",
    "ftp://agent.example.com",
    "null",
  ])("refuses %s, which is not an exact http or https origin", (origin) => {
    expect(() => load(`mcp: { allowedOrigins: ['${origin}'] }`)).toThrow(ConfigError);
  });
});
