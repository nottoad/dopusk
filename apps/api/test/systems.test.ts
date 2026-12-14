import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { errorEnvelopeSchema, systemsListResponseSchema } from "@dopusk/contract";
import type { Actor } from "@dopusk/core";
import { type DopuskDatabase, grantAppRolePrivileges, syncTargetSystems } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { sql } from "kysely";
import type { ApiApp } from "../src/index";
import { createTestApp } from "./app";
import { createIdleBoss } from "./boss";
import { blockOutboundNetwork } from "./offline";

blockOutboundNetwork();

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "api-systems-session-secret-32-bytes",
  DOPUSK_OIDC_CLIENT_SECRET: "api-systems-oidc-secret-value",
};

const TEST_YAML = `
env: test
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
systems:
  - code: keycloak
    name: Keycloak
    type: keycloak
    connection:
      baseUrl: https://idp.example.com
      realm: main
    secrets:
      clientSecret: KC_SYSTEMS_TEST_SECRET
  - code: gitlab
    name: GitLab
    type: gitlab
    connection:
      baseUrl: https://git.example.com
    secrets:
      token: GL_SYSTEMS_TEST_SECRET
    mark: 7
  - code: legacy
    name: Legacy
    type: legacy
    connection: {}
notify:
  channels: []
`;

function makeTestConfig(): AppConfig {
  return loadConfig(TEST_ENV, { profile: "api", yaml: TEST_YAML });
}

// 1x1 transparent PNG.
const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

describe("Systems list and favicon (/api/systems)", () => {
  let testDb: TestDatabase;
  let app: ApiApp;
  const clock = new ManualClock("2026-06-20T09:00:00.000Z");
  const user: Actor = {
    kind: "user",
    userId: "systems-user",
    personId: 1,
    login: "systems.user",
    role: "user",
    locale: "ru",
  };

  beforeAll(async () => {
    testDb = await createTestDatabase();
    const db: DopuskDatabase = testDb.appDb;
    await grantAppRolePrivileges(testDb.ownerDb);
    await syncTargetSystems(db, makeTestConfig().systems);
    await sql`
      UPDATE target_system
      SET icon = ${Buffer.from(PNG_BYTES)}, icon_type = 'image/png', icon_at = ${clock.now()}
      WHERE code = 'gitlab'
    `.execute(db);
    app = createTestApp({
      boss: createIdleBoss(),
      config: makeTestConfig(),
      db,
      clock,
      resolveActor: async (request) =>
        request.headers.get("x-test-actor") === "user" ? user : null,
    });
  }, 120_000);

  afterAll(async () => {
    await app?.stop().catch(() => {});
    await testDb?.stop();
  }, 60_000);

  async function call(path: string, headers: Record<string, string> = {}) {
    const res = await app.handle(new Request(`http://localhost${path}`, { headers }));
    return { res, bytes: new Uint8Array(await res.arrayBuffer()) };
  }

  it("returns mark and type for every system and iconAt only for a system with a favicon", async () => {
    const unauthenticated = await call("/api/systems");
    expect(unauthenticated.res.status).toBe(401);
    expect(errorEnvelopeSchema.parse(await new Response(unauthenticated.bytes).json()).code).toBe(
      "unauthenticated",
    );

    const { res, bytes } = await call("/api/systems", { "x-test-actor": "user" });
    expect(res.status).toBe(200);
    const body = systemsListResponseSchema.parse(await new Response(bytes).json());
    expect(body.items.map((item) => [item.code, item.type, item.mark])).toEqual([
      ["gitlab", "gitlab", 7],
      ["keycloak", "keycloak", expect.any(Number)],
      ["legacy", "legacy", expect.any(Number)],
    ]);
    expect(body.items.find((item) => item.code === "gitlab")?.iconAt).toBe(
      "2026-06-20T09:00:00.000Z",
    );
    for (const item of body.items.filter((entry) => entry.code !== "gitlab")) {
      expect(item.iconAt).toBeUndefined();
      expect(Object.keys(item).sort()).toEqual(["code", "mark", "name", "type"]);
    }
    expect(Object.keys(body.items[0] ?? {}).sort()).toEqual([
      "code",
      "iconAt",
      "mark",
      "name",
      "type",
    ]);
    const stored = await sql<{
      code: string;
      connector_type: string;
      mark: number;
    }>`SELECT code, connector_type, mark FROM target_system`.execute(testDb.appDb);
    for (const row of stored.rows) {
      const listed = body.items.find((item) => item.code === row.code);
      expect(listed?.mark).toBe(row.mark);
      expect(listed?.type).toBe(row.connector_type);
    }
  });

  it("returns stored bytes with type and cache headers, 304 on If-None-Match, not_found without a favicon, unauthenticated when not signed in", async () => {
    const etag = '"2026-06-20T09:00:00.000Z"';

    const anonymous = await call("/api/systems/gitlab/icon");
    expect(anonymous.res.status).toBe(401);
    expect(errorEnvelopeSchema.parse(await new Response(anonymous.bytes).json()).code).toBe(
      "unauthenticated",
    );

    const icon = await call("/api/systems/gitlab/icon", { "x-test-actor": "user" });
    expect(icon.res.status).toBe(200);
    expect(icon.bytes).toEqual(PNG_BYTES);
    expect(icon.res.headers.get("content-type")).toBe("image/png");
    expect(icon.res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(icon.res.headers.get("cache-control")).toBe("private, max-age=86400");
    expect(icon.res.headers.get("etag")).toBe(etag);

    for (const ifNoneMatch of [etag, `W/${etag}`, `"other", ${etag}`]) {
      const notModified = await call("/api/systems/gitlab/icon", {
        "x-test-actor": "user",
        "if-none-match": ifNoneMatch,
      });
      expect(notModified.res.status).toBe(304);
      expect(notModified.bytes.byteLength).toBe(0);
      expect(notModified.res.headers.get("etag")).toBe(etag);
      expect(notModified.res.headers.get("cache-control")).toBe("private, max-age=86400");
    }
    const changed = await call("/api/systems/gitlab/icon", {
      "x-test-actor": "user",
      "if-none-match": '"2000-01-01T00:00:00.000Z"',
    });
    expect(changed.res.status).toBe(200);
    expect(changed.bytes).toEqual(PNG_BYTES);

    for (const path of ["/api/systems/keycloak/icon", "/api/systems/nope/icon"]) {
      const missing = await call(path, { "x-test-actor": "user" });
      expect(missing.res.status).toBe(404);
      expect(errorEnvelopeSchema.parse(await new Response(missing.bytes).json()).code).toBe(
        "not_found",
      );
    }
  });
});
