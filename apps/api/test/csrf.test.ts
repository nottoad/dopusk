import { describe, expect, it } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { errorEnvelopeSchema as publishedEnvelopeSchema } from "@dopusk/contract";
import type { Actor } from "@dopusk/core";
import { createKysely, createServicePool, type DopuskDatabase } from "@dopusk/db";
import { errorEnvelopeSchema } from "../src/index";
import { createTestApp } from "./app";
import { createIdleBoss } from "./boss";
import { blockOutboundNetwork } from "./offline";

blockOutboundNetwork();

const APP_ORIGIN = "https://dopusk.example.com";

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: `${APP_ORIGIN}/`,
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "test-session-secret-value",
  DOPUSK_OIDC_CLIENT_SECRET: "test-oidc-secret-value",
};

function makeTestConfig(): AppConfig {
  return loadConfig(TEST_ENV, {
    profile: "api",
    yaml: "auth: { providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }] }",
  });
}

function createFakeDb(): DopuskDatabase {
  const pool = createServicePool({
    connectionString: "postgres://user:pass@127.0.0.1:1/dopusk",
    connectionTimeoutMillis: 200,
  });
  pool.on("error", () => {});
  return createKysely(pool);
}

const admin: Actor = {
  kind: "user",
  userId: "user-1",
  personId: 1,
  login: "csrf-admin",
  role: "admin",
  locale: "en",
};

describe("cross-origin unsafe requests to /api are refused", () => {
  async function send(
    method: string,
    path: string,
    headers: Record<string, string>,
    body?: string,
  ): Promise<Response> {
    const fakeDb = createFakeDb();
    const app = createTestApp({
      boss: createIdleBoss(),
      config: makeTestConfig(),
      db: fakeDb,
      resolveActor: async () => admin,
      staticDir: join(tmpdir(), "dopusk-nonexistent-dist"),
    });
    try {
      return await app.handle(
        new Request(`http://localhost${path}`, {
          method,
          headers,
          ...(body === undefined ? {} : { body }),
        }),
      );
    } finally {
      await fakeDb.destroy();
    }
  }

  const FORM = { "content-type": "application/x-www-form-urlencoded" };

  const REFUSED: [string, string, string, Record<string, string>][] = [
    [
      "POST with a foreign Origin",
      "POST",
      "/api/grants/1/revoke",
      { origin: "https://evil.example.org" },
    ],
    [
      "POST from a sibling subdomain",
      "POST",
      "/api/admin/users/2/grant-admin",
      { origin: "https://wiki.example.com", "sec-fetch-site": "same-site" },
    ],
    [
      "POST labelled cross-site",
      "POST",
      "/api/grants/1/revoke",
      { origin: APP_ORIGIN, "sec-fetch-site": "cross-site" },
    ],
    ["POST with the opaque Origin", "POST", "/api/grants/1/revoke", { origin: "null" }],
    [
      "DELETE with a foreign Origin",
      "DELETE",
      "/api/admin/entitlements/1",
      { origin: "https://evil.example.org" },
    ],
    ["PATCH with a foreign Origin", "PATCH", "/api/me", { origin: "https://evil.example.org" }],
  ];

  for (const [name, method, path, headers] of REFUSED) {
    it(`refuses ${name}`, async () => {
      const response = await send(method, path, { ...FORM, ...headers }, "comment=x");
      expect(response.status).toBe(403);
      const envelope = publishedEnvelopeSchema.parse(await response.json());
      expect(envelope.code).toBe("forbidden");
      expect(envelope.details?.reason).toBe("cross_origin_request");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    });
  }

  it("refuses a CORS preflight with the same reason", async () => {
    const response = await send("OPTIONS", "/api/grants/1/revoke", {
      origin: "https://evil.example.org",
      "access-control-request-method": "POST",
    });
    expect(response.status).toBe(403);
    const envelope = publishedEnvelopeSchema.parse(await response.json());
    expect(envelope.code).toBe("forbidden");
    expect(envelope.details?.reason).toBe("cross_origin_request");
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
  });

  // An unknown path answers not_found only when the request got past the guard.
  const ALLOWED: [string, string, Record<string, string>][] = [
    ["the application Origin", "POST", { origin: APP_ORIGIN }],
    ["Sec-Fetch-Site same-origin", "POST", { "sec-fetch-site": "same-origin", origin: APP_ORIGIN }],
    ["no Origin and no Sec-Fetch-Site (not a browser)", "POST", {}],
    ["a safe method and a foreign Origin", "GET", { origin: "https://evil.example.org" }],
  ];

  for (const [name, method, headers] of ALLOWED) {
    it(`lets through ${name}`, async () => {
      const response = await send(method, "/api/does-not-exist", headers);
      expect(response.status).toBe(404);
      expect(errorEnvelopeSchema.parse(await response.json()).code).toBe("not_found");
    });
  }
});
