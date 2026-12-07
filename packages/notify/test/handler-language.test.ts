import { describe, expect, it } from "bun:test";
import { loadConfig } from "@dopusk/config";
import { type OutboxHandlerContext, type OutboxTaskFor, TaskError } from "@dopusk/core";
import type { DB } from "@dopusk/db";
import {
  type CompiledQuery,
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type QueryResult,
} from "kysely";
import { createNotifyOutboxHandler } from "../src/index";

const config = loadConfig(
  {},
  {
    yaml: `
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
notify:
  channels:
    - name: access-ops
      adapter: none
  routes:
    "*": access-ops
`,
  },
);

const task: OutboxTaskFor<"notify"> = {
  id: "1",
  operation: "notify",
  grantId: null,
  personId: null,
  systemId: null,
  entitlementId: null,
  notificationId: "7",
  driftEventId: null,
  payload: {},
  idempotencyKey: "notify:7",
  status: "queued",
  attempts: 1,
  lastError: null,
  result: null,
  requestedBy: null,
  createdAt: new Date("2026-11-27T12:40:05.000Z"),
  finishedAt: null,
};

const validPayload = {
  grantId: "7",
  resource: "Grafana Editor",
  recipientName: "Elena Sokolova",
  expiresAt: null,
};

// Serves one notification row; reading the `setting` table fails like an unavailable database.
function makeContext(options: { payload: unknown; settingFails: boolean }): OutboxHandlerContext {
  const db = new Kysely<DB>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () =>
        new (class extends DummyDriver {
          override async acquireConnection() {
            return {
              async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
                const sql = query.sql;
                if (sql.startsWith("select") && sql.includes('from "setting"')) {
                  if (options.settingFails) {
                    throw new Error("temporary database connection error");
                  }
                  return { rows: [] };
                }
                if (sql.startsWith("select") && sql.includes('from "notification"')) {
                  const row = {
                    id: "7",
                    event: "grant.active",
                    recipient_id: null,
                    channel: "access-ops",
                    dedupe_key: "grant-active-7",
                    payload: options.payload,
                    status: "pending",
                    created_at: new Date("2026-11-27T12:40:05.000Z"),
                    sent_at: null,
                  };
                  return { rows: [row as R] };
                }
                return { rows: [] };
              },
              // biome-ignore lint/correctness/useYield: the stub never streams
              async *streamQuery() {
                throw new Error("streaming is not used");
              },
            };
          }
        })(),
      createIntrospector: (kysely) => new PostgresIntrospector(kysely),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
  return {
    db,
    clock: { now: () => new Date("2026-11-27T12:41:00.000Z") },
    signal: new AbortController().signal,
    attempt: 1,
    retryCount: 0,
    retryLimit: 3,
  };
}

async function failureOf(promise: Promise<unknown>): Promise<TaskError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof TaskError) {
      return error;
    }
    throw error;
  }
  throw new Error("expected the handler to fail");
}

describe("notify outbox handler language read", () => {
  const handler = createNotifyOutboxHandler({ config, logger: { info() {}, error() {} } });

  it("delivers when the language setting is readable", async () => {
    const result = await handler.execute(
      task,
      makeContext({ payload: validPayload, settingFails: false }),
    );
    expect(result).toMatchObject({ status: "sent", channel: "access-ops" });
  });

  it("retries when the language setting cannot be read", async () => {
    const error = await failureOf(
      handler.execute(task, makeContext({ payload: validPayload, settingFails: true })),
    );
    expect(error.kind).toBe("retryable");
    expect(error.code).toBe("setting_read_failed");
  });

  it("fails permanently on a broken payload", async () => {
    const error = await failureOf(
      handler.execute(task, makeContext({ payload: { unexpected: true }, settingFails: false })),
    );
    expect(error.kind).toBe("permanent");
    expect(error.code).toBe("invalid_notification_payload");
  });
});
