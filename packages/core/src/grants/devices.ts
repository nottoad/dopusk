import type { GrantOptions } from "@dopusk/connector-kit";
import { openVpnCredentialSchema, tunnelCredentialSchema } from "@dopusk/connector-vpn/schema";
import type { DB, Json } from "@dopusk/db";
import type { Insertable, Transaction } from "kysely";
import { externalObject } from "../catalog/external-ref";
import { AppError } from "../errors";

type GrantDevice = NonNullable<GrantOptions["devices"]>[number];
export type ImportedVpnProtocol = GrantDevice["protocol"];

export type ImportedVpnDevice =
  | {
      readonly protocol: "openvpn";
      readonly name: string;
      readonly certSerial: string;
      readonly certNotAfter: Date;
      readonly certIssuer: string;
    }
  | {
      readonly protocol: "wireguard" | "amneziawg";
      readonly name: string;
      readonly publicKey: string;
      readonly address: string;
    };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function truncateDeviceName(value: string, fallback: string): string {
  const trimmed = value.trim();
  const source = trimmed.length > 0 ? trimmed : fallback;
  return [...source].slice(0, 64).join("");
}

export function parseImportedVpnDevices(
  protocol: ImportedVpnProtocol,
  memberAttrs: Json | undefined,
): ImportedVpnDevice[] {
  if (!isPlainRecord(memberAttrs) || memberAttrs.devices === undefined) {
    return [];
  }
  if (!Array.isArray(memberAttrs.devices)) {
    throw new AppError("conflict", "VPN snapshot member devices must be an array");
  }
  const rawDevices: unknown[] = memberAttrs.devices;
  const result: ImportedVpnDevice[] = [];

  if (protocol === "openvpn") {
    const seen = new Set<string>();
    for (const item of rawDevices) {
      if (!isPlainRecord(item)) {
        throw new AppError("conflict", "Invalid OpenVPN device entry in snapshot");
      }
      const parsed = openVpnCredentialSchema.safeParse({
        serial: item.serial,
        commonName: item.commonName,
        notAfter: item.notAfter,
        issuer: item.issuer,
      });
      if (
        !parsed.success ||
        parsed.data.issuer === undefined ||
        BigInt(`0x${parsed.data.serial}`) <= 0n
      ) {
        throw new AppError(
          "conflict",
          "Imported OpenVPN device in snapshot is missing valid serial, expiry, or issuer",
        );
      }
      const certNotAfter = new Date(parsed.data.notAfter);
      if (!Number.isFinite(certNotAfter.getTime())) {
        throw new AppError("conflict", "Imported OpenVPN device has an invalid expiry timestamp");
      }
      const key = `${parsed.data.issuer}:${parsed.data.serial}`;
      if (seen.has(key)) {
        throw new AppError(
          "conflict",
          `Duplicate OpenVPN serial "${parsed.data.serial}" in snapshot`,
        );
      }
      seen.add(key);
      result.push({
        protocol: "openvpn",
        name: truncateDeviceName(
          parsed.data.commonName,
          `Imported ${parsed.data.serial.slice(0, 16)}`,
        ),
        certSerial: parsed.data.serial,
        certNotAfter,
        certIssuer: parsed.data.issuer,
      });
    }
    return result;
  }

  const seenKeys = new Set<string>();
  const seenAddresses = new Set<string>();
  for (const item of rawDevices) {
    if (!isPlainRecord(item)) {
      throw new AppError("conflict", "Invalid VPN tunnel device entry in snapshot");
    }
    const rawAddress =
      typeof item.address === "string" ? item.address.trim().replace(/\/32$/, "") : item.address;
    const parsed = tunnelCredentialSchema.safeParse({
      publicKey: item.publicKey,
      address: rawAddress,
    });
    if (!parsed.success) {
      throw new AppError(
        "conflict",
        "Imported VPN tunnel device in snapshot is missing a valid public key or IPv4 address",
      );
    }
    if (seenKeys.has(parsed.data.publicKey) || seenAddresses.has(parsed.data.address)) {
      throw new AppError("conflict", "Duplicate VPN tunnel public key or address in snapshot");
    }
    seenKeys.add(parsed.data.publicKey);
    seenAddresses.add(parsed.data.address);
    result.push({
      protocol,
      name: truncateDeviceName(`Imported ${parsed.data.address}`, "Imported device"),
      publicKey: parsed.data.publicKey,
      address: parsed.data.address,
    });
  }
  return result;
}

export async function insertImportedGrantDevices(
  trx: Transaction<DB>,
  target: {
    grantId: string;
    personId: string;
    systemId: string;
    endpoint: string;
  },
  devices: readonly ImportedVpnDevice[],
  now: Date,
): Promise<number> {
  for (const device of devices) {
    if (device.protocol === "openvpn") {
      await insertGrantDevice(trx, {
        grant_id: target.grantId,
        person_id: target.personId,
        system_id: target.systemId,
        endpoint: target.endpoint,
        protocol: "openvpn",
        name: device.name,
        origin: "imported",
        public_key: null,
        address: null,
        cert_serial: device.certSerial,
        certificate: null,
        cert_not_after: device.certNotAfter,
        cert_issuer: device.certIssuer,
        created_at: now,
      });
    } else {
      await insertGrantDevice(trx, {
        grant_id: target.grantId,
        person_id: target.personId,
        system_id: target.systemId,
        endpoint: target.endpoint,
        protocol: device.protocol,
        name: device.name,
        origin: "imported",
        public_key: device.publicKey,
        address: device.address,
        cert_serial: null,
        certificate: null,
        cert_not_after: null,
        cert_issuer: null,
        created_at: now,
      });
    }
  }
  return devices.length;
}

// Adds the devices the grant does not store yet, whatever the state of the stored rows.
export async function insertMissingImportedGrantDevices(
  trx: Transaction<DB>,
  target: {
    grantId: string;
    personId: string;
    systemId: string;
    endpoint: string;
  },
  devices: readonly ImportedVpnDevice[],
  now: Date,
): Promise<ImportedVpnDevice[]> {
  const stored = await trx
    .selectFrom("vpn_device")
    .select(["public_key", "cert_issuer", "cert_serial"])
    .where("grant_id", "=", target.grantId)
    .execute();
  const storedSerials = new Set(
    stored.flatMap(({ cert_issuer, cert_serial }) =>
      cert_serial === null ? [] : [`${cert_issuer}:${cert_serial}`],
    ),
  );
  const storedKeys = new Set(
    stored.flatMap(({ public_key }) => (public_key === null ? [] : [public_key])),
  );
  const missing = devices.filter((device) =>
    device.protocol === "openvpn"
      ? !storedSerials.has(`${device.certIssuer}:${device.certSerial}`)
      : !storedKeys.has(device.publicKey),
  );
  await insertImportedGrantDevices(trx, target, missing, now);
  return missing;
}

export async function insertGrantDevice(
  trx: Transaction<DB>,
  device: Insertable<DB["vpn_device"]>,
) {
  const grant = await trx
    .selectFrom("access_grant")
    .innerJoin("entitlement", "entitlement.id", "access_grant.entitlement_id")
    .select(["access_grant.person_id", "entitlement.system_id", "entitlement.external_ref"])
    .where("access_grant.id", "=", String(device.grant_id))
    .forShare()
    .executeTakeFirst();
  if (
    !grant ||
    grant.person_id !== String(device.person_id) ||
    grant.system_id !== String(device.system_id) ||
    externalObject(grant.external_ref) !== device.endpoint
  ) {
    throw new Error(`VPN device does not match grant ${device.grant_id}`);
  }

  return trx.insertInto("vpn_device").values(device).returning("id").executeTakeFirstOrThrow();
}

export async function readActiveGrantDevices(
  trx: Transaction<DB>,
  grantId: string,
): Promise<GrantDevice[]> {
  const rows = await trx
    .selectFrom("vpn_device")
    .leftJoin("vpn_profile_pickup", "vpn_profile_pickup.device_id", "vpn_device.id")
    .select([
      "vpn_device.id",
      "vpn_device.protocol",
      "vpn_device.public_key",
      "vpn_device.address",
      "vpn_device.cert_serial",
      "vpn_device.cert_not_after",
      "vpn_device.origin",
      "vpn_device.delivered_at",
      "vpn_profile_pickup.device_id as pickup_device_id",
    ])
    .where("vpn_device.grant_id", "=", grantId)
    .where("vpn_device.revoked_at", "is", null)
    .orderBy("vpn_device.id")
    .$narrowType<{ protocol: GrantDevice["protocol"] }>()
    .execute();

  return rows.map(
    ({
      id,
      protocol,
      public_key,
      address,
      cert_serial,
      cert_not_after,
      origin,
      delivered_at,
      pickup_device_id,
    }) => {
      if (protocol === "openvpn") {
        return {
          id,
          protocol,
          ...(public_key !== null ? { publicKey: public_key } : {}),
          ...(cert_serial !== null && cert_not_after !== null
            ? { certificate: { serial: cert_serial, notAfter: cert_not_after } }
            : {}),
        };
      }

      if (public_key === null || address === null) {
        throw new Error(`VPN device ${id} is missing its public key or address`);
      }
      return {
        id,
        protocol,
        publicKey: public_key,
        address,
        ...(origin === "browser" && delivered_at === null && pickup_device_id === null
          ? { reserved: true }
          : {}),
      };
    },
  );
}

export async function revokeGrantDevices(
  trx: Transaction<DB>,
  grantId: string,
  revokedAt: Date,
): Promise<void> {
  await trx
    .updateTable("vpn_device")
    .set({ revoked_at: revokedAt })
    .where("grant_id", "=", grantId)
    .where("revoked_at", "is", null)
    .execute();
}
