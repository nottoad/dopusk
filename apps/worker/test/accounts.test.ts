import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { loadConfig } from "@dopusk/config";
import type { GitLabExternalRef } from "@dopusk/connector-gitlab";
import { createGitLabStub, type GitLabStub } from "@dopusk/connector-gitlab/testing";
import { KEYCLOAK_CONNECTOR_SCHEMA, type KeycloakExternalRef } from "@dopusk/connector-keycloak";
import {
  type Connector,
  ConnectorError,
  type ConnectorErrorReason,
  type ConnectorPerson,
  type ConnectorSchema,
  ConnectorSecretRejectedError,
} from "@dopusk/connector-kit";
import { createPostgresConnector } from "@dopusk/connector-postgres";
import { createPostgresConnectorSchema } from "@dopusk/connector-postgres/schema";
import {
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  cliReactivatePerson,
  createOutbox,
  createOutboxRegistry,
  enqueueOutboxTask,
} from "@dopusk/core";
import { createApiBoss, grantAppRolePrivileges, type Json, migratePgBoss } from "@dopusk/db";
import { createNotifier } from "@dopusk/notify";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { registerAccountHandlers } from "../src/handlers/accounts";
import {
  collectConfigSecretValues,
  createDefaultConnectorRegistry,
  createSystemConnectorResolver,
  createWorker,
  type ResendEmailConnector,
} from "../src/index";

const STUB_SCHEMA: ConnectorSchema<KeycloakExternalRef> = KEYCLOAK_CONNECTOR_SCHEMA;

interface StubAccountState {
  externalId: string;
  login: string;
  email: string;
  fullName: string;
  enabled: boolean;
  emailsSent: number;
  passwordSetupPending: boolean;
}

class StubAccountConnector implements ResendEmailConnector {
  readonly accountsByLogin = new Map<string, StubAccountState>();
  readonly accountsById = new Map<string, StubAccountState>();
  readonly protectedLogins = new Set<string>(["break-glass"]);
  readonly memberships = new Map<string, Set<string>>();
  // Direct roles held by external ID; the refused ones stay and are reported with a reason.
  readonly directRoles = new Map<string, string[]>();
  readonly refusedDirectRoles = new Set<string>();
  readonly retryableFailedDirectRoles = new Set<string>();
  readonly directRoleRemovalAccountDisabledStates: boolean[] = [];
  failRemoveDirectRoles: ConnectorError | undefined;
  readonly revokeCalls: Array<{ externalId: string; object: string }> = [];
  readonly failRevokeByObject = new Map<string, ConnectorError>();
  smtpConfigured = true;
  // Accounts whose NameID attribute was written for the federation.
  readonly federationNameIds = new Set<string>();
  ensureCalls = 0;
  resendCalls = 0;
  disableCalls = 0;
  enableCalls = 0;
  removeDirectRolesCalls = 0;
  // Next ensureAccount creates the account and stops before the email, like a worker that
  // did not get that far.
  interruptBeforeEmail = false;
  private seq = 0;

  // An account that exists in the IdP before onboarding, with its password already set.
  seedAccount(login: string, email: string): StubAccountState {
    this.seq += 1;
    const state: StubAccountState = {
      externalId: `kc-${this.seq}`,
      login,
      email,
      fullName: login,
      enabled: true,
      emailsSent: 0,
      passwordSetupPending: false,
    };
    this.accountsByLogin.set(login, state);
    this.accountsById.set(state.externalId, state);
    return state;
  }

  describe(): ConnectorSchema<KeycloakExternalRef> {
    return STUB_SCHEMA;
  }

  async check() {
    return { reachable: true as const, missingPermissions: [], warnings: [] };
  }

  async listObjects() {
    return [];
  }

  async listMembers() {
    return [];
  }

  async grant() {
    return { result: "already" as const };
  }

  async revoke(account: { externalId: string; login?: string }, ref: KeycloakExternalRef) {
    this.revokeCalls.push({ externalId: account.externalId, object: ref.object });
    const fault = this.failRevokeByObject.get(ref.object);
    if (fault) {
      throw fault;
    }
    const members = this.memberships.get(ref.object);
    if (!members?.has(account.externalId)) {
      return { result: "already" as const };
    }
    members.delete(account.externalId);
    return { result: "changed" as const };
  }

  async ensureFederationNameId(account: { externalId: string }) {
    const already = this.federationNameIds.has(account.externalId);
    this.federationNameIds.add(account.externalId);
    return { result: already ? ("already" as const) : ("changed" as const) };
  }

  async ensureAccount(person: ConnectorPerson) {
    this.ensureCalls += 1;
    if (!person.email?.trim()) {
      throw new ConnectorError("permanent", "email_missing", `Person ${person.login} has no email`);
    }
    if (!this.smtpConfigured) {
      throw new ConnectorError("permanent", "mail_not_configured", "SMTP is not configured");
    }
    const existing = this.accountsByLogin.get(person.login);
    if (existing) {
      if (existing.email.toLowerCase() !== person.email.trim().toLowerCase()) {
        throw new ConnectorError(
          "permanent",
          "email_mismatch",
          "Email differs from existing account",
        );
      }
      return {
        result: "already" as const,
        account: { externalId: existing.externalId, login: existing.login },
        ...(existing.passwordSetupPending ? { passwordSetupPending: true } : {}),
      };
    }
    this.seq += 1;
    const state: StubAccountState = {
      externalId: `kc-${this.seq}`,
      login: person.login,
      email: person.email.trim(),
      fullName: person.fullName,
      enabled: true,
      emailsSent: 1,
      passwordSetupPending: true,
    };
    this.accountsByLogin.set(person.login, state);
    this.accountsById.set(state.externalId, state);
    if (this.interruptBeforeEmail) {
      this.interruptBeforeEmail = false;
      state.emailsSent = 0;
      throw new Error("worker stopped before the invitation email");
    }
    return {
      result: "changed" as const,
      account: { externalId: state.externalId, login: state.login },
    };
  }

  async resendUpdatePasswordEmail(account: { externalId: string; login?: string }) {
    this.resendCalls += 1;
    const state = this.accountsById.get(account.externalId);
    if (!state) {
      throw new ConnectorError("permanent", "account_missing", "Account missing");
    }
    if (!this.smtpConfigured) {
      throw new ConnectorError("permanent", "mail_not_configured", "SMTP is not configured");
    }
    state.emailsSent += 1;
  }

  async disableAccount(account: { externalId: string; login?: string }) {
    this.disableCalls += 1;
    if (account.login && this.protectedLogins.has(account.login)) {
      throw new ConnectorError("permanent", "protected_account", "Protected account");
    }
    const state = this.accountsById.get(account.externalId);
    if (!state) {
      throw new ConnectorError("permanent", "account_missing", "Account missing");
    }
    if (this.protectedLogins.has(state.login)) {
      throw new ConnectorError("permanent", "protected_account", "Protected account");
    }
    if (!state.enabled) {
      return { result: "already" as const };
    }
    state.enabled = false;
    return { result: "changed" as const };
  }

  async removeAccountDirectRoles(account: { externalId: string; login?: string }) {
    this.removeDirectRolesCalls += 1;
    const state = this.accountsById.get(account.externalId);
    const isDisabled = state ? !state.enabled : true;
    this.directRoleRemovalAccountDisabledStates.push(isDisabled);
    if (!isDisabled) {
      throw new Error("removeAccountDirectRoles called before account was disabled");
    }
    if (this.failRemoveDirectRoles) {
      throw this.failRemoveDirectRoles;
    }
    const roles = this.directRoles.get(account.externalId) ?? [];
    const removed = roles
      .filter(
        (role) => !this.refusedDirectRoles.has(role) && !this.retryableFailedDirectRoles.has(role),
      )
      .sort();
    const remainingRoles = roles.filter(
      (role) => this.refusedDirectRoles.has(role) || this.retryableFailedDirectRoles.has(role),
    );
    this.directRoles.set(account.externalId, remainingRoles);
    const remainingDirectRoles: Array<{ role: string; reason: ConnectorErrorReason }> =
      remainingRoles
        .map((role) => ({
          role,
          reason: (this.retryableFailedDirectRoles.has(role)
            ? "system_unavailable"
            : "system_denied") as ConnectorErrorReason,
        }))
        .sort((a, b) => a.role.localeCompare(b.role));
    return {
      removedDirectRoles: removed,
      remainingDirectRoles,
      hasRetryableFailure: remainingRoles.some((role) => this.retryableFailedDirectRoles.has(role)),
    };
  }

  async enableAccount(account: { externalId: string; login?: string }) {
    this.enableCalls += 1;
    if (account.login && this.protectedLogins.has(account.login)) {
      throw new ConnectorError("permanent", "protected_account", "Protected account");
    }
    const state = this.accountsById.get(account.externalId);
    if (!state) {
      throw new ConnectorError("permanent", "account_missing", "Account missing");
    }
    if (state.enabled) {
      return { result: "already" as const };
    }
    state.enabled = true;
    return { result: "changed" as const };
  }
}

async function waitForTaskDoneOrFailed(tdb: TestDatabase, taskId: string, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = await tdb.appDb
      .selectFrom("outbox_task")
      .select(["status", "attempts", "last_error", "result"])
      .where("id", "=", taskId)
      .executeTakeFirstOrThrow();
    if (
      (row.status === "done" || row.status === "failed") &&
      !row.last_error?.startsWith("[outbox failure handler pending]")
    ) {
      return row;
    }
    await Bun.sleep(50);
  }
  throw new Error(`Timed out waiting for outbox_task ${taskId}`);
}

describe("worker ensure_account and disable_account handlers", () => {
  let tdb: TestDatabase;
  let idpSystemId: string;
  let secondarySystemId: string;
  let gitlabSystemId: string;
  let apiBoss: ReturnType<typeof createApiBoss>;
  let worker: ReturnType<typeof createWorker>;
  let clock: ManualClock;
  let idpConnector: StubAccountConnector;
  let secondaryConnector: StubAccountConnector;
  let gitlabStub: GitLabStub;
  let resolveSystemConnector: (systemCode: string) => Connector;
  const connectorsByCode: Record<string, Connector> = {};
  const gitlabSecretToken = "glpat-worker-test-secret-12345"; // gitleaks:allow

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);

    const idpSys = await tdb.ownerDb
      .insertInto("target_system")
      .values({ code: "keycloak-idp", name: "Keycloak IdP", connector_type: "keycloak", mark: 0 })
      .returning("id")
      .executeTakeFirstOrThrow();
    idpSystemId = idpSys.id;

    const secSys = await tdb.ownerDb
      .insertInto("target_system")
      .values({
        code: "keycloak-secondary",
        name: "Keycloak Secondary",
        connector_type: "keycloak",
        mark: 1,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    secondarySystemId = secSys.id;

    const glSys = await tdb.ownerDb
      .insertInto("target_system")
      .values({
        code: "gitlab-main",
        name: "GitLab Main",
        connector_type: "gitlab",
        mark: 2,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    gitlabSystemId = glSys.id;

    gitlabStub = createGitLabStub({
      token: gitlabSecretToken,
      users: [
        {
          id: 1,
          username: "root",
          name: "Administrator",
          state: "active",
          email: "root@example.com",
          identities: [],
        },
        {
          id: 50,
          username: "gitlab-admin-bot",
          name: "GitLab Admin Bot",
          state: "active",
          email: "gitlab-admin-bot@example.com",
          identities: [],
        },
        {
          id: 51,
          username: "outside-prefix-user",
          name: "Outside Prefix",
          state: "active",
          email: "outside@example.com",
          identities: [],
        },
      ],
    });

    idpConnector = new StubAccountConnector();
    secondaryConnector = new StubAccountConnector();
    connectorsByCode["keycloak-idp"] = idpConnector;
    connectorsByCode["keycloak-secondary"] = secondaryConnector;

    const config = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak-idp",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        KC_IDP_SECRET: "idp-secret-value",
        KC_SEC_SECRET: "sec-secret-value",
        GITLAB_MAIN_TOKEN: gitlabSecretToken,
      },
      {
        profile: "worker",
        yaml: [
          "app:",
          "  baseUrl: https://dopusk.example.com",
          "auth:",
          "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
          "  identitySystem: keycloak-idp",
          "systems:",
          "  - code: keycloak-idp",
          "    name: Keycloak IdP",
          "    type: keycloak",
          "    connection:",
          "      baseUrl: https://idp.example.com",
          "      realm: main",
          "      clientId: dopusk-connector",
          "      import:",
          "        excludeAccounts:",
          "          - excluded-offb-user",
          "    secrets:",
          "      clientSecretEnv: KC_IDP_SECRET",
          "  - code: keycloak-secondary",
          "    name: Keycloak Secondary",
          "    type: keycloak",
          "    connection:",
          "      baseUrl: https://idp2.example.com",
          "      realm: secondary",
          "      clientId: dopusk-connector",
          "    secrets:",
          "      clientSecretEnv: KC_SEC_SECRET",
          "  - code: gitlab-main",
          "    name: GitLab Main",
          "    type: gitlab",
          "    connection:",
          `      baseUrl: ${gitlabStub.url}`,
          "      oidcProvider: openid_connect",
          "      createAccounts: true",
          "      scope:",
          "        groups:",
          "          - platform/core",
          "        usernamePrefix: dopusk-test-",
          "      protectedAccounts:",
          "        - gitlab-admin-bot",
          "    secrets:",
          "      tokenEnv: GITLAB_MAIN_TOKEN",
          "",
        ].join("\n"),
      },
    );

    clock = new ManualClock("2026-07-01T10:00:00.000Z");
    const secretValues = collectConfigSecretValues(config);
    const defaultResolver = createSystemConnectorResolver(
      config,
      createDefaultConnectorRegistry(clock),
      secretValues,
    );
    resolveSystemConnector = (code) => connectorsByCode[code] ?? defaultResolver(code);

    worker = createWorker({
      config,
      db: tdb.appDb,
      clock,
      resolveConnector: resolveSystemConnector,
      port: 0,
      hostname: "127.0.0.1",
      pollingIntervalSeconds: 0.5,
      schedules: [],
    });

    apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();
    await worker.start();
  }, 120_000);

  afterAll(async () => {
    await worker?.stop();
    await apiBoss?.stop();
    gitlabStub?.stop();
    await tdb?.stop();
  }, 60_000);

  it("ensure_account creates external_account with created_by_dopusk, activates identity person, and supports resend-invite", async () => {
    const pendingPerson = await tdb.appDb
      .insertInto("person")
      .values({
        login: "petrova",
        full_name: "Петрова Анна",
        email: "anna.petrova@example.com",
        status: "pending",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const ensureTask = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, apiBoss, {
        operation: "ensure_account",
        personId: pendingPerson.id,
        systemId: idpSystemId,
      }),
    );
    const ensureResult = await waitForTaskDoneOrFailed(tdb, ensureTask.id);
    expect(ensureResult.status).toBe("done");
    expect(ensureResult.result).toMatchObject({ result: "changed", externalId: "kc-1" });

    const updatedPerson = await tdb.appDb
      .selectFrom("person")
      .select(["status"])
      .where("id", "=", pendingPerson.id)
      .executeTakeFirstOrThrow();
    expect(updatedPerson.status).toBe("active");

    const createdExt = await tdb.appDb
      .selectFrom("external_account")
      .selectAll()
      .where("system_id", "=", idpSystemId)
      .where("person_id", "=", pendingPerson.id)
      .executeTakeFirstOrThrow();
    expect(createdExt.external_id).toBe("kc-1");
    expect(createdExt.created_by_dopusk).toBe(true);
    expect(createdExt.disabled_at).toBeNull();

    const ensureAudit = await tdb.appDb
      .selectFrom("audit_event")
      .selectAll()
      .where("object_type", "=", AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT)
      .where("object_id", "=", createdExt.id)
      .where("action", "=", AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP)
      .executeTakeFirst();
    expect(ensureAudit).toBeDefined();
    expect(ensureAudit?.correlation_id).toBeString();
    expect(ensureAudit?.details).toMatchObject({
      operation: "ensure_account",
      result: "changed",
      systemCode: "keycloak-idp",
      personId: pendingPerson.id,
      externalId: "kc-1",
      createdByDopusk: true,
    });

    // Email-only resend variant (payload.resendEmail, key ...:invite)
    const ensureCallsBefore = idpConnector.ensureCalls;
    const resendTask = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, apiBoss, {
        operation: "ensure_account",
        personId: pendingPerson.id,
        systemId: idpSystemId,
        inviteOnly: true,
        payload: { resendEmail: true },
      }),
    );
    expect(resendTask.idempotencyKey).toBe(
      `ensure_account:${pendingPerson.id}:${idpSystemId}:invite`,
    );
    const resendResult = await waitForTaskDoneOrFailed(tdb, resendTask.id);
    expect(resendResult.status).toBe("done");
    expect(resendResult.result).toEqual({ result: "resent", externalId: "kc-1" });
    expect(idpConnector.ensureCalls).toBe(ensureCallsBefore);
    expect(idpConnector.resendCalls).toBe(1);
    expect(idpConnector.accountsById.get("kc-1")?.emailsSent).toBe(2);

    const auditEventsForExt = await tdb.appDb
      .selectFrom("audit_event")
      .selectAll()
      .where("object_type", "=", AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT)
      .where("object_id", "=", createdExt.id)
      .where("action", "=", AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP)
      .orderBy("id", "asc")
      .execute();
    expect(auditEventsForExt).toHaveLength(2);
    expect(auditEventsForExt[1]?.details).toMatchObject({
      operation: "resend_invite",
      systemCode: "keycloak-idp",
      personId: pendingPerson.id,
      externalId: "kc-1",
    });
  }, 15_000);

  it("ensure_account only activates pending person for auth.identitySystem", async () => {
    const nonIdpPending = await tdb.appDb
      .insertInto("person")
      .values({
        login: "sidorov",
        full_name: "Сидоров Олег",
        email: "oleg.sidorov@example.com",
        status: "pending",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const nonIdpTask = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, apiBoss, {
        operation: "ensure_account",
        personId: nonIdpPending.id,
        systemId: secondarySystemId,
      }),
    );
    const nonIdpResult = await waitForTaskDoneOrFailed(tdb, nonIdpTask.id);
    expect(nonIdpResult.status).toBe("done");

    const nonIdpPersonAfter = await tdb.appDb
      .selectFrom("person")
      .select(["status"])
      .where("id", "=", nonIdpPending.id)
      .executeTakeFirstOrThrow();
    expect(nonIdpPersonAfter.status).toBe("pending");
  }, 15_000);

  it("ensure_account delivers the first invitation when a retry finds the account already created", async () => {
    const interruptedPerson = await tdb.appDb
      .insertInto("person")
      .values({
        login: "orlova",
        full_name: "Орлова Ирина",
        email: "irina.orlova@example.com",
        status: "pending",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const accountsBefore = idpConnector.accountsByLogin.size;
    const resendCallsBefore = idpConnector.resendCalls;

    // The first attempt creates the account in Keycloak and stops before the email.
    idpConnector.interruptBeforeEmail = true;
    const ensureTask = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, apiBoss, {
        operation: "ensure_account",
        personId: interruptedPerson.id,
        systemId: idpSystemId,
        retryLimit: 3,
        retryDelaySeconds: 1,
      }),
    );
    const ensureResult = await waitForTaskDoneOrFailed(tdb, ensureTask.id, 15_000);

    expect(ensureResult.status).toBe("done");
    expect(ensureResult.attempts).toBe(2);
    const account = idpConnector.accountsByLogin.get("orlova");
    if (!account) throw new Error("interrupted account was not created");
    expect(ensureResult.result).toEqual({ result: "already", externalId: account.externalId });
    expect(idpConnector.accountsByLogin.size).toBe(accountsBefore + 1);
    expect(idpConnector.resendCalls).toBe(resendCallsBefore + 1);
    expect(account.emailsSent).toBe(1);

    const personAfter = await tdb.appDb
      .selectFrom("person")
      .select(["status"])
      .where("id", "=", interruptedPerson.id)
      .executeTakeFirstOrThrow();
    expect(personAfter.status).toBe("active");
    const linked = await tdb.appDb
      .selectFrom("external_account")
      .selectAll()
      .where("system_id", "=", idpSystemId)
      .where("person_id", "=", interruptedPerson.id)
      .executeTakeFirstOrThrow();
    expect(linked.external_id).toBe(account.externalId);
    const ensureAudit = await tdb.appDb
      .selectFrom("audit_event")
      .selectAll()
      .where("object_type", "=", AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT)
      .where("object_id", "=", linked.id)
      .where("action", "=", AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP)
      .executeTakeFirstOrThrow();
    expect(ensureAudit.details).toMatchObject({
      operation: "ensure_account",
      result: "already",
      systemCode: "keycloak-idp",
      personId: interruptedPerson.id,
      externalId: account.externalId,
      inviteSent: true,
    });

    // The invitation is delivered, so a later ensure_account sends nothing.
    const repeatTask = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, apiBoss, {
        operation: "ensure_account",
        personId: interruptedPerson.id,
        systemId: idpSystemId,
      }),
    );
    const repeatResult = await waitForTaskDoneOrFailed(tdb, repeatTask.id);
    expect(repeatResult.status).toBe("done");
    expect(repeatResult.result).toEqual({ result: "already", externalId: account.externalId });
    expect(idpConnector.resendCalls).toBe(resendCallsBefore + 1);
    expect(account.emailsSent).toBe(1);
    expect(idpConnector.accountsByLogin.size).toBe(accountsBefore + 1);
  }, 20_000);

  it("ensure_account sends no invitation for an existing account whose password is already set", async () => {
    const person = await tdb.appDb
      .insertInto("person")
      .values({
        login: "smirnov",
        full_name: "Смирнов Павел",
        email: "pavel.smirnov@example.com",
        status: "pending",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const existing = idpConnector.seedAccount("smirnov", "pavel.smirnov@example.com");
    const resendCallsBefore = idpConnector.resendCalls;

    const ensureTask = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, apiBoss, {
        operation: "ensure_account",
        personId: person.id,
        systemId: idpSystemId,
      }),
    );
    const ensureResult = await waitForTaskDoneOrFailed(tdb, ensureTask.id);

    expect(ensureResult.status).toBe("done");
    expect(ensureResult.result).toEqual({ result: "already", externalId: existing.externalId });
    expect(idpConnector.resendCalls).toBe(resendCallsBefore);
    expect(existing.emailsSent).toBe(0);

    const personAfter = await tdb.appDb
      .selectFrom("person")
      .select(["status"])
      .where("id", "=", person.id)
      .executeTakeFirstOrThrow();
    expect(personAfter.status).toBe("active");
    const linked = await tdb.appDb
      .selectFrom("external_account")
      .selectAll()
      .where("system_id", "=", idpSystemId)
      .where("person_id", "=", person.id)
      .executeTakeFirstOrThrow();
    expect(linked.external_id).toBe(existing.externalId);
    expect(linked.created_by_dopusk).toBe(false);
    const ensureAudit = await tdb.appDb
      .selectFrom("audit_event")
      .selectAll()
      .where("object_type", "=", AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT)
      .where("object_id", "=", linked.id)
      .where("action", "=", AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP)
      .execute();
    expect(ensureAudit).toHaveLength(1);
    expect(ensureAudit[0]?.details).toEqual({
      operation: "ensure_account",
      result: "already",
      systemCode: "keycloak-idp",
      personId: person.id,
      externalId: existing.externalId,
      createdByDopusk: false,
    });
  }, 15_000);

  it("ensure_account under person row lock skips disabled person when offboarding overtakes onboarding", async () => {
    const racePerson = await tdb.appDb
      .insertInto("person")
      .values({
        login: "race-user",
        full_name: "Race User",
        email: "race@example.com",
        status: "pending",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    let releaseOffboardLock!: () => void;
    const offboardLockHeld = new Promise<void>((resolve) => {
      releaseOffboardLock = resolve;
    });
    let offboardLockedReady!: () => void;
    const offboardReadyPromise = new Promise<void>((resolve) => {
      offboardLockedReady = resolve;
    });

    const offboardTx = tdb.appDb.transaction().execute(async (trx) => {
      await trx
        .updateTable("person")
        .set({ status: "disabled", disabled_at: clock.now() })
        .where("id", "=", racePerson.id)
        .execute();
      offboardLockedReady();
      await offboardLockHeld;
    });

    try {
      await offboardReadyPromise;
      const ensureCallsBeforeRace = idpConnector.ensureCalls;
      const raceTask = await tdb.appDb.transaction().execute((trx) =>
        enqueueOutboxTask(trx, apiBoss, {
          operation: "ensure_account",
          personId: racePerson.id,
          systemId: idpSystemId,
        }),
      );
      await Bun.sleep(700);
      releaseOffboardLock();
      await offboardTx;

      const raceResult = await waitForTaskDoneOrFailed(tdb, raceTask.id);
      expect(raceResult.status).toBe("done");
      expect(raceResult.result).toEqual({ result: "skipped" });
      expect(idpConnector.ensureCalls).toBe(ensureCallsBeforeRace);

      const raceExt = await tdb.appDb
        .selectFrom("external_account")
        .select("id")
        .where("person_id", "=", racePerson.id)
        .executeTakeFirst();
      expect(raceExt).toBeUndefined();
    } finally {
      releaseOffboardLock();
      await offboardTx.catch(() => {});
    }
  }, 15_000);

  it("ensure_account fails permanently on attempt 1 when person has no email", async () => {
    const noEmailPerson = await tdb.appDb
      .insertInto("person")
      .values({
        login: "no-email-person",
        full_name: "No Email",
        email: null,
        status: "pending",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const noEmailTask = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, apiBoss, {
        operation: "ensure_account",
        personId: noEmailPerson.id,
        systemId: idpSystemId,
        retryLimit: 3,
        retryDelaySeconds: 1,
      }),
    );
    const noEmailResult = await waitForTaskDoneOrFailed(tdb, noEmailTask.id);
    expect(noEmailResult.status).toBe("failed");
    expect(noEmailResult.attempts).toBe(1);
    expect(noEmailResult.last_error).toContain("no email");
  }, 15_000);

  it("disable_account sets external_account.disabled_at, audits, repeats as already, and rejects protected accounts", async () => {
    const person = await tdb.appDb
      .insertInto("person")
      .values({
        login: "offboard-target",
        full_name: "Offboard Target",
        email: "offboard-target@example.com",
        status: "pending",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const ensureTask = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, apiBoss, {
        operation: "ensure_account",
        personId: person.id,
        systemId: idpSystemId,
      }),
    );
    const ensureResult = await waitForTaskDoneOrFailed(tdb, ensureTask.id);
    expect(ensureResult.status).toBe("done");
    const ensuredExtId = (ensureResult.result as { externalId: string }).externalId;

    const extRow = await tdb.appDb
      .selectFrom("external_account")
      .select(["id"])
      .where("system_id", "=", idpSystemId)
      .where("person_id", "=", person.id)
      .executeTakeFirstOrThrow();

    clock.advanceBy(60_000);
    const disableTask = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, apiBoss, {
        operation: "disable_account",
        personId: person.id,
        systemId: idpSystemId,
      }),
    );
    const disableResult = await waitForTaskDoneOrFailed(tdb, disableTask.id);
    expect(disableResult.status).toBe("done");
    expect(disableResult.result).toEqual({ result: "changed", externalId: ensuredExtId });
    expect(idpConnector.accountsById.get(ensuredExtId)?.enabled).toBe(false);

    const disabledExt = await tdb.appDb
      .selectFrom("external_account")
      .select(["disabled_at"])
      .where("id", "=", extRow.id)
      .executeTakeFirstOrThrow();
    expect(disabledExt.disabled_at?.toISOString()).toBe(clock.now().toISOString());

    const disableAudit = await tdb.appDb
      .selectFrom("audit_event")
      .selectAll()
      .where("object_type", "=", AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT)
      .where("object_id", "=", extRow.id)
      .where("action", "=", AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP)
      .orderBy("id", "desc")
      .executeTakeFirst();
    expect(disableAudit).toBeDefined();
    expect(disableAudit?.details).toMatchObject({
      operation: "disable_account",
      result: "changed",
      systemCode: "keycloak-idp",
      personId: person.id,
      externalId: ensuredExtId,
    });

    // Repeat disable_account -> already without calling connector again
    const disableCallsBeforeRepeat = idpConnector.disableCalls;
    const repeatDisableTask = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, apiBoss, {
        operation: "disable_account",
        personId: person.id,
        systemId: idpSystemId,
      }),
    );
    const repeatDisableResult = await waitForTaskDoneOrFailed(tdb, repeatDisableTask.id);
    expect(repeatDisableResult.status).toBe("done");
    expect(repeatDisableResult.result).toEqual({ result: "already", externalId: ensuredExtId });
    expect(idpConnector.disableCalls).toBe(disableCallsBeforeRepeat);

    // Protected account disable -> permanent failure, disabled_at stays null
    const protectedPerson = await tdb.appDb
      .insertInto("person")
      .values({
        login: "break-glass",
        full_name: "Break Glass",
        email: "break-glass@example.org",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const protectedExt = await tdb.appDb
      .insertInto("external_account")
      .values({
        system_id: idpSystemId,
        external_id: "kc-break-glass",
        login: "break-glass",
        person_id: protectedPerson.id,
        created_by_dopusk: false,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const protectedDisableTask = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, apiBoss, {
        operation: "disable_account",
        personId: protectedPerson.id,
        systemId: idpSystemId,
        retryLimit: 3,
        retryDelaySeconds: 1,
      }),
    );
    const protectedResult = await waitForTaskDoneOrFailed(tdb, protectedDisableTask.id);
    expect(protectedResult.status).toBe("failed");
    expect(protectedResult.attempts).toBe(1);
    expect(protectedResult.last_error).toContain("Protected");

    const protectedExtAfter = await tdb.appDb
      .selectFrom("external_account")
      .select(["disabled_at"])
      .where("id", "=", protectedExt.id)
      .executeTakeFirstOrThrow();
    expect(protectedExtAfter.disabled_at).toBeNull();
  }, 15_000);

  it("disable_account closes the step when the account is already gone from the system", async () => {
    const person = await tdb.appDb
      .insertInto("person")
      .values({
        login: "gone-target",
        full_name: "Gone Target",
        email: "gone-target@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const ext = await tdb.appDb
      .insertInto("external_account")
      .values({
        system_id: idpSystemId,
        external_id: "kc-deleted-in-source",
        login: "gone-target",
        person_id: person.id,
        created_by_dopusk: true,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const task = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, apiBoss, {
        operation: "disable_account",
        personId: person.id,
        systemId: idpSystemId,
        retryLimit: 3,
        retryDelaySeconds: 1,
      }),
    );
    const result = await waitForTaskDoneOrFailed(tdb, task.id);
    expect(result.status).toBe("done");
    expect(result.result).toEqual({
      result: "already",
      externalId: "kc-deleted-in-source",
      accountMissing: true,
    });

    const after = await tdb.appDb
      .selectFrom("external_account")
      .select(["disabled_at"])
      .where("id", "=", ext.id)
      .executeTakeFirstOrThrow();
    expect(after.disabled_at?.toISOString()).toBe(clock.now().toISOString());
  }, 15_000);

  it("enable_account enables a disabled account, clears disabled_at, audits, repeats as already, and keeps protected and offboarded accounts untouched", async () => {
    const person = await tdb.appDb
      .insertInto("person")
      .values({
        login: "returning-target",
        full_name: "Returning Target",
        email: "returning-target@example.com",
        status: "pending",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const ensureTask = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, apiBoss, {
        operation: "ensure_account",
        personId: person.id,
        systemId: idpSystemId,
      }),
    );
    const ensureResult = await waitForTaskDoneOrFailed(tdb, ensureTask.id);
    expect(ensureResult.status).toBe("done");
    const extId = (ensureResult.result as { externalId: string }).externalId;
    const extRow = await tdb.appDb
      .selectFrom("external_account")
      .select(["id"])
      .where("system_id", "=", idpSystemId)
      .where("person_id", "=", person.id)
      .executeTakeFirstOrThrow();

    const disableTask = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, apiBoss, {
        operation: "disable_account",
        personId: person.id,
        systemId: idpSystemId,
      }),
    );
    expect((await waitForTaskDoneOrFailed(tdb, disableTask.id)).status).toBe("done");
    expect(idpConnector.accountsById.get(extId)?.enabled).toBe(false);

    const enableTask = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, apiBoss, {
        operation: "enable_account",
        personId: person.id,
        systemId: idpSystemId,
      }),
    );
    const enableResult = await waitForTaskDoneOrFailed(tdb, enableTask.id);
    expect(enableResult.status).toBe("done");
    expect(enableResult.result).toEqual({ result: "changed", externalId: extId });
    expect(idpConnector.accountsById.get(extId)?.enabled).toBe(true);
    const enabledExt = await tdb.appDb
      .selectFrom("external_account")
      .select(["disabled_at"])
      .where("id", "=", extRow.id)
      .executeTakeFirstOrThrow();
    expect(enabledExt.disabled_at).toBeNull();

    const enableAudit = await tdb.appDb
      .selectFrom("audit_event")
      .selectAll()
      .where("object_type", "=", AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT)
      .where("object_id", "=", extRow.id)
      .where("action", "=", AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP)
      .orderBy("id", "desc")
      .executeTakeFirstOrThrow();
    expect(enableAudit.details).toMatchObject({
      operation: "enable_account",
      result: "changed",
      systemCode: "keycloak-idp",
      personId: person.id,
      externalId: extId,
    });

    // Repeat reaches the connector (the account may have been disabled outside) and reports already.
    const callsBeforeRepeat = idpConnector.enableCalls;
    const repeatTask = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, apiBoss, {
        operation: "enable_account",
        personId: person.id,
        systemId: idpSystemId,
      }),
    );
    const repeatResult = await waitForTaskDoneOrFailed(tdb, repeatTask.id);
    expect(repeatResult.status).toBe("done");
    expect(repeatResult.result).toEqual({ result: "already", externalId: extId });
    expect(idpConnector.enableCalls).toBe(callsBeforeRepeat + 1);

    // Offboarded again before the task ran -> skipped, the account stays disabled
    await tdb.appDb
      .updateTable("person")
      .set({ status: "disabled", disabled_at: clock.now() })
      .where("id", "=", person.id)
      .execute();
    const stateBefore = idpConnector.accountsById.get(extId);
    if (!stateBefore) throw new Error("account state missing");
    stateBefore.enabled = false;
    await tdb.appDb
      .updateTable("external_account")
      .set({ disabled_at: clock.now() })
      .where("id", "=", extRow.id)
      .execute();
    const callsBeforeSkip = idpConnector.enableCalls;
    const skippedTask = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, apiBoss, {
        operation: "enable_account",
        personId: person.id,
        systemId: idpSystemId,
      }),
    );
    const skippedResult = await waitForTaskDoneOrFailed(tdb, skippedTask.id);
    expect(skippedResult.status).toBe("done");
    expect(skippedResult.result).toEqual({ result: "skipped" });
    expect(idpConnector.enableCalls).toBe(callsBeforeSkip);
    expect(stateBefore.enabled).toBe(false);

    // Protected account -> permanent failure, nothing changes
    const protectedPerson = await tdb.appDb
      .insertInto("person")
      .values({
        login: "break-glass-two",
        full_name: "Break Glass Two",
        email: "break-glass-two@example.org",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const protectedExt = await tdb.appDb
      .insertInto("external_account")
      .values({
        system_id: idpSystemId,
        external_id: "kc-break-glass-enable",
        login: "break-glass",
        person_id: protectedPerson.id,
        created_by_dopusk: false,
        disabled_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const protectedTask = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, apiBoss, {
        operation: "enable_account",
        personId: protectedPerson.id,
        systemId: idpSystemId,
        retryLimit: 3,
        retryDelaySeconds: 1,
      }),
    );
    const protectedResult = await waitForTaskDoneOrFailed(tdb, protectedTask.id);
    expect(protectedResult.status).toBe("failed");
    expect(protectedResult.attempts).toBe(1);
    expect(protectedResult.last_error).toContain("Protected");
    const protectedAfter = await tdb.appDb
      .selectFrom("external_account")
      .select(["disabled_at"])
      .where("id", "=", protectedExt.id)
      .executeTakeFirstOrThrow();
    expect(protectedAfter.disabled_at).not.toBeNull();
  }, 30_000);

  it("gitlab ensure_account retries when identity account is missing, links OIDC identity, audits without secrets, and supports grant + disable_account", async () => {
    const person = await tdb.appDb
      .insertInto("person")
      .values({
        login: "dopusk-test-elena",
        full_name: "Соколова Елена",
        email: "elena.sokolova@example.com",
        status: "pending",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    gitlabStub.clearRequests();
    const ensureTask = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, apiBoss, {
        operation: "ensure_account",
        personId: person.id,
        systemId: gitlabSystemId,
        retryLimit: 3,
        retryDelaySeconds: 1,
      }),
    );

    // Wait for first retryable attempt before identity account exists
    const attemptDeadline = Date.now() + 10_000;
    while (Date.now() < attemptDeadline) {
      const row = await tdb.appDb
        .selectFrom("outbox_task")
        .select(["status", "attempts"])
        .where("id", "=", ensureTask.id)
        .executeTakeFirstOrThrow();
      if (row.attempts >= 1) {
        expect(row.status).toBe("queued");
        break;
      }
      await Bun.sleep(50);
    }
    expect(gitlabStub.requests).toEqual([]);

    // The identity account appears in auth.identitySystem, as after onboarding creates it
    await tdb.appDb
      .insertInto("external_account")
      .values({
        system_id: idpSystemId,
        external_id: "kc-sub-elena",
        login: "dopusk-test-elena",
        person_id: person.id,
        created_by_dopusk: true,
      })
      .execute();

    const ensureResult = await waitForTaskDoneOrFailed(tdb, ensureTask.id, 15_000);
    expect(ensureResult.status).toBe("done");
    const glExternalId = (ensureResult.result as { externalId: string }).externalId;
    expect(ensureResult.result).toEqual({ result: "changed", externalId: glExternalId });

    // Non-identity system does not activate pending person
    const personAfterEnsure = await tdb.appDb
      .selectFrom("person")
      .select(["status"])
      .where("id", "=", person.id)
      .executeTakeFirstOrThrow();
    expect(personAfterEnsure.status).toBe("pending");

    const glAccount = await tdb.appDb
      .selectFrom("external_account")
      .selectAll()
      .where("system_id", "=", gitlabSystemId)
      .where("person_id", "=", person.id)
      .executeTakeFirstOrThrow();
    expect(glAccount.external_id).toBe(glExternalId);
    expect(glAccount.created_by_dopusk).toBe(true);

    const stubUser = gitlabStub.state.users.get(Number(glExternalId));
    expect(stubUser?.identities).toEqual([
      { provider: "openid_connect", extern_uid: "kc-sub-elena" },
    ]);

    const ensureAudit = await tdb.appDb
      .selectFrom("audit_event")
      .selectAll()
      .where("object_type", "=", AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT)
      .where("object_id", "=", glAccount.id)
      .where("action", "=", AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP)
      .orderBy("id", "asc")
      .executeTakeFirstOrThrow();
    expect(ensureAudit.details).toMatchObject({
      operation: "ensure_account",
      result: "changed",
      systemCode: "gitlab-main",
      personId: person.id,
      externalId: glExternalId,
      createdByDopusk: true,
    });
    expect(JSON.stringify(ensureAudit)).not.toContain(gitlabSecretToken);

    // Repeat ensure_account -> already, no second GitLab user; grant membership after account exists
    const userCountBeforeRepeat = gitlabStub.state.users.size;
    const repeatEnsureTask = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, apiBoss, {
        operation: "ensure_account",
        personId: person.id,
        systemId: gitlabSystemId,
      }),
    );
    const repeatEnsureResult = await waitForTaskDoneOrFailed(tdb, repeatEnsureTask.id);
    expect(repeatEnsureResult.status).toBe("done");
    expect(repeatEnsureResult.result).toEqual({ result: "already", externalId: glExternalId });
    expect(gitlabStub.state.users.size).toBe(userCountBeforeRepeat);

    const glConnector = resolveSystemConnector("gitlab-main");
    const glRef: GitLabExternalRef = { object: "group:platform/core", level: "developer" };
    await expect(
      glConnector.grant(
        { externalId: glAccount.external_id, login: glAccount.login ?? undefined },
        glRef,
      ),
    ).resolves.toMatchObject({ result: "changed" });

    // Disable GitLab account -> blocks user without deleting, sets disabled_at, audits without token
    clock.advanceBy(60_000);
    const disableTask = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, apiBoss, {
        operation: "disable_account",
        personId: person.id,
        systemId: gitlabSystemId,
      }),
    );
    const disableResult = await waitForTaskDoneOrFailed(tdb, disableTask.id);
    expect(disableResult.status).toBe("done");
    expect(disableResult.result).toEqual({ result: "changed", externalId: glExternalId });
    expect(gitlabStub.state.users.get(Number(glExternalId))?.state).toBe("blocked");

    const disabledRow = await tdb.appDb
      .selectFrom("external_account")
      .select(["disabled_at"])
      .where("id", "=", glAccount.id)
      .executeTakeFirstOrThrow();
    expect(disabledRow.disabled_at?.toISOString()).toBe(clock.now().toISOString());

    const disableAudit = await tdb.appDb
      .selectFrom("audit_event")
      .selectAll()
      .where("object_type", "=", AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT)
      .where("object_id", "=", glAccount.id)
      .where("action", "=", AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP)
      .orderBy("id", "desc")
      .executeTakeFirstOrThrow();
    expect(disableAudit.details).toMatchObject({
      operation: "disable_account",
      result: "changed",
      systemCode: "gitlab-main",
      personId: person.id,
      externalId: glExternalId,
    });
    expect(JSON.stringify(disableAudit)).not.toContain(gitlabSecretToken);
  }, 20_000);

  it("gitlab worker handlers reject out-of-prefix logins with zero requests and refuse protected accounts", async () => {
    const outOfPrefixPerson = await tdb.appDb
      .insertInto("person")
      .values({
        login: "outside-prefix-user",
        full_name: "Outside Prefix",
        email: "outside-prefix@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await tdb.appDb
      .insertInto("external_account")
      .values({
        system_id: idpSystemId,
        external_id: "kc-sub-outside",
        login: "outside-prefix-user",
        person_id: outOfPrefixPerson.id,
        created_by_dopusk: false,
      })
      .execute();

    gitlabStub.clearRequests();
    const ensurePrefixTask = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, apiBoss, {
        operation: "ensure_account",
        personId: outOfPrefixPerson.id,
        systemId: gitlabSystemId,
        retryLimit: 3,
        retryDelaySeconds: 1,
      }),
    );
    const ensurePrefixResult = await waitForTaskDoneOrFailed(tdb, ensurePrefixTask.id);
    expect(ensurePrefixResult.status).toBe("failed");
    expect(ensurePrefixResult.attempts).toBe(1);
    expect(ensurePrefixResult.last_error).toContain("usernamePrefix");
    expect(gitlabStub.requests).toEqual([]);

    const outOfPrefixGlExt = await tdb.appDb
      .insertInto("external_account")
      .values({
        system_id: gitlabSystemId,
        external_id: "51",
        login: "outside-prefix-user",
        person_id: outOfPrefixPerson.id,
        created_by_dopusk: false,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const disablePrefixTask = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, apiBoss, {
        operation: "disable_account",
        personId: outOfPrefixPerson.id,
        systemId: gitlabSystemId,
        retryLimit: 3,
        retryDelaySeconds: 1,
      }),
    );
    const disablePrefixResult = await waitForTaskDoneOrFailed(tdb, disablePrefixTask.id);
    expect(disablePrefixResult.status).toBe("failed");
    expect(disablePrefixResult.attempts).toBe(1);
    expect(gitlabStub.requests).toEqual([]);

    const outOfPrefixGlAfter = await tdb.appDb
      .selectFrom("external_account")
      .select(["disabled_at"])
      .where("id", "=", outOfPrefixGlExt.id)
      .executeTakeFirstOrThrow();
    expect(outOfPrefixGlAfter.disabled_at).toBeNull();

    // Protected account (configured `gitlab-admin-bot`) -> permanent failure
    const protectedPerson = await tdb.appDb
      .insertInto("person")
      .values({
        login: "gitlab-admin-bot",
        full_name: "GitLab Admin Bot",
        email: "gitlab-admin-bot@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const protectedGlExt = await tdb.appDb
      .insertInto("external_account")
      .values({
        system_id: gitlabSystemId,
        external_id: "50",
        login: "gitlab-admin-bot",
        person_id: protectedPerson.id,
        created_by_dopusk: false,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const protectedDisableTask = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, apiBoss, {
        operation: "disable_account",
        personId: protectedPerson.id,
        systemId: gitlabSystemId,
        retryLimit: 3,
        retryDelaySeconds: 1,
      }),
    );
    const protectedResult = await waitForTaskDoneOrFailed(tdb, protectedDisableTask.id);
    expect(protectedResult.status).toBe("failed");
    expect(protectedResult.attempts).toBe(1);
    expect(protectedResult.last_error).toContain("protected");
    expect(gitlabStub.requests).toEqual([]);

    const protectedGlAfter = await tdb.appDb
      .selectFrom("external_account")
      .select(["disabled_at"])
      .where("id", "=", protectedGlExt.id)
      .executeTakeFirstOrThrow();
    expect(protectedGlAfter.disabled_at).toBeNull();
  }, 15_000);

  it("gitlab ensure_account retries no earlier than Retry-After after 429, while a plain failure retries on the queue delay", async () => {
    const ensureGitLabAccount = async (login: string, fullName: string, email: string) => {
      const person = await tdb.appDb
        .insertInto("person")
        .values({ login, full_name: fullName, email, status: "pending" })
        .returning("id")
        .executeTakeFirstOrThrow();
      await tdb.appDb
        .insertInto("external_account")
        .values({
          system_id: idpSystemId,
          external_id: `kc-sub-${login}`,
          login,
          person_id: person.id,
          created_by_dopusk: true,
        })
        .execute();
      const task = await tdb.appDb.transaction().execute((trx) =>
        enqueueOutboxTask(trx, apiBoss, {
          operation: "ensure_account",
          personId: person.id,
          systemId: gitlabSystemId,
          retryLimit: 3,
          retryDelaySeconds: 1,
        }),
      );
      return task;
    };
    const createUserRequests = () =>
      gitlabStub.requests.filter(
        (request) => request.method === "POST" && request.path === "/api/v4/users",
      );

    gitlabStub.clearRequests();
    gitlabStub.queueFault({
      method: "POST",
      pathPrefix: "/api/v4/users",
      status: 429,
      headers: { "retry-after": "5" },
      body: { message: "Retry later" },
    });
    const rateLimitedTask = await ensureGitLabAccount(
      "dopusk-test-marina",
      "Морская Марина",
      "marina.morskaya@example.com",
    );
    const rateLimitedResult = await waitForTaskDoneOrFailed(tdb, rateLimitedTask.id, 20_000);

    expect(rateLimitedResult.status).toBe("done");
    expect(rateLimitedResult.attempts).toBe(2);
    expect(rateLimitedResult.last_error).toBeNull();
    const rateLimitedRequests = createUserRequests();
    expect(rateLimitedRequests).toHaveLength(2);
    const rateLimitedGap =
      (rateLimitedRequests[1]?.receivedAt ?? 0) - (rateLimitedRequests[0]?.receivedAt ?? 0);
    expect(rateLimitedGap).toBeGreaterThanOrEqual(4_800);
    expect(
      [...gitlabStub.state.users.values()].filter((user) => user.username === "dopusk-test-marina"),
    ).toHaveLength(1);

    gitlabStub.clearRequests();
    gitlabStub.queueFault({
      method: "POST",
      pathPrefix: "/api/v4/users",
      status: 503,
      body: { message: "Internal Server Error" },
    });
    const plainTask = await ensureGitLabAccount(
      "dopusk-test-oleg",
      "Олегов Олег",
      "oleg.olegov@example.com",
    );
    const plainResult = await waitForTaskDoneOrFailed(tdb, plainTask.id, 20_000);

    expect(plainResult.status).toBe("done");
    expect(plainResult.attempts).toBe(2);
    const plainRequests = createUserRequests();
    expect(plainRequests).toHaveLength(2);
    const plainGap = (plainRequests[1]?.receivedAt ?? 0) - (plainRequests[0]?.receivedAt ?? 0);
    expect(plainGap).toBeGreaterThanOrEqual(800);
    expect(plainGap).toBeLessThan(rateLimitedGap);
  }, 45_000);

  it("disable_account removes in-scope snapshot memberships (including unmanaged) and skips out-of-scope groups in GitLab", async () => {
    const person = await tdb.appDb
      .insertInto("person")
      .values({
        login: "dopusk-test-offbmem",
        full_name: "Offb Mem User",
        email: "dopusk-test-offbmem@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    gitlabStub.state.users.set(801, {
      id: 801,
      username: "dopusk-test-offbmem",
      name: "Offb Mem User",
      state: "active",
      email: "dopusk-test-offbmem@example.com",
      identities: [],
    });
    const inScopeMembers = gitlabStub.state.groupMembers.get("platform/core") ?? new Map();
    inScopeMembers.set(801, { userId: 801, level: 30, expiresAt: null });
    gitlabStub.state.groupMembers.set("platform/core", inScopeMembers);

    const ext = await tdb.appDb
      .insertInto("external_account")
      .values({
        system_id: gitlabSystemId,
        external_id: "801",
        login: "dopusk-test-offbmem",
        person_id: person.id,
        created_by_dopusk: false,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    // Seed snapshot rows: one in-scope group (unmanaged — no dopusk grant) and one out-of-scope group.
    await tdb.appDb
      .insertInto("external_object")
      .values([
        {
          system_id: gitlabSystemId,
          kind: "group",
          external_id: "group:platform/core",
          parent_external_id: "",
          name: "Platform Core",
          attrs: {},
          seen_at: clock.now(),
        },
        {
          system_id: gitlabSystemId,
          kind: "group",
          external_id: "group:outside/secret",
          parent_external_id: "",
          name: "Outside Secret",
          attrs: {},
          seen_at: clock.now(),
        },
        {
          system_id: gitlabSystemId,
          kind: "membership",
          external_id: "801",
          parent_external_id: "group:platform/core",
          name: "dopusk-test-offbmem",
          attrs: { level: "developer" },
          seen_at: clock.now(),
        },
        {
          system_id: gitlabSystemId,
          kind: "membership",
          external_id: "801",
          parent_external_id: "group:outside/secret",
          name: "dopusk-test-offbmem",
          attrs: { level: "maintainer" },
          seen_at: clock.now(),
        },
      ])
      .onConflict((oc) => oc.doNothing())
      .execute();

    gitlabStub.clearRequests();
    const disableTask = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, apiBoss, {
        operation: "disable_account",
        personId: person.id,
        systemId: gitlabSystemId,
      }),
    );
    const disableResult = await waitForTaskDoneOrFailed(tdb, disableTask.id);
    expect(disableResult.status).toBe("done");
    expect(disableResult.result).toEqual({
      result: "changed",
      externalId: "801",
      removedMemberships: ["group:platform/core"],
    });
    expect(gitlabStub.state.users.get(801)?.state).toBe("blocked");
    expect(gitlabStub.state.groupMembers.get("platform/core")?.has(801)).toBe(false);
    expect(
      gitlabStub.requests.some(
        (req) => req.path.includes("outside%2Fsecret") || req.path.includes("outside/secret"),
      ),
    ).toBe(false);

    const disableAudit = await tdb.appDb
      .selectFrom("audit_event")
      .select("details")
      .where("object_type", "=", AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT)
      .where("object_id", "=", ext.id)
      .where("action", "=", AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP)
      .orderBy("id", "desc")
      .executeTakeFirstOrThrow();
    expect(disableAudit.details).toMatchObject({
      operation: "disable_account",
      result: "changed",
      removedMemberships: ["group:platform/core"],
    });
  }, 20_000);

  it("disable_account does not touch memberships of protected, connector token, or import-excluded accounts", async () => {
    // 1. Protected account (active dopusk admin)
    const adminPerson = await tdb.appDb
      .insertInto("person")
      .values({
        login: "offb-admin-prot",
        full_name: "Offb Admin Protected",
        email: "offb-admin-prot@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.appDb
      .insertInto("auth_user")
      .values({
        id: "auth-offb-admin-prot",
        name: "Offb Admin Protected",
        email: "offb-admin-prot@example.com",
        email_verified: true,
        role: "admin",
        banned: false,
        person_id: adminPerson.id,
        locale: "en",
      })
      .execute();
    const adminAcc = idpConnector.seedAccount("offb-admin-prot", "offb-admin-prot@example.com");
    idpConnector.memberships.set("/kc-prot-group", new Set([adminAcc.externalId]));
    await tdb.appDb
      .insertInto("external_account")
      .values({
        system_id: idpSystemId,
        external_id: adminAcc.externalId,
        login: adminAcc.login,
        person_id: adminPerson.id,
        created_by_dopusk: false,
      })
      .execute();

    // 2. Connector's own token account (marked in snapshot)
    const tokenPerson = await tdb.appDb
      .insertInto("person")
      .values({
        login: "connector-token-acct",
        full_name: "Connector Token Account",
        email: "connector-token-acct@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const tokenAcc = idpConnector.seedAccount(
      "connector-token-acct",
      "connector-token-acct@example.com",
    );
    idpConnector.memberships.set("/kc-token-group", new Set([tokenAcc.externalId]));
    await tdb.appDb
      .insertInto("external_account")
      .values({
        system_id: idpSystemId,
        external_id: tokenAcc.externalId,
        login: tokenAcc.login,
        person_id: tokenPerson.id,
        created_by_dopusk: false,
      })
      .execute();

    // 3. Import-excluded account (connection.import.excludeAccounts includes excluded-offb-user)
    const excludedPerson = await tdb.appDb
      .insertInto("person")
      .values({
        login: "excluded-offb-user",
        full_name: "Excluded Offb User",
        email: "excluded-offb-user@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const excludedAcc = idpConnector.seedAccount(
      "excluded-offb-user",
      "excluded-offb-user@example.com",
    );
    idpConnector.memberships.set("/kc-excl-group", new Set([excludedAcc.externalId]));
    await tdb.appDb
      .insertInto("external_account")
      .values({
        system_id: idpSystemId,
        external_id: excludedAcc.externalId,
        login: excludedAcc.login,
        person_id: excludedPerson.id,
        created_by_dopusk: false,
      })
      .execute();

    // 4. Control ordinary account in the same system: its membership MUST be removed.
    const ordinaryPerson = await tdb.appDb
      .insertInto("person")
      .values({
        login: "ordinary-offb-user",
        full_name: "Ordinary Offb User",
        email: "ordinary-offb-user@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const ordinaryAcc = idpConnector.seedAccount(
      "ordinary-offb-user",
      "ordinary-offb-user@example.com",
    );
    idpConnector.memberships.set("/kc-ordinary-group", new Set([ordinaryAcc.externalId]));
    await tdb.appDb
      .insertInto("external_account")
      .values({
        system_id: idpSystemId,
        external_id: ordinaryAcc.externalId,
        login: ordinaryAcc.login,
        person_id: ordinaryPerson.id,
        created_by_dopusk: false,
      })
      .execute();

    await tdb.appDb
      .insertInto("external_object")
      .values([
        {
          system_id: idpSystemId,
          kind: "account",
          external_id: tokenAcc.externalId,
          parent_external_id: "",
          name: tokenAcc.login,
          attrs: { login: tokenAcc.login, tokenAccount: true },
          seen_at: clock.now(),
        },
        {
          system_id: idpSystemId,
          kind: "group",
          external_id: "/kc-prot-group",
          parent_external_id: "",
          name: "KC Prot",
          attrs: {},
          seen_at: clock.now(),
        },
        {
          system_id: idpSystemId,
          kind: "group",
          external_id: "/kc-token-group",
          parent_external_id: "",
          name: "KC Token",
          attrs: {},
          seen_at: clock.now(),
        },
        {
          system_id: idpSystemId,
          kind: "group",
          external_id: "/kc-excl-group",
          parent_external_id: "",
          name: "KC Excl",
          attrs: {},
          seen_at: clock.now(),
        },
        {
          system_id: idpSystemId,
          kind: "group",
          external_id: "/kc-ordinary-group",
          parent_external_id: "",
          name: "KC Ordinary",
          attrs: {},
          seen_at: clock.now(),
        },
        {
          system_id: idpSystemId,
          kind: "membership",
          external_id: adminAcc.externalId,
          parent_external_id: "/kc-prot-group",
          name: adminAcc.login,
          attrs: {},
          seen_at: clock.now(),
        },
        {
          system_id: idpSystemId,
          kind: "membership",
          external_id: tokenAcc.externalId,
          parent_external_id: "/kc-token-group",
          name: tokenAcc.login,
          attrs: {},
          seen_at: clock.now(),
        },
        {
          system_id: idpSystemId,
          kind: "membership",
          external_id: excludedAcc.externalId,
          parent_external_id: "/kc-excl-group",
          name: excludedAcc.login,
          attrs: {},
          seen_at: clock.now(),
        },
        {
          system_id: idpSystemId,
          kind: "membership",
          external_id: ordinaryAcc.externalId,
          parent_external_id: "/kc-ordinary-group",
          name: ordinaryAcc.login,
          attrs: {},
          seen_at: clock.now(),
        },
      ])
      .onConflict((oc) => oc.doNothing())
      .execute();

    const revokeCountBefore = idpConnector.revokeCalls.length;

    const adminTask = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, apiBoss, {
        operation: "disable_account",
        personId: adminPerson.id,
        systemId: idpSystemId,
      }),
    );
    const tokenTask = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, apiBoss, {
        operation: "disable_account",
        personId: tokenPerson.id,
        systemId: idpSystemId,
      }),
    );
    const excludedTask = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, apiBoss, {
        operation: "disable_account",
        personId: excludedPerson.id,
        systemId: idpSystemId,
      }),
    );
    const ordinaryTask = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, apiBoss, {
        operation: "disable_account",
        personId: ordinaryPerson.id,
        systemId: idpSystemId,
      }),
    );

    const [adminRes, tokenRes, excludedRes, ordinaryRes] = await Promise.all([
      waitForTaskDoneOrFailed(tdb, adminTask.id),
      waitForTaskDoneOrFailed(tdb, tokenTask.id),
      waitForTaskDoneOrFailed(tdb, excludedTask.id),
      waitForTaskDoneOrFailed(tdb, ordinaryTask.id),
    ]);

    expect(adminRes.status).toBe("failed");
    expect(tokenRes.status).toBe("failed");
    expect(excludedRes.status).toBe("done");
    expect(excludedRes.result).toEqual({ result: "changed", externalId: excludedAcc.externalId });
    expect(ordinaryRes.status).toBe("done");
    expect(ordinaryRes.result).toEqual({
      result: "changed",
      externalId: ordinaryAcc.externalId,
      removedMemberships: ["/kc-ordinary-group"],
    });

    expect(idpConnector.memberships.get("/kc-prot-group")?.has(adminAcc.externalId)).toBe(true);
    expect(idpConnector.memberships.get("/kc-token-group")?.has(tokenAcc.externalId)).toBe(true);
    expect(idpConnector.memberships.get("/kc-excl-group")?.has(excludedAcc.externalId)).toBe(true);
    expect(idpConnector.memberships.get("/kc-ordinary-group")?.has(ordinaryAcc.externalId)).toBe(
      false,
    );

    const newRevokes = idpConnector.revokeCalls.slice(revokeCountBefore);
    expect(newRevokes).toEqual([
      { externalId: ordinaryAcc.externalId, object: "/kc-ordinary-group" },
    ]);
  }, 20_000);

  it("disable_account keeps snapshot memberships untouched when system offboardingUnmanagedAccess is keep", async () => {
    const keepConfig = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak-idp",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        KC_IDP_SECRET: "idp-secret-value",
        KC_SEC_SECRET: "sec-secret-value",
      },
      {
        profile: "worker",
        yaml: [
          "app:",
          "  baseUrl: https://dopusk.example.com",
          "auth:",
          "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
          "  identitySystem: keycloak-idp",
          "systems:",
          "  - code: keycloak-idp",
          "    name: Keycloak IdP",
          "    type: keycloak",
          "    connection:",
          "      baseUrl: https://idp.example.com",
          "      realm: main",
          "      clientId: dopusk-connector",
          "    secrets:",
          "      clientSecretEnv: KC_IDP_SECRET",
          "  - code: keycloak-secondary",
          "    name: Keycloak Secondary",
          "    type: keycloak",
          "    offboardingUnmanagedAccess: keep",
          "    connection:",
          "      baseUrl: https://idp2.example.com",
          "      realm: secondary",
          "      clientId: dopusk-connector",
          "    secrets:",
          "      clientSecretEnv: KC_SEC_SECRET",
          "",
        ].join("\n"),
      },
    );

    const keepPerson = await tdb.appDb
      .insertInto("person")
      .values({
        login: "keep-offb-user",
        full_name: "Keep Offb User",
        email: "keep-offb-user@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const keepAcc = secondaryConnector.seedAccount("keep-offb-user", "keep-offb-user@example.com");
    secondaryConnector.memberships.set("/kc-keep-group", new Set([keepAcc.externalId]));
    await tdb.appDb
      .insertInto("external_account")
      .values({
        system_id: secondarySystemId,
        external_id: keepAcc.externalId,
        login: keepAcc.login,
        person_id: keepPerson.id,
        created_by_dopusk: false,
      })
      .execute();
    await tdb.appDb
      .insertInto("external_object")
      .values([
        {
          system_id: secondarySystemId,
          kind: "group",
          external_id: "/kc-keep-group",
          parent_external_id: "",
          name: "KC Keep Group",
          attrs: {},
          seen_at: clock.now(),
        },
        {
          system_id: secondarySystemId,
          kind: "membership",
          external_id: keepAcc.externalId,
          parent_external_id: "/kc-keep-group",
          name: keepAcc.login,
          attrs: {},
          seen_at: clock.now(),
        },
      ])
      .onConflict((oc) => oc.doNothing())
      .execute();

    const registry = registerAccountHandlers(createOutboxRegistry(), {
      config: keepConfig,
      resolveConnector: (code) => {
        if (code === "keycloak-secondary") return secondaryConnector;
        throw new Error(`Unexpected system ${code}`);
      },
      onSecretRejected: async () => {},
    });
    const handler = registry.getInternal("disable_account");
    if (!handler) throw new Error("Missing disable_account handler");

    const revokesBefore = secondaryConnector.revokeCalls.length;
    const outcome = await handler.execute(
      {
        id: "999001",
        operation: "disable_account",
        grant_id: null,
        person_id: keepPerson.id,
        system_id: secondarySystemId,
        entitlement_id: null,
        notification_id: null,
        drift_event_id: null,
        payload: {},
        idempotency_key: `disable_account:${keepPerson.id}:${secondarySystemId}`,
        status: "queued",
        attempts: 1,
        last_error: null,
        result: null,
        requested_by: null,
        created_at: clock.now(),
        finished_at: null,
      },
      {
        db: tdb.appDb,
        clock,
        signal: new AbortController().signal,
        attempt: 1,
        retryCount: 0,
        retryLimit: 1,
      },
    );

    expect(outcome).toEqual({ result: "changed", externalId: keepAcc.externalId });
    expect(secondaryConnector.accountsById.get(keepAcc.externalId)?.enabled).toBe(false);
    expect(secondaryConnector.revokeCalls.slice(revokesBefore)).toEqual([]);
    expect(secondaryConnector.memberships.get("/kc-keep-group")?.has(keepAcc.externalId)).toBe(
      true,
    );
  }, 15_000);

  it("disable_account for an offboarding request skips when the person was reactivated", async () => {
    const person = await tdb.appDb
      .insertInto("person")
      .values({
        login: "reactivated-offb-user",
        full_name: "Reactivated Offb User",
        email: "reactivated-offb-user@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const acc = idpConnector.seedAccount(
      "reactivated-offb-user",
      "reactivated-offb-user@example.com",
    );
    idpConnector.memberships.set("/kc-reactivated-group", new Set([acc.externalId]));
    const ext = await tdb.appDb
      .insertInto("external_account")
      .values({
        system_id: idpSystemId,
        external_id: acc.externalId,
        login: acc.login,
        person_id: person.id,
        created_by_dopusk: false,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.appDb
      .insertInto("external_object")
      .values([
        {
          system_id: idpSystemId,
          kind: "group",
          external_id: "/kc-reactivated-group",
          parent_external_id: "",
          name: "KC Reactivated Group",
          attrs: {},
          seen_at: clock.now(),
        },
        {
          system_id: idpSystemId,
          kind: "membership",
          external_id: acc.externalId,
          parent_external_id: "/kc-reactivated-group",
          name: acc.login,
          attrs: {},
          seen_at: clock.now(),
        },
      ])
      .onConflict((oc) => oc.doNothing())
      .execute();

    const disableCallsBefore = idpConnector.disableCalls;
    const revokeCallsBefore = idpConnector.revokeCalls.length;
    const task = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, apiBoss, {
        operation: "disable_account",
        personId: person.id,
        systemId: idpSystemId,
        payload: { requestId: 99_999 },
      }),
    );
    const res = await waitForTaskDoneOrFailed(tdb, task.id);

    expect(res.status).toBe("done");
    expect(res.result).toEqual({ result: "skipped" });
    expect(idpConnector.disableCalls).toBe(disableCallsBefore);
    expect(idpConnector.revokeCalls.slice(revokeCallsBefore)).toEqual([]);
    expect(idpConnector.accountsById.get(acc.externalId)?.enabled).toBe(true);
    expect(idpConnector.memberships.get("/kc-reactivated-group")?.has(acc.externalId)).toBe(true);
    const extAfter = await tdb.appDb
      .selectFrom("external_account")
      .select("disabled_at")
      .where("id", "=", ext.id)
      .executeTakeFirstOrThrow();
    expect(extAfter.disabled_at).toBeNull();
  }, 15_000);

  it("disable_account retry branch wraps getTokenAccount errors with onSecretRejected, permanent kind, and remainingMemberships", async () => {
    const tokenErrConfig = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak-idp",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        KC_IDP_SECRET: "idp-secret-value",
        KC_SEC_SECRET: "sec-secret-value",
      },
      {
        profile: "worker",
        yaml: [
          "app:",
          "  baseUrl: https://dopusk.example.com",
          "auth:",
          "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
          "  identitySystem: keycloak-idp",
          "systems:",
          "  - code: keycloak-idp",
          "    name: Keycloak IdP",
          "    type: keycloak",
          "    connection:",
          "      baseUrl: https://idp.example.com",
          "      realm: main",
          "      clientId: dopusk-connector",
          "    secrets:",
          "      clientSecretEnv: KC_IDP_SECRET",
          "  - code: keycloak-secondary",
          "    name: Keycloak Secondary",
          "    type: keycloak",
          "    connection:",
          "      baseUrl: https://idp2.example.com",
          "      realm: secondary",
          "      clientId: dopusk-connector",
          "    secrets:",
          "      clientSecretEnv: KC_SEC_SECRET",
          "",
        ].join("\n"),
      },
    );

    const person = await tdb.appDb
      .insertInto("person")
      .values({
        login: "token-err-retry-user",
        full_name: "Token Err Retry User",
        email: "token-err-retry-user@example.com",
        status: "disabled",
        disabled_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await tdb.appDb
      .insertInto("external_account")
      .values({
        system_id: secondarySystemId,
        external_id: "kc-token-err-1",
        login: "token-err-retry-user",
        person_id: person.id,
        created_by_dopusk: false,
        disabled_at: clock.now(),
      })
      .execute();
    await tdb.appDb
      .insertInto("external_object")
      .values([
        {
          system_id: secondarySystemId,
          kind: "group",
          external_id: "/kc-token-err-group",
          parent_external_id: "",
          name: "Token Err Group",
          attrs: {},
          seen_at: clock.now(),
        },
        {
          system_id: secondarySystemId,
          kind: "membership",
          external_id: "kc-token-err-1",
          parent_external_id: "/kc-token-err-group",
          name: "token-err-retry-user",
          attrs: {},
          seen_at: clock.now(),
        },
      ])
      .onConflict((oc) => oc.doNothing())
      .execute();

    const rejectedCalls: string[] = [];
    const failingTokenConnector = Object.assign(new StubAccountConnector(), {
      async getTokenAccount() {
        throw new ConnectorError("permanent", "system_denied", "Token lookup denied");
      },
    });
    const registry = registerAccountHandlers(createOutboxRegistry(), {
      config: tokenErrConfig,
      resolveConnector: (code) => {
        if (code === "keycloak-secondary") return failingTokenConnector;
        throw new Error(`Unexpected system ${code}`);
      },
      onSecretRejected: async (code) => {
        rejectedCalls.push(code);
      },
    });
    const handler = registry.getInternal("disable_account");
    if (!handler) throw new Error("Missing disable_account handler");

    let caught: unknown;
    try {
      await handler.execute(
        {
          id: "999002",
          operation: "disable_account",
          grant_id: null,
          person_id: person.id,
          system_id: secondarySystemId,
          entitlement_id: null,
          notification_id: null,
          drift_event_id: null,
          payload: {},
          idempotency_key: `disable_account:${person.id}:${secondarySystemId}`,
          status: "queued",
          attempts: 1,
          last_error: null,
          result: null,
          requested_by: null,
          created_at: clock.now(),
          finished_at: null,
        },
        {
          db: tdb.appDb,
          clock,
          signal: new AbortController().signal,
          attempt: 1,
          retryCount: 0,
          retryLimit: 1,
        },
      );
    } catch (error) {
      caught = error;
    }

    expect(rejectedCalls).toEqual(["keycloak-secondary"]);
    expect(caught).toMatchObject({
      name: "TaskError",
      kind: "permanent",
      code: "system_denied",
      details: {
        externalId: "kc-token-err-1",
        remainingMemberships: [
          {
            object: "/kc-token-err-group",
            name: "Token Err Group",
            reason: "system_denied",
          },
        ],
      },
    });
  }, 15_000);

  function createDirectRoleDisableHarness(
    onSecretRejected: (code: string, error: unknown) => Promise<void> = async () => {},
  ) {
    const handlerConfig = (unmanagedAccess: "remove" | "keep") =>
      loadConfig(
        {
          DOPUSK_ENV: "test",
          DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
          DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak-idp",
          DOPUSK_DATABASE_URL: tdb.appUrl,
          KC_IDP_SECRET: "idp-secret-value",
          KC_SEC_SECRET: "sec-secret-value",
        },
        {
          profile: "worker",
          yaml: [
            "app:",
            "  baseUrl: https://dopusk.example.com",
            "auth:",
            "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
            "  identitySystem: keycloak-idp",
            "systems:",
            "  - code: keycloak-idp",
            "    name: Keycloak IdP",
            "    type: keycloak",
            "    connection:",
            "      baseUrl: https://idp.example.com",
            "      realm: main",
            "      clientId: dopusk-connector",
            "    secrets:",
            "      clientSecretEnv: KC_IDP_SECRET",
            "  - code: keycloak-secondary",
            "    name: Keycloak Secondary",
            "    type: keycloak",
            ...(unmanagedAccess === "keep" ? ["    offboardingUnmanagedAccess: keep"] : []),
            "    connection:",
            "      baseUrl: https://idp2.example.com",
            "      realm: secondary",
            "      clientId: dopusk-connector",
            "    secrets:",
            "      clientSecretEnv: KC_SEC_SECRET",
            "",
          ].join("\n"),
        },
      );
    const disableHandler = (config: ReturnType<typeof loadConfig>) => {
      const registry = registerAccountHandlers(createOutboxRegistry(), {
        config,
        resolveConnector: (code) => {
          if (code === "keycloak-secondary") return secondaryConnector;
          throw new Error(`Unexpected system ${code}`);
        },
        onSecretRejected,
      });
      const handler = registry.getInternal("disable_account");
      if (!handler) throw new Error("Missing disable_account handler");
      return handler;
    };
    const runDisable = (
      handler: NonNullable<ReturnType<typeof disableHandler>>,
      personId: string,
      // The result of the task's previous attempt, as the outbox stores it.
      result: Json | null,
    ) =>
      handler.execute(
        {
          id: "999003",
          operation: "disable_account",
          grant_id: null,
          person_id: personId,
          system_id: secondarySystemId,
          entitlement_id: null,
          notification_id: null,
          drift_event_id: null,
          payload: {},
          idempotency_key: `disable_account:${personId}:${secondarySystemId}`,
          status: "queued",
          attempts: 1,
          last_error: null,
          result,
          requested_by: null,
          created_at: clock.now(),
          finished_at: null,
        },
        {
          db: tdb.appDb,
          clock,
          signal: new AbortController().signal,
          attempt: 1,
          retryCount: 0,
          retryLimit: 1,
        },
      );
    const seedAccount = async (login: string, roles: string[]) => {
      const person = await tdb.appDb
        .insertInto("person")
        .values({
          login,
          full_name: login,
          email: `${login}@example.com`,
          status: "active",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const acc = secondaryConnector.seedAccount(login, `${login}@example.com`);
      secondaryConnector.directRoles.set(acc.externalId, roles);
      const ext = await tdb.appDb
        .insertInto("external_account")
        .values({
          system_id: secondarySystemId,
          external_id: acc.externalId,
          login: acc.login,
          person_id: person.id,
          created_by_dopusk: false,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      return { personId: person.id, acc, extId: ext.id };
    };
    return { handlerConfig, disableHandler, runDisable, seedAccount };
  }

  it("disable_account removes direct roles after disabling, shows a refused role on the step, and repeats on the disabled account", async () => {
    const { handlerConfig, disableHandler, runDisable, seedAccount } =
      createDirectRoleDisableHarness();
    secondaryConnector.directRoleRemovalAccountDisabledStates.length = 0;
    secondaryConnector.refusedDirectRoles.clear();
    secondaryConnector.retryableFailedDirectRoles.clear();
    secondaryConnector.failRemoveDirectRoles = undefined;

    try {
      const handler = disableHandler(handlerConfig("remove"));
      const { personId, acc, extId } = await seedAccount("offb-direct-roles", [
        "realm:app-viewer",
        "client:sample-app:sample-reader",
        "realm:app-editor",
      ]);
      secondaryConnector.refusedDirectRoles.add("realm:app-editor");

      // 1. The account is disabled and the two allowed roles are removed; the refused one fails
      //    the step with its reason.
      const disableCallsBefore = secondaryConnector.disableCalls;
      let caught: unknown;
      try {
        await runDisable(handler, personId, null);
      } catch (error) {
        caught = error;
      }
      expect(secondaryConnector.disableCalls).toBe(disableCallsBefore + 1);
      expect(secondaryConnector.accountsById.get(acc.externalId)?.enabled).toBe(false);
      expect(secondaryConnector.directRoleRemovalAccountDisabledStates).toEqual([true]);
      expect(secondaryConnector.directRoles.get(acc.externalId)).toEqual(["realm:app-editor"]);
      expect(caught).toMatchObject({
        name: "TaskError",
        kind: "permanent",
        code: "system_denied",
        details: {
          externalId: acc.externalId,
          removedDirectRoles: ["client:sample-app:sample-reader", "realm:app-viewer"],
          remainingDirectRoles: [{ role: "realm:app-editor", reason: "system_denied" }],
        },
      });
      const disabledExt = await tdb.appDb
        .selectFrom("external_account")
        .select("disabled_at")
        .where("id", "=", extId)
        .executeTakeFirstOrThrow();
      expect(disabledExt.disabled_at?.toISOString()).toBe(clock.now().toISOString());
      const firstAudit = await tdb.appDb
        .selectFrom("audit_event")
        .select("details")
        .where("object_type", "=", AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT)
        .where("object_id", "=", extId)
        .where("action", "=", AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP)
        .orderBy("id", "desc")
        .executeTakeFirstOrThrow();
      expect(firstAudit.details).toMatchObject({
        operation: "disable_account",
        result: "changed",
        removedDirectRoles: ["client:sample-app:sample-reader", "realm:app-viewer"],
        remainingDirectRoles: [{ role: "realm:app-editor", reason: "system_denied" }],
      });

      // 2. The repeated task removes the role that was refused and keeps the roles removed before.
      secondaryConnector.refusedDirectRoles.clear();
      await expect(
        runDisable(handler, personId, {
          kind: "permanent",
          code: "system_denied",
          externalId: acc.externalId,
          removedDirectRoles: ["client:sample-app:sample-reader", "realm:app-viewer"],
          remainingDirectRoles: [{ role: "realm:app-editor", reason: "system_denied" }],
        }),
      ).resolves.toEqual({
        result: "changed",
        externalId: acc.externalId,
        removedDirectRoles: [
          "client:sample-app:sample-reader",
          "realm:app-editor",
          "realm:app-viewer",
        ],
      });
      expect(secondaryConnector.disableCalls).toBe(disableCallsBefore + 1);
      expect(secondaryConnector.directRoleRemovalAccountDisabledStates).toEqual([true, true]);

      // 3. Nothing is left: already, without disabling again.
      await expect(runDisable(handler, personId, null)).resolves.toEqual({
        result: "already",
        externalId: acc.externalId,
      });
      expect(secondaryConnector.disableCalls).toBe(disableCallsBefore + 1);
      expect(secondaryConnector.directRoleRemovalAccountDisabledStates).toEqual([true, true, true]);

      // 4. offboardingUnmanagedAccess: keep leaves the roles in place and asks nothing about them.
      const keep = await seedAccount("offb-direct-roles-keep", ["realm:app-viewer"]);
      const removalCallsBefore = secondaryConnector.removeDirectRolesCalls;
      await expect(
        runDisable(disableHandler(handlerConfig("keep")), keep.personId, null),
      ).resolves.toEqual({ result: "changed", externalId: keep.acc.externalId });
      expect(secondaryConnector.removeDirectRolesCalls).toBe(removalCallsBefore);
      expect(secondaryConnector.directRoles.get(keep.acc.externalId)).toEqual(["realm:app-viewer"]);
      expect(secondaryConnector.accountsById.get(keep.acc.externalId)?.enabled).toBe(false);
    } finally {
      secondaryConnector.refusedDirectRoles.clear();
      secondaryConnector.retryableFailedDirectRoles.clear();
      secondaryConnector.failRemoveDirectRoles = undefined;
      secondaryConnector.directRoleRemovalAccountDisabledStates.length = 0;
    }
  }, 15_000);

  it("disable_account keeps disabled_at and the disable audit event when removeAccountDirectRoles throws a permanent error", async () => {
    const rejectedSystems: string[] = [];
    const { handlerConfig, disableHandler, runDisable, seedAccount } =
      createDirectRoleDisableHarness(async (code, error) => {
        if (error instanceof ConnectorSecretRejectedError) {
          rejectedSystems.push(code);
        }
      });
    secondaryConnector.directRoleRemovalAccountDisabledStates.length = 0;
    secondaryConnector.refusedDirectRoles.clear();
    secondaryConnector.retryableFailedDirectRoles.clear();
    secondaryConnector.failRemoveDirectRoles = undefined;

    try {
      const handler = disableHandler(handlerConfig("remove"));
      const { personId, acc, extId } = await seedAccount("offb-direct-roles-throw", [
        "realm:app-viewer",
      ]);
      secondaryConnector.failRemoveDirectRoles = new ConnectorError(
        "permanent",
        "system_denied",
        "Role mapping lookup denied",
      );

      let caught: unknown;
      try {
        await runDisable(handler, personId, null);
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({
        name: "TaskError",
        kind: "permanent",
        code: "system_denied",
        details: {
          externalId: acc.externalId,
          directRolesError: "system_denied",
        },
      });
      expect(secondaryConnector.accountsById.get(acc.externalId)?.enabled).toBe(false);
      expect(secondaryConnector.directRoleRemovalAccountDisabledStates).toEqual([true]);

      const disabledExt = await tdb.appDb
        .selectFrom("external_account")
        .select("disabled_at")
        .where("id", "=", extId)
        .executeTakeFirstOrThrow();
      expect(disabledExt.disabled_at?.toISOString()).toBe(clock.now().toISOString());

      const disableAudit = await tdb.appDb
        .selectFrom("audit_event")
        .select("details")
        .where("object_type", "=", AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT)
        .where("object_id", "=", extId)
        .where("action", "=", AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP)
        .orderBy("id", "desc")
        .executeTakeFirstOrThrow();
      expect(disableAudit.details).toMatchObject({
        operation: "disable_account",
        result: "changed",
        directRolesError: "system_denied",
      });
      expect(rejectedSystems).toEqual([]);

      // Secret rejection still rolls back the transaction and reports the rejected secret.
      const rejectedAcc = await seedAccount("offb-direct-roles-secret-rej", ["realm:app-viewer"]);
      secondaryConnector.failRemoveDirectRoles = new ConnectorSecretRejectedError(
        "Connector token rejected",
      );
      let secretCaught: unknown;
      try {
        await runDisable(handler, rejectedAcc.personId, null);
      } catch (error) {
        secretCaught = error;
      }
      expect(secretCaught).toMatchObject({
        name: "TaskError",
        kind: "permanent",
        code: "system_denied",
      });
      expect(rejectedSystems).toEqual(["keycloak-secondary"]);
      const rolledBackExt = await tdb.appDb
        .selectFrom("external_account")
        .select("disabled_at")
        .where("id", "=", rejectedAcc.extId)
        .executeTakeFirstOrThrow();
      expect(rolledBackExt.disabled_at).toBeNull();
    } finally {
      secondaryConnector.refusedDirectRoles.clear();
      secondaryConnector.retryableFailedDirectRoles.clear();
      secondaryConnector.failRemoveDirectRoles = undefined;
      secondaryConnector.directRoleRemovalAccountDisabledStates.length = 0;
    }
  }, 15_000);

  it("disable_account marks the step retryable when direct role removal reports a retryable failure", async () => {
    const { handlerConfig, disableHandler, runDisable, seedAccount } =
      createDirectRoleDisableHarness();
    secondaryConnector.directRoleRemovalAccountDisabledStates.length = 0;
    secondaryConnector.refusedDirectRoles.clear();
    secondaryConnector.retryableFailedDirectRoles.clear();
    secondaryConnector.failRemoveDirectRoles = undefined;

    try {
      const handler = disableHandler(handlerConfig("remove"));
      const { personId, acc, extId } = await seedAccount("offb-direct-roles-retryable", [
        "realm:app-viewer",
        "realm:app-editor",
      ]);
      secondaryConnector.retryableFailedDirectRoles.add("realm:app-editor");

      let caught: unknown;
      try {
        await runDisable(handler, personId, null);
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({
        name: "TaskError",
        kind: "retryable",
        code: "system_unavailable",
        details: {
          externalId: acc.externalId,
          removedDirectRoles: ["realm:app-viewer"],
          remainingDirectRoles: [{ role: "realm:app-editor", reason: "system_unavailable" }],
        },
      });
      expect(secondaryConnector.directRoleRemovalAccountDisabledStates).toEqual([true]);

      const disabledExt = await tdb.appDb
        .selectFrom("external_account")
        .select("disabled_at")
        .where("id", "=", extId)
        .executeTakeFirstOrThrow();
      expect(disabledExt.disabled_at?.toISOString()).toBe(clock.now().toISOString());
    } finally {
      secondaryConnector.refusedDirectRoles.clear();
      secondaryConnector.retryableFailedDirectRoles.clear();
      secondaryConnector.failRemoveDirectRoles = undefined;
      secondaryConnector.directRoleRemovalAccountDisabledStates.length = 0;
    }
  }, 15_000);

  it("disable_account reaches the connector when disabled_at is already filled for drift enforcement", async () => {
    const driftConfig = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak-idp",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        KC_IDP_SECRET: "idp-secret-value",
      },
      {
        profile: "worker",
        yaml: [
          "app:",
          "  baseUrl: https://dopusk.example.com",
          "auth:",
          "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
          "  identitySystem: keycloak-idp",
          "systems:",
          "  - code: keycloak-idp",
          "    name: Keycloak IdP",
          "    type: keycloak",
          "    connection:",
          "      baseUrl: https://idp.example.com",
          "      realm: main",
          "      clientId: dopusk-connector",
          "    secrets:",
          "      clientSecretEnv: KC_IDP_SECRET",
          "",
        ].join("\n"),
      },
    );
    const registry = registerAccountHandlers(createOutboxRegistry(), {
      config: driftConfig,
      resolveConnector: (code) => {
        if (code === "keycloak-idp") return idpConnector;
        throw new Error(`Unexpected system ${code}`);
      },
      onSecretRejected: async () => {},
    });
    const handler = registry.getInternal("disable_account");
    if (!handler) throw new Error("Missing disable_account handler");

    const person = await tdb.appDb
      .insertInto("person")
      .values({
        login: "drift-redisable",
        full_name: "Drift Redisable",
        email: "drift-redisable@example.com",
        status: "disabled",
        disabled_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const acc = idpConnector.seedAccount("drift-redisable", "drift-redisable@example.com");
    acc.enabled = true;
    const earlierDisabledAt = new Date("2026-09-01T00:00:00.000Z");
    const ext = await tdb.appDb
      .insertInto("external_account")
      .values({
        system_id: idpSystemId,
        external_id: acc.externalId,
        login: acc.login,
        person_id: person.id,
        disabled_at: earlierDisabledAt,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    clock.advanceBy(60_000);
    const disableCallsBefore = idpConnector.disableCalls;
    const res = await handler.execute(
      {
        id: "999004",
        operation: "disable_account",
        grant_id: null,
        person_id: person.id,
        system_id: idpSystemId,
        entitlement_id: null,
        notification_id: null,
        drift_event_id: null,
        payload: { driftEventId: 1 },
        idempotency_key: `disable_account:${person.id}:${idpSystemId}`,
        status: "queued",
        attempts: 1,
        last_error: null,
        result: null,
        requested_by: "1",
        created_at: clock.now(),
        finished_at: null,
      },
      {
        db: tdb.appDb,
        clock,
        signal: new AbortController().signal,
        attempt: 1,
        retryCount: 0,
        retryLimit: 1,
      },
    );

    expect(res).toEqual({ result: "changed", externalId: acc.externalId });
    expect(idpConnector.disableCalls).toBe(disableCallsBefore + 1);
    expect(acc.enabled).toBe(false);

    const extAfter = await tdb.appDb
      .selectFrom("external_account")
      .select(["disabled_at"])
      .where("id", "=", ext.id)
      .executeTakeFirstOrThrow();
    expect(extAfter.disabled_at?.toISOString()).toBe(clock.now().toISOString());
  }, 15_000);

  it("drift disable_account skips when person is not disabled and refuses excluded accounts", async () => {
    const driftConfig = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak-idp",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        KC_IDP_SECRET: "idp-secret-value",
      },
      {
        profile: "worker",
        yaml: [
          "app:",
          "  baseUrl: https://dopusk.example.com",
          "auth:",
          "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
          "  identitySystem: keycloak-idp",
          "systems:",
          "  - code: keycloak-idp",
          "    name: Keycloak IdP",
          "    type: keycloak",
          "    connection:",
          "      baseUrl: https://idp.example.com",
          "      realm: main",
          "      clientId: dopusk-connector",
          "      import:",
          "        excludeAccounts: [drift-excluded-disable]",
          "    secrets:",
          "      clientSecretEnv: KC_IDP_SECRET",
          "",
        ].join("\n"),
      },
    );
    const registry = registerAccountHandlers(createOutboxRegistry(), {
      config: driftConfig,
      resolveConnector: (code) => {
        if (code === "keycloak-idp") return idpConnector;
        throw new Error(`Unexpected system ${code}`);
      },
      onSecretRejected: async () => {},
    });
    const disableHandler = registry.getInternal("disable_account");
    if (!disableHandler) throw new Error("Missing disable_account handler");

    const ctx = {
      db: tdb.appDb,
      clock,
      signal: new AbortController().signal,
      attempt: 1,
      retryCount: 0,
      retryLimit: 1,
    };

    // Active person -> skipped without touching connector.
    const activePerson = await tdb.appDb
      .insertInto("person")
      .values({
        login: "drift-reactivated",
        full_name: "Drift Reactivated",
        email: "drift-reactivated@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const activeAcc = idpConnector.seedAccount(
      "drift-reactivated",
      "drift-reactivated@example.com",
    );
    activeAcc.enabled = true;
    await tdb.appDb
      .insertInto("external_account")
      .values({
        system_id: idpSystemId,
        external_id: activeAcc.externalId,
        login: activeAcc.login,
        person_id: activePerson.id,
        disabled_at: null,
      })
      .execute();

    const callsBeforeSkip = idpConnector.disableCalls;
    const skipRes = await disableHandler.execute(
      {
        id: "999005",
        operation: "disable_account",
        grant_id: null,
        person_id: activePerson.id,
        system_id: idpSystemId,
        entitlement_id: null,
        notification_id: null,
        drift_event_id: null,
        payload: { driftEventId: 2 },
        idempotency_key: `disable_account:${activePerson.id}:${idpSystemId}:drift:2`,
        status: "queued",
        attempts: 1,
        last_error: null,
        result: null,
        requested_by: "1",
        created_at: clock.now(),
        finished_at: null,
      },
      ctx,
    );
    expect(skipRes).toEqual({ result: "skipped" });
    expect(idpConnector.disableCalls).toBe(callsBeforeSkip);
    expect(activeAcc.enabled).toBe(true);

    // Excluded account (membershipsSkipped = true, accountProtected = false) -> permanent protected_account.
    const excludedPerson = await tdb.appDb
      .insertInto("person")
      .values({
        login: "drift-excluded-disable",
        full_name: "Drift Excluded Disable",
        email: "drift-excluded-disable@example.com",
        status: "disabled",
        disabled_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const excludedAcc = idpConnector.seedAccount(
      "drift-excluded-disable",
      "drift-excluded-disable@example.com",
    );
    excludedAcc.enabled = true;
    await tdb.appDb
      .insertInto("external_account")
      .values({
        system_id: idpSystemId,
        external_id: excludedAcc.externalId,
        login: excludedAcc.login,
        person_id: excludedPerson.id,
        disabled_at: null,
      })
      .execute();

    const callsBeforeExcluded = idpConnector.disableCalls;
    await expect(
      disableHandler.execute(
        {
          id: "999006",
          operation: "disable_account",
          grant_id: null,
          person_id: excludedPerson.id,
          system_id: idpSystemId,
          entitlement_id: null,
          notification_id: null,
          drift_event_id: null,
          payload: { driftEventId: 3 },
          idempotency_key: `disable_account:${excludedPerson.id}:${idpSystemId}:drift:3`,
          status: "queued",
          attempts: 1,
          last_error: null,
          result: null,
          requested_by: "1",
          created_at: clock.now(),
          finished_at: null,
        },
        ctx,
      ),
    ).rejects.toMatchObject({ kind: "permanent", code: "protected_account" });
    expect(idpConnector.disableCalls).toBe(callsBeforeExcluded);
    expect(excludedAcc.enabled).toBe(true);
  }, 15_000);

  it("enable_account refuses excluded and bot accounts via membershipsSkipped for drift enforcement", async () => {
    const driftConfig = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak-idp",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        KC_IDP_SECRET: "idp-secret-value",
      },
      {
        profile: "worker",
        yaml: [
          "app:",
          "  baseUrl: https://dopusk.example.com",
          "auth:",
          "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
          "  identitySystem: keycloak-idp",
          "systems:",
          "  - code: keycloak-idp",
          "    name: Keycloak IdP",
          "    type: keycloak",
          "    connection:",
          "      baseUrl: https://idp.example.com",
          "      realm: main",
          "      clientId: dopusk-connector",
          "      import:",
          "        excludeAccounts: [enable-excluded-user]",
          "    secrets:",
          "      clientSecretEnv: KC_IDP_SECRET",
          "",
        ].join("\n"),
      },
    );
    const registry = registerAccountHandlers(createOutboxRegistry(), {
      config: driftConfig,
      resolveConnector: (code) => {
        if (code === "keycloak-idp") return idpConnector;
        throw new Error(`Unexpected system ${code}`);
      },
      onSecretRejected: async () => {},
    });
    const enableHandler = registry.getInternal("enable_account");
    if (!enableHandler) throw new Error("Missing enable_account handler");

    const ctx = {
      db: tdb.appDb,
      clock,
      signal: new AbortController().signal,
      attempt: 1,
      retryCount: 0,
      retryLimit: 1,
    };

    const excludedPerson = await tdb.appDb
      .insertInto("person")
      .values({
        login: "enable-excluded-user",
        full_name: "Enable Excluded User",
        email: "enable-excluded-user@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const excludedAcc = idpConnector.seedAccount(
      "enable-excluded-user",
      "enable-excluded-user@example.com",
    );
    excludedAcc.enabled = false;
    await tdb.appDb
      .insertInto("external_account")
      .values({
        system_id: idpSystemId,
        external_id: excludedAcc.externalId,
        login: excludedAcc.login,
        person_id: excludedPerson.id,
        disabled_at: clock.now(),
      })
      .execute();

    const enableCallsBeforeExcluded = idpConnector.enableCalls;
    await expect(
      enableHandler.execute(
        {
          id: "999007",
          operation: "enable_account",
          grant_id: null,
          person_id: excludedPerson.id,
          system_id: idpSystemId,
          entitlement_id: null,
          notification_id: null,
          drift_event_id: null,
          payload: { driftEventId: 4 },
          idempotency_key: `enable_account:${excludedPerson.id}:${idpSystemId}:drift:4`,
          status: "queued",
          attempts: 1,
          last_error: null,
          result: null,
          requested_by: "1",
          created_at: clock.now(),
          finished_at: null,
        },
        ctx,
      ),
    ).rejects.toMatchObject({ kind: "permanent", code: "protected_account" });
    expect(idpConnector.enableCalls).toBe(enableCallsBeforeExcluded);
    expect(excludedAcc.enabled).toBe(false);

    const botPerson = await tdb.appDb
      .insertInto("person")
      .values({
        login: "enable-bot-user",
        full_name: "Enable Bot User",
        email: "enable-bot-user@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const botAcc = idpConnector.seedAccount("enable-bot-user", "enable-bot-user@example.com");
    botAcc.enabled = false;
    await tdb.appDb
      .insertInto("external_account")
      .values({
        system_id: idpSystemId,
        external_id: botAcc.externalId,
        login: botAcc.login,
        person_id: botPerson.id,
        disabled_at: clock.now(),
      })
      .execute();
    await tdb.ownerDb
      .insertInto("external_object")
      .values({
        system_id: idpSystemId,
        kind: "account",
        external_id: botAcc.externalId,
        name: botAcc.login,
        attrs: JSON.stringify({ bot: true, enabled: false }),
        seen_at: clock.now(),
      })
      .execute();

    const enableCallsBeforeBot = idpConnector.enableCalls;
    await expect(
      enableHandler.execute(
        {
          id: "999008",
          operation: "enable_account",
          grant_id: null,
          person_id: botPerson.id,
          system_id: idpSystemId,
          entitlement_id: null,
          notification_id: null,
          drift_event_id: null,
          payload: { driftEventId: 5 },
          idempotency_key: `enable_account:${botPerson.id}:${idpSystemId}:drift:5`,
          status: "queued",
          attempts: 1,
          last_error: null,
          result: null,
          requested_by: "1",
          created_at: clock.now(),
          finished_at: null,
        },
        ctx,
      ),
    ).rejects.toMatchObject({ kind: "permanent", code: "protected_account" });
    expect(idpConnector.enableCalls).toBe(enableCallsBeforeBot);
    expect(botAcc.enabled).toBe(false);
  }, 15_000);

  it("enable_account without driftEventId re-enables an excluded account instead of refusing it", async () => {
    const reactivationConfig = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak-idp",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        KC_IDP_SECRET: "idp-secret-value",
      },
      {
        profile: "worker",
        yaml: [
          "app:",
          "  baseUrl: https://dopusk.example.com",
          "auth:",
          "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
          "  identitySystem: keycloak-idp",
          "systems:",
          "  - code: keycloak-idp",
          "    name: Keycloak IdP",
          "    type: keycloak",
          "    connection:",
          "      baseUrl: https://idp.example.com",
          "      realm: main",
          "      clientId: dopusk-connector",
          "      import:",
          "        excludeAccounts: [reactivate-excluded-user]",
          "    secrets:",
          "      clientSecretEnv: KC_IDP_SECRET",
          "",
        ].join("\n"),
      },
    );
    const registry = registerAccountHandlers(createOutboxRegistry(), {
      config: reactivationConfig,
      resolveConnector: (code) => {
        if (code === "keycloak-idp") return idpConnector;
        throw new Error(`Unexpected system ${code}`);
      },
      onSecretRejected: async () => {},
    });
    const enableHandler = registry.getInternal("enable_account");
    if (!enableHandler) throw new Error("Missing enable_account handler");

    const person = await tdb.appDb
      .insertInto("person")
      .values({
        login: "reactivate-excluded-user",
        full_name: "Reactivate Excluded User",
        email: "reactivate-excluded-user@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const acc = idpConnector.seedAccount(
      "reactivate-excluded-user",
      "reactivate-excluded-user@example.com",
    );
    acc.enabled = false;
    const ext = await tdb.appDb
      .insertInto("external_account")
      .values({
        system_id: idpSystemId,
        external_id: acc.externalId,
        login: acc.login,
        person_id: person.id,
        disabled_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    // Offboarding disables excluded accounts too, so reactivation has to enable them back.
    const enableCallsBefore = idpConnector.enableCalls;
    const res = await enableHandler.execute(
      {
        id: "999009",
        operation: "enable_account",
        grant_id: null,
        person_id: person.id,
        system_id: idpSystemId,
        entitlement_id: null,
        notification_id: null,
        drift_event_id: null,
        payload: {},
        idempotency_key: `enable_account:${person.id}:${idpSystemId}`,
        status: "queued",
        attempts: 1,
        last_error: null,
        result: null,
        requested_by: null,
        created_at: clock.now(),
        finished_at: null,
      },
      {
        db: tdb.appDb,
        clock,
        signal: new AbortController().signal,
        attempt: 1,
        retryCount: 0,
        retryLimit: 1,
      },
    );

    expect(res).toEqual({ result: "changed", externalId: acc.externalId });
    expect(idpConnector.enableCalls).toBe(enableCallsBefore + 1);
    expect(acc.enabled).toBe(true);
    const extAfter = await tdb.appDb
      .selectFrom("external_account")
      .select(["disabled_at"])
      .where("id", "=", ext.id)
      .executeTakeFirstOrThrow();
    expect(extAfter.disabled_at).toBeNull();
  }, 15_000);

  it("drift enable_account and disable_account close drift as enforced with audit + notification, record last_error on permanent failure, and enforce ceiling on automatic tasks", async () => {
    const enforceConfig = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak-idp",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        KC_IDP_SECRET: "idp-secret-value",
      },
      {
        profile: "worker",
        yaml: [
          "app:",
          "  baseUrl: https://dopusk.example.com",
          "auth:",
          "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
          "  identitySystem: keycloak-idp",
          "systems:",
          "  - code: keycloak-idp",
          "    name: Keycloak IdP",
          "    type: keycloak",
          "    reconcileCeiling: enforce",
          "    connection:",
          "      baseUrl: https://idp.example.com",
          "      realm: main",
          "      clientId: dopusk-connector",
          "    secrets:",
          "      clientSecretEnv: KC_IDP_SECRET",
          "notify:",
          "  channels:",
          "    - name: ops-log",
          "      adapter: log",
          "  routes:",
          '    "*": ops-log',
          "",
        ].join("\n"),
      },
    );
    const observeOverrideConfig = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak-idp",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        DOPUSK_RECONCILE_CEILING: "observe",
        KC_IDP_SECRET: "idp-secret-value",
      },
      {
        profile: "worker",
        yaml: [
          "app:",
          "  baseUrl: https://dopusk.example.com",
          "auth:",
          "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
          "  identitySystem: keycloak-idp",
          "systems:",
          "  - code: keycloak-idp",
          "    name: Keycloak IdP",
          "    type: keycloak",
          "    reconcileCeiling: enforce",
          "    connection:",
          "      baseUrl: https://idp.example.com",
          "      realm: main",
          "      clientId: dopusk-connector",
          "    secrets:",
          "      clientSecretEnv: KC_IDP_SECRET",
          "notify:",
          "  channels:",
          "    - name: ops-log",
          "      adapter: log",
          "  routes:",
          '    "*": ops-log',
          "",
        ].join("\n"),
      },
    );

    const notifier = createNotifier({ boss: apiBoss, config: enforceConfig });
    const run = await tdb.ownerDb
      .insertInto("reconcile_run")
      .values({
        system_id: idpSystemId,
        started_at: clock.now(),
        finished_at: clock.now(),
        status: "done",
        ceiling: "enforce",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const makeDriftRow = async (
      accountId: string,
      actualEnabled: boolean,
      expectedEnabled: boolean,
    ) =>
      (
        await tdb.ownerDb
          .insertInto("drift_event")
          .values({
            run_id: run.id,
            entitlement_id: null,
            kind: "account",
            external_account_id: accountId,
            grant_id: null,
            detected_at: clock.now(),
            details: JSON.stringify({ accountState: { actualEnabled, expectedEnabled } }),
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;

    const ctx = {
      db: tdb.appDb,
      clock,
      signal: new AbortController().signal,
      attempt: 1,
      retryCount: 0,
      retryLimit: 0,
    };

    const registry = registerAccountHandlers(createOutboxRegistry(), {
      config: enforceConfig,
      resolveConnector: (code) => {
        if (code === "keycloak-idp") return idpConnector;
        throw new Error(`Unexpected system ${code}`);
      },
      notifier,
      onSecretRejected: async () => {},
    });
    const enableHandler = registry.getInternal("enable_account");
    const disableHandler = registry.getInternal("disable_account");
    if (!enableHandler || !disableHandler) {
      throw new Error("Missing enable_account or disable_account handler");
    }

    // 1. A2 enable_account (already enabled -> still closes drift as enforced + audit + notify)
    const activePerson = await tdb.appDb
      .insertInto("person")
      .values({
        login: "drift14-a2-user",
        full_name: "Drift14 A2 User",
        email: "drift14-a2-user@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const a2Acc = idpConnector.seedAccount("drift14-a2-user", "drift14-a2-user@example.com");
    a2Acc.enabled = true; // triggers `already` from connector
    const a2Ext = await tdb.appDb
      .insertInto("external_account")
      .values({
        system_id: idpSystemId,
        external_id: a2Acc.externalId,
        login: a2Acc.login,
        person_id: activePerson.id,
        disabled_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const a2DriftId = await makeDriftRow(a2Ext.id, false, true);

    clock.advanceBy(60_000);
    const a2Res = await enableHandler.execute(
      {
        id: "999101",
        operation: "enable_account",
        grant_id: null,
        person_id: activePerson.id,
        system_id: idpSystemId,
        entitlement_id: null,
        notification_id: null,
        drift_event_id: null,
        payload: { driftEventId: Number(a2DriftId) },
        idempotency_key: `enable_account:${activePerson.id}:${idpSystemId}:drift:${a2DriftId}`,
        status: "queued",
        attempts: 1,
        last_error: null,
        result: null,
        requested_by: null,
        created_at: clock.now(),
        finished_at: null,
      },
      ctx,
    );
    expect(a2Res).toEqual({ result: "already", externalId: a2Acc.externalId });

    const a2DriftAfter = await tdb.appDb
      .selectFrom("drift_event")
      .select(["resolution", "resolved_at", "last_error"])
      .where("id", "=", a2DriftId)
      .executeTakeFirstOrThrow();
    expect(a2DriftAfter).toEqual({
      resolution: "enforced",
      resolved_at: clock.now(),
      last_error: null,
    });
    const a2Audit = await tdb.appDb
      .selectFrom("audit_event")
      .select(["action", "details"])
      .where("action", "=", AUDIT_ACTION.DRIFT_RESOLVED)
      .where("object_type", "=", AUDIT_OBJECT_TYPE.DRIFT_EVENT)
      .where("object_id", "=", a2DriftId)
      .executeTakeFirst();
    expect(a2Audit?.details).toMatchObject({
      reason: "reconcile_enforced",
      operation: "enable_account",
      result: "already",
    });
    const a2Notif = await tdb.appDb
      .selectFrom("notification")
      .select(["event", "payload"])
      .where("dedupe_key", "=", `drift.account_enabled:${a2DriftId}`)
      .executeTakeFirst();
    expect(a2Notif).toMatchObject({
      event: "drift.account_enabled",
      payload: {
        personName: "Drift14 A2 User",
        systemName: "Keycloak IdP",
        resolvedAt: clock.now().toISOString(),
      },
    });

    // 2. B2 disable_account closes drift as enforced + audit + notification
    const disabledPerson = await tdb.appDb
      .insertInto("person")
      .values({
        login: "drift14-b2-user",
        full_name: "Drift14 B2 User",
        email: "drift14-b2-user@example.com",
        status: "disabled",
        disabled_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const b2Acc = idpConnector.seedAccount("drift14-b2-user", "drift14-b2-user@example.com");
    b2Acc.enabled = true;
    const b2Ext = await tdb.appDb
      .insertInto("external_account")
      .values({
        system_id: idpSystemId,
        external_id: b2Acc.externalId,
        login: b2Acc.login,
        person_id: disabledPerson.id,
        disabled_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const b2DriftId = await makeDriftRow(b2Ext.id, true, false);

    clock.advanceBy(60_000);
    const b2Res = await disableHandler.execute(
      {
        id: "999102",
        operation: "disable_account",
        grant_id: null,
        person_id: disabledPerson.id,
        system_id: idpSystemId,
        entitlement_id: null,
        notification_id: null,
        drift_event_id: null,
        payload: { driftEventId: Number(b2DriftId) },
        idempotency_key: `disable_account:${disabledPerson.id}:${idpSystemId}:drift:${b2DriftId}`,
        status: "queued",
        attempts: 1,
        last_error: null,
        result: null,
        requested_by: null,
        created_at: clock.now(),
        finished_at: null,
      },
      ctx,
    );
    expect(b2Res).toEqual({ result: "changed", externalId: b2Acc.externalId });

    const b2DriftAfter = await tdb.appDb
      .selectFrom("drift_event")
      .select(["resolution", "resolved_at", "last_error"])
      .where("id", "=", b2DriftId)
      .executeTakeFirstOrThrow();
    expect(b2DriftAfter).toEqual({
      resolution: "enforced",
      resolved_at: clock.now(),
      last_error: null,
    });
    const b2Audit = await tdb.appDb
      .selectFrom("audit_event")
      .select(["action", "details"])
      .where("action", "=", AUDIT_ACTION.DRIFT_RESOLVED)
      .where("object_type", "=", AUDIT_OBJECT_TYPE.DRIFT_EVENT)
      .where("object_id", "=", b2DriftId)
      .executeTakeFirst();
    expect(b2Audit?.details).toMatchObject({
      reason: "reconcile_enforced",
      operation: "disable_account",
      result: "changed",
    });
    const b2Notif = await tdb.appDb
      .selectFrom("notification")
      .select(["event", "payload"])
      .where("dedupe_key", "=", `drift.account_disabled:${b2DriftId}`)
      .executeTakeFirst();
    expect(b2Notif).toMatchObject({
      event: "drift.account_disabled",
      payload: {
        personName: "Drift14 B2 User",
        systemName: "Keycloak IdP",
        resolvedAt: clock.now().toISOString(),
      },
    });

    // 3. Permanent failure records drift_event.last_error and emits drift.account_failed
    const failPerson = await tdb.appDb
      .insertInto("person")
      .values({
        login: "drift14-fail-user",
        full_name: "Drift14 Fail User",
        email: "drift14-fail-user@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const failAcc = idpConnector.seedAccount("drift14-fail-user", "drift14-fail-user@example.com");
    failAcc.enabled = false;
    const failExt = await tdb.appDb
      .insertInto("external_account")
      .values({
        system_id: idpSystemId,
        external_id: failAcc.externalId,
        login: failAcc.login,
        person_id: failPerson.id,
        disabled_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const failDriftId = await makeDriftRow(failExt.id, false, true);

    const onFailure = enableHandler.onFailure;
    if (!onFailure) {
      throw new Error("Expected enable_account onFailure handler");
    }
    await tdb.appDb.transaction().execute((trx) =>
      onFailure(
        trx,
        {
          id: "999103",
          operation: "enable_account",
          grant_id: null,
          person_id: failPerson.id,
          system_id: idpSystemId,
          entitlement_id: null,
          notification_id: null,
          drift_event_id: null,
          payload: { driftEventId: Number(failDriftId) },
          idempotency_key: `enable_account:${failPerson.id}:${idpSystemId}:drift:${failDriftId}`,
          status: "failed",
          attempts: 1,
          last_error: "LDAP blocked",
          result: null,
          requested_by: null,
          created_at: clock.now(),
          finished_at: clock.now(),
        },
        { kind: "permanent", code: "account_ldap_blocked", message: "LDAP blocked" },
        { clock },
      ),
    );
    const failDriftAfter = await tdb.appDb
      .selectFrom("drift_event")
      .select(["resolution", "resolved_at", "last_error"])
      .where("id", "=", failDriftId)
      .executeTakeFirstOrThrow();
    expect(failDriftAfter).toEqual({
      resolution: null,
      resolved_at: null,
      last_error: "account_ldap_blocked",
    });
    const failNotif = await tdb.appDb
      .selectFrom("notification")
      .select(["event", "payload"])
      .where("dedupe_key", "=", "drift.account_failed:999103")
      .executeTakeFirst();
    expect(failNotif).toMatchObject({
      event: "drift.account_failed",
      payload: {
        driftEventId: failDriftId,
        personName: "Drift14 Fail User",
        systemName: "Keycloak IdP",
        reasonCode: "account_ldap_blocked",
      },
    });

    // 4. Worker ceiling guard skips automatic (requested_by: null) drift task when global ceiling is observe
    const skipPerson = await tdb.appDb
      .insertInto("person")
      .values({
        login: "drift14-skip-user",
        full_name: "Drift14 Skip User",
        email: "drift14-skip-user@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const skipAcc = idpConnector.seedAccount("drift14-skip-user", "drift14-skip-user@example.com");
    skipAcc.enabled = false;
    const skipExt = await tdb.appDb
      .insertInto("external_account")
      .values({
        system_id: idpSystemId,
        external_id: skipAcc.externalId,
        login: skipAcc.login,
        person_id: skipPerson.id,
        disabled_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const skipDriftId = await makeDriftRow(skipExt.id, false, true);

    const observeRegistry = registerAccountHandlers(createOutboxRegistry(), {
      config: observeOverrideConfig,
      resolveConnector: (code) => {
        if (code === "keycloak-idp") return idpConnector;
        throw new Error(`Unexpected system ${code}`);
      },
      notifier,
      onSecretRejected: async () => {},
    });
    const observeEnableHandler = observeRegistry.getInternal("enable_account");
    if (!observeEnableHandler) {
      throw new Error("Missing observe enable_account handler");
    }
    const callsBeforeSkip = idpConnector.enableCalls;
    const skippedRes = await observeEnableHandler.execute(
      {
        id: "999104",
        operation: "enable_account",
        grant_id: null,
        person_id: skipPerson.id,
        system_id: idpSystemId,
        entitlement_id: null,
        notification_id: null,
        drift_event_id: null,
        payload: { driftEventId: Number(skipDriftId) },
        idempotency_key: `enable_account:${skipPerson.id}:${idpSystemId}:drift:${skipDriftId}`,
        status: "queued",
        attempts: 1,
        last_error: null,
        result: null,
        requested_by: null,
        created_at: clock.now(),
        finished_at: null,
      },
      ctx,
    );
    expect(skippedRes).toEqual({ result: "skipped" });
    expect(idpConnector.enableCalls).toBe(callsBeforeSkip);
    const skipAudit = await tdb.appDb
      .selectFrom("audit_event")
      .select("details")
      .where("action", "=", AUDIT_ACTION.DRIFT_ENFORCE_SKIPPED)
      .where("object_type", "=", AUDIT_OBJECT_TYPE.DRIFT_EVENT)
      .where("object_id", "=", skipDriftId)
      .executeTakeFirst();
    expect(skipAudit?.details).toMatchObject({
      mode: "automatic",
      skipReason: "global_ceiling",
      operation: "enable_account",
    });
  }, 20_000);

  it("protects an account whose snapshot email is NFD when an active admin holds the NFC email", async () => {
    const adminPerson = await tdb.appDb
      .insertInto("person")
      .values({
        login: "nfd-admin-owner",
        full_name: "NFD Admin Owner",
        email: "jos\u00E9.worker.admin@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.appDb
      .insertInto("auth_user")
      .values({
        id: "auth-nfd-worker-admin",
        name: "NFD Worker Admin",
        email: "jos\u00E9.worker.admin@example.com",
        email_verified: true,
        role: "admin",
        banned: false,
        person_id: adminPerson.id,
        locale: "en",
      })
      .execute();

    const targetPerson = await tdb.appDb
      .insertInto("person")
      .values({
        login: "nfd-worker-target",
        full_name: "NFD Worker Target",
        email: null,
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const targetAcc = idpConnector.seedAccount(
      "nfd-worker-target",
      "Jose\u0301.Worker.Admin@Example.COM",
    );
    await tdb.appDb
      .insertInto("external_account")
      .values({
        system_id: idpSystemId,
        external_id: targetAcc.externalId,
        login: targetAcc.login,
        person_id: targetPerson.id,
        created_by_dopusk: false,
      })
      .execute();
    await tdb.appDb
      .insertInto("external_object")
      .values({
        system_id: idpSystemId,
        kind: "account",
        external_id: targetAcc.externalId,
        parent_external_id: "",
        name: targetAcc.login,
        attrs: { login: targetAcc.login, email: "Jose\u0301.Worker.Admin@Example.COM" },
        seen_at: clock.now(),
      })
      .execute();

    const task = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, apiBoss, {
        operation: "disable_account",
        personId: targetPerson.id,
        systemId: idpSystemId,
        retryLimit: 3,
        retryDelaySeconds: 1,
      }),
    );
    const result = await waitForTaskDoneOrFailed(tdb, task.id);
    expect(result.status).toBe("failed");
    expect(result.attempts).toBe(1);
    expect(result.last_error).toContain("is protected");
  }, 15_000);

  it("remove_account_access removes catalog and outside-catalog in-scope memberships, skips out-of-scope, closes matching drift, and repeats as already", async () => {
    const extId = "885";
    gitlabStub.state.users.set(885, {
      id: 885,
      username: "dopusk-test-unlinked-disabled",
      name: "Former Dev",
      state: "blocked",
      email: "former.dev.285@example.com",
      identities: [],
    });
    // Ensure a second in-scope project/group exists in GitLab stub alongside platform/core:
    // check configured scope: platform/core is in scope; add project platform/core/app if needed,
    // or use Keycloak stub for two groups + GitLab for in-scope vs out-of-scope!
    const coreMembers = gitlabStub.state.groupMembers.get("platform/core") ?? new Map();
    coreMembers.set(885, { userId: 885, level: 30, expiresAt: null });
    gitlabStub.state.groupMembers.set("platform/core", coreMembers);

    const ext = await tdb.appDb
      .insertInto("external_account")
      .values({
        system_id: gitlabSystemId,
        external_id: extId,
        login: "dopusk-test-unlinked-disabled",
        person_id: null,
        disabled_at: null,
        created_by_dopusk: false,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await tdb.appDb
      .insertInto("external_object")
      .values([
        {
          system_id: gitlabSystemId,
          kind: "account",
          external_id: extId,
          parent_external_id: "",
          name: "dopusk-test-unlinked-disabled",
          attrs: { email: "former.dev.285@example.com", enabled: false },
          seen_at: clock.now(),
        },
        {
          system_id: gitlabSystemId,
          kind: "membership",
          external_id: extId,
          parent_external_id: "group:platform/core",
          name: "dopusk-test-unlinked-disabled",
          attrs: { level: "developer" },
          seen_at: clock.now(),
        },
        {
          system_id: gitlabSystemId,
          kind: "membership",
          external_id: extId,
          parent_external_id: "group:outside/secret",
          name: "dopusk-test-unlinked-disabled",
          attrs: { level: "maintainer" },
          seen_at: clock.now(),
        },
      ])
      .onConflict((oc) => oc.doNothing())
      .execute();

    // Open catalog extra drift for group:platform/core should close as enforced.
    const ent = await tdb.appDb
      .insertInto("entitlement")
      .values({
        system_id: gitlabSystemId,
        code: "gl-285-core",
        name: "GitLab 285 Core",
        external_ref: JSON.stringify({ object: "group:platform/core", level: "developer" }),
        approval_class: "standard",
        term_policy: "class",
        reconcile_mode: "observe",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const run = await tdb.appDb
      .insertInto("reconcile_run")
      .values({
        system_id: gitlabSystemId,
        started_at: clock.now(),
        finished_at: clock.now(),
        status: "done",
        ceiling: "observe",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const openDrift = await tdb.appDb
      .insertInto("drift_event")
      .values({
        run_id: run.id,
        entitlement_id: ent.id,
        kind: "extra",
        external_account_id: ext.id,
        detected_at: clock.now(),
        details: "{}",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    gitlabStub.clearRequests();
    const firstTask = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, apiBoss, {
        operation: "remove_account_access",
        systemId: gitlabSystemId,
        externalAccountId: ext.id,
      }),
    );
    const firstRes = await waitForTaskDoneOrFailed(tdb, firstTask.id);
    expect(firstRes.status).toBe("done");
    expect(firstRes.result).toEqual({
      result: "changed",
      externalId: extId,
      removedMemberships: ["group:platform/core"],
    });
    expect(gitlabStub.state.groupMembers.get("platform/core")?.has(885)).toBe(false);
    expect(
      gitlabStub.requests.some(
        (req) => req.path.includes("outside%2Fsecret") || req.path.includes("outside/secret"),
      ),
    ).toBe(false);

    const driftAfter = await tdb.appDb
      .selectFrom("drift_event")
      .select(["resolution", "resolved_at", "last_error"])
      .where("id", "=", openDrift.id)
      .executeTakeFirstOrThrow();
    expect(driftAfter.resolution).toBe("enforced");
    expect(driftAfter.resolved_at).not.toBeNull();
    expect(driftAfter.last_error).toBeNull();

    const opAudit = await tdb.appDb
      .selectFrom("audit_event")
      .select("details")
      .where("action", "=", AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP)
      .where("object_type", "=", AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT)
      .where("object_id", "=", ext.id)
      .orderBy("id", "desc")
      .executeTakeFirstOrThrow();
    expect(opAudit.details).toMatchObject({
      operation: "remove_account_access",
      result: "changed",
      systemCode: "gitlab-main",
      accountId: Number(ext.id),
      externalId: extId,
      removedMemberships: ["group:platform/core"],
    });

    // Repeat task is idempotent and returns result: "already".
    const repeatTask = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, apiBoss, {
        operation: "remove_account_access",
        systemId: gitlabSystemId,
        externalAccountId: ext.id,
      }),
    );
    const repeatRes = await waitForTaskDoneOrFailed(tdb, repeatTask.id);
    expect(repeatRes.status).toBe("done");
    expect(repeatRes.result).toEqual({
      result: "already",
      externalId: extId,
    });
  }, 20_000);

  it("remove_account_access removes catalog + outside-catalog memberships, retries retryable partial failures, and refuses invalid/protected accounts", async () => {
    // 1. Catalog group + outside-catalog group on keycloak-idp; retryable error on second group succeeds on retry.
    const kcAcc = idpConnector.seedAccount(
      "unlinked-disabled-285",
      "unlinked-disabled-285@example.com",
    );
    kcAcc.enabled = false;
    idpConnector.memberships.set("/team-catalog-285", new Set([kcAcc.externalId]));
    idpConnector.memberships.set("/outside-catalog-285", new Set([kcAcc.externalId]));

    const kcExt = await tdb.appDb
      .insertInto("external_account")
      .values({
        system_id: idpSystemId,
        external_id: kcAcc.externalId,
        login: kcAcc.login,
        person_id: null,
        disabled_at: null,
        created_by_dopusk: false,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await tdb.appDb
      .insertInto("external_object")
      .values([
        {
          system_id: idpSystemId,
          kind: "account",
          external_id: kcAcc.externalId,
          parent_external_id: "",
          name: kcAcc.login,
          attrs: { email: kcAcc.email, enabled: false },
          seen_at: clock.now(),
        },
        {
          system_id: idpSystemId,
          kind: "membership",
          external_id: kcAcc.externalId,
          parent_external_id: "/team-catalog-285",
          name: kcAcc.login,
          attrs: {},
          seen_at: clock.now(),
        },
        {
          system_id: idpSystemId,
          kind: "membership",
          external_id: kcAcc.externalId,
          parent_external_id: "/outside-catalog-285",
          name: kcAcc.login,
          attrs: {},
          seen_at: clock.now(),
        },
      ])
      .execute();

    const kcEnt = await tdb.appDb
      .insertInto("entitlement")
      .values({
        system_id: idpSystemId,
        code: "kc-285-catalog",
        name: "KC 285 Catalog",
        external_ref: JSON.stringify({ object: "/team-catalog-285" }),
        approval_class: "standard",
        term_policy: "class",
        reconcile_mode: "observe",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const kcRun = await tdb.appDb
      .insertInto("reconcile_run")
      .values({
        system_id: idpSystemId,
        started_at: clock.now(),
        finished_at: clock.now(),
        status: "done",
        ceiling: "observe",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const kcDrift = await tdb.appDb
      .insertInto("drift_event")
      .values({
        run_id: kcRun.id,
        entitlement_id: kcEnt.id,
        kind: "extra",
        external_account_id: kcExt.id,
        detected_at: clock.now(),
        details: "{}",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    // Inject transient retryable failure on /team-catalog-285, then clear it for retry.
    const originalRevoke = idpConnector.revoke.bind(idpConnector);
    let failOnce = true;
    idpConnector.revoke = async (account, ref) => {
      if (ref.object === "/team-catalog-285" && failOnce) {
        failOnce = false;
        throw new ConnectorError("retryable", "system_unavailable", "temporary 503");
      }
      return originalRevoke(account, ref);
    };

    try {
      const retryTask = await tdb.appDb.transaction().execute((trx) =>
        enqueueOutboxTask(trx, apiBoss, {
          operation: "remove_account_access",
          systemId: idpSystemId,
          externalAccountId: kcExt.id,
          retryLimit: 3,
          retryDelaySeconds: 1,
        }),
      );
      const retryRes = await waitForTaskDoneOrFailed(tdb, retryTask.id, 15_000);
      expect(retryRes.status).toBe("done");
      expect(retryRes.attempts).toBe(2);
      expect(retryRes.result).toEqual({
        result: "changed",
        externalId: kcAcc.externalId,
        removedMemberships: ["/outside-catalog-285", "/team-catalog-285"],
      });
      expect(idpConnector.memberships.get("/outside-catalog-285")?.has(kcAcc.externalId)).toBe(
        false,
      );
      expect(idpConnector.memberships.get("/team-catalog-285")?.has(kcAcc.externalId)).toBe(false);

      const kcDriftAfter = await tdb.appDb
        .selectFrom("drift_event")
        .select(["resolution", "resolved_at"])
        .where("id", "=", kcDrift.id)
        .executeTakeFirstOrThrow();
      expect(kcDriftAfter.resolution).toBe("enforced");
      expect(kcDriftAfter.resolved_at).not.toBeNull();
    } finally {
      idpConnector.revoke = originalRevoke;
    }

    // 2. Refusals (permanent failures, zero revoke calls): enabled, linked, protected/admin.
    const activeAcc = idpConnector.seedAccount("unlinked-active-285", "active285@example.com");
    idpConnector.memberships.set("/team-285-guard", new Set([activeAcc.externalId]));
    const activeExt = await tdb.appDb
      .insertInto("external_account")
      .values({
        system_id: idpSystemId,
        external_id: activeAcc.externalId,
        login: activeAcc.login,
        person_id: null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.appDb
      .insertInto("external_object")
      .values([
        {
          system_id: idpSystemId,
          kind: "account",
          external_id: activeAcc.externalId,
          parent_external_id: "",
          name: activeAcc.login,
          attrs: { email: activeAcc.email, enabled: true },
          seen_at: clock.now(),
        },
        {
          system_id: idpSystemId,
          kind: "membership",
          external_id: activeAcc.externalId,
          parent_external_id: "/team-285-guard",
          name: activeAcc.login,
          attrs: {},
          seen_at: clock.now(),
        },
      ])
      .execute();

    const linkedPerson = await tdb.appDb
      .insertInto("person")
      .values({
        login: "linked-person-285",
        full_name: "Linked Person 285",
        email: "linked-person-285@example.com",
        status: "disabled",
        disabled_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const linkedAcc = idpConnector.seedAccount(
      "linked-person-285",
      "linked-person-285@example.com",
    );
    const linkedExt = await tdb.appDb
      .insertInto("external_account")
      .values({
        system_id: idpSystemId,
        external_id: linkedAcc.externalId,
        login: linkedAcc.login,
        person_id: linkedPerson.id,
        disabled_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const protectedAcc = idpConnector.seedAccount(
      "unlinked-admin-285",
      "jos\u00E9.worker.admin@example.com",
    );
    const protectedExt = await tdb.appDb
      .insertInto("external_account")
      .values({
        system_id: idpSystemId,
        external_id: protectedAcc.externalId,
        login: protectedAcc.login,
        person_id: null,
        disabled_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.appDb
      .insertInto("external_object")
      .values({
        system_id: idpSystemId,
        kind: "account",
        external_id: protectedAcc.externalId,
        parent_external_id: "",
        name: protectedAcc.login,
        attrs: { email: "Jose\u0301.Worker.Admin@Example.COM", enabled: false },
        seen_at: clock.now(),
      })
      .execute();

    const revokesBefore = idpConnector.revokeCalls.length;
    for (const [accountId, expectedCode] of [
      [activeExt.id, "account_not_disabled"],
      [linkedExt.id, "account_linked"],
      [protectedExt.id, "protected_account"],
    ] as const) {
      const task = await tdb.appDb.transaction().execute((trx) =>
        enqueueOutboxTask(trx, apiBoss, {
          operation: "remove_account_access",
          systemId: idpSystemId,
          externalAccountId: accountId,
          retryLimit: 3,
          retryDelaySeconds: 1,
        }),
      );
      const res = await waitForTaskDoneOrFailed(tdb, task.id);
      expect(res.status).toBe("failed");
      expect(res.attempts).toBe(1);
      expect(res.result).toMatchObject({ kind: "permanent", code: expectedCode });
    }
    expect(idpConnector.revokeCalls.length).toBe(revokesBefore);
  }, 25_000);

  it("remove_account_access removes direct roles on Keycloak connector and resolves open direct_role drift", async () => {
    const kcAcc = idpConnector.seedAccount(
      "unlinked-disabled-direct-role",
      "unlinked-disabled-direct-role@example.com",
    );
    kcAcc.enabled = false;
    idpConnector.directRoles.set(kcAcc.externalId, ["realm:app-viewer", "client:app:editor"]);

    const kcExt = await tdb.appDb
      .insertInto("external_account")
      .values({
        system_id: idpSystemId,
        external_id: kcAcc.externalId,
        login: kcAcc.login,
        person_id: null,
        disabled_at: null,
        created_by_dopusk: false,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await tdb.appDb
      .insertInto("external_object")
      .values({
        system_id: idpSystemId,
        kind: "account",
        external_id: kcAcc.externalId,
        parent_external_id: "",
        name: kcAcc.login,
        attrs: {
          email: "unlinked-disabled-direct-role@example.com",
          enabled: false,
          directRoles: ["realm:app-viewer", "client:app:editor"],
        },
        seen_at: clock.now(),
      })
      .execute();

    const run = await tdb.appDb
      .insertInto("reconcile_run")
      .values({
        system_id: idpSystemId,
        started_at: clock.now(),
        finished_at: clock.now(),
        status: "done",
        ceiling: "observe",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const directRoleDrift = await tdb.appDb
      .insertInto("drift_event")
      .values({
        run_id: run.id,
        entitlement_id: null,
        kind: "direct_role",
        external_account_id: kcExt.id,
        detected_at: clock.now(),
        details: JSON.stringify({
          directRoles: ["realm:app-viewer", "client:app:editor"],
          catalogRoles: ["realm:app-viewer", "client:app:editor"],
        }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const task = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, apiBoss, {
        operation: "remove_account_access",
        systemId: idpSystemId,
        externalAccountId: kcExt.id,
      }),
    );
    const res = await waitForTaskDoneOrFailed(tdb, task.id);
    expect(res.status).toBe("done");
    expect(res.result).toEqual({
      result: "changed",
      externalId: kcAcc.externalId,
      removedDirectRoles: ["client:app:editor", "realm:app-viewer"],
    });
    expect(idpConnector.directRoles.get(kcAcc.externalId)).toEqual([]);

    const driftAfter = await tdb.appDb
      .selectFrom("drift_event")
      .select(["resolution", "resolved_at", "last_error"])
      .where("id", "=", directRoleDrift.id)
      .executeTakeFirstOrThrow();
    expect(driftAfter.resolution).toBe("enforced");
    expect(driftAfter.resolved_at).not.toBeNull();
    expect(driftAfter.last_error).toBeNull();

    const driftAudit = await tdb.appDb
      .selectFrom("audit_event")
      .select("details")
      .where("action", "=", AUDIT_ACTION.DRIFT_RESOLVED)
      .where("object_id", "=", directRoleDrift.id)
      .executeTakeFirstOrThrow();
    expect(driftAudit.details).toMatchObject({
      reason: "reconcile_enforced",
      operation: "remove_account_access",
      kind: "direct_role",
      result: "changed",
      removedDirectRoles: ["client:app:editor", "realm:app-viewer"],
    });
  }, 25_000);

  it("remove_account_access.onFailure does not stamp unrelated open extra drift on direct-role-only failure", async () => {
    const kcAcc = idpConnector.seedAccount(
      "unlinked-disabled-direct-role-fail",
      "unlinked-disabled-direct-role-fail@example.com",
    );
    kcAcc.enabled = false;
    idpConnector.directRoles.set(kcAcc.externalId, ["realm:stuck-role"]);

    const kcExt = await tdb.appDb
      .insertInto("external_account")
      .values({
        system_id: idpSystemId,
        external_id: kcAcc.externalId,
        login: kcAcc.login,
        person_id: null,
        disabled_at: null,
        created_by_dopusk: false,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await tdb.appDb
      .insertInto("external_object")
      .values({
        system_id: idpSystemId,
        kind: "account",
        external_id: kcAcc.externalId,
        parent_external_id: "",
        name: kcAcc.login,
        attrs: {
          email: "unlinked-disabled-direct-role-fail@example.com",
          enabled: false,
          directRoles: ["realm:stuck-role"],
        },
        seen_at: clock.now(),
      })
      .execute();

    const staleExtraEnt = await tdb.appDb
      .insertInto("entitlement")
      .values({
        system_id: idpSystemId,
        code: "kc-stale-extra-role",
        name: "Keycloak Stale Extra Role",
        approval_class: "standard",
        reconcile_mode: "observe",
        external_ref: JSON.stringify({ object: "group:stale-extra" }),
        is_requestable: true,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const run = await tdb.appDb
      .insertInto("reconcile_run")
      .values({
        system_id: idpSystemId,
        started_at: clock.now(),
        finished_at: clock.now(),
        status: "done",
        ceiling: "observe",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const extraDrift = await tdb.appDb
      .insertInto("drift_event")
      .values({
        run_id: run.id,
        entitlement_id: staleExtraEnt.id,
        kind: "extra",
        external_account_id: kcExt.id,
        detected_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const directRoleDrift = await tdb.appDb
      .insertInto("drift_event")
      .values({
        run_id: run.id,
        entitlement_id: null,
        kind: "direct_role",
        external_account_id: kcExt.id,
        detected_at: clock.now(),
        details: JSON.stringify({
          directRoles: ["realm:stuck-role"],
          catalogRoles: ["realm:stuck-role"],
        }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    idpConnector.refusedDirectRoles.add("realm:stuck-role");
    try {
      const task = await tdb.appDb.transaction().execute((trx) =>
        enqueueOutboxTask(trx, apiBoss, {
          operation: "remove_account_access",
          systemId: idpSystemId,
          externalAccountId: kcExt.id,
        }),
      );
      const res = await waitForTaskDoneOrFailed(tdb, task.id);
      expect(res.status).toBe("failed");

      const [extraAfter, directAfter] = await Promise.all([
        tdb.appDb
          .selectFrom("drift_event")
          .select(["resolved_at", "last_error"])
          .where("id", "=", extraDrift.id)
          .executeTakeFirstOrThrow(),
        tdb.appDb
          .selectFrom("drift_event")
          .select(["resolved_at", "last_error"])
          .where("id", "=", directRoleDrift.id)
          .executeTakeFirstOrThrow(),
      ]);
      expect(extraAfter.resolved_at).toBeNull();
      expect(extraAfter.last_error).toBeNull();
      expect(directAfter.resolved_at).toBeNull();
      expect(directAfter.last_error).toBe("system_denied");
    } finally {
      idpConnector.refusedDirectRoles.delete("realm:stuck-role");
    }

    // Also verify thrown directRolesError does not stamp unrelated open extra drift.
    idpConnector.failRemoveDirectRoles = new ConnectorError(
      "permanent",
      "system_denied",
      "Direct role cleanup failed",
    );
    try {
      await tdb.appDb
        .updateTable("drift_event")
        .set({ last_error: null })
        .where("id", "=", directRoleDrift.id)
        .execute();
      const task2 = await tdb.appDb.transaction().execute((trx) =>
        enqueueOutboxTask(trx, apiBoss, {
          operation: "remove_account_access",
          systemId: idpSystemId,
          externalAccountId: kcExt.id,
        }),
      );
      const res2 = await waitForTaskDoneOrFailed(tdb, task2.id);
      expect(res2.status).toBe("failed");

      const [extraAfter2, directAfter2] = await Promise.all([
        tdb.appDb
          .selectFrom("drift_event")
          .select(["resolved_at", "last_error"])
          .where("id", "=", extraDrift.id)
          .executeTakeFirstOrThrow(),
        tdb.appDb
          .selectFrom("drift_event")
          .select(["resolved_at", "last_error"])
          .where("id", "=", directRoleDrift.id)
          .executeTakeFirstOrThrow(),
      ]);
      expect(extraAfter2.resolved_at).toBeNull();
      expect(extraAfter2.last_error).toBeNull();
      expect(directAfter2.resolved_at).toBeNull();
      expect(directAfter2.last_error).toBe("system_denied");
    } finally {
      idpConnector.failRemoveDirectRoles = undefined;
    }
  }, 25_000);

  describe("yandex_mdb users named by the IAM subject ID", () => {
    const connSecret = "connector-fixture";
    const users = new Map<
      string,
      { name: string; login: boolean; grants: string[]; authMethod: string }
    >();
    // Every call that creates or changes a cluster user.
    const writes: string[] = [];
    let ymdbSystemId: string;
    let appRoleId: string;
    let reportsRoleId: string;

    const yandexApi = async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const path = new URL(url).pathname;
      const reply = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { "content-type": "application/json" },
        });
      if (path.endsWith("/iam/v1/tokens")) {
        const expiresAt = new Date(clock.now().getTime() + 3600_000).toISOString();
        return reply({ iamToken: "t1.stub-yandex-iam-token", expiresAt });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        userSpec?: { name: string; login: boolean; grants?: string[]; authMethod: string };
        updateMask?: string;
        login?: boolean;
        grants?: string[];
      };
      if (method === "POST" && body.userSpec) {
        const { name, login, grants = [], authMethod } = body.userSpec;
        writes.push(`POST ${name}`);
        users.set(name, { name, login, grants, authMethod });
        return reply({ id: "op-create", done: true });
      }
      const name = decodeURIComponent(path.split("/users/")[1] ?? "");
      const user = users.get(name);
      if (!user) return reply({ message: "not found" }, 404);
      if (method === "PATCH") {
        writes.push(`PATCH ${name}`);
        const fields = (body.updateMask ?? "").split(",");
        if (fields.includes("login")) user.login = body.login ?? user.login;
        if (fields.includes("grants")) user.grants = body.grants ?? [];
        return reply({ id: "op-update", done: true });
      }
      return reply(user);
    };

    beforeAll(async () => {
      await tdb.ownerPool.query(
        `CREATE ROLE ymdb_conn LOGIN PASSWORD '${connSecret}';
         GRANT pg_signal_backend TO ymdb_conn WITH INHERIT TRUE, SET FALSE;
         CREATE ROLE app_ro NOLOGIN;
         CREATE ROLE reports_ro NOLOGIN;`,
      );
      const targetUrl = new URL(tdb.url);
      targetUrl.username = "ymdb_conn";
      targetUrl.password = connSecret;
      const { privateKey } = generateKeyPairSync("rsa", {
        modulusLength: 2048,
        publicKeyEncoding: { type: "spki", format: "pem" },
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
      });

      ymdbSystemId = (
        await tdb.ownerDb
          .insertInto("target_system")
          .values({ code: "ymdb", name: "Managed DB", connector_type: "postgres", mark: 3 })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;
      const insertRole = async (object: string) =>
        (
          await tdb.appDb
            .insertInto("entitlement")
            .values({
              system_id: ymdbSystemId,
              code: object,
              name: object,
              approval_class: "standard",
              external_ref: JSON.stringify({ object }),
            })
            .returning("id")
            .executeTakeFirstOrThrow()
        ).id;
      appRoleId = await insertRole("app_ro");
      reportsRoleId = await insertRole("reports_ro");

      connectorsByCode.ymdb = createPostgresConnector(
        {
          connection: {
            roles: ["app_ro", "reports_ro"],
            auth: { provider: "yandex_mdb", clusterId: "c9qtestcluster123456" },
          },
          secrets: {
            urlEnv: targetUrl.toString(),
            yandexSaKeyJsonEnv: JSON.stringify({
              id: "aje11111111111111111",
              service_account_id: "aje22222222222222222",
              private_key: privateKey,
            }),
          },
        },
        {
          clock,
          fetch: yandexApi,
          yandexMdbLockUrl: tdb.appUrl,
          yandexMdb: { pollIntervalMs: 1, sleep: async () => {} },
        },
      );
    }, 60_000);

    async function addPerson(login: string, subjectId?: string): Promise<string> {
      const person = await tdb.appDb
        .insertInto("person")
        .values({ login, full_name: login, email: `${login}@example.com`, status: "active" })
        .returning("id")
        .executeTakeFirstOrThrow();
      await tdb.appDb
        .insertInto("external_account")
        .values({ system_id: idpSystemId, external_id: `kc-${login}`, person_id: person.id })
        .execute();
      await tdb.appDb
        .insertInto("external_object")
        .values({
          system_id: idpSystemId,
          kind: "account",
          external_id: `kc-${login}`,
          attrs: JSON.stringify({
            enabled: true,
            ...(subjectId ? { yandexIamSubjectId: subjectId } : {}),
          }),
        })
        .execute();
      return person.id;
    }

    function links(personId: string) {
      return tdb.appDb
        .selectFrom("external_account")
        .select(["external_id", "login"])
        .where("system_id", "=", ymdbSystemId)
        .where("person_id", "=", personId)
        .execute();
    }

    async function runAccountTask(
      operation: "ensure_account" | "disable_account" | "enable_account",
      personId: string,
      systemId = ymdbSystemId,
      retryLimit?: number,
    ) {
      const task = await tdb.appDb.transaction().execute((trx) =>
        enqueueOutboxTask(trx, apiBoss, {
          operation,
          personId,
          systemId,
          retryDelaySeconds: 1,
          ...(retryLimit !== undefined ? { retryLimit } : {}),
        }),
      );
      return waitForTaskDoneOrFailed(tdb, task.id);
    }

    async function syncGrant(
      personId: string,
      entitlementId: string,
      status: "pending" | "revoking",
    ) {
      const grant = await tdb.appDb
        .insertInto("access_grant")
        .values({
          person_id: personId,
          entitlement_id: entitlementId,
          origin: "bootstrap",
          status,
          valid_from: clock.now(),
          ...(status === "revoking" ? { revoke_reason: "manual" } : {}),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const task = await tdb.appDb.transaction().execute((trx) =>
        enqueueOutboxTask(trx, apiBoss, {
          operation: "sync_grant",
          grantId: grant.id,
          grantStatus: status,
        }),
      );
      const result = await waitForTaskDoneOrFailed(tdb, task.id);
      const row = await tdb.appDb
        .selectFrom("access_grant")
        .select("status")
        .where("id", "=", grant.id)
        .executeTakeFirstOrThrow();
      return { task: result, grantStatus: row.status };
    }

    const refused = (code: string) => ({ status: "failed", result: { kind: "permanent", code } });
    const missing = "yandex_mdb_iam_subject_missing";
    const conflict = "yandex_mdb_iam_subject_conflict";

    it("creates and links the user under the IAM subject ID in exact case", async () => {
      const personId = await addPerson("ymdb.exact", "AjeMixedCaseSubject1");

      expect((await runAccountTask("ensure_account", personId)).status).toBe("done");
      expect(await links(personId)).toEqual([
        { external_id: "AjeMixedCaseSubject1", login: "AjeMixedCaseSubject1" },
      ]);
      expect((await syncGrant(personId, appRoleId, "pending")).grantStatus).toBe("active");
      expect(users.get("AjeMixedCaseSubject1")?.grants).toEqual(["app_ro"]);
      expect(users.has("ymdb.exact")).toBe(false);
    }, 30_000);

    it("refuses a missing or conflicting IAM subject ID before any cluster or link change", async () => {
      const noId = await addPerson("ymdb.noid");
      const holder = await addPerson("ymdb.holder");
      await tdb.appDb
        .insertInto("external_account")
        .values({ system_id: ymdbSystemId, external_id: "TakenSubject", person_id: holder })
        .execute();
      const taken = await addPerson("ymdb.taken", "TakenSubject");
      const password = await addPerson("ymdb.password", "PasswordSubject");
      users.set("PasswordSubject", {
        name: "PasswordSubject",
        login: true,
        grants: [],
        authMethod: "AUTH_METHOD_PASSWORD",
      });
      const disabledLink = await addPerson("ymdb.disabledlink", "DisabledLinkSubject");
      await tdb.appDb
        .updateTable("external_account")
        .set({ disabled_at: clock.now() })
        .where("system_id", "=", idpSystemId)
        .where("external_id", "=", "kc-ymdb.disabledlink")
        .execute();
      const disabledSnap = await addPerson("ymdb.disabledsnap", "DisabledSnapSubject");
      await tdb.appDb
        .updateTable("external_object")
        .set({
          attrs: JSON.stringify({ enabled: false, yandexIamSubjectId: "DisabledSnapSubject" }),
        })
        .where("system_id", "=", idpSystemId)
        .where("external_id", "=", "kc-ymdb.disabledsnap")
        .execute();
      const before = [...writes];

      expect(await runAccountTask("ensure_account", noId)).toMatchObject(refused(missing));
      expect(await runAccountTask("ensure_account", taken)).toMatchObject(refused(conflict));
      expect(await runAccountTask("ensure_account", password)).toMatchObject(refused(conflict));
      expect(await runAccountTask("ensure_account", disabledLink)).toMatchObject(refused(missing));
      expect(await runAccountTask("ensure_account", disabledSnap)).toMatchObject(refused(missing));

      expect(writes).toEqual(before);
      for (const personId of [noId, taken, password, disabledLink, disabledSnap])
        expect(await links(personId)).toEqual([]);
      expect(await links(holder)).toEqual([{ external_id: "TakenSubject", login: null }]);
    }, 30_000);

    it("refuses a new grant and re-enabling on an old name and still revokes and disables by it", async () => {
      const personId = await addPerson("ymdb.old", "NewSubject");
      await tdb.appDb
        .insertInto("external_account")
        .values({ system_id: ymdbSystemId, external_id: "ymdb.old", person_id: personId })
        .execute();
      users.set("ymdb.old", {
        name: "ymdb.old",
        login: true,
        grants: ["app_ro"],
        authMethod: "AUTH_METHOD_IAM",
      });
      const setSubject = (subjectId?: string) =>
        tdb.appDb
          .updateTable("external_object")
          .set({
            attrs: JSON.stringify({
              enabled: true,
              ...(subjectId ? { yandexIamSubjectId: subjectId } : {}),
            }),
          })
          .where("system_id", "=", idpSystemId)
          .where("external_id", "=", "kc-ymdb.old")
          .execute();
      const before = [...writes];

      expect(await syncGrant(personId, reportsRoleId, "pending")).toMatchObject({
        task: refused(conflict),
        grantStatus: "failed",
      });
      expect(await runAccountTask("ensure_account", personId)).toMatchObject(refused(conflict));
      expect(writes).toEqual(before);

      await setSubject();
      expect((await syncGrant(personId, appRoleId, "revoking")).grantStatus).toBe("revoked");
      expect(users.get("ymdb.old")?.grants).toEqual([]);
      expect((await runAccountTask("disable_account", personId)).status).toBe("done");
      expect(users.get("ymdb.old")?.login).toBe(false);

      await setSubject("NewSubject");
      expect(await runAccountTask("enable_account", personId)).toMatchObject(refused(conflict));
      expect(users.get("ymdb.old")?.login).toBe(false);
      expect(writes).toEqual([...before, "PATCH ymdb.old", "PATCH ymdb.old"]);
      expect(await links(personId)).toEqual([{ external_id: "ymdb.old", login: null }]);
    }, 30_000);

    it("re-enables a user named by the ID after a reactivation while the sign-in account is still disabled", async () => {
      const fresh = await addPerson("ymdb.react", "ReactSubject");
      const old = await addPerson("ymdb.reactold", "ReactOldSubject");
      expect((await runAccountTask("ensure_account", fresh)).status).toBe("done");
      await tdb.appDb
        .insertInto("external_account")
        .values({ system_id: ymdbSystemId, external_id: "ymdb.reactold", person_id: old })
        .execute();
      users.set("ymdb.reactold", {
        name: "ymdb.reactold",
        login: true,
        grants: [],
        authMethod: "AUTH_METHOD_IAM",
      });

      // Offboarded: the sign-in accounts are disabled and off in the snapshot, the cluster ones are disabled.
      const people = [
        { id: fresh, login: "ymdb.react", subject: "ReactSubject", cluster: "ReactSubject" },
        { id: old, login: "ymdb.reactold", subject: "ReactOldSubject", cluster: "ymdb.reactold" },
      ];
      for (const { id, login, subject, cluster } of people) {
        await tdb.appDb
          .updateTable("person")
          .set({ status: "disabled", disabled_at: clock.now() })
          .where("id", "=", id)
          .execute();
        await tdb.appDb
          .updateTable("external_account")
          .set({ disabled_at: clock.now() })
          .where("person_id", "=", id)
          .execute();
        await tdb.appDb
          .updateTable("external_object")
          .set({ attrs: JSON.stringify({ enabled: false, yandexIamSubjectId: subject }) })
          .where("system_id", "=", idpSystemId)
          .where("external_id", "=", `kc-${login}`)
          .execute();
        idpConnector.accountsById.set(`kc-${login}`, {
          externalId: `kc-${login}`,
          login,
          email: `${login}@example.com`,
          fullName: login,
          enabled: false,
          emailsSent: 0,
          passwordSetupPending: false,
        });
        const user = users.get(cluster);
        if (user) user.login = false;
      }

      const outbox = createOutbox({ boss: apiBoss });
      const connectorSchemas = {
        "keycloak-idp": idpConnector.describe(),
        ymdb: connectorsByCode.ymdb?.describe() as ConnectorSchema,
      };
      for (const { login } of people) {
        await cliReactivatePerson(tdb.appDb, { login, clock, outbox, connectorSchemas });
      }

      const enableTask = async (personId: string) => {
        const task = await tdb.appDb
          .selectFrom("outbox_task")
          .select("id")
          .where("operation", "=", "enable_account")
          .where("person_id", "=", personId)
          .where("system_id", "=", ymdbSystemId)
          .executeTakeFirstOrThrow();
        return waitForTaskDoneOrFailed(tdb, task.id);
      };
      expect(await enableTask(fresh)).toMatchObject({ status: "done" });
      expect(users.get("ReactSubject")?.login).toBe(true);
      expect(await enableTask(old)).toMatchObject(refused(conflict));
      expect(users.get("ymdb.reactold")?.login).toBe(false);
    }, 40_000);

    describe("through a federation", () => {
      // Federated user ID → active. One federation serves both clusters.
      const federatedUsers = new Map<string, boolean>();
      const suspendCalls: string[] = [];
      const suspendFailures: ConnectorError[] = [];
      // Cluster user name → login, per cluster.
      const firstCluster = new Map<string, boolean>();
      const secondCluster = new Map<string, boolean>();
      let beforeDisable = async () => {};
      let beforeSuspend = async () => {};
      let enableFailure: ConnectorError | undefined;
      const revoked: string[] = [];
      let secondSystemId: string;
      const federatedId = (nameId: string) => `fed-${nameId}`;

      function federatedCluster(users: Map<string, boolean>): Connector {
        const setLogin = async (name: string, login: boolean) => {
          const result = users.get(name) === login ? ("already" as const) : ("changed" as const);
          users.set(name, login);
          return { result };
        };
        return {
          describe: () =>
            createPostgresConnectorSchema({
              roles: ["app_ro"],
              auth: {
                provider: "yandex_mdb",
                clusterId: "c9qtestcluster123456",
                federationId: "bpftestfederation123",
              },
            }),
          check: async () => ({ reachable: true, missingPermissions: [], warnings: [] }),
          listObjects: async () => [],
          listMembers: async () => [],
          grant: async () => ({ result: "changed" }),
          revoke: async ({ externalId }) => {
            revoked.push(externalId);
            return { result: "changed" };
          },
          ensureAccount: async ({ iamSubjectId = "" }) => {
            const result = users.has(iamSubjectId) ? "already" : "changed";
            users.set(iamSubjectId, true);
            return { result, account: { externalId: iamSubjectId, login: iamSubjectId } };
          },
          disableAccount: async ({ externalId }) => {
            await beforeDisable();
            return setLogin(externalId, false);
          },
          enableAccount: async ({ externalId }) => {
            if (enableFailure) throw enableFailure;
            return setLogin(externalId, true);
          },
          ensureFederatedUser: async (nameId) => {
            const subjectId = federatedId(nameId);
            const result = federatedUsers.has(subjectId) ? "already" : "changed";
            if (result === "changed") federatedUsers.set(subjectId, true);
            return { result, subjectId };
          },
          suspendFederatedUser: async (subjectId) => {
            suspendCalls.push(subjectId);
            await beforeSuspend();
            const failure = suspendFailures.shift();
            if (failure) throw failure;
            federatedUsers.set(subjectId, false);
            return { result: "changed" };
          },
          reactivateFederatedUser: async (subjectId) => {
            federatedUsers.set(subjectId, true);
            return { result: "changed" };
          },
        };
      }

      beforeAll(async () => {
        secondSystemId = (
          await tdb.ownerDb
            .insertInto("target_system")
            .values({
              code: "ymdb-second",
              name: "Second managed DB",
              connector_type: "postgres",
              mark: 4,
            })
            .returning("id")
            .executeTakeFirstOrThrow()
        ).id;
        connectorsByCode.ymdb = federatedCluster(firstCluster);
        connectorsByCode["ymdb-second"] = federatedCluster(secondCluster);
      });

      async function lastAccountAudit(personId: string, systemId = ymdbSystemId) {
        const row = await tdb.appDb
          .selectFrom("audit_event")
          .innerJoin("external_account", (join) =>
            join.on((eb) =>
              eb("audit_event.object_id", "=", eb.ref("external_account.id")).and(
                "audit_event.object_type",
                "=",
                AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT,
              ),
            ),
          )
          .select("audit_event.details")
          .where("external_account.person_id", "=", personId)
          .where("external_account.system_id", "=", systemId)
          .where("audit_event.action", "=", AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP)
          .orderBy("audit_event.chain_position", "desc")
          .limit(1)
          .executeTakeFirstOrThrow();
        return row.details;
      }

      const accountState = (personId: string, systemId: string) =>
        tdb.appDb
          .selectFrom("external_account")
          .select("disabled_at")
          .where("person_id", "=", personId)
          .where("system_id", "=", systemId)
          .executeTakeFirstOrThrow();

      it("names the cluster user with the federated user of the person's own sign-in account", async () => {
        const personId = await addPerson("fed.exact", "StaleAttributeSubject");

        expect((await runAccountTask("ensure_account", personId)).status).toBe("done");
        expect([...idpConnector.federationNameIds]).toEqual(["kc-fed.exact"]);
        expect(await links(personId)).toEqual([
          { external_id: "fed-kc-fed.exact", login: "fed-kc-fed.exact" },
        ]);
        expect(await lastAccountAudit(personId)).toMatchObject({ federatedUser: "changed" });
        // The attribute holds another subject ID: reading it would fail the grant.
        expect((await syncGrant(personId, appRoleId, "pending")).grantStatus).toBe("active");

        // dopusk has just created the sign-in account, so no snapshot holds it yet.
        const fresh = await addPerson("fed.fresh");
        await tdb.appDb
          .deleteFrom("external_object")
          .where("system_id", "=", idpSystemId)
          .where("external_id", "=", "kc-fed.fresh")
          .execute();
        expect((await runAccountTask("ensure_account", fresh)).status).toBe("done");
        expect((await links(fresh))[0]?.external_id).toBe("fed-kc-fed.fresh");

        const off = await addPerson("fed.off");
        await tdb.appDb
          .updateTable("external_account")
          .set({ disabled_at: clock.now() })
          .where("system_id", "=", idpSystemId)
          .where("person_id", "=", off)
          .execute();
        // Enabled, but not in the sign-in system: it must not supply the NameID.
        await tdb.appDb
          .insertInto("external_account")
          .values({ system_id: secondarySystemId, external_id: "other-fed.off", person_id: off })
          .execute();
        const blocked = await addPerson("fed.blocked");
        await tdb.appDb
          .updateTable("external_object")
          .set({ attrs: JSON.stringify({ enabled: false }) })
          .where("system_id", "=", idpSystemId)
          .where("external_id", "=", "kc-fed.blocked")
          .execute();
        const holder = await addPerson("fed.holder");
        await tdb.appDb
          .insertInto("external_account")
          .values({ system_id: ymdbSystemId, external_id: "fed-kc-fed.taken", person_id: holder })
          .execute();
        const taken = await addPerson("fed.taken");
        // An account left from the attribute mode, under another name.
        const old = await addPerson("fed.old");
        await tdb.appDb
          .insertInto("external_account")
          .values({ system_id: ymdbSystemId, external_id: "AjeOldSubject", person_id: old })
          .execute();
        const clusterBefore = [...firstCluster.keys()];

        expect(await runAccountTask("ensure_account", off)).toMatchObject(refused(missing));
        expect(await runAccountTask("ensure_account", blocked)).toMatchObject(refused(missing));
        expect(await runAccountTask("ensure_account", taken)).toMatchObject(refused(conflict));
        expect(await runAccountTask("ensure_account", old)).toMatchObject(refused(conflict));

        expect([...firstCluster.keys()]).toEqual(clusterBefore);
        expect(idpConnector.federationNameIds).not.toContain("kc-fed.off");
        expect(idpConnector.federationNameIds).not.toContain("kc-fed.blocked");
        for (const id of [off, blocked, taken]) expect(await links(id)).toEqual([]);
        expect((await links(old)).map((link) => link.external_id)).toEqual(["AjeOldSubject"]);
      }, 40_000);

      it("suspends the federated user only with the last enabled account named by it", async () => {
        const personId = await addPerson("fed.two");
        const subject = "fed-kc-fed.two";
        expect((await runAccountTask("ensure_account", personId)).status).toBe("done");
        expect((await runAccountTask("ensure_account", personId, secondSystemId)).status).toBe(
          "done",
        );

        expect((await runAccountTask("disable_account", personId)).status).toBe("done");
        expect(firstCluster.get(subject)).toBe(false);
        expect(suspendCalls).toEqual([]);
        expect(federatedUsers.get(subject)).toBe(true);

        suspendFailures.push(
          new ConnectorError("retryable", "system_unavailable", "organization API is down"),
        );
        expect((await runAccountTask("disable_account", personId, secondSystemId)).status).toBe(
          "done",
        );
        expect(suspendCalls).toEqual([subject, subject]);
        expect(federatedUsers.get(subject)).toBe(false);

        expect((await runAccountTask("enable_account", personId, secondSystemId)).status).toBe(
          "done",
        );
        expect(federatedUsers.get(subject)).toBe(true);

        suspendFailures.push(
          new ConnectorError("permanent", "system_denied", "no federation role"),
        );
        expect((await runAccountTask("disable_account", personId, secondSystemId)).status).toBe(
          "done",
        );
        expect(secondCluster.get(subject)).toBe(false);
        expect((await accountState(personId, secondSystemId)).disabled_at).not.toBeNull();
        expect(await lastAccountAudit(personId, secondSystemId)).toMatchObject({
          operation: "disable_account",
          federatedUserError: "system_denied",
        });
      }, 40_000);

      it("keeps the disable and records a suspension that still fails on the last attempt", async () => {
        const personId = await addPerson("fed.down");
        const subject = "fed-kc-fed.down";
        expect((await runAccountTask("ensure_account", personId)).status).toBe("done");
        await tdb.appDb
          .insertInto("external_object")
          .values({
            system_id: ymdbSystemId,
            kind: "membership",
            external_id: subject,
            parent_external_id: "app_ro",
            name: subject,
            attrs: {},
            seen_at: clock.now(),
          })
          .execute();
        const outage = () =>
          new ConnectorError("retryable", "system_unavailable", "organization API is down");
        suspendFailures.push(outage(), outage());
        suspendCalls.length = 0;

        expect((await runAccountTask("disable_account", personId, ymdbSystemId, 1)).status).toBe(
          "done",
        );
        expect(suspendCalls).toEqual([subject, subject]);
        expect((await accountState(personId, ymdbSystemId)).disabled_at).not.toBeNull();
        expect(await lastAccountAudit(personId)).toMatchObject({
          operation: "disable_account",
          federatedUserError: "system_unavailable",
          removedMemberships: ["app_ro"],
        });
      }, 40_000);

      it("does not hold the cleanup back while a suspension waits for its retry", async () => {
        const personId = await addPerson("fed.retry");
        const subject = "fed-kc-fed.retry";
        expect((await runAccountTask("ensure_account", personId)).status).toBe("done");
        await tdb.appDb
          .insertInto("external_object")
          .values({
            system_id: ymdbSystemId,
            kind: "membership",
            external_id: subject,
            parent_external_id: "app_ro",
            name: subject,
            attrs: {},
            seen_at: clock.now(),
          })
          .execute();
        suspendFailures.push(
          new ConnectorError("retryable", "system_unavailable", "organization API is down"),
        );
        // What is committed and revoked each time the suspension is tried.
        const seen: { disabled: boolean; revoked: boolean }[] = [];
        beforeSuspend = async () => {
          seen.push({
            disabled: (await accountState(personId, ymdbSystemId)).disabled_at !== null,
            revoked: revoked.includes(subject),
          });
        };

        const task = await runAccountTask("disable_account", personId);
        beforeSuspend = async () => {};

        expect(task).toMatchObject({ status: "done" });
        expect(seen).toEqual([
          { disabled: false, revoked: false },
          { disabled: true, revoked: true },
        ]);
        expect(federatedUsers.get(subject)).toBe(false);
      }, 40_000);

      it("retries a suspension that failed for good when the account is disabled again", async () => {
        const personId = await addPerson("fed.denied");
        const subject = "fed-kc-fed.denied";
        expect((await runAccountTask("ensure_account", personId)).status).toBe("done");
        suspendFailures.push(
          new ConnectorError("permanent", "system_denied", "no federation role"),
        );
        expect((await runAccountTask("disable_account", personId)).status).toBe("done");
        expect(federatedUsers.get(subject)).toBe(true);

        expect(await runAccountTask("disable_account", personId)).toMatchObject({
          status: "done",
          result: { result: "changed" },
        });
        expect(federatedUsers.get(subject)).toBe(false);
        expect(await lastAccountAudit(personId)).toMatchObject({ federatedUser: "changed" });

        // The reactivation of a re-enable that then fails for good is taken back.
        enableFailure = new ConnectorError("permanent", "system_denied", "no cluster role");
        const enabled = await runAccountTask("enable_account", personId);
        enableFailure = undefined;
        expect(enabled.status).toBe("failed");
        expect(federatedUsers.get(subject)).toBe(false);
      }, 40_000);

      it("suspends the federated user when both accounts are disabled at the same time", async () => {
        const personId = await addPerson("fed.race");
        const subject = "fed-kc-fed.race";
        expect((await runAccountTask("ensure_account", personId)).status).toBe("done");
        expect((await runAccountTask("ensure_account", personId, secondSystemId)).status).toBe(
          "done",
        );
        // Hold each disable until the other one is running too, or until it clearly cannot start.
        let arrived = 0;
        const both = Promise.withResolvers<void>();
        beforeDisable = async () => {
          arrived += 1;
          if (arrived === 2) both.resolve();
          await Promise.race([both.promise, Bun.sleep(2000)]);
        };
        suspendCalls.length = 0;

        const tasks = await Promise.all([
          runAccountTask("disable_account", personId),
          runAccountTask("disable_account", personId, secondSystemId),
        ]);
        beforeDisable = async () => {};

        expect(tasks.map((task) => task.status)).toEqual(["done", "done"]);
        expect(suspendCalls).toEqual([subject]);
        expect(federatedUsers.get(subject)).toBe(false);
      }, 40_000);
    });
  });
});
