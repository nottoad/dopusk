import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import {
  type ConnectorAccount,
  ConnectorError,
  type ConnectorSchema,
  type CreateServiceAccountOptions,
  type ExternalRef,
  type ServiceAccountResult,
} from "@dopusk/connector-kit";
import { FakeConnector } from "@dopusk/connector-kit/testing";
import { createOutbox, createOutboxRegistry } from "@dopusk/core";
import {
  createApiBoss,
  grantAppRolePrivileges,
  migratePgBoss,
  syncTargetSystems,
} from "@dopusk/db";
import {
  initObservability,
  type ObservabilityRuntime,
  type SpanProcessorLike,
} from "@dopusk/observability";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { registerGrantHandlers } from "../src/handlers/grants";

const SPAN_STATUS_OK = 1;
const SPAN_STATUS_ERROR = 2;
const CONNECTOR_SECRET = "super-secret-kc-token-7a6b5c";

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_APP_LANGUAGE: "en",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "worker-grants-obs-session-secret-32b",
  DOPUSK_OIDC_CLIENT_SECRET: "worker-grants-obs-oidc-secret",
  DOPUSK_KEYCLOAK_CLIENT_SECRET: CONNECTOR_SECRET,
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
      clientId: dopusk-svc
    secrets:
      clientSecretEnv: DOPUSK_KEYCLOAK_CLIENT_SECRET
    reconcileCeiling: enforce
notify:
  channels:
    - name: test-log
      adapter: log
  routes:
    "*": test-log
outbox:
  retryLimit: 1
  retryDelay: 1s
  retryDelayMax: 1s
`;

interface RecordedSpan {
  name: string;
  spanId: string;
  parentSpanId: string | undefined;
  status: { code: number; message?: string };
  attributes: Record<string, unknown>;
  events: Array<{ name: string; attributes: Record<string, unknown> }>;
}

function createRecordingSpanProcessor(): {
  processor: SpanProcessorLike;
  spans: RecordedSpan[];
} {
  const spans: RecordedSpan[] = [];
  const processor: SpanProcessorLike = {
    onStart: () => {},
    onEnd: (span) => {
      spans.push({
        name: span.name,
        spanId: span.spanContext().spanId,
        parentSpanId: span.parentSpanContext?.spanId,
        status: {
          code: span.status.code,
          ...(span.status.message !== undefined ? { message: span.status.message } : {}),
        },
        attributes: { ...span.attributes },
        events: span.events.map((event) => ({
          name: event.name,
          attributes: { ...(event.attributes ?? {}) },
        })),
      });
    },
    forceFlush: async () => {},
    shutdown: async () => {},
  };
  return { processor, spans };
}

class ObsConnector extends FakeConnector {
  failGrantWith: ConnectorError | undefined;
  failRevokeWith: ConnectorError | undefined;
  failCreateServiceAccountWith: ConnectorError | undefined;

  override describe(): ConnectorSchema<ExternalRef> {
    const base = super.describe();
    return {
      ...base,
      capabilities: [...new Set([...base.capabilities, "credentials" as const])],
    };
  }

  override async grant(
    account: ConnectorAccount,
    ref: ExternalRef,
    options?: { expiresAt?: Date },
  ) {
    if (this.failGrantWith) {
      throw this.failGrantWith;
    }
    return super.grant(account, ref, options);
  }

  override async revoke(account: ConnectorAccount, ref: ExternalRef) {
    if (this.failRevokeWith) {
      throw this.failRevokeWith;
    }
    return super.revoke(account, ref);
  }

  async createServiceAccount(
    _ref: ExternalRef,
    options: CreateServiceAccountOptions,
  ): Promise<ServiceAccountResult> {
    if (this.failCreateServiceAccountWith) {
      throw this.failCreateServiceAccountWith;
    }
    return {
      result: "changed",
      account: { externalId: `bot-${options.name}`, login: options.name },
      credentialId: `cred-${options.name}`,
      expiresAt: options.expiresAt ?? new Date("2026-12-21T10:00:00.000Z"),
    };
  }
}

function makeSecretConnectorError(message: string): ConnectorError {
  const err = new ConnectorError("retryable", "system_unavailable", message);
  err.stack = `ConnectorError: ${message}\n    at leaked (${CONNECTOR_SECRET}:1:1)`;
  return err;
}

describe("worker grant connector tracing observability", () => {
  let tdb: TestDatabase;
  let apiBoss: ReturnType<typeof createApiBoss>;
  let config: AppConfig;
  let systemId: string;
  let personId: string;
  let servicePersonId: string;
  let entId: string;
  let activeRuntime: ObservabilityRuntime | undefined;
  const clock = new ManualClock("2026-12-21T10:00:00.000Z");

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);

    config = loadConfig(TEST_ENV, { profile: "worker", yaml: TEST_YAML });
    apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();

    await syncTargetSystems(tdb.appDb, config.systems);
    systemId = (
      await tdb.appDb
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "keycloak")
        .executeTakeFirstOrThrow()
    ).id;

    personId = (
      await tdb.appDb
        .insertInto("person")
        .values({ login: "obs.alice", full_name: "Obs Alice", email: "obs.alice@example.com" })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

    await tdb.appDb
      .insertInto("external_account")
      .values({ system_id: systemId, external_id: "u-obs-1", person_id: personId })
      .execute();

    servicePersonId = (
      await tdb.appDb
        .insertInto("person")
        .values({
          login: "obs-svc-bot",
          full_name: "Obs Service Bot",
          kind: "service",
          status: "active",
          purpose: "CI deploy bot",
          owner_id: personId,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

    entId = (
      await tdb.appDb
        .insertInto("entitlement")
        .values({
          system_id: systemId,
          code: "obs-group",
          name: "Obs Group",
          external_ref: { object: "group:obs" },
          reconcile_mode: "enforce",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
  }, 60_000);

  afterEach(async () => {
    await activeRuntime?.shutdown();
    activeRuntime = undefined;
  });

  afterAll(async () => {
    await apiBoss?.stop().catch(() => {});
    await tdb?.stop();
  });

  it("wraps grant, revoke, and createServiceAccount in traceConnectorCall spans with redacted errors and preserves metrics", async () => {
    const { processor, spans } = createRecordingSpanProcessor();
    activeRuntime = await initObservability({
      component: "worker",
      config,
      enableMetricsServer: false,
      secretValues: [CONNECTOR_SECRET],
      writeLogLine: () => {},
      extraSpanProcessors: [processor],
    });

    const connector = new ObsConnector({
      accounts: [{ externalId: "u-obs-1" }],
      groups: { "group:obs": "Obs Group" },
      members: { "group:obs": [] },
    });

    const handler = registerGrantHandlers(createOutboxRegistry(), {
      config,
      boss: apiBoss,
      resolveConnector: () => connector,
      secretValues: [CONNECTOR_SECRET],
      onSecretRejected: async () => {},
    }).getInternal("sync_grant");
    if (!handler) throw new Error("missing sync_grant handler");

    const outbox = createOutbox({ boss: apiBoss });
    const ctx = {
      db: tdb.appDb,
      clock,
      signal: new AbortController().signal,
      attempt: 1,
      retryCount: 0,
      retryLimit: 2,
    };

    const runGrantTask = async (
      targetPersonId: string,
      status: "pending" | "revoking",
      extra?: { revoke_reason?: string },
    ) => {
      const existingGrants = await tdb.appDb
        .selectFrom("access_grant")
        .select("id")
        .where("person_id", "=", targetPersonId)
        .where("entitlement_id", "=", entId)
        .execute();
      if (existingGrants.length > 0) {
        const ids = existingGrants.map((g) => g.id);
        await tdb.ownerDb.deleteFrom("outbox_task").where("grant_id", "in", ids).execute();
        await tdb.ownerDb.deleteFrom("access_grant").where("id", "in", ids).execute();
      }
      const grant = await tdb.appDb
        .insertInto("access_grant")
        .values({
          person_id: targetPersonId,
          entitlement_id: entId,
          origin: "import",
          status,
          valid_from: clock.now(),
          ...(extra?.revoke_reason ? { revoke_reason: extra.revoke_reason } : {}),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const task = await tdb.appDb.transaction().execute((trx) =>
        outbox.enqueue(trx, {
          operation: "sync_grant",
          grantId: grant.id,
          grantStatus: status,
          idempotencyKey: `obs-${targetPersonId}-${status}-${Math.random()}`,
        }),
      );
      const row = await tdb.appDb
        .selectFrom("outbox_task")
        .selectAll()
        .where("id", "=", task.id)
        .executeTakeFirstOrThrow();
      const tracer = activeRuntime?.tracer;
      if (!tracer) throw new Error("missing tracer");
      return tracer.startActiveSpan("process sync_grant", async (parentSpan) => {
        const parentSpanId = parentSpan.spanContext().spanId;
        try {
          const outcome = await handler.execute(row, ctx);
          return { outcome, parentSpanId };
        } finally {
          parentSpan.end();
        }
      });
    };

    const runGrantTaskExpectError = async (
      targetPersonId: string,
      status: "pending" | "revoking",
      extra?: { revoke_reason?: string },
    ): Promise<{ error: unknown; parentSpanId: string }> => {
      let capturedParentSpanId = "";
      const existingGrants = await tdb.appDb
        .selectFrom("access_grant")
        .select("id")
        .where("person_id", "=", targetPersonId)
        .where("entitlement_id", "=", entId)
        .execute();
      if (existingGrants.length > 0) {
        const ids = existingGrants.map((g) => g.id);
        await tdb.ownerDb.deleteFrom("outbox_task").where("grant_id", "in", ids).execute();
        await tdb.ownerDb.deleteFrom("access_grant").where("id", "in", ids).execute();
      }
      const grant = await tdb.appDb
        .insertInto("access_grant")
        .values({
          person_id: targetPersonId,
          entitlement_id: entId,
          origin: "import",
          status,
          valid_from: clock.now(),
          ...(extra?.revoke_reason ? { revoke_reason: extra.revoke_reason } : {}),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const task = await tdb.appDb.transaction().execute((trx) =>
        outbox.enqueue(trx, {
          operation: "sync_grant",
          grantId: grant.id,
          grantStatus: status,
          idempotencyKey: `obs-${targetPersonId}-${status}-${Math.random()}`,
        }),
      );
      const row = await tdb.appDb
        .selectFrom("outbox_task")
        .selectAll()
        .where("id", "=", task.id)
        .executeTakeFirstOrThrow();
      const tracer = activeRuntime?.tracer;
      if (!tracer) throw new Error("missing tracer");
      let caughtError: unknown;
      await tracer.startActiveSpan("process sync_grant", async (parentSpan) => {
        capturedParentSpanId = parentSpan.spanContext().spanId;
        try {
          await handler.execute(row, ctx);
        } catch (err) {
          caughtError = err;
        } finally {
          parentSpan.end();
        }
      });
      return { error: caughtError, parentSpanId: capturedParentSpanId };
    };

    // 1. grant failure with secret
    connector.failGrantWith = makeSecretConnectorError(`grant failed with ${CONNECTOR_SECRET}`);
    const grantRun = await runGrantTaskExpectError(personId, "pending");
    expect(grantRun.error).toBeInstanceOf(Error);
    expect((grantRun.error as Error).message).toBe("grant failed with ***");

    const grantSpan = spans.find((s) => s.name === "connector.keycloak.grant");
    expect(grantSpan).toBeDefined();
    expect(grantSpan?.parentSpanId).toBe(grantRun.parentSpanId);
    expect(grantSpan?.attributes["dopusk.system"]).toBe("keycloak");
    expect(grantSpan?.attributes["dopusk.operation"]).toBe("grant");
    expect(grantSpan?.status.code).toBe(SPAN_STATUS_ERROR);
    expect(grantSpan?.status.message).toBe("grant failed with ***");
    const grantExEvent = grantSpan?.events.find((e) => e.name === "exception");
    expect(grantExEvent?.attributes["exception.type"]).toBe("ConnectorError");
    expect(grantExEvent?.attributes["exception.message"]).toBe("grant failed with ***");
    expect(grantExEvent?.attributes["exception.stacktrace"]).toBeUndefined();
    expect(JSON.stringify(grantSpan)).not.toContain(CONNECTOR_SECRET);

    // 2. revoke failure with secret
    connector.failRevokeWith = makeSecretConnectorError(`revoke failed with ${CONNECTOR_SECRET}`);
    const revokeFailRun = await runGrantTaskExpectError(personId, "revoking", {
      revoke_reason: "manual",
    });
    expect(revokeFailRun.error).toBeInstanceOf(Error);

    const revokeFailSpan = spans.find((s) => s.name === "connector.keycloak.revoke");
    expect(revokeFailSpan).toBeDefined();
    expect(revokeFailSpan?.parentSpanId).toBe(revokeFailRun.parentSpanId);
    expect(revokeFailSpan?.status.code).toBe(SPAN_STATUS_ERROR);
    expect(revokeFailSpan?.status.message).toBe("revoke failed with ***");
    const revokeExEvent = revokeFailSpan?.events.find((e) => e.name === "exception");
    expect(revokeExEvent?.attributes["exception.message"]).toBe("revoke failed with ***");
    expect(revokeExEvent?.attributes["exception.stacktrace"]).toBeUndefined();
    expect(JSON.stringify(revokeFailSpan)).not.toContain(CONNECTOR_SECRET);

    // 3. revoke success
    connector.failRevokeWith = undefined;
    const revokeOkRun = await runGrantTask(personId, "revoking", { revoke_reason: "manual" });
    const revokeSpans = spans.filter((s) => s.name === "connector.keycloak.revoke");
    expect(revokeSpans).toHaveLength(2);
    expect(revokeSpans[1]?.parentSpanId).toBe(revokeOkRun.parentSpanId);
    expect(revokeSpans[1]?.status.code).toBe(SPAN_STATUS_OK);

    // 4. createServiceAccount failure with secret
    connector.failCreateServiceAccountWith = makeSecretConnectorError(
      `create svc failed with ${CONNECTOR_SECRET}`,
    );
    const createSvcRun = await runGrantTaskExpectError(servicePersonId, "pending");
    expect(createSvcRun.error).toBeInstanceOf(Error);
    expect((createSvcRun.error as Error).message).toBe("create svc failed with ***");

    const createSvcSpan = spans.find((s) => s.name === "connector.keycloak.createServiceAccount");
    expect(createSvcSpan).toBeDefined();
    expect(createSvcSpan?.parentSpanId).toBe(createSvcRun.parentSpanId);
    expect(createSvcSpan?.status.code).toBe(SPAN_STATUS_ERROR);
    expect(createSvcSpan?.status.message).toBe("create svc failed with ***");
    const createSvcExEvent = createSvcSpan?.events.find((e) => e.name === "exception");
    expect(createSvcExEvent?.attributes["exception.message"]).toBe("create svc failed with ***");
    expect(createSvcExEvent?.attributes["exception.stacktrace"]).toBeUndefined();
    expect(JSON.stringify(createSvcSpan)).not.toContain(CONNECTOR_SECRET);

    // Verify recordConnectorError counter recorded all 3 failures.
    const metricsText = await activeRuntime.collectMetricsText();
    expect(metricsText).toContain(
      'dopusk_connector_errors_total{system="keycloak",kind="retryable"} 3',
    );
  }, 60_000);
});
