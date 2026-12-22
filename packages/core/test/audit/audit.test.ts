import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { loadConfig } from "@dopusk/config";
import {
  AUDIT_ACTIONS as CONTRACT_AUDIT_ACTIONS,
  AUDIT_OBJECT_TYPES as CONTRACT_AUDIT_OBJECT_TYPES,
} from "@dopusk/contract";
import { createApiBoss, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { initObservability, type ObservabilityRuntime } from "@dopusk/observability";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import {
  type Actor,
  AppError,
  AUDIT_ACTION,
  AUDIT_ACTIONS,
  AUDIT_OBJECT_TYPE,
  AUDIT_OBJECT_TYPES,
  type AuditReceipt,
  applyGroupImport,
  audit,
  auditedTransaction,
  createOutbox,
  getConnectorSchema,
  listAuditEvents,
  type OutboxService,
  offboardPerson,
  updatePerson,
  validateAuditDetails,
} from "../../src/index";

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "test-session-secret-value",
  DOPUSK_OIDC_CLIENT_SECRET: "test-oidc-secret-value",
};

const CONFIG_YAML =
  "auth: { providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }] }";

const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.c2lnbmF0dXJlMTIz";

function refusalCode(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    return error instanceof AppError ? error.code : undefined;
  }
  return undefined;
}

describe("core audit log", () => {
  let db: TestDatabase;
  let activeRuntime: ObservabilityRuntime | undefined;

  beforeAll(async () => {
    db = await createTestDatabase();
  }, 120_000);

  afterEach(async () => {
    await activeRuntime?.shutdown();
    activeRuntime = undefined;
  });

  afterAll(async () => {
    await db?.stop();
  }, 60_000);

  it("validates details against secrets, tokens, and unknown reason codes", () => {
    expect(
      validateAuditDetails({
        reason: "manual",
        comment: "Revoked on request",
        before: { role: "user" },
        after: { role: "admin" },
      }),
    ).toEqual({
      reason: "manual",
      comment: "Revoked on request",
      before: { role: "user" },
      after: { role: "admin" },
    });

    const loginTokenHyphen = `dpsk_ll_${"A".repeat(42)}-`;
    const loginTokenUnderscore = `dpsk_ll_${"B".repeat(42)}_`;
    const agentTokenHyphen = `dpsk_ag_${"C".repeat(42)}-`;
    const agentTokenUnderscore = `dpsk_ag_${"D".repeat(42)}_`;

    const forbiddenPayloads: unknown[] = [
      { password: "not-allowed-password" },
      { nested: { accessToken: "tok" } },
      { before: [{ clientSecret: "sec" }] },
      { authorization: "Bearer abcdef123456" },
      { note: "Bearer raw-bearer-token-1234" },
      { note: "glpat-abcdef1234567890" },
      { note: "postgres://user:secretpass@example.com/app" },
      { note: loginTokenHyphen },
      { note: loginTokenUnderscore },
      { note: `prefix${loginTokenHyphen}suffix` },
      { note: agentTokenHyphen },
      { note: agentTokenUnderscore },
      { note: `tok_${agentTokenUnderscore}99` },
      // base64 of "user:pass", ":pass" and "user:"
      { note: "Basic dXNlcjpwYXNz" },
      { comment: "Authorization: basic OnBhc3M=" },
      { note: "Basic dXNlcjo=" },
      { note: "Basic Basic dXNlcjpwYXNz" },
      { note: "Bearer Bearer abcdef123456" },
      { note: "Bearer abcdefghijklmnopqrstuvwxyz" },
      // seven and nineteen letters: the period makes each of them a token
      { note: "Bearer abcdefg." },
      { note: `Bearer ${"a".repeat(19)}.` },
      // the period ends the sentence, not the base64 value
      { note: "Basic dXNlcjpwYXNz." },
      // base64 of "u:pw"
      { note: "Basic dTpwdw==" },
      { note: JWT },
      { reason: "not_in_writing_catalog" },
      { comment: 123 },
    ];

    for (const payload of forbiddenPayloads) {
      expect(() => validateAuditDetails(payload, ["runtime-secret-xyz"])).toThrow(AppError);
    }

    expect(() =>
      validateAuditDetails({ note: "contains runtime-secret-xyz here" }, ["runtime-secret-xyz"]),
    ).toThrow(AppError);
  });

  it("keeps ordinary text that mentions Basic or Bearer", () => {
    for (const text of [
      "Basic Marko",
      "Basic Auth Service",
      "Need basic access to staging",
      "Bearer token rotation",
      "Basic Alice",
      "Switch the service to Bearer authentication.",
      // extra padding or stray pad bits: not a base64 value
      "Basic dTpwdw===",
      "Basic dTpwdx==",
      "Basic dXNlcjp=",
    ]) {
      const details = {
        comment: text,
        note: text,
        personName: text,
        before: { fullName: text },
        after: { name: text },
      };
      expect(validateAuditDetails(details)).toEqual(details);
    }
  });

  it("masks credential-shaped fragments in display names", () => {
    const pem = "-----BEGIN PRIVATE KEY-----\nMIIBVgIBADAN\n-----END PRIVATE KEY-----";

    const masked = validateAuditDetails({
      personName: "Marko glpat-abcdef1234567890",
      toPersonName: "Alice Bearer abcdef123456",
      approver: "Basic dXNlcjpwYXNz",
      before: { fullName: "Marko Bearer abcdef123456" },
      after: { fullName: "Basic dXNlcjpwYXNz", name: "Ops" },
      name: "repo https://bot:hunter2pass@example.com/app",
      entitlementName: `Ops ${JWT}`,
      systemName: `Vault ${pem} mirror`,
      // A mask applied out of order would cut these apart and leave the tail behind.
      bundleName: "Bearer -----BEGIN PRIVATE KEY-----\nMIIBVgIBADAN",
      items: [
        { entitlementName: `Basic ${JWT}` },
        { personName: "Bearer abcdefg." },
        { personName: `Bearer ${"a".repeat(19)}.` },
        { personName: "Basic dXNlcjpwYXNz." },
        { name: `session-${JWT}.` },
        { name: `${JWT} and ${JWT}` },
        // a base64url signature may end with a hyphen
        { name: `Ops ${JWT}-` },
      ],
    });

    expect(masked).toEqual({
      personName: "Marko [redacted]",
      toPersonName: "Alice Bearer [redacted]",
      approver: "Basic [redacted]",
      before: { fullName: "Marko Bearer [redacted]" },
      after: { fullName: "Basic [redacted]", name: "Ops" },
      name: "repo https://[redacted]@example.com/app",
      entitlementName: "Ops [redacted]",
      systemName: "Vault [redacted] mirror",
      bundleName: "Bearer [redacted]",
      items: [
        { entitlementName: "Basic [redacted]" },
        { personName: "Bearer [redacted]" },
        { personName: "Bearer [redacted]" },
        { personName: "Basic [redacted]." },
        { name: "session-[redacted]." },
        { name: "[redacted] and [redacted]" },
        { name: "Ops [redacted]" },
      ],
    });
    expect(JSON.stringify(masked)).not.toContain("eyJ");
  });

  it("masks the whole of overlapping JWT matches", () => {
    // The fragment, the header and the payload already look like a JWT; the real one starts later.
    const overlapping = `eyJmcmFnbWVudCJ9.${JWT}`;

    expect(validateAuditDetails({ personName: `Ops ${overlapping}.` })).toEqual({
      personName: "Ops [redacted].",
    });
    expect(refusalCode(() => validateAuditDetails({ note: overlapping }))).toBe("validation");
  });

  it("rejects secret values and Dopusk tokens even in display names", () => {
    for (const payload of [
      { personName: "Marko runtime-secret-xyz" },
      { before: { fullName: `dpsk_ll_${"A".repeat(43)}` } },
      { after: { name: `dpsk_ag_${"C".repeat(43)}` } },
    ]) {
      const code = refusalCode(() => validateAuditDetails(payload, ["runtime-secret-xyz"]));
      expect(code).toBe("validation");
    }
  });

  it("refuses instead of masking in strict mode, down to a short authorization header", () => {
    for (const payload of [
      { name: "Ops glpat-abcdef1234567890" },
      { note: "Bearer abcd" },
      { note: "Basic abcd" },
    ]) {
      const code = refusalCode(() => validateAuditDetails(payload, [], { strict: true }));
      expect(code).toBe("validation");
    }
  });

  describe("names that look like credentials", () => {
    const clock = new ManualClock("2026-11-29T11:00:00.000Z");
    let boss: PgBoss;
    let outbox: OutboxService;
    let adminActor: Actor;

    async function insertPerson(login: string, fullName: string): Promise<number> {
      const person = await db.appDb
        .insertInto("person")
        .values({ login, full_name: fullName, kind: "employee", status: "active" })
        .returning("id")
        .executeTakeFirstOrThrow();
      return Number(person.id);
    }

    async function offboard(personId: number): Promise<void> {
      await offboardPerson(
        db.appDb,
        adminActor,
        personId,
        { justification: "Contract ended" },
        { clock, outbox, connectorSchemas: {} },
      );
    }

    async function personStatus(personId: number): Promise<string> {
      const row = await db.appDb
        .selectFrom("person")
        .select("status")
        .where("id", "=", String(personId))
        .executeTakeFirstOrThrow();
      return row.status;
    }

    async function auditDetails(personId: number, action: string): Promise<unknown> {
      const row = await db.appDb
        .selectFrom("audit_event")
        .select("details")
        .where("object_type", "=", AUDIT_OBJECT_TYPE.PERSON)
        .where("object_id", "=", String(personId))
        .where("action", "=", action)
        .executeTakeFirstOrThrow();
      return row.details;
    }

    beforeAll(async () => {
      await migratePgBoss(db.url);
      await grantAppRolePrivileges(db.ownerDb);
      boss = createApiBoss(db.url);
      await boss.start();
      outbox = createOutbox({ boss });

      const personId = await insertPerson("audit.admin", "Audit Admin");
      await db.appDb
        .insertInto("auth_user")
        .values({
          id: "u-audit-admin",
          name: "Audit Admin",
          email: "audit.admin@example.com",
          email_verified: true,
          role: "admin",
          banned: false,
          person_id: String(personId),
          locale: "en",
        })
        .execute();
      adminActor = {
        kind: "user",
        userId: "u-audit-admin",
        personId,
        login: "audit.admin",
        role: "admin",
        locale: "en",
      };
    }, 60_000);

    afterAll(async () => {
      await boss?.stop();
    });

    it("offboards and renames a person whose name starts with Basic", async () => {
      const personId = await insertPerson("basic.marko", "Basic Marko");

      await offboard(personId);
      await updatePerson(db.appDb, adminActor, personId, { fullName: "Basic Alice" }, { clock });

      expect(await personStatus(personId)).toBe("disabled");
      expect(await auditDetails(personId, AUDIT_ACTION.PERSON_OFFBOARDED)).toMatchObject({
        personName: "Basic Marko",
      });
      expect(await auditDetails(personId, AUDIT_ACTION.PERSON_UPDATED)).toMatchObject({
        before: { fullName: "Basic Marko" },
        after: { fullName: "Basic Alice" },
      });
    });

    it("imports Basic and token-like group names, masking only the token", async () => {
      const system = await db.appDb
        .insertInto("target_system")
        .values({ code: "audit-idp", name: "Audit IdP", connector_type: "keycloak", mark: 1 })
        .returning("id")
        .executeTakeFirstOrThrow();
      await db.appDb
        .insertInto("external_object")
        .values([
          {
            system_id: system.id,
            kind: "group",
            external_id: "/basic-auth",
            name: "Basic Auth Service",
          },
          {
            system_id: system.id,
            kind: "group",
            external_id: "/ops",
            name: `Ops ${JWT}`,
          },
        ])
        .execute();
      const schema = getConnectorSchema("keycloak");
      if (!schema) {
        throw new Error("Missing Keycloak connector schema");
      }

      const report = await applyGroupImport(
        db.appDb,
        adminActor,
        { system: "audit-idp", paths: ["/basic-auth", "/ops"] },
        {
          config: loadConfig(TEST_ENV, { profile: "api", yaml: CONFIG_YAML }),
          clock,
          schemas: { "audit-idp": schema },
        },
      );

      expect(report).toEqual({ created: 2, skipped: 0, disappeared: [] });
      const events = await db.appDb
        .selectFrom("audit_event")
        .select("details")
        .where("object_type", "=", AUDIT_OBJECT_TYPE.ENTITLEMENT)
        .where("action", "=", AUDIT_ACTION.IMPORT_APPLIED)
        .orderBy("id")
        .execute();
      expect(events.map((event) => event.details)).toMatchObject([
        { path: "/basic-auth", name: "Basic Auth Service" },
        { path: "/ops", name: "Ops [redacted]" },
      ]);
      expect(JSON.stringify(events)).not.toContain(JWT);
    });

    it("offboards and renames a person with a token-like name and stores it masked", async () => {
      const personId = await insertPerson("token.marko", "Marko glpat-abcdef1234567890");

      await offboard(personId);
      await updatePerson(db.appDb, adminActor, personId, { fullName: `Marko ${JWT}` }, { clock });

      expect(await personStatus(personId)).toBe("disabled");
      expect(await auditDetails(personId, AUDIT_ACTION.PERSON_OFFBOARDED)).toMatchObject({
        personName: "Marko [redacted]",
      });
      const renamed = await auditDetails(personId, AUDIT_ACTION.PERSON_UPDATED);
      expect(renamed).toMatchObject({
        before: { fullName: "Marko [redacted]" },
        after: { fullName: "Marko [redacted]" },
      });
      expect(JSON.stringify(renamed)).not.toContain(JWT);
      expect(JSON.stringify(renamed)).not.toContain("glpat-");
    });
  });

  it("enforces transactional audit recording at compile time", () => {
    const actor: Actor = { kind: "system", login: "system" };
    const compileCheck = async () => {
      // @ts-expect-error audit() requires Transaction<DB>, not DopuskDatabase
      await audit(db.appDb, actor, {
        action: AUDIT_ACTION.CLI_COMMAND_EXECUTED,
        objectType: AUDIT_OBJECT_TYPE.CLI,
      });

      // @ts-expect-error auditedTransaction requires an AuditReceipt from audit()
      await auditedTransaction(db.appDb, { actor }, async ({ trx }) => {
        await trx
          .insertInto("person")
          .values({ login: "missing.audit", full_name: "Missing Audit" })
          .execute();
        return { result: "ok" };
      });

      const fakeReceipt = {
        event: {
          id: 1,
          occurredAt: "2026-11-29T10:00:00.000Z",
          actorKind: "system" as const,
          actorLogin: "system",
          action: AUDIT_ACTION.CLI_COMMAND_EXECUTED,
          objectType: AUDIT_OBJECT_TYPE.CLI,
          details: {},
        },
      };
      await auditedTransaction(db.appDb, { actor }, async () => {
        // @ts-expect-error AuditReceipt cannot be forged without calling audit()
        const typedReceipt: AuditReceipt = fakeReceipt;
        return { result: "ok", audit: typedReceipt };
      });
    };
    expect(typeof compileCheck).toBe("function");
  });

  it("rejects an AuditReceipt belonging to a different transaction", async () => {
    const actor: Actor = { kind: "system", login: "system" };
    let capturedReceipt: AuditReceipt | undefined;

    await auditedTransaction(db.appDb, { actor }, async ({ audit: record }) => {
      const receipt = await record({
        action: AUDIT_ACTION.CLI_COMMAND_EXECUTED,
        objectType: AUDIT_OBJECT_TYPE.CLI,
      });
      capturedReceipt = receipt;
      return { result: "first", audit: receipt };
    });

    expect(capturedReceipt).toBeDefined();
    if (!capturedReceipt) {
      throw new Error("Expected receipt from first transaction");
    }
    const foreignReceipt = capturedReceipt;

    await expect(
      auditedTransaction(db.appDb, { actor }, async () => ({
        result: "second",
        audit: foreignReceipt,
      })),
    ).rejects.toThrow(AppError);
  });

  it("does not fail the committed use case if post-commit audit logging throws", async () => {
    const actor: Actor = { kind: "system", login: "system" };
    const correlationId = "44444444-5555-4666-8777-888888888888";

    const result = await auditedTransaction(
      db.appDb,
      {
        actor,
        correlationId,
        logger: {
          info: () => {
            throw new Error("sink down");
          },
        },
      },
      async ({ trx, audit: record }) => {
        const inserted = await trx
          .insertInto("person")
          .values({
            login: "logfail.user",
            full_name: "Logfail User",
            kind: "employee",
            status: "active",
          })
          .returning("id")
          .executeTakeFirstOrThrow();

        const personId = Number(inserted.id);
        const receipt = await record({
          action: AUDIT_ACTION.PERSON_ONBOARDED,
          objectType: AUDIT_OBJECT_TYPE.PERSON,
          objectId: personId,
        });
        return { result: personId, audit: receipt };
      },
    );

    expect(result).toBeGreaterThan(0);

    const auditRows = await db.appDb
      .selectFrom("audit_event")
      .select("id")
      .where("correlation_id", "=", correlationId)
      .execute();
    expect(auditRows).toHaveLength(1);
  });

  it("rolls back both data and audit event on failure without writing LogTape logs", async () => {
    const lines: string[] = [];
    const config = loadConfig(TEST_ENV, {
      profile: "api",
      yaml: CONFIG_YAML,
    });
    activeRuntime = await initObservability({
      component: "core-audit-test",
      config,
      metricsHost: "127.0.0.1",
      metricsPort: 0,
      writeLogLine: (line) => lines.push(line),
    });

    const clock = new ManualClock("2026-11-29T10:00:00.000Z");
    const actor: Actor = { kind: "system", login: "system" };
    const correlationId = "11111111-2222-4333-8444-555555555555";

    await expect(
      auditedTransaction(
        db.appDb,
        { actor, clock, correlationId },
        async ({ trx, audit: record }) => {
          const inserted = await trx
            .insertInto("person")
            .values({
              login: "rollback.user",
              full_name: "Rollback User",
              kind: "employee",
              status: "active",
            })
            .returning("id")
            .executeTakeFirstOrThrow();

          await record({
            action: AUDIT_ACTION.PERSON_ONBOARDED,
            objectType: AUDIT_OBJECT_TYPE.PERSON,
            objectId: Number(inserted.id),
            details: { login: "rollback.user" },
          });

          throw new Error("Simulated failure after audit insert");
        },
      ),
    ).rejects.toThrow("Simulated failure after audit insert");

    const personRow = await db.appDb
      .selectFrom("person")
      .select("id")
      .where("login", "=", "rollback.user")
      .executeTakeFirst();
    expect(personRow).toBeUndefined();

    const auditRows = await db.appDb
      .selectFrom("audit_event")
      .select("id")
      .where("correlation_id", "=", correlationId)
      .execute();
    expect(auditRows).toHaveLength(0);

    const auditLogLines = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry.category === "dopusk.audit");
    expect(auditLogLines).toHaveLength(0);
  });

  it("commits audit event and duplicates it as a LogTape line with matching correlation_id", async () => {
    const lines: string[] = [];
    const config = loadConfig(TEST_ENV, {
      profile: "api",
      yaml: CONFIG_YAML,
    });
    activeRuntime = await initObservability({
      component: "core-audit-test",
      config,
      metricsHost: "127.0.0.1",
      metricsPort: 0,
      writeLogLine: (line) => lines.push(line),
    });

    const clock = new ManualClock("2026-11-29T10:15:00.000Z");
    const agentActor: Actor = {
      kind: "agent",
      agentId: "mcp-1",
      login: "automation.agent",
    };
    const correlationId = "22222222-3333-4444-8555-666666666666";

    const createdPersonId = await auditedTransaction(
      db.appDb,
      { actor: agentActor, clock, correlationId },
      async ({ trx, audit: record }) => {
        const inserted = await trx
          .insertInto("person")
          .values({
            login: "committed.user",
            full_name: "Committed User",
            kind: "employee",
            status: "active",
          })
          .returning("id")
          .executeTakeFirstOrThrow();

        const personId = Number(inserted.id);
        const receipt = await record({
          action: AUDIT_ACTION.PERSON_ONBOARDED,
          objectType: AUDIT_OBJECT_TYPE.PERSON,
          objectId: personId,
          details: { after: { login: "committed.user" } },
        });
        return { result: personId, audit: receipt };
      },
    );

    const dbRow = await db.appDb
      .selectFrom("audit_event")
      .selectAll()
      .where("correlation_id", "=", correlationId)
      .executeTakeFirstOrThrow();

    expect(dbRow.actor_kind).toBe("agent");
    expect(dbRow.actor_id).toBeNull();
    expect(dbRow.actor_login).toBe("automation.agent");
    expect(dbRow.action).toBe(AUDIT_ACTION.PERSON_ONBOARDED);
    expect(dbRow.object_type).toBe(AUDIT_OBJECT_TYPE.PERSON);
    expect(Number(dbRow.object_id)).toBe(createdPersonId);

    const auditLogEntry = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((entry) => entry.category === "dopusk.audit");
    expect(auditLogEntry).toBeDefined();
    expect(auditLogEntry?.correlation_id).toBe(correlationId);
    expect(auditLogEntry?.action).toBe(AUDIT_ACTION.PERSON_ONBOARDED);
    expect(auditLogEntry?.object_type).toBe(AUDIT_OBJECT_TYPE.PERSON);
    expect(auditLogEntry?.object_id).toBe(createdPersonId);
    expect(auditLogEntry?.actor).toEqual({
      kind: "agent",
      login: "automation.agent",
    });
  });

  it("persists audit events after the actor person is renamed and offboarded", async () => {
    const clock = new ManualClock("2026-11-29T10:30:00.000Z");
    const person = await db.appDb
      .insertInto("person")
      .values({
        login: "elena.original",
        full_name: "Elena Original",
        email: "elena.original@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const personId = Number(person.id);
    const adminActor: Actor = {
      kind: "user",
      userId: "auth-elena",
      personId,
      login: "elena.original",
      role: "admin",
      locale: "en",
    };
    const correlationId = "33333333-4444-4555-8666-777777777777";

    await auditedTransaction(
      db.appDb,
      { actor: adminActor, clock, correlationId },
      async ({ audit: record }) => {
        const receipt = await record({
          action: AUDIT_ACTION.CATALOG_CHANGED,
          objectType: AUDIT_OBJECT_TYPE.ENTITLEMENT,
          objectId: 99,
          details: { before: { name: "Old" }, after: { name: "New" } },
        });
        return { result: receipt.event.id, audit: receipt };
      },
    );

    await db.appDb
      .updateTable("person")
      .set({
        login: "elena.renamed",
        status: "disabled",
        disabled_at: clock.now(),
      })
      .where("id", "=", person.id)
      .execute();

    const page = await listAuditEvents(db.appDb, adminActor, { correlationId });
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({
      actorKind: "user",
      actorId: personId,
      actorLogin: "elena.original",
      action: AUDIT_ACTION.CATALOG_CHANGED,
      objectType: AUDIT_OBJECT_TYPE.ENTITLEMENT,
      objectId: 99,
      correlationId,
    });
  });

  it("shares the closed audit action and object type lists with @dopusk/contract and rejects unknown values", async () => {
    expect([...AUDIT_ACTIONS]).toEqual([...CONTRACT_AUDIT_ACTIONS]);
    expect([...AUDIT_OBJECT_TYPES]).toEqual([...CONTRACT_AUDIT_OBJECT_TYPES]);
    expect(AUDIT_ACTIONS as readonly string[]).not.toContain("drift.detected");
    for (const removed of [
      "auth_session",
      "approval",
      "reconcile_run",
      "outbox_task",
      "notification",
    ]) {
      expect(AUDIT_OBJECT_TYPES as readonly string[]).not.toContain(removed);
    }

    const actor: Actor = { kind: "system", login: "system" };
    await expect(
      auditedTransaction(db.appDb, { actor }, async ({ audit: record }) => {
        const receipt = await record({
          action: AUDIT_ACTION.CLI_COMMAND_EXECUTED,
          objectType: "reconcile_run" as never,
        });
        return { result: "bad", audit: receipt };
      }),
    ).rejects.toThrow(AppError);
  });
});
