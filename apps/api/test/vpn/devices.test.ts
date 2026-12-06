import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { type AppConfig, loadConfig } from "@dopusk/config";
import type { ConnectorAccount, ExternalRef, GrantOptions } from "@dopusk/connector-kit";
import { FakeConnector } from "@dopusk/connector-kit/testing";
import {
  errorEnvelopeSchema,
  taskAcceptedSchema,
  taskResponseSchema,
  vpnGrantDevicesResponseSchema,
} from "@dopusk/contract";
import {
  type Actor,
  createOutbox,
  createOutboxRegistry,
  createWorkerRunner,
  executeSyncGrant,
  issueVpnProfile,
} from "@dopusk/core";
import {
  createApiBoss,
  createWorkerBoss,
  type DopuskDatabase,
  grantAppRolePrivileges,
  migratePgBoss,
  syncTargetSystems,
} from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { ApiApp } from "../../src";
import { createTestApp } from "../app";
import { blockOutboundNetwork } from "../offline";

blockOutboundNetwork();

const certificate = "-----BEGIN CERTIFICATE-----\nZml4dHVyZQ==\n-----END CERTIFICATE-----";
const pem = "-----BEGIN PRIVATE KEY-----\nZml4dHVyZQ==\n-----END PRIVATE KEY-----";
const encodedKey = (byte: number) => Buffer.alloc(32, byte).toString("base64");
const downloadBody = {
  delivery: "download",
  deviceName: "Browser device",
  devicePublicKey: encodedKey(5),
  recipientKey: Buffer.alloc(1216, 5).toString("base64url"),
};
const clock = new ManualClock("2026-06-01T12:00:00.000Z");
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
    awg: {
      protocol: "amneziawg",
      addressPool: "203.0.113.0/24",
      publicAddress: "vpn.example.test:51821",
      routes: ["198.51.100.0/24"],
      dns: ["198.51.100.53"],
      keepalive: 25,
    },
    ovpn: { protocol: "openvpn", caCertificate: certificate },
    "ovpn-mail": {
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
const env = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.test",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "identity",
  DOPUSK_AUTH_SECRET: "vpn-api-fixture-session-secret-string",
  DOPUSK_OIDC_CLIENT_SECRET: "vpn-api-fixture-oidc-secret",
  FIXTURE_IDP_CLIENT_SECRET: "vpn-api-fixture-idp-client",
};

function configFor(databaseUrl: string, secrets: Record<string, string> = {}) {
  return loadConfig(
    { ...env, ...secrets, DOPUSK_DATABASE_URL: databaseUrl },
    {
      profile: "api",
      warn: () => {},
      yaml: JSON.stringify({
        auth: {
          providers: [
            {
              id: "keycloak",
              name: "Keycloak",
              type: "oidc",
              issuer: "https://idp.example.com/realms/main",
              clientId: "dopusk-web",
              clientSecretEnv: "DOPUSK_OIDC_CLIENT_SECRET",
            },
          ],
        },
        systems: [
          {
            type: "keycloak",
            code: "identity",
            name: "Identity",
            connection: { baseUrl: "https://idp.example.test", realm: "main" },
            secrets: { clientSecret: "FIXTURE_IDP_CLIENT_SECRET" },
          },
          {
            type: "vpn",
            code: "gateway",
            name: "VPN Gateway",
            connection,
            secrets: {
              agentClientKeyEnv: "FIXTURE_VPN_MTLS_KEY",
              openvpnCaKeyEnv: "FIXTURE_VPN_CA_KEY",
              openvpnTlsCryptKeyEnv: "FIXTURE_VPN_TLS_CRYPT",
            },
          },
        ],
      }),
    },
  );
}

class Gateway extends FakeConnector {
  readonly peers = new Map<string, string[]>();

  override describe(): ReturnType<FakeConnector["describe"]> {
    return { ...super.describe(), type: "vpn", accountDirectory: "derived" };
  }

  override async grant(account: ConnectorAccount, ref: ExternalRef, options?: GrantOptions) {
    this.peers.set(
      `${ref.object}:${account.externalId}`,
      (options?.devices ?? []).flatMap(({ publicKey }) => (publicKey ? [publicKey] : [])),
    );
    return { result: "changed" as const };
  }
}

describe("VPN device HTTP API", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let config: AppConfig;
  let app: ApiApp;
  let apiBoss: ReturnType<typeof createApiBoss>;
  let runner: ReturnType<typeof createWorkerRunner>;
  let systemId: string;
  let identityId: string;
  let holder: Extract<Actor, { kind: "user" }>;
  const gateway = new Gateway({ capabilities: ["devices"] });
  const entitlements = new Map<string, string>();
  let generated = 12;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;
    await migratePgBoss(testDb.url);
    await grantAppRolePrivileges(testDb.ownerDb);
    config = configFor(testDb.appUrl);
    await syncTargetSystems(db, config.systems);
    const system = (code: string) =>
      db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", code)
        .executeTakeFirstOrThrow();
    ({ id: systemId } = await system("gateway"));
    ({ id: identityId } = await system("identity"));
    for (const [endpoint, protocol] of [
      ["wg", "wireguard"],
      ["awg", "amneziawg"],
      ["ovpn", "openvpn"],
      ["ovpn-mail", "openvpn"],
      ["identity", "keycloak"],
    ] as const) {
      const row = await db
        .insertInto("entitlement")
        .values({
          system_id: endpoint === "identity" ? identityId : systemId,
          code: endpoint,
          name: endpoint,
          external_ref: { object: endpoint },
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      entitlements.set(endpoint, row.id);
      if (endpoint === "ovpn-mail") {
        await db
          .insertInto("external_object")
          .values({
            system_id: systemId,
            kind: "group",
            external_id: endpoint,
            attrs: {
              protocol: "openvpn",
              server: { serverCa: certificate },
            },
          })
          .execute();
        continue;
      }
      if (protocol !== "wireguard" && protocol !== "amneziawg") continue;
      await db
        .insertInto("external_object")
        .values({
          system_id: systemId,
          kind: "group",
          external_id: endpoint,
          attrs: {
            protocol,
            server: {
              publicKey: encodedKey(5),
              listenPort: 51820,
              ...(protocol === "amneziawg" ? { awg: { jc: 4 } } : {}),
            },
          },
        })
        .execute();
    }

    apiBoss = createApiBoss(testDb.appUrl);
    const outbox = createOutbox({ boss: apiBoss });
    const registry = createOutboxRegistry();
    registry.register("issue_vpn_profile", {
      execute: (task, ctx) =>
        issueVpnProfile(task, ctx, {
          systems: config.systems,
          identitySystem: config.auth.identitySystem,
          outbox,
          generateKeys: () => ({
            publicKey: encodedKey(++generated),
            privateKey: encodedKey(2),
            presharedKey: encodedKey(generated + 32),
            fingerprint: "fixture-fingerprint",
          }),
          apply: async (_code, account, ref, devices) => {
            await gateway.grant(account, ref, { devices });
          },
          send: async () => {},
        }),
    });
    registry.register("sync_grant", {
      execute: async (task, ctx) => {
        await executeSyncGrant(ctx, task, {
          outbox,
          resolveConnector: () => gateway,
          reconcileConfig: config,
          notify: async () => {},
        });
      },
    });
    runner = createWorkerRunner({
      db,
      boss: createWorkerBoss(testDb.appUrl),
      clock,
      registry,
      localConcurrency: 2,
      pollingIntervalSeconds: 0.5,
    });
    app = createTestApp({ config, db, boss: apiBoss, clock, resolveActor: async () => holder });
  }, 60_000);

  afterAll(async () => {
    await runner?.stop();
    await app?.stop();
    await testDb?.stop();
  });

  async function seedGrant(
    endpoint: string,
    login: string,
    status = "active",
    expiresAt: Date | null = null,
  ) {
    const { id: personId } = await db
      .insertInto("person")
      .values({ login, full_name: login, email: `${login}@example.test` })
      .returning("id")
      .executeTakeFirstOrThrow();
    holder = {
      kind: "user",
      userId: login,
      personId: Number(personId),
      login,
      role: "user",
      locale: "en",
    };
    const entitlementId = entitlements.get(endpoint);
    if (!entitlementId) throw new Error("Missing test entitlement");
    const { id } = await db
      .insertInto("access_grant")
      .values({
        person_id: personId,
        entitlement_id: entitlementId,
        origin: "bootstrap",
        status,
        valid_from: new Date(clock.now().getTime() - 60_000),
        expires_at: expiresAt,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return { id, personId };
  }

  function call(method: string, path: string, body?: unknown) {
    return app.handle(
      new Request(`https://dopusk.example.test${path}`, {
        method,
        ...(body === undefined
          ? {}
          : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      }),
    );
  }

  async function accept(response: Response) {
    expect(response.status).toBe(202);
    return taskAcceptedSchema.parse(await response.json()).taskId;
  }

  async function awaitTask(id: number) {
    for (let attempt = 0; attempt < 160; attempt += 1) {
      const response = await call("GET", `/api/tasks/${id}`);
      expect(response.status).toBe(200);
      const task = taskResponseSchema.parse(await response.json());
      if (task.status !== "queued") return task;
      await Bun.sleep(50);
    }
    throw new Error("VPN task did not settle");
  }

  function deliveredDeviceId(task: Awaited<ReturnType<typeof awaitTask>>): string {
    const id = task.result?.deviceId;
    if (typeof id !== "string") throw new Error("Missing delivered VPN device");
    return id;
  }

  function tasksForGrant(grantId: string) {
    return db.selectFrom("outbox_task").select("id").where("grant_id", "=", grantId).execute();
  }

  it("enqueues a browser profile order with only the submitted public keys", async () => {
    const { id, personId } = await seedGrant("wg", "order-browser-vpn");
    const taskId = await accept(await call("POST", `/api/grants/${id}/vpn-profile`, downloadBody));
    const task = await db
      .selectFrom("outbox_task")
      .select(["operation", "grant_id", "requested_by", "payload"])
      .where("id", "=", String(taskId))
      .executeTakeFirstOrThrow();
    expect(task).toEqual({
      operation: "issue_vpn_profile",
      grant_id: id,
      requested_by: personId,
      payload: downloadBody,
    });
    expect(gateway.peers.has(`wg:${holder.login}`)).toBe(false);
  });

  it.each([
    ["devicePublicKey", "base64", 31],
    ["devicePublicKey", "base64", 33],
    ["recipientKey", "base64url", 1215],
    ["recipientKey", "base64url", 1217],
  ] as const)("rejects an invalid %s length (%s, %i bytes)", async (field, encoding, length) => {
    const { id } = await seedGrant("awg", `invalid-key-${length}`);
    const response = await call("POST", `/api/grants/${id}/vpn-profile`, {
      ...downloadBody,
      [field]: Buffer.alloc(length, 5).toString(encoding),
    });
    expect(response.status).toBe(422);
    expect(errorEnvelopeSchema.parse(await response.json())).toMatchObject({
      code: "validation",
      details: { issues: [{ path: field }] },
    });
    expect(await tasksForGrant(id)).toEqual([]);
  });

  async function seedPickup(login: string, hostOctet: number, expiresAt: Date) {
    const { id: grantId, personId } = await seedGrant("wg", login);
    const { id } = await db
      .insertInto("vpn_device")
      .values({
        grant_id: grantId,
        person_id: personId,
        system_id: systemId,
        endpoint: "wg",
        protocol: "wireguard",
        name: "Browser device",
        origin: "browser",
        public_key: encodedKey(hostOctet),
        address: `192.0.2.${hostOctet}`,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const sealed = Buffer.alloc(1150, 2);
    await db
      .insertInto("vpn_profile_pickup")
      .values({ device_id: id, person_id: personId, sealed, expires_at: expiresAt })
      .execute();
    return { id, personId, sealed };
  }

  it("serves a sealed browser profile once, even with concurrent pickup calls", async () => {
    const { id, personId, sealed } = await seedPickup(
      "available-vpn-pickup",
      200,
      new Date(clock.now().getTime() + 300_000),
    );
    const pickUp = () => call("POST", `/api/vpn/devices/${id}/pickup`);
    const [first, second] = await Promise.all([pickUp(), pickUp()]);
    const [claimed, repeated] = first.status === 200 ? [first, second] : [second, first];
    expect(claimed.status).toBe(200);
    expect(claimed.headers.get("Cache-Control")).toBe("no-store");
    expect(await claimed.json()).toEqual({ sealed: sealed.toString("base64url") });
    expect(repeated.status).toBe(404);
    expect(errorEnvelopeSchema.parse(await repeated.json()).code).toBe("not_found");
    expect(
      await db
        .selectFrom("vpn_profile_pickup")
        .select("device_id")
        .where("device_id", "=", id)
        .execute(),
    ).toEqual([]);
    const device = await db
      .selectFrom("vpn_device")
      .select("delivered_at")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(device.delivered_at).toEqual(clock.now());
    const events = await db
      .selectFrom("audit_event")
      .select(["actor_id", "details"])
      .where("object_type", "=", "vpn_device")
      .where("object_id", "=", id)
      .execute();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      actor_id: personId,
      details: { operation: "pickup_vpn_profile" },
    });
  });

  it("returns not_found for an expired pickup without consuming it", async () => {
    const { id } = await seedPickup("expired-vpn-pickup", 201, clock.now());
    const response = await call("POST", `/api/vpn/devices/${id}/pickup`);
    expect(response.status).toBe(404);
    expect(errorEnvelopeSchema.parse(await response.json()).code).toBe("not_found");
    expect(
      await db
        .selectFrom("vpn_profile_pickup")
        .select("device_id")
        .where("device_id", "=", id)
        .execute(),
    ).toEqual([{ device_id: id }]);
    const device = await db
      .selectFrom("vpn_device")
      .select("delivered_at")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(device.delivered_at).toBeNull();
  });

  it("keeps the mTLS and CA secrets out of the API profile even when the variables are supplied", () => {
    const apiConfig = configFor(testDb.appUrl, {
      FIXTURE_VPN_MTLS_KEY: "test mTLS key fixture",
      FIXTURE_VPN_CA_KEY: "test CA key fixture",
      FIXTURE_VPN_TLS_CRYPT: "test TLS crypt fixture",
    });
    expect(Object.keys(apiConfig.secrets.connectors)).toEqual([]);
  });

  it.each([
    ["extra fields and non-object bodies", "strict-vpn", [{ name: "Laptop" }, []]],
    [
      "public keys and private PEM",
      "key-upload",
      [{ publicKey: encodedKey(4) }, { publicKey: pem }],
    ],
  ] as const)("rejects %s before enqueuing a task", async (_label, login, bodies) => {
    const { id } = await seedGrant("wg", login);
    for (const body of bodies) {
      const response = await call("POST", `/api/grants/${id}/vpn-profile`, body);
      expect(response.status).toBe(422);
      const text = await response.text();
      expect(errorEnvelopeSchema.parse(JSON.parse(text)).code).toBe("validation");
      expect(text.includes("BEGIN PRIVATE KEY")).toBe(false);
    }
    expect(await tasksForGrant(id)).toEqual([]);
  });

  it("rejects raw keys and malformed JSON before enqueuing a task", async () => {
    const { id } = await seedGrant("wg", "raw-key-upload");
    for (const contentType of [
      "application/json",
      "application/octet-stream",
      "application/custom",
    ]) {
      const response = await app.handle(
        new Request(`https://dopusk.example.test/api/grants/${id}/vpn-profile`, {
          method: "POST",
          headers: { "content-type": contentType },
          body: pem,
        }),
      );
      expect(response.status).toBe(400);
      const text = await response.text();
      expect(errorEnvelopeSchema.parse(JSON.parse(text)).code).toBe("validation");
      expect(text.includes("BEGIN PRIVATE KEY")).toBe(false);
    }
    expect(await tasksForGrant(id)).toEqual([]);
  });

  it("accepts only active, unexpired grants on a profile-capable VPN endpoint", async () => {
    const samples = [
      {
        endpoint: "wg",
        login: "pending-vpn",
        status: "pending",
        code: 409,
        reason: "grant_not_active",
      },
      {
        endpoint: "wg",
        login: "expired-vpn",
        expiresAt: clock.now(),
        code: 409,
        reason: "grant_not_active",
      },
      { endpoint: "identity", login: "ordinary-access", code: 404 },
      { endpoint: "ovpn", login: "openvpn-access", code: 409, reason: "vpn_endpoint_unknown" },
    ] as const;
    for (const sample of samples) {
      const { id } = await seedGrant(
        sample.endpoint,
        sample.login,
        "status" in sample ? sample.status : "active",
        "expiresAt" in sample ? sample.expiresAt : null,
      );
      const response = await call("POST", `/api/grants/${id}/vpn-profile`);
      expect(response.status).toBe(sample.code);
      if ("reason" in sample) {
        expect(errorEnvelopeSchema.parse(await response.json()).details?.reason).toBe(
          sample.reason,
        );
      }
      expect(await tasksForGrant(id)).toEqual([]);
    }
  });

  it("serves public WireGuard and AmneziaWG parameters and drops invalid snapshot keys", async () => {
    for (const [endpoint, settings] of Object.entries({
      wg: connection.endpoints.wg,
      awg: connection.endpoints.awg,
    })) {
      const { id, personId } = await seedGrant(endpoint, `metadata-${endpoint}`);
      const protocol = settings.protocol;
      const path = `/api/grants/${id}/devices`;
      await db
        .insertInto("vpn_device")
        .values({
          grant_id: id,
          person_id: personId,
          system_id: systemId,
          endpoint,
          protocol,
          name: "Imported device",
          origin: "imported",
          address: "198.51.100.80",
          public_key: encodedKey(7),
        })
        .execute();
      await db
        .insertInto("external_object")
        .values({
          system_id: systemId,
          kind: "membership",
          parent_external_id: endpoint,
          external_id: holder.login,
          attrs: {
            devices: [
              {
                publicKey: encodedKey(7),
                address: "198.51.100.80",
                lastSeenAt: clock.now().toISOString(),
                hasPsk: true,
              },
            ],
          },
        })
        .execute();
      const reply = await call("GET", path);
      expect(reply.status).toBe(200);
      expect(vpnGrantDevicesResponseSchema.parse(await reply.json())).toMatchObject({
        items: [{ publicKey: encodedKey(7), lastSeenAt: clock.now().toISOString(), hasPsk: true }],
        endpoint: {
          protocol,
          publicKey: encodedKey(5),
          listenPort: 51820,
          publicAddress: settings.publicAddress,
          routes: settings.routes,
          ...(endpoint === "awg" ? { awg: { jc: 4 }, dns: ["198.51.100.53"], keepalive: 25 } : {}),
        },
      });

      const group = db
        .updateTable("external_object")
        .where("system_id", "=", systemId)
        .where("kind", "=", "group")
        .where("external_id", "=", endpoint);
      try {
        await group
          .set({ attrs: { protocol, server: { publicKey: pem, listenPort: 51820 } } })
          .execute();
        const invalid = await call("GET", path);
        expect(invalid.status).toBe(200);
        const invalidResult = vpnGrantDevicesResponseSchema.parse(await invalid.json());
        expect(invalidResult.endpoint === undefined).toBe(true);
        expect(invalidResult.items).toHaveLength(1);
      } finally {
        await group
          .set({ attrs: { protocol, server: { publicKey: encodedKey(5), listenPort: 51820 } } })
          .execute();
      }
    }
  });

  it("delivers parallel profile requests to distinct addresses and keeps the existing device", async () => {
    const { id } = await seedGrant("wg", "parallel-vpn");
    const path = `/api/grants/${id}/vpn-profile`;
    await runner.start();

    const first = await awaitTask(await accept(await call("POST", path)));
    expect(first).toMatchObject({ status: "done", operation: "issue_vpn_profile" });
    const firstDeviceId = deliveredDeviceId(first);
    const taskIds = await Promise.all([
      call("POST", path, {}).then(accept),
      call("POST", path, {}).then(accept),
    ]);
    expect(new Set(taskIds).size).toBe(2);
    const results = await Promise.all(taskIds.map(awaitTask));
    expect(results.map(({ status }) => status)).toEqual(["done", "done"]);

    const current = vpnGrantDevicesResponseSchema.parse(
      await (await call("GET", `/api/grants/${id}/devices`)).json(),
    );
    expect(current.items.map(({ id }) => String(id))).toContain(firstDeviceId);
    expect(new Set(current.items.map(({ address }) => address)).size).toBe(3);
    expect(gateway.peers.get(`wg:${holder.login}`)).toHaveLength(3);
    const limit = await call("POST", path, {});
    expect(limit.status).toBe(409);
    expect(errorEnvelopeSchema.parse(await limit.json()).details?.reason).toBe("vpn_device_limit");

    const revoked = await awaitTask(
      await accept(await call("DELETE", `/api/vpn/devices/${firstDeviceId}`)),
    );
    expect(revoked).toMatchObject({ status: "done", operation: "sync_grant" });
    const after = vpnGrantDevicesResponseSchema.parse(
      await (await call("GET", `/api/grants/${id}/devices`)).json(),
    );
    expect(after.items.map(({ id }) => String(id))).toEqual(
      results.map(deliveredDeviceId).sort((a, b) => Number(a) - Number(b)),
    );
    expect(gateway.peers.get(`wg:${holder.login}`)).toEqual(
      after.items.flatMap(({ publicKey }) => (publicKey ? [publicKey] : [])),
    );
  });

  it("queues OpenVPN email and P-384 browser orders and rejects invalid OpenVPN keys", async () => {
    const { id, personId } = await seedGrant("ovpn-mail", "openvpn-email-access");
    const emailResponse = await call("POST", `/api/grants/${id}/vpn-profile`, {
      delivery: "email",
    });
    expect(emailResponse.status).toBe(202);
    const accepted = taskAcceptedSchema.parse(await emailResponse.json());
    const task = await db
      .selectFrom("outbox_task")
      .select(["operation", "grant_id", "payload"])
      .where("id", "=", String(accepted.taskId))
      .executeTakeFirstOrThrow();
    expect(task).toEqual({
      operation: "issue_vpn_profile",
      grant_id: id,
      payload: { delivery: "email" },
    });

    const p384Spki = generateKeyPairSync("ec", { namedCurve: "secp384r1" }).publicKey.export({
      format: "der",
      type: "spki",
    });
    const ovpnDownloadBody = {
      ...downloadBody,
      deviceName: "OpenVPN laptop",
      devicePublicKey: p384Spki.toString("base64"),
    };
    const downloadResponse = await call("POST", `/api/grants/${id}/vpn-profile`, ovpnDownloadBody);
    expect(downloadResponse.status).toBe(202);
    const downloadAccepted = taskAcceptedSchema.parse(await downloadResponse.json());
    const downloadTask = await db
      .selectFrom("outbox_task")
      .select(["operation", "grant_id", "requested_by", "payload"])
      .where("id", "=", String(downloadAccepted.taskId))
      .executeTakeFirstOrThrow();
    expect(downloadTask).toEqual({
      operation: "issue_vpn_profile",
      grant_id: id,
      requested_by: personId,
      payload: ovpnDownloadBody,
    });

    const p256Spki = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
      .publicKey.export({ format: "der", type: "spki" })
      .toString("base64");
    const badPrefix = Buffer.from(p384Spki);
    badPrefix[2] = (badPrefix[2] ?? 0) ^ 1;
    const tasksBefore = await tasksForGrant(id);
    for (const invalidKey of [encodedKey(5), p256Spki, badPrefix.toString("base64")]) {
      const invalid = await call("POST", `/api/grants/${id}/vpn-profile`, {
        ...downloadBody,
        devicePublicKey: invalidKey,
      });
      expect(invalid.status).toBe(422);
      expect(errorEnvelopeSchema.parse(await invalid.json())).toMatchObject({
        code: "validation",
        details: { issues: [{ path: "devicePublicKey" }] },
      });
    }
    expect(await tasksForGrant(id)).toEqual(tasksBefore);

    const { id: bareId } = await seedGrant("ovpn", "openvpn-bare-download");
    const bareDownload = await call("POST", `/api/grants/${bareId}/vpn-profile`, ovpnDownloadBody);
    expect(bareDownload.status).toBe(409);
    expect(errorEnvelopeSchema.parse(await bareDownload.json()).details?.reason).toBe(
      "vpn_endpoint_unknown",
    );
    expect(await tasksForGrant(bareId)).toEqual([]);

    const { id: wgId } = await seedGrant("wg", "wg-reject-p384");
    const wgWithP384 = await call("POST", `/api/grants/${wgId}/vpn-profile`, ovpnDownloadBody);
    expect(wgWithP384.status).toBe(422);
    expect(errorEnvelopeSchema.parse(await wgWithP384.json())).toMatchObject({
      code: "validation",
      details: { issues: [{ path: "devicePublicKey" }] },
    });
    expect(await tasksForGrant(wgId)).toEqual([]);
  });

  it("serves public OpenVPN endpoint metadata and drops invalid OpenVPN snapshots", async () => {
    const { id } = await seedGrant("ovpn-mail", "metadata-ovpn-mail");
    const path = `/api/grants/${id}/devices`;
    const reply = await call("GET", path);
    expect(reply.status).toBe(200);
    expect(vpnGrantDevicesResponseSchema.parse(await reply.json())).toMatchObject({
      items: [],
      endpoint: {
        protocol: "openvpn",
        publicAddress: "vpn.example.test:1194",
        proto: "udp",
        controlChannel: "tls-crypt",
        serverCa: certificate,
      },
    });

    const group = db
      .updateTable("external_object")
      .where("system_id", "=", systemId)
      .where("kind", "=", "group")
      .where("external_id", "=", "ovpn-mail");
    try {
      await group.set({ attrs: { protocol: "openvpn", server: { serverCa: pem } } }).execute();
      const invalid = await call("GET", path);
      expect(invalid.status).toBe(200);
      const invalidResult = vpnGrantDevicesResponseSchema.parse(await invalid.json());
      expect(invalidResult.endpoint === undefined).toBe(true);
      expect(invalidResult.items).toEqual([]);
    } finally {
      await group
        .set({ attrs: { protocol: "openvpn", server: { serverCa: certificate } } })
        .execute();
    }
  });
});
