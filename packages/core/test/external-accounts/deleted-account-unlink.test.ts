import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import type {
  AccountResult,
  Connector,
  ConnectorPerson,
  ConnectorSchema,
} from "@dopusk/connector-kit";
import { FakeConnector } from "@dopusk/connector-kit/testing";
import {
  createApiBoss,
  type DopuskDatabase,
  grantAppRolePrivileges,
  migratePgBoss,
} from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { KyselyPlugin, QueryId } from "kysely";
import type { PgBoss } from "pg-boss";
import { AUDIT_ACTION, AUDIT_OBJECT_TYPE } from "../../src/audit";
import {
  type Actor,
  acceptDrift,
  activateBundle,
  applyMemberImport,
  audit,
  changeManualAccountLink,
  closeGrant,
  createBundle,
  createOutbox,
  createRequest,
  decideRequestItemWithExtension,
  enforceAccountDrift,
  executeSyncGrant,
  getConnectorSchema,
  getPersonCard,
  getSettingsState,
  type OutboxService,
  offboardPerson,
  reactivatePerson,
  removeDisabledUnlinkedAccountAccess,
  retryGrant,
  revokeBundleGrant,
  runSystemReconcile,
  updateAdminSettings,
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

  const pauseOnceOnMutation = (
    kind: "InsertQueryNode" | "UpdateQueryNode",
    table: string,
    onPause: () => Promise<void>,
  ): KyselyPlugin => {
    let triggered = false;
    const matched = new Set<QueryId>();
    return {
      transformQuery({ node, queryId }) {
        if (!triggered && node.kind === kind) {
          const serialized = JSON.stringify(node);
          if (serialized.includes(`"name":"${table}"`)) {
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

  it("returns uniform 403 own_account for unknown accountId on self-unlink and preserves peer compatibility for unknown connector types (#657-01, #657-04, #657-08)", async () => {
    const [raceAdminPerson, peerAdminPerson] = await tdb.ownerDb
      .insertInto("person")
      .values([
        {
          login: "race.compat.admin",
          full_name: "Race Compat Admin",
          email: "race.compat.admin@example.com",
          status: "active",
        },
        {
          login: "race.compat.peer",
          full_name: "Race Compat Peer",
          email: "race.compat.peer@example.com",
          status: "active",
        },
      ])
      .returning(["id", "login"])
      .execute();
    const raceAdminId = Number(raceAdminPerson?.id ?? "0");
    const peerAdminId = Number(peerAdminPerson?.id ?? "0");
    const raceAdminActor: Actor = {
      kind: "user",
      userId: "u-race-compat-admin",
      personId: raceAdminId,
      login: "race.compat.admin",
      role: "admin",
      locale: "en",
    };
    const peerAdminActor: Actor = {
      kind: "user",
      userId: "u-race-compat-peer",
      personId: peerAdminId,
      login: "race.compat.peer",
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

    // #657-04 & #657-08: Unknown connector_type preserves missingInSnapshot and peer-unlink while
    // failing closed for self-unlink (no canSelfUnlink, 403 own_account).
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
        login: "race.compat.admin",
        person_id: String(raceAdminId),
        created_by_dopusk: true,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const unknownOwnCard = await getPersonCard(tdb.appDb, raceAdminActor, raceAdminId, {
      clock,
      identitySystem: "keycloak",
    });
    const unkOwnCardAcc = unknownOwnCard.accounts?.find(
      (acc) => acc.system.code === "unknown-conn-sys",
    );
    expect(unkOwnCardAcc?.missingInSnapshot).toBe(true);
    expect(unkOwnCardAcc?.canSelfUnlink).toBeUndefined();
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
    expect(
      (
        await tdb.appDb
          .selectFrom("external_account")
          .select("person_id")
          .where("id", "=", unknownAcc.id)
          .executeTakeFirstOrThrow()
      ).person_id,
    ).toBe(String(raceAdminId));

    const unknownPeerCard = await getPersonCard(tdb.appDb, peerAdminActor, raceAdminId, {
      clock,
      identitySystem: "keycloak",
    });
    const unkPeerCardAcc = unknownPeerCard.accounts?.find(
      (acc) => acc.system.code === "unknown-conn-sys",
    );
    expect(unkPeerCardAcc?.missingInSnapshot).toBe(true);
    expect(unkPeerCardAcc?.canSelfUnlink).toBeUndefined();
    await expect(
      changeManualAccountLink(
        tdb.appDb,
        peerAdminActor,
        Number(unknownAcc.id),
        raceAdminId,
        "unlink",
        { identitySystem: "keycloak", clock },
      ),
    ).resolves.toEqual({ id: Number(unknownAcc.id) });
    expect(
      (
        await tdb.appDb
          .selectFrom("external_account")
          .select("person_id")
          .where("id", "=", unknownAcc.id)
          .executeTakeFirstOrThrow()
      ).person_id,
    ).toBeNull();
  });

  it("serializes production retryGrant with self-unlink without 40P01 deadlock (#657-07a)", async () => {
    const raceAdminPerson = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "race.retry.admin",
        full_name: "Race Retry Admin",
        email: "race.retry.admin@example.com",
        status: "active",
      })
      .returning(["id", "login"])
      .executeTakeFirstOrThrow();
    const raceAdminId = Number(raceAdminPerson.id);
    const raceAdminActor: Actor = {
      kind: "user",
      userId: "u-race-retry-admin",
      personId: raceAdminId,
      login: "race.retry.admin",
      role: "admin",
      locale: "en",
    };

    const raceEnt = await tdb.ownerDb
      .insertInto("entitlement")
      .values({
        system_id: gitlabId,
        code: "race-retry-gl-ent",
        name: "Race Retry GL Ent",
        reconcile_mode: "observe",
        external_ref: JSON.stringify({ object: "group:race-retry-gl" }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const outbox = createOutbox({ boss });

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

    const raceAcc1 = await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: gitlabId,
        external_id: "gl-race-missing-retry",
        login: "race.retry.admin",
        person_id: String(raceAdminId),
        created_by_dopusk: true,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const retryDb = openNamedDb(tdb.appUrl, "self-unlink-retry-holder", {
      lockTimeoutMs: 5_000,
    });
    const retryUnlinkDb = openNamedDb(tdb.appUrl, "self-unlink-retry-waiter", {
      lockTimeoutMs: 5_000,
    });
    let releaseRetry = () => {};
    const retryGate = new Promise<void>((resolve) => {
      releaseRetry = resolve;
    });
    let markRetryPaused = () => {};
    const retryPaused = new Promise<void>((resolve) => {
      markRetryPaused = resolve;
    });
    let retryUnlinkSettled = false;
    const running: Promise<unknown>[] = [];

    try {
      const retryPromise = retryGrant(
        retryDb.withPlugin(
          pauseOnceOnMutation("UpdateQueryNode", "access_grant", async () => {
            markRetryPaused();
            await retryGate;
          }),
        ),
        raceAdminActor,
        Number(failedGrant.id),
        { outbox, clock },
      );
      const retryOutcome = Promise.allSettled([retryPromise]);
      running.push(retryOutcome);
      await Promise.race([retryPaused, retryOutcome]);

      const unlinkPromise = changeManualAccountLink(
        retryUnlinkDb,
        raceAdminActor,
        Number(raceAcc1.id),
        raceAdminId,
        "unlink",
        { identitySystem: "keycloak", clock },
      ).finally(() => {
        retryUnlinkSettled = true;
      });
      const unlinkOutcome = Promise.allSettled([unlinkPromise]);
      running.push(unlinkOutcome);

      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "self-unlink-retry-waiter",
          blocker: "self-unlink-retry-holder",
          settled: () => retryUnlinkSettled,
        }),
      ).toBe("waited");

      releaseRetry();
      expect(await retryOutcome).toMatchObject([{ status: "fulfilled" }]);
      expect(await unlinkOutcome).toMatchObject([
        { status: "rejected", reason: { code: "forbidden", details: { reason: "own_account" } } },
      ]);
      expect(
        (
          await tdb.appDb
            .selectFrom("access_grant")
            .select("status")
            .where("id", "=", failedGrant.id)
            .executeTakeFirstOrThrow()
        ).status,
      ).toBe("pending");
      expect(
        (
          await tdb.appDb
            .selectFrom("external_account")
            .select("person_id")
            .where("id", "=", raceAcc1.id)
            .executeTakeFirstOrThrow()
        ).person_id,
      ).toBe(String(raceAdminId));
    } finally {
      releaseRetry();
      await Promise.allSettled(running);
      await tdb.ownerDb.deleteFrom("outbox_task").where("grant_id", "=", failedGrant.id).execute();
      await tdb.ownerDb.deleteFrom("access_grant").where("id", "=", failedGrant.id).execute();
      await Promise.all([retryDb.destroy(), retryUnlinkDb.destroy()]);
    }
  }, 30_000);

  it("allows production executeSyncGrant Phase 2 notification write to overlap self-unlink without 40P01 deadlock (#657-07b)", async () => {
    const raceAdminPerson = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "race.sync.admin",
        full_name: "Race Sync Admin",
        email: "race.sync.admin@example.com",
        status: "active",
      })
      .returning(["id", "login"])
      .executeTakeFirstOrThrow();
    const raceAdminId = Number(raceAdminPerson.id);
    const raceAdminActor: Actor = {
      kind: "user",
      userId: "u-race-sync-admin",
      personId: raceAdminId,
      login: "race.sync.admin",
      role: "admin",
      locale: "en",
    };
    const outbox = createOutbox({ boss });

    const raceAccSync = await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: gitlabId,
        external_id: "gl-race-missing-sync",
        login: "race.sync.admin",
        person_id: String(raceAdminId),
        created_by_dopusk: true,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const syncOtherSys = await tdb.ownerDb
      .insertInto("target_system")
      .values({
        code: "github-sync-race",
        name: "GitHub Sync Race",
        connector_type: "github",
        mark: 8,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const syncOtherEnt = await tdb.ownerDb
      .insertInto("entitlement")
      .values({
        system_id: syncOtherSys.id,
        code: "sync-race-ent",
        name: "Sync Race Ent",
        reconcile_mode: "observe",
        external_ref: JSON.stringify({ object: "team:sync-race" }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: syncOtherSys.id,
        external_id: "gh-sync-race-admin",
        login: "race.sync.admin",
        person_id: String(raceAdminId),
        created_by_dopusk: true,
      })
      .execute();
    const syncGrant = await tdb.ownerDb
      .insertInto("access_grant")
      .values({
        person_id: String(raceAdminId),
        entitlement_id: syncOtherEnt.id,
        status: "pending",
        origin: "import",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const syncTask = await tdb.appDb.transaction().execute((trx) =>
      outbox.enqueue(trx, {
        operation: "sync_grant",
        grantId: syncGrant.id,
        grantStatus: "pending",
        expiresAt: null,
        requestedBy: raceAdminId,
      }),
    );

    const syncDb = openNamedDb(tdb.appUrl, "self-unlink-sync-holder", { lockTimeoutMs: 5_000 });
    const syncUnlinkDb = openNamedDb(tdb.appUrl, "self-unlink-sync-waiter", {
      lockTimeoutMs: 5_000,
    });
    let releaseSync = () => {};
    const syncGate = new Promise<void>((resolve) => {
      releaseSync = resolve;
    });
    let markSyncPaused = () => {};
    const syncPaused = new Promise<void>((resolve) => {
      markSyncPaused = resolve;
    });
    let releaseSyncUnlink = () => {};
    const syncUnlinkGate = new Promise<void>((resolve) => {
      releaseSyncUnlink = resolve;
    });
    let markSyncUnlinkPaused = () => {};
    const syncUnlinkPaused = new Promise<void>((resolve) => {
      markSyncUnlinkPaused = resolve;
    });
    let syncUnlinkSettled = false;

    try {
      if (syncTask.operation !== "sync_grant") {
        throw new Error(`Expected sync_grant task, got ${syncTask.operation}`);
      }
      const syncConnector = new FakeConnector({
        groups: { "team:sync-race": "Sync Race" },
        accounts: [{ externalId: "gh-sync-race-admin", login: "race.sync.admin" }],
      });
      const syncPromise = executeSyncGrant(
        {
          db: syncDb.withPlugin(
            pauseOnceOnMutation("UpdateQueryNode", "access_grant", async () => {
              markSyncPaused();
              await syncGate;
            }),
          ),
          clock,
          signal: new AbortController().signal,
          attempt: 1,
          retryCount: 0,
          retryLimit: 3,
        },
        syncTask,
        {
          reconcileConfig: { systems: [] },
          resolveConnector: () => syncConnector,
          outbox,
          notify: async (trx, event) => {
            const recipientId =
              "recipientId" in event &&
              event.recipientId !== undefined &&
              event.recipientId !== null
                ? String(event.recipientId)
                : null;
            const inserted = await trx
              .insertInto("notification")
              .values({
                event: event.event,
                recipient_id: recipientId,
                channel: "email",
                dedupe_key: `${event.dedupeKey}:email`,
                payload: JSON.stringify(event.payload),
                status: "pending",
              })
              .onConflict((oc) => oc.column("dedupe_key").doNothing())
              .returning("id")
              .executeTakeFirst();
            if (inserted) {
              await outbox.enqueue(trx, {
                operation: "notify",
                notificationId: inserted.id,
              });
            }
          },
        },
      );
      const syncOutcome = Promise.allSettled([syncPromise]);
      await Promise.race([syncPaused, syncOutcome]);

      const unlinkPromise = changeManualAccountLink(
        syncUnlinkDb.withPlugin(
          pauseOnceOnSelect("external_account", "ForUpdate", async () => {
            markSyncUnlinkPaused();
            await syncUnlinkGate;
          }),
        ),
        raceAdminActor,
        Number(raceAccSync.id),
        raceAdminId,
        "unlink",
        { identitySystem: "keycloak", clock },
      ).finally(() => {
        syncUnlinkSettled = true;
      });
      const unlinkOutcome = Promise.allSettled([unlinkPromise]);

      // On the fixed acyclic lock order, self-unlink acquires person FOR SHARE + external_account
      // FOR UPDATE while sync_grant Phase 2 holds access_grant FOR UPDATE. On ab3e3fd9, self-unlink
      // blocks on access_grant FOR SHARE and releasing sync_grant triggers a 40P01 deadlock.
      await Promise.race([
        syncUnlinkPaused,
        waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "self-unlink-sync-waiter",
          blocker: "self-unlink-sync-holder",
          settled: () => syncUnlinkSettled,
        }),
      ]);

      releaseSync();
      expect(await syncOutcome).toMatchObject([
        { status: "fulfilled", value: { status: "active" } },
      ]);
      releaseSyncUnlink();
      expect(await unlinkOutcome).toMatchObject([
        { status: "fulfilled", value: { id: Number(raceAccSync.id) } },
      ]);
      expect(
        (
          await tdb.appDb
            .selectFrom("external_account")
            .select("person_id")
            .where("id", "=", raceAccSync.id)
            .executeTakeFirstOrThrow()
        ).person_id,
      ).toBeNull();
      const notifCount = await tdb.appDb
        .selectFrom("notification")
        .select("id")
        .where("recipient_id", "=", String(raceAdminId))
        .where("event", "=", "grant.active")
        .execute();
      expect(notifCount.length).toBeGreaterThanOrEqual(1);
    } finally {
      releaseSync();
      releaseSyncUnlink();
      await Promise.all([syncDb.destroy(), syncUnlinkDb.destroy()]);
    }
  }, 30_000);

  it("serializes self-unlink with approveGrant and ensure_account via lockPersonSystemAccess, with acceptDrift via person FOR NO KEY UPDATE before its lockPersonSystemAccess, and with drift enforcement via drift_event and external_account row locks (#657-03, #657-07c, #657-07d)", async () => {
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
    await tdb.ownerDb
      .insertInto("entitlement_owner")
      .values({
        entitlement_id: raceEnt.id,
        person_id: String(peerAdminId),
      })
      .execute();
    const outbox = createOutbox({ boss });

    // #657-07c: approveGrant (decideRequestItemWithExtension) and outbox.enqueue(ensure_account)
    // lock the person only FOR KEY SHARE, so lockPersonSystemAccess serializes them with
    // self-unlink.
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

    const approvalReq = await tdb.ownerDb
      .insertInto("request")
      .values({
        kind: "access",
        author_id: String(raceAdminId),
        beneficiary_id: String(raceAdminId),
        justification: "Need access for race test",
        status: "pending",
        created_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const approvalItem = await tdb.ownerDb
      .insertInto("request_item")
      .values({
        request_id: approvalReq.id,
        entitlement_id: raceEnt.id,
        kind: "grant",
        status: "pending",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const approveDb = openNamedDb(tdb.appUrl, "self-unlink-approve-holder", {
      lockTimeoutMs: 5_000,
    });
    const approveWaiterDb = openNamedDb(tdb.appUrl, "self-unlink-approve-waiter", {
      lockTimeoutMs: 5_000,
    });
    let releaseApprove = () => {};
    const approveGate = new Promise<void>((resolve) => {
      releaseApprove = resolve;
    });
    let markApprovePaused = () => {};
    const approvePaused = new Promise<void>((resolve) => {
      markApprovePaused = resolve;
    });
    let approveUnlinkSettled = false;

    try {
      const approvePromise = decideRequestItemWithExtension(
        approveDb.withPlugin(
          pauseOnceOnMutation("InsertQueryNode", "access_grant", async () => {
            markApprovePaused();
            await approveGate;
          }),
        ),
        peerAdminActor,
        Number(approvalItem.id),
        { decision: "approved" },
        { clock, outbox, notify: async () => {} },
        async () => {},
      );
      const approveOutcome = Promise.allSettled([approvePromise]);
      await Promise.race([approvePaused, approveOutcome]);

      const unlinkPromise = changeManualAccountLink(
        approveWaiterDb,
        raceAdminActor,
        Number(raceAcc2.id),
        raceAdminId,
        "unlink",
        { identitySystem: "keycloak", clock },
      ).finally(() => {
        approveUnlinkSettled = true;
      });
      const unlinkOutcome = Promise.allSettled([unlinkPromise]);

      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "self-unlink-approve-waiter",
          blocker: "self-unlink-approve-holder",
          settled: () => approveUnlinkSettled,
        }),
      ).toBe("waited");

      releaseApprove();
      expect(await approveOutcome).toMatchObject([{ status: "fulfilled" }]);
      expect(await unlinkOutcome).toMatchObject([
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
      releaseApprove();
      await tdb.ownerDb
        .deleteFrom("outbox_task")
        .where(
          "grant_id",
          "in",
          tdb.ownerDb
            .selectFrom("access_grant")
            .select("id")
            .where("person_id", "=", String(raceAdminId))
            .where("entitlement_id", "=", raceEnt.id),
        )
        .execute();
      await tdb.ownerDb
        .deleteFrom("access_grant_source")
        .where(
          "grant_id",
          "in",
          tdb.ownerDb
            .selectFrom("access_grant")
            .select("id")
            .where("person_id", "=", String(raceAdminId))
            .where("entitlement_id", "=", raceEnt.id),
        )
        .execute();
      await tdb.ownerDb
        .deleteFrom("access_grant")
        .where("person_id", "=", String(raceAdminId))
        .where("entitlement_id", "=", raceEnt.id)
        .execute();
      await Promise.all([approveDb.destroy(), approveWaiterDb.destroy()]);
    }

    // Production outbox.enqueue(ensure_account) holds lockPersonSystemAccess and only a key share
    // lock on the person, yet still serializes with self-unlink and causes 403 own_account.
    const enqueueHolderDb = openNamedDb(tdb.appUrl, "self-unlink-enqueue-holder", {
      lockTimeoutMs: 5_000,
    });
    const enqueueWaiterDb = openNamedDb(tdb.appUrl, "self-unlink-enqueue-waiter", {
      lockTimeoutMs: 5_000,
    });
    let enqueueWaiterSettled = false;
    const heldEnqueue = holdTransaction(enqueueHolderDb, async (trx) => {
      await outbox.enqueue(trx, {
        operation: "ensure_account",
        personId: String(raceAdminId),
        systemId: gitlabId,
        requestedBy: peerAdminId,
      });
    });
    try {
      await heldEnqueue.held;
      const unlinkPromise = changeManualAccountLink(
        enqueueWaiterDb,
        raceAdminActor,
        Number(raceAcc2.id),
        raceAdminId,
        "unlink",
        { identitySystem: "keycloak", clock },
      ).finally(() => {
        enqueueWaiterSettled = true;
      });
      const unlinkOutcome = Promise.allSettled([unlinkPromise]);

      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "self-unlink-enqueue-waiter",
          blocker: "self-unlink-enqueue-holder",
          settled: () => enqueueWaiterSettled,
        }),
      ).toBe("waited");

      heldEnqueue.release();
      await heldEnqueue.done;
      expect(await unlinkOutcome).toMatchObject([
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
      heldEnqueue.release();
      await heldEnqueue.done.catch(() => {});
      await tdb.ownerDb
        .deleteFrom("outbox_task")
        .where("operation", "=", "ensure_account")
        .where("person_id", "=", String(raceAdminId))
        .where("system_id", "=", gitlabId)
        .execute();
      await Promise.all([enqueueHolderDb.destroy(), enqueueWaiterDb.destroy()]);
    }

    // #657-03 & #657-07d: Self-unlink + concurrent acceptDrift / enforceAccountDrift /
    // removeDisabledUnlinkedAccountAccess serialize cleanly with zero 40P01 deadlocks. acceptDrift
    // makes self-unlink wait on the person row (FOR SHARE against its FOR NO KEY UPDATE).
    const gwsSys = await tdb.ownerDb
      .insertInto("target_system")
      .values({
        code: "gws-accept-race",
        name: "Google Workspace Accept Race",
        connector_type: "google-workspace",
        mark: 9,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.ownerDb
      .insertInto("external_object")
      .values({
        system_id: gwsSys.id,
        kind: "account",
        external_id: "gws-other",
        parent_external_id: "",
        name: "other",
        attrs: JSON.stringify({ login: "other@example.com", enabled: true }),
        seen_at: clock.now(),
      })
      .execute();
    const gwsEnt = await tdb.ownerDb
      .insertInto("entitlement")
      .values({
        system_id: gwsSys.id,
        code: "race-gws-ent",
        name: "Race GWS Ent",
        reconcile_mode: "observe",
        external_ref: JSON.stringify({ object: "group:eng@example.com" }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const gwsRaceAcc = await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: gwsSys.id,
        external_id: "gws-race-missing",
        login: "race.admin@example.com",
        person_id: String(raceAdminId),
        created_by_dopusk: true,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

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
  - code: gws-accept-race
    name: Google Workspace Accept Race
    type: google-workspace
    connection:
      domain: example.com
`,
      },
    );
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
    const gwsDriftRun = await tdb.ownerDb
      .insertInto("reconcile_run")
      .values({
        system_id: gwsSys.id,
        started_at: new Date("2026-12-07T09:40:00.000Z"),
        finished_at: new Date("2026-12-07T09:41:00.000Z"),
        status: "done",
        ceiling: "observe",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const acceptDriftRow = await tdb.ownerDb
      .insertInto("drift_event")
      .values({
        run_id: gwsDriftRun.id,
        entitlement_id: gwsEnt.id,
        kind: "extra",
        external_account_id: gwsRaceAcc.id,
        grant_id: null,
        detected_at: clock.now(),
        details: JSON.stringify({}),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const acceptDb = openNamedDb(tdb.appUrl, "self-unlink-accept-holder", { lockTimeoutMs: 5_000 });
    const acceptWaiterDb = openNamedDb(tdb.appUrl, "self-unlink-accept-waiter", {
      lockTimeoutMs: 5_000,
    });
    let releaseAccept = () => {};
    const acceptGate = new Promise<void>((resolve) => {
      releaseAccept = resolve;
    });
    let markAcceptPaused = () => {};
    const acceptPaused = new Promise<void>((resolve) => {
      markAcceptPaused = resolve;
    });
    let acceptWaiterSettled = false;

    try {
      const acceptPromise = acceptDrift(
        acceptDb.withPlugin(
          pauseOnceOnMutation("InsertQueryNode", "access_grant", async () => {
            markAcceptPaused();
            await acceptGate;
          }),
        ),
        peerAdminActor,
        Number(acceptDriftRow.id),
        { config: raceConfig, clock },
      );
      const acceptOutcome = Promise.allSettled([acceptPromise]);
      await Promise.race([acceptPaused, acceptOutcome]);

      const unlinkPromise = changeManualAccountLink(
        acceptWaiterDb,
        raceAdminActor,
        Number(gwsRaceAcc.id),
        raceAdminId,
        "unlink",
        { identitySystem: "keycloak", systems: raceConfig.systems, clock },
      ).finally(() => {
        acceptWaiterSettled = true;
      });
      const unlinkOutcome = Promise.allSettled([unlinkPromise]);

      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "self-unlink-accept-waiter",
          blocker: "self-unlink-accept-holder",
          settled: () => acceptWaiterSettled,
        }),
      ).toBe("waited");

      releaseAccept();
      expect(await acceptOutcome).toMatchObject([{ status: "fulfilled" }]);
      expect(await unlinkOutcome).toMatchObject([
        { status: "rejected", reason: { code: "forbidden", details: { reason: "own_account" } } },
      ]);
      expect(
        (
          await tdb.appDb
            .selectFrom("external_account")
            .select("person_id")
            .where("id", "=", gwsRaceAcc.id)
            .executeTakeFirstOrThrow()
        ).person_id,
      ).toBe(String(raceAdminId));
    } finally {
      releaseAccept();
      await Promise.all([acceptDb.destroy(), acceptWaiterDb.destroy()]);
    }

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

  describe("lock order of the writers that create self-unlink blockers (#657-09, #657-10, #657-11)", () => {
    type UserActor = Extract<Actor, { kind: "user" }>;
    const notify = async () => {};
    let outbox: OutboxService;
    let config: AppConfig;
    let sequence = 0;

    beforeAll(async () => {
      outbox = createOutbox({ boss });
      config = loadConfig(
        {
          DOPUSK_ENV: "test",
          DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
          DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
          DOPUSK_DATABASE_URL: tdb.appUrl,
          DOPUSK_AUTH_SECRET: "deleted-unlink-order-session-secret",
          DOPUSK_OIDC_CLIENT_SECRET: "deleted-unlink-order-oidc-secret",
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
      baseUrl: https://git.example.com
`,
        },
      );
      const { revision } = await getSettingsState(tdb.appDb);
      await updateAdminSettings(tdb.appDb, adminActor, {
        revision,
        settings: { approvals: { autoApproveOwnerRequests: true } },
      });
    });

    async function newPerson(name: string, role: "admin" | "user" = "user"): Promise<UserActor> {
      sequence += 1;
      const login = `order.${name}.${sequence}`;
      const row = await tdb.ownerDb
        .insertInto("person")
        .values({ login, full_name: login, email: `${login}@example.com`, status: "active" })
        .returning("id")
        .executeTakeFirstOrThrow();
      return {
        kind: "user",
        userId: `u-${login}`,
        personId: Number(row.id),
        login,
        role,
        locale: "en",
      };
    }

    async function newSystem(code: string): Promise<string> {
      const row = await tdb.ownerDb
        .insertInto("target_system")
        .values({ code, name: code, connector_type: "gitlab", mark: 1 })
        .returning("id")
        .executeTakeFirstOrThrow();
      return row.id;
    }

    async function newEntitlement(
      systemId: string,
      code: string,
      options: { ownerId?: number; mode?: "off" | "observe" | "enforce" } = {},
    ): Promise<string> {
      const row = await tdb.ownerDb
        .insertInto("entitlement")
        .values({
          system_id: systemId,
          code,
          name: code,
          reconcile_mode: options.mode ?? "observe",
          external_ref: JSON.stringify({ object: `group:${code}` }),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      if (options.ownerId !== undefined) {
        await tdb.ownerDb
          .insertInto("entitlement_owner")
          .values({ entitlement_id: row.id, person_id: String(options.ownerId) })
          .execute();
      }
      return row.id;
    }

    async function snapshotAccount(systemId: string, externalId: string, enabled = true) {
      await tdb.ownerDb
        .insertInto("external_object")
        .values({
          system_id: systemId,
          kind: "account",
          external_id: externalId,
          parent_external_id: "",
          name: externalId,
          attrs: JSON.stringify({ login: externalId, enabled }),
          seen_at: clock.now(),
        })
        .execute();
    }

    async function snapshotGroup(systemId: string, code: string, members: readonly string[]) {
      const row = { system_id: systemId, seen_at: clock.now() };
      await tdb.ownerDb
        .insertInto("external_object")
        .values([
          {
            ...row,
            kind: "group",
            external_id: `group:${code}`,
            parent_external_id: "",
            name: code,
            attrs: JSON.stringify({}),
          },
          ...members.map((member) => ({
            ...row,
            kind: "membership" as const,
            external_id: member,
            parent_external_id: `group:${code}`,
            name: null,
            attrs: JSON.stringify({ level: "developer" }),
          })),
        ])
        .execute();
    }

    async function addSource(grantId: string) {
      await tdb.ownerDb
        .insertInto("access_grant_source")
        .values({ grant_id: grantId, created_at: clock.now() })
        .execute();
    }

    async function newAccount(
      systemId: string,
      personId: number,
      externalId: string,
      options: { disabled?: boolean } = {},
    ): Promise<string> {
      const row = await tdb.ownerDb
        .insertInto("external_account")
        .values({
          system_id: systemId,
          external_id: externalId,
          login: externalId,
          person_id: String(personId),
          created_by_dopusk: true,
          disabled_at: options.disabled === true ? clock.now() : null,
          created_at: new Date("2026-09-01T00:00:00.000Z"),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      return row.id;
    }

    async function openAccountDrift(
      systemId: string,
      accountId: string,
      accountState: { actualEnabled: boolean; expectedEnabled: boolean },
    ) {
      const run = await tdb.ownerDb
        .insertInto("reconcile_run")
        .values({
          system_id: systemId,
          started_at: clock.now(),
          status: "done",
          ceiling: "observe",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await tdb.ownerDb
        .insertInto("drift_event")
        .values({
          run_id: run.id,
          kind: "account",
          external_account_id: accountId,
          detected_at: clock.now(),
          details: JSON.stringify({ accountState }),
        })
        .execute();
    }

    async function newGrant(personId: number, entitlementId: string, status: "active" | "failed") {
      const row = await tdb.ownerDb
        .insertInto("access_grant")
        .values({
          person_id: String(personId),
          entitlement_id: entitlementId,
          status,
          origin: "import",
          valid_from: clock.now(),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      return row.id;
    }

    // A pending direct request that `owner` approves when the returned operation runs.
    async function pendingApproval(beneficiaryId: number, entitlementId: string, owner: UserActor) {
      const request = await tdb.ownerDb
        .insertInto("request")
        .values({
          kind: "access",
          author_id: String(beneficiaryId),
          beneficiary_id: String(beneficiaryId),
          justification: "lock order",
          status: "pending",
          created_at: clock.now(),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const item = await tdb.ownerDb
        .insertInto("request_item")
        .values({
          request_id: request.id,
          entitlement_id: entitlementId,
          kind: "grant",
          status: "pending",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      return (db: DopuskDatabase) =>
        decideRequestItemWithExtension(
          db,
          owner,
          Number(item.id),
          { decision: "approved" },
          { clock, outbox, notify },
          async () => {},
        );
    }

    async function pendingActivation(personId: number, ...entitlementIds: string[]) {
      sequence += 1;
      const bundle = await createBundle(tdb.appDb, adminActor, {
        code: `order-package-${sequence}`,
        name: `Order package ${sequence}`,
        isRequestable: true,
        items: entitlementIds.map((id) => ({ entitlementId: Number(id) })),
      });
      const request = await tdb.ownerDb
        .insertInto("request")
        .values({
          kind: "access",
          author_id: String(personId),
          beneficiary_id: String(personId),
          justification: "",
          status: "in_progress",
          bundle_id: String(bundle.id),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const components: { entitlementId: string; requestItemId: string; level: null }[] = [];
      for (const entitlementId of entitlementIds) {
        const item = await tdb.ownerDb
          .insertInto("request_item")
          .values({ request_id: request.id, entitlement_id: entitlementId, status: "approved" })
          .returning("id")
          .executeTakeFirstOrThrow();
        components.push({ entitlementId, requestItemId: item.id, level: null });
      }
      const activate = (db: DopuskDatabase) =>
        db.transaction().execute((trx) =>
          activateBundle(
            trx,
            {
              requestId: request.id,
              personId: String(personId),
              bundleId: String(bundle.id),
              expiresAt: null,
              components,
            },
            {
              now: clock.now(),
              clock,
              record: (entry) => audit(trx, { kind: "system", login: "system" }, entry, { clock }),
              outbox,
              requestedBy: null,
            },
          ),
        );
      return { bundleId: String(bundle.id), activate };
    }

    const reconcileSystem = (systemId: string) => (db: DopuskDatabase) =>
      runSystemReconcile(db, systemId, {
        clock,
        ceiling: "enforce",
        accountDirectory: "external",
        schema: getConnectorSchema("gitlab"),
        snapshotAt: clock.now(),
        outbox,
        identitySystem: "keycloak",
      });

    const unlinkAs = (actor: Actor, accountId: string, personId: number) => (db: DopuskDatabase) =>
      changeManualAccountLink(db, actor, Number(accountId), personId, "unlink", {
        identitySystem: "keycloak",
        clock,
      });

    // `first` stops inside its transaction after the matched query while `second` runs against it.
    async function race<First, Second>(
      pause: (onPause: () => Promise<void>) => KyselyPlugin,
      first: (db: DopuskDatabase) => Promise<First>,
      second: (db: DopuskDatabase) => Promise<Second>,
      releaseAfterMs = 0,
    ) {
      sequence += 1;
      const holder = `lock-order-holder-${sequence}`;
      const waiter = `lock-order-waiter-${sequence}`;
      const holderDb = openNamedDb(tdb.appUrl, holder, { lockTimeoutMs: 5_000 });
      const waiterDb = openNamedDb(tdb.appUrl, waiter, { lockTimeoutMs: 5_000 });
      let release = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let markPaused = () => {};
      const paused = new Promise<void>((resolve) => {
        markPaused = resolve;
      });
      const running: Promise<unknown>[] = [];
      try {
        const firstOutcome = Promise.allSettled([
          first(
            holderDb.withPlugin(
              pause(async () => {
                markPaused();
                await gate;
              }),
            ),
          ),
        ]);
        running.push(firstOutcome);
        expect(
          await Promise.race([
            paused.then(() => "paused"),
            firstOutcome.then(() => "finished without pausing"),
          ]),
        ).toBe("paused");

        let settled = false;
        const secondOutcome = Promise.allSettled([second(waiterDb)]).finally(() => {
          settled = true;
        });
        running.push(secondOutcome);
        const waited = await waitForLockWait({
          observer: tdb.ownerDb,
          waiter,
          blocker: holder,
          settled: () => settled,
        });
        await Bun.sleep(releaseAfterMs);
        release();
        return { waited, first: await firstOutcome, second: await secondOutcome };
      } finally {
        release();
        await Promise.allSettled(running);
        await Promise.all([holderDb.destroy(), waiterDb.destroy()]);
      }
    }

    const bothSucceeded = {
      waited: "waited",
      first: [{ status: "fulfilled" }],
      second: [{ status: "fulfilled" }],
    } as const;

    it("approves another access while createRequest auto-approves for the same person (#657-09)", async () => {
      const systemId = await newSystem("order-request");
      const person = await newPerson("request");
      const owner = await newPerson("request-owner");
      const own = await newEntitlement(systemId, "order-request-own", { ownerId: adminId });
      const other = await newEntitlement(systemId, "order-request-other", {
        ownerId: owner.personId,
      });
      const approve = await pendingApproval(person.personId, other, owner);

      const result = await race(
        (onPause) => pauseOnceOnSelect("entitlement", "ForUpdate", onPause),
        (db) =>
          createRequest(
            db,
            adminActor,
            {
              beneficiaryId: person.personId,
              items: [{ entitlementId: Number(own) }],
              justification: "lock order auto approval",
            },
            { clock, outbox, notify },
          ),
        approve,
      );

      expect(result).toMatchObject(bothSucceeded);
    }, 30_000);

    it("approves another access while a bundle activates for the same person (#657-09)", async () => {
      const systemId = await newSystem("order-bundle");
      const person = await newPerson("bundle");
      const owner = await newPerson("bundle-owner");
      const packaged = await newEntitlement(systemId, "order-bundle-packaged");
      const other = await newEntitlement(systemId, "order-bundle-other", {
        ownerId: owner.personId,
      });
      const approve = await pendingApproval(person.personId, other, owner);
      const { activate } = await pendingActivation(person.personId, packaged);

      const result = await race(
        (onPause) => pauseOnceOnSelect("person", "ForUpdate", onPause),
        activate,
        approve,
      );

      expect(result).toMatchObject(bothSucceeded);
    }, 30_000);

    it("approves an imported access while the member import runs (#657-09)", async () => {
      const gitlab = gitlabId; // the import needs a system that the configuration declares
      const person = await newPerson("import");
      const owner = await newPerson("import-owner");
      await snapshotAccount(gitlab, "order-import-account");
      await newAccount(gitlab, person.personId, "order-import-account");
      const first = await newEntitlement(gitlab, "order-import-first", { mode: "off" });
      const second = await newEntitlement(gitlab, "order-import-second", {
        ownerId: owner.personId,
        mode: "off",
      });
      await snapshotGroup(gitlab, "order-import-first", ["order-import-account"]);
      await snapshotGroup(gitlab, "order-import-second", []);
      const approve = await pendingApproval(person.personId, second, owner);

      const result = await race(
        (onPause) => pauseOnceOnSelect("entitlement", "ForUpdate", onPause),
        (db) =>
          applyMemberImport(db, adminActor, [Number(first), Number(second)], {
            config,
            outbox,
            clock,
          }),
        approve,
      );

      expect(result).toMatchObject(bothSucceeded);
    }, 30_000);

    it("reconciles in enforce mode while the person is reactivated (#657-09)", async () => {
      const systemId = await newSystem("order-reactivate");
      const person = await newPerson("reactivate");
      await tdb.ownerDb
        .updateTable("person")
        .set({ status: "disabled", disabled_at: clock.now() })
        .where("id", "=", String(person.personId))
        .execute();
      await snapshotAccount(systemId, "order-reactivate-account");
      const accountId = await newAccount(systemId, person.personId, "order-reactivate-account", {
        disabled: true,
      });
      await newEntitlement(systemId, "order-reactivate-access", { mode: "enforce" });
      await openAccountDrift(systemId, accountId, {
        actualEnabled: true,
        expectedEnabled: false,
      });
      const schema = getConnectorSchema("gitlab");
      if (!schema) throw new Error("gitlab connector schema");

      const result = await race(
        (onPause) => pauseOnceOnSelect("person", "ForUpdate", onPause),
        (db) =>
          reactivatePerson(db, adminActor, person.personId, {
            connectorSchemas: { "order-reactivate": schema },
            outbox,
            clock,
          }),
        reconcileSystem(systemId),
      );

      expect(result).toMatchObject({
        waited: "waited",
        first: [{ status: "fulfilled" }],
        second: [{ status: "fulfilled", value: { status: "done" } }],
      });
    }, 30_000);

    it("retries the admin's own failed grant while a bundle activates for them (#657-09)", async () => {
      const systemId = await newSystem("order-retry");
      const admin = await newPerson("retry-admin", "admin");
      const packaged = await newEntitlement(systemId, "order-retry-packaged");
      const failed = await newEntitlement(systemId, "order-retry-failed");
      const grantId = await newGrant(admin.personId, failed, "failed");
      const { activate } = await pendingActivation(admin.personId, packaged);

      const result = await race(
        (onPause) => pauseOnceOnSelect("person", "ForUpdate", onPause),
        activate,
        (db) => retryGrant(db, admin, Number(grantId), { outbox, clock }),
      );

      expect(result).toMatchObject(bothSucceeded);
    }, 30_000);

    it("activates a bundle and approves another access for one person in 25 unpaused rounds (#657-09)", async () => {
      const systemId = await newSystem("order-rounds");
      const owner = await newPerson("rounds-owner");
      const packaged = await newEntitlement(systemId, "order-rounds-packaged");
      const other = await newEntitlement(systemId, "order-rounds-other", {
        ownerId: owner.personId,
      });
      const bundleDb = openNamedDb(tdb.appUrl, "lock-order-rounds-bundle", {
        lockTimeoutMs: 5_000,
      });
      const approveDb = openNamedDb(tdb.appUrl, "lock-order-rounds-approve", {
        lockTimeoutMs: 5_000,
      });
      const failures: unknown[] = [];
      try {
        for (let round = 0; round < 25; round += 1) {
          const person = await newPerson("rounds");
          const approve = await pendingApproval(person.personId, other, owner);
          const { activate } = await pendingActivation(person.personId, packaged);
          const results = await Promise.allSettled([activate(bundleDb), approve(approveDb)]);
          failures.push(
            ...results.flatMap((result) =>
              result.status === "rejected" ? [{ round, reason: String(result.reason) }] : [],
            ),
          );
        }
      } finally {
        await Promise.all([bundleDb.destroy(), approveDb.destroy()]);
      }

      expect(failures).toEqual([]);
    }, 120_000);

    it("makes self-unlink wait for the close of a failed grant and then refuses it (#657-10)", async () => {
      const systemId = await newSystem("order-close");
      const admin = await newPerson("close-admin", "admin");
      const access = await newEntitlement(systemId, "order-close-access");
      const grantId = await newGrant(admin.personId, access, "failed");
      await snapshotAccount(systemId, "order-close-present");
      const accountId = await newAccount(systemId, admin.personId, "order-close-missing");

      const result = await race(
        (onPause) => pauseOnceOnMutation("UpdateQueryNode", "access_grant", onPause),
        (db) => closeGrant(db, admin, Number(grantId), { outbox, clock }),
        unlinkAs(admin, accountId, admin.personId),
      );

      expect(result).toMatchObject({
        waited: "waited",
        first: [{ status: "fulfilled" }],
        second: [
          { status: "rejected", reason: { code: "forbidden", details: { reason: "own_account" } } },
        ],
      });
      expect(
        await tdb.appDb
          .selectFrom("access_grant")
          .select("status")
          .where("id", "=", grantId)
          .executeTakeFirstOrThrow(),
      ).toEqual({ status: "revoking" });
      expect(
        await tdb.appDb
          .selectFrom("external_account")
          .select("person_id")
          .where("id", "=", accountId)
          .executeTakeFirstOrThrow(),
      ).toEqual({ person_id: String(admin.personId) });
    }, 30_000);

    // A missing account with open account drift that the next reconcile run restores.
    async function restorableAccount(tag: string) {
      const systemId = await newSystem(`order-${tag}`);
      const peer = await newPerson(`${tag}-peer`, "admin");
      const person = await newPerson(tag);
      const access = await newEntitlement(systemId, `order-${tag}-access`, { mode: "enforce" });
      await snapshotAccount(systemId, `order-${tag}-present`);
      const accountId = await newAccount(systemId, person.personId, `order-${tag}-missing`);
      await newGrant(person.personId, access, "active");
      await openAccountDrift(systemId, accountId, {
        actualEnabled: false,
        expectedEnabled: true,
      });
      return {
        unlink: unlinkAs(peer, accountId, person.personId),
        reconcile: reconcileSystem(systemId),
      };
    }

    it("restores a deleted account after a concurrent peer unlink without 40P01 (#657-11)", async () => {
      const world = await restorableAccount("unlink-first");

      const result = await race(
        (onPause) => pauseOnceOnSelect("drift_event", "ForUpdate", onPause),
        world.unlink,
        world.reconcile,
      );

      expect(result).toMatchObject({
        waited: "waited",
        first: [{ status: "fulfilled" }],
        second: [{ status: "fulfilled", value: { status: "done" } }],
      });
    }, 30_000);

    it("refuses a peer unlink of the account a concurrent restore unlinks, without 40P01 (#657-11)", async () => {
      const world = await restorableAccount("restore-first");

      const result = await race(
        (onPause) => pauseOnceOnSelect("external_account", "ForUpdate", onPause),
        world.reconcile,
        world.unlink,
      );

      expect(result).toMatchObject({
        waited: "waited",
        first: [{ status: "fulfilled", value: { status: "done" } }],
        second: [
          {
            status: "rejected",
            reason: { code: "conflict", details: { reason: "account_link_not_manual" } },
          },
        ],
      });
    }, 30_000);

    const bothFulfilled = {
      first: [{ status: "fulfilled" }],
      second: [{ status: "fulfilled" }],
    } as const;

    // Every audit record holds the audit chain lock until commit, so a transaction that has written
    // one must not wait for a writer of the same person and system.
    it("imports members while an access outside the import is approved for one of them (#657-09)", async () => {
      const other = await newPerson("outside-other");
      const person = await newPerson("outside");
      const owner = await newPerson("outside-owner");
      for (const [member, externalId] of [
        [other, "order-outside-a"],
        [person, "order-outside-b"],
      ] as const) {
        await snapshotAccount(gitlabId, externalId);
        await newAccount(gitlabId, member.personId, externalId);
      }
      const imported = await newEntitlement(gitlabId, "order-outside-imported", { mode: "off" });
      const outside = await newEntitlement(gitlabId, "order-outside-access", {
        ownerId: owner.personId,
      });
      await snapshotGroup(gitlabId, "order-outside-imported", [
        "order-outside-a",
        "order-outside-b",
      ]);
      const approve = await pendingApproval(person.personId, outside, owner);

      const result = await race(
        (onPause) => pauseOnceOnMutation("InsertQueryNode", "access_grant", onPause),
        approve,
        (db) => applyMemberImport(db, adminActor, [Number(imported)], { config, outbox, clock }),
      );

      expect(result).toMatchObject(bothFulfilled);
    }, 30_000);

    it("restores one account and enables another while an access is approved for its owner (#657-09)", async () => {
      const systemId = await newSystem("order-enforce");
      const restored = await newPerson("enforce-restored");
      const person = await newPerson("enforce");
      const owner = await newPerson("enforce-owner");
      const held = await newEntitlement(systemId, "order-enforce-held", { mode: "enforce" });
      const other = await newEntitlement(systemId, "order-enforce-other", {
        ownerId: owner.personId,
      });
      await snapshotAccount(systemId, "order-enforce-present");
      await newAccount(systemId, restored.personId, "order-enforce-missing");
      await newGrant(restored.personId, held, "active");
      await snapshotAccount(systemId, "order-enforce-disabled", false);
      await newAccount(systemId, person.personId, "order-enforce-disabled");
      const approve = await pendingApproval(person.personId, other, owner);

      const result = await race(
        (onPause) => pauseOnceOnMutation("InsertQueryNode", "access_grant", onPause),
        approve,
        reconcileSystem(systemId),
      );

      expect(result).toMatchObject({
        first: [{ status: "fulfilled" }],
        second: [{ status: "fulfilled", value: { status: "done" } }],
      });
    }, 30_000);

    it("closes a failed grant that still has a source while another access is approved (#657-09)", async () => {
      const systemId = await newSystem("order-source");
      const person = await newPerson("source");
      const owner = await newPerson("source-owner");
      const closing = await newEntitlement(systemId, "order-source-closing");
      const other = await newEntitlement(systemId, "order-source-other", {
        ownerId: owner.personId,
      });
      const grantId = await newGrant(person.personId, closing, "failed");
      await addSource(grantId);
      const approve = await pendingApproval(person.personId, other, owner);

      const result = await race(
        (onPause) => pauseOnceOnMutation("InsertQueryNode", "access_grant", onPause),
        approve,
        (db) => closeGrant(db, adminActor, Number(grantId), { outbox, clock }),
      );

      expect(result).toMatchObject(bothFulfilled);
    }, 30_000);

    it("finishes self-unlink before the close of a failed grant that still has a source (#657-09)", async () => {
      const systemId = await newSystem("order-behind");
      const admin = await newPerson("behind-admin", "admin");
      const access = await newEntitlement(systemId, "order-behind-access");
      const grantId = await newGrant(admin.personId, access, "failed");
      await addSource(grantId);
      await snapshotAccount(systemId, "order-behind-present");
      const accountId = await newAccount(systemId, admin.personId, "order-behind-missing");

      const result = await race(
        (onPause) => pauseOnceOnMutation("UpdateQueryNode", "external_account", onPause),
        unlinkAs(admin, accountId, admin.personId),
        (db) => closeGrant(db, admin, Number(grantId), { outbox, clock }),
      );

      expect(result).toMatchObject(bothSucceeded);
    }, 30_000);

    // A package over two systems whose component in the second one failed, with an open request to
    // extend it: cancelling that request writes the first audit record of the revocation.
    async function failedComponentPackage(tag: string, holder: UserActor) {
      const firstSystemId = await newSystem(`order-${tag}-a`);
      const secondSystemId = await newSystem(`order-${tag}-b`);
      const working = await newEntitlement(firstSystemId, `order-${tag}-working`);
      const broken = await newEntitlement(secondSystemId, `order-${tag}-broken`);
      const { bundleId, activate } = await pendingActivation(holder.personId, working, broken);
      const { bundleGrantId } = await activate(tdb.appDb);
      const grants = await tdb.ownerDb
        .selectFrom("access_grant")
        .select(["id", "entitlement_id"])
        .where("person_id", "=", String(holder.personId))
        .execute();
      const grantOf = (entitlementId: string) => {
        const grant = grants.find((row) => row.entitlement_id === entitlementId);
        if (!grant) throw new Error("package component has no grant");
        return grant.id;
      };
      await tdb.ownerDb
        .updateTable("access_grant")
        .set({ status: "failed" })
        .where("id", "=", grantOf(broken))
        .execute();
      await tdb.ownerDb
        .deleteFrom("outbox_task")
        .where(
          "grant_id",
          "in",
          grants.map((row) => row.id),
        )
        .execute();
      const extension = await tdb.ownerDb
        .insertInto("request")
        .values({
          kind: "access",
          author_id: String(holder.personId),
          beneficiary_id: String(holder.personId),
          justification: "lock order",
          status: "pending",
          bundle_id: bundleId,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await tdb.ownerDb
        .insertInto("request_item")
        .values({
          request_id: extension.id,
          entitlement_id: working,
          kind: "extension",
          grant_id: grantOf(working),
          requested_until: new Date("2027-06-01T00:00:00.000Z"),
          status: "pending",
        })
        .execute();
      return {
        secondSystemId,
        revoke: (db: DopuskDatabase) =>
          revokeBundleGrant(
            db,
            adminActor,
            Number(bundleGrantId),
            { comment: "lock order" },
            { outbox, clock, notify },
          ),
      };
    }

    it("revokes a package with a failed component behind a concurrent self-unlink (#657-09)", async () => {
      const admin = await newPerson("package-admin", "admin");
      const world = await failedComponentPackage("package", admin);
      await snapshotAccount(world.secondSystemId, "order-package-present");
      const accountId = await newAccount(
        world.secondSystemId,
        admin.personId,
        "order-package-missing",
      );

      const result = await race(
        (onPause) => pauseOnceOnMutation("UpdateQueryNode", "external_account", onPause),
        unlinkAs(admin, accountId, admin.personId),
        world.revoke,
      );

      expect(result).toMatchObject(bothSucceeded);
    }, 30_000);

    it("offboards the holder while their package with a failed component is revoked (#657-09)", async () => {
      const holder = await newPerson("leaver");
      const world = await failedComponentPackage("leaver", holder);

      // The release waits out the waiter's deadlock check, so a cycle would abort the revocation,
      // which does not retry, rather than the offboarding, which does.
      const result = await race(
        (onPause) => pauseOnceOnSelect("access_grant", "ForUpdate", onPause),
        world.revoke,
        (db) =>
          offboardPerson(
            db,
            adminActor,
            holder.personId,
            { justification: "lock order" },
            { clock, outbox, connectorSchemas: {} },
          ),
        1_200,
      );

      expect(result).toMatchObject(bothSucceeded);
    }, 30_000);
  });

  it("refuses a manual link change on a service identity the admin owns", async () => {
    const service = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "svc.owned",
        full_name: "Owned Service",
        kind: "service",
        owner_id: String(adminId),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const otherAdmin = await tdb.ownerDb
      .insertInto("person")
      .values({ login: "other.admin", full_name: "Other Admin", email: "other@example.com" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const otherAdminActor: Actor = {
      kind: "user",
      userId: "other-admin-u",
      personId: Number(otherAdmin.id),
      login: "other.admin",
      role: "admin",
      locale: "en",
    };
    await tdb.ownerDb
      .insertInto("external_object")
      .values({
        system_id: gitlabId,
        kind: "account",
        external_id: "gl-svc-owned",
        parent_external_id: "",
        name: "svc.owned",
        attrs: JSON.stringify({ login: "svc.owned" }),
        seen_at: clock.now(),
      })
      .execute();
    const account = await tdb.ownerDb
      .insertInto("external_account")
      .values({ system_id: gitlabId, external_id: "gl-svc-owned", login: "svc.owned" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const change = (actor: Actor, kind: "link" | "unlink") =>
      changeManualAccountLink(tdb.appDb, actor, Number(account.id), Number(service.id), kind, {
        identitySystem: "keycloak",
        clock,
      });
    const holder = () =>
      tdb.appDb
        .selectFrom("external_account")
        .select("person_id")
        .where("id", "=", account.id)
        .executeTakeFirstOrThrow();
    const ownAccount = { code: "forbidden", details: { reason: "own_account" } };

    await expect(change(adminActor, "link")).rejects.toMatchObject(ownAccount);
    expect(await holder()).toEqual({ person_id: null });
    await change(otherAdminActor, "link");
    await expect(change(adminActor, "unlink")).rejects.toMatchObject(ownAccount);
    expect(await holder()).toEqual({ person_id: service.id });
    await change(otherAdminActor, "unlink");
    expect(await holder()).toEqual({ person_id: null });
  });
});
