import type { AppConfig } from "@dopusk/config";
import {
  agentMembersSchema,
  openVpnPublicKeySchema,
  openVpnSerialSchema,
  tunnelPublicKeySchema,
  VPN_CONNECTOR_TYPE,
  vpnExternalRefSchema,
  vpnProfileSnapshotSchema,
} from "@dopusk/connector-vpn/schema";
import type {
  IssueVpnProfilePayload,
  TaskAccepted,
  VpnDevice,
  VpnDevicesResponse,
  VpnGrantDevicesResponse,
  VpnProfilePickupResponse,
} from "@dopusk/contract";
import type { DB, DopuskDatabase } from "@dopusk/db";
import { sql, type Transaction } from "kysely";
import type { Actor } from "../actor";
import { AUDIT_ACTION, AUDIT_OBJECT_TYPE, type AuditLogger, auditedTransaction } from "../audit";
import { requireAdmin, type UserActor } from "../auth";
import type { Clock } from "../clock";
import { findSystemConnection } from "../connector-schemas";
import { AppError } from "../errors";
import type { OutboxService } from "../outbox";
import { requireUser } from "../requests/common";
import { findVpnProfileEndpoint } from "./endpoint";
import { activeVpnDeviceCount, vpnGrantIsActive } from "./policy";

interface VpnDeviceOptions {
  systems: AppConfig["systems"];
}

export interface VpnDeviceMutationOptions extends VpnDeviceOptions {
  outbox: OutboxService;
  clock: Clock;
  correlationId?: string;
  logger?: AuditLogger;
  secretValues?: readonly string[];
}

function requireHolderOrAdmin(actor: UserActor, personId: string): void {
  if (actor.role !== "admin" && String(actor.personId) !== personId) {
    throw new AppError("forbidden", "VPN devices are limited to the grant holder and admins", {
      reason: "holder_only",
    });
  }
}

async function readGrant(db: DopuskDatabase, grantId: string, lock = false) {
  const query = db
    .selectFrom("access_grant")
    .innerJoin("person", "person.id", "access_grant.person_id")
    .innerJoin("entitlement", "entitlement.id", "access_grant.entitlement_id")
    .innerJoin("target_system", "target_system.id", "entitlement.system_id")
    .select([
      "access_grant.id",
      "access_grant.person_id",
      "access_grant.status",
      "access_grant.expires_at",
      "person.status as personStatus",
      "entitlement.external_ref",
      "target_system.id as systemId",
      "target_system.code as systemCode",
      "target_system.connector_type",
    ])
    .where("access_grant.id", "=", grantId);
  const grant = await (lock ? query.forUpdate("access_grant") : query).executeTakeFirst();
  if (!grant) throw new AppError("not_found", "VPN grant not found");
  return grant;
}

function readVpnTarget(
  grant: Awaited<ReturnType<typeof readGrant>>,
  systems: AppConfig["systems"],
) {
  if (grant.connector_type !== VPN_CONNECTOR_TYPE) {
    throw new AppError("not_found", "VPN grant not found");
  }
  const ref = vpnExternalRefSchema.safeParse(grant.external_ref);
  if (!ref.success) {
    throw new AppError("conflict", "VPN endpoint is invalid", { reason: "vpn_endpoint_unknown" });
  }
  const connection = findSystemConnection(systems, grant.systemCode, VPN_CONNECTOR_TYPE);
  return {
    endpoint: ref.data.object,
    settings: findVpnProfileEndpoint(connection, ref.data.object),
  };
}

async function lockGrant(trx: Transaction<DB>, id: string) {
  // Issuance and offboarding take the person lock before the grant lock.
  const person = await trx
    .selectFrom("person")
    .innerJoin("access_grant", "access_grant.person_id", "person.id")
    .select("person.id")
    .where("access_grant.id", "=", id)
    .forUpdate("person")
    .executeTakeFirst();
  if (!person) throw new AppError("not_found", "VPN grant not found");
  return readGrant(trx, id, true);
}

function deviceRows(db: DopuskDatabase) {
  return db
    .selectFrom("vpn_device")
    .innerJoin("person", "person.id", "vpn_device.person_id")
    .innerJoin("target_system", "target_system.id", "vpn_device.system_id")
    .leftJoin("external_account", (join) =>
      join
        .onRef("external_account.person_id", "=", "vpn_device.person_id")
        .onRef("external_account.system_id", "=", "vpn_device.system_id"),
    )
    .leftJoin("external_object", (join) =>
      join
        .onRef("external_object.system_id", "=", "vpn_device.system_id")
        .onRef("external_object.parent_external_id", "=", "vpn_device.endpoint")
        .on("external_object.kind", "=", "membership")
        .on("external_object.external_id", "=", (eb) =>
          eb.fn.coalesce("external_account.external_id", "person.login"),
        ),
    )
    .select([
      "vpn_device.id",
      "vpn_device.grant_id",
      "vpn_device.endpoint",
      "vpn_device.protocol",
      "vpn_device.name",
      "vpn_device.origin",
      "vpn_device.public_key",
      "vpn_device.cert_serial",
      "vpn_device.cert_not_after",
      "vpn_device.created_at",
      "vpn_device.delivered_at",
      "target_system.code as systemCode",
      "external_object.attrs",
      sql<string | null>`host(vpn_device.address)`.as("address"),
    ])
    .where("target_system.connector_type", "=", VPN_CONNECTOR_TYPE)
    .where("vpn_device.revoked_at", "is", null)
    .orderBy("vpn_device.id")
    .$narrowType<{ protocol: VpnDevice["protocol"]; origin: VpnDevice["origin"] }>();
}

function toDevice(
  row: Awaited<ReturnType<ReturnType<typeof deviceRows>["execute"]>>[number],
): VpnDevice {
  const { attrs } = row;
  const credentials = agentMembersSchema.element.shape.credentials.safeParse(
    attrs && typeof attrs === "object" && "devices" in attrs ? attrs.devices : undefined,
  );
  const publicKey =
    row.protocol === "openvpn" ? undefined : tunnelPublicKeySchema.safeParse(row.public_key).data;
  const serial = openVpnSerialSchema.safeParse(row.cert_serial).data;
  const credential = credentials.data?.find((item) =>
    "serial" in item
      ? row.protocol === "openvpn" && item.serial === serial
      : publicKey !== undefined && item.publicKey === publicKey,
  );
  return {
    id: Number(row.id),
    grantId: Number(row.grant_id),
    systemCode: row.systemCode,
    endpoint: row.endpoint,
    protocol: row.protocol,
    name: row.name,
    origin: row.origin,
    publicKey,
    address: row.address ?? undefined,
    hasPsk: credential && "hasPsk" in credential ? credential.hasPsk : undefined,
    lastSeenAt: credential?.lastSeenAt,
    certNotAfter: row.cert_not_after?.toISOString(),
    createdAt: row.created_at.toISOString(),
    deliveredAt: row.delivered_at?.toISOString(),
  };
}

export async function listGrantVpnDevices(
  db: DopuskDatabase,
  actor: Actor | null,
  grantId: number,
  options: VpnDeviceOptions,
): Promise<VpnGrantDevicesResponse> {
  const user = requireUser(actor);
  const grant = await readGrant(db, String(grantId));
  requireHolderOrAdmin(user, grant.person_id);
  const { endpoint, settings } = readVpnTarget(grant, options.systems);
  const items = (await deviceRows(db).where("vpn_device.grant_id", "=", grant.id).execute()).map(
    toDevice,
  );
  if (!settings) return { items };

  const snapshot = await db
    .selectFrom("external_object")
    .select("attrs")
    .where("system_id", "=", grant.systemId)
    .where("kind", "=", "group")
    .where("parent_external_id", "=", "")
    .where("external_id", "=", endpoint)
    .executeTakeFirst();
  const parsed = vpnProfileSnapshotSchema.safeParse(snapshot?.attrs);
  if (!parsed.success || parsed.data.protocol !== settings.protocol) return { items };

  if (settings.protocol === "openvpn" && parsed.data.protocol === "openvpn") {
    return {
      items,
      endpoint: {
        protocol: settings.protocol,
        publicAddress: settings.publicAddress,
        proto: settings.proto,
        controlChannel: settings.controlChannel,
        serverCa: parsed.data.server.serverCa,
        ...(settings.serverName !== undefined ? { serverName: settings.serverName } : {}),
        ...(settings.clientOptions.length > 0 ? { clientOptions: settings.clientOptions } : {}),
      },
    };
  }
  if (settings.protocol === "openvpn" || parsed.data.protocol === "openvpn") return { items };

  return {
    items,
    endpoint: {
      protocol: settings.protocol,
      ...parsed.data.server,
      publicAddress: settings.publicAddress,
      routes: settings.routes,
      dns: settings.dns,
      keepalive: settings.keepalive,
    },
  };
}

export async function listPersonVpnDevices(
  db: DopuskDatabase,
  actor: Actor | null,
  personId: number,
): Promise<VpnDevicesResponse> {
  requireAdmin(actor);
  const id = String(personId);
  const person = await db.selectFrom("person").select("id").where("id", "=", id).executeTakeFirst();
  if (!person) throw new AppError("not_found", "Person not found");
  return {
    items: (await deviceRows(db).where("vpn_device.person_id", "=", id).execute()).map(toDevice),
  };
}

export async function requestVpnProfile(
  db: DopuskDatabase,
  actor: Actor | null,
  grantId: number,
  payload: IssueVpnProfilePayload,
  options: VpnDeviceMutationOptions,
): Promise<TaskAccepted> {
  const user = requireUser(actor);
  return auditedTransaction(db, { ...options, actor: user }, async ({ trx, audit, clock }) => {
    const grant = await lockGrant(trx, String(grantId));
    if (payload.delivery === "download" && String(user.personId) !== grant.person_id) {
      throw new AppError("forbidden", "Only the VPN grant holder can download a profile", {
        reason: "vpn_download_holder_only",
      });
    }
    requireHolderOrAdmin(user, grant.person_id);
    const { endpoint, settings } = readVpnTarget(grant, options.systems);
    if (!vpnGrantIsActive(grant, clock.now())) {
      throw new AppError("conflict", "VPN grant is not active", { reason: "grant_not_active" });
    }
    if (grant.personStatus === "disabled") {
      throw new AppError("conflict", "Person is disabled", { reason: "person_disabled" });
    }
    if (!settings) {
      throw new AppError("conflict", "VPN profile settings are unavailable", {
        reason: "vpn_endpoint_unknown",
      });
    }
    if (
      payload.delivery === "download" &&
      (settings.protocol === "openvpn"
        ? !openVpnPublicKeySchema.safeParse(payload.devicePublicKey).success
        : !tunnelPublicKeySchema.safeParse(payload.devicePublicKey).success)
    ) {
      throw new AppError("validation", "Invalid VPN device public key", {
        issues: [
          {
            path: "devicePublicKey",
            message:
              settings.protocol === "openvpn"
                ? "Expected a P-384 SPKI public key"
                : "Expected a 32-byte X25519 public key",
          },
        ],
      });
    }
    if (
      (await activeVpnDeviceCount(trx, grant.person_id, grant.systemId, endpoint)) >=
      settings.maxDevicesPerPerson
    ) {
      throw new AppError("conflict", "VPN device limit reached", { reason: "vpn_device_limit" });
    }

    const task = await options.outbox.enqueue(trx, {
      operation: "issue_vpn_profile",
      payload,
      grantId: grant.id,
      requestedBy: user.personId,
      idempotencyKey: `issue_vpn_profile:${grant.id}:${crypto.randomUUID()}`,
    });
    const receipt = await audit({
      action: AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP,
      objectType: AUDIT_OBJECT_TYPE.ACCESS_GRANT,
      objectId: grantId,
      details: { operation: "send_vpn_profile", taskId: Number(task.id) },
    });
    return { result: { taskId: Number(task.id) }, audit: receipt };
  });
}

export async function pickupVpnProfile(
  db: DopuskDatabase,
  actor: Actor | null,
  deviceId: number,
  options: Pick<VpnDeviceMutationOptions, "clock" | "correlationId" | "logger" | "secretValues">,
): Promise<VpnProfilePickupResponse> {
  const user = requireUser(actor);
  const personId = String(user.personId);
  const id = String(deviceId);
  return auditedTransaction(db, { ...options, actor: user }, async ({ trx, audit, clock }) => {
    const notFound = () => new AppError("not_found", "VPN profile not available");
    const device = await trx
      .selectFrom("vpn_device")
      .select("grant_id")
      .where("id", "=", id)
      .where("person_id", "=", personId)
      .where("origin", "=", "browser")
      .where("revoked_at", "is", null)
      .where("delivered_at", "is", null)
      .executeTakeFirst();
    if (!device) throw notFound();

    const grant = await lockGrant(trx, device.grant_id);
    const now = clock.now();
    if (
      grant.person_id !== personId ||
      grant.personStatus === "disabled" ||
      !vpnGrantIsActive(grant, now)
    ) {
      throw notFound();
    }
    const pickup = await trx
      .deleteFrom("vpn_profile_pickup")
      .where("device_id", "=", id)
      .where("person_id", "=", personId)
      .where("expires_at", ">", now)
      .returning("sealed")
      .executeTakeFirst();
    if (!pickup) throw notFound();

    const delivered = await trx
      .updateTable("vpn_device")
      .set({ delivered_at: now })
      .where("id", "=", id)
      .where("revoked_at", "is", null)
      .where("delivered_at", "is", null)
      .returning("id")
      .executeTakeFirst();
    if (!delivered) throw notFound();

    const receipt = await audit({
      action: AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP,
      objectType: AUDIT_OBJECT_TYPE.VPN_DEVICE,
      objectId: deviceId,
      details: { operation: "pickup_vpn_profile", grantId: Number(grant.id) },
    });
    return { result: { sealed: pickup.sealed.toString("base64url") }, audit: receipt };
  });
}

export async function revokeVpnDevice(
  db: DopuskDatabase,
  actor: Actor | null,
  deviceId: number,
  options: VpnDeviceMutationOptions,
): Promise<TaskAccepted> {
  const user = requireUser(actor);
  const id = String(deviceId);
  return auditedTransaction(db, { ...options, actor: user }, async ({ trx, audit, clock }) => {
    const device = await trx
      .selectFrom("vpn_device")
      .select("grant_id")
      .where("id", "=", id)
      .executeTakeFirst();
    if (!device) throw new AppError("not_found", "VPN device not found");
    const grant = await lockGrant(trx, device.grant_id);
    requireHolderOrAdmin(user, grant.person_id);
    const { endpoint } = readVpnTarget(grant, options.systems);
    const now = clock.now();
    if (!vpnGrantIsActive(grant, now)) {
      throw new AppError("conflict", "VPN grant is not active", { reason: "grant_not_active" });
    }
    const updated = await trx
      .updateTable("vpn_device")
      .set({ revoked_at: now })
      .where("id", "=", id)
      .where("person_id", "=", grant.person_id)
      .where("system_id", "=", grant.systemId)
      .where("endpoint", "=", endpoint)
      .where("revoked_at", "is", null)
      .returning("id")
      .executeTakeFirst();
    if (!updated) throw new AppError("not_found", "VPN device not found");
    const task = await options.outbox.enqueue(trx, {
      operation: "sync_grant",
      grantId: grant.id,
      idempotencyKey: `sync_grant:${grant.id}:vpn_device:${id}`,
      requestedBy: user.personId,
    });
    const receipt = await audit({
      action: AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP,
      objectType: AUDIT_OBJECT_TYPE.VPN_DEVICE,
      objectId: deviceId,
      details: {
        operation: "revoke_vpn_device",
        grantId: Number(grant.id),
        taskId: Number(task.id),
      },
    });
    return { result: { taskId: Number(task.id) }, audit: receipt };
  });
}
