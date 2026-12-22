import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import type {
  AccountResult,
  Connector,
  ConnectorPerson,
  ConnectorSchema,
} from "@dopusk/connector-kit";
import { FakeConnector } from "@dopusk/connector-kit/testing";
import { createApiBoss, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { KyselyPlugin, QueryId } from "kysely";
import type { PgBoss } from "pg-boss";
import { AUDIT_ACTION, AUDIT_OBJECT_TYPE } from "../../src/audit";
import {
  type Actor,
  changeManualAccountLink,
  createOutbox,
  enforceAccountDrift,
  executeSyncGrant,
  getPersonCard,
  removeDisabledUnlinkedAccountAccess,
} from "../../src/index";
import { holdTransaction, openNamedDb, waitForLockWait } from "../locks";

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

  it("closes open drift on unlinked account and clears stale account_missing errors on active grants", async () => {
    const [person] = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "dave.cleanup",
        full_name: "Dave Cleanup",
        email: "dave.cleanup@example.com",
        status: "active",
      })
      .returning("id")
      .execute();
    const daveId = Number(person?.id ?? "0");

    const entitlement = await tdb.ownerDb
      .insertInto("entitlement")
      .values({
        system_id: gitlabId,
        code: "eng-cleanup",
        name: "Engineering Cleanup",
        reconcile_mode: "observe",
        external_ref: JSON.stringify({ object: "group:eng-cleanup" }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const grant = await tdb.ownerDb
      .insertInto("access_grant")
      .values({
        person_id: String(daveId),
        entitlement_id: entitlement.id,
        status: "active",
        origin: "import",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const otherSysEntitlement = await tdb.ownerDb
      .insertInto("entitlement")
      .values({
        system_id: emptySysId,
        code: "eng-cleanup-other",
        name: "Engineering Cleanup Other",
        reconcile_mode: "observe",
        external_ref: JSON.stringify({ object: "group:eng" }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const otherSysGrant = await tdb.ownerDb
      .insertInto("access_grant")
      .values({
        person_id: String(daveId),
        entitlement_id: otherSysEntitlement.id,
        status: "active",
        origin: "import",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const priorRun = await tdb.ownerDb
      .insertInto("reconcile_run")
      .values({
        system_id: gitlabId,
        started_at: new Date("2026-12-07T09:00:00.000Z"),
        finished_at: new Date("2026-12-07T09:01:00.000Z"),
        status: "done",
        ceiling: "observe",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    // 1. manual_missing unlink: closes open account + extra drift on account, clears account_missing on same system only.
    const missingAccount = await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: gitlabId,
        external_id: "gl-dave-deleted",
        login: "dave.cleanup",
        person_id: String(daveId),
        created_by_dopusk: true,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const missingAccDrift = await tdb.ownerDb
      .insertInto("drift_event")
      .values({
        run_id: priorRun.id,
        entitlement_id: null,
        kind: "account",
        external_account_id: missingAccount.id,
        grant_id: null,
        detected_at: clock.now(),
        details: JSON.stringify({ accountState: { actualEnabled: false, expectedEnabled: true } }),
        last_error: "some_error",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const missingGrantDrift = await tdb.ownerDb
      .insertInto("drift_event")
      .values({
        run_id: priorRun.id,
        entitlement_id: entitlement.id,
        kind: "missing",
        external_account_id: null,
        grant_id: grant.id,
        detected_at: clock.now(),
        details: JSON.stringify({ account_missing: true }),
        last_error: "account_missing",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const otherSysMissingDrift = await tdb.ownerDb
      .insertInto("drift_event")
      .values({
        run_id: priorRun.id,
        entitlement_id: otherSysEntitlement.id,
        kind: "missing",
        external_account_id: null,
        grant_id: otherSysGrant.id,
        detected_at: clock.now(),
        details: JSON.stringify({ account_missing: true }),
        last_error: "account_missing",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await changeManualAccountLink(
      tdb.appDb,
      adminActor,
      Number(missingAccount.id),
      daveId,
      "unlink",
      {
        identitySystem: "keycloak",
        clock,
      },
    );

    const closedMissingAccDrift = await tdb.appDb
      .selectFrom("drift_event")
      .select(["resolved_at", "resolution", "last_error"])
      .where("id", "=", missingAccDrift.id)
      .executeTakeFirstOrThrow();
    expect(closedMissingAccDrift.resolved_at).toEqual(clock.now());
    expect(closedMissingAccDrift.resolution).toBe("disappeared");
    expect(closedMissingAccDrift.last_error).toBeNull();

    const clearedGrantDrift = await tdb.appDb
      .selectFrom("drift_event")
      .select(["resolved_at", "last_error"])
      .where("id", "=", missingGrantDrift.id)
      .executeTakeFirstOrThrow();
    expect(clearedGrantDrift.resolved_at).toBeNull();
    expect(clearedGrantDrift.last_error).toBeNull();

    const untouchedOtherSysDrift = await tdb.appDb
      .selectFrom("drift_event")
      .select(["resolved_at", "last_error"])
      .where("id", "=", otherSysMissingDrift.id)
      .executeTakeFirstOrThrow();
    expect(untouchedOtherSysDrift.resolved_at).toBeNull();
    expect(untouchedOtherSysDrift.last_error).toBe("account_missing");

    // 2. manual unlink (in-snapshot account): closes account drift, clears account_missing on grant, keeps extra drift open.
    await tdb.ownerDb
      .insertInto("external_object")
      .values({
        system_id: gitlabId,
        kind: "account",
        external_id: "gl-dave-present",
        parent_external_id: "",
        name: "dave.cleanup",
        attrs: JSON.stringify({ login: "dave.cleanup", enabled: true }),
        seen_at: clock.now(),
      })
      .execute();

    const manualAccount = await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: gitlabId,
        external_id: "gl-dave-present",
        login: "dave.cleanup",
        person_id: null,
        created_by_dopusk: false,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await changeManualAccountLink(tdb.appDb, adminActor, Number(manualAccount.id), daveId, "link", {
      identitySystem: "keycloak",
      clock,
    });

    const manualAccDrift = await tdb.ownerDb
      .insertInto("drift_event")
      .values({
        run_id: priorRun.id,
        entitlement_id: null,
        kind: "account",
        external_account_id: manualAccount.id,
        grant_id: null,
        detected_at: clock.now(),
        details: JSON.stringify({ accountState: { actualEnabled: false, expectedEnabled: true } }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const manualExtraDrift = await tdb.ownerDb
      .insertInto("drift_event")
      .values({
        run_id: priorRun.id,
        entitlement_id: entitlement.id,
        kind: "extra",
        external_account_id: manualAccount.id,
        grant_id: null,
        detected_at: clock.now(),
        details: JSON.stringify({}),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await tdb.ownerDb
      .updateTable("drift_event")
      .set({ last_error: "account_missing" })
      .where("id", "=", missingGrantDrift.id)
      .execute();

    await changeManualAccountLink(
      tdb.appDb,
      adminActor,
      Number(manualAccount.id),
      daveId,
      "unlink",
      {
        identitySystem: "keycloak",
        clock,
      },
    );

    const closedManualAccDrift = await tdb.appDb
      .selectFrom("drift_event")
      .select(["resolved_at", "resolution"])
      .where("id", "=", manualAccDrift.id)
      .executeTakeFirstOrThrow();
    expect(closedManualAccDrift.resolved_at).toEqual(clock.now());
    expect(closedManualAccDrift.resolution).toBe("disappeared");

    const openManualExtraDrift = await tdb.appDb
      .selectFrom("drift_event")
      .select(["resolved_at", "resolution"])
      .where("id", "=", manualExtraDrift.id)
      .executeTakeFirstOrThrow();
    expect(openManualExtraDrift.resolved_at).toBeNull();
    expect(openManualExtraDrift.resolution).toBeNull();

    const clearedManualGrantDrift = await tdb.appDb
      .selectFrom("drift_event")
      .select(["resolved_at", "last_error"])
      .where("id", "=", missingGrantDrift.id)
      .executeTakeFirstOrThrow();
    expect(clearedManualGrantDrift.resolved_at).toBeNull();
    expect(clearedManualGrantDrift.last_error).toBeNull();
  });

  it("allows an active non-merged admin to self-unlink a missing non-identity account only when no open grants or queued account tasks exist in that system", async () => {
    const [
      selfAdminPerson,
      otherAdminPerson,
      foreignHolder,
      disabledAdminPerson,
      mergedAdminPerson,
    ] = await tdb.ownerDb
      .insertInto("person")
      .values([
        {
          login: "self.admin",
          full_name: "Self Admin",
          email: "self.admin@example.com",
          status: "active",
        },
        {
          login: "peer.admin",
          full_name: "Peer Admin",
          email: "peer.admin@example.com",
          status: "active",
        },
        {
          login: "foreign.holder",
          full_name: "Foreign Holder",
          email: "foreign.holder@example.com",
          status: "active",
        },
        {
          login: "disabled.admin",
          full_name: "Disabled Admin",
          email: "disabled.admin@example.com",
          status: "disabled",
          disabled_at: clock.now(),
        },
        {
          login: "merged.admin",
          full_name: "Merged Admin",
          email: "merged.admin@example.com",
          status: "disabled",
          disabled_at: clock.now(),
        },
      ])
      .returning(["id", "login"])
      .execute();

    const selfAdminId = Number(selfAdminPerson?.id ?? "0");
    const peerAdminId = Number(otherAdminPerson?.id ?? "0");
    const foreignHolderId = Number(foreignHolder?.id ?? "0");
    const disabledAdminId = Number(disabledAdminPerson?.id ?? "0");
    const mergedAdminId = Number(mergedAdminPerson?.id ?? "0");

    await tdb.ownerDb
      .updateTable("person")
      .set({ merged_into: String(peerAdminId) })
      .where("id", "=", String(mergedAdminId))
      .execute();

    const selfAdminActor: Actor = {
      kind: "user",
      userId: "u-self-admin",
      personId: selfAdminId,
      login: "self.admin",
      role: "admin",
      locale: "en",
    };
    const peerAdminActor: Actor = {
      kind: "user",
      userId: "u-peer-admin",
      personId: peerAdminId,
      login: "peer.admin",
      role: "admin",
      locale: "en",
    };
    const disabledAdminActor: Actor = {
      kind: "user",
      userId: "u-disabled-admin",
      personId: disabledAdminId,
      login: "disabled.admin",
      role: "admin",
      locale: "en",
    };
    const mergedAdminActor: Actor = {
      kind: "user",
      userId: "u-merged-admin",
      personId: mergedAdminId,
      login: "merged.admin",
      role: "admin",
      locale: "en",
    };

    const [selfGitlab2, selfGitlab3, selfGitlab4] = await tdb.ownerDb
      .insertInto("target_system")
      .values([
        { code: "gitlab-self-live", name: "GitLab Self Live", connector_type: "gitlab", mark: 4 },
        { code: "gitlab-self-mem", name: "GitLab Self Mem", connector_type: "gitlab", mark: 5 },
        { code: "gitlab-self-peer", name: "GitLab Self Peer", connector_type: "gitlab", mark: 6 },
      ])
      .returning(["id", "code"])
      .execute();
    const liveSysId = selfGitlab2?.id ?? "";
    const memSysId = selfGitlab3?.id ?? "";
    const peerSysId = selfGitlab4?.id ?? "";

    // Account snapshots for liveSysId, memSysId, peerSysId
    await tdb.ownerDb
      .insertInto("external_object")
      .values([
        {
          system_id: liveSysId,
          kind: "account",
          external_id: "gl-self-live-manual",
          parent_external_id: "",
          name: "self.admin",
          attrs: JSON.stringify({ login: "self.admin", enabled: true }),
          seen_at: clock.now(),
        },
        {
          system_id: memSysId,
          kind: "account",
          external_id: "gl-mem-other",
          parent_external_id: "",
          name: "other",
          attrs: JSON.stringify({ login: "other", enabled: true }),
          seen_at: clock.now(),
        },
        {
          system_id: memSysId,
          kind: "membership",
          external_id: "gl-self-member-only",
          parent_external_id: "group:eng",
          name: null,
          attrs: JSON.stringify({ level: "developer" }),
          seen_at: clock.now(),
        },
        {
          system_id: peerSysId,
          kind: "account",
          external_id: "gl-peer-other",
          parent_external_id: "",
          name: "other",
          attrs: JSON.stringify({ login: "other", enabled: true }),
          seen_at: clock.now(),
        },
        {
          system_id: peerSysId,
          kind: "account",
          external_id: "gl-self-link-attempt",
          parent_external_id: "",
          name: "self.link.attempt",
          attrs: JSON.stringify({ login: "self.link.attempt", enabled: true }),
          seen_at: clock.now(),
        },
      ])
      .execute();

    // Insert accounts for selfAdmin + foreign + unlinked + disabledAdmin + mergedAdmin
    const insertedAccounts = await tdb.ownerDb
      .insertInto("external_account")
      .values([
        {
          system_id: gitlabId,
          external_id: "gl-self-missing",
          login: "self.admin",
          person_id: String(selfAdminId),
          created_by_dopusk: true,
        },
        {
          system_id: keycloakId,
          external_id: "kc-self-missing",
          login: "self.admin",
          person_id: String(selfAdminId),
          created_by_dopusk: true,
        },
        {
          system_id: emptySysId,
          external_id: "gl-empty-self",
          login: "self.admin",
          person_id: String(selfAdminId),
          created_by_dopusk: false,
        },
        {
          system_id: vpnId,
          external_id: "vpn-self",
          login: "self.admin",
          person_id: String(selfAdminId),
          created_by_dopusk: false,
        },
        {
          system_id: liveSysId,
          external_id: "gl-self-live-manual",
          login: "self.admin",
          person_id: null,
          created_by_dopusk: false,
        },
        {
          system_id: memSysId,
          external_id: "gl-self-member-only",
          login: "self.admin",
          person_id: String(selfAdminId),
          created_by_dopusk: false,
        },
        {
          system_id: peerSysId,
          external_id: "gl-self-link-attempt",
          login: "self.link.attempt",
          person_id: null,
          created_by_dopusk: false,
        },
        {
          system_id: gitlabId,
          external_id: "gl-foreign-missing",
          login: "foreign.holder",
          person_id: String(foreignHolderId),
          created_by_dopusk: true,
        },
        {
          system_id: gitlabId,
          external_id: "gl-unlinked-missing",
          login: "unlinked.missing",
          person_id: null,
          created_by_dopusk: false,
        },
        {
          system_id: gitlabId,
          external_id: "gl-disabled-admin-missing",
          login: "disabled.admin",
          person_id: String(disabledAdminId),
          created_by_dopusk: true,
        },
        {
          system_id: gitlabId,
          external_id: "gl-merged-admin-missing",
          login: "merged.admin",
          person_id: String(mergedAdminId),
          created_by_dopusk: true,
        },
      ])
      .returning(["id", "external_id"])
      .execute();

    const accId = (extId: string) =>
      Number(insertedAccounts.find((row) => row.external_id === extId)?.id ?? "0");

    // Link live manual account to selfAdmin via peerAdmin so it has manualLink: true
    await changeManualAccountLink(
      tdb.appDb,
      peerAdminActor,
      accId("gl-self-live-manual"),
      selfAdminId,
      "link",
      { identitySystem: "keycloak", clock },
    );

    // Self-link remains forbidden (403 own_account)
    await expect(
      changeManualAccountLink(
        tdb.appDb,
        selfAdminActor,
        accId("gl-self-link-attempt"),
        selfAdminId,
        "link",
        { identitySystem: "keycloak", clock },
      ),
    ).rejects.toMatchObject({ code: "forbidden", details: { reason: "own_account" } });

    // Non-blocking grants (revoked + failed) in gitlabId and an active grant in a DIFFERENT system (peerSysId)
    const [glEnt1, glEnt2, glEnt3, peerEnt] = await tdb.ownerDb
      .insertInto("entitlement")
      .values([
        {
          system_id: gitlabId,
          code: "self-gl-1",
          name: "Self GL 1",
          reconcile_mode: "observe",
          external_ref: JSON.stringify({ object: "group:self-1" }),
        },
        {
          system_id: gitlabId,
          code: "self-gl-2",
          name: "Self GL 2",
          reconcile_mode: "observe",
          external_ref: JSON.stringify({ object: "group:self-2" }),
        },
        {
          system_id: gitlabId,
          code: "self-gl-3",
          name: "Self GL 3",
          reconcile_mode: "observe",
          external_ref: JSON.stringify({ object: "group:self-3" }),
        },
        {
          system_id: peerSysId,
          code: "self-peer-1",
          name: "Self Peer 1",
          reconcile_mode: "observe",
          external_ref: JSON.stringify({ object: "group:peer-1" }),
        },
      ])
      .returning(["id", "code"])
      .execute();

    const [revokedGrant] = await tdb.ownerDb
      .insertInto("access_grant")
      .values([
        {
          person_id: String(selfAdminId),
          entitlement_id: glEnt1?.id ?? "",
          status: "revoked",
          origin: "import",
          valid_from: clock.now(),
          revoked_at: clock.now(),
          revoke_reason: "manual",
        },
        {
          person_id: String(selfAdminId),
          entitlement_id: glEnt2?.id ?? "",
          status: "failed",
          origin: "import",
          valid_from: clock.now(),
        },
        {
          person_id: String(selfAdminId),
          entitlement_id: peerEnt?.id ?? "",
          status: "active",
          origin: "import",
          valid_from: clock.now(),
        },
      ])
      .returning(["id", "status"])
      .execute();

    // Check own card before blockers: only gitlab missing account gets canSelfUnlink: true
    const ownCardClean = await getPersonCard(tdb.appDb, selfAdminActor, selfAdminId, {
      clock,
      identitySystem: "keycloak",
    });
    const ownBySys = new Map(ownCardClean.accounts?.map((acc) => [acc.system.code, acc]));
    expect(ownBySys.get("gitlab")).toMatchObject({ missingInSnapshot: true, canSelfUnlink: true });
    expect(ownBySys.get("keycloak")?.missingInSnapshot).toBe(true);
    expect(ownBySys.get("keycloak")?.identitySystem).toBe(true);
    expect(ownBySys.get("keycloak")?.canSelfUnlink).toBeUndefined();
    expect(ownBySys.get("gitlab-empty")?.canSelfUnlink).toBeUndefined();
    expect(ownBySys.get("vpn")?.canSelfUnlink).toBeUndefined();
    expect(ownBySys.get("gitlab-self-live")?.manualLink).toBe(true);
    expect(ownBySys.get("gitlab-self-live")?.canSelfUnlink).toBeUndefined();
    expect(ownBySys.get("gitlab-self-mem")?.canSelfUnlink).toBeUndefined();

    // Peer admin viewing selfAdmin's card NEVER sees canSelfUnlink
    const peerViewCard = await getPersonCard(tdb.appDb, peerAdminActor, selfAdminId, {
      clock,
      identitySystem: "keycloak",
    });
    expect(peerViewCard.accounts?.every((acc) => acc.canSelfUnlink === undefined)).toBe(true);

    // Self-unlink rejected for live manual, no-snapshot, derived (vpn), membership-only, identity system
    for (const extId of [
      "gl-self-live-manual",
      "gl-empty-self",
      "vpn-self",
      "gl-self-member-only",
    ]) {
      await expect(
        changeManualAccountLink(tdb.appDb, selfAdminActor, accId(extId), selfAdminId, "unlink", {
          identitySystem: "keycloak",
          clock,
        }),
      ).rejects.toMatchObject({ code: "forbidden", details: { reason: "own_account" } });
    }
    await expect(
      changeManualAccountLink(
        tdb.appDb,
        selfAdminActor,
        accId("kc-self-missing"),
        selfAdminId,
        "unlink",
        { identitySystem: "keycloak", clock },
      ),
    ).rejects.toMatchObject({
      code: "forbidden",
      details: { reason: "identity_system_manual_link" },
    });

    // Self-unlink with foreign or unlinked accountId -> 403 own_account (no 409 leak)
    for (const extId of ["gl-foreign-missing", "gl-unlinked-missing"]) {
      await expect(
        changeManualAccountLink(tdb.appDb, selfAdminActor, accId(extId), selfAdminId, "unlink", {
          identitySystem: "keycloak",
          clock,
        }),
      ).rejects.toMatchObject({ code: "forbidden", details: { reason: "own_account" } });
    }
    expect(
      (
        await tdb.appDb
          .selectFrom("external_account")
          .select("person_id")
          .where("id", "=", String(accId("gl-foreign-missing")))
          .executeTakeFirstOrThrow()
      ).person_id,
    ).toBe(String(foreignHolderId));

    // Self-unlink blocked by pending, active, and revoking grants in that system
    for (const status of ["pending", "active", "revoking"] as const) {
      const blockingGrant = await tdb.ownerDb
        .insertInto("access_grant")
        .values({
          person_id: String(selfAdminId),
          entitlement_id: glEnt3?.id ?? "",
          status,
          origin: "import",
          valid_from: clock.now(),
        })
        .returning("id")
        .executeTakeFirstOrThrow();

      const blockedCard = await getPersonCard(tdb.appDb, selfAdminActor, selfAdminId, {
        clock,
        identitySystem: "keycloak",
      });
      const glAcc = blockedCard.accounts?.find((acc) => acc.system.code === "gitlab");
      expect(glAcc?.missingInSnapshot).toBe(true);
      expect(glAcc?.canSelfUnlink).toBeUndefined();

      await expect(
        changeManualAccountLink(
          tdb.appDb,
          selfAdminActor,
          accId("gl-self-missing"),
          selfAdminId,
          "unlink",
          { identitySystem: "keycloak", clock },
        ),
      ).rejects.toMatchObject({ code: "forbidden", details: { reason: "own_account" } });

      await tdb.ownerDb.deleteFrom("access_grant").where("id", "=", blockingGrant.id).execute();
    }

    // Self-unlink blocked by queued ensure_account, disable_account, and enable_account tasks in that system
    for (const operation of ["ensure_account", "disable_account", "enable_account"] as const) {
      const blockingTask = await tdb.ownerDb
        .insertInto("outbox_task")
        .values({
          operation,
          person_id: String(selfAdminId),
          system_id: gitlabId,
          status: "queued",
          idempotency_key: `self-unlink-test:${operation}:${selfAdminId}`,
          payload: JSON.stringify({}),
        })
        .returning("id")
        .executeTakeFirstOrThrow();

      const blockedCard = await getPersonCard(tdb.appDb, selfAdminActor, selfAdminId, {
        clock,
        identitySystem: "keycloak",
      });
      const glAcc = blockedCard.accounts?.find((acc) => acc.system.code === "gitlab");
      expect(glAcc?.missingInSnapshot).toBe(true);
      expect(glAcc?.canSelfUnlink).toBeUndefined();

      await expect(
        changeManualAccountLink(
          tdb.appDb,
          selfAdminActor,
          accId("gl-self-missing"),
          selfAdminId,
          "unlink",
          { identitySystem: "keycloak", clock },
        ),
      ).rejects.toMatchObject({ code: "forbidden", details: { reason: "own_account" } });

      await tdb.ownerDb.deleteFrom("outbox_task").where("id", "=", blockingTask.id).execute();
    }

    // Disabled or merged admin cannot self-unlink and does not receive canSelfUnlink
    for (const [actor, personIdVal, extId] of [
      [disabledAdminActor, disabledAdminId, "gl-disabled-admin-missing"],
      [mergedAdminActor, mergedAdminId, "gl-merged-admin-missing"],
    ] as const) {
      const card = await getPersonCard(tdb.appDb, actor, personIdVal, {
        clock,
        identitySystem: "keycloak",
      });
      expect(card.accounts?.find((acc) => acc.externalId === extId)?.canSelfUnlink).toBeUndefined();
      await expect(
        changeManualAccountLink(tdb.appDb, actor, accId(extId), personIdVal, "unlink", {
          identitySystem: "keycloak",
          clock,
        }),
      ).rejects.toMatchObject({ code: "forbidden", details: { reason: "own_account" } });
    }

    // Peer admin can still unlink another person's missing account WITH an active grant and live manual link
    await tdb.ownerDb
      .insertInto("access_grant")
      .values({
        person_id: String(foreignHolderId),
        entitlement_id: glEnt3?.id ?? "",
        status: "active",
        origin: "import",
        valid_from: clock.now(),
      })
      .execute();
    await expect(
      changeManualAccountLink(
        tdb.appDb,
        peerAdminActor,
        accId("gl-foreign-missing"),
        foreignHolderId,
        "unlink",
        { identitySystem: "keycloak", clock },
      ),
    ).resolves.toEqual({ id: accId("gl-foreign-missing") });
    await expect(
      changeManualAccountLink(
        tdb.appDb,
        peerAdminActor,
        accId("gl-self-live-manual"),
        selfAdminId,
        "unlink",
        { identitySystem: "keycloak", clock },
      ),
    ).resolves.toEqual({ id: accId("gl-self-live-manual") });

    // Happy path: self-unlink succeeds, clears password state + closes password order + closes drift + audits manual_missing
    const selfMissingAccId = String(accId("gl-self-missing"));
    await tdb.ownerDb
      .insertInto("yandex_mdb_password_state")
      .values({
        external_account_id: selfMissingAccId,
        cluster_id: "cluster-self",
        name: "dopusk_self.admin",
        role_oid: 77777,
      })
      .execute();
    const pwdTask = await tdb.ownerDb
      .insertInto("outbox_task")
      .values({
        operation: "issue_database_password",
        grant_id: revokedGrant?.id ?? "",
        status: "done",
        idempotency_key: `self-unlink-pwd-order:${selfMissingAccId}`,
        payload: JSON.stringify({}),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const pwdOrder = await tdb.ownerDb
      .insertInto("database_password_order")
      .values({
        external_account_id: selfMissingAccId,
        person_id: String(selfAdminId),
        grant_id: revokedGrant?.id ?? "",
        task_id: pwdTask.id,
        access_period: 0,
        ordered_at: clock.now(),
        reason: "password_first",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const selfRun = await tdb.ownerDb
      .insertInto("reconcile_run")
      .values({
        system_id: gitlabId,
        started_at: new Date("2026-12-07T09:30:00.000Z"),
        finished_at: new Date("2026-12-07T09:31:00.000Z"),
        status: "done",
        ceiling: "observe",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const selfDrift = await tdb.ownerDb
      .insertInto("drift_event")
      .values({
        run_id: selfRun.id,
        entitlement_id: null,
        kind: "account",
        external_account_id: selfMissingAccId,
        grant_id: null,
        detected_at: clock.now(),
        details: JSON.stringify({ accountState: { actualEnabled: false, expectedEnabled: true } }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await expect(
      changeManualAccountLink(
        tdb.appDb,
        selfAdminActor,
        Number(selfMissingAccId),
        selfAdminId,
        "unlink",
        { identitySystem: "keycloak", clock },
      ),
    ).resolves.toEqual({ id: Number(selfMissingAccId) });

    expect(
      (
        await tdb.appDb
          .selectFrom("external_account")
          .select("person_id")
          .where("id", "=", selfMissingAccId)
          .executeTakeFirstOrThrow()
      ).person_id,
    ).toBeNull();
    expect(
      (
        await tdb.appDb
          .selectFrom("yandex_mdb_password_state")
          .select("role_oid")
          .where("external_account_id", "=", selfMissingAccId)
          .executeTakeFirstOrThrow()
      ).role_oid,
    ).toBeNull();
    expect(
      (
        await tdb.appDb
          .selectFrom("database_password_order")
          .select("closed_at")
          .where("id", "=", pwdOrder.id)
          .executeTakeFirstOrThrow()
      ).closed_at,
    ).toEqual(clock.now());
    expect(
      await tdb.appDb
        .selectFrom("drift_event")
        .select(["resolved_at", "resolution"])
        .where("id", "=", selfDrift.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ resolved_at: clock.now(), resolution: "disappeared" });

    const selfAuditRows = await tdb.appDb
      .selectFrom("audit_event")
      .select(["action", "actor_id", "details"])
      .where("object_type", "=", AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT)
      .where("object_id", "=", selfMissingAccId)
      .where("action", "=", AUDIT_ACTION.EXTERNAL_ACCOUNT_UNLINKED)
      .execute();
    expect(selfAuditRows).toHaveLength(1);
    expect(selfAuditRows[0]).toMatchObject({
      action: AUDIT_ACTION.EXTERNAL_ACCOUNT_UNLINKED,
      actor_id: String(selfAdminId),
      details: {
        method: "manual_missing",
        systemCode: "gitlab",
        personId: selfAdminId,
      },
    });
  });

  it("returns uniform 403 own_account for unknown accountId on self-unlink, rejects unknown connector types fail-closed, and serializes blockers and drift enforcement without deadlock (#657-01..#657-04)", async () => {
    const [raceAdminPerson, peerAdminPerson] = await tdb.ownerDb
      .insertInto("person")
      .values([
        {
          login: "race.admin",
          full_name: "Race Admin",
          email: "race.admin@example.com",
          status: "active",
        },
        {
          login: "race.peer",
          full_name: "Race Peer",
          email: "race.peer@example.com",
          status: "active",
        },
      ])
      .returning(["id", "login"])
      .execute();
    const raceAdminId = Number(raceAdminPerson?.id ?? "0");
    const peerAdminId = Number(peerAdminPerson?.id ?? "0");
    const raceAdminActor: Actor = {
      kind: "user",
      userId: "u-race-admin",
      personId: raceAdminId,
      login: "race.admin",
      role: "admin",
      locale: "en",
    };
    const peerAdminActor: Actor = {
      kind: "user",
      userId: "u-race-peer",
      personId: peerAdminId,
      login: "race.peer",
      role: "admin",
      locale: "en",
    };

    // #657-01: Unknown accountId returns 403 own_account on self-unlink, 404 on peer-unlink
    await expect(
      changeManualAccountLink(tdb.appDb, raceAdminActor, 999999, raceAdminId, "unlink", {
        identitySystem: "keycloak",
        clock,
      }),
    ).rejects.toMatchObject({ code: "forbidden", details: { reason: "own_account" } });
    await expect(
      changeManualAccountLink(tdb.appDb, peerAdminActor, 999999, raceAdminId, "unlink", {
        identitySystem: "keycloak",
        clock,
      }),
    ).rejects.toMatchObject({ code: "not_found" });

    // #657-04: Unknown connector_type fails closed (no missingInSnapshot, no canSelfUnlink, 403 own_account)
    const unknownSys = await tdb.ownerDb
      .insertInto("target_system")
      .values({
        code: "unknown-conn-sys",
        name: "Unknown Connector",
        connector_type: "unregistered_future_connector",
        mark: 7,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.ownerDb
      .insertInto("external_object")
      .values({
        system_id: unknownSys.id,
        kind: "account",
        external_id: "unk-other",
        parent_external_id: "",
        name: "other",
        attrs: JSON.stringify({ login: "other", enabled: true }),
        seen_at: clock.now(),
      })
      .execute();
    const unknownAcc = await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: unknownSys.id,
        external_id: "unk-race-admin",
        login: "race.admin",
        person_id: String(raceAdminId),
        created_by_dopusk: true,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const unknownCard = await getPersonCard(tdb.appDb, raceAdminActor, raceAdminId, {
      clock,
      identitySystem: "keycloak",
    });
    const unkCardAcc = unknownCard.accounts?.find((acc) => acc.system.code === "unknown-conn-sys");
    expect(unkCardAcc?.missingInSnapshot).toBeUndefined();
    expect(unkCardAcc?.canSelfUnlink).toBeUndefined();
    await expect(
      changeManualAccountLink(
        tdb.appDb,
        raceAdminActor,
        Number(unknownAcc.id),
        raceAdminId,
        "unlink",
        { identitySystem: "keycloak", clock },
      ),
    ).rejects.toMatchObject({ code: "forbidden", details: { reason: "own_account" } });

    const pauseOnceOnSelect = (
      table: string,
      modifier: string,
      onPause: () => Promise<void>,
    ): KyselyPlugin => {
      let triggered = false;
      const matched = new Set<QueryId>();
      return {
        transformQuery({ node, queryId }) {
          if (!triggered && node.kind === "SelectQueryNode") {
            const serialized = JSON.stringify(node);
            if (
              serialized.includes(`"name":"${table}"`) &&
              serialized.includes(`"modifier":"${modifier}"`)
            ) {
              triggered = true;
              matched.add(queryId);
            }
          }
          return node;
        },
        async transformResult({ result, queryId }) {
          if (matched.delete(queryId)) {
            await onPause();
          }
          return result;
        },
      };
    };

    const raceEnt = await tdb.ownerDb
      .insertInto("entitlement")
      .values({
        system_id: gitlabId,
        code: "race-gl-ent",
        name: "Race GL Ent",
        reconcile_mode: "observe",
        external_ref: JSON.stringify({ object: "group:race-gl" }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const failedGrant = await tdb.ownerDb
      .insertInto("access_grant")
      .values({
        person_id: String(raceAdminId),
        entitlement_id: raceEnt.id,
        status: "failed",
        origin: "import",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    // #657-02a: Concurrent grant insert, outbox task insert, and failed->pending retry wait on self-unlink lock
    const raceAcc1 = await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: gitlabId,
        external_id: "gl-race-missing-1",
        login: "race.admin",
        person_id: String(raceAdminId),
        created_by_dopusk: true,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const unlinkDb1 = openNamedDb(tdb.appUrl, "self-unlink-blocker-holder", {
      lockTimeoutMs: 5_000,
    });
    const grantWriterDb = openNamedDb(tdb.appUrl, "self-unlink-grant-writer", {
      lockTimeoutMs: 5_000,
    });
    const taskWriterDb = openNamedDb(tdb.appUrl, "self-unlink-task-writer", {
      lockTimeoutMs: 5_000,
    });
    const retryWriterDb = openNamedDb(tdb.appUrl, "self-unlink-retry-writer", {
      lockTimeoutMs: 5_000,
    });
    let releaseUnlink1 = () => {};
    const unlinkGate1 = new Promise<void>((resolve) => {
      releaseUnlink1 = resolve;
    });
    let markPaused1 = () => {};
    const paused1 = new Promise<void>((resolve) => {
      markPaused1 = resolve;
    });
    let grantSettled = false;
    let taskSettled = false;
    let retrySettled = false;

    try {
      const unlinkPromise = changeManualAccountLink(
        unlinkDb1.withPlugin(
          pauseOnceOnSelect("external_account", "ForUpdate", async () => {
            markPaused1();
            await unlinkGate1;
          }),
        ),
        raceAdminActor,
        Number(raceAcc1.id),
        raceAdminId,
        "unlink",
        { identitySystem: "keycloak", clock },
      );
      const unlinkSettled = Promise.allSettled([unlinkPromise]);
      await Promise.race([paused1, unlinkSettled]);

      const grantInsertPromise = grantWriterDb
        .insertInto("access_grant")
        .values({
          person_id: String(raceAdminId),
          entitlement_id: raceEnt.id,
          status: "pending",
          origin: "import",
          valid_from: clock.now(),
        })
        .returning("id")
        .executeTakeFirstOrThrow()
        .finally(() => {
          grantSettled = true;
        });
      const taskInsertPromise = taskWriterDb
        .insertInto("outbox_task")
        .values({
          operation: "ensure_account",
          person_id: String(raceAdminId),
          system_id: gitlabId,
          status: "queued",
          idempotency_key: `race-ensure:${raceAdminId}:1`,
          payload: JSON.stringify({}),
        })
        .returning("id")
        .executeTakeFirstOrThrow()
        .finally(() => {
          taskSettled = true;
        });
      const retryUpdatePromise = retryWriterDb
        .updateTable("access_grant")
        .set({ status: "pending" })
        .where("id", "=", failedGrant.id)
        .execute()
        .finally(() => {
          retrySettled = true;
        });

      const [grantWait, taskWait, retryWait] = await Promise.all([
        waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "self-unlink-grant-writer",
          blocker: "self-unlink-blocker-holder",
          settled: () => grantSettled,
        }),
        waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "self-unlink-task-writer",
          blocker: "self-unlink-blocker-holder",
          settled: () => taskSettled,
        }),
        waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "self-unlink-retry-writer",
          blocker: "self-unlink-blocker-holder",
          settled: () => retrySettled,
        }),
      ]);
      expect(grantWait).toBe("waited");
      expect(taskWait).toBe("waited");
      expect(retryWait).toBe("waited");

      releaseUnlink1();
      expect(await unlinkSettled).toMatchObject([
        { status: "fulfilled", value: { id: Number(raceAcc1.id) } },
      ]);
      const [insertedGrant, insertedTask] = await Promise.all([
        grantInsertPromise,
        taskInsertPromise,
        retryUpdatePromise.catch(() => undefined),
      ]);
      await tdb.ownerDb.deleteFrom("access_grant").where("id", "=", insertedGrant.id).execute();
      await tdb.ownerDb.deleteFrom("outbox_task").where("id", "=", insertedTask.id).execute();
      await tdb.ownerDb.deleteFrom("access_grant").where("id", "=", failedGrant.id).execute();
    } finally {
      releaseUnlink1();
      await Promise.all([
        unlinkDb1.destroy(),
        grantWriterDb.destroy(),
        taskWriterDb.destroy(),
        retryWriterDb.destroy(),
      ]);
    }

    // #657-02b: Blocker committed while self-unlink waits for person lock causes 403 own_account
    const raceAcc2 = await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: gitlabId,
        external_id: "gl-race-missing-2",
        login: "race.admin",
        person_id: String(raceAdminId),
        created_by_dopusk: true,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const holderDb = openNamedDb(tdb.appUrl, "self-unlink-preblocker", { lockTimeoutMs: 5_000 });
    const waiterDb = openNamedDb(tdb.appUrl, "self-unlink-waiter", { lockTimeoutMs: 5_000 });
    let unlinkWaiterSettled = false;
    const held = holdTransaction(holderDb, async (trx) => {
      await trx
        .selectFrom("person")
        .select("id")
        .where("id", "=", String(raceAdminId))
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
      await trx
        .insertInto("access_grant")
        .values({
          person_id: String(raceAdminId),
          entitlement_id: raceEnt.id,
          status: "pending",
          origin: "import",
          valid_from: clock.now(),
        })
        .execute();
    });
    try {
      await held.held;
      const waiterPromise = changeManualAccountLink(
        waiterDb,
        raceAdminActor,
        Number(raceAcc2.id),
        raceAdminId,
        "unlink",
        { identitySystem: "keycloak", clock },
      ).finally(() => {
        unlinkWaiterSettled = true;
      });
      const waiterOutcome = Promise.allSettled([waiterPromise]);
      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "self-unlink-waiter",
          blocker: "self-unlink-preblocker",
          settled: () => unlinkWaiterSettled,
        }),
      ).toBe("waited");
      held.release();
      await held.done;
      expect(await waiterOutcome).toMatchObject([
        { status: "rejected", reason: { code: "forbidden", details: { reason: "own_account" } } },
      ]);
      expect(
        (
          await tdb.appDb
            .selectFrom("external_account")
            .select("person_id")
            .where("id", "=", raceAcc2.id)
            .executeTakeFirstOrThrow()
        ).person_id,
      ).toBe(String(raceAdminId));
    } finally {
      held.release();
      await held.done.catch(() => {});
      await tdb.ownerDb
        .deleteFrom("access_grant")
        .where("person_id", "=", String(raceAdminId))
        .where("entitlement_id", "=", raceEnt.id)
        .execute();
      await Promise.all([holderDb.destroy(), waiterDb.destroy()]);
    }

    // #657-03: Self-unlink + concurrent enforceAccountDrift & removeDisabledUnlinkedAccountAccess have zero 40P01 deadlocks
    const raceConfig: AppConfig = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        DOPUSK_AUTH_SECRET: "deleted-unlink-race-session-secret",
        DOPUSK_OIDC_CLIENT_SECRET: "deleted-unlink-race-oidc-secret",
      },
      {
        profile: "api",
        yaml: `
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
  - code: gitlab
    name: GitLab
    type: gitlab
    connection:
      baseUrl: https://gitlab.example.com
      scope:
        groups: [race-gl]
`,
      },
    );
    const outbox = createOutbox({ boss });
    const driftRun = await tdb.ownerDb
      .insertInto("reconcile_run")
      .values({
        system_id: gitlabId,
        started_at: new Date("2026-12-07T09:40:00.000Z"),
        finished_at: new Date("2026-12-07T09:41:00.000Z"),
        status: "done",
        ceiling: "observe",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await tdb.ownerDb
      .insertInto("drift_event")
      .values({
        run_id: driftRun.id,
        entitlement_id: raceEnt.id,
        kind: "extra",
        external_account_id: raceAcc2.id,
        grant_id: null,
        detected_at: clock.now(),
        details: JSON.stringify({}),
      })
      .execute();

    const driftDb = openNamedDb(tdb.appUrl, "drift-enforce-holder", { lockTimeoutMs: 5_000 });
    const unlinkDriftDb = openNamedDb(tdb.appUrl, "self-unlink-drift-waiter", {
      lockTimeoutMs: 5_000,
    });
    let releaseDrift = () => {};
    const driftGate = new Promise<void>((resolve) => {
      releaseDrift = resolve;
    });
    let markDriftPaused = () => {};
    const driftPaused = new Promise<void>((resolve) => {
      markDriftPaused = resolve;
    });
    let unlinkDriftSettled = false;

    try {
      const driftPromise = enforceAccountDrift(
        driftDb.withPlugin(
          pauseOnceOnSelect("drift_event", "ForUpdate", async () => {
            markDriftPaused();
            await driftGate;
          }),
        ),
        peerAdminActor,
        Number(raceAcc2.id),
        { config: raceConfig, outbox, clock },
      );
      const driftOutcome = Promise.allSettled([driftPromise]);
      await Promise.race([driftPaused, driftOutcome]);

      const unlinkPromise = changeManualAccountLink(
        unlinkDriftDb,
        raceAdminActor,
        Number(raceAcc2.id),
        raceAdminId,
        "unlink",
        { identitySystem: "keycloak", clock },
      ).finally(() => {
        unlinkDriftSettled = true;
      });
      const unlinkOutcome = Promise.allSettled([unlinkPromise]);

      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "self-unlink-drift-waiter",
          blocker: "drift-enforce-holder",
          settled: () => unlinkDriftSettled,
        }),
      ).toBe("waited");

      releaseDrift();
      expect(await driftOutcome).toMatchObject([{ status: "fulfilled" }]);
      expect(await unlinkOutcome).toMatchObject([
        { status: "fulfilled", value: { id: Number(raceAcc2.id) } },
      ]);
    } finally {
      releaseDrift();
      await Promise.all([driftDb.destroy(), unlinkDriftDb.destroy()]);
    }

    // Second drift path: removeDisabledUnlinkedAccountAccess racing with self-unlink also avoids 40P01
    const raceAcc3 = await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: gitlabId,
        external_id: "gl-race-missing-3",
        login: "race.admin",
        person_id: String(raceAdminId),
        created_by_dopusk: true,
        disabled_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.ownerDb
      .insertInto("drift_event")
      .values({
        run_id: driftRun.id,
        entitlement_id: raceEnt.id,
        kind: "extra",
        external_account_id: raceAcc3.id,
        grant_id: null,
        detected_at: clock.now(),
        details: JSON.stringify({}),
      })
      .execute();

    const removeDb = openNamedDb(tdb.appUrl, "drift-remove-holder", { lockTimeoutMs: 5_000 });
    const unlinkRemoveDb = openNamedDb(tdb.appUrl, "self-unlink-remove-waiter", {
      lockTimeoutMs: 5_000,
    });
    let releaseRemove = () => {};
    const removeGate = new Promise<void>((resolve) => {
      releaseRemove = resolve;
    });
    let markRemovePaused = () => {};
    const removePaused = new Promise<void>((resolve) => {
      markRemovePaused = resolve;
    });
    let unlinkRemoveSettled = false;

    try {
      const removePromise = removeDisabledUnlinkedAccountAccess(
        removeDb.withPlugin(
          pauseOnceOnSelect("drift_event", "ForUpdate", async () => {
            markRemovePaused();
            await removeGate;
          }),
        ),
        peerAdminActor,
        Number(raceAcc3.id),
        { config: raceConfig, outbox, clock },
      );
      const removeOutcome = Promise.allSettled([removePromise]);
      await Promise.race([removePaused, removeOutcome]);

      const unlinkPromise = changeManualAccountLink(
        unlinkRemoveDb,
        raceAdminActor,
        Number(raceAcc3.id),
        raceAdminId,
        "unlink",
        { identitySystem: "keycloak", clock },
      ).finally(() => {
        unlinkRemoveSettled = true;
      });
      const unlinkOutcome = Promise.allSettled([unlinkPromise]);

      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "self-unlink-remove-waiter",
          blocker: "drift-remove-holder",
          settled: () => unlinkRemoveSettled,
        }),
      ).toBe("waited");

      releaseRemove();
      expect(await removeOutcome).toMatchObject([
        {
          status: "rejected",
          reason: { code: "conflict", details: { reason: "account_linked" } },
        },
      ]);
      expect(await unlinkOutcome).toMatchObject([
        { status: "fulfilled", value: { id: Number(raceAcc3.id) } },
      ]);
    } finally {
      releaseRemove();
      await Promise.all([removeDb.destroy(), unlinkRemoveDb.destroy()]);
    }
  }, 30_000);
});
