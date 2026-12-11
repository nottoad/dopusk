import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { loadConfig } from "@dopusk/config";
import { createGitLabConnector } from "@dopusk/connector-gitlab";
import { createGitLabStub } from "@dopusk/connector-gitlab/testing";
import { createKeycloakConnector } from "@dopusk/connector-keycloak";
import {
  type ConnectionCheck,
  ConnectorError,
  ConnectorSecretRejectedError,
} from "@dopusk/connector-kit";
import { FakeConnector } from "@dopusk/connector-kit/testing";
import {
  createOutboxRegistry,
  createWorkerRunner,
  getTaskStatus,
  listAdminSystems,
  listDrift,
  listSnapshotObjects,
  requestSystemCheck,
  requestSystemRefresh,
  updateAdminSettings,
} from "@dopusk/core";
import { createApiBoss, createWorkerBoss, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { initObservability } from "@dopusk/observability";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { reportSecretRejected } from "../src/handlers/secrets";
import { registerSnapshotHandlers } from "../src/handlers/snapshot";
import {
  createSnapshotRefreshSchedule,
  createWorker,
  extractFaviconLinksFromHtml,
  fetchSystemFavicon,
} from "../src/index";

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

const PNG_BYTES_2 = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03, 0x04,
]);

const ICO_BYTES = new Uint8Array([
  0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x10, 0x10, 0x00, 0x00, 0x01, 0x00, 0x20, 0x00, 0x00, 0x00,
]);

const SVG_BYTES = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');

async function waitForTask(
  tdb: TestDatabase,
  taskId: number,
  timeoutMs = 10_000,
  pollIntervalMs = 50,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = await tdb.appDb
      .selectFrom("outbox_task")
      .selectAll()
      .where("id", "=", String(taskId))
      .executeTakeFirstOrThrow();
    if (row.status === "done" || row.status === "failed") {
      return row;
    }
    await Bun.sleep(pollIntervalMs);
  }
  throw new Error(`Timed out waiting for outbox_task ${taskId}`);
}

describe("worker snapshot, check_connection, and favicon handlers", () => {
  let tdb: TestDatabase;
  let apiBoss: ReturnType<typeof createApiBoss>;
  let systemId: string;
  let adminPersonId: number;
  let clock: ManualClock;
  let fakeServer: ReturnType<typeof Bun.serve>;
  let externalServer: ReturnType<typeof Bun.serve>;
  let serverMode:
    | "link-icon-png"
    | "shortcut-and-multi"
    | "apple-touch-icon"
    | "fallback-ico"
    | "page-error-fallback-ico"
    | "svg-and-oversized"
    | "timeout"
    | "redirect-external"
    | "redirect-same-host"
    | "script-and-data-and-external-link"
    | "all-404" = "link-icon-png";
  let seenAuthHeader = false;
  let seenScriptRouteHit = false;

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);

    const adminPerson = await tdb.ownerDb
      .insertInto("person")
      .values({ login: "snap-admin", full_name: "Snapshot Admin", status: "active" })
      .returning("id")
      .executeTakeFirstOrThrow();
    adminPersonId = Number(adminPerson.id);

    const sys = await tdb.ownerDb
      .insertInto("target_system")
      .values({ code: "fake-sys", name: "Fake System", connector_type: "fake", mark: 0 })
      .returning("id")
      .executeTakeFirstOrThrow();
    systemId = sys.id;

    externalServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        return new Response(PNG_BYTES_2, {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      },
    });

    fakeServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        if (request.headers.get("authorization") || request.headers.get("private-token")) {
          seenAuthHeader = true;
        }
        const pathname = new URL(request.url).pathname;

        if (pathname === "/script-triggered.png") {
          seenScriptRouteHit = true;
          return new Response(PNG_BYTES_2, { status: 200 });
        }

        if (pathname === "/") {
          switch (serverMode) {
            case "link-icon-png":
              return new Response(
                '<html><head><link rel="icon" href="/icons/logo.png"></head></html>',
                { headers: { "content-type": "text/html" } },
              );
            case "shortcut-and-multi":
              return new Response(
                [
                  "<html><head>",
                  '<link rel="icon" href="/missing.png">',
                  '<link rel="shortcut icon" href="/icons/second.png">',
                  '<link rel="icon" href="/icons/first.png">',
                  "</head></html>",
                ].join(""),
                { headers: { "content-type": "text/html" } },
              );
            case "apple-touch-icon":
              return new Response(
                '<html><head><link rel="apple-touch-icon" href="/icons/apple.png"></head></html>',
                { headers: { "content-type": "text/html" } },
              );
            case "fallback-ico":
              return new Response("<html><head><title>No icon</title></head></html>", {
                headers: { "content-type": "text/html" },
              });
            case "page-error-fallback-ico":
              return new Response("Server error", { status: 500 });
            case "svg-and-oversized":
              return new Response(
                [
                  "<html><head>",
                  '<link rel="icon" href="/icons/vector.svg">',
                  '<link rel="icon" href="/icons/huge.png">',
                  "</head></html>",
                ].join(""),
                { headers: { "content-type": "text/html" } },
              );
            case "timeout":
              await Bun.sleep(400);
              return new Response("<html></html>", {
                headers: { "content-type": "text/html" },
              });
            case "redirect-external":
              return new Response(
                '<html><head><link rel="icon" href="/redir-external"></head></html>',
                { headers: { "content-type": "text/html" } },
              );
            case "redirect-same-host":
              return new Response(null, {
                status: 302,
                headers: { location: "/portal" },
              });
            case "script-and-data-and-external-link":
              return new Response(
                [
                  "<html><head>",
                  '<script>document.write(\'<link rel="icon" href="/script-triggered.png">\'); fetch("/script-triggered.png");</script>',
                  '<!-- <link rel="icon" href="/script-triggered.png"> -->',
                  '<link rel="icon" href="data:image/png;base64,iVBORw0KGgo=">',
                  `<link rel="icon" href="http://127.0.0.1:${externalServer.port}/ext.png">`,
                  "</head></html>",
                ].join(""),
                { headers: { "content-type": "text/html" } },
              );
            case "all-404":
              return new Response("<html><head></head></html>", {
                headers: { "content-type": "text/html" },
              });
          }
        }

        if (pathname === "/portal") {
          return new Response('<html><head><link rel="icon" href="icons/logo.png"></head></html>', {
            headers: { "content-type": "text/html" },
          });
        }
        if (pathname === "/icons/logo.png" || pathname === "/icons/apple.png") {
          return new Response(PNG_BYTES, { status: 200 });
        }
        if (pathname === "/icons/second.png") {
          return new Response(PNG_BYTES_2, { status: 200 });
        }
        if (pathname === "/icons/first.png") {
          return new Response(PNG_BYTES, { status: 200 });
        }
        if (pathname === "/icons/vector.svg") {
          // Even with misleading content-type, magic signature check discards SVG.
          return new Response(SVG_BYTES, {
            status: 200,
            headers: { "content-type": "image/png" },
          });
        }
        if (pathname === "/icons/huge.png") {
          const big = new Uint8Array(65_537);
          big.set(PNG_BYTES, 0);
          return new Response(big, { status: 200 });
        }
        if (pathname === "/redir-external") {
          return new Response(null, {
            status: 302,
            headers: { location: `http://127.0.0.1:${externalServer.port}/ext.png` },
          });
        }
        if (pathname === "/favicon.ico") {
          if (serverMode === "fallback-ico" || serverMode === "page-error-fallback-ico") {
            return new Response(ICO_BYTES, { status: 200 });
          }
          if (serverMode === "timeout") {
            await Bun.sleep(400);
            return new Response(ICO_BYTES, { status: 200 });
          }
          return new Response("Not found", { status: 404 });
        }

        return new Response("Not found", { status: 404 });
      },
    });

    apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();
    clock = new ManualClock("2026-09-01T10:00:00.000Z");
  }, 120_000);

  afterAll(async () => {
    fakeServer?.stop();
    externalServer?.stop();
    await apiBoss?.stop();
    await tdb?.stop();
  }, 60_000);

  function buildConfig(
    interval = "15m",
    notifications: string[] = [],
    connectionExtra: string[] = [],
  ) {
    return loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "fake-sys",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        FAKE_SECRET: "fake-connector-secret-999",
      },
      {
        profile: "worker",
        yaml: [
          "app:",
          "  baseUrl: https://dopusk.example.com",
          "auth:",
          "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
          "  identitySystem: fake-sys",
          "snapshot:",
          `  interval: ${interval}`,
          "systems:",
          "  - code: fake-sys",
          "    name: Fake System",
          "    type: fake",
          "    connection:",
          `      baseUrl: http://127.0.0.1:${fakeServer.port}`,
          ...connectionExtra,
          "    secrets:",
          "      tokenEnv: FAKE_SECRET",
          ...notifications,
          "",
        ].join("\n"),
      },
    );
  }

  it("reports credential rejection from a connector of any type", async () => {
    const config = buildConfig("15m", [
      "notify:",
      "  channels:",
      "    - name: ops",
      "      adapter: log",
      "  routes:",
      '    "*": ops',
    ]);
    const obs = await initObservability({
      component: "worker",
      config,
      metricsHost: "127.0.0.1",
      metricsPort: 0,
      writeLogLine: () => {},
    });
    let throwRejection = true;
    const connector = new (class extends FakeConnector {
      override async check(): Promise<ConnectionCheck> {
        if (throwRejection) {
          throw new ConnectorSecretRejectedError("Credentials rejected");
        }
        return {
          reachable: true,
          error: { code: "system_denied" },
          missingPermissions: ["authentication"],
          warnings: [],
        };
      }
    })();
    const worker = createWorker({
      config,
      db: tdb.appDb,
      clock,
      resolveConnector: () => connector,
      logger: obs.logger,
      port: 0,
      hostname: "127.0.0.1",
      pollingIntervalSeconds: 0.5,
    });
    const actor = {
      kind: "user" as const,
      userId: "u-admin",
      personId: adminPersonId,
      login: "snap-admin",
      role: "admin" as const,
      locale: "en" as const,
    };

    try {
      await worker.start();
      const thrown = await requestSystemCheck(tdb.appDb, apiBoss, actor, "fake-sys");
      expect(await waitForTask(tdb, thrown.taskId)).toMatchObject({
        status: "failed",
        attempts: 1,
      });
      const alerts = () =>
        tdb.appDb
          .selectFrom("notification")
          .select("payload")
          .where("event", "=", "secret.rejected")
          .execute();
      expect(await alerts()).toMatchObject([
        { payload: { systemName: "Fake System", credentialName: "fake" } },
      ]);

      throwRejection = false;
      const denied = await requestSystemCheck(tdb.appDb, apiBoss, actor, "fake-sys");
      expect(await waitForTask(tdb, denied.taskId)).toMatchObject({
        status: "done",
        result: { ok: false, missingPermissions: ["authentication"] },
      });
      expect(await alerts()).toHaveLength(1);
      expect(await obs.collectMetricsText()).toContain(
        'dopusk_connector_secret_rejected_total{system="fake-sys",credential="credential"} 2',
      );
    } finally {
      await worker.stop();
      await obs.shutdown();
    }
  }, 30_000);

  it.each(["timeout", "secret-alert-error", "mixed-probes"] as const)(
    "stores a readable reason for a check with %s",
    async (scenario) => {
      const config = buildConfig();
      const connector = createGitLabConnector(
        { connection: { baseUrl: "https://gitlab.example.com" }, secrets: { token: "test-token" } },
        {
          fetch: Object.assign(
            async (input: string | URL | Request) => {
              if (scenario === "timeout") await Bun.sleep(1_500);
              if (scenario === "mixed-probes" && !String(input).endsWith("/version")) {
                throw new Error("connection reset");
              }
              return new Response(null, { status: scenario === "mixed-probes" ? 403 : 401 });
            },
            { preconnect: () => {} },
          ),
        },
      );
      const registry = registerSnapshotHandlers(createOutboxRegistry(), {
        config,
        resolveConnector: () => connector,
        onSecretRejected: async () => {
          if (scenario === "secret-alert-error") throw new Error("alert unavailable");
        },
      });
      const runner = createWorkerRunner({
        db: tdb.appDb,
        boss: createWorkerBoss(tdb.appUrl, { superviseIntervalSeconds: 1 }),
        clock,
        registry,
        pollingIntervalSeconds: 0.5,
      });
      const actor = {
        kind: "user" as const,
        userId: "u-admin",
        personId: adminPersonId,
        login: "snap-admin",
        role: "admin" as const,
        locale: "en" as const,
      };

      await runner.start();
      try {
        const { taskId } = await requestSystemCheck(tdb.appDb, apiBoss, actor, "fake-sys", {
          retryLimit: 0,
          expireInSeconds: scenario === "timeout" ? 1 : 10,
        });
        const row = await waitForTask(tdb, taskId);
        if (scenario === "mixed-probes") {
          expect(row.status).toBe("done");
          expect(row.result).toMatchObject({
            ok: false,
            reachable: false,
            error: { code: "system_unavailable" },
            missingPermissions: ["api"],
            warnings: ["no_response"],
          });
        } else {
          expect(row.status).toBe("failed");
          expect(row.attempts).toBe(1);
          expect(row.result).toEqual({ kind: "retryable", code: "system_unavailable" });
          const task = await getTaskStatus(tdb.appDb, actor, taskId);
          expect(task.error).toBe("system_unavailable");
        }
        const systems = await listAdminSystems(tdb.appDb, actor, config);
        expect(systems.items[0]?.lastCheck).toMatchObject({
          ok: false,
          error: { code: "system_unavailable" },
        });
      } finally {
        await runner.stop();
      }
    },
  );

  it.each([
    { tokenStatus: 200, warning: "response_forbidden", events: [] },
    { tokenStatus: 404, warning: "response_forbidden", events: [] },
    { tokenStatus: 401, warning: "credentials_rejected", events: ["secret.rejected"] },
  ])(
    "alerts only on rejected Keycloak credentials with token HTTP $tokenStatus",
    async (scenario) => {
      const config = buildConfig();
      const events: string[] = [];
      const connector = createKeycloakConnector(
        {
          connection: { baseUrl: "https://idp.example.com", realm: "main", clientId: "dopusk" },
          secrets: { clientSecretEnv: "fixture-client-secret" },
        },
        {
          clock,
          fetch: async (input) => {
            if (!String(input).endsWith("/protocol/openid-connect/token")) {
              return new Response(null, { status: 401 });
            }
            if (scenario.tokenStatus === 200) {
              return Response.json({ access_token: "fixture-token", expires_in: 300 });
            }
            return new Response(null, { status: scenario.tokenStatus });
          },
        },
      );
      const registry = registerSnapshotHandlers(createOutboxRegistry(), {
        config,
        resolveConnector: () => connector,
        onSecretRejected: (systemCode, error) =>
          reportSecretRejected(
            {
              config,
              db: tdb.appDb,
              clock,
              notifier: {
                notify: async (_trx, input) => {
                  events.push(input.event);
                  return { status: "unrouted", dedupeKey: input.dedupeKey, emails: 0 };
                },
              },
            },
            systemCode,
            error,
          ),
      });
      const runner = createWorkerRunner({
        db: tdb.appDb,
        boss: createWorkerBoss(tdb.appUrl),
        clock,
        registry,
        pollingIntervalSeconds: 0.5,
      });
      try {
        await runner.start();
        const { taskId } = await requestSystemCheck(
          tdb.appDb,
          apiBoss,
          {
            kind: "user",
            userId: "u-admin",
            personId: adminPersonId,
            login: "snap-admin",
            role: "admin",
            locale: "en",
          },
          "fake-sys",
        );
        const row = await waitForTask(tdb, taskId);
        expect(row.status).toBe("done");
        expect(events).toEqual([...scenario.events]);
        expect(row.result).toMatchObject({
          ok: false,
          error: { code: "system_denied" },
          warnings: expect.arrayContaining([scenario.warning]),
        });
      } finally {
        await runner.stop();
      }
    },
  );

  it("refreshes snapshot with fake connector, handles check_connection without secrets, preserves previous snapshot on error, and tests all favicon rules", async () => {
    const config = buildConfig();
    const fake = new FakeConnector({
      accounts: [
        { externalId: "u-1", login: "alice" },
        { externalId: "u-2", login: "bob" },
      ],
      groups: { "/alpha": "Alpha", "/beta": "Beta" },
      roles: ["reader", "writer"],
      members: { "/alpha": ["u-1", "u-2"] },
      pageSize: 1,
    });

    let failConnector = false;
    let checkError: Error | null = null;
    let unreachable = false;
    const connectorProxy: FakeConnector = Object.assign(Object.create(fake), {
      describe: () => fake.describe(),
      check: async (): Promise<ConnectionCheck> => {
        if (checkError) {
          throw checkError;
        }
        if (unreachable) {
          return {
            reachable: false,
            error: { code: "system_unavailable" },
            missingPermissions: [],
            warnings: ["no_response"],
          };
        }
        return {
          reachable: true,
          error: { code: "system_denied" },
          version: "1.2.3 fake-connector-secret-999",
          missingPermissions: ["groups_view"],
          warnings: [],
        };
      },
      listObjects: async () => {
        if (failConnector) {
          throw new ConnectorError("retryable", "system_unavailable", "Page 2 failed");
        }
        return fake.listObjects();
      },
      listMembers: async (obj: string) => fake.listMembers(obj),
      grant: fake.grant.bind(fake),
      revoke: fake.revoke.bind(fake),
    });

    const worker = createWorker({
      config,
      db: tdb.appDb,
      clock,
      resolveConnector: () => connectorProxy,
      port: 0,
      hostname: "127.0.0.1",
      pollingIntervalSeconds: 0.5,
      faviconTimeoutMs: 120,
    });
    await worker.start();

    const adminActor = {
      kind: "user" as const,
      userId: "u-admin",
      personId: adminPersonId,
      login: "snap-admin",
      role: "admin" as const,
      locale: "en" as const,
    };

    try {
      // 1. check_connection redacts secrets and populates result
      const checkAccepted = await requestSystemCheck(tdb.appDb, apiBoss, adminActor, "fake-sys");
      const checkRow = await waitForTask(tdb, checkAccepted.taskId);
      expect(checkRow.status).toBe("done");
      expect(JSON.stringify(checkRow.result)).not.toContain("fake-connector-secret-999");
      const checkView = await getTaskStatus(tdb.appDb, adminActor, checkAccepted.taskId);
      expect(checkView.status).toBe("done");
      expect(checkView.result).toMatchObject({
        ok: false,
        reachable: true,
        version: "1.2.3 ***",
        missingPermissions: ["groups_view"],
        warnings: [],
        error: { code: "system_denied" },
      });
      const deniedSystems = await listAdminSystems(tdb.appDb, adminActor, config);
      expect(deniedSystems.items[0]?.lastCheck).toEqual({
        ok: false,
        checkedAt: "2026-09-01T10:00:00.000Z",
        error: { code: "system_denied" },
        missingPermissions: ["groups_view"],
        warnings: [],
      });

      // An unreachable system is reported as system_unavailable
      unreachable = true;
      const unreachableCheck = await requestSystemCheck(tdb.appDb, apiBoss, adminActor, "fake-sys");
      const unreachableRow = await waitForTask(tdb, unreachableCheck.taskId);
      expect(unreachableRow.status).toBe("done");
      expect(unreachableRow.result).toMatchObject({
        ok: false,
        warnings: ["no_response"],
        error: { code: "system_unavailable" },
      });
      unreachable = false;

      // 2. Before snapshot, failed favicon scenarios leave target_system.icon/icon_at empty
      serverMode = "all-404";
      const initRefresh = await requestSystemRefresh(tdb.appDb, apiBoss, adminActor, "fake-sys");
      const initRow = await waitForTask(tdb, initRefresh.taskId);
      expect(initRow.status).toBe("done");
      expect((initRow.result as { favicon: string }).favicon).toContain("failed:");
      expect(seenAuthHeader).toBe(false);

      const sysEmptyIcon = await tdb.appDb
        .selectFrom("target_system")
        .select(["icon", "icon_type", "icon_at"])
        .where("id", "=", systemId)
        .executeTakeFirstOrThrow();
      expect(sysEmptyIcon.icon).toBeNull();
      expect(sysEmptyIcon.icon_type).toBeNull();
      expect(sysEmptyIcon.icon_at).toBeNull();

      // Verify snapshot data & timestamp
      const snapAfterInit = await listSnapshotObjects(tdb.appDb, adminActor, "fake-sys", {});
      expect(snapAfterInit.snapshotMissing).toBe(false);
      expect(snapAfterInit.snapshotAt).toBe("2026-09-01T10:00:00.000Z");
      expect(snapAfterInit.items).toHaveLength(6);

      // 3. Connector error mid-pass preserves previous snapshot and previous snapshotAt
      clock.advanceBy(60_000);
      failConnector = true;
      const failedRefresh = await requestSystemRefresh(tdb.appDb, apiBoss, adminActor, "fake-sys", {
        retryLimit: 0,
      });
      const failedRow = await waitForTask(tdb, failedRefresh.taskId);
      expect(failedRow.status).toBe("failed");

      const snapAfterError = await listSnapshotObjects(tdb.appDb, adminActor, "fake-sys", {});
      expect(snapAfterError.snapshotMissing).toBe(false);
      expect(snapAfterError.snapshotAt).toBe("2026-09-01T10:00:00.000Z");
      expect(snapAfterError.items).toHaveLength(6);

      failConnector = false;

      // 4. Favicon from <link rel="icon"> PNG is saved with timestamp
      clock.advanceBy(60_000);
      serverMode = "link-icon-png";
      const pngRefresh = await requestSystemRefresh(tdb.appDb, apiBoss, adminActor, "fake-sys");
      const pngRow = await waitForTask(tdb, pngRefresh.taskId);
      expect(pngRow.status).toBe("done");

      const sysWithPng = await tdb.appDb
        .selectFrom("target_system")
        .select(["icon", "icon_type", "icon_at"])
        .where("id", "=", systemId)
        .executeTakeFirstOrThrow();
      expect(sysWithPng.icon_type).toBe("image/png");
      expect(sysWithPng.icon_at?.toISOString()).toBe("2026-09-01T10:02:00.000Z");
      expect(Array.from(sysWithPng.icon ?? [])).toEqual(Array.from(PNG_BYTES));

      // 5. Failed attempt (SVG, >64KB, timeout, external redirect, script/data/external link) leaves saved favicon untouched
      for (const mode of [
        "svg-and-oversized",
        "timeout",
        "redirect-external",
        "script-and-data-and-external-link",
      ] as const) {
        clock.advanceBy(60_000);
        serverMode = mode;
        const attempt = await requestSystemRefresh(tdb.appDb, apiBoss, adminActor, "fake-sys");
        const attemptRow = await waitForTask(tdb, attempt.taskId);
        expect(attemptRow.status).toBe("done");
        expect((attemptRow.result as { favicon: string }).favicon).toContain("failed:");
        expect(seenScriptRouteHit).toBe(false);

        const sysUntouched = await tdb.appDb
          .selectFrom("target_system")
          .select(["icon", "icon_type", "icon_at"])
          .where("id", "=", systemId)
          .executeTakeFirstOrThrow();
        expect(sysUntouched.icon_type).toBe("image/png");
        expect(sysUntouched.icon_at?.toISOString()).toBe("2026-09-01T10:02:00.000Z");
        expect(Array.from(sysUntouched.icon ?? [])).toEqual(Array.from(PNG_BYTES));
      }

      // 6. Multiple links + rel="shortcut icon" takes first valid link
      clock.advanceBy(60_000);
      serverMode = "shortcut-and-multi";
      const multiRefresh = await requestSystemRefresh(tdb.appDb, apiBoss, adminActor, "fake-sys");
      expect((await waitForTask(tdb, multiRefresh.taskId)).status).toBe("done");
      const sysMulti = await tdb.appDb
        .selectFrom("target_system")
        .select(["icon", "icon_type", "icon_at"])
        .where("id", "=", systemId)
        .executeTakeFirstOrThrow();
      expect(Array.from(sysMulti.icon ?? [])).toEqual(Array.from(PNG_BYTES_2));

      // 7. rel="apple-touch-icon"
      clock.advanceBy(60_000);
      serverMode = "apple-touch-icon";
      const appleRefresh = await requestSystemRefresh(tdb.appDb, apiBoss, adminActor, "fake-sys");
      expect((await waitForTask(tdb, appleRefresh.taskId)).status).toBe("done");
      const sysApple = await tdb.appDb
        .selectFrom("target_system")
        .select(["icon", "icon_type"])
        .where("id", "=", systemId)
        .executeTakeFirstOrThrow();
      expect(Array.from(sysApple.icon ?? [])).toEqual(Array.from(PNG_BYTES));

      // 8. Page with no valid link & page error fallback to /favicon.ico (ICO)
      for (const mode of ["fallback-ico", "page-error-fallback-ico"] as const) {
        clock.advanceBy(60_000);
        serverMode = mode;
        const icoRefresh = await requestSystemRefresh(tdb.appDb, apiBoss, adminActor, "fake-sys");
        expect((await waitForTask(tdb, icoRefresh.taskId)).status).toBe("done");
        const sysIco = await tdb.appDb
          .selectFrom("target_system")
          .select(["icon", "icon_type", "icon_at"])
          .where("id", "=", systemId)
          .executeTakeFirstOrThrow();
        expect(sysIco.icon_type).toBe("image/x-icon");
        expect(Array.from(sysIco.icon ?? [])).toEqual(Array.from(ICO_BYTES));
      }

      // 9. Same-host redirect is allowed
      serverMode = "redirect-same-host";
      const sameHostRedirect = await fetchSystemFavicon(`http://127.0.0.1:${fakeServer.port}`);
      expect(sameHostRedirect.ok).toBe(true);
      if (sameHostRedirect.ok) {
        expect(sameHostRedirect.iconType).toBe("image/png");
      }

      // 10. At most 5 links are checked
      const sixLinksHtml = [
        "<html><head>",
        '<link rel="icon" href="/missing-1.png">',
        '<link rel="icon" href="/missing-2.png">',
        '<link rel="icon" href="/missing-3.png">',
        '<link rel="icon" href="/missing-4.png">',
        '<link rel="icon" href="/missing-5.png">',
        '<link rel="icon" href="/icons/logo.png">',
        "</head></html>",
      ].join("");
      const maxLinksResult = await fetchSystemFavicon("https://example.test", {
        fetch: async (input) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url === "https://example.test/") {
            return new Response(sixLinksHtml, { headers: { "content-type": "text/html" } });
          }
          if (url === "https://example.test/icons/logo.png") {
            return new Response(PNG_BYTES, { status: 200 });
          }
          return new Response("Not found", { status: 404 });
        },
      });
      expect(maxLinksResult.ok).toBe(false);

      // 11. Immediate getTaskStatus on failed outbox_task returns exact reason code for both retryable and permanent
      checkError = new ConnectorError(
        "retryable",
        "system_unavailable",
        "Connection failed with fake-connector-secret-999",
      );
      const failCheck = await requestSystemCheck(tdb.appDb, apiBoss, adminActor, "fake-sys", {
        retryLimit: 0,
      });
      const failCheckRow = await waitForTask(tdb, failCheck.taskId, 10_000, 1);
      expect(failCheckRow.status).toBe("failed");
      expect(failCheckRow.last_error).not.toContain("fake-connector-secret-999");
      const failCheckView = await getTaskStatus(tdb.appDb, adminActor, failCheck.taskId);
      expect(failCheckView.status).toBe("failed");
      expect(failCheckView.error).toBe("system_unavailable");
      expect(failCheckView.result).toBeUndefined();

      checkError = new ConnectorError(
        "permanent",
        "system_denied",
        "Denied with fake-connector-secret-999",
      );
      const permCheck = await requestSystemCheck(tdb.appDb, apiBoss, adminActor, "fake-sys", {
        retryLimit: 2,
      });
      const permCheckRow = await waitForTask(tdb, permCheck.taskId, 10_000, 1);
      expect(permCheckRow.status).toBe("failed");
      expect(permCheckRow.last_error).not.toContain("fake-connector-secret-999");
      const permCheckView = await getTaskStatus(tdb.appDb, adminActor, permCheck.taskId);
      expect(permCheckView.status).toBe("failed");
      expect(permCheckView.error).toBe("system_denied");
      expect(permCheckView.result).toBeUndefined();

      // An error the connector did not classify is stored with a code too
      checkError = new Error("connect ECONNREFUSED fake-connector-secret-999");
      const plainCheck = await requestSystemCheck(tdb.appDb, apiBoss, adminActor, "fake-sys", {
        retryLimit: 0,
      });
      const plainCheckRow = await waitForTask(tdb, plainCheck.taskId, 10_000, 1);
      expect(plainCheckRow.status).toBe("failed");
      expect(plainCheckRow.result).toEqual({ kind: "retryable", code: "system_unavailable" });
      const failedSystems = await listAdminSystems(tdb.appDb, adminActor, config);
      expect(failedSystems.items[0]?.lastCheck).toMatchObject({
        ok: false,
        error: { code: "system_unavailable" },
      });
    } finally {
      await worker.stop();
    }
  }, 45_000);

  it("enforces same-origin on scheme and port changes in redirects and links", async () => {
    const requestedUrls: string[] = [];
    const downgradeResult = await fetchSystemFavicon("https://idp.example.com", {
      fetch: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        requestedUrls.push(url);
        if (url === "https://idp.example.com/") {
          return new Response(
            [
              "<html><head>",
              '<link rel="icon" href="http://idp.example.com/downgrade.png">',
              '<link rel="icon" href="https://idp.example.com:8443/alt-port.png">',
              '<link rel="icon" href="/redir-downgrade">',
              '<link rel="icon" href="/redir-port">',
              "</head></html>",
            ].join(""),
            { headers: { "content-type": "text/html" } },
          );
        }
        if (url === "https://idp.example.com/redir-downgrade") {
          return new Response(null, {
            status: 302,
            headers: { location: "http://idp.example.com/downgraded.png" },
          });
        }
        if (url === "https://idp.example.com/redir-port") {
          return new Response(null, {
            status: 302,
            headers: { location: "https://idp.example.com:8443/port.png" },
          });
        }
        return new Response("Not found", { status: 404 });
      },
    });
    expect(downgradeResult.ok).toBe(false);
    expect(requestedUrls).not.toContain("http://idp.example.com/downgrade.png");
    expect(requestedUrls).not.toContain("http://idp.example.com/downgraded.png");
    expect(requestedUrls).not.toContain("https://idp.example.com:8443/alt-port.png");
    expect(requestedUrls).not.toContain("https://idp.example.com:8443/port.png");
  });

  it("parses multiline and tab-separated link tags for favicon discovery", async () => {
    const multilineResult = await fetchSystemFavicon("https://portal.example.com", {
      fetch: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url === "https://portal.example.com/") {
          return new Response(
            '<html><head><link\nrel="shortcut icon"\nhref="/icons/multiline.png"></head></html>',
            { headers: { "content-type": "text/html" } },
          );
        }
        if (url === "https://portal.example.com/icons/multiline.png") {
          return new Response(PNG_BYTES, { status: 200 });
        }
        return new Response("Not found", { status: 404 });
      },
    });
    expect(multilineResult.ok).toBe(true);
    if (multilineResult.ok) {
      expect(Array.from(multilineResult.icon)).toEqual(Array.from(PNG_BYTES));
    }

    const tabResult = await fetchSystemFavicon("https://portal.example.com", {
      fetch: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url === "https://portal.example.com/") {
          return new Response(
            '<html><head><link\trel="icon"\thref="/icons/tab.png"></head></html>',
            { headers: { "content-type": "text/html" } },
          );
        }
        if (url === "https://portal.example.com/icons/tab.png") {
          return new Response(PNG_BYTES_2, { status: 200 });
        }
        return new Response("Not found", { status: 404 });
      },
    });
    expect(tabResult.ok).toBe(true);
    if (tabResult.ok) {
      expect(Array.from(tabResult.icon)).toEqual(Array.from(PNG_BYTES_2));
    }
  });

  it("ignores out-of-range numeric HTML entities and aborts oversized streamed favicon responses", async () => {
    const entityLinks = await extractFaviconLinksFromHtml(
      '<link rel="icon" href="/a.png?x=&#x110000;&#9999999;"><link rel="icon" href="/b.png">',
      new URL("https://portal.example.com/"),
      "https://portal.example.com",
    );
    expect(entityLinks.map((u) => u.pathname)).toEqual(["/a.png", "/b.png"]);

    let streamCanceled = false;
    let chunksPulled = 0;
    const makeOversizedStream = () =>
      new ReadableStream<Uint8Array>({
        pull(controller) {
          chunksPulled += 1;
          const chunk = new Uint8Array(10_000);
          if (chunksPulled === 1) {
            chunk.set(PNG_BYTES, 0);
          }
          controller.enqueue(chunk);
          if (chunksPulled >= 20) {
            controller.close();
          }
        },
        cancel() {
          streamCanceled = true;
        },
      });

    const streamedOversize = await fetchSystemFavicon("https://stream.example.com", {
      fetch: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url === "https://stream.example.com/") {
          return new Response('<html><head><link rel="icon" href="/favicon.ico"></head></html>', {
            headers: { "content-type": "text/html" },
          });
        }
        if (url === "https://stream.example.com/favicon.ico") {
          return new Response(makeOversizedStream(), { status: 200 });
        }
        return new Response("Not found", { status: 404 });
      },
    });
    expect(streamedOversize.ok).toBe(false);
    expect(streamedOversize.summary).toContain("exceeds 65536 bytes");
    expect(streamCanceled).toBe(true);
    expect(chunksPulled).toBeLessThan(10);
  });

  it("runs configurable snapshot refresh schedule across configured systems", async () => {
    const config = buildConfig("1s");
    const fake = new FakeConnector({
      groups: { "/scheduled": "Scheduled" },
      accounts: [{ externalId: "u-sched", login: "sched" }],
    });

    const boss = createWorkerBoss(tdb.appUrl, {
      cronMonitorIntervalSeconds: 1,
      cronWorkerIntervalSeconds: 1,
    });
    const scheduledClock = new ManualClock("2026-09-01T12:00:00.000Z");

    const worker = createWorker({
      config,
      db: tdb.appDb,
      clock: scheduledClock,
      boss,
      resolveConnector: () => fake,
      port: 0,
      hostname: "127.0.0.1",
      pollingIntervalSeconds: 0.5,
      faviconTimeoutMs: 100,
    });

    await worker.start();
    try {
      const deadline = Date.now() + 15_000;
      let foundScheduledGroup = false;
      while (Date.now() < deadline) {
        const obj = await tdb.appDb
          .selectFrom("external_object")
          .select(["external_id"])
          .where("system_id", "=", systemId)
          .where("kind", "=", "group")
          .where("external_id", "=", "/scheduled")
          .executeTakeFirst();
        if (obj) {
          foundScheduledGroup = true;
          break;
        }
        await Bun.sleep(100);
      }
      expect(foundScheduledGroup).toBe(true);
    } finally {
      await worker.stop();
    }
  }, 30_000);

  it("passes config.outbox retry settings to scheduled refresh_snapshot jobs", async () => {
    const systemCode = "retry-settings";
    const retrySystem = await tdb.ownerDb
      .insertInto("target_system")
      .values({ code: systemCode, name: "Retry Settings", connector_type: "fake", mark: 0 })
      .returning("id")
      .executeTakeFirstOrThrow();

    const config = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: systemCode,
        DOPUSK_DATABASE_URL: tdb.appUrl,
        FAKE_SECRET: "fake-connector-secret-999",
      },
      {
        profile: "worker",
        yaml: [
          "app:",
          "  baseUrl: https://dopusk.example.com",
          "auth:",
          "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
          `  identitySystem: ${systemCode}`,
          "outbox:",
          "  retryLimit: 4",
          "  retryDelay: 7s",
          "  retryDelayMax: 25s",
          "systems:",
          `  - code: ${systemCode}`,
          "    name: Retry Settings",
          "    type: fake",
          "    connection:",
          `      baseUrl: http://127.0.0.1:${fakeServer.port}`,
          "    secrets:",
          "      tokenEnv: FAKE_SECRET",
          "",
        ].join("\n"),
      },
    );

    const schedule = createSnapshotRefreshSchedule(config, apiBoss);
    await schedule.handler({
      db: tdb.appDb,
      clock,
      signal: new AbortController().signal,
    });

    const jobRow = await tdb.ownerPool.query<{
      retry_limit: number;
      retry_delay: number;
      retry_delay_max: number | null;
    }>(
      `SELECT j.retry_limit, j.retry_delay, j.retry_delay_max
       FROM pgboss.job j
       JOIN outbox_task t ON t.id::text = j.data->>'taskId'
       WHERE j.name = 'refresh_snapshot'
         AND t.operation = 'refresh_snapshot'
         AND t.system_id = $1
         AND t.status = 'queued'`,
      [retrySystem.id],
    );

    expect(jobRow.rows).toEqual([
      {
        retry_limit: 4,
        retry_delay: 7,
        retry_delay_max: 25,
      },
    ]);
  });
  it("syncs the profile of linked people from the identity account using the connection name format", async () => {
    const config = buildConfig("15m", [], ["      nameFormat: firstLast"]);
    const person = await tdb.ownerDb
      .insertInto("person")
      .values({ login: "sync.worker", full_name: "Old Name", status: "active" })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: systemId,
        external_id: "worker-sync-1",
        login: "sync.worker",
        person_id: person.id,
        created_by_dopusk: false,
      })
      .execute();
    const fake = new FakeConnector({ accounts: [], groups: {}, roles: [], members: {} });
    const connector: FakeConnector = Object.assign(Object.create(fake), {
      listObjects: async () => [
        {
          kind: "account",
          externalId: "worker-sync-1",
          name: "sync.worker",
          attrs: {
            login: "sync.worker",
            email: "Sync.Worker@Example.com",
            emailVerified: true,
            firstName: "Anna",
            lastName: "Ivanova",
          },
        },
      ],
      listMembers: async () => [],
    });
    serverMode = "all-404";
    const registry = registerSnapshotHandlers(createOutboxRegistry(), {
      config,
      resolveConnector: () => connector,
    });
    const runner = createWorkerRunner({
      db: tdb.appDb,
      boss: createWorkerBoss(tdb.appUrl),
      clock,
      registry,
      pollingIntervalSeconds: 0.5,
    });
    const actor = {
      kind: "user" as const,
      userId: "u-admin",
      personId: adminPersonId,
      login: "snap-admin",
      role: "admin" as const,
      locale: "en" as const,
    };

    await runner.start();
    try {
      const { taskId } = await requestSystemRefresh(tdb.appDb, apiBoss, actor, "fake-sys");
      const row = await waitForTask(tdb, taskId);
      expect(row.status).toBe("done");
      expect(row.result).toMatchObject({ peopleUpdated: 1, peopleEmailConflicts: 0 });
    } finally {
      await runner.stop();
    }

    const synced = await tdb.ownerDb
      .selectFrom("person")
      .select(["full_name", "email"])
      .where("id", "=", person.id)
      .executeTakeFirstOrThrow();
    expect(synced).toEqual({ full_name: "Anna Ivanova", email: "sync.worker@example.com" });
  }, 30_000);

  it("refresh_snapshot stamps seen_at with read-start time so a disable during listing keeps disabled_by_dopusk", async () => {
    const config = buildConfig();
    const raceClock = new ManualClock("2026-11-10T10:00:00.000Z");
    const readStartedAt = raceClock.now();

    const ent = await tdb.ownerDb
      .insertInto("entitlement")
      .values({
        system_id: systemId,
        code: "snap-race-ent",
        name: "Snap Race Ent",
        external_ref: JSON.stringify({ object: "/snap-race" }),
        approval_class: "standard",
        term_policy: "class",
        reconcile_mode: "observe",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const run = await tdb.ownerDb
      .insertInto("reconcile_run")
      .values({
        system_id: systemId,
        ceiling: "observe",
        status: "done",
        started_at: readStartedAt,
        finished_at: readStartedAt,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const acc = await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: systemId,
        external_id: "snap-race-user",
        login: "snap.race",
        person_id: null,
        created_by_dopusk: false,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const drift = await tdb.ownerDb
      .insertInto("drift_event")
      .values({
        run_id: run.id,
        entitlement_id: ent.id,
        kind: "extra",
        external_account_id: acc.id,
        details: "{}",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const fake = new FakeConnector({ accounts: [], groups: {}, roles: [], members: {} });
    const connector: FakeConnector = Object.assign(Object.create(fake), {
      listObjects: async () => {
        // Simulate disable_account completing after listObjects started, before applySystemSnapshot runs.
        raceClock.set("2026-11-10T10:00:05.000Z");
        await tdb.ownerDb
          .updateTable("external_account")
          .set({ disabled_at: raceClock.now() })
          .where("id", "=", acc.id)
          .execute();
        raceClock.set("2026-11-10T10:00:30.000Z");
        return [
          {
            kind: "account",
            externalId: "snap-race-user",
            name: "snap.race",
            attrs: { login: "snap.race", enabled: true },
          },
        ];
      },
      listMembers: async () => [],
    });

    serverMode = "all-404";
    const registry = registerSnapshotHandlers(createOutboxRegistry(), {
      config,
      resolveConnector: () => connector,
    });
    const runner = createWorkerRunner({
      db: tdb.appDb,
      boss: createWorkerBoss(tdb.appUrl),
      clock: raceClock,
      registry,
      pollingIntervalSeconds: 0.5,
    });
    const actor = {
      kind: "user" as const,
      userId: "u-admin",
      personId: adminPersonId,
      login: "snap-admin",
      role: "admin" as const,
      locale: "en" as const,
    };

    await runner.start();
    try {
      const { taskId } = await requestSystemRefresh(tdb.appDb, apiBoss, actor, "fake-sys");
      const row = await waitForTask(tdb, taskId);
      expect(row.status).toBe("done");
    } finally {
      await runner.stop();
    }

    const snapObj = await tdb.ownerDb
      .selectFrom("external_object")
      .select("seen_at")
      .where("system_id", "=", systemId)
      .where("kind", "=", "account")
      .where("external_id", "=", "snap-race-user")
      .executeTakeFirstOrThrow();
    expect(snapObj.seen_at.toISOString()).toBe(readStartedAt.toISOString());

    const listed = await listDrift(tdb.appDb, actor, { open: true, limit: 100 }, { config });
    const driftRow = listed.items.find((item) => item.id === Number(drift.id));
    expect(driftRow?.account?.sourceState).toBe("disabled_by_dopusk");
  }, 30_000);

  it("refresh_snapshot links a GitLab account by the login of an identity account when oidcUidField is login", async () => {
    const gitlabStub = createGitLabStub({
      groups: [],
      projects: [],
      users: [
        {
          id: 301,
          username: "gl-by-login",
          name: "GL By Login",
          state: "active",
          email: null,
          identities: [{ provider: "keycloak", extern_uid: "snap.login" }],
        },
        {
          id: 302,
          username: "gl-by-subject",
          name: "GL By Subject",
          state: "active",
          email: null,
          identities: [{ provider: "keycloak", extern_uid: "subject-of-snap-login" }],
        },
      ],
    });
    const gitlabSystemId = (
      await tdb.ownerDb
        .insertInto("target_system")
        .values({ code: "gitlab-login", name: "GitLab Login", connector_type: "gitlab", mark: 1 })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    // The identity system (fake-sys) keeps the subject in external_id and the username in login.
    const personId = (
      await tdb.ownerDb
        .insertInto("person")
        .values({ login: "snap.login", full_name: "Snap Login", status: "active" })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: systemId,
        external_id: "subject-of-snap-login",
        login: "snap.login",
        person_id: personId,
        created_by_dopusk: false,
      })
      .execute();

    const connection = {
      baseUrl: gitlabStub.url,
      oidcProvider: "keycloak",
      oidcUidField: "login",
    };
    const config = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "fake-sys",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        FAKE_SECRET: "fake-connector-secret-999",
        GITLAB_LOGIN_TOKEN: gitlabStub.state.token,
      },
      {
        profile: "worker",
        yaml: [
          "app:",
          "  baseUrl: https://dopusk.example.com",
          "auth:",
          "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
          "  identitySystem: fake-sys",
          "systems:",
          "  - code: fake-sys",
          "    name: Fake System",
          "    type: fake",
          "    connection:",
          `      baseUrl: http://127.0.0.1:${fakeServer.port}`,
          "    secrets:",
          "      tokenEnv: FAKE_SECRET",
          "  - code: gitlab-login",
          "    name: GitLab Login",
          "    type: gitlab",
          "    connection:",
          `      baseUrl: ${connection.baseUrl}`,
          "      oidcProvider: keycloak",
          "      oidcUidField: login",
          "    secrets:",
          "      tokenEnv: GITLAB_LOGIN_TOKEN",
          "",
        ].join("\n"),
      },
    );
    const registry = registerSnapshotHandlers(createOutboxRegistry(), {
      config,
      resolveConnector: () =>
        createGitLabConnector({ connection, secrets: { tokenEnv: gitlabStub.state.token } }),
    });
    const runner = createWorkerRunner({
      db: tdb.appDb,
      boss: createWorkerBoss(tdb.appUrl),
      clock,
      registry,
      pollingIntervalSeconds: 0.5,
    });
    const actor = {
      kind: "user" as const,
      userId: "u-admin",
      personId: adminPersonId,
      login: "snap-admin",
      role: "admin" as const,
      locale: "en" as const,
    };

    await runner.start();
    try {
      const { taskId } = await requestSystemRefresh(tdb.appDb, apiBoss, actor, "gitlab-login");
      const row = await waitForTask(tdb, taskId);
      expect(row.status).toBe("done");
      expect(row.result).toMatchObject({ accounts: 2, accountsLinked: 1 });
    } finally {
      await runner.stop();
      gitlabStub.stop();
    }

    const linked = await tdb.ownerDb
      .selectFrom("external_account")
      .select(["external_id", "person_id"])
      .where("system_id", "=", gitlabSystemId)
      .execute();
    expect(Object.fromEntries(linked.map((row) => [row.external_id, row.person_id]))).toEqual({
      301: personId,
      302: null,
    });
  }, 30_000);

  it("auto-imports only default employee and guest accounts for auth.identitySystem when enabled, with zero notifications or extra tasks", async () => {
    const kcAutoSys = await tdb.ownerDb
      .insertInto("target_system")
      .values({ code: "kc-auto", name: "Keycloak Auto", connector_type: "keycloak", mark: 0 })
      .returning("id")
      .executeTakeFirstOrThrow();
    const kcOtherSys = await tdb.ownerDb
      .insertInto("target_system")
      .values({ code: "kc-other", name: "Keycloak Other", connector_type: "keycloak", mark: 1 })
      .returning("id")
      .executeTakeFirstOrThrow();

    await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "dup-login",
        full_name: "Dup Owner",
        email: "dup-owner@example.com",
        kind: "employee",
        status: "active",
      })
      .execute();

    const linkTarget = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "link-target",
        full_name: "Link Target",
        email: "link.target@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const emailHolder = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "email-holder",
        full_name: "Email Holder",
        email: "taken@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: kcAutoSys.id,
        external_id: "id-holder",
        login: "email-holder",
        person_id: emailHolder.id,
        created_by_dopusk: false,
      })
      .execute();

    const autoConfig = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "kc-auto",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        KC_AUTO_SECRET: "kc-auto-secret-value",
        KC_OTHER_SECRET: "kc-other-secret-value",
      },
      {
        profile: "worker",
        yaml: [
          "app:",
          "  baseUrl: https://dopusk.example.com",
          "auth:",
          "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
          "  identitySystem: kc-auto",
          "systems:",
          "  - code: kc-auto",
          "    name: Keycloak Auto",
          "    type: keycloak",
          "    connection:",
          "      baseUrl: https://idp.example.com",
          "      realm: main",
          "      import:",
          "        serviceAccounts: [svc-bot]",
          "        legacyAccounts: [legacy-user]",
          "        externalAccounts: [guest-user]",
          "        excludeAccounts: [excluded-user]",
          "    secrets:",
          "      clientSecretEnv: KC_AUTO_SECRET",
          "  - code: kc-other",
          "    name: Keycloak Other",
          "    type: keycloak",
          "    connection:",
          "      baseUrl: https://idp-other.example.com",
          "      realm: main",
          "    secrets:",
          "      clientSecretEnv: KC_OTHER_SECRET",
        ].join("\n"),
      },
    );

    const makeConnector = (
      accounts: Array<{ externalId: string; login: string; attrs: Record<string, unknown> }>,
    ) => {
      const fake = new FakeConnector({ accounts: [], groups: {}, roles: [], members: {} });
      return Object.assign(Object.create(fake), {
        describe: () => ({ type: "keycloak", capabilities: new Set() }),
        listObjects: async () =>
          accounts.map((acc) => ({
            kind: "account" as const,
            externalId: acc.externalId,
            name: acc.login,
            attrs: { login: acc.login, ...acc.attrs },
          })),
        listMembers: async () => [],
      });
    };

    const kcAutoConnector = makeConnector([
      {
        externalId: "id-holder",
        login: "email-holder",
        attrs: { enabled: true, email: "taken@example.com", emailVerified: true },
      },
      {
        externalId: "acc-emp",
        login: "new.emp",
        attrs: {
          enabled: true,
          email: "new.emp@example.com",
          emailVerified: true,
          firstName: "Maria",
          lastName: "Petrova",
        },
      },
      {
        externalId: "acc-unverified",
        login: "unverified.emp",
        attrs: { enabled: true, email: "unverified@example.com", emailVerified: false },
      },
      {
        externalId: "acc-guest",
        login: "guest-user",
        attrs: { enabled: true },
      },
      {
        externalId: "acc-link",
        login: "acc.link",
        attrs: { enabled: true, email: "link.target@example.com", emailVerified: true },
      },
      {
        externalId: "acc-link-2",
        login: "acc.link.disabled",
        attrs: { enabled: false, email: "link.target@example.com", emailVerified: true },
      },
      {
        externalId: "acc-dup",
        login: "dup-login",
        attrs: { enabled: true },
      },
      {
        externalId: "acc-svc",
        login: "svc-bot",
        attrs: { enabled: true },
      },
      {
        externalId: "acc-legacy-rule",
        login: "legacy-user",
        attrs: { enabled: true },
      },
      {
        externalId: "acc-legacy-email",
        login: "second.taken",
        attrs: { enabled: true, email: "taken@example.com", emailVerified: true },
      },
      {
        externalId: "acc-disabled",
        login: "disabled.user",
        attrs: { enabled: false },
      },
      {
        externalId: "acc-excluded",
        login: "excluded-user",
        attrs: { enabled: true },
      },
    ]);
    const kcOtherConnector = makeConnector([
      {
        externalId: "other-emp",
        login: "other.emp",
        attrs: { enabled: true, email: "other.emp@example.com", emailVerified: true },
      },
    ]);

    const registry = registerSnapshotHandlers(createOutboxRegistry(), {
      config: autoConfig,
      resolveConnector: (code) => (code === "kc-auto" ? kcAutoConnector : kcOtherConnector),
      faviconFetch: async () => new Response(null, { status: 404 }),
    });
    const runner = createWorkerRunner({
      db: tdb.appDb,
      boss: createWorkerBoss(tdb.appUrl),
      clock,
      registry,
      pollingIntervalSeconds: 0.5,
    });
    const actor = {
      kind: "user" as const,
      userId: "u-admin",
      personId: adminPersonId,
      login: "snap-admin",
      role: "admin" as const,
      locale: "en" as const,
    };

    const countRows = async () => {
      const notifRow = await tdb.ownerDb
        .selectFrom("notification")
        .select(({ fn }) => fn.countAll<number | string>().as("count"))
        .executeTakeFirstOrThrow();
      const taskRow = await tdb.ownerDb
        .selectFrom("outbox_task")
        .select(({ fn }) => fn.countAll<number | string>().as("count"))
        .executeTakeFirstOrThrow();
      return { notifications: Number(notifRow.count), tasks: Number(taskRow.count) };
    };

    await runner.start();
    try {
      // 1. Default (peopleImportAuto = false): creates nobody.
      const beforeDisabled = await countRows();
      const disabledRefresh = await requestSystemRefresh(tdb.appDb, apiBoss, actor, "kc-auto");
      const disabledRow = await waitForTask(tdb, disabledRefresh.taskId);
      expect(disabledRow.status).toBe("done");
      expect(disabledRow.result).toMatchObject({ peopleCreated: 0, peopleLinked: 0 });
      const unlinkedDisabled = await tdb.ownerDb
        .selectFrom("external_account")
        .select("external_id")
        .where("system_id", "=", kcAutoSys.id)
        .where("person_id", "is", null)
        .execute();
      expect(unlinkedDisabled).toHaveLength(11);
      expect(await countRows()).toEqual({
        notifications: beforeDisabled.notifications,
        tasks: beforeDisabled.tasks + 1,
      });

      // 2. Enable peopleImportAuto: non-identity system creates nobody.
      await updateAdminSettings(
        tdb.appDb,
        actor,
        { revision: 1, settings: { peopleImportAuto: true } },
        { clock },
      );
      const beforeOther = await countRows();
      const otherRefresh = await requestSystemRefresh(tdb.appDb, apiBoss, actor, "kc-other");
      const otherRow = await waitForTask(tdb, otherRefresh.taskId);
      expect(otherRow.status).toBe("done");
      expect(otherRow.result).toMatchObject({ peopleCreated: 0, peopleLinked: 0 });
      const otherAcc = await tdb.ownerDb
        .selectFrom("external_account")
        .select("person_id")
        .where("system_id", "=", kcOtherSys.id)
        .where("external_id", "=", "other-emp")
        .executeTakeFirstOrThrow();
      expect(otherAcc.person_id).toBeNull();
      expect(await countRows()).toEqual({
        notifications: beforeOther.notifications,
        tasks: beforeOther.tasks + 1,
      });

      // 3. Identity system with peopleImportAuto = true: imports default employee/guest rows only.
      const beforeAuto = await countRows();
      const autoRefresh = await requestSystemRefresh(tdb.appDb, apiBoss, actor, "kc-auto");
      const autoRow = await waitForTask(tdb, autoRefresh.taskId);
      expect(autoRow.status).toBe("done");
      expect(autoRow.result).toMatchObject({ peopleCreated: 3, peopleLinked: 1 });
      expect(await countRows()).toEqual({
        notifications: beforeAuto.notifications,
        tasks: beforeAuto.tasks + 1,
      });

      const autoAccounts = await tdb.ownerDb
        .selectFrom("external_account")
        .select(["external_id", "person_id", "person_imported_at", "synced_email"])
        .where("system_id", "=", kcAutoSys.id)
        .execute();
      const byExtId = new Map(autoAccounts.map((row) => [row.external_id, row]));

      const empId = byExtId.get("acc-emp")?.person_id;
      const unverifiedId = byExtId.get("acc-unverified")?.person_id;
      const guestId = byExtId.get("acc-guest")?.person_id;
      if (!empId || !unverifiedId || !guestId) {
        throw new Error("Expected auto-imported people to be linked");
      }
      expect(byExtId.get("acc-emp")?.person_imported_at).toBeInstanceOf(Date);
      expect(byExtId.get("acc-emp")?.synced_email).toBe("new.emp@example.com");
      expect(byExtId.get("acc-unverified")?.person_imported_at).toBeInstanceOf(Date);
      expect(byExtId.get("acc-guest")?.person_imported_at).toBeInstanceOf(Date);
      expect(byExtId.get("acc-link")?.person_id).toBe(linkTarget.id);
      expect(byExtId.get("acc-link")?.person_imported_at).toBeNull();

      for (const skippedId of [
        "acc-dup",
        "acc-svc",
        "acc-legacy-rule",
        "acc-legacy-email",
        "acc-disabled",
        "acc-excluded",
        "acc-link-2",
      ]) {
        expect(byExtId.get(skippedId)?.person_id).toBeNull();
      }

      const createdPeople = await tdb.ownerDb
        .selectFrom("person")
        .select(["id", "login", "kind", "status", "email"])
        .where("id", "in", [empId, unverifiedId, guestId])
        .execute();
      expect(createdPeople).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: empId,
            login: "new.emp",
            kind: "employee",
            status: "active",
            email: "new.emp@example.com",
          }),
          expect.objectContaining({
            id: unverifiedId,
            login: "unverified.emp",
            kind: "employee",
            status: "active",
            email: null,
          }),
          expect.objectContaining({
            id: guestId,
            login: "guest-user",
            kind: "guest",
            status: "active",
            email: null,
          }),
        ]),
      );

      const importedAudits = await tdb.ownerDb
        .selectFrom("audit_event")
        .select(["actor_kind", "actor_login", "object_id", "details"])
        .where("action", "=", "person.imported")
        .where("object_id", "in", [empId, unverifiedId, guestId, linkTarget.id])
        .execute();
      expect(importedAudits).toHaveLength(4);
      for (const entry of importedAudits) {
        expect(entry.actor_kind).toBe("system");
        expect(entry.actor_login).toBe("system");
        expect(entry.details).toMatchObject({ source: "auto", system: "kc-auto" });
      }
    } finally {
      await runner.stop();
    }
  }, 30_000);
});
