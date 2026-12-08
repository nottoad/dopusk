import { describe, expect, it } from "bun:test";
import {
  isHostAllowedByPanelSystems,
  normalizePanelSystemHost,
  panelSystemsConfigSchema,
  parsePanelSystemHostPattern,
} from "../src/panel-systems";

const ENABLED = { enabled: true, secretsDir: "/run/dopusk/panel-secrets" };

function issuePaths(input: unknown): string[] {
  const result = panelSystemsConfigSchema.safeParse(input);
  return result.success ? [] : result.error.issues.map((issue) => issue.path.join("."));
}

describe("panelSystems config schema", () => {
  it("is disabled by default and asks for the secrets directory and allowed hosts to be enabled", () => {
    expect(panelSystemsConfigSchema.parse({})).toEqual({
      enabled: false,
      secretsDir: undefined,
      allowedHosts: [],
    });
    expect(panelSystemsConfigSchema.safeParse({ enabled: true }).success).toBe(false);
    expect(
      panelSystemsConfigSchema.parse({ ...ENABLED, allowedHosts: ["example.com"] }).enabled,
    ).toBe(true);
    expect(issuePaths({ enabled: true, secretsDir: "/run/secrets" })).toEqual(["allowedHosts"]);
    expect(issuePaths({ enabled: true, allowedHosts: ["example.com"] })).toEqual(["secretsDir"]);
    expect(issuePaths({ ...ENABLED, allowedHosts: [] })).toEqual(["allowedHosts"]);
  });

  it("accepts only an absolute secrets directory and no unknown keys", () => {
    expect(
      issuePaths({ ...ENABLED, secretsDir: "panel-secrets", allowedHosts: ["example.com"] }),
    ).toEqual(["secretsDir"]);
    expect(
      panelSystemsConfigSchema.safeParse({
        ...ENABLED,
        allowedHosts: ["example.com"],
        extra: true,
      }).success,
    ).toBe(false);
  });

  it("canonicalizes allowed hosts and refuses duplicates", () => {
    expect(
      panelSystemsConfigSchema.parse({
        ...ENABLED,
        allowedHosts: ["GitLab.Example.COM.", "*.Example.com", "xn--e1afmkfd.xn--p1ai"],
      }).allowedHosts,
    ).toEqual(["gitlab.example.com", "*.example.com", "xn--e1afmkfd.xn--p1ai"]);
    expect(issuePaths({ ...ENABLED, allowedHosts: ["example.com", "EXAMPLE.com."] })).toEqual([
      "allowedHosts.1",
    ]);
  });

  it.each([
    "127.0.0.1",
    "*.192.0.2.1",
    "[::1]",
    "*.com",
    "localhost",
    "*.localhost",
    "https://example.com",
    "example.com:443",
    "*example.com",
    "example.com/path",
    "a..example.com",
    "-gitlab.example.com",
    "gitlab_.example.com",
    "user@example.com",
    "  gitlab.example.com",
    "gitlab.example.com/x y",
    "com",
  ])("refuses the allowed host pattern %j", (pattern) => {
    expect(parsePanelSystemHostPattern(pattern)).toBeNull();
    expect(
      panelSystemsConfigSchema.safeParse({ ...ENABLED, allowedHosts: [pattern] }).success,
    ).toBe(false);
  });
});

describe("isHostAllowedByPanelSystems", () => {
  it("matches an exact host ignoring case, trailing dot, port and path", () => {
    const allowed = ["gitlab.example.com"];
    expect(isHostAllowedByPanelSystems("https://gitlab.example.com", allowed)).toBe(true);
    expect(isHostAllowedByPanelSystems("HTTPS://GitLab.Example.COM/x", allowed)).toBe(true);
    expect(isHostAllowedByPanelSystems("https://gitlab.example.com/a?b#c", allowed)).toBe(true);
    expect(isHostAllowedByPanelSystems("https://GitLab.Example.COM.", allowed)).toBe(true);
    expect(isHostAllowedByPanelSystems("https://gitlab.example.com:8443/api/v4", allowed)).toBe(
      true,
    );
    expect(isHostAllowedByPanelSystems("gitlab.example.com", allowed)).toBe(true);
    expect(isHostAllowedByPanelSystems("https://other.example.com", allowed)).toBe(false);
    expect(isHostAllowedByPanelSystems("https://team.gitlab.example.com", allowed)).toBe(false);
    expect(normalizePanelSystemHost("https://GitLab.Example.COM.:8443/x")).toBe(
      "gitlab.example.com",
    );
  });

  it("matches a wildcard suffix only at a label boundary", () => {
    const allowed = ["*.example.com"];
    expect(isHostAllowedByPanelSystems("https://gitlab.example.com", allowed)).toBe(true);
    expect(isHostAllowedByPanelSystems("https://team.gitlab.example.com", allowed)).toBe(true);
    expect(isHostAllowedByPanelSystems("https://example.com", allowed)).toBe(false);
    expect(isHostAllowedByPanelSystems("https://notexample.com", allowed)).toBe(false);
    expect(isHostAllowedByPanelSystems("https://example.com.evil.test", allowed)).toBe(false);
  });

  it("compares international names in their ASCII form", () => {
    expect(isHostAllowedByPanelSystems("https://пример.рф", ["xn--e1afmkfd.xn--p1ai"])).toBe(true);
    expect(isHostAllowedByPanelSystems("https://team.xn--e1afmkfd.xn--p1ai", ["*.пример.рф"])).toBe(
      true,
    );
    expect(parsePanelSystemHostPattern("*.рф")).toBeNull();
  });

  it("fails closed on an empty or unusable allowlist", () => {
    expect(isHostAllowedByPanelSystems("https://gitlab.example.com", [])).toBe(false);
    expect(isHostAllowedByPanelSystems("gitlab.example.com", [])).toBe(false);
    expect(isHostAllowedByPanelSystems("https://gitlab.example.com", ["*"])).toBe(false);
    expect(isHostAllowedByPanelSystems("https://gitlab.example.com", ["127.0.0.1"])).toBe(false);
  });

  it.each([
    "http://gitlab.example.com",
    "ftp://gitlab.example.com",
    "https://user@example.com",
    "https://user:password@example.com",
  ])("refuses the non-HTTPS or credentialed address %j even when its host is allowed", (value) => {
    expect(isHostAllowedByPanelSystems(value, ["example.com", "gitlab.example.com"])).toBe(false);
    expect(isHostAllowedByPanelSystems("https://example.com", ["example.com"])).toBe(true);
  });

  it.each([
    "https://127.0.0.1",
    "https://127.1",
    "https://0x7f.1",
    "https://2130706433",
    "https://0177.0.0.1",
    "https://0.0.0.0",
    "https://192.0.2.10",
    "https://198.51.100.20",
    "https://203.0.113.30",
    "https://[::1]",
    "https://[fe80::1]",
    "https://[fd00:ec2::254]",
    "https://[::ffff:127.0.0.1]",
    "https://localhost",
    "https://localhost:8443",
    "https://gitlab.localhost",
    "https://metadata",
    "localhost",
    "0x7f.1",
  ])("refuses the IP literal or loopback name %j", (value) => {
    expect(isHostAllowedByPanelSystems(value, ["0x7f.1", "gitlab.localhost", "example.com"])).toBe(
      false,
    );
    expect(normalizePanelSystemHost(value)).toBeNull();
  });

  it.each([
    "",
    "https://",
    "https://gitlab.example.com:port",
    "https://gitlab example.com",
    "https://gitlab..example.com",
    "https://-gitlab.example.com",
    "https://gitlab_.example.com",
    "gitlab.example.com:443",
    "gitlab.example.com/api",
    "user@example.com",
    `https://gitlab.example.com/\0`,
  ])("refuses the malformed address %j", (value) => {
    expect(isHostAllowedByPanelSystems(value, ["gitlab.example.com", "*.example.com"])).toBe(false);
    expect(normalizePanelSystemHost(value)).toBeNull();
  });

  it.each([
    "https://0x7f.0.0.1..",
    "https://0x7f.1..",
    "0x7f.0.0.1..",
    "https://gitlab.example.com..",
    "gitlab.example.com..",
    "https://gitlab.1..",
    "https://@example.com",
    "https://:@example.com",
    "https://gitlab.example.com\\@evil.com",
    "https:///gitlab.example.com",
    "https://gitlab.example.com\\x",
  ])("refuses the address %j that the URL parser would normalize away", (value) => {
    const allowed = ["gitlab.example.com", "example.com"];
    expect(isHostAllowedByPanelSystems(value, allowed)).toBe(false);
    expect(normalizePanelSystemHost(value)).toBeNull();
  });

  it("refuses allowed host patterns that hide an IP literal or an empty label behind two dots", () => {
    for (const pattern of ["0x7f.0.0.1..", "*.0.0.1..", "gitlab.example.com.."]) {
      expect(parsePanelSystemHostPattern(pattern)).toBeNull();
    }
    expect(parsePanelSystemHostPattern("gitlab.example.com.")).toBe("gitlab.example.com");
  });
});
