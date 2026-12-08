import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { loadConfig } from "@dopusk/config";
import { createGitLabStub, type GitLabStub } from "@dopusk/connector-gitlab/testing";
import { enqueueOutboxTask } from "@dopusk/core";
import { createApiBoss, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { createWorker } from "../src/index";

// The identity system keeps the subject of an account in external_id and its username in login.
const subject = (personId: string) => `1f6e4c2a-0000-4000-8000-${personId.padStart(12, "0")}`;

async function waitForTask(tdb: TestDatabase, taskId: string, timeoutMs = 10_000) {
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

describe("worker ensure_account with GitLab connection.oidcUidField", () => {
  let tdb: TestDatabase;
  let idpSystemId: string;
  let gitlabByUidField: Record<"login" | "readOnly" | "sub", string>;
  let apiBoss: ReturnType<typeof createApiBoss>;
  let worker: ReturnType<typeof createWorker>;
  let loginStub: GitLabStub;
  let subStub: GitLabStub;

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);

    const system = (values: { code: string; name: string; connector_type: string; mark: number }) =>
      tdb.ownerDb
        .insertInto("target_system")
        .values(values)
        .returning("id")
        .executeTakeFirstOrThrow();
    const [idp, login, readOnly, sub] = await Promise.all([
      system({ code: "keycloak-idp", name: "Keycloak IdP", connector_type: "keycloak", mark: 0 }),
      system({ code: "gitlab-login", name: "GitLab Login", connector_type: "gitlab", mark: 1 }),
      system({
        code: "gitlab-login-ro",
        name: "GitLab Login Read Only",
        connector_type: "gitlab",
        mark: 2,
      }),
      system({ code: "gitlab-sub", name: "GitLab Subject", connector_type: "gitlab", mark: 3 }),
    ]);
    idpSystemId = idp.id;
    gitlabByUidField = { login: login.id, readOnly: readOnly.id, sub: sub.id };

    loginStub = createGitLabStub({ token: "gitlab-login-stub-token" });
    subStub = createGitLabStub({ token: "gitlab-subject-stub-token" });

    const config = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak-idp",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        KC_IDP_SECRET: "idp-secret-value",
        GITLAB_LOGIN_TOKEN: "gitlab-login-stub-token",
        GITLAB_SUB_TOKEN: "gitlab-subject-stub-token",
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
          "  - code: gitlab-login",
          "    name: GitLab Login",
          "    type: gitlab",
          "    connection:",
          `      baseUrl: ${loginStub.url}`,
          "      oidcProvider: keycloak",
          "      oidcUidField: login",
          "      createAccounts: true",
          "    secrets:",
          "      tokenEnv: GITLAB_LOGIN_TOKEN",
          "  - code: gitlab-login-ro",
          "    name: GitLab Login Read Only",
          "    type: gitlab",
          "    connection:",
          `      baseUrl: ${loginStub.url}`,
          "      oidcProvider: keycloak",
          "      oidcUidField: login",
          "      createAccounts: false",
          "    secrets:",
          "      tokenEnv: GITLAB_LOGIN_TOKEN",
          "  - code: gitlab-sub",
          "    name: GitLab Subject",
          "    type: gitlab",
          "    connection:",
          `      baseUrl: ${subStub.url}`,
          "      oidcProvider: keycloak",
          "      createAccounts: true",
          "    secrets:",
          "      tokenEnv: GITLAB_SUB_TOKEN",
          "",
        ].join("\n"),
      },
    );

    worker = createWorker({
      config,
      db: tdb.appDb,
      clock: new ManualClock("2026-12-01T10:00:00.000Z"),
      port: 0,
      hostname: "127.0.0.1",
      pollingIntervalSeconds: 0.5,
    });

    apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();
    await worker.start();
  }, 120_000);

  afterAll(async () => {
    await worker?.stop();
    await apiBoss?.stop();
    loginStub?.stop();
    subStub?.stop();
    await tdb?.stop();
  }, 60_000);

  async function seedPerson(login: string, identityLogin: string | null): Promise<string> {
    const person = await tdb.appDb
      .insertInto("person")
      .values({ login, full_name: login, email: `${login}@example.com`, status: "active" })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.appDb
      .insertInto("external_account")
      .values({
        system_id: idpSystemId,
        external_id: subject(person.id),
        login: identityLogin,
        person_id: person.id,
        created_by_dopusk: false,
      })
      .execute();
    return person.id;
  }

  async function ensureAccount(personId: string, systemId: string) {
    const task = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, apiBoss, {
        operation: "ensure_account",
        personId,
        systemId,
        retryLimit: 0,
      }),
    );
    return waitForTask(tdb, task.id);
  }

  it("passes the login of the identity account as extern_uid when oidcUidField is login", async () => {
    const personId = await seedPerson("dopusk-test-hannah", "hannah.h");

    const done = await ensureAccount(personId, gitlabByUidField.login);
    expect(done.status).toBe("done");
    const externalId = (done.result as { externalId: string }).externalId;
    expect(loginStub.state.users.get(Number(externalId))?.identities).toEqual([
      { provider: "keycloak", extern_uid: "hannah.h" },
    ]);
    const linked = await tdb.appDb
      .selectFrom("external_account")
      .select(["person_id", "login"])
      .where("system_id", "=", gitlabByUidField.login)
      .where("external_id", "=", externalId)
      .executeTakeFirstOrThrow();
    expect(linked).toEqual({ person_id: personId, login: "dopusk-test-hannah" });

    // The next run finds the same user by that identity.
    const usersBefore = loginStub.state.users.size;
    const again = await ensureAccount(personId, gitlabByUidField.login);
    expect(again.status).toBe("done");
    expect(again.result).toEqual({ result: "already", externalId });
    expect(loginStub.state.users.size).toBe(usersBefore);
  }, 20_000);

  it("keeps the subject of the identity account as extern_uid when oidcUidField is not set", async () => {
    const personId = await seedPerson("dopusk-test-igor", "igor.i");

    const done = await ensureAccount(personId, gitlabByUidField.sub);
    expect(done.status).toBe("done");
    const externalId = (done.result as { externalId: string }).externalId;
    expect(subStub.state.users.get(Number(externalId))?.identities).toEqual([
      { provider: "keycloak", extern_uid: subject(personId) },
    ]);
  }, 20_000);

  it.each([
    [null, "julia"],
    ["   ", "kent"],
  ])(
    "refuses an identity account whose login is %j instead of passing its subject",
    async (identityLogin, name) => {
      const personId = await seedPerson(`dopusk-test-${name}`, identityLogin);
      loginStub.clearRequests();

      const failed = await ensureAccount(personId, gitlabByUidField.login);
      expect(failed.status).toBe("failed");
      expect(failed.attempts).toBe(1);
      expect(failed.last_error).toContain("has no login to use as GitLab extern_uid");
      expect(loginStub.requests).toEqual([]);
    },
  );

  it("leaves a GitLab system without account creation to the refusal of its connector", async () => {
    const personId = await seedPerson("dopusk-test-larry", null);
    loginStub.clearRequests();

    const failed = await ensureAccount(personId, gitlabByUidField.readOnly);
    expect(failed.status).toBe("failed");
    expect(failed.last_error).toContain("account creation is disabled");
    expect(loginStub.requests).toEqual([]);
  }, 20_000);
});
