import { describe, expect, it } from "bun:test";
import { ConfigError, formatConfigForPrint, loadConfig } from "../src/index";

const BASE_YAML = `
app:
  baseUrl: https://dopusk.example.com
auth:
  providers:
    - id: keycloak
      name: Keycloak
      type: oidc
      issuer: https://idp.example.com/realms/main
      clientId: dopusk-web
      clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET
  identitySystem: keycloak
`;

const withHttp = (section: unknown): string => `${BASE_YAML}http: ${JSON.stringify(section)}\n`;

function refusedPaths(yaml: string): string[] {
  try {
    loadConfig({}, { yaml });
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return error.issues.map((issue) => issue.path);
  }
  return [];
}

describe("http.trustedProxies", () => {
  it("is empty when the setting is absent", () => {
    expect(loadConfig({}, { yaml: BASE_YAML }).http.trustedProxies).toEqual([]);
    expect(loadConfig({}, { yaml: withHttp({}) }).http.trustedProxies).toEqual([]);
  });

  it("accepts IPv4 and IPv6 addresses and CIDR ranges", () => {
    const entries = [
      "192.0.2.10",
      "198.51.100.0/24",
      "0.0.0.0/0",
      "192.0.2.10/32",
      "2001:db8::1",
      "FD00::/8",
      "::/0",
      "2001:db8::1/128",
      "::ffff:192.0.2.0/120",
      "192.0.2.0/1",
      "192.0.2.0/31",
      "2001:db8::/1",
      "2001:db8::/64",
      "2001:db8::/127",
    ];
    const config = loadConfig({}, { yaml: withHttp({ trustedProxies: entries }) });
    expect(config.http.trustedProxies).toEqual(entries);
    expect(formatConfigForPrint(config)).toContain("- ::ffff:192.0.2.0/120");
  });

  it.each([
    "192.0.2.1/33",
    "192.0.2.1/-1",
    "192.0.2.1/08",
    "192.0.2.1/+8",
    "192.0.2.0/",
    "192.0.2.0/24/24",
    "192.000.2.1",
    "192.0.2.01/24",
    "192.0.2.256",
    "::1/129",
    "::1/008",
    "not-an-ip",
    "fe80::1%eth0",
    "fe80::1%eth0/64",
    "[::1]",
    "192.0.2.1:8080",
    "",
    " 192.0.2.1",
    "192.0.2.1 ",
    "192.0.2.0 /24",
    "192.0.2.0/24.5",
    "192.0.2.0/1e-100",
    "192.0.2.0/NaN",
    "::ffff:192.0.2.0/120.5",
    "2001:db8::/0.5",
    "2001:db8::/64.5",
    "2001:db8::/127.999",
    "2001:db8::/0.000001",
    "2001:db8::/1e-7",
    "2001:db8::/1.5e-7",
    "2001:db8::/1e-100",
    "2001:db8::/5e-324",
    "2001:db8::/NaN",
  ])("refuses %p", (entry) => {
    const yaml = withHttp({ trustedProxies: ["192.0.2.0/24", entry] });
    expect(refusedPaths(yaml)).toEqual(["http.trustedProxies.1"]);
  });

  it("refuses a value that is not a list of strings and an unknown key", () => {
    expect(refusedPaths(withHttp({ trustedProxies: "192.0.2.0/24" }))).toEqual([
      "http.trustedProxies",
    ]);
    expect(refusedPaths(withHttp({ trustedProxies: null }))).toEqual(["http.trustedProxies"]);
    expect(refusedPaths(withHttp({ trustedProxies: [8] }))).toEqual(["http.trustedProxies.0"]);
    expect(refusedPaths(withHttp({ trustedProxy: ["192.0.2.0/24"] }))).toEqual(["http"]);
  });
});
