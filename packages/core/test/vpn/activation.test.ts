import { afterAll, beforeAll, describe, expect, it, mock } from "bun:test";
import { FakeConnector } from "@dopusk/connector-kit/testing";
import { createApiBoss, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { executeSyncGrant } from "../../src/grants";
import { createOutbox, type OutboxService } from "../../src/outbox";

const clock = new ManualClock("2026-06-01T12:00:00.000Z");
const certificate = "-----BEGIN CERTIFICATE-----\nZml4dHVyZQ==\n-----END CERTIFICATE-----";
const connection = {
  agentUrl: "https://gateway.example.test",
  agentServerCertificates: certificate,
  agentClientCertificate: certificate,
  endpoints: {
    wg: {
      protocol: "wireguard",
      addressPool: "192.0.2.0/24",
      publicAddress: "vpn.example.test:51820",
      routes: ["198.51.100.0/24"],
    },
    ovpn: {
      protocol: "openvpn",
      caCertificate: certificate,
      publicAddress: "vpn.example.test:1194",
      proto: "udp",
      controlChannel: "tls-crypt",
      certLifetimeDays: 365,
      maxDevicesPerPerson: 3,
      clientOptions: [],
    },
  },
};

class Gateway extends FakeConnector {
  override describe(): ReturnType<FakeConnector["describe"]> {
    return { ...super.describe(), type: "vpn", accountDirectory: "derived" };
  }
}

describe("VPN profile on grant activation", () => {
  let db: TestDatabase;
  let boss: ReturnType<typeof createApiBoss>;
  let outbox: OutboxService;
  let systemId: string;
  let entitlementId: string;
  let openVpnEntitlementId: string;
  const gateway = new Gateway({
    groups: { wg: "WireGuard", ovpn: "OpenVPN" },
    capabilities: ["devices"],
  });

  beforeAll(async () => {
    db = await createTestDatabase();
    await migratePgBoss(db.url);
    await grantAppRolePrivileges(db.ownerDb);
    boss = createApiBoss(db.appUrl);
    await boss.start();
    outbox = createOutbox({ boss });
    ({ id: systemId } = await db.appDb
      .insertInto("target_system")
      .values({ code: "gateway", name: "Gateway", connector_type: "vpn", mark: 0 })
      .returning("id")
      .executeTakeFirstOrThrow());
    ({ id: entitlementId } = await db.appDb
      .insertInto("entitlement")
      .values({
        system_id: systemId,
        code: "wg",
        name: "WireGuard",
        external_ref: { object: "wg" },
      })
      .returning("id")
      .executeTakeFirstOrThrow());
    ({ id: openVpnEntitlementId } = await db.appDb
      .insertInto("entitlement")
      .values({
        system_id: systemId,
        code: "ovpn",
        name: "OpenVPN",
        external_ref: { object: "ovpn" },
      })
      .returning("id")
      .executeTakeFirstOrThrow());
  }, 60_000);

  afterAll(async () => {
    await boss?.stop();
    await db?.stop();
  });

  async function seed(login: string, linked = true, targetEntitlementId = entitlementId) {
    const { id: personId } = await db.appDb
      .insertInto("person")
      .values({ login, full_name: login, email: `${login}@example.test` })
      .returning("id")
      .executeTakeFirstOrThrow();
    gateway.accounts.set(login, login);
    if (linked) {
      await db.appDb
        .insertInto("external_account")
        .values({ system_id: systemId, person_id: personId, external_id: login, login })
        .execute();
    }
    const { id: grantId } = await db.appDb
      .insertInto("access_grant")
      .values({
        person_id: personId,
        entitlement_id: targetEntitlementId,
        origin: "bootstrap",
        status: "pending",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const task = await db.appDb
      .transaction()
      .execute((trx) =>
        outbox.enqueue(trx, { operation: "sync_grant", grantId, grantStatus: "pending" }),
      );
    if (task.operation !== "sync_grant") throw new Error("Expected a sync task");
    const notify = mock(async () => {});
    return {
      grantId,
      personId,
      notify,
      sync: (queue = outbox) =>
        executeSyncGrant(
          {
            db: db.appDb,
            clock,
            signal: new AbortController().signal,
            attempt: 1,
            retryCount: 0,
            retryLimit: 3,
          },
          task,
          {
            outbox: queue,
            notify,
            resolveConnector: () => gateway,
            reconcileConfig: {
              systems: [{ code: "gateway", reconcileCeiling: "enforce", connection }],
            },
          },
        ),
    };
  }

  function profileTasks(grantId: string) {
    return db.appDb
      .selectFrom("outbox_task")
      .select("status")
      .where("grant_id", "=", grantId)
      .where("operation", "=", "issue_vpn_profile")
      .execute();
  }

  it("queues the profile with activation and skips the holder's separate notification", async () => {
    const grant = await seed("auto-profile");
    expect(await grant.sync()).toMatchObject({ status: "active" });
    expect(await profileTasks(grant.grantId)).toEqual([{ status: "queued" }]);
    expect(grant.notify).not.toHaveBeenCalled();
    await grant.sync();
    expect(await profileTasks(grant.grantId)).toHaveLength(1);
  });

  it("queues an OpenVPN profile on activation and skips the holder's separate notification", async () => {
    const grant = await seed("auto-openvpn-profile", true, openVpnEntitlementId);
    expect(await grant.sync()).toMatchObject({ status: "active" });
    expect(await profileTasks(grant.grantId)).toEqual([{ status: "queued" }]);
    expect(grant.notify).not.toHaveBeenCalled();
    await grant.sync();
    expect(await profileTasks(grant.grantId)).toHaveLength(1);
  });

  it.each(["alice:engineering", "a".repeat(45)])(
    "keeps grant activation intact for OpenVPN when account %s is incompatible with CN",
    async (login) => {
      const grant = await seed(login, true, openVpnEntitlementId);
      expect(await grant.sync()).toMatchObject({ status: "active" });
      expect(await profileTasks(grant.grantId)).toEqual([{ status: "queued" }]);
    },
  );

  it("rolls back both activation and the profile job when the queue fails", async () => {
    const grant = await seed("rollback-profile");
    await expect(
      grant.sync({
        async enqueue(trx, input) {
          const task = await outbox.enqueue(trx, input);
          if (input.operation === "issue_vpn_profile") throw new Error("VPN queue unavailable");
          return task;
        },
      }),
    ).rejects.toThrow("VPN queue unavailable");
    expect(await profileTasks(grant.grantId)).toEqual([]);
    expect(
      await db.appDb
        .selectFrom("access_grant")
        .select("status")
        .where("id", "=", grant.grantId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: "pending" });
  });

  it("activates without a linked account when the VPN account is derived from the login", async () => {
    const grant = await seed("derived-profile", false);
    expect(await grant.sync()).toMatchObject({ status: "active" });
    expect(await profileTasks(grant.grantId)).toEqual([{ status: "queued" }]);
  });

  it("leaves an existing active device in place and sends the usual grant notification", async () => {
    const grant = await seed("existing-profile");
    await db.appDb
      .insertInto("vpn_device")
      .values({
        grant_id: grant.grantId,
        person_id: grant.personId,
        system_id: systemId,
        endpoint: "wg",
        protocol: "wireguard",
        name: "Previously imported device",
        origin: "imported",
        public_key: Buffer.alloc(32, 3).toString("base64"),
        address: "192.0.2.44",
      })
      .execute();
    expect(await grant.sync()).toMatchObject({ status: "active" });
    expect(await profileTasks(grant.grantId)).toEqual([]);
    expect(grant.notify).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ event: "grant.active", recipients: [Number(grant.personId)] }),
    );
  });
});
