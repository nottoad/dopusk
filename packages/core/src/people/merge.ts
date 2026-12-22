import type { ConnectorSchemaMap } from "@dopusk/connector-kit";
import type {
  PersonMergeBlocker,
  PersonMergeMoves,
  PersonMergePreviewResponse,
} from "@dopusk/contract";
import type { DB, DopuskDatabase, Person } from "@dopusk/db";
import type { Selectable, Transaction } from "kysely";
import { sql } from "kysely";
import type { Actor } from "../actor";
import { AUDIT_ACTION, AUDIT_OBJECT_TYPE, type AuditLogger, auditedTransaction } from "../audit";
import {
  addressKeepsIdentityLinkTrusted,
  identityLinkTrustedFor,
  normalizeEmail,
  requireAdmin,
  type UserActor,
} from "../auth";
import type { Clock } from "../clock";
import { closePasswordOrdersForPerson } from "../database-password/close";
import { AppError } from "../errors";
import { hasManualAccountLink } from "../external-accounts/manual-link";
import { withDeadlockRetry } from "../offboarding/service";

export interface MergePersonOptions {
  // Connector schemas by system code: a merge refuses a grant of the source in a system whose
  // connector derives the account from the person.
  connectorSchemas: ConnectorSchemaMap;
  // Codes of all configured sign-in systems.
  signInSystems: readonly string[];
  clock?: Clock;
  correlationId?: string;
  logger?: AuditLogger;
  secretValues?: readonly string[];
}

type MergeDb = DopuskDatabase | Transaction<DB>;
type MergePerson = Selectable<Person>;
type ProfileField = "email" | "title" | "team";

interface MergeEvaluation {
  readonly blockers: PersonMergeBlocker[];
  // What a merge would move from the source to the kept person.
  readonly moves: PersonMergeMoves;
  readonly keptEmail: string | null;
}

const OPEN_GRANT_STATUSES = ["pending", "active", "revoking"] as const;
const CLOSED_GRANT_STATUSES = ["revoked", "failed"] as const;
const OPEN_REQUEST_STATUSES = ["pending", "in_progress"] as const;
const MAX_MERGE_LOCK_ATTEMPTS = 3;

// A disabled source keeps its external accounts and sign-in user so disabled accounts cannot
// wake up on the kept person; only closed grants, requests, approvals, and history move.
function movesSourceAccounts(source: MergePerson): boolean {
  return source.status !== "disabled";
}

function keptAccountHolders(targetId: string, source: MergePerson): string[] {
  return movesSourceAccounts(source) ? [targetId, source.id] : [targetId];
}

function assertValidPair(targetId: number, sourceId: number): void {
  for (const [path, id] of [
    ["id", targetId],
    ["sourceId", sourceId],
  ] as const) {
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw new AppError("validation", "Expected a positive person id", {
        issues: [{ path, message: "Expected a positive person id" }],
      });
    }
  }
  if (targetId === sourceId) {
    throw new AppError("validation", "A person cannot be merged into itself", {
      issues: [{ path: "sourceId", message: "Must differ from the kept person" }],
    });
  }
}

async function loadPeople(
  trx: Transaction<DB>,
  targetId: number,
  sourceId: number,
  lock: boolean,
): Promise<{ target: MergePerson; source: MergePerson; loadedIds: ReadonlySet<string> }> {
  const pair = [String(targetId), String(sourceId)];
  const rows = lock
    ? await trx
        .selectFrom("person")
        .selectAll()
        // The identities a merge hands over are locked with the pair, in one id order.
        .where((eb) => eb.or([eb("id", "in", pair), eb("owner_id", "=", String(sourceId))]))
        .orderBy("id")
        .forUpdate()
        .execute()
    : await trx.selectFrom("person").selectAll().where("id", "in", pair).orderBy("id").execute();
  const target = rows.find((row) => row.id === String(targetId));
  const source = rows.find((row) => row.id === String(sourceId));
  if (!target || !source) {
    throw new AppError("not_found", "Person not found");
  }
  return { target, source, loadedIds: new Set(rows.map((row) => row.id)) };
}

// Every rule that forbids the merge, in the order of docs/ARCHITECTURE.md, each with what it
// points at, and the rows a merge would move.
async function evaluate(
  db: MergeDb,
  actor: UserActor,
  target: MergePerson,
  source: MergePerson,
  options: Pick<MergePersonOptions, "connectorSchemas" | "signInSystems">,
): Promise<MergeEvaluation> {
  const { connectorSchemas, signInSystems } = options;
  const targetId = target.id;
  const sourceId = source.id;
  const moveAccounts = movesSourceAccounts(source);
  const accountHolders = keptAccountHolders(targetId, source);
  const blockers: PersonMergeBlocker[] = [];

  if (moveAccounts) {
    const sharedSystems = await db
      .selectFrom("external_account as kept_account")
      .innerJoin(
        "external_account as source_account",
        "source_account.system_id",
        "kept_account.system_id",
      )
      .innerJoin("target_system", "target_system.id", "kept_account.system_id")
      .select("target_system.code")
      .where("kept_account.person_id", "=", targetId)
      .where("source_account.person_id", "=", sourceId)
      .orderBy("target_system.code")
      .execute();
    for (const { code } of sharedSystems) {
      blockers.push({ reason: "merge_same_system_account", systemCode: code });
    }
  }

  const sharedGrants = await db
    .selectFrom("access_grant as kept_grant")
    .innerJoin(
      "access_grant as source_grant",
      "source_grant.entitlement_id",
      "kept_grant.entitlement_id",
    )
    .select("kept_grant.entitlement_id")
    .where("kept_grant.person_id", "=", targetId)
    .where("source_grant.person_id", "=", sourceId)
    .where("kept_grant.status", "in", [...OPEN_GRANT_STATUSES])
    .where("source_grant.status", "in", [...OPEN_GRANT_STATUSES])
    .orderBy("kept_grant.entitlement_id")
    .execute();
  for (const { entitlement_id } of sharedGrants) {
    blockers.push({ reason: "merge_open_grant_conflict", entitlementId: Number(entitlement_id) });
  }

  const sharedBundles = await db
    .selectFrom("bundle_grant as kept_bundle")
    .innerJoin("bundle_grant as source_bundle", "source_bundle.bundle_id", "kept_bundle.bundle_id")
    .select("kept_bundle.bundle_id")
    .where("kept_bundle.person_id", "=", targetId)
    .where("source_bundle.person_id", "=", sourceId)
    .where("kept_bundle.status", "=", "active")
    .where("source_bundle.status", "=", "active")
    .orderBy("kept_bundle.bundle_id")
    .execute();
  for (const { bundle_id } of sharedBundles) {
    blockers.push({ reason: "merge_open_bundle_conflict", bundleId: Number(bundle_id) });
  }

  if (moveAccounts) {
    const signIns = await db
      .selectFrom("auth_user")
      .select("id")
      .where("person_id", "=", sourceId)
      .limit(1)
      .execute();
    if (signIns.length > 0) {
      blockers.push({ reason: "merge_source_has_sign_in" });
    }
  }

  const inFlightGrants = await db
    .selectFrom("access_grant")
    .select("id")
    .where("person_id", "=", sourceId)
    .where("status", "in", ["pending", "revoking"])
    .orderBy("id")
    .execute();
  for (const { id } of inFlightGrants) {
    blockers.push({ reason: "merge_in_progress", grantId: Number(id) });
  }
  const sourceGrants = db.selectFrom("access_grant").select("id").where("person_id", "=", sourceId);
  const queuedTasks = await db
    .selectFrom("outbox_task")
    .select("id")
    .where("status", "=", "queued")
    .where((eb) => eb.or([eb("person_id", "=", sourceId), eb("grant_id", "in", sourceGrants)]))
    .orderBy("id")
    .execute();
  for (const { id } of queuedTasks) {
    blockers.push({ reason: "merge_in_progress", taskId: Number(id) });
  }

  const openRequests = await db
    .selectFrom("request")
    .select("id")
    .where((eb) => eb.or([eb("author_id", "=", sourceId), eb("beneficiary_id", "=", sourceId)]))
    .where("status", "in", [...OPEN_REQUEST_STATUSES])
    .orderBy("id")
    .execute();
  for (const { id } of openRequests) {
    blockers.push({ reason: "merge_open_request", requestId: Number(id) });
  }

  // A plan waiting for approval or its date belongs to one person; merging either side would
  // turn the offboarding into another person's, or leave two open ones for the kept person.
  const openPlans = await db
    .selectFrom("offboarding_plan")
    .select("id")
    .where("person_id", "in", [targetId, sourceId])
    .where("status", "in", ["pending_approval", "scheduled"])
    .orderBy("id")
    .execute();
  for (const { id } of openPlans) {
    blockers.push({ reason: "merge_open_offboarding", planId: Number(id) });
  }

  const sharedItems = await db
    .selectFrom("approval as kept_decision")
    .innerJoin(
      "approval as source_decision",
      "source_decision.request_item_id",
      "kept_decision.request_item_id",
    )
    .select("kept_decision.request_item_id")
    .where("kept_decision.approver_id", "=", targetId)
    .where("source_decision.approver_id", "=", sourceId)
    .orderBy("kept_decision.request_item_id")
    .execute();
  for (const { request_item_id } of sharedItems) {
    blockers.push({ reason: "merge_same_item_decision", requestItemId: Number(request_item_id) });
  }

  const derivedGrants = await db
    .selectFrom("access_grant")
    .innerJoin("entitlement", "entitlement.id", "access_grant.entitlement_id")
    .innerJoin("target_system", "target_system.id", "entitlement.system_id")
    .select(["access_grant.id", "target_system.code"])
    .where("access_grant.person_id", "=", sourceId)
    .where("access_grant.status", "in", [...OPEN_GRANT_STATUSES])
    .orderBy("access_grant.id")
    .execute();
  for (const { id, code } of derivedGrants) {
    if (connectorSchemas[code]?.accountDirectory === "derived") {
      blockers.push({ reason: "merge_derived_account_grant", grantId: Number(id) });
    }
  }
  if (moveAccounts) {
    const derivedAccounts = await db
      .selectFrom("external_account")
      .innerJoin("target_system", "target_system.id", "external_account.system_id")
      .select(["external_account.id", "target_system.code"])
      .where("external_account.person_id", "=", sourceId)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("access_grant")
              .innerJoin("entitlement", "entitlement.id", "access_grant.entitlement_id")
              .select("access_grant.id")
              .where("access_grant.person_id", "=", sourceId)
              .whereRef("entitlement.system_id", "=", "external_account.system_id")
              .where("access_grant.status", "in", [...OPEN_GRANT_STATUSES]),
          ),
        ),
      )
      .orderBy("external_account.id")
      .execute();
    for (const { id, code } of derivedAccounts) {
      if (connectorSchemas[code]?.accountDirectory === "derived") {
        blockers.push({ reason: "merge_derived_account_row", accountId: Number(id) });
      }
    }
  }

  const ownedRequests = await db
    .selectFrom("request as open_request")
    .innerJoin("request_item", "request_item.request_id", "open_request.id")
    .innerJoin("entitlement", "entitlement.id", "request_item.entitlement_id")
    .select("open_request.id")
    .distinct()
    .where("open_request.status", "in", [...OPEN_REQUEST_STATUSES])
    .where("request_item.status", "=", "pending")
    .where((eb) =>
      eb.or([
        eb("open_request.author_id", "=", targetId),
        eb("open_request.beneficiary_id", "=", targetId),
      ]),
    )
    .where((eb) =>
      eb.or([
        eb.exists(
          eb
            .selectFrom("entitlement_owner")
            .select("entitlement_owner.person_id")
            .whereRef("entitlement_owner.entitlement_id", "=", "request_item.entitlement_id")
            .where("entitlement_owner.person_id", "=", sourceId),
        ),
        eb.exists(
          eb
            .selectFrom("system_owner")
            .select("system_owner.person_id")
            .whereRef("system_owner.system_id", "=", "entitlement.system_id")
            .where("system_owner.person_id", "=", sourceId),
        ),
      ]),
    )
    .orderBy("open_request.id")
    .execute();
  for (const { id } of ownedRequests) {
    blockers.push({ reason: "merge_owner_request_conflict", requestId: Number(id) });
  }

  const keptEmail = await resolveKeptEmail(db, target, source);
  const untrustedLinks = await db
    .selectFrom("external_account")
    .innerJoin("person", "person.id", "external_account.person_id")
    .innerJoin("target_system", "target_system.id", "external_account.system_id")
    .select("external_account.id")
    .where("target_system.code", "in", [...signInSystems])
    .where("external_account.person_id", "in", accountHolders)
    .where((eb) =>
      eb.and([
        eb.not(
          identityLinkTrustedFor(eb, {
            personIds: [sql.ref("external_account.person_id")],
            email: sql.ref("person.email"),
          }),
        ),
        identityLinkTrustedFor(eb, {
          personIds: [sql.val(targetId), sql.val(sourceId)],
          email: sql.val(keptEmail),
          // Every account considered here is the kept person's after the merge.
          accountPersonId: sql.val(targetId),
        }),
      ]),
    )
    .orderBy("external_account.id")
    .execute();
  for (const { id } of untrustedLinks) {
    blockers.push({ reason: "merge_identity_link_untrusted", accountId: Number(id) });
  }

  const count = async (query: Promise<{ count: string | number | bigint } | undefined>) =>
    Number((await query)?.count ?? 0);
  const [
    accounts,
    grants,
    openGrants,
    bundleGrants,
    activeBundleGrants,
    requests,
    approvals,
    entitlementOwners,
    systemOwners,
    sharedEntitlements,
    sharedSystemsOwned,
    ownedServiceIdentities,
    activeOwnedServiceIdentities,
  ] = await Promise.all([
    moveAccounts
      ? count(
          db
            .selectFrom("external_account")
            .select((eb) => eb.fn.countAll<string>().as("count"))
            .where("person_id", "=", sourceId)
            .executeTakeFirst(),
        )
      : Promise.resolve(0),
    count(
      db
        .selectFrom("access_grant")
        .select((eb) => eb.fn.countAll<string>().as("count"))
        .where("person_id", "=", sourceId)
        .executeTakeFirst(),
    ),
    count(
      db
        .selectFrom("access_grant")
        .select((eb) => eb.fn.countAll<string>().as("count"))
        .where("person_id", "=", sourceId)
        .where("status", "not in", [...CLOSED_GRANT_STATUSES])
        .executeTakeFirst(),
    ),
    count(
      db
        .selectFrom("bundle_grant")
        .select((eb) => eb.fn.countAll<string>().as("count"))
        .where("person_id", "=", sourceId)
        .executeTakeFirst(),
    ),
    count(
      db
        .selectFrom("bundle_grant")
        .select((eb) => eb.fn.countAll<string>().as("count"))
        .where("person_id", "=", sourceId)
        .where("status", "!=", "revoked")
        .executeTakeFirst(),
    ),
    count(
      db
        .selectFrom("request")
        .select((eb) => eb.fn.countAll<string>().as("count"))
        .where((eb) => eb.or([eb("author_id", "=", sourceId), eb("beneficiary_id", "=", sourceId)]))
        .executeTakeFirst(),
    ),
    count(
      db
        .selectFrom("approval")
        .select((eb) => eb.fn.countAll<string>().as("count"))
        .where("approver_id", "=", sourceId)
        .executeTakeFirst(),
    ),
    count(
      db
        .selectFrom("entitlement_owner")
        .select((eb) => eb.fn.countAll<string>().as("count"))
        .where("person_id", "=", sourceId)
        .executeTakeFirst(),
    ),
    count(
      db
        .selectFrom("system_owner")
        .select((eb) => eb.fn.countAll<string>().as("count"))
        .where("person_id", "=", sourceId)
        .executeTakeFirst(),
    ),
    count(
      db
        .selectFrom("entitlement_owner as source_owner")
        .innerJoin(
          "entitlement_owner as kept_owner",
          "kept_owner.entitlement_id",
          "source_owner.entitlement_id",
        )
        .select((eb) => eb.fn.countAll<string>().as("count"))
        .where("source_owner.person_id", "=", sourceId)
        .where("kept_owner.person_id", "=", targetId)
        .executeTakeFirst(),
    ),
    count(
      db
        .selectFrom("system_owner as source_owner")
        .innerJoin("system_owner as kept_owner", "kept_owner.system_id", "source_owner.system_id")
        .select((eb) => eb.fn.countAll<string>().as("count"))
        .where("source_owner.person_id", "=", sourceId)
        .where("kept_owner.person_id", "=", targetId)
        .executeTakeFirst(),
    ),
    count(
      db
        .selectFrom("person")
        .select((eb) => eb.fn.countAll<string>().as("count"))
        .where("owner_id", "=", sourceId)
        .executeTakeFirst(),
    ),
    count(
      db
        .selectFrom("person")
        .select((eb) => eb.fn.countAll<string>().as("count"))
        .where("owner_id", "=", sourceId)
        .where("status", "!=", "disabled")
        .executeTakeFirst(),
    ),
  ]);

  if (target.status === "disabled") {
    blockers.push({ reason: "merge_person_disabled", personId: Number(targetId) });
  }
  // A disabled source keeps its accounts and sign-in user, so only open access, active packages,
  // ownerships, active owned service identities, or an earlier merge refuse it.
  if (
    source.status === "disabled" &&
    (source.merged_into !== null ||
      openGrants > 0 ||
      activeBundleGrants > 0 ||
      entitlementOwners > 0 ||
      systemOwners > 0 ||
      activeOwnedServiceIdentities > 0)
  ) {
    blockers.push({ reason: "merge_person_disabled", personId: Number(sourceId) });
  }
  const targetIsOwnedService = target.kind === "service" && target.owner_id !== null;
  if (targetIsOwnedService) {
    blockers.push({ reason: "merge_service_identity", personId: Number(targetId) });
  } else if (ownedServiceIdentities > 0 && target.kind !== "employee" && target.kind !== "guest") {
    blockers.push({ reason: "merge_service_identity", personId: Number(targetId) });
  }
  if (source.kind === "service" && source.owner_id !== null) {
    blockers.push({ reason: "merge_service_identity", personId: Number(sourceId) });
  }
  for (const person of [target, source]) {
    if (actor.personId === Number(person.id)) {
      blockers.push({ reason: "own_account", personId: actor.personId });
    }
  }

  return {
    blockers,
    moves: {
      accounts,
      grants,
      bundleGrants,
      requests,
      approvals,
      owners:
        entitlementOwners +
        systemOwners -
        sharedEntitlements -
        sharedSystemsOwned +
        ownedServiceIdentities,
    },
    keptEmail,
  };
}

// The source's value when the kept person's field is empty; undefined leaves the field alone.
function fillEmpty(kept: string | null, merged: string | null): string | undefined {
  if (merged === null || merged.trim() === "") {
    return undefined;
  }
  return kept !== null && kept.trim() !== "" ? undefined : merged;
}

// Whether the kept person, an employee or a guest, may take the address under person_email_uq.
async function addressFreeFor(
  db: MergeDb,
  target: MergePerson,
  source: MergePerson,
  email: string,
): Promise<boolean> {
  if (target.kind !== "employee" && target.kind !== "guest") {
    return true;
  }
  const normalized = normalizeEmail(email);
  if (normalized.length === 0) {
    return true;
  }
  const holder = await db
    .selectFrom("person")
    .select("id")
    .where("id", "not in", [target.id, source.id])
    .where("kind", "in", ["employee", "guest"])
    .where("email", "is not", null)
    .where("email", "=", normalized)
    .limit(1)
    .executeTakeFirst();
  return holder === undefined;
}

// Only employees and guests carry an address eligible for sign-in; legacy and service rows do
// not donate an address to a kept person with an empty email.
function canDonateEmail(source: MergePerson): boolean {
  return source.kind === "employee" || source.kind === "guest";
}

async function resolveKeptEmail(
  db: MergeDb,
  target: MergePerson,
  source: MergePerson,
): Promise<string | null> {
  if (target.email !== null) {
    return normalizeEmail(target.email) || null;
  }
  const sourceEmail = source.email !== null ? normalizeEmail(source.email) || null : null;
  if (
    sourceEmail !== null &&
    canDonateEmail(source) &&
    (await addressFreeFor(db, target, source, sourceEmail))
  ) {
    return sourceEmail;
  }
  return null;
}

// Read trusted sign-in links before row moves so each mark follows the kept address.
async function trustedIdentityLinks(
  trx: Transaction<DB>,
  signInSystems: readonly string[],
  personIds: readonly string[],
): Promise<{ id: string; synced_email: string | null }[]> {
  return trx
    .selectFrom("external_account")
    .innerJoin("person", "person.id", "external_account.person_id")
    .innerJoin("target_system", "target_system.id", "external_account.system_id")
    .select(["external_account.id", "external_account.synced_email"])
    .where("target_system.code", "in", [...signInSystems])
    .where("external_account.person_id", "in", [...personIds])
    // A manual link is untrusted before the merge, and a rewritten mark would trust it once moved.
    .where((eb) => eb.not(hasManualAccountLink))
    .where((eb) =>
      addressKeepsIdentityLinkTrusted(eb, {
        personIds: [sql.ref("external_account.person_id")],
        email: sql.ref("person.email"),
      }),
    )
    .execute();
}

export async function previewPersonMerge(
  db: DopuskDatabase,
  actor: Actor | null,
  targetId: number,
  sourceId: number,
  options: MergePersonOptions,
): Promise<PersonMergePreviewResponse> {
  const admin = requireAdmin(actor);
  assertValidPair(targetId, sourceId);
  return db
    .transaction()
    .setIsolationLevel("repeatable read")
    .execute(async (trx) => {
      const { target, source } = await loadPeople(trx, targetId, sourceId, false);
      const { blockers, moves } = await evaluate(trx, admin, target, source, options);
      return { canMerge: blockers.length === 0, blockers, moves };
    });
}

// An identity was assigned to the source while the merge waited for its locks.
class RetryMergeWithIdentityError extends Error {}

function mergeOnce(
  db: DopuskDatabase,
  admin: UserActor,
  targetId: number,
  sourceId: number,
  options: MergePersonOptions,
): Promise<PersonMergePreviewResponse> {
  return withDeadlockRetry(() =>
    auditedTransaction(
      db,
      {
        actor: admin,
        clock: options.clock,
        correlationId: options.correlationId,
        logger: options.logger,
        secretValues: options.secretValues,
      },
      async ({ trx, clock, audit: record }) => {
        const { target, source, loadedIds } = await loadPeople(trx, targetId, sourceId, true);
        // The locked source takes no further identity, so a new transaction locks all of them.
        const owned = await trx
          .selectFrom("person")
          .select("id")
          .where("owner_id", "=", source.id)
          .execute();
        if (owned.some((row) => !loadedIds.has(row.id))) {
          throw new RetryMergeWithIdentityError();
        }
        if (
          target.email === null &&
          source.email !== null &&
          canDonateEmail(source) &&
          (target.kind === "employee" || target.kind === "guest")
        ) {
          const lockEmail = normalizeEmail(source.email);
          if (lockEmail) {
            // Match syncPersonProfiles so a concurrent snapshot cannot take the address after the check.
            await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`person.email:${lockEmail}`}::text, 0))`.execute(
              trx,
            );
          }
        }
        const { blockers, keptEmail } = await evaluate(trx, admin, target, source, options);
        if (blockers.length > 0) {
          throw new AppError("conflict", "The two people cannot be merged", {
            reason: "merge_blocked",
            blockers,
          });
        }
        const links = await trustedIdentityLinks(
          trx,
          options.signInSystems,
          keptAccountHolders(target.id, source),
        );
        const { moves: moved, movedServiceIdentities } = await moveRows(
          trx,
          target,
          source,
          clock.now(),
        );

        const profile: Partial<Record<ProfileField, string>> = {};
        if (target.email === null && keptEmail !== null) {
          profile.email = keptEmail;
        }
        const title = fillEmpty(target.title, source.title);
        if (title !== undefined) {
          profile.title = title;
        }
        const team = fillEmpty(target.team, source.team);
        if (team !== undefined) {
          profile.team = team;
        }
        if (Object.keys(profile).length > 0) {
          await trx.updateTable("person").set(profile).where("id", "=", target.id).execute();
        }

        // The kept person now holds another address than the one the link was trusted with.
        for (const link of links) {
          if (keptEmail !== null && keptEmail !== link.synced_email) {
            await trx
              .updateTable("external_account")
              .set({ synced_email: keptEmail })
              .where("id", "=", link.id)
              .execute();
          }
        }

        const ownerChangedReceipts = [];
        for (const si of movedServiceIdentities) {
          ownerChangedReceipts.push(
            await record({
              action: AUDIT_ACTION.SERVICE_IDENTITY_OWNER_CHANGED,
              objectType: AUDIT_OBJECT_TYPE.PERSON,
              objectId: Number(si.id),
              details: {
                personId: Number(si.id),
                personLogin: si.login,
                personName: si.full_name,
                source: "merge",
                before: { ownerId: Number(source.id) },
                after: { ownerId: Number(target.id) },
              },
            }),
          );
        }

        const receipt = await record({
          action: AUDIT_ACTION.PERSON_MERGED,
          objectType: AUDIT_OBJECT_TYPE.PERSON,
          objectId: Number(target.id),
          details: {
            login: target.login,
            mergedPersonId: Number(source.id),
            mergedLogin: source.login,
            moved,
            ...(Object.keys(profile).length > 0
              ? {
                  before: Object.fromEntries(
                    Object.keys(profile).map((field) => [field, target[field as ProfileField]]),
                  ),
                  after: profile,
                }
              : {}),
          },
        });

        return {
          result: { canMerge: true, blockers: [], moves: moved },
          audits: [receipt, ...ownerChangedReceipts] as const,
        };
      },
    ),
  );
}

export async function mergePersons(
  db: DopuskDatabase,
  actor: Actor | null,
  targetId: number,
  sourceId: number,
  options: MergePersonOptions,
): Promise<PersonMergePreviewResponse> {
  const admin = requireAdmin(actor);
  assertValidPair(targetId, sourceId);
  for (let attempt = 1; attempt <= MAX_MERGE_LOCK_ATTEMPTS; attempt += 1) {
    try {
      return await mergeOnce(db, admin, targetId, sourceId, options);
    } catch (error) {
      if (!(error instanceof RetryMergeWithIdentityError)) {
        throw error;
      }
    }
  }
  throw new AppError("conflict", "Person merge exceeded lock retry limit");
}

// Moves every reference to the source person. Ownership rows the kept person already has are
// dropped instead, so the unique keys hold.
async function moveRows(
  trx: Transaction<DB>,
  target: MergePerson,
  source: MergePerson,
  now: Date,
): Promise<{
  moves: PersonMergeMoves;
  movedServiceIdentities: ReadonlyArray<{ id: string; login: string; full_name: string }>;
}> {
  const targetId = target.id;
  const sourceId = source.id;
  const count = async (query: Promise<{ count: string | number | bigint } | undefined>) =>
    Number((await query)?.count ?? 0);
  const updated = async (query: Promise<{ numUpdatedRows: bigint | number } | undefined>) =>
    Number((await query)?.numUpdatedRows ?? 0);

  let accounts = 0;
  if (movesSourceAccounts(source)) {
    accounts = await updated(
      trx
        .updateTable("external_account")
        .set({ person_id: targetId })
        .where("person_id", "=", sourceId)
        .executeTakeFirst(),
    );
  } else {
    // Preserve import provenance on unmoved accounts before moving import grants to the kept person
    // so findPersonByIdentityExternalAccount keeps matching the disabled source as person_disabled.
    await trx
      .updateTable("external_account")
      .set({ person_imported_at: now })
      .where("person_id", "=", sourceId)
      .where("person_imported_at", "is", null)
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom("access_grant")
            .innerJoin("entitlement", "entitlement.id", "access_grant.entitlement_id")
            .select("access_grant.id")
            .where("access_grant.person_id", "=", sourceId)
            .whereRef("entitlement.system_id", "=", "external_account.system_id")
            .where("access_grant.origin", "=", "import"),
        ),
      )
      .execute();
  }
  await trx
    .selectFrom("bundle_grant")
    .select("id")
    .where("person_id", "=", sourceId)
    .orderBy("id")
    .forUpdate()
    .execute();
  await trx
    .selectFrom("access_grant")
    .select("id")
    .where("person_id", "=", sourceId)
    .orderBy("id")
    .forUpdate()
    .execute();
  const bundleGrants = await updated(
    trx
      .updateTable("bundle_grant")
      .set({ person_id: targetId })
      .where("person_id", "=", sourceId)
      .executeTakeFirst(),
  );
  const grants = await updated(
    trx
      .updateTable("access_grant")
      .set({ person_id: targetId })
      .where("person_id", "=", sourceId)
      .executeTakeFirst(),
  );
  const requests = await count(
    trx
      .selectFrom("request")
      .select((eb) => eb.fn.countAll<string>().as("count"))
      .where((eb) => eb.or([eb("author_id", "=", sourceId), eb("beneficiary_id", "=", sourceId)]))
      .executeTakeFirst(),
  );
  await trx
    .updateTable("request")
    .set({ author_id: targetId })
    .where("author_id", "=", sourceId)
    .execute();
  await trx
    .updateTable("request")
    .set({ beneficiary_id: targetId })
    .where("beneficiary_id", "=", sourceId)
    .execute();
  const approvals = await updated(
    trx
      .updateTable("approval")
      .set({ approver_id: targetId })
      .where("approver_id", "=", sourceId)
      .executeTakeFirst(),
  );

  await trx
    .deleteFrom("entitlement_owner as source_owner")
    .where("source_owner.person_id", "=", sourceId)
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom("entitlement_owner as kept_owner")
          .select("kept_owner.person_id")
          .whereRef("kept_owner.entitlement_id", "=", "source_owner.entitlement_id")
          .where("kept_owner.person_id", "=", targetId),
      ),
    )
    .execute();
  await trx
    .deleteFrom("system_owner as source_owner")
    .where("source_owner.person_id", "=", sourceId)
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom("system_owner as kept_owner")
          .select("kept_owner.person_id")
          .whereRef("kept_owner.system_id", "=", "source_owner.system_id")
          .where("kept_owner.person_id", "=", targetId),
      ),
    )
    .execute();
  const entitlementOwners = await updated(
    trx
      .updateTable("entitlement_owner")
      .set({ person_id: targetId })
      .where("person_id", "=", sourceId)
      .executeTakeFirst(),
  );
  const systemOwners = await updated(
    trx
      .updateTable("system_owner")
      .set({ person_id: targetId })
      .where("person_id", "=", sourceId)
      .executeTakeFirst(),
  );

  await trx
    .updateTable("notification")
    .set({ recipient_id: targetId })
    .where("recipient_id", "=", sourceId)
    .execute();
  await trx
    .updateTable("outbox_task")
    .set({ person_id: targetId })
    .where("person_id", "=", sourceId)
    .execute();
  await trx
    .updateTable("outbox_task")
    .set({ requested_by: targetId })
    .where("requested_by", "=", sourceId)
    .execute();
  await trx
    .updateTable("setting")
    .set({ updated_by: targetId })
    .where("updated_by", "=", sourceId)
    .execute();
  await trx
    .updateTable("entitlement_cover")
    .set({ created_by: targetId })
    .where("created_by", "=", sourceId)
    .execute();
  await trx
    .updateTable("vpn_device")
    .set({ person_id: targetId })
    .where("person_id", "=", sourceId)
    .execute();
  await trx
    .updateTable("vpn_profile_pickup")
    .set({ person_id: targetId })
    .where("person_id", "=", sourceId)
    .execute();
  await trx
    .updateTable("recertification_campaign")
    .set({ created_by_person_id: targetId })
    .where("created_by_person_id", "=", sourceId)
    .execute();
  await trx
    .updateTable("recertification_item")
    .set({ person_id: targetId })
    .where("person_id", "=", sourceId)
    .execute();
  await trx
    .updateTable("recertification_item")
    .set({ decided_by_person_id: targetId })
    .where("decided_by_person_id", "=", sourceId)
    .execute();
  // An open plan of either person blocks the merge, so these rows only name the source as the
  // subject of a closed plan or as initiator, decider or blocking successor.
  await trx
    .updateTable("offboarding_plan")
    .set({ person_id: targetId })
    .where("person_id", "=", sourceId)
    .execute();
  await trx
    .updateTable("offboarding_plan")
    .set({ initiated_by: targetId })
    .where("initiated_by", "=", sourceId)
    .execute();
  await trx
    .updateTable("offboarding_plan")
    .set({ approved_by: targetId })
    .where("approved_by", "=", sourceId)
    .execute();
  await trx
    .updateTable("offboarding_plan")
    .set({ closed_by: targetId })
    .where("closed_by", "=", sourceId)
    .execute();
  await trx
    .updateTable("offboarding_plan")
    .set({ blocked_person_id: targetId })
    .where("blocked_person_id", "=", sourceId)
    .execute();

  await trx
    .updateTable("governance_request")
    .set({ initiated_by: targetId })
    .where("initiated_by", "=", sourceId)
    .execute();
  await trx
    .updateTable("governance_request")
    .set({ decided_by: targetId })
    .where("decided_by", "=", sourceId)
    .execute();

  const movedServiceIdentities = await trx
    .selectFrom("person")
    .select(["id", "login", "full_name"])
    .where("owner_id", "=", sourceId)
    .orderBy("id", "asc")
    .forUpdate()
    .execute();
  if (movedServiceIdentities.length > 0) {
    await trx
      .updateTable("person")
      .set({ owner_id: targetId })
      .where(
        "id",
        "in",
        movedServiceIdentities.map((si) => si.id),
      )
      .execute();
  }
  await trx
    .updateTable("service_credential")
    .set({ issued_by: targetId })
    .where("issued_by", "=", sourceId)
    .execute();
  await trx
    .updateTable("credential_pickup")
    .set({ owner_person_id: targetId })
    .where("owner_person_id", "=", sourceId)
    .execute();
  await closePasswordOrdersForPerson(trx, sourceId, now);
  await trx
    .deleteFrom("database_password_pickup")
    .where("owner_person_id", "=", sourceId)
    .execute();

  // The address goes first, so the kept person can take it under person_email_uq.
  await trx
    .updateTable("person")
    .set({ status: "disabled", disabled_at: now, merged_into: targetId, email: null })
    .where("id", "=", sourceId)
    .execute();

  return {
    moves: {
      accounts,
      grants,
      bundleGrants,
      requests,
      approvals,
      owners: entitlementOwners + systemOwners + movedServiceIdentities.length,
    },
    movedServiceIdentities,
  };
}
