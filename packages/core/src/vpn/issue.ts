import { type AppConfig, parseMailbox, redactSecrets } from "@dopusk/config";
import type { ConnectorAccount, GrantOptions } from "@dopusk/connector-kit";
import {
  isValidOpenVpnAccount,
  renderOpenVpnProfile,
  renderTunnelProfile,
  type TunnelProfileEndpoint,
  VPN_PRIVATE_KEY_PLACEHOLDER,
  type VpnExternalRef,
  type VpnProfileEndpoint,
  type VpnProfileSealContext,
  vpnExternalRefSchema,
  vpnProfileSnapshotSchema,
} from "@dopusk/connector-vpn/schema";
import type { Locale } from "@dopusk/contract";
import type { DB } from "@dopusk/db";
import { sql, type Transaction } from "kysely";
import {
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  type AuditLogger,
  audit,
  discardTransactionAuditLogs,
  flushTransactionAuditLogs,
} from "../audit";
import type { Clock } from "../clock";
import { readActiveGrantDevices } from "../grants/devices";
import { supportedLocale } from "../locale";
import {
  type OutboxHandlerContext,
  type OutboxService,
  type OutboxTaskFor,
  outboxIdempotencyKey,
  RetryOutboxRecovery,
  TaskError,
} from "../outbox";
import { readDefaultLanguage } from "../settings";
import { findVpnProfileEndpoint } from "./endpoint";
import { VPN_PICKUP_TTL_MS } from "./pickup-cleanup";
import { activeVpnDeviceCount, vpnGrantIsActive } from "./policy";

type ProfileTask = OutboxTaskFor<"issue_vpn_profile">;
type DownloadPayload = Extract<ProfileTask["payload"], { delivery: "download" }>;
type Devices = NonNullable<GrantOptions["devices"]>;

interface ProfileKeys {
  publicKey: string;
  privateKey: string;
  presharedKey: string;
  fingerprint: string;
}

export interface VpnProfileDelivery {
  to: string;
  locale: Locale;
  protocol: VpnProfileEndpoint["protocol"];
  profile: string;
  deviceId: string;
}

interface BrowserProfileOptions {
  generateKeys: (devicePublicKey: string, recipientKey: string) => Promise<ProfileKeys>;
  validateOpenVpnKeys?: (
    devicePublicKey: string,
    recipientKey: string,
  ) => Promise<{ publicKey: string; fingerprint: string }>;
  seal: (profile: string, recipientKey: string, context: VpnProfileSealContext) => Promise<Buffer>;
  notifyDeviceCreated: (
    trx: Transaction<DB>,
    device: {
      deviceId: string;
      grantId: string;
      personId: string;
      name: string;
      resource: string;
      createdAt: Date;
    },
  ) => Promise<void>;
}

interface OpenVpnIssuedCredentials {
  readonly publicKey: string;
  readonly privateKey: string;
  readonly certificate: string;
  readonly serial: string;
  readonly notAfter: Date;
  readonly issuer: string;
  readonly controlChannelKey: string;
  readonly fingerprint: string;
}

interface OpenVpnProfileOptions {
  issueCertificate: (input: {
    systemCode: string;
    endpoint: string;
    commonName: string;
    now: Date;
    days: number;
    publicKey?: string;
  }) => Promise<OpenVpnIssuedCredentials> | OpenVpnIssuedCredentials;
  readControlChannelKey?: (input: {
    systemCode: string;
    endpoint: string;
  }) => Promise<string> | string;
}

export interface VpnProfileOptions {
  systems: AppConfig["systems"];
  identitySystem: string;
  outbox: OutboxService;
  secretValues?: readonly string[];
  logger?: AuditLogger;
  generateKeys: () => ProfileKeys;
  openVpn?: OpenVpnProfileOptions;
  browser?: BrowserProfileOptions;
  apply: (
    systemCode: string,
    account: ConnectorAccount,
    ref: VpnExternalRef,
    devices: Devices,
    secretValues: readonly string[],
  ) => Promise<void>;
  send: (delivery: VpnProfileDelivery, signal: AbortSignal) => Promise<void>;
}

function deviceName(task: ProfileTask): string {
  return `VPN profile ${task.id}`;
}

function secretSafeFailure(error: unknown, message: string, secretValues: readonly string[]) {
  if (error instanceof TaskError) {
    const code = error.code === undefined ? undefined : redactSecrets(error.code, secretValues);
    return new TaskError(error.kind, message, { code });
  }
  return new TaskError("retryable", message);
}

async function lockGrant(trx: Transaction<DB>, task: ProfileTask) {
  const grant = await trx
    .selectFrom("access_grant")
    .select("person_id")
    .where("id", "=", task.grantId)
    .executeTakeFirstOrThrow();
  const person = await trx
    .selectFrom("person")
    .select(["id", "login", "status", "email"])
    .where("id", "=", grant.person_id)
    .forUpdate()
    .executeTakeFirstOrThrow();
  const lockedGrant = await trx
    .selectFrom("access_grant")
    .select(["status", "expires_at", "entitlement_id"])
    .where("id", "=", task.grantId)
    .forUpdate()
    .executeTakeFirstOrThrow();
  return { grant: lockedGrant, person };
}

async function loadTarget(trx: Transaction<DB>, entitlementId: string) {
  const row = await trx
    .selectFrom("entitlement")
    .innerJoin("target_system", "target_system.id", "entitlement.system_id")
    .select([
      "target_system.id",
      "target_system.code",
      "target_system.connector_type",
      "entitlement.name",
      "entitlement.external_ref",
    ])
    .where("entitlement.id", "=", entitlementId)
    .forNoKeyUpdate("entitlement")
    .executeTakeFirstOrThrow();
  const ref = vpnExternalRefSchema.safeParse(row.external_ref);
  if (!ref.success || row.connector_type !== "vpn") {
    throw new TaskError("permanent", "Invalid VPN grant endpoint", {
      code: "vpn_endpoint_unknown",
    });
  }
  return { id: row.id, code: row.code, resource: row.name, ref: ref.data };
}

function findDevice(trx: Transaction<DB>, task: ProfileTask) {
  return trx
    .selectFrom("vpn_device")
    .select(["id", "delivered_at"])
    .where("grant_id", "=", task.grantId)
    .where("origin", "=", "emailed")
    .where("name", "=", deviceName(task))
    .where("revoked_at", "is", null)
    .executeTakeFirst();
}

function readProfileSettings(
  target: Awaited<ReturnType<typeof loadTarget>>,
  options: VpnProfileOptions,
) {
  const system = options.systems.find(({ code }) => code === target.code);
  const settings = findVpnProfileEndpoint(system?.connection, target.ref.object);
  if (!settings) {
    throw new TaskError("permanent", "VPN profile settings are unavailable", {
      code: "vpn_endpoint_unknown",
    });
  }
  return settings;
}

async function createDevice(
  trx: Transaction<DB>,
  task: ProfileTask,
  personId: string,
  target: Awaited<ReturnType<typeof loadTarget>>,
  settings: TunnelProfileEndpoint,
  publicKey: string,
  clock: Clock,
) {
  const activeDevices = await activeVpnDeviceCount(trx, personId, target.id, target.ref.object);
  if (activeDevices >= settings.maxDevicesPerPerson) {
    throw new TaskError("permanent", "VPN device limit reached", { code: "vpn_device_limit" });
  }

  const browser = task.payload?.delivery === "download" ? task.payload : undefined;
  const address = await allocateAddress(trx, target, settings.addressPool);
  const device = await trx
    .insertInto("vpn_device")
    .values({
      grant_id: task.grantId,
      person_id: personId,
      system_id: target.id,
      endpoint: target.ref.object,
      protocol: settings.protocol,
      name: browser?.deviceName ?? deviceName(task),
      origin: browser ? "browser" : "emailed",
      public_key: publicKey,
      address,
      created_at: clock.now(),
    })
    .onConflict((conflict) =>
      conflict
        .columns(["system_id", "endpoint", "public_key"])
        .where("revoked_at", "is", null)
        .doNothing(),
    )
    .returning("id")
    .executeTakeFirst();
  if (!device) {
    throw new TaskError("retryable", "VPN public key is already in use", {
      code: "vpn_key_in_use",
    });
  }
  return { id: device.id, address };
}

async function queueKeycloakInvitation(
  trx: Transaction<DB>,
  personId: string,
  options: VpnProfileOptions,
) {
  const account = await trx
    .selectFrom("external_account")
    .innerJoin("target_system", "target_system.id", "external_account.system_id")
    .select("external_account.system_id")
    .where("external_account.person_id", "=", personId)
    .where("external_account.disabled_at", "is", null)
    .where("target_system.code", "=", options.identitySystem)
    .where("target_system.connector_type", "=", "keycloak")
    .executeTakeFirst();
  if (!account) return;

  await options.outbox.enqueue(trx, {
    operation: "ensure_account",
    personId,
    systemId: account.system_id,
    idempotencyKey: `${outboxIdempotencyKey.ensureAccount(personId, account.system_id)}:vpn:invite`,
    payload: { resendEmail: true, onlyBeforeFirstLogin: true },
  });
}

async function loadAccount(
  trx: Transaction<DB>,
  systemId: string,
  person: { id: string; login: string },
): Promise<ConnectorAccount> {
  const account = await trx
    .selectFrom("external_account")
    .select(["external_id", "login"])
    .where("system_id", "=", systemId)
    .where("person_id", "=", person.id)
    .executeTakeFirst();
  return {
    externalId: account?.external_id ?? person.login,
    login: account?.login ?? person.login,
  };
}

async function applyDevices(
  options: VpnProfileOptions,
  target: Awaited<ReturnType<typeof loadTarget>>,
  account: ConnectorAccount,
  devices: Devices,
  secretValues: readonly string[],
) {
  try {
    await options.apply(target.code, account, target.ref, devices, secretValues);
  } catch (error) {
    throw secretSafeFailure(error, "VPN gateway update failed", secretValues);
  }
}

async function revokeUndeliveredVpnProfile(
  trx: Transaction<DB>,
  task: ProfileTask,
  clock: Clock,
  options: VpnProfileOptions,
  reapply: boolean,
): Promise<void> {
  const { grant, person } = await lockGrant(trx, task);
  const now = clock.now();
  if (!vpnGrantIsActive(grant, now)) return;
  const device = await findDevice(trx, task);
  if (device?.delivered_at || (!device && (!reapply || person.status === "disabled"))) return;

  const target = await loadTarget(trx, grant.entitlement_id);
  if (device) {
    await trx
      .updateTable("vpn_device")
      .set({ revoked_at: now })
      .where("id", "=", device.id)
      .execute();
  }
  const devices = await readActiveGrantDevices(trx, task.grantId);
  const account = await loadAccount(trx, target.id, person);
  await applyDevices(options, target, account, devices, options.secretValues ?? []);
}

export async function recoverUndeliveredVpnProfile(
  trx: Transaction<DB>,
  task: ProfileTask,
  clock: Clock,
  options: VpnProfileOptions,
  reapply: boolean,
): Promise<void> {
  // Keep the failure notification when the gateway cannot confirm revocation.
  await sql`SAVEPOINT revoke_undelivered_profile`.execute(trx);
  let recoveryError: TaskError | undefined;
  try {
    await revokeUndeliveredVpnProfile(trx, task, clock, options, reapply);
  } catch (error) {
    if (!(error instanceof TaskError)) throw error;
    await sql`ROLLBACK TO SAVEPOINT revoke_undelivered_profile`.execute(trx);
    recoveryError = error;
  }
  await sql`RELEASE SAVEPOINT revoke_undelivered_profile`.execute(trx);
  if (recoveryError) throw new RetryOutboxRecovery(recoveryError);
}

function toIpv4Number(address: string): number {
  return address.split(".").reduce((number, octet) => number * 256 + Number(octet), 0);
}

async function allocateAddress(
  trx: Transaction<DB>,
  target: Awaited<ReturnType<typeof loadTarget>>,
  pool: string,
): Promise<string> {
  const [address = "", prefix] = pool.split("/");
  const size = 2 ** (32 - Number(prefix));
  const network = Math.floor(toIpv4Number(address) / size) * size;
  const reserved = size > 2 ? 1 : 0;
  let candidate = network + reserved;
  const last = network + size - 1 - reserved;
  const active = await trx
    .selectFrom("vpn_device")
    .select(sql<string>`host(address)`.as("address"))
    .where("system_id", "=", target.id)
    .where("endpoint", "=", target.ref.object)
    .where("revoked_at", "is", null)
    .where(sql<boolean>`host(address)::inet <<= ${pool}::inet`)
    .orderBy(sql`host(address)::inet`)
    .execute();

  for (const row of active) {
    const occupied = toIpv4Number(row.address);
    if (occupied > candidate) break;
    if (occupied === candidate) candidate += 1;
  }
  if (candidate > last) {
    throw new TaskError("permanent", "VPN address pool is exhausted", {
      code: "vpn_address_pool_exhausted",
    });
  }
  return [24, 16, 8, 0].map((shift) => (candidate >>> shift) & 255).join(".");
}

async function isCurrentAttempt(trx: Transaction<DB>, task: ProfileTask, attempt: number) {
  const row = await trx
    .selectFrom("outbox_task")
    .select("id")
    .where("id", "=", task.id)
    .where("status", "=", "queued")
    .where("attempts", "=", attempt)
    .forUpdate()
    .executeTakeFirst();
  return row !== undefined;
}

interface ReservedBrowserContext {
  readonly id: string;
  readonly keys?: ProfileKeys;
  readonly openVpn?: {
    readonly fingerprint: string;
    readonly controlChannelKey: string;
  };
  readonly delivery: BrowserProfileOptions;
  readonly payload: DownloadPayload;
}

async function reserveBrowserDevice(
  task: ProfileTask,
  { db, clock, signal, attempt }: OutboxHandlerContext,
  options: VpnProfileOptions,
  payload: DownloadPayload,
): Promise<ReservedBrowserContext | undefined> {
  const delivery = options.browser;
  if (!delivery) {
    throw new TaskError("permanent", "VPN browser delivery is unavailable", {
      code: "vpn_endpoint_unknown",
    });
  }
  const { result } = task;
  if (
    result &&
    typeof result === "object" &&
    "deviceId" in result &&
    typeof result.deviceId === "string"
  ) {
    return {
      id: result.deviceId,
      delivery,
      payload,
    };
  }

  return db.transaction().execute(async (trx) => {
    if (!(await isCurrentAttempt(trx, task, attempt))) return;
    signal.throwIfAborted();
    const { grant, person } = await lockGrant(trx, task);
    if (person.status === "disabled" || !vpnGrantIsActive(grant, clock.now())) return;
    const target = await loadTarget(trx, grant.entitlement_id);
    const settings = readProfileSettings(target, options);
    if (settings.protocol === "openvpn") {
      if (!options.openVpn || !delivery.validateOpenVpnKeys) {
        throw new TaskError("permanent", "OpenVPN certificate signing is unavailable", {
          code: "vpn_endpoint_unknown",
        });
      }
      const validated = await delivery.validateOpenVpnKeys(
        payload.devicePublicKey,
        payload.recipientKey,
      );
      const account = await loadAccount(trx, target.id, person);
      if (!isValidOpenVpnAccount(account.externalId)) {
        throw new TaskError(
          "permanent",
          "VPN account cannot be used for an OpenVPN certificate common name",
          { code: "vpn_account_unsupported" },
        );
      }
      const activeDevices = await activeVpnDeviceCount(
        trx,
        person.id,
        target.id,
        target.ref.object,
      );
      if (activeDevices >= settings.maxDevicesPerPerson) {
        throw new TaskError("permanent", "VPN device limit reached", {
          code: "vpn_device_limit",
        });
      }
      const existingKey = await trx
        .selectFrom("vpn_device")
        .select("id")
        .where("system_id", "=", target.id)
        .where("endpoint", "=", target.ref.object)
        .where("public_key", "=", validated.publicKey)
        .where("revoked_at", "is", null)
        .executeTakeFirst();
      if (existingKey) {
        throw new TaskError("permanent", "VPN public key is already in use", {
          code: "vpn_key_in_use",
        });
      }

      const now = clock.now();
      const { id } = await trx
        .selectNoFrom(
          sql<string>`nextval(pg_get_serial_sequence('vpn_device', 'id'))::text`.as("id"),
        )
        .executeTakeFirstOrThrow();
      const issued = await options.openVpn.issueCertificate({
        systemCode: target.code,
        endpoint: target.ref.object,
        commonName: `${account.externalId}.${id}`,
        now,
        days: settings.certLifetimeDays,
        publicKey: validated.publicKey,
      });
      const inserted = await sql<{ id: string }>`
        INSERT INTO vpn_device (
          id, grant_id, person_id, system_id, endpoint, protocol, name, origin,
          public_key, cert_serial, certificate, cert_not_after, cert_issuer, created_at
        )
        OVERRIDING SYSTEM VALUE
        VALUES (
          ${id}, ${task.grantId}, ${person.id}, ${target.id}, ${target.ref.object},
          ${"openvpn"}, ${payload.deviceName}, ${"browser"},
          ${issued.publicKey}, ${issued.serial}, ${issued.certificate}, ${issued.notAfter},
          ${issued.issuer}, ${now}
        )
        ON CONFLICT (system_id, endpoint, public_key) WHERE revoked_at IS NULL DO NOTHING
        RETURNING id::text AS id
      `.execute(trx);
      if (!inserted.rows[0]?.id) {
        throw new TaskError("permanent", "VPN public key is already in use", {
          code: "vpn_key_in_use",
        });
      }
      await trx
        .updateTable("outbox_task")
        .set({ result: { deviceId: id } })
        .where("id", "=", task.id)
        .execute();
      return {
        id,
        delivery,
        payload,
        openVpn: {
          fingerprint: issued.fingerprint,
          controlChannelKey: issued.controlChannelKey,
        },
      };
    }

    const keys = await delivery.generateKeys(payload.devicePublicKey, payload.recipientKey);
    const device = await createDevice(
      trx,
      task,
      person.id,
      target,
      settings,
      keys.publicKey,
      clock,
    );
    // Keep the reservation through a crash after the gateway applies the public key.
    await trx
      .updateTable("outbox_task")
      .set({ result: { deviceId: device.id } })
      .where("id", "=", task.id)
      .execute();
    return { id: device.id, keys, delivery, payload };
  });
}

async function loadReservedBrowserDevice(
  trx: Transaction<DB>,
  task: ProfileTask,
  id: string,
  now: Date,
) {
  const device = await trx
    .selectFrom("vpn_device")
    .select(["id", "protocol", "address", "certificate", "delivered_at", "created_at"])
    .where("id", "=", id)
    .where("grant_id", "=", task.grantId)
    .where("origin", "=", "browser")
    .where("revoked_at", "is", null)
    .forUpdate()
    .executeTakeFirst();
  if (
    !device ||
    (device.protocol === "openvpn" ? !device.certificate : !device.address) ||
    (device.delivered_at === null &&
      now.getTime() - device.created_at.getTime() >= VPN_PICKUP_TTL_MS)
  ) {
    throw new TaskError("permanent", "VPN device reservation has expired", {
      code: "system_denied",
    });
  }
  return device;
}

export async function issueVpnProfile(
  task: ProfileTask,
  ctx: OutboxHandlerContext,
  options: VpnProfileOptions,
): Promise<{ deviceId: string } | undefined> {
  const { db, clock, signal, attempt } = ctx;
  const payload = task.payload;
  if (!payload) {
    throw new TaskError("permanent", "Invalid VPN profile delivery payload", {
      code: "system_denied",
    });
  }
  const browser =
    payload.delivery === "download"
      ? await reserveBrowserDevice(task, ctx, options, payload)
      : undefined;
  if (payload.delivery === "download" && !browser) return;

  if (payload.delivery === "email" && attempt > 1) {
    await db.transaction().execute(async (trx) => {
      if (!(await isCurrentAttempt(trx, task, attempt))) return;
      signal.throwIfAborted();
      // A killed worker can leave an applied peer even though its database transaction rolled back.
      await revokeUndeliveredVpnProfile(trx, task, clock, options, true);
    });
  }

  let transaction: Transaction<DB> | undefined;
  try {
    const outcome = await db.transaction().execute(async (trx) => {
      transaction = trx;
      if (!(await isCurrentAttempt(trx, task, attempt))) return;
      const { grant, person } = await lockGrant(trx, task);
      if (person.status === "disabled" || !vpnGrantIsActive(grant, clock.now())) return;
      const reservedDevice = browser
        ? await loadReservedBrowserDevice(trx, task, browser.id, clock.now())
        : undefined;
      const previous = reservedDevice ?? (await findDevice(trx, task));
      if (previous?.delivered_at) return { deviceId: previous.id };

      const email = person.email === null ? undefined : parseMailbox(person.email)?.address;
      if (payload.delivery === "email" && !email) {
        throw new TaskError("permanent", "VPN profile recipient is unavailable", {
          code: "recipient_unavailable",
        });
      }
      const target = await loadTarget(trx, grant.entitlement_id);
      const settings = readProfileSettings(target, options);

      const snapshot = await trx
        .selectFrom("external_object")
        .select("attrs")
        .where("system_id", "=", target.id)
        .where("kind", "=", "group")
        .where("parent_external_id", "=", "")
        .where("external_id", "=", target.ref.object)
        .executeTakeFirst();
      const parsed = vpnProfileSnapshotSchema.safeParse(snapshot?.attrs);
      if (!parsed.success || parsed.data.protocol !== settings.protocol) {
        throw new TaskError("retryable", "VPN server snapshot is unavailable", {
          code: "system_unavailable",
        });
      }

      const account = await loadAccount(trx, target.id, person);
      let id: string;
      let keyFingerprint: string;
      let secretValues: string[];
      let profile: string;
      let sealed: Buffer | undefined;
      let presharedKey: string | undefined;

      if (settings.protocol === "openvpn" && parsed.data.protocol === "openvpn") {
        if (!options.openVpn) {
          throw new TaskError("permanent", "OpenVPN certificate signing is unavailable", {
            code: "vpn_endpoint_unknown",
          });
        }
        if (browser) {
          if (reservedDevice?.protocol !== "openvpn" || !reservedDevice.certificate) {
            throw new TaskError("permanent", "VPN device reservation has expired", {
              code: "system_denied",
            });
          }
          let controlChannelKey: string;
          if (browser.openVpn) {
            keyFingerprint = browser.openVpn.fingerprint;
            controlChannelKey = browser.openVpn.controlChannelKey;
          } else {
            if (!browser.delivery.validateOpenVpnKeys || !options.openVpn.readControlChannelKey) {
              throw new TaskError("permanent", "OpenVPN certificate signing is unavailable", {
                code: "vpn_endpoint_unknown",
              });
            }
            const validated = await browser.delivery.validateOpenVpnKeys(
              browser.payload.devicePublicKey,
              browser.payload.recipientKey,
            );
            keyFingerprint = validated.fingerprint;
            controlChannelKey = await options.openVpn.readControlChannelKey({
              systemCode: target.code,
              endpoint: target.ref.object,
            });
          }
          id = reservedDevice.id;
          secretValues = [...(options.secretValues ?? []), controlChannelKey];
          profile = renderOpenVpnProfile({
            proto: settings.proto,
            publicAddress: settings.publicAddress,
            serverName: settings.serverName,
            clientOptions: settings.clientOptions,
            controlChannel: settings.controlChannel,
            server: parsed.data.server,
            certificate: reservedDevice.certificate,
            privateKey: VPN_PRIVATE_KEY_PLACEHOLDER,
            controlChannelKey,
          });
          sealed = await browser.delivery.seal(profile, browser.payload.recipientKey, {
            deviceId: id,
            grantId: task.grantId,
            taskId: task.id,
            personId: person.id,
            deviceKeyFingerprint: keyFingerprint,
          });
        } else {
          if (!isValidOpenVpnAccount(account.externalId)) {
            throw new TaskError(
              "permanent",
              "VPN account cannot be used for an OpenVPN certificate common name",
              { code: "vpn_account_unsupported" },
            );
          }
          const activeDevices = await activeVpnDeviceCount(
            trx,
            person.id,
            target.id,
            target.ref.object,
          );
          if (activeDevices >= settings.maxDevicesPerPerson) {
            throw new TaskError("permanent", "VPN device limit reached", {
              code: "vpn_device_limit",
            });
          }

          const now = clock.now();
          ({ id } = await trx
            .selectNoFrom(
              sql<string>`nextval(pg_get_serial_sequence('vpn_device', 'id'))::text`.as("id"),
            )
            .executeTakeFirstOrThrow());
          const issued = await options.openVpn.issueCertificate({
            systemCode: target.code,
            endpoint: target.ref.object,
            commonName: `${account.externalId}.${id}`,
            now,
            days: settings.certLifetimeDays,
          });
          secretValues = [
            ...(options.secretValues ?? []),
            issued.privateKey,
            issued.controlChannelKey,
          ];
          const inserted = await sql<{ id: string }>`
            INSERT INTO vpn_device (
              id, grant_id, person_id, system_id, endpoint, protocol, name, origin,
              public_key, cert_serial, certificate, cert_not_after, cert_issuer, created_at
            )
            OVERRIDING SYSTEM VALUE
            VALUES (
              ${id}, ${task.grantId}, ${person.id}, ${target.id}, ${target.ref.object},
              ${"openvpn"}, ${deviceName(task)}, ${"emailed"},
              ${issued.publicKey}, ${issued.serial}, ${issued.certificate}, ${issued.notAfter},
              ${issued.issuer}, ${now}
            )
            ON CONFLICT (system_id, endpoint, public_key) WHERE revoked_at IS NULL DO NOTHING
            RETURNING id::text AS id
          `.execute(trx);
          if (!inserted.rows[0]?.id) {
            throw new TaskError("retryable", "VPN public key is already in use", {
              code: "vpn_key_in_use",
            });
          }
          keyFingerprint = issued.fingerprint;
          profile = renderOpenVpnProfile({
            proto: settings.proto,
            publicAddress: settings.publicAddress,
            serverName: settings.serverName,
            clientOptions: settings.clientOptions,
            controlChannel: settings.controlChannel,
            server: parsed.data.server,
            certificate: issued.certificate,
            privateKey: issued.privateKey,
            controlChannelKey: issued.controlChannelKey,
          });
        }
      } else if (settings.protocol !== "openvpn" && parsed.data.protocol !== "openvpn") {
        const keys = browser
          ? (browser.keys ??
            (await browser.delivery.generateKeys(
              browser.payload.devicePublicKey,
              browser.payload.recipientKey,
            )))
          : options.generateKeys();
        const device = reservedDevice
          ? (() => {
              if (!reservedDevice.address) {
                throw new TaskError("permanent", "VPN device reservation has expired", {
                  code: "system_denied",
                });
              }
              return { id: reservedDevice.id, address: reservedDevice.address };
            })()
          : await createDevice(trx, task, person.id, target, settings, keys.publicKey, clock);
        id = device.id;
        keyFingerprint = keys.fingerprint;
        presharedKey = keys.presharedKey;
        secretValues = [...(options.secretValues ?? []), keys.privateKey, keys.presharedKey];
        profile = renderTunnelProfile({
          ...settings,
          ...keys,
          address: device.address,
          server: parsed.data.server,
        });
        sealed = browser
          ? await browser.delivery.seal(profile, browser.payload.recipientKey, {
              deviceId: id,
              grantId: task.grantId,
              taskId: task.id,
              personId: person.id,
              deviceKeyFingerprint: keys.fingerprint,
            })
          : undefined;
      } else {
        throw new TaskError("retryable", "VPN server snapshot is unavailable", {
          code: "system_unavailable",
        });
      }

      const devices = await readActiveGrantDevices(trx, task.grantId);
      signal.throwIfAborted();
      await applyDevices(
        options,
        target,
        account,
        presharedKey === undefined
          ? devices
          : devices.map((device) =>
              device.id === id && device.protocol !== "openvpn"
                ? { ...device, reserved: undefined, presharedKey }
                : device,
            ),
        secretValues,
      );

      if (browser && sealed) {
        signal.throwIfAborted();
        const createdAt = clock.now();
        await trx
          .updateTable("vpn_device")
          .set({ created_at: createdAt })
          .where("id", "=", id)
          .execute();
        await trx
          .insertInto("vpn_profile_pickup")
          .values({
            device_id: id,
            person_id: person.id,
            sealed,
            expires_at: new Date(createdAt.getTime() + VPN_PICKUP_TTL_MS),
          })
          .execute();
        await browser.delivery.notifyDeviceCreated(trx, {
          deviceId: id,
          grantId: task.grantId,
          personId: person.id,
          name: browser.payload.deviceName,
          resource: target.resource,
          createdAt,
        });
        signal.throwIfAborted();
      } else if (email) {
        const auth = await trx
          .selectFrom("auth_user")
          .select("locale")
          .where("person_id", "=", person.id)
          .executeTakeFirst();
        const locale = supportedLocale(auth?.locale) ?? (await readDefaultLanguage(trx));
        try {
          signal.throwIfAborted();
          await options.send(
            { to: email, locale, protocol: settings.protocol, profile, deviceId: id },
            signal,
          );
        } catch (error) {
          return { failure: secretSafeFailure(error, "VPN profile delivery failed", secretValues) };
        }

        await trx
          .updateTable("vpn_device")
          .set({ delivered_at: clock.now() })
          .where("id", "=", id)
          .execute();
        if (!auth) await queueKeycloakInvitation(trx, person.id, options);
      }
      await audit(
        trx,
        { kind: "system", login: "worker" },
        {
          action: AUDIT_ACTION.VPN_PROFILE_ISSUED,
          objectType: AUDIT_OBJECT_TYPE.VPN_DEVICE,
          objectId: Number(id),
          details: {
            taskId: task.id,
            grantId: task.grantId,
            endpoint: target.ref.object,
            keyFingerprint,
            ...(payload.delivery === "download"
              ? { delivery: "download" }
              : { recipientDomain: email?.slice(email.lastIndexOf("@") + 1).toLowerCase() }),
            ...(task.requestedBy === null ? {} : { requestedBy: task.requestedBy }),
          },
        },
        { clock, secretValues },
      );

      const result = { deviceId: id };
      await trx
        .updateTable("outbox_task")
        .set({
          status: "done",
          result,
          finished_at: clock.now(),
          last_error: null,
        })
        .where("id", "=", task.id)
        .execute();
      return result;
    });

    if (outcome && "failure" in outcome) throw outcome.failure;
    if (transaction) flushTransactionAuditLogs(transaction, options.logger);
    return outcome;
  } catch (error) {
    if (transaction) discardTransactionAuditLogs(transaction);
    throw error;
  }
}
