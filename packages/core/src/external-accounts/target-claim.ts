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

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// The accounts the calls of a grant task may have reached, the one of its last call at the end.
// Undefined for anything but the intent of a grant.
export function readPendingAccounts(
  intent: Readonly<Record<string, unknown>>,
): ConnectorAccount[] | undefined {
  const { kind, account, extraAccounts = [] } = intent;
  if (kind !== "grant" || !Array.isArray(extraAccounts)) return undefined;
  const accounts: ConnectorAccount[] = [];
  for (const stored of account === undefined ? extraAccounts : [...extraAccounts, account]) {
    const pending = isRecord(stored) ? readStoredAccount(stored) : undefined;
    if (!pending) return undefined;
    accounts.push(pending);
  }
  return accounts;
}

// Those accounts in the form an intent keeps them: `account` is the one of the last call, and
// `extraAccounts` lists the ones of earlier calls, if any.
export function intentAccounts(accounts: readonly ConnectorAccount[]) {
  const extraAccounts = accounts.map(storedAccount);
  const account = extraAccounts.pop();
  return {
    ...(account ? { account } : {}),
    ...(extraAccounts.length > 0 ? { extraAccounts } : {}),
  };
}

// The intent of a grant with these accounts on record in place of its own.
export function intentWithAccounts(
  { kind, externalRef, terms }: Readonly<Record<string, unknown>>,
  accounts: readonly ConnectorAccount[],
) {
  return { kind, externalRef, terms, ...intentAccounts(accounts) };
}

// Without an exact ID the address leads to the account, so another address is another target.
function isSameTarget(a: ConnectorAccount, b: ConnectorAccount): boolean {
  return (
    a.externalId === b.externalId &&
    a.exactIdOnly === b.exactIdOnly &&
    (a.exactIdOnly === true || a.login === b.login)
  );
}

// Puts the account of the next call last. It takes the place of its own record and of `requested`,
// the account it was looked up or invited for; every other one stays, as its call may have worked.
export function withPendingAccount(
  pending: readonly ConnectorAccount[],
  account: ConnectorAccount,
  requested: ConnectorAccount = account,
): ConnectorAccount[] {
  const others: ConnectorAccount[] = [];
  const previousIds: string[] = [];
  for (const known of pending) {
    if (isSameTarget(known, account) || isSameTarget(known, requested)) {
      previousIds.push(...(known.previousExternalIds ?? []));
    } else {
      others.push(known);
    }
  }
  return [...others, withPreviousExternalIds(account, previousIds)];
}

export interface TargetClaim {
  readonly taskId: string;
  readonly attempt: number;
  readonly systemId: string;
  readonly personId: string;
  // The account the call is made for, held to its exact ID unless the system has none yet.
  readonly account: ConnectorAccount;
  // The account it was looked up or invited for.
  readonly requested: ConnectorAccount;
}

// Records on the task whose account its connector call is about to reach, and commits before the
// call: no transaction stays open during it, and until the claim is released or expires the account
// cannot be linked, unlinked or disabled for someone else. The intent of a grant lists the same
// account, so a revocation after a lost worker follows the call and not the address. Returns when
// the claim stops guarding the account.
export async function claimExternalAccountTarget(
  db: DopuskDatabase,
  claim: TargetClaim,
  clock: Clock,
  signal: AbortSignal,
): Promise<Date> {
  const { taskId, systemId, personId, account, requested } = claim;
  const { externalId } = account;
  return db.transaction().execute(async (trx) => {
    const task = await trx
      .selectFrom("outbox_task")
      .select(["status", "attempts", "payload"])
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
    // A plain revocation has no intent to keep.
    const intent =
      isRecord(task.payload) && isRecord(task.payload.syncGrantIntent)
        ? task.payload.syncGrantIntent
        : undefined;
    const pending = intent && readPendingAccounts(intent);
    const called = pending && withPendingAccount(pending, account, requested);
    const claimed = JSON.stringify({
      targetClaim: { systemId, externalId, personId, expiresAt: expiresAt.toISOString() },
      ...(intent && called ? { syncGrantIntent: intentWithAccounts(intent, called) } : {}),
    });
    await trx
      .updateTable("outbox_task")
      .set({ payload: sql<Json>`payload || ${claimed}::jsonb` })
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
