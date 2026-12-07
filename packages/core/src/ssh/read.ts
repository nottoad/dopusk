import type { SystemConfig } from "@dopusk/config";
import { SSH_CA_CONNECTOR_TYPE, sshCaConnectionSchema } from "@dopusk/connector-ssh-ca/schema";
import {
  DEFAULT_LIST_LIMIT,
  type ListSshCertificatesQuery,
  type SshCaResponse,
  type SshCertificateListResponse,
} from "@dopusk/contract";
import type { DopuskDatabase } from "@dopusk/db";
import type { Actor } from "../actor";
import { requireAdmin, requireAuth } from "../auth";
import { AppError } from "../errors";

export async function listSshCertificates(
  db: DopuskDatabase,
  actor: Actor | null,
  { person, serial, system, cursor, limit = DEFAULT_LIST_LIMIT }: ListSshCertificatesQuery,
): Promise<SshCertificateListResponse> {
  const user = requireAuth(actor);
  if (user.kind !== "user") {
    throw new AppError("forbidden", "SSH certificate history requires a user session", {
      reason: "session_required",
    });
  }

  const hasFilters = person !== undefined || serial !== undefined || system !== undefined;
  if (hasFilters) requireAdmin(user);
  const personId = hasFilters ? person : user.personId;

  let query = db
    .selectFrom("ssh_certificate as cert")
    .innerJoin("target_system as target", "target.id", "cert.system_id")
    .select([
      "cert.serial",
      "cert.person_id",
      "target.code",
      "cert.key_fingerprint",
      "cert.ca_fingerprint",
      "cert.principals",
      "cert.valid_after",
      "cert.valid_before",
      "cert.issued_at",
    ]);
  if (personId !== undefined) query = query.where("cert.person_id", "=", String(personId));
  if (system !== undefined) query = query.where("target.code", "=", system);
  if (serial !== undefined) query = query.where("cert.serial", "=", serial);
  if (cursor !== undefined) query = query.where("cert.serial", "<", cursor);

  const rows = await query
    .orderBy("cert.serial", "desc")
    .limit(limit + 1)
    .execute();
  const items = rows.slice(0, limit).map((row) => ({
    serial: row.serial,
    personId: Number(row.person_id),
    system: row.code,
    keyFingerprint: row.key_fingerprint,
    caFingerprint: row.ca_fingerprint,
    principals: row.principals,
    validAfter: row.valid_after.toISOString(),
    validBefore: row.valid_before.toISOString(),
    issuedAt: row.issued_at.toISOString(),
  }));
  return { items, nextCursor: rows.length > limit ? (items.at(-1)?.serial ?? null) : null };
}

export function getSshCa(
  actor: Actor | null,
  systems: readonly SystemConfig[],
  code: string,
): SshCaResponse {
  requireAdmin(actor);
  const system = systems.find(
    (entry) => entry.code === code && entry.type === SSH_CA_CONNECTOR_TYPE,
  );
  if (!system) throw new AppError("not_found", "SSH CA system not found");
  const config = sshCaConnectionSchema.safeParse(system.connection);
  if (!config.success) throw new AppError("internal", "Invalid SSH CA connection configuration");
  return {
    caPublicKey: config.data.caPublicKey,
    additionalTrustedKeys: config.data.additionalTrustedKeys,
  };
}
