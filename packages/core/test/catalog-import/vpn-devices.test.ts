import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import type { GrantOptions } from "@dopusk/connector-kit";
import { FakeConnector } from "@dopusk/connector-kit/testing";
import type { ImportMemberOrphan } from "@dopusk/contract";
import {
  createApiBoss,
  type DopuskDatabase,
  grantAppRolePrivileges,
  migratePgBoss,
  syncTargetSystems,
} from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import {
  type Actor,
  applyMemberImport,
  applySystemSnapshot,
  createOutbox,
  decideRequestItemWithExtension,
  executeSyncGrant,
  issueVpnProfile,
  type OutboxService,
  type OutboxTaskFor,
  previewMemberImport,
  requestExtension,
  requestVpnProfile,
  type UserActor,
} from "../../src/index";

const DAY_MS = 24 * 60 * 60 * 1000;
const clock = new ManualClock("2026-10-01T10:00:00.000Z");

const FIXTURE_CERT = "-----BEGIN CERTIFICATE-----\nZml4dHVyZQ==\n-----END CERTIFICATE-----";
const LEGACY_ISSUER = "a".repeat(64);
const NEW_CA_ISSUER = "b".repeat(64);

const TEST_YAML = `
app:
  baseUrl: https://dopusk.example.test
auth:
  providers:
    - id: keycloak
      name: Keycloak
      type: oidc
      issuer: https://idp.example.test/realms/main
      clientId: dopusk-web
      clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET
  identitySystem: keycloak
systems:
  - code: keycloak
    name: Keycloak
    type: keycloak
    connection:
      baseUrl: https://idp.example.test
      realm: main
  - code: gateway
    name: VPN Gateway
    type: vpn
    reconcileCeiling: enforce
    connection:
      agentUrl: https://gateway.example.test
      agentServerCertificates: |
        -----BEGIN CERTIFICATE-----
        Zml4dHVyZQ==
        -----END CERTIFICATE-----
      agentClientCertificate: |
        -----BEGIN CERTIFICATE-----
        Zml4dHVyZQ==
        -----END CERTIFICATE-----
      endpoints:
        ovpn:
          protocol: openvpn
          caCertificate: |
            -----BEGIN CERTIFICATE-----
            Zml4dHVyZQ==
            -----END CERTIFICATE-----
          publicAddress: vpn.example.test:1194
          proto: udp
          controlChannel: tls-crypt
          certLifetimeDays: 365
          maxDevicesPerPerson: 5
          clientOptions: []
        wg:
          protocol: wireguard
          addressPool: 192.0.2.0/24
          publicAddress: vpn.example.test:51820
          routes:
            - 198.51.100.0/24
          maxDevicesPerPerson: 5
        awg:
          protocol: amneziawg
          addressPool: 198.51.100.0/24
          publicAddress: vpn.example.test:51821
          routes:
            - 203.0.113.0/24
          maxDevicesPerPerson: 5
`;

class VpnGatewayConnector extends FakeConnector {
  readonly sentDeviceSets: Array<NonNullable<GrantOptions["devices"]>> = [];
  readonly installedSerials = new Set<string>();
  readonly revokedSerials = new Set<string>();

  override describe(): ReturnType<FakeConnector["describe"]> {
    return { ...super.describe(), type: "vpn", accountDirectory: "derived" };
  }

  override async grant(
    account: Parameters<FakeConnector["grant"]>[0],
    ref: Parameters<FakeConnector["grant"]>[1],
    options?: GrantOptions,
  ) {
    const devices = options?.devices ?? [];
    this.sentDeviceSets.push(devices);
    if (ref.object === "ovpn") {
      const next = new Set(
        devices.flatMap((device) =>
          device.protocol === "openvpn" && device.certificate ? [device.certificate.serial] : [],
        ),
      );
      for (const serial of this.installedSerials) {
        if (!next.has(serial)) {
          this.revokedSerials.add(serial);
        }
      }
      this.installedSerials.clear();
      for (const serial of next) {
        this.installedSerials.add(serial);
      }
    }
    return super.grant(account, ref, options);
  }
}

describe("VPN member import device adoption", () => {
  let tdb: TestDatabase;
  let db: DopuskDatabase;
  let boss: ReturnType<typeof createApiBoss>;
  let outbox: OutboxService;
  let config: AppConfig;
  let gatewaySystemId: string;
  let ovpnId: number;
  let wgId: number;
  let awgId: number;
  let adminActor: UserActor;
  let ownerActor: UserActor;

  const insertPerson = (login: string, email: string) =>
    db
      .insertInto("person")
      .values({ login, full_name: login, email, kind: "employee", status: "active" })
      .returning("id")
      .executeTakeFirstOrThrow();

  const insertVpnAccess = async (code: string, endpoint: "ovpn" | "wg" | "awg") => {
    const row = await db
      .insertInto("entitlement")
      .values({
        system_id: gatewaySystemId,
        code,
        name: code,
        external_ref: JSON.stringify({ object: endpoint }),
        reconcile_mode: "off",
        term_policy: "fixed",
        default_term_days: 10,
        max_term_days: 90,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("entitlement_owner")
      .values({ entitlement_id: row.id, person_id: String(ownerActor.personId) })
      .execute();
    return Number(row.id);
  };

  beforeAll(async () => {
    tdb = await createTestDatabase();
    db = tdb.appDb;
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
    boss = createApiBoss(tdb.appUrl);
    await boss.start();
    outbox = createOutbox({ boss });
    config = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.test",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        DOPUSK_AUTH_SECRET: "vpn-devices-import-session-secret-32-bytes",
        DOPUSK_OIDC_CLIENT_SECRET: "vpn-devices-import-oidc-secret-value",
      },
      { profile: "api", yaml: TEST_YAML },
    );
    await syncTargetSystems(db, config.systems);
    gatewaySystemId = (
      await db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "gateway")
        .executeTakeFirstOrThrow()
    ).id;
    const adminPerson = await insertPerson("vpn.admin", "vpn.admin@example.com");
    const ownerPerson = await insertPerson("vpn.owner", "vpn.owner@example.com");
    adminActor = {
      kind: "user",
      userId: "vpn-import-admin",
      personId: Number(adminPerson.id),
      login: "vpn.admin",
      role: "admin",
      locale: "en",
    };
    ownerActor = {
      kind: "user",
      userId: "vpn-import-owner",
      personId: Number(ownerPerson.id),
      login: "vpn.owner",
      role: "user",
      locale: "en",
    };
    ovpnId = await insertVpnAccess("vpn-ovpn-import", "ovpn");
    wgId = await insertVpnAccess("vpn-wg-import", "wg");
    awgId = await insertVpnAccess("vpn-awg-import", "awg");
  }, 60_000);

  afterAll(async () => {
    await boss?.stop();
    await tdb?.stop();
  });

  it("imports OpenVPN, WireGuard, and AmneziaWG devices in the same transaction as the grant", async () => {
    const alice = await insertPerson("alice", "alice@example.com");

    const wgKey = Buffer.alloc(32, 7).toString("base64");
    const awgKey = Buffer.alloc(32, 8).toString("base64");
    const notAfterA = "2030-01-02T03:04:05.000Z";
    const notAfterB = "2030-06-01T00:00:00.000Z";

    await applySystemSnapshot(db, {
      systemId: gatewaySystemId,
      systemCode: "gateway",
      identitySystemCode: "keycloak",
      objects: [
        {
          kind: "group",
          externalId: "ovpn",
          name: "ovpn",
          attrs: {
            protocol: "openvpn",
            mode: "readOnly",
            server: { serverCa: FIXTURE_CERT },
            health: { revocationDir: "ok", management: "ok" },
          },
        },
        {
          kind: "group",
          externalId: "wg",
          name: "wg",
          attrs: {
            protocol: "wireguard",
            mode: "readOnly",
            server: { publicKey: Buffer.alloc(32, 9).toString("base64"), listenPort: 51820 },
            health: { interface: "ok" },
          },
        },
        {
          kind: "group",
          externalId: "awg",
          name: "awg",
          attrs: {
            protocol: "amneziawg",
            mode: "readOnly",
            server: { publicKey: Buffer.alloc(32, 10).toString("base64"), listenPort: 51821 },
            health: { interface: "ok" },
          },
        },
      ],
      membersByGroup: new Map([
        [
          "ovpn",
          [
            {
              account: { externalId: "alice", login: "alice" },
              attrs: {
                devices: [
                  {
                    serial: "00AF",
                    commonName: "alice.laptop",
                    notAfter: notAfterA,
                    issuer: LEGACY_ISSUER,
                  },
                  {
                    serial: "b0",
                    commonName: "alice.phone",
                    notAfter: notAfterB,
                    issuer: LEGACY_ISSUER,
                  },
                ],
              },
            },
            {
              account: { externalId: "unmanaged b9" },
              attrs: {
                unmanaged: true,
                devices: [
                  {
                    serial: "b9",
                    commonName: "legacy.orphan",
                    notAfter: notAfterA,
                    issuer: LEGACY_ISSUER,
                  },
                ],
              },
            },
          ],
        ],
        [
          "wg",
          [
            {
              account: { externalId: "alice", login: "alice" },
              attrs: {
                devices: [{ publicKey: wgKey, address: "192.0.2.10", hasPsk: true }],
              },
            },
          ],
        ],
        [
          "awg",
          [
            {
              account: { externalId: "alice", login: "alice" },
              attrs: {
                devices: [{ publicKey: awgKey, address: "198.51.100.10", hasPsk: true }],
              },
            },
          ],
        ],
      ]),
      clock,
    });

    const preview = await previewMemberImport(db, adminActor, [ovpnId, wgId, awgId], {
      config,
      clock,
    });
    expect(preview.grants.map(({ entitlementId, count }) => [entitlementId, count])).toEqual([
      [ovpnId, 1],
      [wgId, 1],
      [awgId, 1],
    ]);
    const unmanaged: ImportMemberOrphan[] = [
      { entitlementId: ovpnId, externalId: "unmanaged b9", reason: "no_email" },
    ];
    expect(preview.orphans).toEqual(unmanaged);

    const report = await applyMemberImport(db, adminActor, [ovpnId, wgId, awgId], {
      config,
      clock,
    });
    expect(report.created).toBe(3);
    expect(report.orphans).toEqual(unmanaged);
    // The account of a derived system is created with the grant, under the person's login.
    expect(
      await db
        .selectFrom("external_account")
        .select(["external_id", "login", "person_id", "created_by_dopusk"])
        .where("system_id", "=", gatewaySystemId)
        .where("person_id", "=", alice.id)
        .execute(),
    ).toEqual([
      { external_id: "alice", login: "alice", person_id: alice.id, created_by_dopusk: false },
    ]);

    const devices = await db
      .selectFrom("vpn_device")
      .select([
        "endpoint",
        "protocol",
        "origin",
        "name",
        "public_key",
        "address",
        "cert_serial",
        "certificate",
        "cert_not_after",
        "cert_issuer",
        "delivered_at",
        "revoked_at",
      ])
      .where("person_id", "=", alice.id)
      .orderBy("id", "asc")
      .execute();

    expect(devices).toEqual([
      {
        endpoint: "ovpn",
        protocol: "openvpn",
        origin: "imported",
        name: "alice.laptop",
        public_key: null,
        address: null,
        cert_serial: "af",
        certificate: null,
        cert_not_after: new Date(notAfterA),
        cert_issuer: LEGACY_ISSUER,
        delivered_at: null,
        revoked_at: null,
      },
      {
        endpoint: "ovpn",
        protocol: "openvpn",
        origin: "imported",
        name: "alice.phone",
        public_key: null,
        address: null,
        cert_serial: "b0",
        certificate: null,
        cert_not_after: new Date(notAfterB),
        cert_issuer: LEGACY_ISSUER,
        delivered_at: null,
        revoked_at: null,
      },
      {
        endpoint: "wg",
        protocol: "wireguard",
        origin: "imported",
        name: expect.any(String),
        public_key: wgKey,
        address: "192.0.2.10",
        cert_serial: null,
        certificate: null,
        cert_not_after: null,
        cert_issuer: null,
        delivered_at: null,
        revoked_at: null,
      },
      {
        endpoint: "awg",
        protocol: "amneziawg",
        origin: "imported",
        name: expect.any(String),
        public_key: awgKey,
        address: "198.51.100.10",
        cert_serial: null,
        certificate: null,
        cert_not_after: null,
        cert_issuer: null,
        delivered_at: null,
        revoked_at: null,
      },
    ]);

    // Repeat import skips existing grants and does not duplicate devices.
    expect(
      await applyMemberImport(db, adminActor, [ovpnId, wgId, awgId], { config, clock }),
    ).toMatchObject({ created: 0 });
    expect(
      await db.selectFrom("vpn_device").select("id").where("person_id", "=", alice.id).execute(),
    ).toHaveLength(4);
    expect(
      await db
        .selectFrom("external_account")
        .select("id")
        .where("system_id", "=", gatewaySystemId)
        .where("person_id", "=", alice.id)
        .execute(),
    ).toHaveLength(1);
  });

  it("rolls back the grant and the account when an imported snapshot device is incomplete", async () => {
    const bob = await insertPerson("bob", "bob@example.com");

    await applySystemSnapshot(db, {
      systemId: gatewaySystemId,
      systemCode: "gateway",
      identitySystemCode: "keycloak",
      objects: [
        {
          kind: "group",
          externalId: "ovpn",
          name: "ovpn",
          attrs: {
            protocol: "openvpn",
            mode: "readOnly",
            server: { serverCa: FIXTURE_CERT },
            health: { revocationDir: "ok", management: "ok" },
          },
        },
      ],
      membersByGroup: new Map([
        [
          "ovpn",
          [
            {
              account: { externalId: "bob", login: "bob" },
              attrs: {
                devices: [
                  {
                    serial: "11aa",
                    commonName: "bob.missing-issuer",
                    notAfter: "2030-01-02T03:04:05.000Z",
                  },
                ],
              },
            },
          ],
        ],
      ]),
      clock,
    });

    await expect(
      applyMemberImport(db, adminActor, [ovpnId], { config, clock }),
    ).rejects.toMatchObject({
      code: "conflict",
      message: "Imported OpenVPN device in snapshot is missing valid serial, expiry, or issuer",
    });
    expect(
      await db.selectFrom("access_grant").select("id").where("person_id", "=", bob.id).execute(),
    ).toEqual([]);
    expect(
      await db.selectFrom("vpn_device").select("id").where("person_id", "=", bob.id).execute(),
    ).toEqual([]);
    expect(
      await db
        .selectFrom("external_account")
        .select("id")
        .where("system_id", "=", gatewaySystemId)
        .where("person_id", "=", bob.id)
        .execute(),
    ).toEqual([]);
  });

  const applyOvpnSnapshot = (
    members: ReadonlyArray<{
      externalId: string;
      devices: ReadonlyArray<{ serial: string; commonName: string }>;
    }>,
  ) =>
    applySystemSnapshot(db, {
      systemId: gatewaySystemId,
      systemCode: "gateway",
      identitySystemCode: "keycloak",
      objects: [
        {
          kind: "group",
          externalId: "ovpn",
          name: "ovpn",
          attrs: {
            protocol: "openvpn",
            mode: "readOnly",
            server: { serverCa: FIXTURE_CERT },
            health: { revocationDir: "ok", management: "ok" },
          },
        },
      ],
      membersByGroup: new Map([
        [
          "ovpn",
          members.map(({ externalId, devices }) => ({
            account: { externalId, login: externalId },
            attrs: {
              devices: devices.map(({ serial, commonName }) => ({
                serial,
                commonName,
                notAfter: "2030-04-05T06:07:08.000Z",
                issuer: LEGACY_ISSUER,
              })),
            },
          })),
        ],
      ]),
      clock,
    });

  it("adds snapshot devices missing from an open import grant on a repeat import", async () => {
    const dave = await insertPerson("dave", "dave@example.com");
    const importMembers = async () => {
      const report = await applyMemberImport(db, adminActor, [ovpnId], { config, clock });
      return { created: report.created, skipped: report.skipped };
    };
    const readDevices = () =>
      db
        .selectFrom("vpn_device")
        .selectAll()
        .where("person_id", "=", dave.id)
        .orderBy("id", "asc")
        .execute();

    await applyOvpnSnapshot([
      { externalId: "dave", devices: [{ serial: "30a1", commonName: "dave.laptop" }] },
    ]);
    expect(await importMembers()).toEqual({ created: 1, skipped: 0 });
    const before = await readDevices();
    expect(before.map((device) => device.cert_serial)).toEqual(["30a1"]);

    // The agent adopted a second certificate of the same account after the grant was created.
    await applyOvpnSnapshot([
      {
        externalId: "dave",
        devices: [
          { serial: "30a1", commonName: "dave.laptop" },
          { serial: "30a2", commonName: "dave.phone" },
        ],
      },
    ]);
    expect(await importMembers()).toEqual({ created: 0, skipped: 1 });

    const after = await readDevices();
    expect(after.map((device) => device.cert_serial)).toEqual(["30a1", "30a2"]);
    expect(after[0]).toEqual(before[0]);
    expect(new Set(after.map((device) => device.grant_id)).size).toBe(1);
    expect(
      after.map((device) => [device.origin, device.revoked_at, device.endpoint, device.name]),
    ).toEqual([
      ["imported", null, "ovpn", "dave.laptop"],
      ["imported", null, "ovpn", "dave.phone"],
    ]);

    // A repeat without changes adds nothing.
    expect(await importMembers()).toEqual({ created: 0, skipped: 1 });
    expect(await readDevices()).toEqual(after);
  });

  it("leaves the devices of an account whose open grant did not come from import alone", async () => {
    const erin = await insertPerson("erin", "erin@example.com");
    await db
      .insertInto("access_grant")
      .values({
        person_id: erin.id,
        entitlement_id: String(ovpnId),
        origin: "bootstrap",
        status: "active",
        valid_from: clock.now(),
      })
      .execute();

    await applyOvpnSnapshot([
      { externalId: "erin", devices: [{ serial: "30b1", commonName: "erin.laptop" }] },
    ]);
    const report = await applyMemberImport(db, adminActor, [ovpnId], { config, clock });
    expect({ created: report.created, skipped: report.skipped }).toEqual({
      created: 0,
      skipped: 1,
    });
    expect(
      await db.selectFrom("vpn_device").select("id").where("person_id", "=", erin.id).execute(),
    ).toEqual([]);
  });

  it("preserves imported OpenVPN serials on grant extension and new device issuance without revoking any", async () => {
    const carol = await insertPerson("carol", "carol@example.com");
    const carolActor: Actor = {
      kind: "user",
      userId: "vpn-import-carol",
      personId: Number(carol.id),
      login: "carol",
      role: "user",
      locale: "en",
    };

    const notAfterA = "2030-03-04T05:06:07.000Z";
    const notAfterB = "2030-09-10T11:12:13.000Z";

    await applySystemSnapshot(db, {
      systemId: gatewaySystemId,
      systemCode: "gateway",
      identitySystemCode: "keycloak",
      objects: [
        {
          kind: "group",
          externalId: "ovpn",
          name: "ovpn",
          attrs: {
            protocol: "openvpn",
            mode: "readOnly",
            server: { serverCa: FIXTURE_CERT },
            health: { revocationDir: "ok", management: "ok" },
          },
        },
      ],
      membersByGroup: new Map([
        [
          "ovpn",
          [
            {
              account: { externalId: "carol", login: "carol" },
              attrs: {
                devices: [
                  {
                    serial: "20af",
                    commonName: "carol.workstation",
                    notAfter: notAfterA,
                    issuer: LEGACY_ISSUER,
                  },
                  {
                    serial: "20b0",
                    commonName: "carol.tablet",
                    notAfter: notAfterB,
                    issuer: LEGACY_ISSUER,
                  },
                ],
              },
            },
          ],
        ],
      ]),
      clock,
    });

    await applyMemberImport(db, adminActor, [ovpnId], { config, clock });

    const grant = await db
      .selectFrom("access_grant")
      .select(["id", "status", "expires_at"])
      .where("person_id", "=", carol.id)
      .where("entitlement_id", "=", String(ovpnId))
      .executeTakeFirstOrThrow();

    // Switch entitlement to enforce after adoption.
    await db
      .updateTable("entitlement")
      .set({ reconcile_mode: "enforce" })
      .where("id", "=", String(ovpnId))
      .execute();

    const connector = new VpnGatewayConnector({
      groups: { ovpn: "OpenVPN" },
      capabilities: ["devices"],
    });
    connector.accounts.set("carol", "carol");
    connector.installedSerials.add("20af");
    connector.installedSerials.add("20b0");

    // 1. Extend the imported grant and execute the enqueued sync_grant task.
    const extRequest = await requestExtension(
      db,
      carolActor,
      Number(grant.id),
      {
        requestedUntil: new Date(clock.now().getTime() + 45 * DAY_MS).toISOString(),
        justification: "Continue VPN work",
      },
      { clock, notify: async () => {} },
    );
    const extItem = extRequest.items[0];
    if (!extItem) throw new Error("Expected extension item");
    await decideRequestItemWithExtension(
      db,
      ownerActor,
      extItem.id,
      { decision: "approved" },
      { clock, outbox, notify: async () => {} },
      async () => {},
    );

    const syncRow = await db
      .selectFrom("outbox_task")
      .selectAll()
      .where("grant_id", "=", grant.id)
      .where("operation", "=", "sync_grant")
      .orderBy("id", "desc")
      .executeTakeFirstOrThrow();
    const syncTask: OutboxTaskFor<"sync_grant"> = {
      id: syncRow.id,
      operation: "sync_grant",
      grantId: grant.id,
      personId: syncRow.person_id,
      systemId: syncRow.system_id,
      entitlementId: syncRow.entitlement_id,
      notificationId: syncRow.notification_id,
      driftEventId: syncRow.drift_event_id,
      idempotencyKey: syncRow.idempotency_key,
      payload: syncRow.payload,
      status: "queued",
      attempts: syncRow.attempts,
      lastError: syncRow.last_error,
      result: syncRow.result,
      requestedBy: syncRow.requested_by,
      createdAt: syncRow.created_at,
      finishedAt: syncRow.finished_at,
    };
    await executeSyncGrant(
      {
        db,
        clock,
        signal: new AbortController().signal,
        attempt: 1,
        retryCount: 0,
        retryLimit: 3,
      },
      syncTask,
      {
        reconcileConfig: {
          systems: [
            {
              code: "gateway",
              reconcileCeiling: "enforce",
              connection: config.systems[1]?.connection,
            },
          ],
        },
        resolveConnector: () => connector,
        outbox,
        notify: async () => {},
      },
    );

    expect(connector.revokedSerials.size).toBe(0);
    expect([...connector.installedSerials].sort()).toEqual(["20af", "20b0"]);

    // 2. Issue a new OpenVPN device on the imported grant and verify imported serials are sent too.
    const ordered = await requestVpnProfile(
      db,
      carolActor,
      Number(grant.id),
      { delivery: "email" },
      { systems: config.systems, outbox, clock },
    );
    await db
      .updateTable("outbox_task")
      .set({ attempts: 1 })
      .where("id", "=", String(ordered.taskId))
      .execute();
    const profileRow = await db
      .selectFrom("outbox_task")
      .selectAll()
      .where("id", "=", String(ordered.taskId))
      .executeTakeFirstOrThrow();
    const profileTask: OutboxTaskFor<"issue_vpn_profile"> = {
      id: profileRow.id,
      operation: "issue_vpn_profile",
      grantId: grant.id,
      personId: profileRow.person_id,
      systemId: profileRow.system_id,
      entitlementId: profileRow.entitlement_id,
      notificationId: profileRow.notification_id,
      driftEventId: profileRow.drift_event_id,
      idempotencyKey: profileRow.idempotency_key,
      payload: { delivery: "email" },
      status: "queued",
      attempts: profileRow.attempts,
      lastError: profileRow.last_error,
      result: profileRow.result,
      requestedBy: profileRow.requested_by,
      createdAt: profileRow.created_at,
      finishedAt: profileRow.finished_at,
    };

    const newSerial = "20c1";
    const sentEmails: string[] = [];
    await issueVpnProfile(
      profileTask,
      {
        db,
        clock,
        signal: new AbortController().signal,
        attempt: 1,
        retryCount: 0,
        retryLimit: 3,
      },
      {
        systems: config.systems,
        identitySystem: "keycloak",
        outbox,
        generateKeys: () => {
          throw new Error("Unexpected tunnel key generation");
        },
        openVpn: {
          issueCertificate: () => ({
            publicKey: `MHYwEAYHKoZIzj0CAQYFK4EEACIDYgAE${"A".repeat(128)}`,
            privateKey: "-----BEGIN PRIVATE KEY-----\nZml4dHVyZQ==\n-----END PRIVATE KEY-----",
            certificate: FIXTURE_CERT,
            serial: newSerial,
            notAfter: new Date("2027-10-01T10:00:00.000Z"),
            issuer: NEW_CA_ISSUER,
            controlChannelKey: "fixture-tls-crypt-key",
            fingerprint: "fixture-fingerprint",
          }),
        },
        apply: async (_systemCode, account, ref, devices) => {
          await connector.grant(account, ref, { devices });
        },
        send: async (delivery) => {
          sentEmails.push(delivery.to);
        },
      },
    );

    expect(sentEmails).toEqual(["carol@example.com"]);
    expect(connector.revokedSerials.size).toBe(0);
    expect([...connector.installedSerials].sort()).toEqual(["20af", "20b0", newSerial]);
    expect(connector.sentDeviceSets).toHaveLength(2);
    expect(
      connector.sentDeviceSets[1]?.map((device) =>
        device.protocol === "openvpn" ? device.certificate?.serial : undefined,
      ),
    ).toEqual(["20af", "20b0", newSerial]);
  });

  describe("login matching of derived accounts", () => {
    const importOvpn = async () => {
      const preview = await previewMemberImport(db, adminActor, [ovpnId], { config, clock });
      const report = await applyMemberImport(db, adminActor, [ovpnId], { config, clock });
      return { preview, report };
    };
    const countRows = async (table: "access_grant" | "external_account", personId: string) =>
      (await db.selectFrom(table).select("id").where("person_id", "=", personId).execute()).length;

    it("matches a member to the person with the same login and links the account", async () => {
      const heidi = await insertPerson("heidi", "heidi@example.com");
      await applyOvpnSnapshot([
        { externalId: "heidi", devices: [{ serial: "40a1", commonName: "heidi.laptop" }] },
      ]);

      const { preview, report } = await importOvpn();
      expect(preview.grants[0]?.count).toBe(1);
      expect(preview.orphans).toEqual([]);
      expect(report).toMatchObject({ created: 1, skipped: 0, orphans: [] });
      expect(await countRows("access_grant", heidi.id)).toBe(1);
      expect(await countRows("external_account", heidi.id)).toBe(1);

      const repeat = await importOvpn();
      expect(repeat.preview.grants[0]?.count).toBe(0);
      expect(repeat.report).toMatchObject({ created: 0, skipped: 1 });
      expect(await countRows("access_grant", heidi.id)).toBe(1);
      expect(await countRows("external_account", heidi.id)).toBe(1);
    });

    it("reports a member whose login belongs to nobody and has no sign-in account", async () => {
      await applyOvpnSnapshot([
        { externalId: "mallory", devices: [{ serial: "40b1", commonName: "mallory.laptop" }] },
      ]);

      const { preview, report } = await importOvpn();
      const orphans: ImportMemberOrphan[] = [
        {
          entitlementId: ovpnId,
          externalId: "mallory",
          login: "mallory",
          reason: "idp_account_missing",
        },
      ];
      expect(preview.grants[0]?.count).toBe(0);
      expect(preview.orphans).toEqual(orphans);
      expect(report).toMatchObject({ created: 0, orphans });
      expect(
        await db
          .selectFrom("external_account")
          .select("id")
          .where("system_id", "=", gatewaySystemId)
          .where("external_id", "=", "mallory")
          .execute(),
      ).toEqual([]);
    });

    it("reports a member whose person is disabled as an unlinked account", async () => {
      const ivan = await db
        .insertInto("person")
        .values({
          login: "ivan",
          full_name: "ivan",
          email: "ivan@example.com",
          kind: "employee",
          status: "disabled",
          disabled_at: clock.now(),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await applyOvpnSnapshot([
        { externalId: "ivan", devices: [{ serial: "40c1", commonName: "ivan.laptop" }] },
      ]);

      const { preview, report } = await importOvpn();
      const orphans: ImportMemberOrphan[] = [
        { entitlementId: ovpnId, externalId: "ivan", login: "ivan", reason: "unlinked_account" },
      ];
      expect(preview.grants[0]?.count).toBe(0);
      expect(preview.orphans).toEqual(orphans);
      expect(report).toMatchObject({ created: 0, orphans });
      expect(await countRows("access_grant", ivan.id)).toBe(0);
      expect(await countRows("external_account", ivan.id)).toBe(0);
    });

    it("compares logins exactly, as grant sync does", async () => {
      const judy = await insertPerson("judy", "judy@example.com");
      await applyOvpnSnapshot([
        { externalId: "Judy", devices: [{ serial: "40d1", commonName: "judy.laptop" }] },
      ]);

      const { preview, report } = await importOvpn();
      const orphans: ImportMemberOrphan[] = [
        {
          entitlementId: ovpnId,
          externalId: "Judy",
          login: "Judy",
          reason: "idp_account_missing",
        },
      ];
      expect(preview.grants[0]?.count).toBe(0);
      expect(preview.orphans).toEqual(orphans);
      expect(report).toMatchObject({ created: 0, orphans });
      expect(await countRows("access_grant", judy.id)).toBe(0);
      expect(await countRows("external_account", judy.id)).toBe(0);
    });

    it("keeps a member of a system with external accounts an orphan without an email", async () => {
      const keycloakId = (
        await db
          .selectFrom("target_system")
          .select("id")
          .where("code", "=", "keycloak")
          .executeTakeFirstOrThrow()
      ).id;
      const entitlement = await db
        .insertInto("entitlement")
        .values({
          system_id: keycloakId,
          code: "vpn-users",
          name: "vpn-users",
          external_ref: JSON.stringify({ object: "/vpn-users" }),
          reconcile_mode: "off",
          term_policy: "fixed",
          default_term_days: 10,
          max_term_days: 90,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const grace = await insertPerson("grace", "grace@example.com");
      await applySystemSnapshot(db, {
        systemId: keycloakId,
        systemCode: "keycloak",
        identitySystemCode: "keycloak",
        objects: [{ kind: "group", externalId: "/vpn-users", name: "vpn-users", attrs: {} }],
        membersByGroup: new Map([
          ["/vpn-users", [{ account: { externalId: "kc-grace", login: "grace" }, attrs: {} }]],
        ]),
        clock,
      });

      const entitlementId = Number(entitlement.id);
      const preview = await previewMemberImport(db, adminActor, [entitlementId], {
        config,
        clock,
      });
      const report = await applyMemberImport(db, adminActor, [entitlementId], { config, clock });
      const orphans: ImportMemberOrphan[] = [
        { entitlementId, externalId: "kc-grace", login: "grace", reason: "no_email" },
      ];
      expect(preview.grants[0]?.count).toBe(0);
      expect(preview.orphans).toEqual(orphans);
      expect(report).toMatchObject({ created: 0, orphans });
      expect(await countRows("access_grant", grace.id)).toBe(0);
      expect(await countRows("external_account", grace.id)).toBe(0);
    });
  });
});
