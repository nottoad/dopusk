import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type {
  AccountResult,
  Connector,
  ConnectorPerson,
  ConnectorSchema,
} from "@dopusk/connector-kit";
import { FakeConnector } from "@dopusk/connector-kit/testing";
import { createApiBoss, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import { AUDIT_ACTION, AUDIT_OBJECT_TYPE } from "../../src/audit";
import {
  type Actor,
  changeManualAccountLink,
  createOutbox,
  executeSyncGrant,
  getPersonCard,
} from "../../src/index";

class AccountCreatingConnector extends FakeConnector {
  override describe(): ConnectorSchema {
    const base = super.describe();
    return {
      ...base,
      capabilities: [...base.capabilities, "ensureAccount"],
    };
  }

  async ensureAccount(person: ConnectorPerson): Promise<AccountResult> {
    return {
      result: "changed",
      account: { externalId: `created:${person.login}`, login: person.login },
    };
  }
}

describe("deleted external account missingInSnapshot flag and manual unlink", () => {
  const clock = new ManualClock("2026-12-07T10:00:00.000Z");
  let tdb: TestDatabase;
  let boss: PgBoss;
  let keycloakId: string;
  let gitlabId: string;
  let emptySysId: string;
  let vpnId: string;
  let adminId: number;
  let adminActor: Actor;
  let aliceId: number;
  let bobId: number;
  let carolId: number;

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
    boss = createApiBoss(tdb.appUrl);
    await boss.start();

    const systems = await tdb.ownerDb
      .insertInto("target_system")
      .values([
        { code: "keycloak", name: "Keycloak", connector_type: "keycloak", mark: 0 },
        { code: "gitlab", name: "GitLab", connector_type: "gitlab", mark: 1 },
        { code: "gitlab-empty", name: "GitLab Empty", connector_type: "gitlab", mark: 2 },
        { code: "vpn", name: "VPN", connector_type: "vpn", mark: 3 },
      ])
      .returning(["id", "code"])
      .execute();

    keycloakId = systems.find((s) => s.code === "keycloak")?.id ?? "";
    gitlabId = systems.find((s) => s.code === "gitlab")?.id ?? "";
    emptySysId = systems.find((s) => s.code === "gitlab-empty")?.id ?? "";
    vpnId = systems.find((s) => s.code === "vpn")?.id ?? "";

    const people = await tdb.ownerDb
      .insertInto("person")
      .values([
        { login: "admin", full_name: "Admin User", email: "admin@example.com", status: "active" },
        { login: "alice", full_name: "Alice Doe", email: "alice@example.com", status: "active" },
        { login: "bob", full_name: "Bob Doe", email: "bob@example.com", status: "active" },
        { login: "carol", full_name: "Carol Doe", email: "carol@example.com", status: "active" },
      ])
      .returning(["id", "login"])
      .execute();

    adminId = Number(people.find((p) => p.login === "admin")?.id ?? "0");
    aliceId = Number(people.find((p) => p.login === "alice")?.id ?? "0");
    bobId = Number(people.find((p) => p.login === "bob")?.id ?? "0");
    carolId = Number(people.find((p) => p.login === "carol")?.id ?? "0");
    adminActor = {
      kind: "user",
      userId: "admin-u",
      personId: adminId,
      login: "admin",
      role: "admin",
      locale: "en",
    };

    // Snapshot accounts exist for keycloak and gitlab (not for gitlab-empty).
    await tdb.ownerDb
      .insertInto("external_object")
      .values([
        {
          system_id: keycloakId,
          kind: "account",
          external_id: "kc-other",
          parent_external_id: "",
          name: "other",
          attrs: JSON.stringify({ login: "other", enabled: true }),
          seen_at: clock.now(),
        },
        {
          system_id: gitlabId,
          kind: "account",
          external_id: "gl-bob-present",
          parent_external_id: "",
          name: "bob",
          attrs: JSON.stringify({ login: "bob", enabled: true }),
          seen_at: clock.now(),
        },
        {
          system_id: gitlabId,
          kind: "group",
          external_id: "group:eng",
          parent_external_id: "",
          name: "Engineering",
          attrs: JSON.stringify({}),
          seen_at: clock.now(),
        },
        // Carol is absent from kind='account' snapshot, but present in kind='membership' snapshot.
        {
          system_id: gitlabId,
          kind: "membership",
          external_id: "gl-carol-member-only",
          parent_external_id: "group:eng",
          name: null,
          attrs: JSON.stringify({ level: "developer" }),
          seen_at: clock.now(),
        },
        // VPN has account object row, but connector has accountDirectory="derived".
        {
          system_id: vpnId,
          kind: "account",
          external_id: "vpn-other",
          parent_external_id: "",
          name: "other",
          attrs: JSON.stringify({}),
          seen_at: clock.now(),
        },
      ])
      .execute();
  }, 120_000);

  afterAll(async () => {
    await boss?.stop();
    await tdb?.stop();
  }, 60_000);

  it("sets missingInSnapshot only when system has account directory + account snapshot and account is absent from accounts and memberships", async () => {
    const inserted = await tdb.ownerDb
      .insertInto("external_account")
      .values([
        {
          system_id: gitlabId,
          external_id: "gl-alice-deleted",
          login: "alice",
          person_id: String(aliceId),
          created_by_dopusk: true,
        },
        {
          system_id: keycloakId,
          external_id: "kc-alice-deleted",
          login: "alice",
          person_id: String(aliceId),
          created_by_dopusk: true,
        },
        {
          system_id: emptySysId,
          external_id: "gl-empty-alice",
          login: "alice",
          person_id: String(aliceId),
          created_by_dopusk: false,
        },
        {
          system_id: vpnId,
          external_id: "alice",
          login: "alice",
          person_id: String(aliceId),
          created_by_dopusk: false,
        },
        {
          system_id: gitlabId,
          external_id: "gl-bob-present",
          login: "bob",
          person_id: String(bobId),
          created_by_dopusk: false,
        },
        {
          system_id: gitlabId,
          external_id: "gl-carol-member-only",
          login: "carol",
          person_id: String(carolId),
          created_by_dopusk: false,
        },
      ])
      .returning(["id", "external_id"])
      .execute();

    const byExtId = new Map(inserted.map((row) => [row.external_id, Number(row.id)]));

    const aliceCard = await getPersonCard(tdb.appDb, adminActor, aliceId, {
      clock,
      identitySystem: "keycloak",
    });
    const bySys = new Map(aliceCard.accounts?.map((acc) => [acc.system.code, acc]));

    expect(bySys.get("gitlab")?.missingInSnapshot).toBe(true);
    expect(bySys.get("gitlab")?.identitySystem).toBeUndefined();
    expect(bySys.get("keycloak")?.missingInSnapshot).toBe(true);
    expect(bySys.get("keycloak")?.identitySystem).toBe(true);
    expect(bySys.get("gitlab-empty")?.missingInSnapshot).toBeUndefined();
    expect(bySys.get("vpn")?.missingInSnapshot).toBeUndefined();

    const bobCard = await getPersonCard(tdb.appDb, adminActor, bobId, {
      clock,
      identitySystem: "keycloak",
    });
    expect(bobCard.accounts?.[0]?.missingInSnapshot).toBeUndefined();

    const carolCard = await getPersonCard(tdb.appDb, adminActor, carolId, {
      clock,
      identitySystem: "keycloak",
    });
    expect(carolCard.accounts?.[0]?.missingInSnapshot).toBeUndefined();

    // Unlink forbidden for in-snapshot non-manual account (bob)
    await expect(
      changeManualAccountLink(
        tdb.appDb,
        adminActor,
        byExtId.get("gl-bob-present") ?? 0,
        bobId,
        "unlink",
        { identitySystem: "keycloak", clock },
      ),
    ).rejects.toMatchObject({ code: "conflict", details: { reason: "account_link_not_manual" } });

    // Unlink forbidden when system has no account snapshot yet (gitlab-empty)
    await expect(
      changeManualAccountLink(
        tdb.appDb,
        adminActor,
        byExtId.get("gl-empty-alice") ?? 0,
        aliceId,
        "unlink",
        { identitySystem: "keycloak", clock },
      ),
    ).rejects.toMatchObject({ code: "conflict", details: { reason: "account_link_not_manual" } });

    // Unlink forbidden on identity system even when missing from snapshot
    await expect(
      changeManualAccountLink(
        tdb.appDb,
        adminActor,
        byExtId.get("kc-alice-deleted") ?? 0,
        aliceId,
        "unlink",
        { identitySystem: "keycloak", clock },
      ),
    ).rejects.toMatchObject({
      code: "forbidden",
      details: { reason: "identity_system_manual_link" },
    });

    // Unlink allowed for missing non-identity account, writes actor-attributed audit
    const deletedGitLabAccountId = byExtId.get("gl-alice-deleted") ?? 0;
    await expect(
      changeManualAccountLink(tdb.appDb, adminActor, deletedGitLabAccountId, aliceId, "unlink", {
        identitySystem: "keycloak",
        clock,
      }),
    ).resolves.toEqual({ id: deletedGitLabAccountId });

    const unlinkedRow = await tdb.appDb
      .selectFrom("external_account")
      .select("person_id")
      .where("id", "=", String(deletedGitLabAccountId))
      .executeTakeFirstOrThrow();
    expect(unlinkedRow.person_id).toBeNull();

    const auditRows = await tdb.appDb
      .selectFrom("audit_event")
      .select(["action", "actor_id", "details"])
      .where("object_type", "=", AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT)
      .where("object_id", "=", String(deletedGitLabAccountId))
      .where("action", "=", AUDIT_ACTION.EXTERNAL_ACCOUNT_UNLINKED)
      .execute();
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]).toMatchObject({
      action: AUDIT_ACTION.EXTERNAL_ACCOUNT_UNLINKED,
      actor_id: String(adminId),
      details: {
        method: "manual_missing",
        systemCode: "gitlab",
        personId: aliceId,
      },
    });

    // After unlinking, sync_grant triggers ensure_account when connector supports account creation
    const entitlement = await tdb.ownerDb
      .insertInto("entitlement")
      .values({
        system_id: gitlabId,
        code: "eng-dev",
        name: "Engineering Dev",
        reconcile_mode: "observe",
        external_ref: JSON.stringify({ object: "group:eng" }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const grant = await tdb.ownerDb
      .insertInto("access_grant")
      .values({
        person_id: String(aliceId),
        entitlement_id: entitlement.id,
        status: "active",
        origin: "import",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const outbox = createOutbox({ boss });
    const syncTask = await tdb.appDb.transaction().execute((trx) =>
      outbox.enqueue(trx, {
        operation: "sync_grant",
        grantId: grant.id,
        grantStatus: "active",
        expiresAt: null,
        requestedBy: null,
      }),
    );

    const creatorConnector: Connector = new AccountCreatingConnector({
      groups: { "group:eng": "Engineering" },
    });
    await expect(
      executeSyncGrant(
        {
          db: tdb.appDb,
          clock,
          signal: new AbortController().signal,
          attempt: 1,
          retryCount: 0,
          retryLimit: 3,
        },
        {
          id: syncTask.id,
          operation: "sync_grant",
          grantId: grant.id,
          personId: null,
          entitlementId: null,
          systemId: null,
          driftEventId: null,
          notificationId: null,
          idempotencyKey: `sync_grant:${grant.id}:active`,
          requestedBy: null,
          payload: {},
          status: "queued",
          attempts: 1,
          lastError: null,
          result: null,
          createdAt: clock.now(),
          finishedAt: null,
        },
        {
          reconcileConfig: { systems: [] },
          resolveConnector: () => creatorConnector,
          outbox,
          notify: async () => {},
        },
      ),
    ).rejects.toMatchObject({ kind: "retryable", code: "account_missing" });

    const ensureTasks = await tdb.appDb
      .selectFrom("outbox_task")
      .select(["id", "operation", "person_id", "system_id", "status"])
      .where("operation", "=", "ensure_account")
      .where("person_id", "=", String(aliceId))
      .where("system_id", "=", gitlabId)
      .execute();
    expect(ensureTasks).toHaveLength(1);
    expect(ensureTasks[0]?.status).toBe("queued");
  });
});
