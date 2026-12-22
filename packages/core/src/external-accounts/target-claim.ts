import { type ConnectorAccount, ConnectorError } from "@dopusk/connector-kit";
import type { DB, DopuskDatabase, Json } from "@dopusk/db";
import { sql, type Transaction } from "kysely";
import { AUDIT_ACTION, AUDIT_OBJECT_TYPE } from "../audit/actions";
import type { Clock } from "../clock";

// The queue gives an attempt up after 15 minutes by default. A claim is removed with its attempt;
// the term only frees the account when the worker died before that.
const CLAIM_TTL_MS = 15 * 60_000;

// Serializes the owner check of an account with whoever changes its owner. The account may have no
// row yet, so the lock is on its ID. It is a leaf: take it after every row lock of the transaction.
export async function lockExternalAccountTarget(
  trx: Transaction<DB>,
  systemId: string,
  externalId: string,
): Promise<void> {
  const key = `external_account_target:${systemId}:${externalId}`;
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(trx);
}

// Whether a grant synchronization may be calling the system for this account right now. The answer
// holds only under the lock above.
export async function hasActiveTargetClaim(
  trx: Transaction<DB>,
  systemId: string,
  externalId: string,
  now: Date,
  options: { excludePersonId?: string; excludeTaskId?: string } = {},
): Promise<boolean> {
  const target = JSON.stringify({ targetClaim: { systemId, externalId } });
  let query = trx
    .selectFrom("outbox_task")
    .select("id")
    .where("operation", "=", "sync_grant")
    .where("status", "=", "queued")
    .where(sql<boolean>`payload @> ${target}::jsonb`)
    .where(sql<boolean>`(payload #>> '{targetClaim,expiresAt}')::timestamptz > ${now}`);
  if (options.excludePersonId !== undefined) {
    const personId = options.excludePersonId;
    query = query.where(sql<boolean>`payload #>> '{targetClaim,personId}' <> ${personId}`);
  }
  if (options.excludeTaskId !== undefined) {
    query = query.where("id", "<>", options.excludeTaskId);
  }
  return (await query.limit(1).executeTakeFirst()) !== undefined;
}

// An account in the form a task payload keeps it.
export function storedAccount(account: ConnectorAccount) {
  return {
    externalId: account.externalId,
    ...(account.login !== undefined ? { login: account.login } : {}),
    exactIdOnly: account.exactIdOnly === true,
    previousExternalIds: [...(account.previousExternalIds ?? [])],
  };
}

export interface TargetClaim {
  readonly taskId: string;
  readonly attempt: number;
  readonly systemId: string;
  readonly personId: string;
  // The account the call is made for, held to its exact ID unless the system has none yet.
  readonly account: ConnectorAccount;
}

// Records on the task whose account its connector call is about to reach, and commits before the
// call: no transaction stays open during it, and until the claim is released or expires the account
// cannot be linked, unlinked or disabled for someone else. The intent of a grant takes the same
// account, so a revocation after a lost worker follows the call and not the address. Returns when
// the claim stops guarding the account.
export async function claimExternalAccountTarget(
  db: DopuskDatabase,
  claim: TargetClaim,
  clock: Clock,
  signal: AbortSignal,
): Promise<Date> {
  const { taskId, systemId, personId, account } = claim;
  const { externalId } = account;
  return db.transaction().execute(async (trx) => {
    const task = await trx
      .selectFrom("outbox_task")
      .select(["status", "attempts"])
      .where("id", "=", taskId)
      .forUpdate()
      .executeTakeFirst();
    // Only a queued task guards the account, and a newer delivery has a claim of its own.
    if (task?.status !== "queued" || task.attempts > claim.attempt) {
      throw new ConnectorError(
        "retryable",
        "system_unavailable",
        "The queue gave the attempt up before its connector call",
      );
    }
    await lockExternalAccountTarget(trx, systemId, externalId);
    const holder = await trx
      .selectFrom("external_account")
      .select("person_id")
      .where("system_id", "=", systemId)
      .where("external_id", "=", externalId)
      .executeTakeFirst();
    if (holder?.person_id && holder.person_id !== personId) {
      throw new ConnectorError(
        "permanent",
        "email_mismatch",
        "The account the call would reach is linked to another person",
      );
    }
    const now = clock.now();
    const others = { excludePersonId: personId, excludeTaskId: taskId };
    if (await hasActiveTargetClaim(trx, systemId, externalId, now, others)) {
      throw new ConnectorError(
        "retryable",
        "system_unavailable",
        "The account is being synchronized for another person",
      );
    }
    // Waiting for the locks above can outlast the attempt.
    if (signal.aborted) {
      throw new ConnectorError(
        "retryable",
        "system_unavailable",
        "The attempt was cancelled before its connector call",
      );
    }
    const expiresAt = new Date(now.getTime() + CLAIM_TTL_MS);
    const targetClaim = JSON.stringify({
      targetClaim: { systemId, externalId, personId, expiresAt: expiresAt.toISOString() },
    });
    const held = JSON.stringify(storedAccount(account));
    // Without an intent, as in a plain revocation, jsonb_set leaves the payload as it is.
    await trx
      .updateTable("outbox_task")
      .set({
        payload: sql<Json>`
          jsonb_set(payload, '{syncGrantIntent,account}', ${held}::jsonb) || ${targetClaim}::jsonb
        `,
      })
      .where("id", "=", taskId)
      .execute();
    return expiresAt;
  });
}

// A claim a newer delivery has taken over is not this attempt's to release.
export async function releaseExternalAccountTarget(
  db: DopuskDatabase,
  taskId: string,
  attempt: number,
): Promise<void> {
  await db
    .updateTable("outbox_task")
    .set({ payload: sql<Json>`payload - 'targetClaim'` })
    .where("id", "=", taskId)
    .where("status", "=", "queued")
    .where("attempts", "<=", attempt)
    .where(sql<boolean>`payload ? 'targetClaim'`)
    .execute();
}

function readExternalIds(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
}

// The IDs a linked account had before connectors found it under a new one. Protection configured
// for any of them still covers the account.
export async function loadPreviousExternalIds(
  db: DopuskDatabase | Transaction<DB>,
  accountId: string,
): Promise<string[]> {
  const events = await db
    .selectFrom("audit_event")
    .select("details")
    .where("object_type", "=", AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT)
    .where("object_id", "=", accountId)
    .where("action", "=", AUDIT_ACTION.EXTERNAL_ACCOUNT_LINKED)
    .where(sql<boolean>`details ->> 'method' = 'connector_resolved'`)
    .orderBy("id", "asc")
    .execute();
  const ids = events.flatMap(({ details }) =>
    details !== null && typeof details === "object" && !Array.isArray(details)
      ? readExternalIds([
          details.previousExternalId,
          ...readExternalIds(details.previousExternalIds),
        ])
      : [],
  );
  return [...new Set(ids)];
}

export function withPreviousExternalIds(
  account: ConnectorAccount,
  ids: readonly string[],
): ConnectorAccount {
  const known = new Set([...(account.previousExternalIds ?? []), ...ids]);
  known.delete(account.externalId);
  return known.size > 0 ? { ...account, previousExternalIds: [...known] } : account;
}

export function readStoredAccount(
  stored: Readonly<Record<string, unknown>>,
): ConnectorAccount | undefined {
  if (typeof stored.externalId !== "string") return undefined;
  return withPreviousExternalIds(
    {
      externalId: stored.externalId,
      ...(typeof stored.login === "string" ? { login: stored.login } : {}),
      exactIdOnly: stored.exactIdOnly === true ? true : undefined,
    },
    readExternalIds(stored.previousExternalIds),
  );
}
