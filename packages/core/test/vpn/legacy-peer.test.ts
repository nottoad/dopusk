import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import type { GrantOptions } from "@dopusk/connector-kit";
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
  issueVpnProfile,
  listGrantVpnDevices,
  type OutboxService,
  type OutboxTaskFor,
  requestVpnProfile,
  runSystemReconcile,
  type UserActor,
} from "../../src/index";

const clock = new ManualClock("2026-10-01T10:00:00.000Z");
const key = (fill: number) => Buffer.alloc(32, fill).toString("base64");
const LEGACY_KEY = key(21);
const PSK_KEY = key(22);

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
        wg:
          protocol: wireguard
          addressPool: 192.0.2.0/24
          publicAddress: vpn.example.test:51820
          routes:
            - 198.51.100.0/24
          maxDevicesPerPerson: 5
`;

describe("legacy WireGuard peer without a preshared key", () => {
  let tdb: TestDatabase;
  let db: DopuskDatabase;
  let boss: ReturnType<typeof createApiBoss>;
  let outbox: OutboxService;
  let config: AppConfig;
  let gatewaySystemId: string;
  let wgId: number;
  let adminActor: UserActor;
  let aliceActor: Actor;
  let aliceId: string;
  let grantId: string;

  const snapshot = () =>
    applySystemSnapshot(db, {
      systemId: gatewaySystemId,
      systemCode: "gateway",
      identitySystemCode: "keycloak",
      objects: [
        {
          kind: "group",
          externalId: "wg",
          name: "wg",
          attrs: {
            protocol: "wireguard",
            mode: "readOnly",
            server: { publicKey: key(9), listenPort: 51820 },
            health: { interface: "ok" },
          },
        },
      ],
      membersByGroup: new Map([
        [
          "wg",
          [
            {
              account: { externalId: "alice", login: "alice" },
              attrs: {
                devices: [
                  { publicKey: LEGACY_KEY, address: "192.0.2.10", hasPsk: false },
                  { publicKey: PSK_KEY, address: "192.0.2.11", hasPsk: true },
                ],
              },
            },
          ],
        ],
      ]),
      clock,
    });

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
        DOPUSK_AUTH_SECRET: "vpn-legacy-peer-session-secret-32-bytes",
        DOPUSK_OIDC_CLIENT_SECRET: "vpn-legacy-peer-oidc-secret-value",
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
    const person = (login: string) =>
      db
        .insertInto("person")
        .values({
          login,
          full_name: login,
          email: `${login}@example.com`,
          kind: "employee",
          status: "active",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
    const admin = await person("vpn.admin");
    const alice = await person("alice");
    aliceId = alice.id;
    adminActor = {
      kind: "user",
      userId: "legacy-peer-admin",
      personId: Number(admin.id),
      login: "vpn.admin",
      role: "admin",
      locale: "en",
    };
    aliceActor = {
      kind: "user",
      userId: "legacy-peer-alice",
      personId: Number(alice.id),
      login: "alice",
      role: "user",
      locale: "en",
    };
    const entitlement = await db
      .insertInto("entitlement")
      .values({
        system_id: gatewaySystemId,
        code: "vpn-wg",
        name: "vpn-wg",
        external_ref: JSON.stringify({ object: "wg" }),
        reconcile_mode: "observe",
        term_policy: "fixed",
        default_term_days: 10,
        max_term_days: 90,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    wgId = Number(entitlement.id);
    await db
      .insertInto("entitlement_owner")
      .values({ entitlement_id: entitlement.id, person_id: admin.id })
      .execute();
  }, 60_000);

  afterAll(async () => {
    await boss?.stop();
    await tdb?.stop();
  });

  it("imports a snapshot member that has a peer without a PSK like any other member", async () => {
    await snapshot();

    const report = await applyMemberImport(db, adminActor, [wgId], { config, clock });
    expect(report).toMatchObject({ created: 1, skipped: 0, orphans: [] });
    const devices = await db
      .selectFrom("vpn_device")
      .select(["origin", "public_key", "address", "revoked_at"])
      .where("person_id", "=", aliceId)
      .orderBy("id", "asc")
      .execute();
    expect(devices).toEqual([
      { origin: "imported", public_key: LEGACY_KEY, address: "192.0.2.10", revoked_at: null },
      { origin: "imported", public_key: PSK_KEY, address: "192.0.2.11", revoked_at: null },
    ]);
    grantId = (
      await db
        .selectFrom("access_grant")
        .select("id")
        .where("person_id", "=", aliceId)
        .executeTakeFirstOrThrow()
    ).id;

    // A repeated snapshot and import neither fail nor duplicate anything.
    await snapshot();
    expect(await applyMemberImport(db, adminActor, [wgId], { config, clock })).toMatchObject({
      created: 0,
      skipped: 1,
    });
    expect(
      await db.selectFrom("vpn_device").select("id").where("person_id", "=", aliceId).execute(),
    ).toHaveLength(2);
  });

  it("reports the device as having no PSK where devices are listed", async () => {
    const { items } = await listGrantVpnDevices(db, aliceActor, Number(grantId), {
      systems: config.systems,
    });
    expect(items.map(({ publicKey, hasPsk }) => [publicKey, hasPsk])).toEqual([
      [LEGACY_KEY, false],
      [PSK_KEY, true],
    ]);
  });

  it("raises no drift for a member that has a peer without a PSK", async () => {
    const outcome = await runSystemReconcile(db, gatewaySystemId, {
      clock,
      ceiling: "observe",
      accountDirectory: "derived",
    });
    expect(outcome).toMatchObject({ status: "done", missingFound: 0, extraFound: 0 });
    expect(
      await db.selectFrom("drift_event").select("id").where("resolved_at", "is", null).execute(),
    ).toEqual([]);
  });

  it("re-issuing gives a fresh PSK and sends the legacy device without one", async () => {
    const ordered = await requestVpnProfile(
      db,
      aliceActor,
      Number(grantId),
      { delivery: "email" },
      { systems: config.systems, outbox, clock },
    );
    await db
      .updateTable("outbox_task")
      .set({ attempts: 1 })
      .where("id", "=", String(ordered.taskId))
      .execute();
    const row = await db
      .selectFrom("outbox_task")
      .selectAll()
      .where("id", "=", String(ordered.taskId))
      .executeTakeFirstOrThrow();
    const task: OutboxTaskFor<"issue_vpn_profile"> = {
      id: row.id,
      operation: "issue_vpn_profile",
      grantId: row.grant_id ?? grantId,
      personId: row.person_id,
      systemId: row.system_id,
      entitlementId: row.entitlement_id,
      notificationId: row.notification_id,
      driftEventId: row.drift_event_id,
      idempotencyKey: row.idempotency_key,
      payload: { delivery: "email" },
      status: "queued",
      attempts: row.attempts,
      lastError: row.last_error,
      result: row.result,
      requestedBy: row.requested_by,
      createdAt: row.created_at,
      finishedAt: row.finished_at,
    };
    const issuedPsk = key(23);
    const sent: NonNullable<GrantOptions["devices"]>[] = [];
    await issueVpnProfile(
      task,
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
        generateKeys: () => ({
          publicKey: key(24),
          privateKey: key(25),
          presharedKey: issuedPsk,
          fingerprint: "fixture-fingerprint",
        }),
        apply: async (_systemCode, _account, _ref, devices) => {
          sent.push(devices);
        },
        send: async () => {},
      },
    );

    expect(sent).toHaveLength(1);
    const wireguard = (sent[0] ?? []).flatMap((device) =>
      device.protocol === "openvpn" ? [] : [device],
    );
    expect(wireguard.map(({ publicKey, presharedKey }) => [publicKey, presharedKey])).toEqual([
      [LEGACY_KEY, undefined],
      [PSK_KEY, undefined],
      [key(24), issuedPsk],
    ]);
  });
});
