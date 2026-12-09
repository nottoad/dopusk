import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AppConfig, loadConfig } from "@dopusk/config";
import type {
  ConnectionCheck,
  Connector,
  ConnectorContext,
  ConnectorRegistry,
} from "@dopusk/connector-kit";
import { FakeConnector } from "@dopusk/connector-kit/testing";
import { createOutboxRegistry, getPanelSystem, TaskError } from "@dopusk/core";
import type { DopuskDatabase, Json } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import {
  type ConnectorRegistryOptions,
  createPanelSystemConnectorResolver,
} from "../src/connectors";
import { registerSnapshotHandlers } from "../src/handlers/snapshot";
import { PanelSystemHostNotAllowedError } from "../src/panel-secrets";

const TOKEN = "panel-worker-secret-value-0123456789abcdef";
const OAUTH_SECRET = "panel-worker-oauth-secret-0123456789abcdef";
const NOT_ALLOWED = "Panel system address is not in panelSystems.allowedHosts";

interface SeenRequest {
  url: string;
  body: string;
  headers: Record<string, string>;
}

describe("worker connection check of a panel system", () => {
  let tdb: TestDatabase;
  let db: DopuskDatabase;
  let secretsDir: string;
  let clock: ManualClock;
  let requests: SeenRequest[];
  let onRequest: (() => Promise<void>) | undefined;
  const originalFetch = globalThis.fetch;

  const loadWorkerConfig = (allowedHosts: readonly string[], enabled = true): AppConfig =>
    loadConfig(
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
          "systems:",
          "  - code: fake-sys",
          "    name: Fake System",
          "    type: fake",
          "    connection: {}",
          "    secrets:",
          "      tokenEnv: FAKE_SECRET",
          "panelSystems:",
          `  enabled: ${enabled}`,
          `  secretsDir: ${secretsDir}`,
          "  allowedHosts:",
          ...allowedHosts.map((host) => `    - "${host}"`),
          "",
        ].join("\n"),
      },
    );

  const insertPanelSystem = (values: {
    code: string;
    connector_type: string;
    panel_connection_json: Json;
    panel_secret_refs_json: Json;
  }): Promise<string> =>
    tdb.ownerDb
      .insertInto("target_system")
      .values({
        name: values.code,
        mark: 1,
        source: "panel",
        panel_status: "draft",
        reconcile_ceiling: "observe",
        panel_scope_json: null,
        last_checked_at: null,
        last_check_ok: null,
        ...values,
      })
      .returning("id")
      .executeTakeFirstOrThrow()
      .then((row) => row.id);

  let inserted = 0;
  const gitlab = (baseUrl = "https://gitlab.example.com") => ({
    code: `gitlab-${++inserted}`,
    connector_type: "gitlab",
    panel_connection_json: { baseUrl } as Json,
    panel_secret_refs_json: { tokenEnv: "gitlab-main.token" } as Json,
  });

  // Every handler is registered the way createWorker does it; a configured system must never be
  // asked for a panel system.
  const run = (
    operation: "check_connection" | "refresh_snapshot",
    config: AppConfig,
    systemId: string,
    connectors?: (options: ConnectorRegistryOptions) => ConnectorRegistry,
  ) => {
    const registry = registerSnapshotHandlers(createOutboxRegistry(), {
      config,
      resolveConnector: () => {
        throw new Error("A panel system must not be resolved from the configuration");
      },
      resolvePanelConnector: createPanelSystemConnectorResolver({
        db,
        config,
        clock,
        ...(connectors ? { registry: connectors } : {}),
      }),
    });
    const handler = registry.getInternal(operation);
    if (!handler) throw new Error(`Missing ${operation} handler`);
    return handler.execute(
      {
        id: "930001",
        operation,
        grant_id: null,
        person_id: null,
        system_id: systemId,
        entitlement_id: null,
        notification_id: null,
        drift_event_id: null,
        payload: {},
        idempotency_key: `${operation}:${systemId}`,
        status: "queued",
        attempts: 1,
        last_error: null,
        result: null,
        requested_by: null,
        created_at: clock.now(),
        finished_at: null,
      },
      {
        db,
        clock,
        signal: new AbortController().signal,
        attempt: 1,
        retryCount: 0,
        retryLimit: 1,
      },
    );
  };

  const refusal = async (promise: Promise<unknown>): Promise<TaskError> => {
    const error = await promise.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TaskError);
    return error as TaskError;
  };

  const bodiesWithSecret = (secret: string): SeenRequest[] =>
    requests.filter(
      (request) =>
        request.body.includes(secret) || JSON.stringify(request.headers).includes(secret),
    );

  beforeAll(async () => {
    tdb = await createTestDatabase();
    db = tdb.appDb;
    secretsDir = await mkdtemp(join(tmpdir(), "dopusk-worker-panel-"));
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const headers: Record<string, string> = {};
        for (const [name, value] of Object.entries(init?.headers ?? {})) {
          headers[name] = String(value);
        }
        const body = init?.body;
        requests.push({
          url,
          body:
            typeof body === "string"
              ? body
              : body instanceof URLSearchParams
                ? body.toString()
                : "",
          headers,
        });
        await onRequest?.();
        if (url === "https://api.tailscale.com/api/v2/oauth/token") {
          return Response.json({
            access_token: "tskey-api-panel-worker-access-token",
            token_type: "Bearer",
            expires_in: 7776000,
          });
        }
        if (url === "https://gitlab.example.com/api/v4/version") {
          return Response.json({ version: "17.0.0" });
        }
        if (url === "https://gitlab.example.com/api/v4/personal_access_tokens/self") {
          return Response.json({ scopes: ["api"], expires_at: "2027-01-01" });
        }
        return Response.json({});
      },
      { preconnect: () => {} },
    );
  }, 120_000);

  beforeEach(() => {
    requests = [];
    onRequest = undefined;
    clock = new ManualClock("2026-06-15T12:00:00.000Z");
  });

  afterAll(async () => {
    globalThis.fetch = originalFetch;
    await rm(secretsDir, { recursive: true, force: true });
    await tdb?.stop();
  }, 60_000);

  it("reads the credential file, sends it only to the allowed host and records the check", async () => {
    const systemId = await insertPanelSystem(gitlab());
    await writeFile(join(secretsDir, "gitlab-main.token"), `${TOKEN}\n`);

    const result = await run(
      "check_connection",
      loadWorkerConfig(["gitlab.example.com"]),
      systemId,
    );

    expect(result).toEqual({
      ok: true,
      reachable: true,
      version: "17.0.0",
      missingPermissions: [],
      warnings: [],
      checkedAt: "2026-06-15T12:00:00.000Z",
      secrets: { tokenEnv: "found" },
      credentialRefs: { tokenEnv: "gitlab-main.token" },
    });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(requests.map((request) => request.url)).toEqual([
      "https://gitlab.example.com/api/v4/version",
      "https://gitlab.example.com/api/v4/personal_access_tokens/self",
      "https://gitlab.example.com/api/v4/application/settings",
    ]);
    expect(bodiesWithSecret(TOKEN)).toHaveLength(requests.length);
    expect(await getPanelSystem(db, Number(systemId))).toMatchObject({
      status: "draft",
      lastCheckOk: true,
      lastCheckedAt: "2026-06-15T12:00:00.000Z",
    });
  });

  it("reports a missing credential file, sends nothing and records a failed check", async () => {
    const systemId = await insertPanelSystem({
      ...gitlab(),
      panel_secret_refs_json: { tokenEnv: "absent.token" },
    });

    const result = await run(
      "check_connection",
      loadWorkerConfig(["gitlab.example.com"]),
      systemId,
    );

    expect(result).toMatchObject({
      ok: false,
      reachable: false,
      error: { code: "system_denied" },
      checkedAt: "2026-06-15T12:00:00.000Z",
      secrets: { tokenEnv: "missing" },
      credentialRefs: { tokenEnv: "absent.token" },
    });
    expect(requests).toEqual([]);
    expect(await getPanelSystem(db, Number(systemId))).toMatchObject({
      status: "draft",
      lastCheckOk: false,
    });
  });

  it("refuses a stored address outside the allowlist before the credential leaves the worker", async () => {
    const systemId = await insertPanelSystem(gitlab("https://gitlab.other.test"));
    await writeFile(join(secretsDir, "gitlab-main.token"), TOKEN);

    const error = await refusal(
      run("check_connection", loadWorkerConfig(["gitlab.example.com"]), systemId),
    );

    expect(error).toMatchObject({ kind: "permanent", code: "system_denied", message: NOT_ALLOWED });
    expect(requests).toEqual([]);
    expect(await getPanelSystem(db, Number(systemId))).toMatchObject({ lastCheckOk: null });
  });

  it("guards the fixed API host of a connector whose connection carries no address", async () => {
    const systemId = await insertPanelSystem({
      code: "tailnet",
      connector_type: "tailscale",
      panel_connection_json: { oauthClientId: "client-1" },
      panel_secret_refs_json: { oauthClientSecretEnv: "tailscale.key" },
    });
    await writeFile(join(secretsDir, "tailscale.key"), OAUTH_SECRET);

    const refused = await refusal(
      run("check_connection", loadWorkerConfig(["gitlab.example.com"]), systemId),
    );
    expect(refused).toMatchObject({ kind: "permanent", message: NOT_ALLOWED });
    expect(requests).toEqual([]);
    expect(await getPanelSystem(db, Number(systemId))).toMatchObject({ lastCheckOk: null });

    requests = [];
    await run("check_connection", loadWorkerConfig(["api.tailscale.com"]), systemId).catch(
      () => {},
    );
    expect(requests[0]?.url).toBe("https://api.tailscale.com/api/v2/oauth/token");
    expect(bodiesWithSecret(OAUTH_SECRET).length).toBeGreaterThan(0);
    expect(requests.map((request) => new URL(request.url).hostname)).toEqual(
      requests.map(() => "api.tailscale.com"),
    );
  });

  it("discards the result when the system changed while the check ran", async () => {
    const systemId = await insertPanelSystem(gitlab());
    await writeFile(join(secretsDir, "gitlab-main.token"), TOKEN);
    onRequest = async () => {
      onRequest = undefined;
      await tdb.ownerDb
        .updateTable("target_system")
        .set({ panel_secret_refs_json: { tokenEnv: "replaced.token" } })
        .where("id", "=", systemId)
        .execute();
    };

    const result = await run(
      "check_connection",
      loadWorkerConfig(["gitlab.example.com"]),
      systemId,
    );

    expect(result).toEqual({ ok: false, stale: true, checkedAt: "2026-06-15T12:00:00.000Z" });
    expect(await getPanelSystem(db, Number(systemId))).toMatchObject({
      credentialRefs: { tokenEnv: "replaced.token" },
      lastCheckedAt: null,
      lastCheckOk: null,
    });
  });

  it("hands the connector the stored connection with its scope, the credential values and the guard", async () => {
    const systemId = await tdb.ownerDb
      .insertInto("target_system")
      .values({
        code: "gitlab-scoped",
        name: "GitLab scoped",
        connector_type: "gitlab",
        mark: 1,
        source: "panel",
        panel_status: "enabled",
        reconcile_ceiling: "observe",
        panel_connection_json: { baseUrl: "https://gitlab.example.com" },
        panel_scope_json: { groups: ["platform"] },
        panel_secret_refs_json: { tokenEnv: "scoped.token" },
        last_checked_at: clock.now(),
        last_check_ok: true,
      })
      .returning("id")
      .executeTakeFirstOrThrow()
      .then((row) => row.id);
    await writeFile(join(secretsDir, "scoped.token"), TOKEN);
    let received: { context: ConnectorContext; guard: unknown } | undefined;
    const resolver = createPanelSystemConnectorResolver({
      db,
      config: loadWorkerConfig(["gitlab.example.com"]),
      clock,
      registry: (options: ConnectorRegistryOptions) => ({
        gitlab: (context: ConnectorContext): Connector => {
          received = { context, guard: options.fetch };
          throw new Error("The connector itself is built by the default registry");
        },
      }),
    });

    await resolver(systemId).catch(() => {});

    expect(received?.context).toEqual({
      connection: { baseUrl: "https://gitlab.example.com", scope: { groups: ["platform"] } },
      secrets: { tokenEnv: TOKEN },
    });
    const guard = received?.guard;
    expect(guard).toBeTypeOf("function");
    await expect(
      (guard as (url: string, init: RequestInit) => Promise<Response>)(
        "https://api.github.com/app/installations",
        {},
      ),
    ).rejects.toBeInstanceOf(PanelSystemHostNotAllowedError);
    expect(requests).toEqual([]);
  });

  it("names the allowlist when a connector fails after the guard turned its request down", async () => {
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    await writeFile(join(secretsDir, "github-main.pem"), privateKey);
    const systemId = await insertPanelSystem({
      code: "github-main",
      connector_type: "github",
      panel_connection_json: {
        baseUrl: "https://api.github.com",
        org: "example-org",
        appId: 12345,
      },
      panel_secret_refs_json: { privateKeyEnv: "github-main.pem" },
    });

    const error = await refusal(
      run("check_connection", loadWorkerConfig(["gitlab.example.com"]), systemId),
    );

    expect(error).toMatchObject({ kind: "permanent", code: "system_denied", message: NOT_ALLOWED });
    expect(requests).toEqual([]);
    expect(await getPanelSystem(db, Number(systemId))).toMatchObject({ lastCheckOk: null });
  });

  it("masks the credential file values in the failure of a connection check", async () => {
    const systemId = await insertPanelSystem(gitlab());
    await writeFile(join(secretsDir, "gitlab-main.token"), TOKEN);
    class LeakyConnector extends FakeConnector {
      override async check(): Promise<ConnectionCheck> {
        throw new Error(`upstream rejected ${TOKEN}`);
      }
    }

    const error = await refusal(
      run("check_connection", loadWorkerConfig(["gitlab.example.com"]), systemId, () => ({
        gitlab: () => new LeakyConnector(),
      })),
    );

    expect(error.message).toContain("upstream rejected");
    expect(error.message).not.toContain(TOKEN);
  });

  it("runs no operation of a panel system but its connection check", async () => {
    const systemId = await insertPanelSystem(gitlab());
    await writeFile(join(secretsDir, "gitlab-main.token"), TOKEN);

    const error = await refusal(
      run("refresh_snapshot", loadWorkerConfig(["gitlab.example.com"]), systemId),
    );

    expect(error).toMatchObject({ kind: "permanent", code: "unknown" });
    expect(error.message).toContain("is a panel system");
    expect(requests).toEqual([]);
  });

  it("refuses the check while panel systems are disabled in the installation configuration", async () => {
    const systemId = await insertPanelSystem(gitlab());
    await writeFile(join(secretsDir, "gitlab-main.token"), TOKEN);

    const error = await refusal(
      run("check_connection", loadWorkerConfig(["gitlab.example.com"], false), systemId),
    );

    expect(error).toMatchObject({
      kind: "permanent",
      code: "system_denied",
      message: "Panel systems are disabled in the installation configuration",
    });
    expect(requests).toEqual([]);
  });
});
