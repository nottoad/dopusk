import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import {
  type Connector,
  type ConnectorAccount,
  ConnectorError,
  type ConnectorPerson,
  type ConnectorSchema,
  type ExternalRef,
  type GrantOptions,
} from "@dopusk/connector-kit";
import { FAKE_CONNECTOR_SCHEMA, FakeConnector } from "@dopusk/connector-kit/testing";
import { createApiBoss, createWorkerBoss, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import type { ExtensionNotifierEvent } from "../../src/extension";
import {
  closeGrant,
  executeSyncGrant,
  failSyncGrant,
  type GrantNotifierEvent,
  retryGrant,
} from "../../src/grants";
import { insertGrantDevice } from "../../src/grants/devices";
import {
  type Actor,
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  audit,
  createOutbox,
  createOutboxRegistry,
  createWorkerRunner,
  enqueueOutboxTask,
  type OutboxTaskFor,
} from "../../src/index";

const ADMIN_ACTOR: Actor = {
  kind: "user",
  userId: "core-grant-admin",
  personId: 1,
  login: "grant.admin",
  role: "admin",
  locale: "en",
};

const USER_ACTOR: Actor = {
  kind: "user",
  userId: "core-grant-user",
  personId: 2,
  login: "grant.user",
  role: "user",
  locale: "en",
};

class AccountCreatingConnector extends FakeConnector {
  override describe(): ConnectorSchema<{ object: string }> {
    return {
      ...FAKE_CONNECTOR_SCHEMA,
      type: "fake-account",
      capabilities: ["ensureAccount"],
    };
  }

  async ensureAccount(person: ConnectorPerson) {
    const extId = `ext-${person.login}`;
    this.accounts.set(extId, person.login);
    return {
      result: "changed" as const,
      account: { externalId: extId, login: person.login },
    };
  }
}

class SpyRevokeConnector extends FakeConnector {
  revokeCalls = 0;

  override async revoke(account: ConnectorAccount, ref: ExternalRef) {
    this.revokeCalls += 1;
    return super.revoke(account, ref);
  }
}

class CascadingConnector extends FakeConnector {
  override async revoke(account: ConnectorAccount, ref: ExternalRef) {
    this.memberships.get("group:tree/child")?.delete(account.externalId);
    return super.revoke(account, ref);
  }
}

describe("core grants sync, retry, and close", () => {
  let tdb: TestDatabase;
  let boss: PgBoss;
  const clock = new ManualClock("2026-08-01T10:00:00.000Z");

  let systemId: string;
  let entitlementId: string;
  let adminPersonId: string;
  let holderPersonId: string;
  let holderNoAcctPersonId: string;

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
    boss = createApiBoss(tdb.appUrl);
    boss.on("error", () => {});
    await boss.start();

    const adminRow = await tdb.ownerDb
      .insertInto("person")
      .values({ login: "grant.admin", full_name: "Grant Admin", email: "admin@example.com" })
      .returning("id")
      .executeTakeFirstOrThrow();
    adminPersonId = adminRow.id;

    const holderRow = await tdb.ownerDb
      .insertInto("person")
      .values({ login: "grant.holder", full_name: "Grant Holder", email: "holder@example.com" })
      .returning("id")
      .executeTakeFirstOrThrow();
    holderPersonId = holderRow.id;

    const noAcctRow = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "grant.noacct",
        full_name: "No Account Holder",
        email: "noacct@example.com",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    holderNoAcctPersonId = noAcctRow.id;

    const sysRow = await tdb.ownerDb
      .insertInto("target_system")
      .values({ code: "fake-sys", name: "Fake System", connector_type: "keycloak", mark: 0 })
      .returning("id")
      .executeTakeFirstOrThrow();
    systemId = sysRow.id;

    const entRow = await tdb.ownerDb
      .insertInto("entitlement")
      .values({
        system_id: systemId,
        code: "alpha-access",
        name: "Alpha Access",
        external_ref: JSON.stringify({ object: "/alpha" }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    entitlementId = entRow.id;

    await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: systemId,
        external_id: "u-1",
        login: "grant.holder",
        person_id: holderPersonId,
      })
      .execute();
  }, 60_000);

  afterAll(async () => {
    await boss.stop().catch(() => {});
    await tdb.stop();
  });

  async function seedPendingGrantWithRequest(
    personId: string,
    accessId = entitlementId,
    level?: string,
  ) {
    return tdb.appDb.transaction().execute(async (trx) => {
      const req = await trx
        .insertInto("request")
        .values({
          kind: "access",
          author_id: adminPersonId,
          beneficiary_id: personId,
          justification: "Need access",
          status: "in_progress",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const item = await trx
        .insertInto("request_item")
        .values({
          request_id: req.id,
          entitlement_id: accessId,
          level,
          kind: "grant",
          status: "approved",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const grant = await trx
        .insertInto("access_grant")
        .values({
          person_id: personId,
          entitlement_id: accessId,
          level,
          request_item_id: item.id,
          origin: "request",
          status: "pending",
          valid_from: clock.now(),
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      const task = await enqueueOutboxTask(trx, boss, {
        operation: "sync_grant",
        grantId: grant.id,
        grantStatus: "pending",
        expiresAt: grant.expires_at,
        requestedBy: adminPersonId,
      });
      return { req, item, grant, task: task as OutboxTaskFor<"sync_grant"> };
    });
  }

  async function seedDeviceGrant(endpoint: string, reconcileMode: "enforce" | "observe") {
    const entitlement = await tdb.appDb
      .insertInto("entitlement")
      .values({
        system_id: systemId,
        code: endpoint,
        name: endpoint,
        external_ref: { object: endpoint },
        reconcile_mode: reconcileMode,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const { grant, task } = await seedPendingGrantWithRequest(holderPersonId, entitlement.id);
    const device = {
      grant_id: grant.id,
      person_id: grant.person_id,
      system_id: systemId,
      endpoint,
    };
    const opts = {
      accounts: [{ externalId: "u-1", login: "grant.holder" }],
      groups: { [endpoint]: endpoint },
    };
    const connector = new FakeConnector({ ...opts, capabilities: ["devices"] });
    const ctx = {
      db: tdb.appDb,
      clock,
      signal: new AbortController().signal,
      attempt: 1,
      retryCount: 0,
      retryLimit: 3,
    };
    const deps = {
      reconcileConfig: {
        systems: [{ code: "fake-sys", reconcileCeiling: "enforce" as const }],
      },
      resolveConnector: () => connector,
      outbox: createOutbox({ boss }),
      notify: async () => {},
    };
    return { grant, task, device, opts, connector, ctx, deps };
  }

  async function seedWireGuardDevices(
    device: Awaited<ReturnType<typeof seedDeviceGrant>>["device"],
  ) {
    const publicKey = Buffer.alloc(32, 1).toString("base64");
    const address = "192.0.2.1";
    const active = await tdb.appDb
      .insertInto("vpn_device")
      .values({
        ...device,
        name: "Current",
        protocol: "wireguard",
        origin: "emailed",
        public_key: publicKey,
        address,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const previouslyRevokedAt = new Date("2026-07-28T10:00:00.000Z");
    const revoked = await tdb.appDb
      .insertInto("vpn_device")
      .values({
        ...device,
        name: "Retired",
        protocol: "wireguard",
        origin: "imported",
        public_key: Buffer.alloc(32, 2).toString("base64"),
        address: "192.0.2.2",
        revoked_at: previouslyRevokedAt,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return { active, revoked, publicKey, address, previouslyRevokedAt };
  }

  it("syncs exactly the active grant devices for a connector with the devices capability", async () => {
    const { connector, ctx, task, deps, device, opts } = await seedDeviceGrant(
      "device-sync",
      "enforce",
    );
    const { active, publicKey, address } = await seedWireGuardDevices(device);
    const apply = spyOn(connector, "grant");
    await executeSyncGrant(ctx, task, deps);
    expect(apply.mock.calls.map((call) => call[2])).toEqual([
      { devices: [{ id: active.id, protocol: "wireguard", publicKey, address }] },
    ]);

    const otherConnector = new FakeConnector(opts);
    const applyWithoutDevices = spyOn(otherConnector, "grant");
    await executeSyncGrant(ctx, task, { ...deps, resolveConnector: () => otherConnector });
    expect(applyWithoutDevices.mock.calls.map((call) => call[2])).toEqual([undefined]);

    await tdb.appDb
      .updateTable("vpn_device")
      .set({ revoked_at: clock.now() })
      .where("id", "=", active.id)
      .execute();
    apply.mockClear();
    await executeSyncGrant(ctx, task, deps);
    expect(apply.mock.calls.map((call) => call[2])).toEqual([{ devices: [] }]);
  });

  it("syncs an imported OpenVPN device using only its certificate metadata", async () => {
    const { connector, ctx, task, deps, device } = await seedDeviceGrant("openvpn", "enforce");
    const notAfter = new Date("2027-01-01T10:00:00.000Z");
    const { id } = await tdb.appDb.transaction().execute((trx) =>
      insertGrantDevice(trx, {
        ...device,
        name: "Imported",
        protocol: "openvpn",
        origin: "imported",
        cert_serial: "42",
        cert_not_after: notAfter,
        cert_issuer: "fixture-issuer",
      }),
    );
    const apply = spyOn(connector, "grant");

    await executeSyncGrant(ctx, task, deps);

    expect(apply.mock.calls.map((call) => call[2])).toStrictEqual([
      { devices: [{ id, protocol: "openvpn", certificate: { serial: "42", notAfter } }] },
    ]);
  });

  it("rejects devices whose holder, system, or endpoint differs from the grant", async () => {
    const { device } = await seedDeviceGrant("device-mismatch", "enforce");
    const { id: otherSystemId } = await tdb.ownerDb
      .insertInto("target_system")
      .values({
        code: "other-device-system",
        name: "Other system",
        connector_type: "keycloak",
        mark: 0,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const values = {
      ...device,
      name: "Unmatched device",
      protocol: "openvpn",
      origin: "browser",
      public_key: "fixture-openvpn-public-key",
    };

    for (const mismatch of [
      { person_id: holderNoAcctPersonId },
      { system_id: otherSystemId },
      { endpoint: "other-endpoint" },
    ]) {
      await expect(
        tdb.appDb
          .transaction()
          .execute((trx) => insertGrantDevice(trx, { ...values, ...mismatch })),
      ).rejects.toThrow(`VPN device does not match grant ${device.grant_id}`);
    }
    expect(
      await tdb.appDb
        .selectFrom("vpn_device")
        .select("id")
        .where("grant_id", "=", device.grant_id)
        .execute(),
    ).toEqual([]);
  });

  for (const mode of ["enforce", "observe"] as const) {
    it(`revokes grant devices atomically with the grant in ${mode} mode`, async () => {
      const { grant, task, connector, device, ctx, deps } = await seedDeviceGrant(
        `device-revoke-${mode}`,
        mode,
      );
      const { active, revoked, previouslyRevokedAt } = await seedWireGuardDevices(device);
      const now = clock.now();
      await tdb.appDb
        .updateTable("access_grant")
        .set({
          status: "revoking",
          revoke_reason: "expired",
          valid_from: previouslyRevokedAt,
          expires_at: now,
        })
        .where("id", "=", grant.id)
        .execute();
      const revoke = spyOn(connector, "revoke");
      const notificationError = new Error("Notification failed");
      await expect(
        executeSyncGrant(ctx, task, {
          ...deps,
          notify: async () => {
            throw notificationError;
          },
        }),
      ).rejects.toThrow(notificationError.message);

      expect(revoke).toHaveBeenCalledTimes(mode === "enforce" ? 1 : 0);

      const readGrant = () =>
        tdb.appDb
          .selectFrom("access_grant")
          .select(["status", "revoked_at"])
          .where("id", "=", grant.id)
          .executeTakeFirstOrThrow();
      const readDevices = () =>
        tdb.appDb
          .selectFrom("vpn_device")
          .select(["id", "revoked_at"])
          .where("grant_id", "=", grant.id)
          .orderBy("id")
          .execute();
      expect(await readGrant()).toEqual({ status: "revoking", revoked_at: null });
      expect(await readDevices()).toEqual([
        { id: active.id, revoked_at: null },
        { id: revoked.id, revoked_at: previouslyRevokedAt },
      ]);

      await executeSyncGrant(ctx, task, deps);
      expect(revoke).toHaveBeenCalledTimes(mode === "enforce" ? 2 : 0);
      expect(await readGrant()).toEqual({ status: "revoked", revoked_at: now });
      expect(await readDevices()).toEqual([
        { id: active.id, revoked_at: now },
        { id: revoked.id, revoked_at: previouslyRevokedAt },
      ]);
    });
  }

  it("uses the stored grant level instead of the catalog default when syncing membership", async () => {
    const system = await tdb.appDb
      .insertInto("target_system")
      .values({ code: "leveled-system", name: "Leveled System", connector_type: "gitlab", mark: 0 })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.appDb
      .insertInto("external_account")
      .values({ system_id: system.id, external_id: "u-1", person_id: holderPersonId })
      .execute();
    const access = await tdb.appDb
      .insertInto("entitlement")
      .values({
        system_id: system.id,
        code: "leveled-access",
        name: "Leveled Access",
        external_ref: { object: "group:leveled", level: "developer", maxLevel: "developer" },
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const { task } = await seedPendingGrantWithRequest(holderPersonId, access.id, "reporter");
    const levels: unknown[] = [];
    class LevelRecordingConnector extends FakeConnector {
      override async grant(account: ConnectorAccount, ref: ExternalRef, options?: GrantOptions) {
        levels.push(options?.level ?? ("level" in ref ? ref.level : undefined));
        return super.grant(account, ref, options);
      }
    }
    const connector = new LevelRecordingConnector({
      accounts: [{ externalId: "u-1", login: "grant.holder" }],
      groups: { "group:leveled": "Leveled" },
    });

    await executeSyncGrant(
      {
        db: tdb.appDb,
        clock,
        signal: new AbortController().signal,
        attempt: 1,
        retryCount: 0,
        retryLimit: 3,
      },
      task,
      {
        reconcileConfig: { systems: [] },
        resolveConnector: () => connector,
        outbox: createOutbox({ boss }),
        notify: async () => {},
      },
    );

    expect(levels).toEqual(["reporter"]);
  });

  it("throws permanent account_missing when account is missing and connector cannot create accounts, and enqueues ensure_account + retryable when it can", async () => {
    const { grant, task } = await seedPendingGrantWithRequest(holderNoAcctPersonId);
    const outbox = createOutbox({ boss });
    const notifications: (GrantNotifierEvent | ExtensionNotifierEvent)[] = [];
    const ctx = {
      db: tdb.appDb,
      clock,
      signal: new AbortController().signal,
      attempt: 1,
      retryCount: 0,
      retryLimit: 3,
    };

    const fakeNoAcct = new FakeConnector({ groups: { "/alpha": "Alpha" } });
    await expect(
      executeSyncGrant(ctx, task, {
        reconcileConfig: { systems: [] },
        resolveConnector: () => fakeNoAcct,
        outbox,
        notify: async (_trx, event) => {
          notifications.push(event);
        },
      }),
    ).rejects.toMatchObject({ kind: "permanent", code: "account_missing" });

    const ensureBefore = await tdb.appDb
      .selectFrom("outbox_task")
      .select("id")
      .where("operation", "=", "ensure_account")
      .where("person_id", "=", holderNoAcctPersonId)
      .execute();
    expect(ensureBefore).toHaveLength(0);

    const creatorConnector: Connector = new AccountCreatingConnector({
      groups: { "/alpha": "Alpha" },
    });
    await expect(
      executeSyncGrant(ctx, task, {
        reconcileConfig: { systems: [] },
        resolveConnector: () => creatorConnector,
        outbox,
        notify: async (_trx, event) => {
          notifications.push(event);
        },
      }),
    ).rejects.toMatchObject({ kind: "retryable", code: "account_missing" });

    // Committed in its own transaction even though sync_grant rolled back.
    const ensureAfter = await tdb.appDb
      .selectFrom("outbox_task")
      .select(["id", "operation", "person_id", "system_id", "status"])
      .where("operation", "=", "ensure_account")
      .where("person_id", "=", holderNoAcctPersonId)
      .where("system_id", "=", systemId)
      .execute();
    expect(ensureAfter).toHaveLength(1);
    expect(ensureAfter[0]?.status).toBe("queued");

    // Clean up pending grant so subsequent tests can insert for holderNoAcctPersonId.
    await tdb.appDb
      .transaction()
      .execute((trx) =>
        failSyncGrant(
          trx,
          task,
          { kind: "permanent", message: "no account", code: "account_missing" },
          { notify: async () => {} },
          { clock },
        ),
      );
    const failedGrant = await tdb.appDb
      .selectFrom("access_grant")
      .select("status")
      .where("id", "=", grant.id)
      .executeTakeFirstOrThrow();
    expect(failedGrant.status).toBe("failed");
  });

  it("moves a revoking grant without an external account straight to revoked without calling connector.revoke", async () => {
    const spyConnector = new SpyRevokeConnector({
      groups: { "/alpha": "Alpha" },
    });
    const notifications: (GrantNotifierEvent | ExtensionNotifierEvent)[] = [];
    const { grant, task } = await tdb.appDb.transaction().execute(async (trx) => {
      const created = await trx
        .insertInto("access_grant")
        .values({
          person_id: holderNoAcctPersonId,
          entitlement_id: entitlementId,
          origin: "import",
          status: "revoking",
          revoke_reason: "manual",
          valid_from: clock.now(),
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      const enqueued = await enqueueOutboxTask(trx, boss, {
        operation: "sync_grant",
        grantId: created.id,
        grantStatus: "revoking",
        expiresAt: created.expires_at,
      });
      return { grant: created, task: enqueued as OutboxTaskFor<"sync_grant"> };
    });

    const outcome = await executeSyncGrant(
      {
        db: tdb.appDb,
        clock,
        signal: new AbortController().signal,
        attempt: 1,
        retryCount: 0,
        retryLimit: 3,
      },
      task,
      {
        reconcileConfig: { systems: [] },
        resolveConnector: () => spyConnector,
        outbox: createOutbox({ boss }),
        notify: async (_trx, event) => {
          notifications.push(event);
        },
      },
    );

    expect(outcome).toEqual({ status: "revoked", result: "already" });
    expect(spyConnector.revokeCalls).toBe(0);

    const updated = await tdb.appDb
      .selectFrom("access_grant")
      .select(["status", "revoked_at", "revoke_reason"])
      .where("id", "=", grant.id)
      .executeTakeFirstOrThrow();
    expect(updated.status).toBe("revoked");
    expect(updated.revoked_at).not.toBeNull();
    expect(updated.revoke_reason).toBe("manual");
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.event).toBe("grant.revoked");
  });

  it("treats revoked and failed grants as no-ops in sync_grant and resolves open missing drift on active verification", async () => {
    const outbox = createOutbox({ boss });
    const fake = new FakeConnector({
      accounts: [{ externalId: "u-1", login: "grant.holder" }],
      groups: { "/alpha": "Alpha" },
    });

    const { activeGrant, activeTask, driftId } = await tdb.appDb
      .transaction()
      .execute(async (trx) => {
        const g = await trx
          .insertInto("access_grant")
          .values({
            person_id: holderPersonId,
            entitlement_id: entitlementId,
            origin: "import",
            status: "active",
            valid_from: clock.now(),
          })
          .returningAll()
          .executeTakeFirstOrThrow();
        const run = await trx
          .insertInto("reconcile_run")
          .values({ system_id: systemId, ceiling: "enforce", status: "done" })
          .returning("id")
          .executeTakeFirstOrThrow();
        const drift = await trx
          .insertInto("drift_event")
          .values({
            run_id: run.id,
            entitlement_id: entitlementId,
            kind: "missing",
            grant_id: g.id,
            last_error: "group_missing",
          })
          .returning("id")
          .executeTakeFirstOrThrow();
        const t = await enqueueOutboxTask(trx, boss, {
          operation: "sync_grant",
          grantId: g.id,
          grantStatus: "active",
          expiresAt: g.expires_at,
        });
        return {
          activeGrant: g,
          activeTask: t as OutboxTaskFor<"sync_grant">,
          driftId: drift.id,
        };
      });

    const res = await executeSyncGrant(
      {
        db: tdb.appDb,
        clock,
        signal: new AbortController().signal,
        attempt: 1,
        retryCount: 0,
        retryLimit: 3,
      },
      activeTask,
      {
        reconcileConfig: { systems: [] },
        resolveConnector: () => fake,
        outbox,
        notify: async () => {},
      },
    );
    expect(res).toEqual({ status: "active", result: "changed" });
    expect(fake.memberships.get("/alpha")?.has("u-1")).toBe(true);

    const driftRow = await tdb.appDb
      .selectFrom("drift_event")
      .select(["resolved_at", "resolution", "last_error"])
      .where("id", "=", driftId)
      .executeTakeFirstOrThrow();
    expect(driftRow.resolved_at).not.toBeNull();
    expect(driftRow.resolution).toBe("enforced");
    expect(driftRow.last_error).toBeNull();

    // Retry/close reject non-admin and invalid statuses; failed grant -> retry -> pending -> close -> revoking -> noop on failed/revoked.
    await expect(
      retryGrant(tdb.appDb, USER_ACTOR, Number(activeGrant.id), { outbox }),
    ).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(
      retryGrant(tdb.appDb, ADMIN_ACTOR, Number(activeGrant.id), { outbox }),
    ).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(
      closeGrant(tdb.appDb, ADMIN_ACTOR, Number(activeGrant.id), { outbox }),
    ).rejects.toMatchObject({
      code: "conflict",
    });

    // Clean up active grant into failed state to test noop and retry/close transitions.
    await tdb.appDb
      .updateTable("access_grant")
      .set({ status: "failed" })
      .where("id", "=", activeGrant.id)
      .execute();

    const noopFailed = await executeSyncGrant(
      {
        db: tdb.appDb,
        clock,
        signal: new AbortController().signal,
        attempt: 1,
        retryCount: 0,
        retryLimit: 3,
      },
      activeTask,
      {
        reconcileConfig: { systems: [] },
        resolveConnector: () => {
          throw new ConnectorError("permanent", "unknown", "Should not be called");
        },
        outbox,
        notify: async () => {},
      },
    );
    expect(noopFailed).toEqual({ status: "failed", result: "noop" });

    const closeRes = await closeGrant(tdb.appDb, ADMIN_ACTOR, Number(activeGrant.id), { outbox });
    expect(closeRes.taskId).toBeGreaterThan(0);

    const revokingGrant = await tdb.appDb
      .selectFrom("access_grant")
      .select(["status", "revoke_reason"])
      .where("id", "=", activeGrant.id)
      .executeTakeFirstOrThrow();
    expect(revokingGrant.status).toBe("revoking");
    expect(revokingGrant.revoke_reason).toBe("manual");

    const auditCountBefore = await tdb.appDb
      .selectFrom("audit_event")
      .select("id")
      .where("action", "=", AUDIT_ACTION.GRANT_REVOKED)
      .where("object_id", "=", activeGrant.id)
      .execute();
    expect(auditCountBefore).toHaveLength(0);

    // closeGrant must record a grant.closed audit event with admin actor in the same transaction.
    const closeAudits = await tdb.appDb
      .selectFrom("audit_event")
      .select(["action", "actor_id", "details"])
      .where("object_type", "=", "access_grant")
      .where("object_id", "=", activeGrant.id)
      .where("action", "=", AUDIT_ACTION.GRANT_CLOSED)
      .execute();
    expect(closeAudits).toHaveLength(1);
    expect(closeAudits[0]?.actor_id).toBe(String(ADMIN_ACTOR.personId));

    // retryGrant must record a grant.retried audit event with admin actor in the same transaction.
    await retryGrant(tdb.appDb, ADMIN_ACTOR, Number(activeGrant.id), { outbox });
    const retryAudits = await tdb.appDb
      .selectFrom("audit_event")
      .select(["action", "actor_id", "details"])
      .where("object_type", "=", "access_grant")
      .where("object_id", "=", activeGrant.id)
      .where("action", "=", AUDIT_ACTION.GRANT_RETRIED)
      .execute();
    expect(retryAudits).toHaveLength(1);
    expect(retryAudits[0]?.actor_id).toBe(String(ADMIN_ACTOR.personId));
  });

  it("does not create a second grant.granted audit event on redelivery or concurrent execution of sync_grant", async () => {
    await tdb.appDb
      .updateTable("access_grant")
      .set({ status: "revoked", revoked_at: clock.now(), revoke_reason: "manual" })
      .where("person_id", "=", holderPersonId)
      .where("entitlement_id", "=", entitlementId)
      .where("status", "in", ["pending", "active", "revoking"])
      .execute();

    const { grant, task } = await seedPendingGrantWithRequest(holderPersonId);
    const outbox = createOutbox({ boss });
    const fake = new FakeConnector({
      accounts: [{ externalId: "u-1", login: "grant.holder" }],
      groups: { "/alpha": "Alpha" },
    });
    const ctx = {
      db: tdb.appDb,
      clock,
      signal: new AbortController().signal,
      attempt: 1,
      retryCount: 0,
      retryLimit: 3,
    };

    const first = await executeSyncGrant(ctx, task, {
      reconcileConfig: { systems: [] },
      resolveConnector: () => fake,
      outbox,
      notify: async () => {},
    });
    expect(first).toEqual({ status: "active", result: "changed" });

    // Redelivery of the same task before outbox marks it done must not create a second grant.granted event.
    const second = await executeSyncGrant(ctx, task, {
      reconcileConfig: { systems: [] },
      resolveConnector: () => fake,
      outbox,
      notify: async () => {},
    });
    expect(second).toEqual({ status: "active", result: "already" });

    const grantedAudits = await tdb.appDb
      .selectFrom("audit_event")
      .select("id")
      .where("object_type", "=", "access_grant")
      .where("object_id", "=", grant.id)
      .where("action", "=", AUDIT_ACTION.GRANT_ACTIVATED)
      .execute();
    expect(grantedAudits).toHaveLength(1);
  });

  it("serializes concurrent grant and early revoke under FOR UPDATE so revoked membership does not stay granted", async () => {
    await tdb.appDb
      .updateTable("access_grant")
      .set({ status: "revoked", revoked_at: clock.now(), revoke_reason: "manual" })
      .where("person_id", "=", holderPersonId)
      .where("entitlement_id", "=", entitlementId)
      .where("status", "in", ["pending", "active", "revoking"])
      .execute();

    const { grant, task } = await seedPendingGrantWithRequest(holderPersonId);
    const outbox = createOutbox({ boss });

    let signalGrantStarted!: () => void;
    const grantStarted = new Promise<void>((resolve) => {
      signalGrantStarted = resolve;
    });
    let releaseGrant!: () => void;
    const grantGate = new Promise<void>((resolve) => {
      releaseGrant = resolve;
    });

    class DelayedGrantConnector extends FakeConnector {
      override async grant(
        account: ConnectorAccount,
        ref: ExternalRef,
        options?: { expiresAt?: Date },
      ) {
        signalGrantStarted();
        await grantGate;
        return super.grant(account, ref, options);
      }
    }

    const connector = new DelayedGrantConnector({
      accounts: [{ externalId: "u-1", login: "grant.holder" }],
      groups: { "/alpha": "Alpha" },
    });

    const syncPromise = executeSyncGrant(
      {
        db: tdb.appDb,
        clock,
        signal: new AbortController().signal,
        attempt: 1,
        retryCount: 0,
        retryLimit: 3,
      },
      task,
      {
        reconcileConfig: { systems: [] },
        resolveConnector: () => connector,
        outbox,
        notify: async () => {},
      },
    );

    await grantStarted;

    // Start concurrent transaction moving the grant to revoking while connector.grant is running.
    const revokeTxPromise = tdb.appDb.transaction().execute(async (trx) => {
      await trx
        .selectFrom("access_grant")
        .select("id")
        .where("id", "=", grant.id)
        .forUpdate()
        .executeTakeFirstOrThrow();
      await trx
        .updateTable("access_grant")
        .set({ status: "revoking", revoke_reason: "manual" })
        .where("id", "=", grant.id)
        .execute();
      return outbox.enqueue(trx, {
        operation: "sync_grant",
        grantId: grant.id,
        grantStatus: "revoking",
        expiresAt: grant.expires_at,
        requestedBy: adminPersonId,
      });
    });

    await Bun.sleep(50);
    releaseGrant();

    const [, revokeTask] = await Promise.all([syncPromise, revokeTxPromise]);

    const afterBoth = await tdb.appDb
      .selectFrom("access_grant")
      .select("status")
      .where("id", "=", grant.id)
      .executeTakeFirstOrThrow();
    expect(afterBoth.status).toBe("revoking");

    await executeSyncGrant(
      {
        db: tdb.appDb,
        clock,
        signal: new AbortController().signal,
        attempt: 1,
        retryCount: 0,
        retryLimit: 3,
      },
      revokeTask as OutboxTaskFor<"sync_grant">,
      {
        reconcileConfig: { systems: [] },
        resolveConnector: () => connector,
        outbox,
        notify: async () => {},
      },
    );

    const finalGrant = await tdb.appDb
      .selectFrom("access_grant")
      .select("status")
      .where("id", "=", grant.id)
      .executeTakeFirstOrThrow();
    expect(finalGrant.status).toBe("revoked");
    expect(connector.memberships.get("/alpha")?.has("u-1") ?? false).toBe(false);
  });

  it("ignores stale outbox failure callbacks when a newer sync_grant task exists for the grant", async () => {
    await tdb.appDb
      .updateTable("access_grant")
      .set({ status: "revoked", revoked_at: clock.now(), revoke_reason: "manual" })
      .where("person_id", "=", holderPersonId)
      .where("entitlement_id", "=", entitlementId)
      .where("status", "in", ["pending", "active", "revoking"])
      .execute();

    const { grant, task: oldPendingTask } = await seedPendingGrantWithRequest(holderPersonId);
    const outbox = createOutbox({ boss });

    // Early revoke moves grant to revoking and enqueues a newer sync_grant task.
    await tdb.appDb.transaction().execute(async (trx) => {
      await trx
        .updateTable("access_grant")
        .set({ status: "revoking", revoke_reason: "manual" })
        .where("id", "=", grant.id)
        .execute();
      await outbox.enqueue(trx, {
        operation: "sync_grant",
        grantId: grant.id,
        grantStatus: "revoking",
        expiresAt: grant.expires_at,
        requestedBy: adminPersonId,
      });
    });

    const notifications: GrantNotifierEvent[] = [];
    await tdb.appDb.transaction().execute((trx) =>
      failSyncGrant(
        trx,
        oldPendingTask,
        { kind: "retryable", message: "Old pending attempt failed", code: "system_unavailable" },
        {
          notify: async (_t, event) => {
            notifications.push(event);
          },
        },
        { clock },
      ),
    );

    expect(notifications).toHaveLength(0);
    const failedAudits = await tdb.appDb
      .selectFrom("audit_event")
      .select("id")
      .where("object_type", "=", "access_grant")
      .where("object_id", "=", grant.id)
      .where("action", "=", AUDIT_ACTION.GRANT_FAILED)
      .execute();
    expect(failedAudits).toHaveLength(0);
  });

  it("does not emit stdout audit logs when an outbox onFailure transaction rolls back", async () => {
    await tdb.appDb
      .updateTable("access_grant")
      .set({ status: "revoked", revoked_at: clock.now(), revoke_reason: "manual" })
      .where("person_id", "=", holderPersonId)
      .where("entitlement_id", "=", entitlementId)
      .where("status", "in", ["pending", "active", "revoking"])
      .execute();

    const { grant, task } = await seedPendingGrantWithRequest(holderPersonId);
    const loggedEvents: Array<{ message: string; details: unknown }> = [];
    let attemptCount = 0;

    const registry = createOutboxRegistry().register("sync_grant", {
      execute: async () => {
        throw new Error("boom");
      },
      onFailure: async (trx) => {
        attemptCount += 1;
        await audit(
          trx,
          { kind: "system", login: "system" },
          {
            action: AUDIT_ACTION.GRANT_FAILED,
            objectType: AUDIT_OBJECT_TYPE.ACCESS_GRANT,
            objectId: Number(grant.id),
            details: { reason: "unknown" },
          },
          { clock },
        );
        throw new Error("simulated onFailure rollback");
      },
    });

    const runnerBoss = createWorkerBoss(tdb.appUrl);
    runnerBoss.on("error", () => {});
    const runner = createWorkerRunner({
      db: tdb.appDb,
      boss: runnerBoss,
      clock,
      registry,
      pollingIntervalSeconds: 0.5,
      logger: {
        info: (message, details) => {
          loggedEvents.push({ message, details });
        },
        error: () => {},
      },
    });

    await tdb.appDb
      .updateTable("outbox_task")
      .set({
        status: "failed",
        last_error: `[outbox failure handler pending] ${JSON.stringify({ kind: "permanent", message: "boom", code: "unknown" })}`,
      })
      .where("id", "=", task.id)
      .execute();

    await runner.start();
    try {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && attemptCount === 0) {
        await Bun.sleep(50);
      }
      await Bun.sleep(150);
    } finally {
      await runner.stop();
      await runnerBoss.stop().catch(() => {});
    }

    expect(attemptCount).toBeGreaterThanOrEqual(1);
    expect(loggedEvents.filter((entry) => entry.message === "audit.event")).toHaveLength(0);
  });
  it("restores separately granted GitLab memberships after a cascading revoke", async () => {
    const db = tdb.appDb;
    const system = await db
      .insertInto("target_system")
      .values({ code: "grant-gitlab", name: "GitLab", connector_type: "gitlab", mark: 0 })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("external_account")
      .values({
        system_id: system.id,
        external_id: "1",
        person_id: holderPersonId,
      })
      .execute();
    const seed = async (
      path: string,
      status: "active" | "revoking",
      expiresAt: Date | null = null,
    ) => {
      const entitlement = await db
        .insertInto("entitlement")
        .values({
          system_id: system.id,
          code: path.replaceAll(/[/:]/g, "-"),
          name: path,
          external_ref: JSON.stringify({ object: path, level: "developer" }),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      return db
        .insertInto("access_grant")
        .values({
          person_id: holderPersonId,
          entitlement_id: entitlement.id,
          origin: "import",
          status,
          valid_from: new Date(clock.now().getTime() - 1),
          expires_at: expiresAt,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
    };
    const parent = await seed("group:tree", "revoking");
    const child = await seed("group:tree/child", "active");
    await seed("project:tree/expired", "active", clock.now());
    await seed("group:tree-other/child", "active");
    const connector = new CascadingConnector({
      accounts: [{ externalId: "1" }],
      groups: { "group:tree": "Tree", "group:tree/child": "Child" },
      members: { "group:tree": ["1"], "group:tree/child": ["1"] },
    });
    const outbox = createOutbox({ boss });
    const task = await db.transaction().execute((trx) =>
      outbox.enqueue(trx, {
        operation: "sync_grant",
        grantId: parent.id,
        grantStatus: "revoking",
      }),
    );
    const ctx = {
      db,
      clock,
      signal: new AbortController().signal,
      attempt: 1,
      retryCount: 0,
      retryLimit: 3,
    };
    const deps = {
      resolveConnector: () => connector,
      outbox,
      reconcileConfig: { systems: [] },
      notify: async () => {},
    };
    expect(await executeSyncGrant(ctx, task as OutboxTaskFor<"sync_grant">, deps)).toEqual({
      status: "revoked",
      result: "changed",
    });
    expect(connector.memberships.get("group:tree/child")?.has("1")).toBe(false);
    const jobs = await db
      .selectFrom("outbox_task")
      .innerJoin("access_grant", "access_grant.id", "outbox_task.grant_id")
      .innerJoin("entitlement", "entitlement.id", "access_grant.entitlement_id")
      .select(["outbox_task.id", "outbox_task.grant_id", "outbox_task.idempotency_key"])
      .where("entitlement.system_id", "=", system.id)
      .where("outbox_task.grant_id", "!=", parent.id)
      .execute();
    expect(jobs.map((job) => job.grant_id)).toEqual([child.id]);
    const job = jobs[0];
    if (!job) throw new Error("Missing descendant sync");
    await executeSyncGrant(
      ctx,
      {
        ...task,
        id: job.id,
        grantId: child.id,
        idempotencyKey: job.idempotency_key,
      } as OutboxTaskFor<"sync_grant">,
      deps,
    );
    expect(connector.memberships.get("group:tree")?.has("1")).toBe(false);
    expect(connector.memberships.get("group:tree/child")?.has("1")).toBe(true);
  });

  it("emails the holder and the request author about an active grant, and the holder about a revoked one", async () => {
    const holder = await tdb.ownerDb
      .insertInto("person")
      .values({ login: "grant.mail", full_name: "Mail Holder", email: "mail.holder@example.com" })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: systemId,
        external_id: "u-mail",
        login: "grant.mail",
        person_id: holder.id,
      })
      .execute();
    const connector = new FakeConnector({
      accounts: [{ externalId: "u-mail", login: "grant.mail" }],
      groups: { "/alpha": "Alpha" },
    });
    const notifications: (GrantNotifierEvent | ExtensionNotifierEvent)[] = [];
    const ctx = {
      db: tdb.appDb,
      clock,
      signal: new AbortController().signal,
      attempt: 1,
      retryCount: 0,
      retryLimit: 3,
    };
    const deps = {
      reconcileConfig: { systems: [] },
      resolveConnector: () => connector,
      outbox: createOutbox({ boss }),
      notify: async (_trx: unknown, event: GrantNotifierEvent | ExtensionNotifierEvent) => {
        notifications.push(event);
      },
    };

    const { grant, task } = await seedPendingGrantWithRequest(holder.id);
    await executeSyncGrant(ctx, task, deps);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({
      event: "grant.active",
      recipients: [Number(holder.id), Number(adminPersonId)],
    });

    const revoke = await tdb.appDb.transaction().execute(async (trx) => {
      await trx
        .updateTable("access_grant")
        .set({ status: "revoking", revoke_reason: "manual" })
        .where("id", "=", grant.id)
        .execute();
      return (await enqueueOutboxTask(trx, boss, {
        operation: "sync_grant",
        grantId: grant.id,
        grantStatus: "revoking",
        expiresAt: grant.expires_at,
      })) as OutboxTaskFor<"sync_grant">;
    });
    await executeSyncGrant(ctx, revoke, deps);
    expect(notifications).toHaveLength(2);
    expect(notifications[1]).toMatchObject({
      event: "grant.revoked",
      recipients: [Number(holder.id)],
    });
  });
});
