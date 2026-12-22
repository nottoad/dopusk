import { type AppConfig, redactSecrets, type SystemConfig } from "@dopusk/config";
import {
  type AccountResult,
  type Connector,
  type ConnectorAccount,
  ConnectorError,
  type ExternalRef,
  type GrantOptions,
  type MutationResult,
  type ServiceAccountResult,
} from "@dopusk/connector-kit";
import { VPN_CONNECTOR_TYPE } from "@dopusk/connector-vpn/schema";
import { type ConnectorErrorReason, connectorErrorReasonSchema } from "@dopusk/contract";
import type { DB, DopuskDatabase, Json } from "@dopusk/db";
import { getMeter } from "@dopusk/observability";
import { sql, type Transaction } from "kysely";
import type { Actor } from "../actor";
import {
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  AUDIT_REASON_CODE_SET,
  type AuditLogger,
  type AuditReasonCode,
  audit,
  discardTransactionAuditLogs,
  flushTransactionAuditLogs,
} from "../audit";
import { catalogAccessLevels } from "../catalog/levels";
import { recalculateRequestStatuses } from "../catalog/request-status";
import type { Clock } from "../clock";
import { getConnectorSchema } from "../connector-schemas";
import { closePasswordOrdersForGrants } from "../database-password/close";
import type { ExtensionNotifier } from "../extension";
import { hasManualAccountLink } from "../external-accounts/manual-link";
import { setExternalAccountPerson, unlinkExternalAccount } from "../external-accounts/set-person";
import {
  claimExternalAccountTarget,
  intentAccounts,
  intentWithAccounts,
  loadPreviousExternalIds,
  readPendingAccounts,
  readStoredAccount,
  releaseExternalAccountTarget,
  storedAccount,
  withPendingAccount,
  withPreviousExternalIds,
} from "../external-accounts/target-claim";
import { withDeadlockRetry } from "../offboarding/service";
import {
  type OutboxFailureInfo,
  type OutboxHandlerContext,
  type OutboxService,
  type OutboxTaskFor,
  TaskError,
  validateOutboxPayload,
} from "../outbox";
import {
  commitServiceCredentialGrant,
  createServiceCredentialGrant,
  prepareServiceCredentialGrant,
  revokeGrantServiceCredentials,
} from "../service-identities/credential-sync";
import { requireIamSubject } from "../snapshot/iam-subject";
import { findVpnProfileEndpoint } from "../vpn/endpoint";
import { levelChangeJobItemId } from "./change";
import { derivedAccount, derivesAccountFromLogin } from "./derived-account";
import { readActiveGrantDevices, revokeGrantDevices } from "./devices";
import { type ExpiryReconcileConfig, getGrantExpiryMode, transitionExpiredGrant } from "./expiry";
import {
  type GrantNotifier,
  notifyDriftRegrantFailed,
  notifyGrantActive,
  notifyGrantFailed,
  notifyGrantRevoked,
  notifyRevokeFailed,
} from "./notifications";
import { liveSourceItemIds, releaseLiveSources, setDirectTerms } from "./sources";
import { cancelUndeliveredItems, type UndeliveredCancelReason } from "./undelivered";

const SYSTEM_ACTOR: Actor = { kind: "system", login: "system" };
const CONNECTOR_ERROR_REASON_SET: ReadonlySet<string> = new Set(connectorErrorReasonSchema.options);
const EXPIRED_REVOKE_BUCKET_BOUNDARIES_SECONDS = [0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600];
// The refusals a connector gives before it writes anything. Any other error may follow a write.
const UNWRITTEN_REASONS: ReadonlySet<ConnectorErrorReason> = new Set([
  "account_missing",
  "email_missing",
  "protected_account",
  "role_missing",
]);
const MAX_REBIND_ATTEMPTS = 3;
// A claimed call ends this long before its claim does, so that it sends nothing without one.
const CLAIM_MARGIN_MS = 30_000;

function recordExpiredToRevokedMetric(durationSeconds: number, systemCode: string): void {
  try {
    getMeter()
      .createHistogram("expired_to_revoked_duration_seconds", {
        description: "Duration in seconds from grant expiry to completed revocation",
        unit: "s",
        advice: {
          explicitBucketBoundaries: EXPIRED_REVOKE_BUCKET_BOUNDARIES_SECONDS,
        },
      })
      .record(durationSeconds, { system: systemCode });
  } catch {
    // Metrics failure must not affect the committed use case.
  }
}

export interface SyncGrantDeps {
  resolveConnector: (systemCode: string) => Connector;
  outbox: OutboxService;
  notify: GrantNotifier & ExtensionNotifier;
  reconcileConfig: Omit<ExpiryReconcileConfig, "systems"> & {
    systems: readonly (ExpiryReconcileConfig["systems"][number] &
      Partial<Pick<SystemConfig, "connection">>)[];
    auth?: Pick<AppConfig["auth"], "identitySystem">;
  };
  supportsAccountCreation?: (systemCode: string, connector: Connector) => boolean;
  onSecretRejected?: (systemCode: string, error: unknown) => Promise<void>;
  onApprovalToGrantingDuration?: (durationSeconds: number, systemCode: string) => void;
  secretValues?: readonly string[];
  logger?: AuditLogger & { warn?: (message: string, details?: unknown) => void };
}

export interface SyncGrantFailureDeps {
  notify: GrantNotifier;
  // Takes over the accounts that only the failed task knows about.
  outbox?: OutboxService;
  secretValues?: readonly string[];
}

export interface SyncGrantResult {
  status: "active" | "revoking" | "revoked" | "failed";
  result: "changed" | "already" | "noop";
}

interface MissingAccount {
  missingAccount: { personId: string; systemId: string; systemCode: string };
}

type SyncOutcome = SyncGrantResult | MissingAccount;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseExternalRef(raw: Json, entitlementId: string): ExternalRef {
  if (!isPlainObject(raw) || typeof raw.object !== "string" || raw.object.trim() === "") {
    throw new TaskError("permanent", `Entitlement ${entitlementId} has invalid external_ref`, {
      code: "group_missing",
    });
  }
  return { ...raw, object: raw.object };
}

function asAuditReasonCode(value: string | null): AuditReasonCode | undefined {
  if (value !== null && AUDIT_REASON_CODE_SET.has(value)) {
    return value as AuditReasonCode;
  }
  return undefined;
}

function defaultSupportsAccountCreation(connector: Connector): boolean {
  return (
    typeof connector.ensureAccount === "function" &&
    connector.describe().capabilities.includes("ensureAccount")
  );
}

function toConnectorErrorReason(
  error: Pick<OutboxFailureInfo, "kind" | "code">,
): ConnectorErrorReason {
  if (error.code !== undefined && CONNECTOR_ERROR_REASON_SET.has(error.code)) {
    return error.code as ConnectorErrorReason;
  }
  return error.kind === "retryable" ? "system_unavailable" : "unknown";
}

function convertToTaskError(error: unknown, secretValues: readonly string[]): never {
  if (error instanceof TaskError) {
    throw error;
  }
  if (error instanceof ConnectorError) {
    throw new TaskError(error.kind, redactSecrets(error.message, secretValues), {
      code: error.reason,
      cause: error,
      ...(error.detail !== undefined ? { details: { connectorDetail: error.detail } } : {}),
    });
  }
  const message = error instanceof Error ? error.message : String(error);
  throw new TaskError("retryable", redactSecrets(message, secretValues), { cause: error });
}

function missingAccountError(): ConnectorError {
  return new ConnectorError(
    "permanent",
    "account_missing",
    "The account does not exist in the system",
  );
}

function readGrant(trx: Transaction<DB>, grantId: string) {
  return trx
    .selectFrom("access_grant")
    .selectAll()
    .where("id", "=", grantId)
    .forUpdate()
    .executeTakeFirst();
}

// A transaction that writes its own task locks that row before the grant, as the queue's failure
// handler does. A key share lock is enough: the handler skips a row it cannot lock, while drift
// enforcement and a people merge, which hold the grant first, can still update the row.
function shareLockTask(trx: Transaction<DB>, taskId: string) {
  return trx
    .selectFrom("outbox_task")
    .select("id")
    .where("id", "=", taskId)
    .forKeyShare()
    .executeTakeFirst();
}

async function loadApprovedLevelChange(trx: Transaction<DB>, grantId: string, itemId: string) {
  const item = await trx
    .selectFrom("request_item")
    .innerJoin("request", "request.id", "request_item.request_id")
    .select([
      "request_item.id",
      "request_item.request_id",
      "request_item.level",
      "request.author_id",
    ])
    .where("request_item.id", "=", itemId)
    .where("request_item.grant_id", "=", grantId)
    .where("request_item.kind", "=", "level")
    .where("request_item.status", "=", "approved")
    .executeTakeFirst();
  return item?.level == null ? undefined : { ...item, level: item.level };
}

async function loadSyncTarget(trx: Transaction<DB>, grantId: string) {
  const grant = await readGrant(trx, grantId);
  if (!grant) {
    return undefined;
  }

  const [entitlement, person] = await Promise.all([
    trx
      .selectFrom("entitlement")
      .innerJoin("target_system", "target_system.id", "entitlement.system_id")
      .select((eb) => [
        "entitlement.id",
        "entitlement.system_id",
        "entitlement.code",
        "entitlement.name",
        "entitlement.reconcile_mode",
        "entitlement.external_ref",
        "target_system.connector_type",
        eb.ref("target_system.code").as("system_code"),
        eb.ref("target_system.name").as("system_name"),
      ])
      .where("entitlement.id", "=", grant.entitlement_id)
      .executeTakeFirstOrThrow(),
    trx
      .selectFrom("person")
      .select(["id", "login", "full_name", "email", "status", "kind", "purpose"])
      .where("id", "=", grant.person_id)
      .executeTakeFirstOrThrow(),
  ]);

  const directAccount = await trx
    .selectFrom("external_account")
    .select(["id", "external_id", "login"])
    .where("system_id", "=", entitlement.system_id)
    .where("person_id", "=", grant.person_id)
    .executeTakeFirst();
  const account =
    directAccount ??
    (grant.status === "revoking"
      ? await trx
          .selectFrom("service_credential")
          .innerJoin(
            "external_account",
            "external_account.id",
            "service_credential.external_account_id",
          )
          .select(["external_account.id", "external_account.external_id", "external_account.login"])
          .where("service_credential.grant_id", "=", grant.id)
          .orderBy("service_credential.id", "desc")
          .limit(1)
          .executeTakeFirst()
      : undefined);

  const requestItem =
    grant.request_item_id === null
      ? undefined
      : await trx
          .selectFrom("request_item")
          .innerJoin("request", "request.id", "request_item.request_id")
          .select([
            "request_item.id",
            "request_item.request_id",
            "request_item.status",
            "request.author_id",
          ])
          .where("request_item.id", "=", grant.request_item_id)
          .executeTakeFirst();

  return { grant, entitlement, person, account, requestItem };
}

type SyncTarget = NonNullable<Awaited<ReturnType<typeof loadSyncTarget>>>;

type ConnectorPlan = {
  connector: Connector;
  externalRef: ExternalRef;
  target: SyncTarget;
} & (
  | {
      kind: "revoke";
      account: ConnectorAccount;
      // Set while the linked account is not to be revoked: the IDs that account may have.
      keptIds?: readonly string[];
      // Whether a live grant keeps it. When the link has no address, a grant goes to the one of the
      // person, and a revocation does not.
      keptByLiveGrant?: boolean;
    }
  | {
      kind: "grant";
      account: ConnectorAccount;
      // The accounts the calls of earlier attempts may have reached.
      pendingAccounts: readonly ConnectorAccount[];
      options: GrantOptions | undefined;
    }
  | { kind: "service"; targetLevel: string | null }
);

type GrantPlan = Extract<ConnectorPlan, { kind: "grant" }>;
type RevokePlan = Extract<ConnectorPlan, { kind: "revoke" }>;

interface ConnectorFinished {
  plan: ConnectorPlan;
  mutation: MutationResult;
  provisioned?: ServiceAccountResult;
  // The account a revocation was carried out on. Absent when the call was left out or found nobody.
  revoked?: ConnectorAccount;
}

interface AccountOwner {
  systemId: string;
  personId: string;
}

interface ClaimedAccount {
  // Null when the system has no such account.
  account: ConnectorAccount | null;
  // Absent for a connector that cannot look accounts up: nothing is claimed for it.
  expiresAt?: Date;
}

type SyncPhaseOutcome =
  | SyncOutcome
  // An accepted grant whose account link has yet to follow it.
  | (SyncGrantResult & { rebind: Rebinding })
  | { plan: ConnectorPlan }
  | { serviceLock: { systemId: string; personId: string } }
  | {
      compensation: {
        connector: Connector;
        account: ConnectorAccount;
        externalRef: ExternalRef;
        systemCode: string;
        owner: AccountOwner;
      };
      status: "revoking" | "revoked" | "failed";
    };

// Rolls Phase 2 back when the queue gave the attempt up while the level was being written.
class Phase2AbortedError extends Error {}

// Rolls a rebinding pass back when another writer stored or moved the new ID meanwhile.
class RetryRebindError extends Error {}

// The items of every live source follow the grant they wait for.
async function settleSourceItems(
  trx: Transaction<DB>,
  grant: { id: string; request_item_id: string | null },
  status: "provisioned" | "failed",
  now: Date,
): Promise<void> {
  const itemIds = await liveSourceItemIds(trx, grant);
  if (itemIds.length === 0) {
    return;
  }
  const settled = await trx
    .updateTable("request_item")
    .set({ status })
    .where("id", "in", itemIds)
    .where("status", "=", "approved")
    .returning("request_id")
    .execute();
  await recalculateRequestStatuses(
    trx,
    settled.map((item) => item.request_id),
    now,
  );
}

const WITHDRAWN_ITEM_REASON = {
  expired: "term_passed",
  offboarding: "offboarding",
} as const satisfies Record<string, UndeliveredCancelReason>;

// A grant that must not be granted any more (expired before it was granted, or its holder is
// disabled) is withdrawn under its lock before any external call: revoking with the reason, a
// revoke job for an earlier attempt that may have reached the system, and the item closed.
async function withdrawBeforeGranting(
  trx: Transaction<DB>,
  target: SyncTarget,
  reason: keyof typeof WITHDRAWN_ITEM_REASON,
  options: { clock: Clock; now: Date; outbox: OutboxService; secretValues: readonly string[] },
): Promise<SyncGrantResult> {
  const { grant, entitlement, person, requestItem } = target;
  const auditOptions = { clock: options.clock, secretValues: options.secretValues };

  await releaseLiveSources(trx, [grant.id], reason, options.now);
  await closePasswordOrdersForGrants(trx, [grant.id], options.now);
  await trx
    .updateTable("access_grant")
    .set({ status: "revoking", revoke_reason: reason })
    .where("id", "=", grant.id)
    .execute();

  await options.outbox.enqueue(trx, {
    operation: "sync_grant",
    grantId: grant.id,
    grantStatus: "revoking",
    expiresAt: grant.expires_at,
    requestedBy: null,
  });

  await audit(
    trx,
    SYSTEM_ACTOR,
    {
      action: AUDIT_ACTION.GRANT_REVOKED,
      objectType: AUDIT_OBJECT_TYPE.ACCESS_GRANT,
      objectId: Number(grant.id),
      details: {
        systemCode: entitlement.system_code,
        systemName: entitlement.system_name,
        entitlementId: Number(entitlement.id),
        entitlementCode: entitlement.code,
        entitlementName: entitlement.name,
        personId: Number(person.id),
        personLogin: person.login,
        personName: person.full_name,
        status: "revoking",
        reason,
        ...(requestItem ? { requestId: Number(requestItem.request_id) } : {}),
      },
    },
    auditOptions,
  );

  await cancelUndeliveredItems(trx, [grant.id], WITHDRAWN_ITEM_REASON[reason], {
    now: options.now,
    record: (input) => audit(trx, SYSTEM_ACTOR, input, auditOptions),
  });

  return { status: "revoking", result: "noop" };
}

async function withdrawChangingGrant(
  trx: Transaction<DB>,
  target: SyncTarget,
  reason: keyof typeof WITHDRAWN_ITEM_REASON,
  deps: Pick<SyncGrantDeps, "outbox" | "notify" | "reconcileConfig">,
  options: { clock: Clock; now: Date; secretValues: readonly string[] },
): Promise<SyncGrantResult> {
  if (reason === "expired") {
    const mode = getGrantExpiryMode(target.entitlement, deps.reconcileConfig);
    if (mode !== "enforce") {
      await transitionExpiredGrant(trx, target, mode, { ...options, notify: deps.notify });
      return { status: "revoked", result: "noop" };
    }
  }
  return withdrawBeforeGranting(trx, target, reason, { ...options, outbox: deps.outbox });
}

type EnsureAccountOutcome =
  | "enqueued"
  | "account_created"
  | "person_disabled"
  // The account task this sync waited for was refused for good; a later sync task is a new attempt.
  | { refused: ConnectorErrorReason };

// Holds no grant lock, so it may wait for the person row: an in-flight ensure_account keeps that
// row from its first statement until its account commits, and the read after the lock sees that
// commit. The idempotency key deduplicates only queued jobs, so a finished one needs that read.
// The sign-in account stays requested for an administrator's retry; for any other system a refusal
// ends the sync here, so no retry calls user creation on a system that already said no.
async function enqueueEnsureAccount(
  ctx: OutboxHandlerContext,
  task: OutboxTaskFor<"sync_grant">,
  outbox: OutboxService,
  target: MissingAccount["missingAccount"],
  identitySystem: string | undefined,
): Promise<EnsureAccountOutcome> {
  return ctx.db.transaction().execute(async (trx) => {
    const person = await trx
      .selectFrom("person")
      .select("status")
      .where("id", "=", target.personId)
      .forNoKeyUpdate()
      .executeTakeFirstOrThrow();
    if (person.status === "disabled") {
      return "person_disabled";
    }
    const account = await trx
      .selectFrom("external_account")
      .select("id")
      .where("system_id", "=", target.systemId)
      .where("person_id", "=", target.personId)
      .executeTakeFirst();
    if (account) {
      return "account_created";
    }
    if (target.systemCode !== identitySystem) {
      const newest = await trx
        .selectFrom("outbox_task")
        .select(["status", "result"])
        .where("operation", "=", "ensure_account")
        .where("person_id", "=", target.personId)
        .where("system_id", "=", target.systemId)
        .where("id", ">", task.id)
        .orderBy("id", "desc")
        .limit(1)
        .executeTakeFirst();
      if (
        newest?.status === "failed" &&
        isPlainObject(newest.result) &&
        newest.result.kind === "permanent"
      ) {
        const { code } = newest.result;
        return {
          refused: toConnectorErrorReason({
            kind: "permanent",
            code: typeof code === "string" ? code : undefined,
          }),
        };
      }
    }
    await outbox.enqueue(trx, {
      operation: "ensure_account",
      personId: target.personId,
      systemId: target.systemId,
      requestedBy: task.requestedBy,
    });
    return "enqueued";
  });
}

async function lockSyncGrant(trx: Transaction<DB>, grantId: string) {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`sync_grant:${grantId}`}, 0))`.execute(
    trx,
  );
}

async function lockGrantHierarchy(trx: Transaction<DB>, grantId: string) {
  const subject = await trx
    .selectFrom("access_grant")
    .innerJoin("entitlement", "entitlement.id", "access_grant.entitlement_id")
    .innerJoin("target_system", "target_system.id", "entitlement.system_id")
    .select(["access_grant.person_id", "entitlement.system_id", "target_system.connector_type"])
    .where("access_grant.id", "=", grantId)
    .executeTakeFirst();
  if (!subject) return undefined;
  const ancestors = getConnectorSchema(subject.connector_type)?.ancestors;
  if (ancestors) {
    // A cascade can delete a descendant's external membership before its grant commits.
    const key = `sync_grant_hierarchy:${subject.system_id}:${subject.person_id}`;
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`.execute(trx);
  }
  return ancestors;
}

// The account a call for `requested` reached, held to its exact ID: the next call for it must not
// pick another one. The IDs it was requested under stay part of the connector's protection check,
// and so does the stored login while the ID is the same.
function heldAccount(
  requested: ConnectorAccount,
  reached: ConnectorAccount = requested,
): ConnectorAccount {
  const account = reached.externalId === requested.externalId ? requested : reached;
  return withPreviousExternalIds({ ...account, exactIdOnly: true }, [
    ...(requested.previousExternalIds ?? []),
    requested.externalId,
  ]);
}

// Whom a grant invites when the system has no account for the person; null when it cannot invite.
// The new ID is unknown until the answer, so the address has to lead a revocation to the account.
function inviteeOf({
  connector,
  account,
  target,
}: Pick<GrantPlan, "connector" | "account" | "target">): ConnectorAccount | null {
  if (!connector.ensureAccount) return null;
  const login = account.login ?? target.person.email;
  return login === null ? account : { ...account, login };
}

function grantIntent(plan: GrantPlan, accounts: readonly ConnectorAccount[]) {
  return {
    kind: plan.kind,
    externalRef: plan.target.entitlement.external_ref,
    terms: grantTerms(plan.options),
    ...intentAccounts(accounts),
  };
}

// What the intent of an attempt starts with. After a lookup the claim adds the account of the call;
// without one the call follows at once and goes by the ID alone.
function initialPendingAccounts({ connector, account, pendingAccounts }: GrantPlan) {
  return connector.resolveAccount
    ? pendingAccounts
    : withPendingAccount(pendingAccounts, heldAccount(account), account);
}

// The account the calls for a grant start from: the linked one, or the one named after the person.
function currentAccount(
  { account, entitlement, person }: SyncTarget,
  schema = getConnectorSchema(entitlement.connector_type),
): ConnectorAccount | undefined {
  if (account) {
    return {
      externalId: account.external_id,
      ...(account.login !== null ? { login: account.login } : {}),
    };
  }
  return schema && derivesAccountFromLogin(schema) ? derivedAccount(person) : undefined;
}

// Whether a call for `other` is certain to reach this account: they share the ID and, unless this
// one is held to it, the address that would lead elsewhere once nobody has that ID.
function isReachedBy(account: ConnectorAccount, other: ConnectorAccount): boolean {
  return (
    account.externalId === other.externalId &&
    (account.exactIdOnly === true || account.login === other.login)
  );
}

function isReachedByLink(target: SyncTarget, account: ConnectorAccount): boolean {
  const linked = currentAccount(target);
  return linked !== undefined && isReachedBy(account, linked);
}

// Set when a grant reached another account than the one the person is linked to.
function findRebinding({ plan, mutation }: ConnectorFinished) {
  if (plan.kind !== "grant") return undefined;
  const resolved = mutation.resolvedAccount;
  const accountId = plan.target.account?.id;
  if (!resolved || !accountId || resolved.externalId === plan.account.externalId) return undefined;
  return {
    resolved,
    accountId,
    requestedId: plan.account.externalId,
    personId: plan.target.grant.person_id,
    systemId: plan.target.entitlement.system_id,
  };
}

type Rebinding = NonNullable<ReturnType<typeof findRebinding>>;

async function writeReboundAccount(
  trx: Transaction<DB>,
  accountId: string,
  values: { external_id: string; login: string | null },
): Promise<void> {
  try {
    // The other ID is another account: nothing that vouched for the old one carries over.
    await trx
      .updateTable("external_account")
      .set({
        ...values,
        disabled_at: null,
        created_by_dopusk: false,
        synced_email: null,
        person_imported_at: null,
      })
      .where("id", "=", accountId)
      .execute();
  } catch (error) {
    const taken =
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "23505" &&
      "constraint" in error &&
      error.constraint === "external_account_system_id_external_id_key";
    if (!taken) throw error;
    throw new RetryRebindError("The new external ID was stored concurrently", { cause: error });
  }
}

// Moves the person's link to the account a grant reached: one pass in a transaction of its own that
// locks no grant or request, because approvals lock a request before its person, and drift actions
// lock a drift row before the grant. The order is target_system -> person -> drift_event ->
// external_account.
async function rebindResolvedAccount(
  trx: Transaction<DB>,
  rebinding: Rebinding,
  options: { clock: Clock; secretValues: readonly string[]; signal: AbortSignal },
): Promise<void> {
  const { resolved, systemId, personId } = rebinding;
  // Snapshot and reconciliation hold the system row while they store accounts and drift.
  const system = await trx
    .selectFrom("target_system")
    .select(["code", "name"])
    .where("id", "=", systemId)
    .forShare()
    .executeTakeFirstOrThrow();
  const person = await trx
    .selectFrom("person")
    .select(["login", "full_name", "status"])
    .where("id", "=", personId)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow();
  if (person.status === "disabled") return;

  const known = await trx
    .selectFrom("external_account")
    .select("id")
    .where("system_id", "=", systemId)
    .where("external_id", "=", resolved.externalId)
    .executeTakeFirst();
  const ids = known ? [rebinding.accountId, known.id] : [rebinding.accountId];
  // Open drift rows before their accounts, the order manual unlink and drift actions take. An
  // unlink also clears the missing items of the person's grants, so those are taken here too.
  await trx
    .selectFrom("drift_event")
    .select("id")
    .where("resolved_at", "is", null)
    .where((eb) =>
      eb.or([
        eb("external_account_id", "in", ids),
        eb.and([
          eb("kind", "=", "missing"),
          eb(
            "grant_id",
            "in",
            eb
              .selectFrom("access_grant")
              .innerJoin("entitlement", "entitlement.id", "access_grant.entitlement_id")
              .select("access_grant.id")
              .where("access_grant.person_id", "=", personId)
              .where("access_grant.status", "in", ["pending", "active"])
              .where("entitlement.system_id", "=", systemId),
          ),
        ]),
      ]),
    )
    .orderBy("id", "asc")
    .forUpdate()
    .execute();
  const rows = await trx
    .selectFrom("external_account")
    .select(["id", "external_id", "login", "person_id"])
    .where("id", "in", ids)
    .orderBy("id", "asc")
    .forUpdate()
    .execute();
  const current = rows.find((row) => row.id === rebinding.accountId);
  // A merge or another link change since the call leaves nothing the call can vouch for.
  if (current?.person_id !== personId || current.external_id !== rebinding.requestedId) return;
  const other = rows.find((row) => row.id === known?.id);
  if (known && other?.external_id !== resolved.externalId) {
    throw new RetryRebindError("The row of the new external ID was moved concurrently");
  }
  // An account another person holds stays theirs.
  if (other && other.person_id !== null) return;

  // Read before the records below, which become the latest ones of these accounts.
  const { manual } = await trx
    .selectFrom("external_account")
    .select(hasManualAccountLink.as("manual"))
    .where("id", "=", current.id)
    .executeTakeFirstOrThrow();
  const priorIds = await loadPreviousExternalIds(trx, current.id);
  // Waiting for the locks above can outlast the attempt, and the queue then drops its result.
  if (options.signal.aborted) return;
  const now = options.clock.now();
  const next = other ?? current;
  const login = resolved.login ?? next.login;
  if (other) {
    await unlinkExternalAccount(trx, {
      accountId: current.id,
      personId,
      systemId,
      now,
      missingInSnapshot: true,
    });
    await setExternalAccountPerson(trx, other.id, personId, now);
    await trx
      .updateTable("external_account")
      .set({ login, disabled_at: null })
      .where("id", "=", other.id)
      .execute();
  } else {
    const values = { external_id: resolved.externalId, login };
    await writeReboundAccount(trx, current.id, values);
    // The old member is gone: enforcing what was seen on it would reach the new one.
    await trx
      .updateTable("drift_event")
      .set({ resolved_at: now, resolution: "disappeared", last_error: null })
      .where("external_account_id", "=", current.id)
      .where("resolved_at", "is", null)
      .execute();
  }

  const previousExternalIds = [...new Set([...priorIds, current.external_id])].filter(
    (id) => id !== resolved.externalId,
  );
  const details = {
    method: "connector_resolved",
    systemCode: system.code,
    systemName: system.name,
    personId: Number(personId),
    personLogin: person.login,
    personName: person.full_name,
  };
  if (other) {
    await audit(
      trx,
      SYSTEM_ACTOR,
      {
        action: AUDIT_ACTION.EXTERNAL_ACCOUNT_UNLINKED,
        objectType: AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT,
        objectId: Number(current.id),
        details: {
          ...details,
          externalId: current.external_id,
          accountLogin: current.login ?? undefined,
        },
      },
      options,
    );
  }
  await audit(
    trx,
    SYSTEM_ACTOR,
    {
      action: AUDIT_ACTION.EXTERNAL_ACCOUNT_LINKED,
      objectType: AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT,
      objectId: Number(next.id),
      details: {
        ...details,
        externalId: resolved.externalId,
        previousExternalId: current.external_id,
        previousExternalIds,
        accountLogin: login ?? undefined,
        ...(manual ? { preservedManualLink: true } : {}),
      },
    },
    options,
  );
}

async function enqueueDescendantSyncs(
  trx: Transaction<DB>,
  target: SyncTarget,
  object: string,
  ancestors: (object: string) => readonly string[],
  now: Date,
  outbox: OutboxService,
  repeatedBy?: { taskId: string; attempt: number },
): Promise<void> {
  const { grant, entitlement } = target;
  // A repeated revocation may follow a cascade that already called the system while its row is
  // still queued, so every execution needs a task of its own.
  const cause =
    repeatedBy === undefined ? grant.id : `${grant.id}:${repeatedBy.taskId}:${repeatedBy.attempt}`;
  const descendants = await trx
    .selectFrom("access_grant")
    .innerJoin("entitlement", "entitlement.id", "access_grant.entitlement_id")
    .select([
      "access_grant.id",
      sql<string | null>`${sql.ref("entitlement.external_ref")} ->> 'object'`.as("object"),
    ])
    .where("entitlement.system_id", "=", entitlement.system_id)
    .where("access_grant.person_id", "=", grant.person_id)
    .where("access_grant.status", "in", ["active", "pending"])
    .where("access_grant.valid_from", "<=", now)
    .where((eb) => eb.or([eb("expires_at", "is", null), eb("expires_at", ">", now)]))
    .execute();
  for (const descendant of descendants) {
    if (descendant.object !== null && ancestors(descendant.object).includes(object)) {
      await outbox.enqueue(trx, {
        operation: "sync_grant",
        grantId: descendant.id,
        idempotencyKey: `sync_grant:${descendant.id}:cascade:${cause}`,
        requestedBy: null,
      });
    }
  }
}

export function isCascadeGrantSyncKey(key: string, grantId: string): boolean {
  return /^sync_grant:([0-9]+):cascade:[0-9]+(?::[0-9]+:[0-9]+)?$/.exec(key)?.[1] === grantId;
}

// A repair of what Dopusk's own racing calls left behind, not an enforcement of external drift.
export function isSyncRaceReconcileKey(key: string, grantId: string): boolean {
  return /^sync_grant:([0-9]+):reconcile-sync:[0-9]+:[0-9]+$/.exec(key)?.[1] === grantId;
}

// Attempt 0 stands for the failure handler; executions count from 1. It is a system task, so its
// insert takes no lock on a person, who may be in the middle of an offboarding or a merge.
async function enqueueSyncRaceReconcile(
  trx: Transaction<DB>,
  outbox: OutboxService,
  grantId: string,
  taskId: string,
  attempt: number,
): Promise<void> {
  await outbox.enqueue(trx, {
    operation: "sync_grant",
    grantId,
    idempotencyKey: `sync_grant:${grantId}:reconcile-sync:${taskId}:${attempt}`,
    requestedBy: null,
  });
}

// The task whose calls are compensated. Attempt 0 stands for the failure handler here as well, and
// `queued` numbers the tasks that one execution adds. Without `requestedBy` they lock no person.
interface CompensatedTask {
  id: string;
  attempt: number;
  requestedBy: string | null;
  queued: number;
}

// Queues a revocation of its own for each account the calls of a task may have reached.
// `reachedExternalId` names the one its last call did reach: a live grant may be on it before the
// link follows.
async function enqueueCompensations(
  trx: Transaction<DB>,
  outbox: OutboxService,
  grantId: string,
  task: CompensatedTask,
  accounts: readonly ConnectorAccount[],
  externalRef: Json,
  reachedExternalId?: string,
): Promise<void> {
  for (const account of accounts) {
    task.queued += 1;
    await outbox.enqueue(trx, {
      operation: "sync_grant",
      grantId,
      idempotencyKey: `sync_grant:${grantId}:compensate:${task.id}:${task.attempt}:${task.queued}`,
      requestedBy: task.requestedBy,
      payload: {
        compensation: true,
        ...storedAccount(account),
        externalRef,
        service: false,
        ...(reachedExternalId !== undefined ? { reachedExternalId } : {}),
      },
    });
  }
}

// Replaces the intent a task has on record, or drops it.
async function updateIntent(
  trx: Transaction<DB>,
  task: { id: string; attempt: number },
  intent?: Readonly<Record<string, unknown>>,
): Promise<void> {
  const stored = intent && JSON.stringify(intent);
  let update = trx
    .updateTable("outbox_task")
    .set({
      payload: stored
        ? sql<Json>`jsonb_set(payload, '{syncGrantIntent}', ${stored}::jsonb, false)`
        : sql<Json>`payload - 'syncGrantIntent'`,
    })
    .where("id", "=", task.id);
  // A newer delivery claims the row with a higher attempt number, and the intent is then its own.
  // The failure handler, attempt 0, runs on a failed row that no delivery can claim.
  if (task.attempt > 0) update = update.where("attempts", "<=", task.attempt);
  await update.execute();
}

// Hands over the accounts only the intent of an ending task knows about. The linked one stays with
// the grant until that is revoked: giving up on a grant must not take the access a member had.
async function releaseIntent(
  trx: Transaction<DB>,
  target: SyncTarget,
  task: CompensatedTask,
  outbox: OutboxService | undefined,
  { keepsTerms }: { keepsTerms: boolean },
): Promise<void> {
  const row = await trx
    .selectFrom("outbox_task")
    .select(["payload", "attempts"])
    .where("id", "=", task.id)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!row || (task.attempt > 0 && row.attempts > task.attempt)) return;
  const intent = isPlainObject(row.payload) ? row.payload.syncGrantIntent : undefined;
  if (!isPlainObject(intent) || intent.kind !== "grant") return;
  const { grant } = target;
  const withdrawn = grant.status === "revoking" || grant.status === "revoked";
  const accounts = (readPendingAccounts(intent) ?? []).filter(
    (account) => withdrawn || !isReachedByLink(target, account),
  );
  if (accounts.length > 0) {
    if (!outbox) throw new Error(`Task ${task.id} leaves accounts that nobody would revoke`);
    const externalRef = intent.externalRef as Json;
    await enqueueCompensations(trx, outbox, grant.id, task, accounts, externalRef);
  }
  await updateIntent(trx, task, keepsTerms ? intentWithAccounts(intent, []) : undefined);
}

// What a grant call carries, in the form its intent stores.
function grantTerms(options: GrantOptions | undefined) {
  return {
    level: options?.level ?? null,
    expiresAt: options?.expiresAt?.toISOString() ?? null,
    devices: options?.devices === undefined ? null : JSON.stringify(options.devices),
  };
}

// A grant call without a confirmed result may still have reached the system, after a repair queued
// for newer terms. It is repaired only when the grant no longer holds what it sent, so a repair
// that fails in turn queues nothing.
async function reconcileOutdatedCall(
  trx: Transaction<DB>,
  target: SyncTarget,
  task: CompensatedTask & { last: boolean },
  sent: Record<string, unknown>,
  outbox: OutboxService,
): Promise<void> {
  const { grant } = target;
  const held = grantTerms({
    level: grant.level ?? undefined,
    expiresAt: grant.expires_at ?? undefined,
    devices: sent.devices === null ? undefined : await readActiveGrantDevices(trx, grant.id),
  });
  if (
    held.level === sent.level &&
    held.expiresAt === sent.expiresAt &&
    held.devices === sent.devices
  ) {
    return;
  }
  await enqueueSyncRaceReconcile(trx, outbox, grant.id, task.id, task.attempt);
  // A retry still needs the intent to undo the call if the grant is revoked first. After the last
  // attempt the intent would only make every later level change queue a repair of its own.
  if (task.last) await releaseIntent(trx, target, task, outbox, { keepsTerms: false });
}

// For a sync the queue has given up on. It must run before failSyncGrant writes its audit record,
// which holds the audit chain head until the transaction commits.
export async function reconcileFailedSync(
  trx: Transaction<DB>,
  task: Pick<OutboxTaskFor<"sync_grant">, "id" | "grantId">,
  outbox: OutboxService,
): Promise<void> {
  // The task row first, then the grant; the queue's handler already holds the row.
  const row = await trx
    .selectFrom("outbox_task")
    .select("payload")
    .where("id", "=", task.id)
    .forUpdate()
    .executeTakeFirst();
  const target = await loadSyncTarget(trx, task.grantId);
  if (target?.grant.status !== "active") return;
  const payload = row?.payload;
  if (!isPlainObject(payload) || !isPlainObject(payload.syncGrantIntent)) return;
  const { terms } = payload.syncGrantIntent;
  if (!isPlainObject(terms)) return;
  const abandoned = { id: task.id, attempt: 0, requestedBy: null, queued: 0, last: true };
  await reconcileOutdatedCall(trx, target, abandoned, terms, outbox);
}

// A level change stores its level only after the call succeeds. While a retry of it is ahead, the
// grant lags behind what was sent on purpose, and a repair would put the old level back meanwhile.
async function awaitsLevelRetry(
  trx: Transaction<DB>,
  task: { id: string; grantId: string; idempotencyKey: string },
): Promise<boolean> {
  const itemId = levelChangeJobItemId(task.idempotencyKey);
  if (itemId === undefined) return false;
  const row = await trx
    .selectFrom("outbox_task")
    .select("status")
    .where("id", "=", task.id)
    .executeTakeFirst();
  if (row?.status !== "queued") return false;
  return (await loadApprovedLevelChange(trx, task.grantId, itemId)) !== undefined;
}

// A level change stores the new level only after its connector call, so another sync cannot tell
// which of the two calls the system applied last. It records the overlap for the level task instead
// of queuing its own repair, which would resend the old level until the change is stored. It writes
// only its own task: a lock on the level task's row could cycle with a bulk update of both rows.
async function noteLevelChangeOverlap(
  trx: Transaction<DB>,
  grantId: string,
  taskId: string,
  sentLevel: string | null,
): Promise<void> {
  const change = await trx
    .selectFrom("request_item")
    .select(["id", "level"])
    .where("grant_id", "=", grantId)
    .where("kind", "=", "level")
    .where("status", "=", "approved")
    .executeTakeFirst();
  if (!change || change.level === sentLevel) return;
  // A level task without an intent has not called the system yet, so its call comes later. The
  // queue may have failed one that did call before its failure handler closed the change.
  const called = await trx
    .selectFrom("outbox_task")
    .select("id")
    .where("operation", "=", "sync_grant")
    .where("grant_id", "=", grantId)
    .where("idempotency_key", "=", `sync_grant:${grantId}:level:${change.id}`)
    .where("status", "in", ["queued", "failed"])
    .where(sql<boolean>`payload ? 'syncGrantIntent'`)
    .limit(1)
    .executeTakeFirst();
  if (!called) return;
  await trx
    .updateTable("outbox_task")
    .set({
      payload: sql<Json>`payload || jsonb_build_object('syncGrantOverlap', ${change.id}::text)`,
    })
    .where("id", "=", taskId)
    .execute();
}

// Another sync may have reached the system around the level change: it either recorded the overlap,
// or its call is still unconfirmed and its intent is on record.
async function isLevelChangeOverlapped(
  trx: Transaction<DB>,
  grantId: string,
  taskId: string,
  itemId: string,
): Promise<boolean> {
  const other = await trx
    .selectFrom("outbox_task")
    .select("id")
    .where("operation", "=", "sync_grant")
    .where("grant_id", "=", grantId)
    .where("id", "!=", taskId)
    .where((eb) =>
      eb.or([
        sql<boolean>`payload ->> 'syncGrantOverlap' = ${itemId}`,
        eb.and([
          eb("status", "in", ["queued", "failed"]),
          sql<boolean>`payload ? 'syncGrantIntent'`,
        ]),
      ]),
    )
    .limit(1)
    .executeTakeFirst();
  return other !== undefined;
}

async function closeCompensationTask(
  trx: Transaction<DB>,
  grantId: string,
  attemptTaskId: string,
  now: Date,
): Promise<void> {
  await trx
    .updateTable("outbox_task")
    .set({ status: "done", finished_at: now })
    .where("operation", "=", "sync_grant")
    .where("grant_id", "=", grantId)
    .where("idempotency_key", "=", `sync_grant:${grantId}:compensate:${attemptTaskId}`)
    .where("status", "=", "queued")
    .execute();
}

async function closeQueuedCompensationTasks(
  trx: Transaction<DB>,
  grantId: string,
  now: Date,
  options: { serviceOnly: boolean; excludeTaskId?: string },
): Promise<void> {
  let update = trx
    .updateTable("outbox_task")
    .set({ status: "done", finished_at: now })
    .where("operation", "=", "sync_grant")
    .where("grant_id", "=", grantId)
    .where("status", "=", "queued")
    .where(
      options.serviceOnly
        ? sql<boolean>`payload @> '{"compensation":true,"service":true}'::jsonb`
        : sql<boolean>`payload @> '{"compensation":true}'::jsonb`,
    );
  if (options.excludeTaskId !== undefined) {
    update = update.where("id", "!=", options.excludeTaskId);
  }
  await update.execute();
}

export async function executeSyncGrant(
  ctx: OutboxHandlerContext,
  task: OutboxTaskFor<"sync_grant">,
  deps: SyncGrantDeps,
): Promise<SyncGrantResult> {
  const secretValues = deps.secretValues ?? [];
  let durationMetric: { durationSeconds: number; systemCode: string } | undefined;
  let expiredRevokeMetric: { durationSeconds: number; systemCode: string } | undefined;

  function resolveConnector(systemCode: string): Connector {
    try {
      return deps.resolveConnector(systemCode);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new TaskError("permanent", redactSecrets(message, secretValues), {
        code: "unknown",
        cause: error,
      });
    }
  }

  async function runTransaction<T>(
    db: DopuskDatabase,
    run: (trx: Transaction<DB>) => Promise<T>,
  ): Promise<T> {
    let trx: Transaction<DB> | undefined;
    try {
      const result = await db.transaction().execute((transaction) => {
        trx = transaction;
        return run(transaction);
      });
      if (trx) flushTransactionAuditLogs(trx, deps.logger);
      return result;
    } catch (error) {
      if (trx) discardTransactionAuditLogs(trx);
      throw error;
    }
  }

  // The live grant of the same access, which can also be the synchronized one itself.
  async function findReplacement(trx: Transaction<DB>, target: SyncTarget) {
    if (target.person.status === "disabled") return undefined;
    return trx
      .selectFrom("access_grant")
      .select("id")
      .where("person_id", "=", target.grant.person_id)
      .where("entitlement_id", "=", target.grant.entitlement_id)
      .where("status", "in", ["pending", "active"])
      .where((eb) => eb.or([eb("expires_at", "is", null), eb("expires_at", ">", ctx.clock.now())]))
      .executeTakeFirst();
  }

  async function reconcileReplacement(trx: Transaction<DB>, target: SyncTarget): Promise<boolean> {
    const replacement = await findReplacement(trx, target);
    if (!replacement) return false;
    await deps.outbox.enqueue(trx, {
      operation: "sync_grant",
      grantId: replacement.id,
      idempotencyKey: `sync_grant:${replacement.id}:reconcile:${task.id}`,
      requestedBy: task.requestedBy,
    });
    return true;
  }

  async function preserveLiveServiceAccount(
    trx: Transaction<DB>,
    target: SyncTarget,
    externalId: string,
  ): Promise<boolean> {
    if (target.person.status === "disabled" || target.account?.external_id !== externalId)
      return false;
    const live = await trx
      .selectFrom("service_credential")
      .innerJoin("access_grant", "access_grant.id", "service_credential.grant_id")
      .select("access_grant.id")
      .where("service_credential.external_account_id", "=", target.account.id)
      .where("service_credential.revoked_at", "is", null)
      .where("access_grant.status", "in", ["pending", "active"])
      .where((eb) =>
        eb.or([
          eb("access_grant.expires_at", "is", null),
          eb("access_grant.expires_at", ">", ctx.clock.now()),
        ]),
      )
      .executeTakeFirst();
    if (!live) return false;
    await deps.outbox.enqueue(trx, {
      operation: "sync_grant",
      grantId: live.id,
      idempotencyKey: `sync_grant:${live.id}:reconcile:${task.id}`,
      requestedBy: task.requestedBy,
    });
    return true;
  }

  const compensated: CompensatedTask = {
    id: task.id,
    attempt: ctx.attempt,
    requestedBy: task.requestedBy,
    queued: 0,
  };

  function compensateAccounts(
    trx: Transaction<DB>,
    accounts: readonly ConnectorAccount[],
    externalRef: Json,
    reachedExternalId?: string,
  ): Promise<void> {
    return enqueueCompensations(
      trx,
      deps.outbox,
      task.grantId,
      compensated,
      accounts,
      externalRef,
      reachedExternalId,
    );
  }

  // Outside enforce an expiry closes the grant in the database and revokes nothing by the link.
  function expiresLocally({ grant, entitlement }: SyncTarget): boolean {
    return (
      (grant.status === "revoking" || grant.status === "revoked") &&
      grant.revoke_reason === "expired" &&
      getGrantExpiryMode(entitlement, deps.reconcileConfig) !== "enforce"
    );
  }

  // Whether the linked account keeps its access although the grant is not live. A failed grant has
  // it until it is retried or closed.
  function leavesLinkedAccount(target: SyncTarget): boolean {
    return target.grant.status === "failed" || expiresLocally(target);
  }

  // Whether the grant is left to the task queued with its revocation: the person has no account any
  // more, so nothing done for another one settles it, whatever the expiry mode has become.
  function awaitsRevocation(target: SyncTarget): boolean {
    return target.grant.status === "revoking" && !currentAccount(target);
  }

  async function compensate(
    trx: Transaction<DB>,
    target: SyncTarget,
    finished: ConnectorFinished,
    status: "revoking" | "revoked" | "failed",
  ): Promise<SyncPhaseOutcome> {
    const local = expiresLocally(target);
    if (
      finished.plan.kind === "grant" &&
      (local || (await reconcileReplacement(trx, target)) || status === "failed")
    ) {
      const reached = finished.mutation.resolvedAccount ?? finished.plan.account;
      if (!isReachedByLink(target, reached)) {
        const { external_ref: externalRef } = finished.plan.target.entitlement;
        await compensateAccounts(trx, [reached], externalRef);
      }
      if (!local || awaitsRevocation(target)) return { status, result: "noop" };
    }
    if (local) {
      if (status === "revoking") {
        await transitionExpiredGrant(
          trx,
          target,
          getGrantExpiryMode(target.entitlement, deps.reconcileConfig),
          {
            clock: ctx.clock,
            now: ctx.clock.now(),
            secretValues,
            notify: deps.notify,
          },
        );
      }
      return { status: "revoked", result: "noop" };
    }
    const externalAccount =
      finished.plan.kind === "service"
        ? finished.provisioned?.account
        : finished.plan.kind === "grant"
          ? (finished.mutation.resolvedAccount ?? finished.plan.account)
          : undefined;
    if (!externalAccount)
      throw new TaskError("retryable", "Missing account for grant compensation");
    if (
      finished.plan.kind === "service" &&
      (await preserveLiveServiceAccount(trx, target, externalAccount.externalId))
    ) {
      return { status, result: "noop" };
    }
    if (finished.plan.kind === "service" && finished.provisioned) {
      await trx
        .insertInto("external_account")
        .values({
          system_id: target.entitlement.system_id,
          external_id: externalAccount.externalId,
          login: externalAccount.login ?? null,
          person_id: null,
          created_by_dopusk: true,
        })
        .onConflict((conflict) => conflict.columns(["system_id", "external_id"]).doNothing())
        .execute();
    }
    await deps.outbox.enqueue(trx, {
      operation: "sync_grant",
      grantId: target.grant.id,
      idempotencyKey: `sync_grant:${target.grant.id}:compensate:${task.id}`,
      requestedBy: task.requestedBy,
      payload: {
        compensation: true,
        externalId: externalAccount.externalId,
        login: externalAccount.login ?? null,
        exactIdOnly: externalAccount.exactIdOnly === true,
        previousExternalIds: [...(externalAccount.previousExternalIds ?? [])],
        externalRef: finished.plan.target.entitlement.external_ref,
        service: finished.plan.kind === "service",
      },
    });
    return {
      status,
      compensation: {
        connector: finished.plan.connector,
        account: externalAccount,
        externalRef: finished.plan.externalRef,
        systemCode: target.entitlement.system_code,
        owner: { systemId: target.entitlement.system_id, personId: target.grant.person_id },
      },
    };
  }

  const runPhase = (
    finished: ConnectorFinished | undefined,
    db: DopuskDatabase,
    serviceLocked: boolean,
  ) =>
    runTransaction(db, async (trx): Promise<SyncPhaseOutcome> => {
      // A repeated pass must not report what the rolled back one measured.
      durationMetric = undefined;
      expiredRevokeMetric = undefined;
      const levelItemId = levelChangeJobItemId(task.idempotencyKey ?? "");
      // Serialize the short state checks and writes for the same grant.
      await lockSyncGrant(trx, task.grantId);
      await shareLockTask(trx, task.id);
      const ancestors = await lockGrantHierarchy(trx, task.grantId);
      const loaded = await loadSyncTarget(trx, task.grantId);
      if (!loaded) {
        throw new TaskError("permanent", `Grant ${task.grantId} not found`, { code: "unknown" });
      }
      // The task lock is raised only now that the grant is held, so the status and the attempt
      // number cannot change before the commit.
      const storedTask = await trx
        .selectFrom("outbox_task")
        .select(["payload", "status", "attempts"])
        .where("id", "=", task.id)
        .forUpdate()
        .executeTakeFirst();
      // A redelivery claims the row with a higher attempt number and takes over its intent.
      const superseded = storedTask !== undefined && storedTask.attempts > ctx.attempt;
      // Read after the grant lock: waiting for it can outlast the expiry.
      const now = ctx.clock.now();

      const { grant, entitlement, person, account, requestItem } = loaded;
      if (!finished && !serviceLocked && person.kind === "service" && grant.status === "revoking") {
        return { serviceLock: { systemId: entitlement.system_id, personId: person.id } };
      }
      const storedPayload = storedTask?.payload;
      const intent =
        isPlainObject(storedPayload) && isPlainObject(storedPayload.syncGrantIntent)
          ? storedPayload.syncGrantIntent
          : undefined;
      // This task ends here, and what follows it goes by the link alone: every account that is not
      // certain to be reached that way gets a revocation of its own.
      const handOverAccounts = async (): Promise<void> => {
        if (finished) {
          const { plan, mutation } = finished;
          if (plan.kind !== "grant") return;
          const reached = mutation.resolvedAccount ?? plan.account;
          if (isReachedByLink(loaded, reached)) return;
          await compensateAccounts(trx, [reached], plan.target.entitlement.external_ref);
          return;
        }
        if (!intent || superseded) return;
        const others = (readPendingAccounts(intent) ?? []).filter(
          (candidate) => !isReachedByLink(loaded, candidate),
        );
        await compensateAccounts(trx, others, intent.externalRef as Json);
        await updateIntent(trx, compensated);
      };
      // Any revocation that reached the system may have taken descendant memberships with it.
      if (finished?.plan.kind === "revoke" && ancestors && person.status !== "disabled") {
        // Only one revocation settles the grant; a level task never does.
        const settles = grant.status === "revoking" && levelItemId === undefined;
        await enqueueDescendantSyncs(
          trx,
          loaded,
          finished.plan.externalRef.object,
          ancestors,
          now,
          deps.outbox,
          settles ? undefined : { taskId: task.id, attempt: ctx.attempt },
        );
      }
      if (finished?.plan.kind === "revoke" && grant.status === "revoked") {
        await reconcileReplacement(trx, loaded);
        if (intent) {
          await trx
            .updateTable("outbox_task")
            .set({ payload: sql<Json>`payload - 'syncGrantIntent'` })
            .where("id", "=", task.id)
            .execute();
        }
        return { status: "revoked", result: "noop" };
      }
      if (finished && intent) {
        if (finished.plan.kind === "revoke") await reconcileReplacement(trx, loaded);
        if (!superseded) {
          if (finished.plan.kind === "grant") {
            // The last account on record is the one this call was made for.
            const others = (readPendingAccounts(intent) ?? []).slice(0, -1);
            const reached = finished.mutation.resolvedAccount ?? finished.plan.account;
            const keepsLinked = leavesLinkedAccount(loaded);
            await compensateAccounts(
              trx,
              others.filter(
                (candidate) =>
                  !isReachedBy(candidate, reached) &&
                  !(keepsLinked && isReachedByLink(loaded, candidate)),
              ),
              intent.externalRef as Json,
              reached.externalId,
            );
          }
          await trx
            .updateTable("outbox_task")
            .set({ payload: sql<Json>`payload - 'syncGrantIntent'` })
            .where("id", "=", task.id)
            .execute();
        }
      }
      if (
        !finished &&
        intent &&
        (grant.status === "revoking" || grant.status === "revoked" || grant.status === "failed")
      ) {
        if (intent.kind === "service") {
          await trx
            .updateTable("outbox_task")
            .set({ payload: sql<Json>`payload - 'syncGrantIntent'` })
            .where("id", "=", task.id)
            .execute();
          if (grant.status !== "revoking") return { status: grant.status, result: "noop" };
        } else {
          if (expiresLocally(loaded)) {
            await handOverAccounts();
            if (awaitsRevocation(loaded)) return { status: "revoking", result: "noop" };
            if (grant.status === "revoking") {
              await transitionExpiredGrant(
                trx,
                loaded,
                getGrantExpiryMode(entitlement, deps.reconcileConfig),
                {
                  clock: ctx.clock,
                  now,
                  secretValues,
                  notify: deps.notify,
                },
              );
            }
            return { status: "revoked", result: "noop" };
          }
          const pending = readPendingAccounts(intent);
          if (!pending) {
            throw new TaskError("permanent", "Invalid grant synchronization intent");
          }
          // This task revokes one account and queues a task for each other one. It takes the linked
          // one, whose revocation settles the grant, unless a live grant of the person keeps it or
          // this one has failed.
          const kept = (await reconcileReplacement(trx, loaded)) || grant.status === "failed";
          const linkedId = currentAccount(loaded)?.externalId;
          const own = kept
            ? undefined
            : (pending.find(({ externalId }) => externalId === linkedId) ?? pending[0]);
          const others = pending.filter(
            (candidate) => candidate !== own && (!kept || !isReachedByLink(loaded, candidate)),
          );
          await compensateAccounts(trx, others, intent.externalRef as Json);
          await updateIntent(trx, compensated, own && intentWithAccounts(intent, [own]));
          if (own) {
            return {
              plan: {
                kind: "revoke",
                connector: resolveConnector(entitlement.system_code),
                externalRef: parseExternalRef(intent.externalRef as Json, entitlement.id),
                account: own,
                target: loaded,
              },
            };
          }
          // Without a call on record a revocation is still this task's to carry out.
          if (kept || grant.status !== "revoking") {
            return { status: grant.status as SyncGrantResult["status"], result: "noop" };
          }
        }
      }

      async function prepare(plan: ConnectorPlan): Promise<SyncPhaseOutcome> {
        if (plan.kind !== "revoke" && (plan.kind !== "service" || serviceLocked)) {
          const saved =
            plan.kind === "grant"
              ? grantIntent(plan, initialPendingAccounts(plan))
              : {
                  kind: plan.kind,
                  externalRef: plan.target.entitlement.external_ref,
                  targetLevel: plan.targetLevel,
                };
          const intentPayload = validateOutboxPayload({ syncGrantIntent: saved });
          await trx
            .updateTable("outbox_task")
            .set({
              payload: sql<Json>`coalesce(payload, '{}'::jsonb) || ${JSON.stringify(intentPayload)}::jsonb`,
            })
            .where("id", "=", task.id)
            .execute();
        }
        return { plan };
      }
      if (
        finished &&
        finished.plan.kind !== "revoke" &&
        (grant.status === "revoking" || grant.status === "revoked" || grant.status === "failed")
      ) {
        return compensate(trx, loaded, finished, grant.status);
      }
      if (isPlainObject(task.payload) && task.payload.compensation === true) {
        const compensationAccount = readStoredAccount(task.payload);
        if (!compensationAccount)
          throw new TaskError("permanent", "Invalid grant compensation account");
        const service = task.payload.service === true;
        const linked = isReachedByLink(loaded, compensationAccount);
        if (service ? expiresLocally(loaded) : linked && leavesLinkedAccount(loaded)) {
          if (grant.status === "revoking") {
            await transitionExpiredGrant(
              trx,
              loaded,
              getGrantExpiryMode(entitlement, deps.reconcileConfig),
              { clock: ctx.clock, now, secretValues, notify: deps.notify },
            );
          }
          return {
            status:
              grant.status === "revoking" ? "revoked" : (grant.status as SyncGrantResult["status"]),
            result: "noop",
          };
        }
        // A live grant, be it this one, keeps the account it is on and no other. So does one that
        // leaves the linked account alone. Which one that is may show only after the lookup. An
        // active grant past its term leaves it to the expiry.
        const { reachedExternalId } = task.payload;
        const elsewhere =
          !finished && !service && (typeof reachedExternalId === "string" || !linked);
        const keptByLiveGrant =
          elsewhere &&
          (grant.status === "active" || (await findReplacement(trx, loaded)) !== undefined);
        const keptIds =
          keptByLiveGrant || (elsewhere && leavesLinkedAccount(loaded))
            ? [reachedExternalId, currentAccount(loaded)?.externalId].filter(
                (id): id is string => typeof id === "string",
              )
            : undefined;
        // A compensation that called nobody leaves the live grant nothing to repair.
        const replacement =
          (finished ? finished.revoked !== undefined : !elsewhere) &&
          (await reconcileReplacement(trx, loaded));
        const liveServiceAccount =
          service &&
          (await preserveLiveServiceAccount(trx, loaded, compensationAccount.externalId));
        // Only a revocation carried out on the linked account settles the grant. After any other
        // end that is left to the task that was queued together with the revocation.
        const settlesRevoking =
          finished?.plan.kind === "revoke" &&
          grant.status === "revoking" &&
          (service ||
            (finished.revoked !== undefined && isReachedByLink(loaded, finished.revoked)));
        if (!settlesRevoking && (finished || liveServiceAccount || (replacement && !service))) {
          return { status: grant.status as SyncGrantResult["status"], result: "noop" };
        }
        if (!finished && !liveServiceAccount) {
          return {
            plan: {
              kind: "revoke",
              connector: resolveConnector(entitlement.system_code),
              externalRef: parseExternalRef(task.payload.externalRef as Json, entitlement.id),
              account: compensationAccount,
              keptIds,
              keptByLiveGrant,
              target: loaded,
            },
          };
        }
      }
      const levelItem =
        levelItemId === undefined
          ? undefined
          : await loadApprovedLevelChange(trx, grant.id, levelItemId);
      // The queue may give an attempt up while its call is in flight: it times out, fails or is
      // delivered again. The runner then discards the result, so it must not be stored.
      const givenUp =
        finished !== undefined &&
        (ctx.signal.aborted || superseded || storedTask?.status !== "queued");
      let termsCurrent = true;
      // The account link follows only a result this pass accepts, and only once it has committed. A
      // call with outdated terms is repeated, and the link then follows the repeated one.
      const accepted = (result: MutationResult["result"]): SyncPhaseOutcome => {
        const rebind =
          finished && termsCurrent && !givenUp && !ctx.signal.aborted
            ? findRebinding(finished)
            : undefined;
        return rebind ? { status: "active", result, rebind } : { status: "active", result };
      };
      if (levelItemId !== undefined && (grant.status !== "active" || !levelItem || givenUp)) {
        if (
          ((finished && finished.plan.kind !== "revoke") || intent !== undefined) &&
          grant.status === "active"
        ) {
          await enqueueSyncRaceReconcile(trx, deps.outbox, grant.id, task.id, ctx.attempt);
          await handOverAccounts();
        }
        return { status: grant.status as SyncGrantResult["status"], result: "noop" };
      }
      if (grant.status === "revoked" || grant.status === "failed") {
        return { status: grant.status, result: "noop" };
      }
      // These run outside enforce, so they must not grant again what has expired.
      if (
        grant.status === "active" &&
        (isCascadeGrantSyncKey(task.idempotencyKey, grant.id) ||
          isSyncRaceReconcileKey(task.idempotencyKey, grant.id)) &&
        grant.expires_at !== null &&
        grant.expires_at <= now
      ) {
        await handOverAccounts();
        return { status: "active", result: "noop" };
      }

      const overdue = grant.expires_at !== null && grant.expires_at <= now;
      const withdraws =
        grant.status !== "revoking" &&
        (person.status === "disabled" ||
          (overdue && (levelItem !== undefined || grant.status === "pending")));
      // An expiry outside enforce closes the grant right here, and nothing that follows takes back
      // what a late call of this task reached.
      const closesHere =
        person.status !== "disabled" &&
        getGrantExpiryMode(entitlement, deps.reconcileConfig) !== "enforce";
      if (withdraws && (!finished || closesHere)) await handOverAccounts();

      if (levelItem && (person.status === "disabled" || overdue)) {
        const current = await readGrant(trx, grant.id);
        if (current?.status !== "active") {
          return {
            status: (current?.status ?? "revoked") as SyncGrantResult["status"],
            result: "noop",
          };
        }
        const withdrawn = await withdrawChangingGrant(
          trx,
          { ...loaded, grant: current },
          person.status === "disabled" ? "offboarding" : "expired",
          deps,
          {
            clock: ctx.clock,
            now,
            secretValues,
          },
        );
        if (finished && finished.plan.kind !== "revoke" && withdrawn.status === "revoking") {
          return compensate(trx, loaded, finished, "revoking");
        }
        return withdrawn;
      }

      const withdrawReason =
        grant.status !== "revoking" && person.status === "disabled"
          ? "offboarding"
          : grant.status === "pending" &&
              grant.expires_at !== null &&
              grant.expires_at.getTime() <= now.getTime()
            ? "expired"
            : undefined;
      const expiryMode =
        withdrawReason === "expired" ||
        (grant.status === "revoking" && grant.revoke_reason === "expired")
          ? getGrantExpiryMode(entitlement, deps.reconcileConfig)
          : undefined;
      if (expiryMode !== undefined && expiryMode !== "enforce") {
        // The mode can also change while this task revokes what its lost call may have reached.
        if (intent?.kind === "grant" && awaitsRevocation(loaded)) {
          return { status: "revoking", result: "noop" };
        }
        const options = { clock: ctx.clock, now, secretValues, notify: deps.notify };
        await transitionExpiredGrant(trx, loaded, expiryMode, options);
        if (grant.status === "pending") {
          await cancelUndeliveredItems(trx, [grant.id], "term_passed", {
            now,
            record: (input) => audit(trx, SYSTEM_ACTOR, input, options),
          });
        }
        return { status: "revoked", result: "noop" };
      }
      if (withdrawReason !== undefined) {
        const withdrawn = await withdrawBeforeGranting(trx, loaded, withdrawReason, {
          clock: ctx.clock,
          now,
          outbox: deps.outbox,
          secretValues,
        });
        if (finished && finished.plan.kind !== "revoke") {
          return compensate(trx, loaded, finished, "revoking");
        }
        return withdrawn;
      }

      const connector = resolveConnector(entitlement.system_code);

      const externalRef = parseExternalRef(entitlement.external_ref, entitlement.id);
      const connectorSchema = connector.describe();
      const isVpn = connectorSchema.type === VPN_CONNECTOR_TYPE;
      let connectorAccount = currentAccount(loaded, connectorSchema);
      let revokeRef = externalRef;
      if (person.kind === "service" && grant.status === "revoking") {
        const pending = await trx
          .selectFrom("outbox_task")
          .select("payload")
          .where("grant_id", "=", grant.id)
          .where("operation", "=", "sync_grant")
          .where("status", "in", ["queued", "failed"])
          .where(sql<boolean>`payload @> '{"compensation":true,"service":true}'::jsonb`)
          .orderBy("id", "desc")
          .executeTakeFirst();
        if (isPlainObject(pending?.payload) && typeof pending.payload.externalId === "string") {
          const recorded = await trx
            .selectFrom("external_account")
            .select(["external_id", "login"])
            .where("system_id", "=", entitlement.system_id)
            .where("external_id", "=", pending.payload.externalId)
            .executeTakeFirst();
          if (recorded) {
            connectorAccount = {
              externalId: recorded.external_id,
              ...(recorded.login !== null ? { login: recorded.login } : {}),
            };
            revokeRef = parseExternalRef(pending.payload.externalRef as Json, entitlement.id);
          }
        }
      }

      if (grant.status === "revoking") {
        let mutationResult: "changed" | "already" = "already";
        const accountMissing = !connectorAccount;

        if (connectorAccount) {
          if (!finished) {
            return {
              plan: {
                kind: "revoke",
                connector,
                externalRef: revokeRef,
                account: connectorAccount,
                target: loaded,
              },
            };
          }
          mutationResult = finished.mutation.result;
        }
        // The account a lost call may have reached is not always the linked one, and the person may
        // have none any more. The grant is then left to the task queued with the revocation.
        const revoked = finished?.revoked;
        if (
          intent?.kind === "grant" &&
          !(revoked && connectorAccount && isReachedBy(revoked, connectorAccount))
        ) {
          return { status: "revoking", result: "noop" };
        }

        await trx
          .updateTable("access_grant")
          .set({ status: "revoked", revoked_at: now })
          .where("id", "=", grant.id)
          .execute();
        if (person.kind === "service") {
          await closeQueuedCompensationTasks(trx, grant.id, now, {
            serviceOnly: true,
            excludeTaskId: task.id,
          });
        }
        await revokeGrantDevices(trx, grant.id, now);
        await revokeGrantServiceCredentials(trx, grant.id, now);

        const revokeReason = asAuditReasonCode(grant.revoke_reason);
        await audit(
          trx,
          SYSTEM_ACTOR,
          {
            action: AUDIT_ACTION.GRANT_REVOKED,
            objectType: AUDIT_OBJECT_TYPE.ACCESS_GRANT,
            objectId: Number(grant.id),
            details: {
              systemCode: entitlement.system_code,
              systemName: entitlement.system_name,
              entitlementId: Number(entitlement.id),
              entitlementCode: entitlement.code,
              entitlementName: entitlement.name,
              personId: Number(person.id),
              personLogin: person.login,
              personName: person.full_name,
              result: mutationResult,
              ...(accountMissing ? { accountMissing: true } : {}),
              ...(revokeReason !== undefined ? { reason: revokeReason } : {}),
              ...(requestItem ? { requestId: Number(requestItem.request_id) } : {}),
            },
          },
          { clock: ctx.clock, secretValues },
        );

        await notifyGrantRevoked(trx, deps.notify, {
          grantId: grant.id,
          recipientId: Number(grant.person_id),
          resource: entitlement.name,
          holderName: person.full_name,
          revokedAt: now,
          reasonCode: grant.revoke_reason ?? "manual",
        });

        if (grant.revoke_reason === "expired" && grant.expires_at !== null) {
          expiredRevokeMetric = {
            durationSeconds: Math.max(0, (now.getTime() - grant.expires_at.getTime()) / 1000),
            systemCode: entitlement.system_code,
          };
        }

        return { status: "revoked", result: mutationResult };
      }

      // Granting path for pending and active (verification / extension / drift re-grant).
      const targetLevel = levelItem?.level ?? grant.level;
      const connection = deps.reconcileConfig.systems.find(
        ({ code }) => code === entitlement.system_code,
      )?.connection;
      if (
        targetLevel !== null &&
        !catalogAccessLevels(
          entitlement.connector_type,
          entitlement.external_ref,
          connection,
        )?.levels.includes(targetLevel)
      ) {
        throw new TaskError(
          "permanent",
          `Level is outside the range for entitlement ${entitlement.id}`,
          {
            code: "level_not_allowed",
          },
        );
      }

      if (person.kind === "service" && !serviceLocked) {
        return { serviceLock: { systemId: entitlement.system_id, personId: person.id } };
      }

      let devices: GrantOptions["devices"] | undefined;
      let mutation: MutationResult;
      const serviceCredentialInput = {
        trx,
        connector,
        externalRef,
        grant,
        entitlement,
        person,
        existingAccount: account,
        targetLevel,
        now,
        secretValues,
        onSecretRejected: deps.onSecretRejected,
      };
      const serviceCredential =
        person.kind === "service"
          ? await prepareServiceCredentialGrant(serviceCredentialInput)
          : false;
      if (serviceCredential) {
        if (!finished) {
          return prepare({ kind: "service", connector, externalRef, target: loaded, targetLevel });
        }
        if (!finished.provisioned)
          throw new TaskError("retryable", "Missing service credential result");
        await commitServiceCredentialGrant(serviceCredentialInput, finished.provisioned);
        mutation = finished.mutation;
      } else if (!connectorAccount) {
        const canCreate = deps.supportsAccountCreation
          ? deps.supportsAccountCreation(entitlement.system_code, connector)
          : defaultSupportsAccountCreation(connector);

        if (canCreate) {
          // Enqueued after this transaction lets the grant go: offboarding locks the person, then the
          // grant, and PostgreSQL cannot see a cycle that passes through an await on another
          // transaction. Nothing has been written here yet.
          return {
            missingAccount: {
              personId: grant.person_id,
              systemId: entitlement.system_id,
              systemCode: entitlement.system_code,
            },
          };
        }

        throw new TaskError(
          "permanent",
          `No external account for person ${person.id} in system "${entitlement.system_code}" and connector does not support account creation`,
          { code: "account_missing" },
        );
      } else {
        // A federated account is named after the immutable ID of the sign-in account and already linked
        // to the person, so there is no editable attribute to check its name against.
        if (
          connectorSchema.namesAccountsByIamSubject &&
          !connectorSchema.iamSubjectFromFederation
        ) {
          await requireIamSubject(trx, {
            personId: grant.person_id,
            signInSystemCode: deps.reconcileConfig.auth?.identitySystem,
            accountName: connectorAccount.externalId,
            anyAccountState: true,
          });
        }

        devices = connectorSchema.capabilities.includes("devices")
          ? await readActiveGrantDevices(trx, grant.id)
          : undefined;
        if (!finished) {
          return prepare({
            kind: "grant",
            connector,
            externalRef,
            account: connectorAccount,
            pendingAccounts: (intent && readPendingAccounts(intent)) ?? [],
            target: loaded,
            options:
              grant.expires_at !== null || targetLevel !== null || devices !== undefined
                ? {
                    ...(grant.expires_at !== null ? { expiresAt: grant.expires_at } : {}),
                    ...(targetLevel !== null ? { level: targetLevel } : {}),
                    ...(devices !== undefined ? { devices } : {}),
                  }
                : undefined,
          });
        }
        if (
          finished.plan.kind === "grant" &&
          ((finished.plan.options?.level ?? null) !== targetLevel ||
            (finished.plan.options?.expiresAt?.getTime() ?? null) !==
              (grant.expires_at?.getTime() ?? null) ||
            JSON.stringify(finished.plan.options?.devices ?? null) !==
              JSON.stringify(devices ?? null))
        ) {
          termsCurrent = false;
          await enqueueSyncRaceReconcile(trx, deps.outbox, grant.id, task.id, ctx.attempt);
        }
        if (finished.plan.kind === "grant" && !levelItem) {
          const sentLevel = finished.plan.options?.level ?? null;
          await noteLevelChangeOverlap(trx, grant.id, task.id, sentLevel);
        }
        mutation = finished.mutation;
      }

      if (levelItem) {
        const current = await readGrant(trx, grant.id);
        if (
          current?.status !== "active" ||
          !(await loadApprovedLevelChange(trx, grant.id, levelItem.id))
        ) {
          return {
            status: (current?.status ?? "revoked") as SyncGrantResult["status"],
            result: "noop",
          };
        }
        const changedAt = ctx.clock.now();
        if (current.expires_at !== null && current.expires_at <= changedAt) {
          await handOverAccounts();
          return withdrawChangingGrant(trx, { ...loaded, grant: current }, "expired", deps, {
            clock: ctx.clock,
            now: changedAt,
            secretValues,
          });
        }
        await setDirectTerms(trx, grant.id, { level: levelItem.level }, changedAt);
        await trx
          .updateTable("request_item")
          .set({ status: "provisioned" })
          .where("id", "=", levelItem.id)
          .execute();
        await recalculateRequestStatuses(trx, [levelItem.request_id], changedAt);
        // Queued before the audit record: nothing may wait for a lock while the chain head is held.
        if (await isLevelChangeOverlapped(trx, grant.id, task.id, levelItem.id)) {
          await enqueueSyncRaceReconcile(trx, deps.outbox, grant.id, task.id, ctx.attempt);
        }
        await audit(
          trx,
          SYSTEM_ACTOR,
          {
            action: AUDIT_ACTION.GRANT_LEVEL_CHANGED,
            objectType: AUDIT_OBJECT_TYPE.ACCESS_GRANT,
            objectId: Number(grant.id),
            details: {
              systemCode: entitlement.system_code,
              systemName: entitlement.system_name,
              entitlementId: Number(entitlement.id),
              entitlementName: entitlement.name,
              personId: Number(person.id),
              personLogin: person.login,
              personName: person.full_name,
              requestId: Number(levelItem.request_id),
              requestItemId: Number(levelItem.id),
              previousLevel: current.level,
              level: levelItem.level,
              result: mutation.result,
            },
          },
          { clock: ctx.clock, secretValues },
        );
        // The attempt can time out during the writes above. Nothing else is awaited before the
        // commit is sent, so the signal cannot change in between.
        if (ctx.signal.aborted) throw new Phase2AbortedError();
        return accepted(mutation.result);
      }

      if (grant.status === "pending") {
        await trx
          .updateTable("access_grant")
          .set({ status: "active" })
          .where("id", "=", grant.id)
          .execute();

        await settleSourceItems(trx, grant, "provisioned", now);

        await audit(
          trx,
          SYSTEM_ACTOR,
          {
            action: AUDIT_ACTION.GRANT_ACTIVATED,
            objectType: AUDIT_OBJECT_TYPE.ACCESS_GRANT,
            objectId: Number(grant.id),
            details: {
              systemCode: entitlement.system_code,
              systemName: entitlement.system_name,
              entitlementId: Number(entitlement.id),
              entitlementCode: entitlement.code,
              entitlementName: entitlement.name,
              personId: Number(person.id),
              personLogin: person.login,
              personName: person.full_name,
              result: mutation.result,
              status: "active",
              ...(requestItem
                ? {
                    requestId: Number(requestItem.request_id),
                    requestItemId: Number(requestItem.id),
                  }
                : {}),
            },
          },
          { clock: ctx.clock, secretValues },
        );

        const autoSend =
          isVpn &&
          devices?.length === 0 &&
          findVpnProfileEndpoint(connection, externalRef.object) !== undefined;
        if (autoSend) {
          await deps.outbox.enqueue(trx, { operation: "issue_vpn_profile", grantId: grant.id });
        }

        // The holder comes first so a shared address goes to the holder's language.
        const recipients = new Set([grant.person_id, requestItem?.author_id ?? grant.person_id]);
        if (autoSend) recipients.delete(grant.person_id);
        if (recipients.size > 0) {
          await notifyGrantActive(trx, deps.notify, {
            grantId: grant.id,
            recipientId: Number(requestItem?.author_id ?? grant.person_id),
            recipients: [...recipients].map(Number),
            resource: entitlement.name,
            recipientName: person.full_name,
            connectorType: entitlement.connector_type,
            expiresAt: grant.expires_at,
          });
        }

        durationMetric = {
          durationSeconds: Math.max(0, (now.getTime() - grant.valid_from.getTime()) / 1000),
          systemCode: entitlement.system_code,
        };

        return accepted(mutation.result);
      }

      // Active grant verification / re-granting: close open missing drift item if present.
      const resolvedDrifts = await trx
        .updateTable("drift_event")
        .set({ resolved_at: now, resolution: "enforced", last_error: null })
        .where("grant_id", "=", grant.id)
        .where("kind", "=", "missing")
        .where("resolved_at", "is", null)
        .returning("id")
        .execute();

      if (mutation.result !== "already" || resolvedDrifts.length > 0) {
        await audit(
          trx,
          SYSTEM_ACTOR,
          {
            action: AUDIT_ACTION.GRANT_ACTIVATED,
            objectType: AUDIT_OBJECT_TYPE.ACCESS_GRANT,
            objectId: Number(grant.id),
            details: {
              systemCode: entitlement.system_code,
              systemName: entitlement.system_name,
              entitlementId: Number(entitlement.id),
              entitlementCode: entitlement.code,
              entitlementName: entitlement.name,
              personId: Number(person.id),
              personLogin: person.login,
              personName: person.full_name,
              result: mutation.result,
              status: "active",
              verification: true,
              ...(resolvedDrifts[0] ? { driftEventId: Number(resolvedDrifts[0].id) } : {}),
            },
          },
          { clock: ctx.clock, secretValues },
        );
      }

      return accepted(mutation.result);
    });

  async function phase(
    finished?: ConnectorFinished,
    db: DopuskDatabase = ctx.db,
    serviceLocked = false,
  ): Promise<SyncPhaseOutcome> {
    // Only the database work is repeated: the connector call behind `finished` is not.
    return withDeadlockRetry(async () => {
      try {
        return await runPhase(finished, db, serviceLocked);
      } catch (error) {
        if (!(error instanceof Phase2AbortedError)) throw error;
        // The signal stays aborted, so this run takes the given-up branch and queues the repair.
        return runPhase(finished, db, serviceLocked);
      }
    });
  }

  // Each pass is a transaction of its own: a pass that lost to another writer releases its rows,
  // and the next one takes the current set again in order. The result is committed by now, so a
  // link that cannot follow it is reported and does not fail the task.
  async function followRebinding(db: DopuskDatabase, rebinding: Rebinding): Promise<void> {
    const options = { clock: ctx.clock, secretValues, signal: ctx.signal };
    try {
      for (let attempt = 1; ; attempt += 1) {
        try {
          await withDeadlockRetry(() =>
            runTransaction(db, (trx) => rebindResolvedAccount(trx, rebinding, options)),
          );
          return;
        } catch (error) {
          if (!(error instanceof RetryRebindError) || attempt >= MAX_REBIND_ATTEMPTS) throw error;
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      try {
        deps.logger?.warn?.("External account link was not moved to the resolved account", {
          taskId: task.id,
          grantId: task.grantId,
          accountId: rebinding.accountId,
          error: redactSecrets(message, secretValues),
        });
      } catch {
        // Logging failure must not affect the committed use case.
      }
    }
  }

  function claimAccount(
    db: DopuskDatabase,
    account: ConnectorAccount,
    owner: AccountOwner,
    requested: ConnectorAccount,
  ): Promise<Date> {
    const claim = { taskId: task.id, attempt: ctx.attempt, account, requested, ...owner };
    return claimExternalAccountTarget(db, claim, ctx.clock, ctx.signal);
  }

  // The account a call for `account` reaches, or null when the system has none; the call is then
  // held to that exact ID. An address says whom the system holds now, not whose account it is: a
  // call for an account of another person is refused, and the claim keeps the owner until it ends.
  // `absent` is claimed when the system has none; null means that no call follows then.
  async function claimOwnedAccount(
    db: DopuskDatabase,
    connector: Connector,
    account: ConnectorAccount,
    owner: AccountOwner,
    absent: ConnectorAccount | null = account,
  ): Promise<ClaimedAccount> {
    if (!connector.resolveAccount) return { account };
    const resolved = await connector.resolveAccount(account, { signal: ctx.signal });
    const held = resolved && heldAccount(account, resolved);
    const called = held ?? absent;
    if (!called) return { account: null };
    return { account: held, expiresAt: await claimAccount(db, called, owner, account) };
  }

  // Gives a person the system has no account for their base account there. It may also name one
  // that appeared after the lookup, so nothing is granted before its owner is checked.
  async function ensureGrantAccount(
    { connector, externalRef, target }: GrantPlan,
    invitee: ConnectorAccount,
    signal: AbortSignal | undefined,
  ): Promise<AccountResult> {
    const { person } = target;
    if (!connector.ensureAccount) throw missingAccountError();
    return connector.ensureAccount(
      { login: person.login, email: invitee.login, fullName: person.full_name },
      { signal, ref: externalRef, account: invitee },
    );
  }

  // Gives a call that was claimed the signal that ends it with the attempt, or before the claim
  // stops guarding the account.
  async function callWithinClaim<T>(
    expiresAt: Date | undefined,
    call: (signal: AbortSignal | undefined) => Promise<T>,
  ): Promise<T> {
    if (!expiresAt) return call(undefined);
    const claimEnd = new AbortController();
    const remainingMs = expiresAt.getTime() - CLAIM_MARGIN_MS - ctx.clock.now().getTime();
    if (remainingMs <= 0) claimEnd.abort();
    const timer = setTimeout(() => claimEnd.abort(), Math.max(remainingMs, 0));
    try {
      return await call(AbortSignal.any([ctx.signal, claimEnd.signal]));
    } finally {
      clearTimeout(timer);
    }
  }

  async function releaseClaim(db: DopuskDatabase): Promise<void> {
    try {
      await releaseExternalAccountTarget(db, task.id, ctx.attempt);
    } catch {
      // The claim ends with the task or its term, and the result of the call matters more.
    }
  }

  // Whether this is the account that is not to be revoked. The link can also lead there by address,
  // once the ID it holds is gone.
  async function isKeptAccount(plan: RevokePlan, account: ConnectorAccount): Promise<boolean> {
    const { keptIds, keptByLiveGrant, connector, target } = plan;
    if (!keptIds) return false;
    if (keptIds.includes(account.externalId)) return true;
    const linked = currentAccount(target);
    if (!linked || !connector.resolveAccount) return false;
    const invitee = keptByLiveGrant ? inviteeOf({ connector, account: linked, target }) : null;
    const requested = invitee ?? linked;
    const resolved = await connector.resolveAccount(requested, { signal: ctx.signal });
    return resolved?.externalId === account.externalId;
  }

  async function settlePlan(
    plan: ConnectorPlan,
    db: DopuskDatabase,
    onSecretRejected: SyncGrantDeps["onSecretRejected"],
  ): Promise<SyncPhaseOutcome> {
    let mutation: MutationResult;
    let provisioned: ServiceAccountResult | undefined;
    let revoked: ConnectorAccount | undefined;
    if (plan.kind === "service") {
      provisioned = await createServiceCredentialGrant({
        connector: plan.connector,
        externalRef: plan.externalRef,
        grant: plan.target.grant,
        entitlement: plan.target.entitlement,
        person: plan.target.person,
        targetLevel: plan.targetLevel,
        secretValues,
        onSecretRejected,
      });
      mutation = { result: provisioned.result };
    } else {
      const owner = {
        systemId: plan.target.entitlement.system_id,
        personId: plan.target.grant.person_id,
      };
      // Whom the compensation of a failed grant goes to: nobody while this attempt can have left
      // nothing behind. `sought` is the account it was looked up or invited for.
      let touched: ConnectorAccount | undefined;
      let sought = plan.account;
      let invited = false;
      try {
        if (plan.kind === "revoke") {
          const { account, expiresAt } = await claimOwnedAccount(
            db,
            plan.connector,
            plan.account,
            owner,
          );
          mutation = { result: "already" };
          if (account && !(await isKeptAccount(plan, account))) {
            const result = await callWithinClaim(expiresAt, (signal) =>
              plan.connector.revoke(account, plan.externalRef, signal && { signal }),
            );
            mutation = result;
            if (result.result === "changed" || !result.accountMissing) revoked = account;
          }
        } else {
          const invitee = inviteeOf(plan);
          let { account, expiresAt } = await claimOwnedAccount(
            db,
            plan.connector,
            plan.account,
            owner,
            invitee,
          );
          touched = account ? heldAccount(account) : undefined;
          if (!account) {
            if (!invitee) throw missingAccountError();
            // A lost answer may leave an account under an unknown ID, to be looked up by address.
            sought = invitee;
            touched = invitee;
            const ensured = await callWithinClaim(expiresAt, (signal) =>
              ensureGrantAccount(plan, invitee, signal),
            );
            account = heldAccount(plan.account, ensured.account);
            invited = ensured.result === "changed";
            touched = invited ? account : undefined;
            expiresAt = await claimAccount(db, account, owner, invitee);
            touched = account;
          }
          const requested = account;
          mutation = await callWithinClaim(expiresAt, (signal) =>
            plan.connector.grant(
              requested,
              plan.externalRef,
              signal ? { ...plan.options, signal } : plan.options,
            ),
          );
          // A call for an exact ID names the account only when it reached another one.
          const resolvedAccount = heldAccount(requested, mutation.resolvedAccount);
          mutation = invited
            ? { ...mutation, result: "changed", resolvedAccount }
            : { ...mutation, resolvedAccount };
        }
      } catch (error) {
        await onSecretRejected?.(plan.target.entitlement.system_code, error);
        if (
          plan.kind === "grant" &&
          (touched || sought !== plan.account || plan.pendingAccounts.length > 0)
        ) {
          const resolvedAccount = touched;
          // A call refused before it wrote anything leaves nothing behind, and a member it was made
          // for keeps the access it had. An invitation that came before it does leave an account.
          const refused =
            !touched ||
            (!invited &&
              error instanceof ConnectorError &&
              error.kind === "permanent" &&
              UNWRITTEN_REASONS.has(error.reason));
          // After such a refusal only what earlier calls may have reached is there to take back.
          const others =
            touched && !refused
              ? withPendingAccount(plan.pendingAccounts, touched, sought).slice(0, -1)
              : plan.pendingAccounts;
          const recovery = await runTransaction(db, async (trx) => {
            await lockSyncGrant(trx, task.grantId);
            await shareLockTask(trx, task.id);
            await lockGrantHierarchy(trx, task.grantId);
            const target = await loadSyncTarget(trx, task.grantId);
            const status = target?.grant.status;
            if (refused && (status === "pending" || status === "active")) {
              await updateIntent(trx, compensated, grantIntent(plan, plan.pendingAccounts));
            }
            if (target?.grant.status === "active") {
              if (!resolvedAccount) return undefined;
              const attempted = {
                ...compensated,
                requestedBy: null,
                last:
                  ctx.retryCount >= ctx.retryLimit ||
                  (error instanceof ConnectorError && error.kind === "permanent"),
              };
              const retryAhead = !attempted.last && !ctx.signal.aborted;
              // The intent stays, so the failure handler still repairs if the retry never comes.
              if (retryAhead && (await awaitsLevelRetry(trx, task))) return undefined;
              const sent = grantTerms(plan.options);
              await reconcileOutdatedCall(trx, target, attempted, sent, deps.outbox);
              return undefined;
            }
            if (
              !target ||
              (target.grant.status !== "revoking" &&
                target.grant.status !== "revoked" &&
                target.grant.status !== "failed")
            )
              return undefined;
            const { external_ref: externalRef } = plan.target.entitlement;
            await compensateAccounts(
              trx,
              leavesLinkedAccount(target)
                ? others.filter((candidate) => !isReachedByLink(target, candidate))
                : others,
              externalRef,
            );
            const outcome =
              resolvedAccount && !refused
                ? await compensate(
                    trx,
                    target,
                    { plan, mutation: { result: "changed", resolvedAccount } },
                    target.grant.status,
                  )
                : undefined;
            // Every account has been dealt with by now, whatever a retry of this task meets.
            const ends = !outcome || "compensation" in outcome;
            await updateIntent(trx, compensated, ends ? undefined : grantIntent(plan, []));
            return outcome;
          });
          if (recovery && "compensation" in recovery) {
            await finishCompensation(recovery, db, onSecretRejected);
          }
        }
        convertToTaskError(error, secretValues);
      }
    }
    const outcome = await phase({ plan, mutation, provisioned, revoked }, db, true);
    if (!("rebind" in outcome)) return outcome;
    const { rebind, ...settled } = outcome;
    // The attempt can time out while its Phase 2 commits, and the queue then drops its result.
    if (!ctx.signal.aborted) await followRebinding(db, rebind);
    return settled;
  }

  async function runPlan(
    plan: ConnectorPlan,
    db: DopuskDatabase,
    onSecretRejected: SyncGrantDeps["onSecretRejected"] = deps.onSecretRejected,
  ): Promise<SyncPhaseOutcome> {
    if (plan.kind === "service" || !plan.connector.resolveAccount) {
      return settlePlan(plan, db, onSecretRejected);
    }
    const linked = plan.target.account;
    const previousIds = linked ? await loadPreviousExternalIds(db, linked.id) : [];
    const account = withPreviousExternalIds(plan.account, previousIds);
    try {
      return await settlePlan({ ...plan, account }, db, onSecretRejected);
    } finally {
      // Not before the link has followed the grant: until then the account it reached is free.
      await releaseClaim(db);
    }
  }

  async function finishCompensation(
    outcome: SyncPhaseOutcome,
    db: DopuskDatabase,
    onSecretRejected: SyncGrantDeps["onSecretRejected"] = deps.onSecretRejected,
  ): Promise<SyncPhaseOutcome> {
    if (!("compensation" in outcome)) return outcome;
    const { connector, account, externalRef, systemCode, owner } = outcome.compensation;
    try {
      const { account: reached, expiresAt } = await claimOwnedAccount(
        db,
        connector,
        account,
        owner,
      );
      if (reached) {
        await callWithinClaim(expiresAt, (signal) =>
          connector.revoke(reached, externalRef, signal && { signal }),
        );
      }
    } catch (error) {
      await onSecretRejected?.(systemCode, error);
      convertToTaskError(error, secretValues);
    } finally {
      if (connector.resolveAccount) await releaseClaim(db);
    }
    await runTransaction(db, async (trx) => {
      await lockSyncGrant(trx, task.grantId);
      const ancestors = await lockGrantHierarchy(trx, task.grantId);
      const target = await loadSyncTarget(trx, task.grantId);
      if (!target) return;
      if (ancestors && target.person.status !== "disabled") {
        await enqueueDescendantSyncs(
          trx,
          target,
          externalRef.object,
          ancestors,
          ctx.clock.now(),
          deps.outbox,
          { taskId: task.id, attempt: ctx.attempt },
        );
      }
      await reconcileReplacement(trx, target);
      if (target.grant.status === "revoked" || target.grant.status === "failed") {
        await closeCompensationTask(trx, target.grant.id, task.id, ctx.clock.now());
      }
    });
    return { status: outcome.status, result: "noop" };
  }

  let result = await phase();
  if (("plan" in result && result.plan.kind === "service") || "serviceLock" in result) {
    const subject =
      "serviceLock" in result
        ? result.serviceLock
        : "plan" in result
          ? {
              systemId: result.plan.target.entitlement.system_id,
              personId: result.plan.target.person.id,
            }
          : undefined;
    if (!subject) throw new TaskError("retryable", "Missing service credential lock subject");
    const key = `sync_service_credential:${subject.systemId}:${subject.personId}`;
    const rejected: { systemCode: string; error: unknown }[] = [];
    const deferRejection = async (systemCode: string, error: unknown) => {
      rejected.push({ systemCode, error });
    };
    let serviceResult: SyncPhaseOutcome | undefined;
    let serviceError: unknown;
    let serviceFailed = false;
    try {
      serviceResult = await ctx.db.connection().execute(async (conn) => {
        await sql`SELECT pg_advisory_lock(hashtextextended(${key}, 0))`.execute(conn);
        let originalError: unknown;
        let failed = false;
        let unlockError: unknown;
        let unlockFailed = false;
        let outcome: SyncPhaseOutcome | undefined;
        try {
          const checked = await phase(undefined, conn, true);
          outcome = await finishCompensation(
            "plan" in checked ? await runPlan(checked.plan, conn, deferRejection) : checked,
            conn,
            deferRejection,
          );
        } catch (error) {
          originalError = error;
          failed = true;
        } finally {
          try {
            const unlocked = await sql<{
              unlocked: boolean;
            }>`SELECT pg_advisory_unlock(hashtextextended(${key}, 0)) AS unlocked`.execute(conn);
            if (!unlocked.rows[0]?.unlocked) {
              unlockError = new Error("Service credential lock was not held");
              unlockFailed = true;
            }
          } catch (error) {
            unlockError = error;
            unlockFailed = true;
          }
        }
        if (failed && unlockFailed)
          throw new AggregateError(
            [originalError, unlockError],
            "Service credential synchronization and lock release failed",
          );
        if (failed) throw originalError;
        if (unlockFailed) throw unlockError;
        if (!outcome) throw new TaskError("retryable", "Missing service credential result");
        return outcome;
      });
    } catch (error) {
      serviceError = error;
      serviceFailed = true;
    }
    for (const rejection of rejected) {
      try {
        await deps.onSecretRejected?.(rejection.systemCode, rejection.error);
      } catch (error) {
        if (serviceFailed)
          throw new AggregateError(
            [serviceError, error],
            "Connector and secret notification failed",
          );
        throw error;
      }
    }
    if (serviceFailed) throw serviceError;
    if (!serviceResult) throw new TaskError("retryable", "Missing service credential result");
    result = serviceResult;
  } else if ("plan" in result) {
    result = await runPlan(result.plan, ctx.db);
  }
  result = await finishCompensation(result, ctx.db);

  if ("plan" in result || "serviceLock" in result || "compensation" in result)
    throw new TaskError("retryable", "Grant synchronization did not settle");

  if ("missingAccount" in result) {
    const target = result.missingAccount;
    const outcome = await enqueueEnsureAccount(
      ctx,
      task,
      deps.outbox,
      target,
      deps.reconcileConfig.auth?.identitySystem,
    );
    const missing = `No external account for person ${target.personId} in system "${target.systemCode}"`;
    if (typeof outcome === "object") {
      throw new TaskError(
        "permanent",
        `${missing}; account creation was refused: ${outcome.refused}`,
        {
          code: outcome.refused,
        },
      );
    }
    const message =
      outcome === "enqueued"
        ? `${missing}; ensure_account enqueued`
        : outcome === "account_created"
          ? `${missing} at read time; it was created concurrently, ensure_account not enqueued`
          : `${missing}; person was disabled concurrently, ensure_account not enqueued`;
    throw new TaskError("retryable", message, { code: "account_missing" });
  }

  if (durationMetric) {
    deps.onApprovalToGrantingDuration?.(durationMetric.durationSeconds, durationMetric.systemCode);
  }
  if (expiredRevokeMetric) {
    recordExpiredToRevokedMetric(
      expiredRevokeMetric.durationSeconds,
      expiredRevokeMetric.systemCode,
    );
  }

  return result;
}

// An account task that refused creation for good stands in for the sync tasks that waited for it.
type FailedSyncTask = Pick<OutboxTaskFor<"sync_grant">, "id" | "grantId" | "idempotencyKey">;

export async function failSyncGrant(
  trx: Transaction<DB>,
  task: FailedSyncTask,
  error: OutboxFailureInfo,
  deps: SyncGrantFailureDeps,
  ctx: { clock: Clock },
): Promise<void> {
  const secretValues = deps.secretValues ?? [];
  const now = ctx.clock.now();
  const loaded = await loadSyncTarget(trx, task.grantId);
  if (!loaded) {
    return;
  }

  // Queued before any audit record, as in reconcileFailedSync.
  const abandoned = { id: task.id, attempt: 0, requestedBy: null, queued: 0 };
  const keepsTerms = loaded.grant.status === "active";
  await releaseIntent(trx, loaded, abandoned, deps.outbox, { keepsTerms });

  const levelItemId = levelChangeJobItemId(task.idempotencyKey ?? "");
  if (levelItemId !== undefined) {
    const { grant, entitlement, person } = loaded;
    const item =
      grant.status === "active" && (await loadApprovedLevelChange(trx, grant.id, levelItemId));
    if (!item) {
      return;
    }
    const reason = toConnectorErrorReason(error);
    await trx
      .updateTable("request_item")
      .set({ status: "failed" })
      .where("id", "=", item.id)
      .execute();
    await recalculateRequestStatuses(trx, [item.request_id], now);
    await audit(
      trx,
      SYSTEM_ACTOR,
      {
        action: AUDIT_ACTION.GRANT_FAILED,
        objectType: AUDIT_OBJECT_TYPE.ACCESS_GRANT,
        objectId: Number(grant.id),
        details: {
          operation: "level_change",
          systemCode: entitlement.system_code,
          entitlementName: entitlement.name,
          personId: Number(person.id),
          requestId: Number(item.request_id),
          requestItemId: Number(item.id),
          previousLevel: grant.level,
          level: item.level,
          reason,
        },
      },
      { clock: ctx.clock, secretValues },
    );
    await deps.notify(trx, {
      event: "grant.level_change_failed",
      dedupeKey: `grant.level_change_failed:${item.id}`,
      recipientId: Number(grant.person_id),
      recipients: [...new Set([Number(grant.person_id), Number(item.author_id)])],
      payload: {
        requestId: Number(item.request_id),
        resource: entitlement.name,
        reasonCode: reason,
      },
    });
    return;
  }

  const compensation = /^sync_grant:[0-9]+:compensate:[0-9]+(?::[0-9]+:[0-9]+)?$/.test(
    task.idempotencyKey,
  );
  if (!compensation) {
    const newerTask = await trx
      .selectFrom("outbox_task")
      .select("id")
      .where("grant_id", "=", loaded.grant.id)
      .where("operation", "=", "sync_grant")
      .where("idempotency_key", "not like", "sync_grant:%:compensate:%")
      // A sync skipped by the reconcile ceiling called no system, so it stands in for nothing.
      .where(sql<boolean>`(status <> 'done' OR result ->> 'status' IS DISTINCT FROM 'skipped')`)
      .where("id", ">", task.id)
      .limit(1)
      .executeTakeFirst();
    if (newerTask) return;
  }

  const { grant, entitlement, person, requestItem } = loaded;
  if (!compensation && (grant.status === "revoked" || grant.status === "failed")) {
    return;
  }

  const reasonCode = toConnectorErrorReason(error);

  if (!compensation && grant.status === "pending") {
    await trx
      .updateTable("access_grant")
      .set({ status: "failed" })
      .where("id", "=", grant.id)
      .execute();

    await settleSourceItems(trx, grant, "failed", now);

    await audit(
      trx,
      SYSTEM_ACTOR,
      {
        action: AUDIT_ACTION.GRANT_FAILED,
        objectType: AUDIT_OBJECT_TYPE.ACCESS_GRANT,
        objectId: Number(grant.id),
        details: {
          systemCode: entitlement.system_code,
          systemName: entitlement.system_name,
          entitlementId: Number(entitlement.id),
          entitlementCode: entitlement.code,
          entitlementName: entitlement.name,
          personId: Number(person.id),
          personLogin: person.login,
          personName: person.full_name,
          reason: reasonCode,
          ...(requestItem
            ? {
                requestId: Number(requestItem.request_id),
                requestItemId: Number(requestItem.id),
              }
            : {}),
        },
      },
      { clock: ctx.clock, secretValues },
    );

    await notifyGrantFailed(trx, deps.notify, {
      grantId: grant.id,
      taskId: task.id,
      requestId: Number(requestItem?.request_id ?? grant.id),
      resource: entitlement.name,
      recipientName: person.full_name,
      occurredAt: now,
      reasonCode,
    });
    return;
  }

  if (grant.status === "revoking" || compensation) {
    await audit(
      trx,
      SYSTEM_ACTOR,
      {
        action: AUDIT_ACTION.GRANT_FAILED,
        objectType: AUDIT_OBJECT_TYPE.ACCESS_GRANT,
        objectId: Number(grant.id),
        details: {
          operation: "revoke",
          systemCode: entitlement.system_code,
          systemName: entitlement.system_name,
          entitlementId: Number(entitlement.id),
          entitlementCode: entitlement.code,
          entitlementName: entitlement.name,
          personId: Number(person.id),
          personLogin: person.login,
          personName: person.full_name,
          reason: reasonCode,
          ...(grant.revoke_reason !== null ? { revokeReason: grant.revoke_reason } : {}),
        },
      },
      { clock: ctx.clock, secretValues },
    );

    await notifyRevokeFailed(trx, deps.notify, {
      grantId: grant.id,
      taskId: task.id,
      personId: Number(person.id),
      resource: entitlement.name,
      holderName: person.full_name,
      occurredAt: now,
      reasonCode,
    });
    return;
  }

  // Active grant re-grant / extension failure: grant stays active, item and request stay unchanged.
  const openMissingDrift = await trx
    .selectFrom("drift_event")
    .select(["id"])
    .where("grant_id", "=", grant.id)
    .where("kind", "=", "missing")
    .where("resolved_at", "is", null)
    .forUpdate()
    .executeTakeFirst();

  if (openMissingDrift) {
    await trx
      .updateTable("drift_event")
      .set({ last_error: reasonCode })
      .where("id", "=", openMissingDrift.id)
      .execute();

    await notifyDriftRegrantFailed(trx, deps.notify, {
      driftEventId: Number(openMissingDrift.id),
      resource: entitlement.name,
      systemName: entitlement.system_name,
      occurredAt: now,
      reasonCode,
    });
  } else if (requestItem) {
    await notifyGrantFailed(trx, deps.notify, {
      grantId: grant.id,
      taskId: task.id,
      requestId: Number(requestItem.request_id),
      resource: entitlement.name,
      recipientName: person.full_name,
      occurredAt: now,
      reasonCode,
    });
  }

  await audit(
    trx,
    SYSTEM_ACTOR,
    {
      action: AUDIT_ACTION.GRANT_FAILED,
      objectType: AUDIT_OBJECT_TYPE.ACCESS_GRANT,
      objectId: Number(grant.id),
      details: {
        operation: "regrant",
        systemCode: entitlement.system_code,
        systemName: entitlement.system_name,
        entitlementId: Number(entitlement.id),
        entitlementCode: entitlement.code,
        entitlementName: entitlement.name,
        personId: Number(person.id),
        personLogin: person.login,
        personName: person.full_name,
        reason: reasonCode,
        ...(openMissingDrift ? { driftEventId: Number(openMissingDrift.id) } : {}),
        ...(requestItem ? { requestId: Number(requestItem.request_id) } : {}),
      },
    },
    { clock: ctx.clock, secretValues },
  );
}

// The counterpart of the onboarding failure for any other system: a refused account creation ends
// the pending grants that waited for it with its reason, as their own last attempt would have.
export async function failGrantsAwaitingAccount(
  trx: Transaction<DB>,
  task: OutboxTaskFor<"ensure_account">,
  error: OutboxFailureInfo,
  deps: SyncGrantFailureDeps & { identitySystem?: string },
  ctx: { clock: Clock },
): Promise<void> {
  if (error.kind !== "permanent") {
    return;
  }
  const system = await trx
    .selectFrom("target_system")
    .select("code")
    .where("id", "=", task.systemId)
    .executeTakeFirst();
  if (!system || system.code === deps.identitySystem) {
    return;
  }

  // A newer account task is a new attempt; a linked account ends the wait.
  const [newerTask, account] = await Promise.all([
    trx
      .selectFrom("outbox_task")
      .select("id")
      .where("operation", "=", "ensure_account")
      .where("person_id", "=", task.personId)
      .where("system_id", "=", task.systemId)
      .where("id", ">", task.id)
      .limit(1)
      .executeTakeFirst(),
    trx
      .selectFrom("external_account")
      .select("id")
      .where("system_id", "=", task.systemId)
      .where("person_id", "=", task.personId)
      .executeTakeFirst(),
  ]);
  if (newerTask || account) {
    return;
  }

  // Only grants still waiting to be granted: an expired one follows the expiry rules in its own sync.
  const grants = await trx
    .selectFrom("access_grant")
    .innerJoin("entitlement", "entitlement.id", "access_grant.entitlement_id")
    .select("access_grant.id")
    .where("entitlement.system_id", "=", task.systemId)
    .where("access_grant.person_id", "=", task.personId)
    .where("access_grant.status", "=", "pending")
    .where((eb) => eb.or([eb("expires_at", "is", null), eb("expires_at", ">", ctx.clock.now())]))
    .orderBy("access_grant.id", "asc")
    .forUpdate("access_grant")
    .execute();
  for (const grant of grants) {
    await failSyncGrant(
      trx,
      { id: task.id, grantId: grant.id, idempotencyKey: task.idempotencyKey },
      error,
      deps,
      ctx,
    );
  }
}
