import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type AppConfig, DB_APP_ROLE, loadConfig } from "@dopusk/config";
import { type Actor, AppError, type ListPage } from "@dopusk/core";
import { createKysely, createServicePool, type DopuskDatabase, migrateDatabase } from "@dopusk/db";
import { ManualClock, type StartedPostgres, startPostgres } from "@dopusk/testing";
import { sql } from "kysely";
import { z } from "zod";
import {
  createListQuerySchema,
  createListResponseSchema,
  errorEnvelopeSchema,
  listQuerySchema,
} from "../src/index";
import { createTestApp } from "./app";
import { createIdleBoss } from "./boss";
import { blockOutboundNetwork } from "./offline";

blockOutboundNetwork();

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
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

const tempDirs: string[] = [];

function createStaticFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "dopusk-api-static-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "assets"), { recursive: true });
  writeFileSync(join(dir, "index.html"), "<!doctype html><html><body>dopusk-spa</body></html>");
  writeFileSync(join(dir, "assets", "main.js"), "console.log('ok');\n");
  writeFileSync(
    join(dir, "favicon.ico"),
    Buffer.from([0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x01, 0x01, 0x00, 0x00]),
  );
  const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  writeFileSync(join(dir, "app-icon-32.png"), pngHeader);
  writeFileSync(join(dir, "apple-touch-icon.png"), pngHeader);
  const svgIcon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"></svg>\n';
  writeFileSync(join(dir, "favicon.svg"), svgIcon);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("API scaffold", () => {
  describe("readiness and health probes against PostgreSQL", () => {
    let pg: StartedPostgres;
    let ownerDb: DopuskDatabase;
    let appDb: DopuskDatabase;

    beforeAll(async () => {
      pg = await startPostgres();
      const ownerPool = createServicePool({
        connectionString: pg.url,
        connectionTimeoutMillis: 2000,
      });
      ownerPool.on("error", () => {});
      ownerDb = createKysely(ownerPool);

      const appRoleCredential = "dopusk_test_api_app";
      await sql
        .raw(`CREATE ROLE "${DB_APP_ROLE}" LOGIN PASSWORD '${appRoleCredential}'`)
        .execute(ownerDb);
      const appUrl = new URL(pg.url);
      appUrl.username = DB_APP_ROLE;
      appUrl.password = appRoleCredential;
      const appPool = createServicePool({
        connectionString: appUrl.toString(),
        connectionTimeoutMillis: 2000,
      });
      appPool.on("error", () => {});
      appDb = createKysely(appPool);
    }, 120_000);

    afterAll(async () => {
      await appDb?.destroy().catch(() => {});
      await ownerDb?.destroy().catch(() => {});
      await pg?.stop();
    }, 60_000);

    it("returns 200 on /healthz and transitions /readyz from 503 (unmigrated) to 200 (migrated) to 503 (missing migration and unreachable) under the app role", async () => {
      const app = createTestApp({
        boss: createIdleBoss(),
        config: makeTestConfig(),
        db: appDb,
        clock: new ManualClock("2026-06-01T10:00:00.000Z"),
        staticDir: join(tmpdir(), "dopusk-nonexistent-dist"),
      });

      const healthRes = await app.handle(new Request("http://localhost/healthz"));
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toEqual({ status: "ok" });
      expect(healthRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(healthRes.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
      expect(healthRes.headers.get("content-security-policy")).toContain("default-src 'self'");

      const unmigratedReady = await app.handle(new Request("http://localhost/readyz"));
      expect(unmigratedReady.status).toBe(503);
      expect(await unmigratedReady.json()).toEqual({ status: "not_ready" });

      await migrateDatabase(ownerDb, []);

      const migratedReady = await app.handle(new Request("http://localhost/readyz"));
      expect(migratedReady.status).toBe(200);
      expect(await migratedReady.json()).toEqual({ status: "ready" });

      await sql`DELETE FROM kysely_migration WHERE name = '003_app_role_grants'`.execute(ownerDb);
      const partialMigrationReady = await app.handle(new Request("http://localhost/readyz"));
      expect(partialMigrationReady.status).toBe(503);
      expect(await partialMigrationReady.json()).toEqual({ status: "not_ready" });

      await appDb.destroy();
      const downReady = await app.handle(new Request("http://localhost/readyz"));
      expect(downReady.status).toBe(503);
      expect(await downReady.json()).toEqual({ status: "not_ready" });
    }, 60_000);
  });

  it("wraps unhandled exceptions and domain errors in the closed error envelope without leaking stack or SQL", async () => {
    const logged: string[] = [];
    const fakeDb = createFakeDb();
    const listItemSchema = z.object({ id: z.number() });
    const filteredListQuery = createListQuerySchema({
      filters: { status: z.enum(["active", "disabled"]).optional() },
    });

    const testActor: Actor = {
      kind: "user",
      userId: "user-1",
      personId: 1,
      login: "api-probe",
      role: "user",
      locale: "ru",
    };

    const app = createTestApp({
      boss: createIdleBoss(),
      config: makeTestConfig(),
      db: fakeDb,
      resolveActor: async () => testActor,
      staticDir: createStaticFixture(),
      logger: {
        error: (msg) => logged.push(msg),
      },
      mountApi: (api) =>
        api
          .get("/boom", () => {
            throw new Error("SELECT * FROM auth_user WHERE password = 'leak'");
          })
          .get("/boom-app", () => {
            throw new AppError("internal", "DROP TABLE person", { sql: "SELECT 1" });
          })
          .get("/forbidden", () => {
            throw new AppError("forbidden", "Cannot approve own request", {
              reason: "own_request",
            });
          })
          .get("/conflict", () => {
            throw new AppError("conflict", "Revision mismatch", {
              reason: "stale_revision",
            });
          })
          .get("/unauth", () => {
            throw new AppError("unauthenticated", "Sign in blocked", {
              reason: "sign_in_blocked",
            });
          })
          .get(
            "/items",
            ({ query }) => {
              const actor: Actor = { kind: "system", login: "api-probe" };
              void actor;
              const page: ListPage<{ id: number }> = {
                items: [{ id: query.limit }],
                nextCursor: query.cursor ?? null,
              };
              return page;
            },
            {
              query: listQuerySchema,
              response: createListResponseSchema(listItemSchema),
            },
          )
          .get("/filtered", ({ query }) => query, {
            query: filteredListQuery,
          })
          .post("/echo", ({ body }) => body, {
            body: z.object({ name: z.string().min(1) }),
          }),
    });

    try {
      const boomRes = await app.handle(new Request("http://localhost/api/boom"));
      expect(boomRes.status).toBe(500);
      const boomText = await boomRes.text();
      expect(boomText).not.toContain("SELECT");
      expect(boomText).not.toContain("auth_user");
      expect(boomText).not.toContain("api.test.ts");
      const boomJson = errorEnvelopeSchema.parse(JSON.parse(boomText));
      expect(boomJson).toEqual({ code: "internal", message: "Internal server error" });
      expect(boomRes.headers.get("x-content-type-options")).toBe("nosniff");

      const boomAppRes = await app.handle(new Request("http://localhost/api/boom-app"));
      expect(boomAppRes.status).toBe(500);
      expect(await boomAppRes.json()).toEqual({
        code: "internal",
        message: "Internal server error",
      });
      expect(logged.length).toBeGreaterThanOrEqual(2);

      const forbiddenRes = await app.handle(new Request("http://localhost/api/forbidden"));
      expect(forbiddenRes.status).toBe(403);
      expect(errorEnvelopeSchema.parse(await forbiddenRes.json())).toEqual({
        code: "forbidden",
        message: "Cannot approve own request",
        details: { reason: "own_request" },
      });

      const conflictRes = await app.handle(new Request("http://localhost/api/conflict"));
      expect(conflictRes.status).toBe(409);
      expect(errorEnvelopeSchema.parse(await conflictRes.json())).toEqual({
        code: "conflict",
        message: "Revision mismatch",
        details: { reason: "stale_revision" },
      });

      const unauthRes = await app.handle(new Request("http://localhost/api/unauth"));
      expect(unauthRes.status).toBe(401);
      expect(errorEnvelopeSchema.parse(await unauthRes.json())).toEqual({
        code: "unauthenticated",
        message: "Sign in blocked",
        details: { reason: "sign_in_blocked" },
      });

      const defaultListRes = await app.handle(
        new Request("http://localhost/api/items?limit=&cursor="),
      );
      expect(defaultListRes.status).toBe(200);
      expect(await defaultListRes.json()).toEqual({ items: [{ id: 50 }], nextCursor: null });

      const customListRes = await app.handle(
        new Request("http://localhost/api/items?limit=15&cursor=next-2"),
      );
      expect(customListRes.status).toBe(200);
      expect(await customListRes.json()).toEqual({ items: [{ id: 15 }], nextCursor: "next-2" });

      const filteredRes = await app.handle(
        new Request("http://localhost/api/filtered?status=active"),
      );
      expect(filteredRes.status).toBe(200);
      expect(await filteredRes.json()).toEqual({
        limit: 50,
        status: "active",
      });

      const badLimitRes = await app.handle(new Request("http://localhost/api/items?limit=101"));
      expect(badLimitRes.status).toBe(422);
      const badLimitJson = errorEnvelopeSchema.parse(await badLimitRes.json());
      expect(badLimitJson.code).toBe("validation");
      expect(badLimitJson.details).toEqual({
        issues: [{ path: "limit", message: expect.any(String) }],
      });

      const badJsonRes = await app.handle(
        new Request("http://localhost/api/echo", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{not-json",
        }),
      );
      expect(badJsonRes.status).toBe(400);
      expect(errorEnvelopeSchema.parse(await badJsonRes.json()).code).toBe("validation");
    } finally {
      await fakeDb.destroy();
    }
  });

  it("returns not_found for unknown /api paths, serves static files and index.html fallback outside /api, and denies CORS by default", async () => {
    const fakeDb = createFakeDb();
    const staticDir = createStaticFixture();
    const testActor: Actor = {
      kind: "user",
      userId: "user-1",
      personId: 1,
      login: "api-probe",
      role: "user",
      locale: "ru",
    };
    const app = createTestApp({
      boss: createIdleBoss(),
      config: makeTestConfig(),
      db: fakeDb,
      resolveActor: async () => testActor,
      staticDir,
    });

    try {
      const apiMissing = await app.handle(
        new Request("http://localhost/api/does-not-exist", {
          headers: { origin: "https://evil.example.org" },
        }),
      );
      expect(apiMissing.status).toBe(404);
      expect(errorEnvelopeSchema.parse(await apiMissing.json())).toEqual({
        code: "not_found",
        message: "Not found",
      });
      expect(apiMissing.headers.get("access-control-allow-origin")).toBeNull();
      expect(apiMissing.headers.get("x-content-type-options")).toBe("nosniff");

      const apiRoot = await app.handle(new Request("http://localhost/api"));
      expect(apiRoot.status).toBe(404);
      expect(errorEnvelopeSchema.parse(await apiRoot.json()).code).toBe("not_found");

      const preflight = await app.handle(
        new Request("http://localhost/api/items", {
          method: "OPTIONS",
          headers: {
            origin: "https://evil.example.org",
            "access-control-request-method": "POST",
          },
        }),
      );
      expect(preflight.status).toBe(403);
      expect(preflight.headers.get("access-control-allow-origin")).toBeNull();
      expect(preflight.headers.get("access-control-allow-methods")).toBeNull();
      expect(preflight.headers.get("x-content-type-options")).toBe("nosniff");
      expect(errorEnvelopeSchema.parse(await preflight.json()).code).toBe("forbidden");

      const nonCorsOptions = await app.handle(
        new Request("http://localhost/api/items", { method: "OPTIONS" }),
      );
      expect(nonCorsOptions.status).toBe(404);
      expect(errorEnvelopeSchema.parse(await nonCorsOptions.json()).code).toBe("not_found");

      const assetRes = await app.handle(new Request("http://localhost/assets/main.js"));
      expect(assetRes.status).toBe(200);
      expect(await assetRes.text()).toContain("console.log('ok')");
      expect(assetRes.headers.get("x-content-type-options")).toBe("nosniff");

      for (const [iconPath, expectedContentType] of [
        ["/favicon.ico", "image/x-icon"],
        ["/app-icon-32.png", "image/png"],
        ["/favicon.svg", "image/svg+xml"],
        ["/apple-touch-icon.png", "image/png"],
      ] as const) {
        const iconRes = await app.handle(new Request(`http://localhost${iconPath}`));
        expect(iconRes.status).toBe(200);
        const contentType = iconRes.headers.get("content-type");
        expect(contentType).toContain(expectedContentType);
        expect(contentType).not.toContain("text/html");
        expect(iconRes.headers.get("x-content-type-options")).toBe("nosniff");
        const bytes = new Uint8Array(await iconRes.arrayBuffer());
        expect(bytes.byteLength).toBeGreaterThan(0);
        expect(new TextDecoder().decode(bytes)).not.toContain("dopusk-spa");
      }

      const spaRoot = await app.handle(new Request("http://localhost/"));
      expect(spaRoot.status).toBe(200);
      expect(await spaRoot.text()).toContain("dopusk-spa");
      expect(spaRoot.headers.get("content-security-policy")).toContain("default-src 'self'");

      const spaUnknown = await app.handle(new Request("http://localhost/requests/42"));
      expect(spaUnknown.status).toBe(200);
      expect(spaUnknown.headers.get("content-type")).toContain("text/html");
      expect(await spaUnknown.text()).toContain("dopusk-spa");
      expect(spaUnknown.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    } finally {
      await fakeDb.destroy();
    }
  });

  it("exits cleanly on SIGTERM after serving static files", async () => {
    const staticDir = createStaticFixture();
    const apiMain = resolve(import.meta.dir, "../src/main.ts");
    const proc = Bun.spawn(
      [
        "/usr/bin/env",
        "NODE_ENV=production",
        ...Object.entries(TEST_ENV).map(([key, value]) => `${key}=${value}`),
        `DOPUSK_CONFIG=${resolve(import.meta.dir, "../../../config.example.yaml")}`,
        "DOPUSK_DATABASE_URL=postgres://user:pass@127.0.0.1:1/dopusk",
        "DOPUSK_HOST=127.0.0.1",
        "DOPUSK_PORT=0",
        "DOPUSK_METRICS_PORT=0",
        `DOPUSK_STATIC_DIR=${staticDir}`,
        process.execPath,
        "run",
        apiMain,
      ],
      {
        cwd: resolve(import.meta.dir, "../../.."),
        stdout: "pipe",
        stderr: "pipe",
      },
    );

    const waitForPort = async (): Promise<number> => {
      const reader = proc.stdout.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          (async () => {
            while (true) {
              const { value, done } = await reader.read();
              if (done) break;
              buffer += decoder.decode(value, { stream: true });
              const match = /dopusk api listening on http:\/\/[^:]+:(\d+)/.exec(buffer);
              if (match?.[1]) return Number(match[1]);
            }
            throw new Error(`API exited before listening. Output: ${buffer}`);
          })(),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(
              () => reject(new Error(`Timed out waiting for API port. Output: ${buffer}`)),
              10_000,
            );
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        reader.releaseLock();
      }
    };

    try {
      const port = await waitForPort();
      const baseUrl = `http://127.0.0.1:${port}`;

      expect((await fetch(`${baseUrl}/readyz`)).status).toBe(503);

      const indexRes = await fetch(`${baseUrl}/`);
      expect(indexRes.status).toBe(200);
      expect(await indexRes.text()).toContain("dopusk-spa");

      const assetRes = await fetch(`${baseUrl}/assets/main.js`);
      expect(assetRes.status).toBe(200);
      expect(await assetRes.text()).toContain("console.log('ok')");

      proc.kill("SIGTERM");

      let exitTimer: ReturnType<typeof setTimeout> | undefined;
      const exitCode = await Promise.race([
        proc.exited,
        new Promise<number>((_resolve, reject) => {
          exitTimer = setTimeout(
            () => reject(new Error("API process did not exit after SIGTERM")),
            5_000,
          );
        }),
      ]).finally(() => {
        if (exitTimer !== undefined) clearTimeout(exitTimer);
      });

      expect(exitCode).toBe(0);
    } finally {
      if (proc.exitCode === null) {
        proc.kill("SIGKILL");
        await proc.exited;
      }
    }
  }, 20_000);

  it("awaits active slow requests before app.stop() resolves", async () => {
    const fakeDb = createFakeDb();
    let handlerStarted!: () => void;
    const started = new Promise<void>((resolveStarted) => {
      handlerStarted = resolveStarted;
    });
    let handlerFinished = false;

    const testActor: Actor = {
      kind: "user",
      userId: "user-1",
      personId: 1,
      login: "api-probe",
      role: "user",
      locale: "ru",
    };

    const app = createTestApp({
      boss: createIdleBoss(),
      config: makeTestConfig(),
      db: fakeDb,
      resolveActor: async () => testActor,
      port: 0,
      hostname: "127.0.0.1",
      staticDir: join(tmpdir(), "dopusk-nonexistent-static"),
      mountApi: (api) =>
        api.get("/slow", async () => {
          handlerStarted();
          await Bun.sleep(120);
          handlerFinished = true;
          return { status: "done" };
        }),
    });

    await app.start();
    try {
      const responsePromise = fetch(`http://127.0.0.1:${app.port}/api/slow`);
      await started;

      let finishedWhenStopResolved = false;
      await app.stop().then(() => {
        finishedWhenStopResolved = handlerFinished;
      });

      expect(finishedWhenStopResolved).toBe(true);
      const response = await responsePromise;
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: "done" });
    } finally {
      await app.stop();
      await fakeDb.destroy();
    }
  });
});
