import type { SystemConfig } from "@dopusk/config";
import {
  createSshCaExternalRefSchema,
  fingerprintSshPublicKey,
  type ParsedSshPublicKey,
  parseSshPublicKey,
  SSH_CA_CONNECTOR_TYPE,
  sshCaConnectionSchema,
} from "@dopusk/connector-ssh-ca/schema";
import type { TaskAccepted } from "@dopusk/contract";
import type { DB, DopuskDatabase } from "@dopusk/db";
import { sql, type Transaction } from "kysely";
import type { Actor } from "../actor";
import {
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  type AuditLogger,
  audit,
  discardTransactionAuditLogs,
  flushTransactionAuditLogs,
} from "../audit";
import { requireAuth } from "../auth";
import type { Clock } from "../clock";
import { AppError } from "../errors";
import {
  type DbId,
  type OutboxHandlerContext,
  type OutboxService,
  type OutboxTaskFor,
  TaskError,
} from "../outbox";

const MAX_GRANT_ID = 9_223_372_036_854_775_807n;
const MAX_PRINCIPALS = 256;
const HOUR_MS = 3_600_000;

function parsePublicKey(value: unknown): ParsedSshPublicKey | undefined {
  try {
    return typeof value === "string" ? parseSshPublicKey(value) : undefined;
  } catch {
    return undefined;
  }
}

function grantIdsFrom(values: readonly unknown[]): string[] | undefined {
  const ids = new Set<string>();
  for (const value of values) {
    if (
      typeof value !== "string" &&
      typeof value !== "bigint" &&
      (typeof value !== "number" || !Number.isSafeInteger(value))
    )
      return undefined;
    const id = String(value);
    if (!/^[1-9]\d{0,18}$/.test(id) || BigInt(id) > MAX_GRANT_ID) return undefined;
    ids.add(id);
  }
  return ids.size > 0 ? [...ids] : undefined;
}

async function lockEligibleGrants(
  trx: Transaction<DB>,
  personId: string,
  systemId: string,
  grantIds: readonly string[] | undefined,
  clock: Clock,
) {
  let query = trx
    .selectFrom("access_grant")
    .innerJoin("entitlement", "entitlement.id", "access_grant.entitlement_id")
    .select(["access_grant.id", "access_grant.expires_at", "entitlement.external_ref"])
    .where("access_grant.person_id", "=", personId)
    .where("entitlement.system_id", "=", systemId)
    .where("access_grant.status", "=", "active");
  if (grantIds) query = query.where("access_grant.id", "in", grantIds);
  const rows = await query.orderBy("access_grant.id").forUpdate("access_grant").execute();
  const now = clock.now();
  const grants = rows.filter((grant) => grant.expires_at === null || grant.expires_at > now);
  return { grants, now };
}

export interface RequestSshCertificateInput {
  system: string;
  publicKey: string;
  grantIds?: readonly DbId[];
}

export async function requestSshCertificate(
  db: DopuskDatabase,
  actor: Actor | null,
  input: RequestSshCertificateInput,
  options: { clock: Clock; outbox: OutboxService },
): Promise<TaskAccepted> {
  const user = requireAuth(actor);
  if (user.kind !== "user") {
    throw new AppError("forbidden", "SSH certificates require a user session", {
      reason: "session_required",
    });
  }
  const key = parsePublicKey(input.publicKey);
  if (!key) {
    throw new AppError("validation", "Unsupported SSH public key", {
      issues: [{ path: "publicKey", message: "ssh_key_unsupported" }],
    });
  }
  const selectedIds = input.grantIds === undefined ? undefined : grantIdsFrom(input.grantIds);
  if (input.grantIds !== undefined && (!selectedIds || selectedIds.length > MAX_PRINCIPALS)) {
    throw new AppError("validation", "Select at least one valid grant ID", {
      issues: [{ path: "grantIds", message: "Select at least one valid grant ID" }],
    });
  }
  const fingerprint = await fingerprintSshPublicKey(key.canonical);
  const personId = String(user.personId);

  return db.transaction().execute(async (trx) => {
    const person = await trx
      .selectFrom("person")
      .select("status")
      .where("id", "=", personId)
      .forUpdate()
      .executeTakeFirst();
    if (person?.status !== "active") {
      throw new AppError("forbidden", "The certificate holder is inactive", {
        reason: "person_disabled",
      });
    }
    const system = await trx
      .selectFrom("target_system")
      .select("id")
      .where("code", "=", input.system.trim())
      .where("connector_type", "=", SSH_CA_CONNECTOR_TYPE)
      .executeTakeFirst();
    if (!system) throw new AppError("not_found", "SSH CA system not found");

    const { grants } = await lockEligibleGrants(
      trx,
      personId,
      system.id,
      selectedIds,
      options.clock,
    );
    if (grants.length === 0 || (selectedIds && grants.length !== selectedIds.length)) {
      throw new AppError("forbidden", "SSH certificates require active grants held by the caller", {
        reason: selectedIds ? "holder_only" : "grant_not_active",
      });
    }
    if (grants.length > MAX_PRINCIPALS) {
      throw new AppError("validation", "Select fewer SSH grants", {
        issues: [{ path: "grantIds", message: "Select fewer SSH grants" }],
      });
    }
    const grantIds = grants.map((grant) => grant.id);
    const task = await options.outbox.enqueue(trx, {
      operation: "issue_ssh_certificate",
      personId,
      systemId: system.id,
      requestedBy: personId,
      idempotencyKey: `ssh:${personId}:${system.id}:${fingerprint}:${grantIds.join(",")}`,
      payload: { publicKey: key.canonical, grantIds },
    });
    return { taskId: Number(task.id) };
  });
}

interface IssueOptions {
  systems: readonly SystemConfig[];
  sign: (
    systemCode: string,
    input: {
      userPublicKey: string;
      serial: bigint;
      login: string;
      principals: readonly string[];
      expiresAt: Date;
    },
  ) => Promise<{ certificate: string; validAfter: Date; validBefore: Date }>;
  secretValues?: readonly string[];
  logger?: AuditLogger;
}

function inactiveSshGrant(): TaskError {
  return new TaskError("permanent", "SSH certificate requires active grants of an active person", {
    code: "ssh_grant_inactive",
  });
}

export async function issueSshCertificate(
  task: OutboxTaskFor<"issue_ssh_certificate">,
  ctx: OutboxHandlerContext,
  options: IssueOptions,
) {
  const { db, clock, signal, attempt } = ctx;
  let transaction: Transaction<DB> | undefined;
  try {
    const result = await db.transaction().execute(async (trx) => {
      transaction = trx;
      const person = await trx
        .selectFrom("person")
        .select(["id", "login", "status"])
        .where("id", "=", task.personId)
        .forUpdate()
        .executeTakeFirst();
      const queued = await trx
        .selectFrom("outbox_task")
        .select("id")
        .where("id", "=", task.id)
        .where("status", "=", "queued")
        .where("attempts", "=", attempt)
        .forUpdate()
        .executeTakeFirst();
      if (!queued) return;
      signal.throwIfAborted();
      if (person?.status !== "active" || task.requestedBy !== person.id) throw inactiveSshGrant();

      const payload =
        task.payload !== null && typeof task.payload === "object" && !Array.isArray(task.payload)
          ? task.payload
          : undefined;
      const key = parsePublicKey(payload?.publicKey);
      if (!key) {
        throw new TaskError("permanent", "Unsupported SSH public key", {
          code: "ssh_key_unsupported",
        });
      }
      const selectedIds = Array.isArray(payload?.grantIds)
        ? grantIdsFrom(payload.grantIds)
        : undefined;
      if (!selectedIds || selectedIds.length > MAX_PRINCIPALS) throw inactiveSshGrant();
      const user = await trx
        .selectFrom("auth_user")
        .select(["id", "role"])
        .where("person_id", "=", person.id)
        .executeTakeFirst();
      if (!user) throw inactiveSshGrant();

      const system = await trx
        .selectFrom("target_system")
        .select("code")
        .where("id", "=", task.systemId)
        .where("connector_type", "=", SSH_CA_CONNECTOR_TYPE)
        .executeTakeFirst();
      const configured = options.systems.find(
        (entry) => entry.code === system?.code && entry.type === SSH_CA_CONNECTOR_TYPE,
      );
      if (!configured) {
        throw new TaskError("permanent", "SSH CA system is not configured", {
          code: "system_denied",
        });
      }
      const connection = sshCaConnectionSchema.safeParse(configured.connection);
      if (!connection.success) {
        const hasAlgorithm = configured.connection.caAlgorithm !== undefined;
        throw new TaskError("permanent", "SSH CA configuration cannot be used for signing", {
          code: hasAlgorithm ? "ssh_ca_algorithm_unavailable" : "system_denied",
        });
      }
      const { grants, now } = await lockEligibleGrants(
        trx,
        person.id,
        task.systemId,
        selectedIds,
        clock,
      );
      if (selectedIds.length !== grants.length) throw inactiveSshGrant();

      const externalRef = createSshCaExternalRefSchema(connection.data.forbiddenLogins);
      const approved = new Set<string>();
      let validUntil = now.getTime() + Number(connection.data.certTtl.slice(0, -1)) * HOUR_MS;
      for (const grant of grants) {
        const parsed = externalRef.safeParse(grant.external_ref);
        if (!parsed.success) throw inactiveSshGrant();
        approved.add(parsed.data.object);
        if (grant.expires_at !== null)
          validUntil = Math.min(validUntil, grant.expires_at.getTime());
      }
      const principals = [...approved].sort();
      if (
        principals.length === 0 ||
        principals.length > MAX_PRINCIPALS ||
        Math.floor(validUntil / 1000) <= now.getTime() / 1000
      )
        throw inactiveSshGrant();

      const [caFingerprint, keyFingerprint] = await Promise.all([
        fingerprintSshPublicKey(connection.data.caPublicKey),
        fingerprintSshPublicKey(key.canonical),
      ]);
      const { serial } = await trx
        .selectNoFrom(sql<string>`nextval('ssh_certificate_serial_seq')`.as("serial"))
        .executeTakeFirstOrThrow();
      signal.throwIfAborted();
      const signed = await options.sign(configured.code, {
        serial: BigInt(serial),
        login: person.login,
        userPublicKey: key.canonical,
        principals,
        expiresAt: new Date(validUntil),
      });
      signal.throwIfAborted();
      if (!(signed.validBefore.getTime() <= validUntil && signed.validBefore > clock.now())) {
        throw inactiveSshGrant();
      }
      await trx
        .insertInto("ssh_certificate")
        .values({
          serial,
          task_id: task.id,
          system_id: task.systemId,
          person_id: person.id,
          ca_fingerprint: caFingerprint,
          key_type: key.type,
          key_fingerprint: keyFingerprint,
          public_key: key.canonical,
          principals,
          key_id: `dopusk:${person.login}:${serial}`,
          valid_after: signed.validAfter,
          valid_before: signed.validBefore,
          certificate: signed.certificate,
          issued_at: now,
        })
        .execute();
      await trx
        .insertInto("ssh_certificate_grant")
        .values(
          grants.map((grant) => ({
            serial,
            grant_id: grant.id,
          })),
        )
        .execute();

      const result = {
        serial,
        certificate: signed.certificate,
        validAfter: signed.validAfter.toISOString(),
        validBefore: signed.validBefore.toISOString(),
        principals,
      };
      await audit(
        trx,
        {
          kind: "user",
          userId: user.id,
          personId: Number(person.id),
          login: person.login,
          role: user.role === "admin" ? "admin" : "user",
        },
        {
          action: AUDIT_ACTION.SSH_CERTIFICATE_ISSUED,
          objectType: AUDIT_OBJECT_TYPE.SSH_CERTIFICATE,
          objectId: Number(serial),
          details: {
            systemCode: configured.code,
            serial,
            principals,
            keyFingerprint,
            validBefore: result.validBefore,
            grantIds: grants.map((grant) => grant.id),
            taskId: task.id,
          },
        },
        { clock, secretValues: options.secretValues },
      );
      signal.throwIfAborted();
      await trx
        .updateTable("outbox_task")
        .set({
          status: "done",
          result,
          finished_at: clock.now(),
          last_error: null,
        })
        .where("id", "=", task.id)
        .executeTakeFirstOrThrow();
      signal.throwIfAborted();
      return result;
    });
    if (transaction) flushTransactionAuditLogs(transaction, options.logger);
    return result;
  } catch (error) {
    if (transaction) discardTransactionAuditLogs(transaction);
    throw error;
  }
}
