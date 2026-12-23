import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "@dopusk/config";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { extractClientIp } from "../src/http/client-ip";
import { type ApiApp, createApiAuth, createApp } from "../src/index";
import { createIdleBoss } from "./boss";
import { blockOutboundNetwork } from "./offline";

blockOutboundNetwork();

const APP_ORIGIN = "https://dopusk.example.com";
const PROXIES = ["192.0.2.0/24", "198.51.100.0/24"];

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "api-trusted-proxies-test-session-secret",
  DOPUSK_GITHUB_CLIENT_SECRET: "api-trusted-proxies-test-client-secret",
};

// A GitHub provider builds its sign-in address locally, so a sign-in start needs no IdP.
const TEST_YAML = `
env: test
app:
  baseUrl: ${APP_ORIGIN}
auth:
  providers:
    - id: github
      name: GitHub
      type: github
      clientId: github-sign-in-client
      clientSecretEnv: DOPUSK_GITHUB_CLIENT_SECRET
  identitySystem: keycloak
`;

function loadTestConfig(trustedProxies?: readonly string[]) {
  const http = trustedProxies ? `http: ${JSON.stringify({ trustedProxies })}\n` : "";
  return loadConfig(TEST_ENV, { profile: "api", yaml: `${TEST_YAML}${http}`, warn: () => {} });
}

function proxied(headers: Record<string, string> | [string, string][]): Request {
  return new Request(`${APP_ORIGIN}/`, { headers });
}

function clientBehind(
  forwardedFor: string,
  socket: string | undefined,
  trustedProxies: readonly string[] = PROXIES,
): string | undefined {
  return extractClientIp(proxied({ "x-forwarded-for": forwardedFor }), socket, trustedProxies);
}

describe("extractClientIp with http.trustedProxies", () => {
  it("takes the first unlisted address from the right and ignores what the client wrote", () => {
    expect(clientBehind("203.0.113.99, 203.0.113.10, 192.0.2.5", "198.51.100.2")).toBe(
      "203.0.113.10",
    );
  });

  it("reads every X-Forwarded-For header line as one chain", () => {
    const request = proxied([
      ["x-forwarded-for", "203.0.113.99"],
      ["x-forwarded-for", "203.0.113.10, 192.0.2.5"],
    ]);
    expect(extractClientIp(request, "198.51.100.2", PROXIES)).toBe("203.0.113.10");
  });

  it("ignores the proxy headers of a connection from an unlisted address", () => {
    const request = proxied({ "x-forwarded-for": "203.0.113.10", "x-real-ip": "203.0.113.11" });
    expect(extractClientIp(request, "203.0.113.5", PROXIES)).toBe("203.0.113.5");
    // Loopback and private addresses are trusted by default only while the list is empty.
    expect(extractClientIp(request, "127.0.0.1", PROXIES)).toBe("127.0.0.1");
    expect(extractClientIp(request, "fd00::1", PROXIES)).toBe("fd00::1");
  });

  it.each(["bogus", "", "203.0.113.9:443", "[2001:db8::9]"])(
    "stops at the hop %p and never reads to its left",
    (hop) => {
      expect(clientBehind(`203.0.113.10, ${hop}, 192.0.2.2`, "198.51.100.5")).toBe("192.0.2.2");
      const request = proxied({
        "x-forwarded-for": `203.0.113.10, ${hop}`,
        "x-real-ip": "203.0.113.11",
      });
      expect(extractClientIp(request, "198.51.100.5", PROXIES)).toBe("198.51.100.5");
    },
  );

  it("treats an empty X-Forwarded-For as a broken one", () => {
    const request = proxied({ "x-forwarded-for": "", "x-real-ip": "203.0.113.11" });
    expect(extractClientIp(request, "198.51.100.5", PROXIES)).toBe("198.51.100.5");
  });

  it("takes the leftmost address when every entry is listed", () => {
    expect(clientBehind("192.0.2.3, 192.0.2.2", "198.51.100.5")).toBe("192.0.2.3");
  });

  it("reads X-Real-IP only without X-Forwarded-For", () => {
    const realIp = proxied({ "x-real-ip": "203.0.113.11" });
    expect(extractClientIp(realIp, "198.51.100.5", PROXIES)).toBe("203.0.113.11");
    const broken = proxied({ "x-real-ip": "bogus" });
    expect(extractClientIp(broken, "198.51.100.5", PROXIES)).toBe("198.51.100.5");
    expect(extractClientIp(proxied({}), "198.51.100.5", PROXIES)).toBe("198.51.100.5");
  });

  it("reads the proxy headers when the connection address is unknown", () => {
    const chain = "203.0.113.99, 203.0.113.10, 192.0.2.2";
    expect(clientBehind(chain, undefined)).toBe("203.0.113.10");
    expect(clientBehind("203.0.113.10", "not-an-address")).toBe("203.0.113.10");
  });

  it("compares IPv4-mapped addresses as IPv4", () => {
    expect(clientBehind("203.0.113.10, ::ffff:192.0.2.2", "::ffff:198.51.100.3")).toBe(
      "203.0.113.10",
    );
    // The hexadecimal spelling of ::ffff:192.0.2.1.
    expect(clientBehind("::ffff:203.0.113.10", "::ffff:c000:201")).toBe("203.0.113.10");
    expect(clientBehind("203.0.113.10", "192.0.2.3", ["::ffff:192.0.2.0/120"])).toBe(
      "203.0.113.10",
    );
  });

  it.each([
    ["192.0.2.10", "192.0.2.10", "192.0.2.11"],
    ["192.0.2.10/32", "192.0.2.10", "192.0.2.9"],
    ["192.0.2.10/31", "192.0.2.11", "192.0.2.12"],
    ["192.0.2.128/25", "192.0.2.128", "192.0.2.127"],
    ["192.0.2.0/25", "192.0.2.127", "192.0.2.128"],
    ["192.0.2.77/24", "192.0.2.0", "198.51.100.0"],
    ["192.0.2.1/1", "203.0.113.1", "127.0.0.1"],
    ["0.0.0.0/0", "203.0.113.201", "2001:db8::1"],
    ["::/0", "2001:db8::1", "203.0.113.201"],
    ["::/0", "fe80::1", "::ffff:203.0.113.201"],
    ["::ffff:192.0.2.0/120", "192.0.2.1", "198.51.100.1"],
    // Shorter than /96, the mapped form is an ordinary IPv6 range and names no IPv4 peer.
    ["::ffff:192.0.2.0/64", "::1", "192.0.2.1"],
    ["fd00::/8", "fdff:ffff::1", "fe00::1"],
    ["fd00::/8", "fd00::1", "fcff:ffff::1"],
    ["2001:db8::1/128", "2001:DB8:0::1", "2001:db8::2"],
    ["2001:db8::/127", "2001:db8::1", "2001:db8::2"],
    ["2001:db8::/64", "2001:db8::ffff:ffff:ffff:ffff", "2001:db8:0:1::"],
    ["2001:db8::/1", "7fff::1", "8000::1"],
  ])("%s lists %s and not %s", (entry, listed, unlisted) => {
    // The header counts exactly when the connection comes from a listed address.
    expect(clientBehind("203.0.113.200", listed, [entry])).toBe("203.0.113.200");
    expect(clientBehind("203.0.113.200", unlisted, [entry])).not.toBe("203.0.113.200");
  });

  // The configuration refuses these; the matcher must not read one as a range if it ever meets it.
  it.each([
    "192.0.2.0/24.5",
    "192.0.2.0/NaN",
    "192.0.2.0/1e-7",
    "192.0.2.0/1e-100",
    "192.0.2.0/",
    "192.0.2.0/08",
    "192.0.2.0/-1",
    "192.0.2.0/33",
    "192.0.2.0/24/24",
    "2001:db8::/0.5",
    "2001:db8::/64.5",
    "2001:db8::/127.999",
    "2001:db8::/1e-7",
    "2001:db8::/1e-100",
    "2001:db8::/5e-324",
    "2001:db8::/NaN",
    "2001:db8::/",
    "2001:db8::/129",
  ])("lists nothing for the malformed range %p", (entry) => {
    const entries = [entry, "203.0.113.5"];
    for (const socket of ["192.0.2.0", "198.51.100.9", "2001:db8::", "2001:db9::1"]) {
      expect(clientBehind("203.0.113.200", socket, entries)).toBe(socket);
    }
    expect(clientBehind("203.0.113.200", "203.0.113.5", entries)).toBe("203.0.113.200");
  });

  // A zone id is local to the sender's host, so a header value carrying one is not a bare address.
  it.each([
    "2001:db8:1::1%eth0",
    "2001:db8:1::1%1",
    "2001:db8:1::1%25eth0",
    "2001:db8:2::1%eth0",
    "::ffff:192.0.2.9%eth0",
  ])("takes the zoned header value %p for a broken one", (value) => {
    const proxies = ["2001:db8:2::/64"];
    const socket = "2001:db8:2::9";
    expect(clientBehind(`203.0.113.10, ${value}, 2001:db8:2::5`, socket, proxies)).toBe(
      "2001:db8:2::5",
    );
    const rightmost = proxied({
      "x-forwarded-for": `203.0.113.10, ${value}`,
      "x-real-ip": "203.0.113.11",
    });
    expect(extractClientIp(rightmost, socket, proxies)).toBe(socket);
    expect(extractClientIp(proxied({ "x-real-ip": value }), socket, proxies)).toBe(socket);
  });

  it("drops the zone of the connection address, and of a header while the list is empty", () => {
    const proxies = ["2001:db8:2::/64"];
    expect(extractClientIp(proxied({}), "2001:db8:1::1%eth0", proxies)).toBe("2001:db8:1::1");
    expect(clientBehind("203.0.113.10", "2001:db8:2::1%eth0", proxies)).toBe("203.0.113.10");
    expect(clientBehind("2001:db8:1::1%eth0", "127.0.0.1", [])).toBe("2001:db8:1::1");
    const realIp = proxied({ "x-real-ip": "2001:db8:1::1%eth0" });
    expect(extractClientIp(realIp, "127.0.0.1", [])).toBe("2001:db8:1::1");
  });

  it("keeps the rightmost-entry behaviour when the setting is absent", () => {
    const { trustedProxies } = loadTestConfig().http;
    const chain = "203.0.113.99, 203.0.113.10, 192.0.2.5";
    expect(clientBehind(chain, "127.0.0.1", trustedProxies)).toBe("192.0.2.5");
    expect(clientBehind(chain, "198.51.100.2", trustedProxies)).toBe("198.51.100.2");
    const broken = proxied({ "x-forwarded-for": "bogus", "x-real-ip": "203.0.113.11" });
    expect(extractClientIp(broken, "127.0.0.1", trustedProxies)).toBe("203.0.113.11");
  });
});

describe("createApp behind a chain of trusted proxies", () => {
  let testDb: TestDatabase;
  let app: ApiApp;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    const db = testDb.appDb;
    await db.insertInto("setting").values({ key: "agentsEnabled", value: "true" }).execute();
    const config = loadTestConfig(PROXIES);
    // Near wall time: Better Auth compares its own expiry columns with real time.
    const clock = new ManualClock(new Date());
    const auth = createApiAuth({ config, db, clock });
    // The library turns its limit on only in production; the long window outlasts a slow runner.
    const { rateLimit } = await auth.$context;
    rateLimit.enabled = true;
    rateLimit.customRules = {
      "/sign-in/social": (_request, { max }) => ({ window: 600, max }),
    };
    app = createApp({
      config,
      db,
      clock,
      auth,
      boss: createIdleBoss(),
      staticDir: join(tmpdir(), "dopusk-nonexistent-dist"),
      loginLinkRateLimit: { maxAttempts: 2, windowMs: 60_000 },
    });
  }, 120_000);

  afterAll(async () => {
    await app?.stop();
    await testDb?.stop();
  }, 60_000);

  // Every request reaches api from one proxy and names another one behind it.
  function post(path: string, body: unknown, forwardedFor: string) {
    return app.handle(
      new Request(`${APP_ORIGIN}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(path === "/mcp" ? {} : { origin: APP_ORIGIN }),
          "x-forwarded-for": forwardedFor,
        },
        body: JSON.stringify(body),
      }),
      { requestIP: () => ({ address: "198.51.100.5" }) },
    );
  }

  async function statuses(times: number, send: (attempt: number) => Promise<Response>) {
    const seen: number[] = [];
    for (let attempt = 0; attempt < times; attempt += 1) seen.push((await send(attempt)).status);
    return seen;
  }

  it("counts the Better Auth sign-in limit per client", async () => {
    const signIn = (chain: string) =>
      post("/api/auth/sign-in/social", { provider: "github", callbackURL: "/" }, chain);

    // A new forged entry on the left does not buy a new bucket.
    const first = await statuses(4, (i) => signIn(`198.51.100.${i}, 203.0.113.1, 192.0.2.2`));

    expect(first).toEqual([200, 200, 200, 429]);
    expect((await signIn("203.0.113.2, 192.0.2.2")).status).toBe(200);
  });

  it("counts the sign-in link limit per client", async () => {
    const redeem = (chain: string) =>
      post("/api/auth/login-link", { token: "not-a-valid-token" }, chain);

    expect(await statuses(3, () => redeem("203.0.113.3, 192.0.2.2"))).toEqual([401, 401, 429]);
    expect((await redeem("203.0.113.4, 192.0.2.2")).status).toBe(401);
  });

  it("counts failed MCP Bearer attempts per client", async () => {
    const call = (chain: string) =>
      post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" }, chain);

    const first = await statuses(11, () => call("203.0.113.5, 192.0.2.2"));

    expect(first).toEqual([...Array<number>(10).fill(401), 429]);
    expect((await call("203.0.113.6, 192.0.2.2")).status).toBe(401);
  });
});
