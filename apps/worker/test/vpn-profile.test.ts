import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createHash, generateKeyPairSync, randomBytes, X509Certificate } from "node:crypto";
import { loadConfig, NOTIFY_EMAIL_CHANNEL } from "@dopusk/config";
import {
  type ConnectorAccount,
  ConnectorError,
  ConnectorSecretRejectedError,
  type GrantOptions,
  type MutationResult,
} from "@dopusk/connector-kit";
import { FakeConnector } from "@dopusk/connector-kit/testing";
import { createOpenVpnCa, createOpenVpnCaSigner, renderProfileQrPng } from "@dopusk/connector-vpn";
import {
  openProfile,
  VPN_PRIVATE_KEY_PLACEHOLDER,
  type VpnProfileRecipient,
} from "@dopusk/connector-vpn/schema";
import { enqueueOutboxTask, type OutboxTaskInput, TaskError } from "@dopusk/core";
import { createApiBoss, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { renderNotification, type VpnProfileEmail } from "@dopusk/notify";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { createWorker } from "../src/index";

const clock = new ManualClock("2026-06-01T12:00:00.000Z");
const certificate = "-----BEGIN CERTIFICATE-----\nZml4dHVyZQ==\n-----END CERTIFICATE-----";
const serverPublicKey = Buffer.alloc(32, 3).toString("base64");
const ovpnCa = createOpenVpnCa({ commonName: "Fixture OpenVPN CA", now: clock.now() });
const ovpnCaCert = new X509Certificate(ovpnCa.certificate);
const ovpnCaFingerprint = ovpnCaCert.fingerprint256.replaceAll(":", "").toLowerCase();
const ovpnCaPassphrase = "fixture-openvpn-ca-passphrase";
const ovpnCaKeyPem = ovpnCa.privateKey
  .export({
    format: "pem",
    type: "pkcs8",
    cipher: "aes-256-cbc",
    passphrase: ovpnCaPassphrase,
  })
  .toString();
const ovpnServerCa = createOpenVpnCa({ commonName: "Fixture OpenVPN Server CA", now: clock.now() });
const ovpnTlsCryptSecret = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const ovpnTlsCryptKey = [
  "#",
  "# 2048 bit OpenVPN static key",
  "#",
  "-----BEGIN OpenVPN Static key V1-----",
  ovpnTlsCryptSecret,
  "-----END OpenVPN Static key V1-----",
].join("\n");

function pemBody(pem: string): string {
  return pem
    .split(/\r?\n/)
    .filter((line) => line.length > 0 && !line.startsWith("-----"))
    .join("\n");
}

function recipient(login: string): string {
  return `${login}@example.test`;
}

function profileKeys(profile: string): [string, string] {
  const privateKey = /^PrivateKey = (\S+)$/m.exec(profile)?.[1];
  const psk = /^PresharedKey = (\S+)$/m.exec(profile)?.[1];
  if (!privateKey || !psk) throw new Error("Profile keys are missing");
  return [privateKey, psk];
}

async function pickupRecipient(): Promise<VpnProfileRecipient> {
  const subtle = crypto.subtle as SubtleCrypto & {
    generateKey(
      algorithm: "ML-KEM-768",
      extractable: false,
      usages: ["decapsulateBits"],
    ): Promise<CryptoKeyPair>;
    exportKey(format: "raw-public", key: CryptoKey): Promise<ArrayBuffer>;
  };
  const mlKem = await subtle.generateKey("ML-KEM-768", false, ["decapsulateBits"]);
  const x25519 = await crypto.subtle.generateKey("X25519", false, ["deriveBits"]);
  return {
    publicKey: Buffer.concat([
      Buffer.from(await subtle.exportKey("raw-public", mlKem.publicKey)),
      Buffer.from(await crypto.subtle.exportKey("raw", x25519.publicKey)),
    ]),
    mlKemPrivateKey: mlKem.privateKey,
    x25519PrivateKey: x25519.privateKey,
  };
}

class Gateway extends FakeConnector {
  readonly applied = new Map<string, (readonly string[])[]>();
  readonly active = new Map<string, Map<string, string>>();
  readonly openVpnApplied = new Map<string, (readonly string[])[]>();
  readonly openVpnActive = new Map<string, Map<string, { commonName: string; notAfter: Date }>>();
  readonly openVpnRevoked = new Set<string>();
  readonly openVpnSigned: string[] = [];
  readonly rejected = new Set<string>();
  readonly loseConfirmation = new Set<string>();
  readonly retryBrowser = new Map<string, { id: string; psk: string } | null>();
  readonly retryOpenVpnBrowser = new Set<string>();
  readonly offline = new Set<string>();
  private readonly openVpnSigner = createOpenVpnCaSigner(
    ovpnCaKeyPem,
    ovpnCaPassphrase,
    ovpnCa.certificate,
  );

  issueOpenVpnCertificate({
    endpoint,
    commonName,
    publicKey,
    now,
    days,
  }: {
    endpoint: string;
    commonName: string;
    publicKey: Uint8Array;
    now: Date;
    days?: number;
  }) {
    if (endpoint !== "ovpn-profile") {
      throw new ConnectorError("permanent", "group_missing", "Unknown OpenVPN endpoint");
    }
    this.openVpnSigned.push(commonName);
    const signed = this.openVpnSigner.signClient({ commonName, publicKey, now, days });
    return { ...signed, controlChannelKey: ovpnTlsCryptKey };
  }

  openVpnControlChannelKey(endpoint: string) {
    if (endpoint !== "ovpn-profile") {
      throw new ConnectorError("permanent", "group_missing", "Unknown OpenVPN endpoint");
    }
    return ovpnTlsCryptKey;
  }

  override async grant(
    account: ConnectorAccount,
    ref: Parameters<FakeConnector["grant"]>[1],
    options?: GrantOptions,
  ): Promise<MutationResult> {
    if (this.rejected.has(account.externalId)) {
      throw new ConnectorSecretRejectedError("VPN client certificate rejected");
    }
    if (this.offline.has(account.externalId)) {
      throw new ConnectorError("retryable", "system_unavailable", "VPN gateway is offline");
    }
    if (ref.object === "ovpn-profile" || ref.object === "ovpn") {
      const current =
        this.openVpnActive.get(account.externalId) ??
        new Map<string, { commonName: string; notAfter: Date }>();
      const next = new Map<string, { commonName: string; notAfter: Date }>();
      for (const device of options?.devices ?? []) {
        if (device.protocol !== "openvpn" || !device.certificate) {
          throw new Error("Unexpected VPN protocol");
        }
        const { serial, notAfter, commonName } = device.certificate;
        if (this.openVpnRevoked.has(serial)) {
          throw new ConnectorError("permanent", "system_denied", "credential_revoked");
        }
        next.set(serial, {
          commonName: commonName ?? `${account.externalId}.${device.id}`,
          notAfter,
        });
      }
      for (const serial of current.keys()) {
        if (!next.has(serial)) this.openVpnRevoked.add(serial);
      }
      this.openVpnActive.set(account.externalId, next);
      const history = this.openVpnApplied.get(account.externalId) ?? [];
      history.push([...next.keys()]);
      this.openVpnApplied.set(account.externalId, history);
      if (this.retryOpenVpnBrowser.delete(account.externalId)) {
        throw new ConnectorError("retryable", "system_unavailable", ovpnTlsCryptKey);
      }
      if (this.loseConfirmation.delete(account.externalId)) {
        this.offline.add(account.externalId);
        throw new ConnectorError("retryable", "system_unavailable", "VPN gateway did not confirm");
      }
      return { result: "changed" };
    }
    const current = this.active.get(account.externalId) ?? new Map<string, string>();
    const next = new Map<string, string>();
    for (const device of options?.devices ?? []) {
      if (device.protocol === "openvpn") throw new Error("Unexpected VPN protocol");
      if (device.reserved) {
        const installedPsk = current.get(device.publicKey);
        if (installedPsk) next.set(device.publicKey, installedPsk);
        continue;
      }
      const psk = device.presharedKey ?? current.get(device.publicKey);
      if (!psk) throw new Error("A new peer needs a PSK");
      next.set(device.publicKey, psk);
    }
    this.active.set(account.externalId, next);
    const history = this.applied.get(account.externalId) ?? [];
    history.push([...next.keys()]);
    this.applied.set(account.externalId, history);
    if (this.retryBrowser.get(account.externalId) === null) {
      const applied = options?.devices?.[0];
      if (applied?.protocol !== "wireguard" || !applied.presharedKey) {
        throw new Error("Browser peer was not applied with a PSK");
      }
      this.retryBrowser.set(account.externalId, { id: applied.id, psk: applied.presharedKey });
      throw new ConnectorError("retryable", "system_unavailable", applied.presharedKey);
    }
    if (this.loseConfirmation.delete(account.externalId)) {
      this.offline.add(account.externalId);
      throw new ConnectorError("retryable", "system_unavailable", "VPN gateway did not confirm");
    }
    return { result: "changed" };
  }
}

class Identity extends FakeConnector {
  readonly invitations: string[] = [];

  async resendUpdatePasswordEmail(account: ConnectorAccount): Promise<void> {
    this.invitations.push(account.externalId);
  }
}

type Delivery =
  | {
      readonly protocol: "wg" | "awg";
      readonly keys: [string, string];
      readonly activePskMatches: boolean;
      readonly qrMatches: boolean;
    }
  | {
      readonly protocol: "ovpn";
      readonly profile: string;
      readonly privateKey: string;
      readonly certPem: string;
      readonly serial: string;
      readonly activeSerialMatches: boolean;
      readonly hasQr: boolean;
    };

function extractPemBlock(profile: string, tag: string): string {
  const match = new RegExp(`<${tag}>\\n([\\s\\S]+?)\\n<\\/${tag}>`).exec(profile);
  if (!match?.[1]) throw new Error(`Missing <${tag}> block in OpenVPN profile`);
  return match[1];
}

describe("VPN profile worker", () => {
  let tdb: TestDatabase;
  let apiBoss: ReturnType<typeof createApiBoss>;
  let worker: ReturnType<typeof createWorker>;
  let entitlementId: string;
  let amneziaEntitlementId: string;
  let openVpnEntitlementId: string;
  let openVpnEmailEntitlementId: string;
  let systemId: string;
  let identityId: string;
  const gateway = new Gateway({ capabilities: ["devices"] });
  const identity = new Identity();
  const accountNames = new Map<string, string>();
  const deliveries = new Map<string, Delivery[]>();
  const failures = new Map<string, TaskError["kind"]>();
  const logs: [string, unknown][] = [];

  async function sendProfile(message: VpnProfileEmail) {
    const login = message.to.slice(0, message.to.indexOf("@"));
    const account = accountNames.get(login) ?? login;
    const history = deliveries.get(message.to) ?? [];
    if (message.protocol === "ovpn") {
      const certPem = extractPemBlock(message.profile, "cert");
      const privateKey = extractPemBlock(message.profile, "key");
      const serial = new X509Certificate(certPem).serialNumber.toLowerCase();
      history.push({
        protocol: "ovpn",
        profile: message.profile,
        privateKey,
        certPem,
        serial,
        activeSerialMatches: gateway.openVpnActive.get(account)?.has(serial) === true,
        hasQr: message.qrPng !== undefined,
      });
    } else {
      const keys = profileKeys(message.profile);
      history.push({
        protocol: message.protocol,
        keys,
        activePskMatches: [...(gateway.active.get(account)?.values() ?? [])].includes(keys[1]),
        qrMatches: message.qrPng?.equals(renderProfileQrPng(message.profile)) === true,
      });
    }
    deliveries.set(message.to, history);

    const fail = failures.get(message.to);
    if (fail) {
      failures.delete(message.to);
      throw new TaskError(fail, message.profile, {
        code: fail === "retryable" ? "smtp_unavailable" : "smtp_rejected",
      });
    }
  }

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
    const { id } = await tdb.appDb
      .insertInto("target_system")
      .values({ code: "gateway", name: "Gateway", connector_type: "vpn", mark: 0 })
      .returning("id")
      .executeTakeFirstOrThrow();
    systemId = id;
    ({ id: identityId } = await tdb.appDb
      .insertInto("target_system")
      .values({ code: "identity", name: "Identity", connector_type: "keycloak", mark: 0 })
      .returning("id")
      .executeTakeFirstOrThrow());
    const addEntitlement = (code: string, name: string, endpoint: string) =>
      tdb.appDb
        .insertInto("entitlement")
        .values({ system_id: systemId, code, name, external_ref: { object: endpoint } })
        .returning("id")
        .executeTakeFirstOrThrow();
    ({ id: entitlementId } = await addEntitlement("wireguard", "WireGuard", "wg"));
    ({ id: amneziaEntitlementId } = await addEntitlement("amneziawg", "AmneziaWG", "awg"));
    ({ id: openVpnEntitlementId } = await addEntitlement("openvpn", "OpenVPN", "ovpn"));
    ({ id: openVpnEmailEntitlementId } = await addEntitlement(
      "openvpn-profile",
      "OpenVPN Profile",
      "ovpn-profile",
    ));
    await tdb.appDb
      .insertInto("external_object")
      .values([
        {
          system_id: systemId,
          kind: "group",
          external_id: "wg",
          attrs: {
            protocol: "wireguard",
            server: { publicKey: serverPublicKey, listenPort: 51820 },
          },
        },
        {
          system_id: systemId,
          kind: "group",
          external_id: "awg",
          attrs: {
            protocol: "amneziawg",
            server: { publicKey: serverPublicKey, listenPort: 51821, awg: { jc: 4 } },
          },
        },
        {
          system_id: systemId,
          kind: "group",
          external_id: "ovpn-profile",
          attrs: {
            protocol: "openvpn",
            server: { serverCa: ovpnServerCa.certificate },
          },
        },
      ])
      .execute();

    const config = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        DOPUSK_APP_BASE_URL: "https://dopusk.example.test",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "identity",
        VPN_AGENT_KEY: "test fixture",
        VPN_OPENVPN_CA_KEY: ovpnCaKeyPem,
        VPN_OPENVPN_CA_PASSPHRASE: ovpnCaPassphrase,
        VPN_OPENVPN_TLS_CRYPT: ovpnTlsCryptKey,
        IDENTITY_CLIENT_SECRET: "test fixture",
      },
      {
        profile: "worker",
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
              code: "identity",
              name: "Identity",
              type: "keycloak",
              connection: { baseUrl: "https://idp.example.test", realm: "main" },
              secrets: { clientSecret: "IDENTITY_CLIENT_SECRET" },
            },
            {
              code: "gateway",
              name: "Gateway",
              type: "vpn",
              connection: {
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
                    addressPool: "192.0.2.0/24",
                    publicAddress: "vpn.example.test:51821",
                    routes: ["198.51.100.0/24"],
                  },
                  ovpn: { protocol: "openvpn", caCertificate: certificate },
                  "ovpn-profile": {
                    protocol: "openvpn",
                    caCertificate: ovpnCa.certificate,
                    publicAddress: "vpn.example.test:1194",
                    proto: "udp",
                    serverName: "vpn-server.example.test",
                    clientOptions: ["persist-key", "persist-tun", "data-ciphers AES-256-GCM"],
                    controlChannel: "tls-crypt",
                    certLifetimeDays: 30,
                    maxDevicesPerPerson: 3,
                  },
                },
              },
              secrets: {
                agentClientKeyEnv: "VPN_AGENT_KEY",
                openvpnCaKeyEnv: "VPN_OPENVPN_CA_KEY",
                openvpnCaKeyPassphraseEnv: "VPN_OPENVPN_CA_PASSPHRASE",
                openvpnTlsCryptKeyEnv: "VPN_OPENVPN_TLS_CRYPT",
              },
            },
          ],
          notify: {
            channels: [{ name: "ops", adapter: "none" }],
            routes: { "*": "ops" },
            email: {
              enabled: true,
              from: "noreply@example.com",
              smtp: { host: "127.0.0.1", port: 1, security: "none" },
            },
          },
        }),
      },
    );
    apiBoss = createApiBoss(tdb.appUrl);
    await apiBoss.start();
    worker = createWorker({
      config,
      db: tdb.appDb,
      clock,
      resolveConnector: (code) => (code === "identity" ? identity : gateway),
      sendVpnProfile: sendProfile,
      schedules: [],
      port: 0,
      hostname: "127.0.0.1",
      pollingIntervalSeconds: 0.5,
      logger: {
        info: (message, details) => logs.push([message, details]),
        error: (message, details) => logs.push([message, details]),
        warn: (message, details) => logs.push([message, details]),
        debug: (message, details) => logs.push([message, details]),
        fatal: (message, details) => logs.push([message, details]),
      },
    });
    await worker.start();
    await worker.boss.offWork("notify");
  }, 120_000);

  afterAll(async () => {
    await worker?.stop();
    await apiBoss?.stop();
    await tdb?.stop();
  }, 60_000);

  async function issue(
    login: string,
    status = "pending",
    grantStatus = "active",
    retryLimit = 1,
    identityAccount?: { signedIn: boolean },
    payload?: Extract<OutboxTaskInput, { operation: "issue_vpn_profile" }>["payload"] | null,
    targetEntitlement = entitlementId,
    email = recipient(login),
  ) {
    const { id: personId } = await tdb.appDb
      .insertInto("person")
      .values({
        login,
        full_name: login,
        email,
        status,
        disabled_at: status === "disabled" ? clock.now() : null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    if (identityAccount) {
      await tdb.appDb
        .insertInto("external_account")
        .values({
          person_id: personId,
          system_id: identityId,
          external_id: login,
          login,
        })
        .execute();
      if (identityAccount.signedIn) {
        await tdb.appDb
          .insertInto("auth_user")
          .values({
            id: login,
            name: login,
            email,
            email_verified: true,
            person_id: personId,
            locale: "en",
          })
          .execute();
      }
    }
    const account = accountNames.get(login);
    if (account) {
      await tdb.appDb
        .insertInto("external_account")
        .values({
          person_id: personId,
          system_id: systemId,
          external_id: account,
          login: account,
        })
        .execute();
    }
    const { id: grantId } = await tdb.appDb
      .insertInto("access_grant")
      .values({
        person_id: personId,
        entitlement_id: targetEntitlement,
        origin: "bootstrap",
        status: grantStatus,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const task = await tdb.appDb.transaction().execute(async (trx) => {
      const task = await enqueueOutboxTask(trx, apiBoss, {
        operation: "issue_vpn_profile",
        grantId,
        payload: payload ?? undefined,
        retryLimit,
        retryDelaySeconds: 0,
        retryBackoff: false,
      });
      if (payload === null) {
        await trx
          .updateTable("outbox_task")
          .set({ payload: {} })
          .where("id", "=", task.id)
          .execute();
      }
      return task;
    });
    expect(task.grantId).toBe(grantId);
    return { grantId, taskId: task.id, personId };
  }

  async function awaitTask(taskId: string) {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const row = await tdb.appDb
        .selectFrom("outbox_task")
        .selectAll()
        .where("id", "=", taskId)
        .executeTakeFirstOrThrow();
      if (row.status !== "queued") return row;
      await Bun.sleep(50);
    }
    throw new Error("VPN profile task did not settle");
  }

  async function expectSecretsAbsent(secrets: readonly string[]) {
    const expanded = [
      ...new Set(
        secrets.flatMap((secret) => {
          const escaped = JSON.stringify(secret).slice(1, -1);
          const body = secret.includes("-----BEGIN ") ? pemBody(secret) : "";
          const escapedBody = body ? JSON.stringify(body).slice(1, -1) : "";
          return [secret, escaped, body, escapedBody].filter((value) => value.length > 0);
        }),
      ),
    ];
    const { rows } = await tdb.ownerPool.query<{ identifier: string }>(
      `SELECT format('%I.%I', schemaname, tablename) AS identifier
        FROM pg_tables WHERE schemaname IN ('public', 'pgboss')`,
    );
    expect(rows.length).toBeGreaterThan(0);
    const leakedTables: string[] = [];
    for (const { identifier } of rows) {
      const result = await tdb.ownerPool.query<{ found: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM ${identifier} AS record WHERE EXISTS (
          SELECT 1 FROM unnest($1::text[]) AS secret(value)
          WHERE strpos(row_to_json(record)::text, secret.value) > 0
        )) AS found`,
        [expanded],
      );
      if (result.rows[0]?.found) leakedTables.push(identifier);
    }
    expect(leakedTables).toEqual([]);
    const recorded = JSON.stringify(logs);
    expect(expanded.some((secret) => recorded.includes(secret))).toBe(false);
  }

  function devices(grantId: string) {
    return tdb.appDb
      .selectFrom("vpn_device")
      .select([
        "id",
        "public_key",
        "address",
        "cert_serial",
        "certificate",
        "cert_not_after",
        "cert_issuer",
        "revoked_at",
        "delivered_at",
      ])
      .where("grant_id", "=", grantId)
      .orderBy("id")
      .execute();
  }

  async function awaitRevocation(grantId: string) {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const [device] = await devices(grantId);
      if (device?.revoked_at) return device;
      await Bun.sleep(50);
    }
    throw new Error("Undelivered VPN device was not revoked");
  }

  async function awaitFailureNotice(taskId: string, fromLog?: number) {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const cleanupFailed =
        fromLog !== undefined &&
        logs.slice(fromLog).some(([message]) => message === "outbox failure handler failed");
      const notice = await tdb.appDb
        .selectFrom("notification")
        .select(["event", "payload"])
        .where("dedupe_key", "=", `vpn.profile_failed:${taskId}`)
        .executeTakeFirst();
      if (notice || cleanupFailed) return notice;
      await Bun.sleep(50);
    }
    throw new Error("VPN failure notice did not settle");
  }

  it("reports a rejected gateway client certificate", async () => {
    const login = "profile-certificate";
    gateway.rejected.add(login);
    const { taskId } = await issue(login);
    expect(await awaitFailureNotice(taskId)).toMatchObject({
      event: "vpn.profile_failed",
      payload: { reasonCode: "system_denied" },
    });
    const notice = await tdb.appDb
      .selectFrom("notification")
      .select(["event", "payload"])
      .where("dedupe_key", "=", "secret.rejected:gateway:2026-06-01")
      .executeTakeFirst();
    expect(notice).toMatchObject({
      event: "secret.rejected",
      payload: { systemName: "Gateway" },
    });
  });

  it("alerts while the gateway is offline and retries revocation when it recovers", async () => {
    const login = "profile-gateway-offline";
    gateway.loseConfirmation.add(login);
    const fromLog = logs.length;
    const { taskId, grantId } = await issue(login, "pending", "active", 0);
    try {
      expect(await awaitFailureNotice(taskId, fromLog)).toMatchObject({
        event: "vpn.profile_failed",
        payload: { reasonCode: "system_unavailable" },
      });
      expect(gateway.active.get(login)?.size).toBe(1);
      expect(await devices(grantId)).toHaveLength(0);
      expect(deliveries.has(recipient(login))).toBe(false);
    } finally {
      gateway.offline.delete(login);
    }

    const deadline = Date.now() + 10_000;
    while (gateway.active.get(login)?.size && Date.now() < deadline) await Bun.sleep(50);
    expect(gateway.active.get(login)?.size).toBe(0);
  });

  it("applies the device and its PSK before sending the profile and QR", async () => {
    const login = "profile-first";
    const account = "linked-profile-account";
    accountNames.set(login, account);
    const { grantId, taskId } = await issue(login);
    expect(await awaitTask(taskId)).toMatchObject({
      status: "done",
      payload: { delivery: "email" },
    });

    const mail = deliveries.get(recipient(login)) ?? [];
    expect(mail.length).toBe(1);
    const sent = mail[0];
    if (!sent || sent.protocol === "ovpn") throw new Error("Expected tunnel delivery");
    expect(sent.activePskMatches).toBe(true);
    expect(sent.qrMatches).toBe(true);
    const [device] = await devices(grantId);
    expect(device?.delivered_at).toEqual(clock.now());
    expect(gateway.applied.get(account)).toEqual([[device?.public_key ?? "missing"]]);
  });

  it("fails a stored profile payload without a delivery mode", async () => {
    const login = "profile-missing-delivery";
    const { taskId } = await issue(login, "pending", "active", 1, undefined, null);
    expect(await awaitTask(taskId)).toMatchObject({
      status: "failed",
      attempts: 1,
      result: { kind: "permanent", code: "system_denied" },
    });
    expect(deliveries.has(recipient(login))).toBe(false);
  });

  it.each(["wireguard", "amneziawg"] as const)(
    "seals a %s profile with the browser key placeholder and keeps secrets out of storage and logs",
    async (protocol) => {
      const login = `profile-download-${protocol}`;
      const receiver = await pickupRecipient();
      const pair = generateKeyPairSync("x25519");
      const publicKey = Buffer.from(pair.publicKey.export({ format: "jwk" }).x ?? "", "base64url");
      const privateKey = Buffer.from(
        pair.privateKey.export({ format: "jwk" }).d ?? "",
        "base64url",
      );
      const payload = {
        delivery: "download",
        deviceName: "Browser device",
        devicePublicKey: publicKey.toString("base64"),
        recipientKey: Buffer.from(receiver.publicKey).toString("base64url"),
      } as const;
      const { grantId, taskId, personId } = await issue(
        login,
        "active",
        "active",
        1,
        undefined,
        payload,
        protocol === "wireguard" ? entitlementId : amneziaEntitlementId,
      );
      const task = await awaitTask(taskId);
      expect(task.status).toBe("done");
      const device = await tdb.appDb
        .selectFrom("vpn_device")
        .selectAll()
        .where("grant_id", "=", grantId)
        .executeTakeFirstOrThrow();
      expect(device).toMatchObject({
        origin: "browser",
        protocol,
        name: payload.deviceName,
        public_key: payload.devicePublicKey,
        delivered_at: null,
        revoked_at: null,
      });
      expect(task.result).toEqual({ deviceId: device.id });
      const pickup = await tdb.appDb
        .selectFrom("vpn_profile_pickup")
        .selectAll()
        .where("device_id", "=", device.id)
        .executeTakeFirstOrThrow();
      expect(pickup.person_id).toBe(personId);
      expect(pickup.expires_at.getTime() - clock.now().getTime()).toBe(300_000);

      const context = {
        deviceId: device.id,
        grantId,
        taskId,
        personId,
        deviceKeyFingerprint: createHash("sha256").update(publicKey).digest("hex"),
      };
      const profile = await openProfile(pickup.sealed, receiver, context);
      const [key, psk] = profileKeys(profile);
      expect(key === VPN_PRIVATE_KEY_PLACEHOLDER).toBe(true);
      expect(/^Jc = 4$/m.test(profile)).toBe(protocol === "amneziawg");
      expect(profile.includes(privateKey.toString("base64"))).toBe(false);
      expect((gateway.active.get(login)?.get(payload.devicePublicKey) ?? "") === psk).toBe(true);
      const otherReceiver = await pickupRecipient();
      await expect(openProfile(pickup.sealed, otherReceiver, context)).rejects.toThrow();
      expect(deliveries.has(recipient(login))).toBe(false);
      const audit = await tdb.appDb
        .selectFrom("audit_event")
        .select("details")
        .where("action", "=", "vpn_profile.issued")
        .where("object_id", "=", device.id)
        .executeTakeFirstOrThrow();
      expect(audit.details).toMatchObject({ delivery: "download", taskId });
      const notices = await tdb.appDb
        .selectFrom("notification")
        .select(["id", "channel", "recipient_id", "event", "payload"])
        .where("event", "=", "vpn.device_created")
        .where(({ eb, or }) =>
          or([
            eb("dedupe_key", "=", `vpn.device_created:${device.id}`),
            eb("dedupe_key", "like", `vpn.device_created:${device.id}:%`),
          ]),
        )
        .execute();
      expect(notices).toHaveLength(1);
      const [notice] = notices;
      if (!notice) throw new Error("Browser issuance did not enqueue a notification");
      expect(notice).toMatchObject({
        channel: NOTIFY_EMAIL_CHANNEL,
        recipient_id: personId,
        payload: { grantId, deviceId: device.id, deviceName: payload.deviceName },
      });
      const noticeTask = await tdb.appDb
        .selectFrom("outbox_task")
        .select("status")
        .where("operation", "=", "notify")
        .where("notification_id", "=", notice.id)
        .executeTakeFirstOrThrow();
      expect(noticeTask.status).toBe("queued");
      for (const locale of ["en", "ru"] as const) {
        const email = renderNotification({
          event: notice.event,
          payload: notice.payload,
          channel: notice.channel,
          locale,
          baseUrl: "https://dopusk.example.test",
          occurredAt: clock.now(),
        });
        expect(email.body).toContain(payload.deviceName);
        expect(email.link).toBe("https://dopusk.example.test/access");
      }
      await expectSecretsAbsent([psk, privateKey.toString("base64")]);
    },
  );

  it("retries an applied browser device with the same id and a fresh PSK after losing confirmation", async () => {
    const login = "browser-retry";
    const receiver = await pickupRecipient();
    const pair = generateKeyPairSync("x25519");
    const publicKey = Buffer.from(pair.publicKey.export({ format: "jwk" }).x ?? "", "base64url");
    gateway.retryBrowser.set(login, null);
    const { grantId, taskId } = await issue(login, "active", "active", 1, undefined, {
      delivery: "download",
      deviceName: "Retry device",
      devicePublicKey: publicKey.toString("base64"),
      recipientKey: Buffer.from(receiver.publicKey).toString("base64url"),
    });
    const task = await awaitTask(taskId);
    expect(task.status).toBe("done");
    expect(task.attempts).toBe(2);
    const first = gateway.retryBrowser.get(login);
    if (!first) throw new Error("The test did not interrupt the first gateway update");
    const issued = await devices(grantId);
    expect(issued).toHaveLength(1);
    expect(issued[0]?.id).toBe(first.id);
    expect(task.result).toEqual({ deviceId: first.id });
    expect(gateway.applied.get(login)).toEqual([
      [publicKey.toString("base64")],
      [publicKey.toString("base64")],
    ]);
    const finalPsk = gateway.active.get(login)?.get(publicKey.toString("base64"));
    if (!finalPsk) throw new Error("The retried peer has no PSK");
    expect(finalPsk === first.psk).toBe(false);
    await expectSecretsAbsent([first.psk, finalPsk]);
  });

  it.each(["unapplied", "applied"] as const)(
    "syncs other devices with an %s browser reservation",
    async (state) => {
      const applied = state === "applied";
      const login = `browser-sync-${state}`;
      accountNames.set(login, login);
      const { grantId, personId, taskId } = await issue(login, "active");
      expect((await awaitTask(taskId)).status).toBe("done");
      const [existing] = await devices(grantId);
      if (!existing) throw new Error("The test did not issue the initial peer");
      const pair = generateKeyPairSync("x25519");
      const publicKey = Buffer.from(
        pair.publicKey.export({ format: "jwk" }).x ?? "",
        "base64url",
      ).toString("base64");
      await tdb.appDb
        .insertInto("vpn_device")
        .values({
          grant_id: grantId,
          person_id: personId,
          system_id: systemId,
          endpoint: "wg",
          protocol: "wireguard",
          name: "Reserved browser device",
          origin: "browser",
          public_key: publicKey,
          address: applied ? "192.0.2.241" : "192.0.2.240",
          created_at: clock.now(),
        })
        .execute();
      const current = gateway.active.get(login);
      if (!current) throw new Error("The test did not apply the initial peer");
      const psk = randomBytes(32).toString("base64");
      if (applied) current.set(publicKey, psk);

      const sync = await tdb.appDb.transaction().execute(async (trx) => {
        await trx
          .updateTable("vpn_device")
          .set({ revoked_at: clock.now() })
          .where("id", "=", existing.id)
          .execute();
        return enqueueOutboxTask(trx, apiBoss, {
          operation: "sync_grant",
          grantId,
          grantStatus: "active",
          retryLimit: 0,
        });
      });
      expect((await awaitTask(sync.id)).status).toBe("done");
      expect([...(gateway.active.get(login)?.keys() ?? [])]).toEqual(applied ? [publicKey] : []);
      if (applied) expect(gateway.active.get(login)?.get(publicKey) === psk).toBe(true);
    },
  );

  it.each([31, 32, 33])(
    "rejects an invalid %i-byte browser key before applying a peer",
    async (size) => {
      const login = `browser-invalid-${size}`;
      const receiver = await pickupRecipient();
      const publicKey = Buffer.alloc(size);
      publicKey[0] = 1;
      const { grantId, taskId } = await issue(login, "active", "active", 1, undefined, {
        delivery: "download",
        deviceName: "Invalid device",
        devicePublicKey: publicKey.toString("base64"),
        recipientKey: Buffer.from(receiver.publicKey).toString("base64url"),
      });
      expect(await awaitTask(taskId)).toMatchObject({
        status: "failed",
        attempts: 1,
        result: { kind: "permanent", code: "system_denied" },
      });
      expect(await devices(grantId)).toEqual([]);
      expect(gateway.applied.has(login)).toBe(false);
    },
  );

  it.each(["ML-KEM", "X25519"] as const)(
    "rejects an invalid %s recipient key before reserving a device",
    async (part) => {
      const login = `recipient-invalid-${part.toLowerCase()}`;
      const receiver = await pickupRecipient();
      const recipientKey = Buffer.from(receiver.publicKey);
      if (part === "ML-KEM") {
        recipientKey.fill(255, 0, 1184);
      } else {
        recipientKey.fill(0, 1184);
        recipientKey[1184] = 1;
      }
      const pair = generateKeyPairSync("x25519");
      const publicKey = Buffer.from(pair.publicKey.export({ format: "jwk" }).x ?? "", "base64url");
      const { grantId, taskId } = await issue(login, "active", "active", 1, undefined, {
        delivery: "download",
        deviceName: "Invalid recipient",
        devicePublicKey: publicKey.toString("base64"),
        recipientKey: recipientKey.toString("base64url"),
      });
      expect(await awaitTask(taskId)).toMatchObject({
        status: "failed",
        attempts: 1,
        result: { kind: "permanent", code: "system_denied" },
      });
      expect(await devices(grantId)).toEqual([]);
      expect(gateway.applied.has(login)).toBe(false);
    },
  );

  it("fails a browser download for an OpenVPN endpoint without profile settings", async () => {
    const login = "browser-openvpn";
    const receiver = await pickupRecipient();
    const pair = generateKeyPairSync("ec", { namedCurve: "secp384r1" });
    const { grantId, taskId } = await issue(
      login,
      "active",
      "active",
      1,
      undefined,
      {
        delivery: "download",
        deviceName: "OpenVPN device",
        devicePublicKey: pair.publicKey.export({ format: "der", type: "spki" }).toString("base64"),
        recipientKey: Buffer.from(receiver.publicKey).toString("base64url"),
      },
      openVpnEntitlementId,
    );
    expect(await awaitTask(taskId)).toMatchObject({
      status: "failed",
      attempts: 1,
      result: { kind: "permanent", code: "vpn_endpoint_unknown" },
    });
    expect(await devices(grantId)).toEqual([]);
    expect(gateway.applied.has(login)).toBe(false);
  });

  it("signs the submitted P-384 key for OpenVPN browser download, seals .ovpn with placeholder, and keeps secrets out of storage and logs", async () => {
    const login = "ovpn-browser-download";
    const account = "linked-ovpn-browser";
    accountNames.set(login, account);
    const receiver = await pickupRecipient();
    const pair = generateKeyPairSync("ec", { namedCurve: "secp384r1" });
    const spki = pair.publicKey.export({ format: "der", type: "spki" });
    const privateKeyPem = pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    const payload = {
      delivery: "download",
      deviceName: "OpenVPN laptop",
      devicePublicKey: spki.toString("base64"),
      recipientKey: Buffer.from(receiver.publicKey).toString("base64url"),
    } as const;
    const { grantId, taskId, personId } = await issue(
      login,
      "active",
      "active",
      1,
      undefined,
      payload,
      openVpnEmailEntitlementId,
    );
    const task = await awaitTask(taskId);
    expect(task.status).toBe("done");
    const device = await tdb.appDb
      .selectFrom("vpn_device")
      .selectAll()
      .where("grant_id", "=", grantId)
      .executeTakeFirstOrThrow();
    expect(device).toMatchObject({
      origin: "browser",
      protocol: "openvpn",
      name: payload.deviceName,
      public_key: payload.devicePublicKey,
      address: null,
      cert_issuer: ovpnCaFingerprint,
      delivered_at: null,
      revoked_at: null,
    });
    if (!device.cert_serial || !device.certificate) {
      throw new Error("Expected signed OpenVPN browser device");
    }
    const issuedCert = new X509Certificate(device.certificate);
    expect(issuedCert.verify(ovpnCaCert.publicKey)).toBe(true);
    expect(issuedCert.publicKey.export({ format: "der", type: "spki" }).equals(spki)).toBe(true);
    expect(issuedCert.subject).toBe(`CN=${account}.${device.id}`);
    expect(device.cert_not_after).toEqual(issuedCert.validToDate);
    expect(task.result).toEqual({ deviceId: device.id });
    expect(gateway.openVpnActive.get(account)?.has(device.cert_serial)).toBe(true);

    const pickup = await tdb.appDb
      .selectFrom("vpn_profile_pickup")
      .selectAll()
      .where("device_id", "=", device.id)
      .executeTakeFirstOrThrow();
    expect(pickup.person_id).toBe(personId);
    expect(pickup.expires_at.getTime() - clock.now().getTime()).toBe(300_000);
    const context = {
      deviceId: device.id,
      grantId,
      taskId,
      personId,
      deviceKeyFingerprint: createHash("sha256").update(spki).digest("hex"),
    };
    const profile = await openProfile(pickup.sealed, receiver, context);
    expect(profile).toBe(
      [
        "client",
        "dev tun",
        "proto udp",
        "remote vpn.example.test 1194",
        "nobind",
        "remote-cert-tls server",
        "verify-x509-name vpn-server.example.test name",
        "persist-key",
        "persist-tun",
        "data-ciphers AES-256-GCM",
        "<ca>",
        ovpnServerCa.certificate.trim(),
        "</ca>",
        "<cert>",
        device.certificate.trim(),
        "</cert>",
        "<key>",
        VPN_PRIVATE_KEY_PLACEHOLDER,
        "</key>",
        "<tls-crypt>",
        ovpnTlsCryptKey.trim(),
        "</tls-crypt>",
        "",
      ].join("\n"),
    );
    const otherReceiver = await pickupRecipient();
    await expect(openProfile(pickup.sealed, otherReceiver, context)).rejects.toThrow();
    expect(deliveries.has(recipient(login))).toBe(false);

    const audit = await tdb.appDb
      .selectFrom("audit_event")
      .select("details")
      .where("action", "=", "vpn_profile.issued")
      .where("object_id", "=", device.id)
      .executeTakeFirstOrThrow();
    expect(audit.details).toMatchObject({
      delivery: "download",
      taskId,
      keyFingerprint: context.deviceKeyFingerprint,
    });
    const notices = await tdb.appDb
      .selectFrom("notification")
      .select(["id", "channel", "recipient_id", "event", "payload"])
      .where("event", "=", "vpn.device_created")
      .where(({ eb, or }) =>
        or([
          eb("dedupe_key", "=", `vpn.device_created:${device.id}`),
          eb("dedupe_key", "like", `vpn.device_created:${device.id}:%`),
        ]),
      )
      .execute();
    expect(notices).toHaveLength(1);
    await expectSecretsAbsent([
      privateKeyPem,
      ovpnCaKeyPem,
      ovpnCaPassphrase,
      ovpnTlsCryptKey,
      ovpnTlsCryptSecret,
    ]);
  });

  it("rejects invalid OpenVPN browser device and recipient keys before reserving or signing", async () => {
    const validPair = generateKeyPairSync("ec", { namedCurve: "secp384r1" });
    const validSpki = validPair.publicKey.export({ format: "der", type: "spki" });
    const offCurve = Buffer.from(validSpki);
    offCurve[offCurve.length - 1] = (offCurve[offCurve.length - 1] ?? 0) ^ 1;
    const p256Spki = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({
      format: "der",
      type: "spki",
    });
    const x25519Pub = Buffer.from(
      generateKeyPairSync("x25519").publicKey.export({ format: "jwk" }).x ?? "",
      "base64url",
    );
    const receiver = await pickupRecipient();
    const badRecipient = Buffer.from(receiver.publicKey);
    badRecipient.fill(255, 0, 1184);

    const cases = [
      [
        "off-curve",
        offCurve.toString("base64"),
        Buffer.from(receiver.publicKey).toString("base64url"),
      ],
      ["p256", p256Spki.toString("base64"), Buffer.from(receiver.publicKey).toString("base64url")],
      [
        "x25519",
        x25519Pub.toString("base64"),
        Buffer.from(receiver.publicKey).toString("base64url"),
      ],
      ["bad-recipient", validSpki.toString("base64"), badRecipient.toString("base64url")],
    ] as const;

    for (const [label, devicePublicKey, recipientKey] of cases) {
      const login = `ovpn-browser-invalid-${label}`;
      const signedBefore = gateway.openVpnSigned.length;
      const beforeSeq = await tdb.ownerPool.query<{ last_value: string; is_called: boolean }>(
        "SELECT last_value::text, is_called FROM vpn_device_id_seq",
      );
      const { grantId, taskId } = await issue(
        login,
        "active",
        "active",
        1,
        undefined,
        {
          delivery: "download",
          deviceName: "Invalid OpenVPN device",
          devicePublicKey,
          recipientKey,
        },
        openVpnEmailEntitlementId,
      );
      expect(await awaitTask(taskId)).toMatchObject({
        status: "failed",
        attempts: 1,
        result: { kind: "permanent", code: "system_denied" },
      });
      expect(await devices(grantId)).toEqual([]);
      expect(gateway.openVpnSigned.length).toBe(signedBefore);
      expect(gateway.openVpnApplied.has(login)).toBe(false);
      const afterSeq = await tdb.ownerPool.query<{ last_value: string; is_called: boolean }>(
        "SELECT last_value::text, is_called FROM vpn_device_id_seq",
      );
      expect(afterSeq.rows[0]).toEqual(beforeSeq.rows[0]);
    }
  });

  it("reuses the reserved OpenVPN browser device and certificate on gateway retry without re-signing", async () => {
    const login = "ovpn-browser-retry";
    const receiver = await pickupRecipient();
    const pair = generateKeyPairSync("ec", { namedCurve: "secp384r1" });
    const spki = pair.publicKey.export({ format: "der", type: "spki" });
    const signedBefore = gateway.openVpnSigned.length;
    gateway.retryOpenVpnBrowser.add(login);
    const { grantId, taskId, personId } = await issue(
      login,
      "active",
      "active",
      1,
      undefined,
      {
        delivery: "download",
        deviceName: "Retry OpenVPN device",
        devicePublicKey: spki.toString("base64"),
        recipientKey: Buffer.from(receiver.publicKey).toString("base64url"),
      },
      openVpnEmailEntitlementId,
    );
    const task = await awaitTask(taskId);
    expect(task.status).toBe("done");
    expect(task.attempts).toBe(2);
    expect(gateway.openVpnSigned.length).toBe(signedBefore + 1);
    const issued = await devices(grantId);
    expect(issued).toHaveLength(1);
    const [device] = issued;
    if (!device?.certificate || !device.cert_serial) {
      throw new Error("Expected retried OpenVPN browser device");
    }
    expect(task.result).toEqual({ deviceId: device.id });
    expect(gateway.openVpnApplied.get(login)).toEqual([[device.cert_serial], [device.cert_serial]]);
    const pickup = await tdb.appDb
      .selectFrom("vpn_profile_pickup")
      .select("sealed")
      .where("device_id", "=", device.id)
      .executeTakeFirstOrThrow();
    const profile = await openProfile(pickup.sealed, receiver, {
      deviceId: device.id,
      grantId,
      taskId,
      personId,
      deviceKeyFingerprint: createHash("sha256").update(spki).digest("hex"),
    });
    expect(profile).toContain(device.certificate.trim());
    expect(profile).toContain(`<key>\n${VPN_PRIVATE_KEY_PLACEHOLDER}\n</key>`);
    await expectSecretsAbsent([
      ovpnTlsCryptKey,
      ovpnTlsCryptSecret,
      ovpnCaKeyPem,
      ovpnCaPassphrase,
    ]);
  });

  it("repeats the Keycloak invitation after profile delivery only before first sign-in", async () => {
    const newLogin = "profile-onboarding";
    const existingLogin = "profile-already-signed-in";
    const newcomer = await issue(newLogin, "pending", "active", 1, { signedIn: false });
    const existing = await issue(existingLogin, "active", "active", 1, { signedIn: true });
    expect((await awaitTask(newcomer.taskId)).status).toBe("done");
    expect((await awaitTask(existing.taskId)).status).toBe("done");
    const invites = await tdb.appDb
      .selectFrom("outbox_task")
      .select(["id", "person_id"])
      .where("person_id", "in", [newcomer.personId, existing.personId])
      .where("operation", "=", "ensure_account")
      .execute();
    expect(invites.map(({ person_id }) => person_id)).toEqual([newcomer.personId]);
    const invite = invites[0];
    if (!invite) throw new Error("Missing Keycloak invitation task");
    expect((await awaitTask(invite.id)).status).toBe("done");
    expect(identity.invitations).toEqual([newLogin]);

    const lateInvite = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, apiBoss, {
        operation: "ensure_account",
        personId: existing.personId,
        systemId: identityId,
        inviteOnly: true,
        payload: { resendEmail: true, onlyBeforeFirstLogin: true },
      }),
    );
    expect((await awaitTask(lateInvite.id)).result).toEqual({ result: "skipped" });
    expect(identity.invitations).toEqual([newLogin]);
  });

  it("keeps the private key and PSK out of database columns, logs, and audit", async () => {
    const delivered = "profile-audit";
    const rejected = "profile-rejected";
    failures.set(recipient(rejected), "permanent");
    for (const login of [delivered, rejected]) {
      const { grantId, taskId } = await issue(login);
      const task = await awaitTask(taskId);
      expect(task.status).toBe(login === delivered ? "done" : "failed");
      if (login === rejected) {
        const device = await awaitRevocation(grantId);
        expect(await awaitFailureNotice(taskId)).toMatchObject({
          event: "vpn.profile_failed",
          payload: { reasonCode: "smtp_rejected" },
        });
        expect(device.revoked_at).toEqual(clock.now());
        expect(device.delivered_at).toBeNull();
        expect(gateway.active.get(login)?.size).toBe(0);
      }
    }
    const audit = await tdb.appDb
      .selectFrom("audit_event")
      .select("details")
      .where("action", "=", "vpn_profile.issued")
      .execute();
    expect(audit.some(({ details }) => JSON.stringify(details).includes("keyFingerprint"))).toBe(
      true,
    );
    const secrets = [delivered, rejected].flatMap((login) => {
      const entry = deliveries.get(recipient(login))?.[0];
      return entry && entry.protocol !== "ovpn" ? entry.keys : [];
    });
    expect(secrets.length).toBe(4);

    await expectSecretsAbsent(secrets);
  });

  it("revokes the undelivered peer on an SMTP retry and generates a new pair and PSK", async () => {
    const login = "profile-retry";
    const account = "linked-retry-account";
    accountNames.set(login, account);
    failures.set(recipient(login), "retryable");
    const { grantId, taskId } = await issue(login);
    const task = await awaitTask(taskId);
    expect(task.status).toBe("done");
    expect(task.attempts).toBe(2);

    const [old, replacement] = await devices(grantId);
    expect(old?.revoked_at).toEqual(clock.now());
    expect(old?.delivered_at).toBeNull();
    expect(replacement?.revoked_at).toBeNull();
    expect(replacement?.delivered_at).toEqual(clock.now());
    expect(old?.public_key).not.toBe(replacement?.public_key);
    expect(gateway.applied.get(account)).toEqual([
      [old?.public_key ?? "missing"],
      [],
      [replacement?.public_key ?? "missing"],
    ]);

    const [first, second] = deliveries.get(recipient(login)) ?? [];
    if (!first || first.protocol === "ovpn" || !second || second.protocol === "ovpn") {
      throw new Error("Expected tunnel deliveries");
    }
    expect(first.activePskMatches && second.activePskMatches).toBe(true);
    expect(first.keys[0] !== second.keys[0]).toBe(true);
    expect(first.keys[1] !== second.keys[1]).toBe(true);
  });

  it("applies the OpenVPN device before email and revokes the serial on SMTP retry", async () => {
    const login = "ovpn-retry";
    const account = "linked-ovpn-retry";
    accountNames.set(login, account);
    failures.set(recipient(login), "retryable");
    const { grantId, taskId } = await issue(
      login,
      "active",
      "active",
      1,
      undefined,
      undefined,
      openVpnEmailEntitlementId,
    );
    const task = await awaitTask(taskId);
    expect(task.status).toBe("done");
    expect(task.attempts).toBe(2);

    const [old, replacement] = await devices(grantId);
    if (!old?.cert_serial || !replacement?.cert_serial || !replacement.certificate) {
      throw new Error("Expected issued OpenVPN devices");
    }
    expect(old.address).toBeNull();
    expect(old.revoked_at).toEqual(clock.now());
    expect(old.delivered_at).toBeNull();
    expect(replacement.address).toBeNull();
    expect(replacement.revoked_at).toBeNull();
    expect(replacement.delivered_at).toEqual(clock.now());
    expect(old.cert_serial).not.toBe(replacement.cert_serial);
    expect(old.public_key).not.toBe(replacement.public_key);
    expect(replacement.cert_issuer).toBe(ovpnCaFingerprint);
    expect(gateway.openVpnApplied.get(account)).toEqual([
      [old.cert_serial],
      [],
      [replacement.cert_serial],
    ]);
    expect(gateway.openVpnRevoked.has(old.cert_serial)).toBe(true);

    const [first, second] = deliveries.get(recipient(login)) ?? [];
    if (first?.protocol !== "ovpn" || second?.protocol !== "ovpn") {
      throw new Error("Expected OpenVPN deliveries");
    }
    expect(first.hasQr).toBe(false);
    expect(second.hasQr).toBe(false);
    expect(first.activeSerialMatches && second.activeSerialMatches).toBe(true);
    expect(first.serial).toBe(old.cert_serial);
    expect(second.serial).toBe(replacement.cert_serial);
    expect(first.privateKey).not.toBe(second.privateKey);
    const issuedCert = new X509Certificate(replacement.certificate);
    expect(issuedCert.verify(ovpnCaCert.publicKey)).toBe(true);
    expect(issuedCert.subject).toBe(`CN=${account}.${replacement.id}`);
    expect(replacement.cert_not_after).toEqual(issuedCert.validToDate);
    expect(second.profile).toBe(
      [
        "client",
        "dev tun",
        "proto udp",
        "remote vpn.example.test 1194",
        "nobind",
        "remote-cert-tls server",
        "verify-x509-name vpn-server.example.test name",
        "persist-key",
        "persist-tun",
        "data-ciphers AES-256-GCM",
        "<ca>",
        ovpnServerCa.certificate.trim(),
        "</ca>",
        "<cert>",
        replacement.certificate.trim(),
        "</cert>",
        "<key>",
        second.privateKey.trim(),
        "</key>",
        "<tls-crypt>",
        ovpnTlsCryptKey.trim(),
        "</tls-crypt>",
        "",
      ].join("\n"),
    );
  });

  it("rejects incompatible OpenVPN accounts before reserving a device ID or signing", async () => {
    for (const [index, login] of ["alice:engineering", "a".repeat(45)].entries()) {
      const email = recipient(`ovpn-invalid-${index}`);
      const signedBefore = gateway.openVpnSigned.length;
      const beforeSeq = await tdb.ownerPool.query<{ last_value: string; is_called: boolean }>(
        "SELECT last_value::text, is_called FROM vpn_device_id_seq",
      );
      const { grantId, taskId } = await issue(
        login,
        "active",
        "active",
        1,
        undefined,
        undefined,
        openVpnEmailEntitlementId,
        email,
      );
      expect(await awaitTask(taskId)).toMatchObject({
        status: "failed",
        attempts: 1,
        result: { kind: "permanent", code: "vpn_account_unsupported" },
      });
      expect(await awaitFailureNotice(taskId)).toMatchObject({
        event: "vpn.profile_failed",
        payload: { reasonCode: "vpn_account_unsupported" },
      });
      expect(await devices(grantId)).toEqual([]);
      expect(gateway.openVpnSigned.length).toBe(signedBefore);
      expect(gateway.openVpnApplied.has(login)).toBe(false);
      expect(deliveries.has(email)).toBe(false);
      const afterSeq = await tdb.ownerPool.query<{ last_value: string; is_called: boolean }>(
        "SELECT last_value::text, is_called FROM vpn_device_id_seq",
      );
      expect(afterSeq.rows[0]).toEqual(beforeSeq.rows[0]);
    }
  });

  it("keeps the OpenVPN device key, CA key, passphrase, and tls-crypt out of PostgreSQL, logs, and audit", async () => {
    const delivered = "ovpn-audit";
    const rejected = "ovpn-rejected";
    failures.set(recipient(rejected), "permanent");
    for (const login of [delivered, rejected]) {
      const { grantId, taskId } = await issue(
        login,
        "active",
        "active",
        1,
        undefined,
        undefined,
        openVpnEmailEntitlementId,
      );
      const task = await awaitTask(taskId);
      expect(task.status).toBe(login === delivered ? "done" : "failed");
      if (login === rejected) {
        const device = await awaitRevocation(grantId);
        expect(await awaitFailureNotice(taskId)).toMatchObject({
          event: "vpn.profile_failed",
          payload: { reasonCode: "smtp_rejected" },
        });
        expect(device.revoked_at).toEqual(clock.now());
        expect(device.delivered_at).toBeNull();
        expect(gateway.openVpnActive.get(login)?.size).toBe(0);
      }
    }
    const [deliveredDevice] = await devices(
      (
        await tdb.appDb
          .selectFrom("access_grant")
          .innerJoin("person", "person.id", "access_grant.person_id")
          .select("access_grant.id")
          .where("person.login", "=", delivered)
          .executeTakeFirstOrThrow()
      ).id,
    );
    expect(deliveredDevice?.address).toBeNull();
    expect(deliveredDevice?.cert_serial).toBeTruthy();
    expect(deliveredDevice?.certificate).toBeTruthy();
    const auditRows = await tdb.appDb
      .selectFrom("audit_event")
      .select("details")
      .where("action", "=", "vpn_profile.issued")
      .where("object_id", "=", deliveredDevice?.id ?? "0")
      .execute();
    expect(
      auditRows.some(({ details }) => JSON.stringify(details).includes("keyFingerprint")),
    ).toBe(true);

    const openVpnSecrets = [delivered, rejected].flatMap((login) => {
      const entry = deliveries.get(recipient(login))?.[0];
      return entry?.protocol === "ovpn" ? [entry.privateKey] : [];
    });
    expect(openVpnSecrets.length).toBe(2);
    await expectSecretsAbsent([
      ...openVpnSecrets,
      ovpnCaKeyPem,
      ovpnCaPassphrase,
      ovpnTlsCryptKey,
      ovpnTlsCryptSecret,
    ]);
  });

  it.each([
    { login: "profile-disabled", personStatus: "disabled", grantStatus: "active" },
    { login: "profile-inactive", personStatus: "active", grantStatus: "pending" },
  ])(
    "skips $login without creating a device or sending mail",
    async ({ login, personStatus, grantStatus }) => {
      const { grantId, taskId } = await issue(login, personStatus, grantStatus);
      expect((await awaitTask(taskId)).status).toBe("done");
      expect(await devices(grantId)).toHaveLength(0);
      expect(gateway.applied.has(login)).toBe(false);
      expect(deliveries.has(recipient(login))).toBe(false);
    },
  );
});
