import {
  type AppConfig,
  getEffectiveSystemCeiling,
  normalizeEmail,
  redactSecrets,
  type SystemConfig,
} from "@dopusk/config";
import { GITLAB_CONNECTOR_TYPE } from "@dopusk/connector-gitlab/schema";
import {
  KEYCLOAK_CONNECTOR_TYPE,
  keycloakDirectRolesSchema,
} from "@dopusk/connector-keycloak/schema";
import {
  CONNECTOR_ERROR_REASONS,
  type Connector,
  type ConnectorAccount,
  ConnectorError,
  type ConnectorErrorReason,
  type ConnectorSchema,
  ConnectorSecretRejectedError,
  type FederatedUserResult,
  type MutationResult,
} from "@dopusk/connector-kit";
import {
  isPasswordAccountConnector,
  isPasswordRecoveryConnector,
} from "@dopusk/connector-postgres";
import {
  postgresConnectionSchema,
  yandexMdbPasswordUserName,
} from "@dopusk/connector-postgres/schema";
import {
  type AccountDirectRoleRemoval,
  type Actor,
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  type AuditDetails,
  audit,
  type Clock,
  clearPasswordAccountInstance,
  closePasswordOrdersForAccount,
  extractOffboardingDirectRoleResult,
  extractOffboardingMembershipResult,
  filterInScopeSnapshotMemberships,
  flushTransactionAuditLogs,
  getConnectorSchema,
  hasActiveTargetClaim,
  isAccountDisabledState,
  isDriftAccountProtected,
  loadAccountSnapshotMemberships,
  loadPreviousExternalIds,
  lockExternalAccountTarget,
  matchesAccountIdentifierSet,
  mergeRemovedMemberships,
  normalizeAccountIdentifiers,
  type OffboardingRemainingDirectRole,
  type OffboardingRemainingMembership,
  type OutboxFailureInfo,
  type OutboxHandlerContext,
  type OutboxRegistry,
  type OutboxTaskFor,
  passwordRecoveryTargets,
  removeAccountSnapshotMemberships,
  requireIamSubject,
  resolveEffectiveReconcileMode,
  supportsDirectRoleRemoval,
  TaskError,
  type WorkerLogger,
  withPreviousExternalIds,
} from "@dopusk/core";
import type { DopuskDatabase, Json, JsonValue } from "@dopusk/db";
import type { Notifier } from "@dopusk/notify";
import { classifyConnectorFailureKind, recordConnectorError } from "../metrics";
import { resolveConfiguredConnector, resolveSystemAndConnector, toTaskError } from "./common";
import { collectMembershipProtectedAccounts, loadDefaultProtectedAccounts } from "./reconcile";

type DbTransaction = Parameters<
  Parameters<ReturnType<DopuskDatabase["transaction"]>["execute"]>[0]
>[0];

const SYSTEM_ACTOR: Actor = { kind: "system", login: "system" };
const CONNECTOR_REASON_SET: ReadonlySet<string> = new Set(CONNECTOR_ERROR_REASONS);

function normalizeFailureReason(error: OutboxFailureInfo): ConnectorErrorReason {
  if (error.code !== undefined && CONNECTOR_REASON_SET.has(error.code)) {
    return error.code as ConnectorErrorReason;
  }
  return error.kind === "retryable" ? "system_unavailable" : "unknown";
}

export interface ResendEmailConnector extends Connector {
  resendUpdatePasswordEmail(account: ConnectorAccount): Promise<void>;
}

export interface AccountHandlerDeps {
  config: AppConfig;
  resolveConnector: (systemCode: string) => Connector;
  notifier?: Notifier;
  secretValues?: readonly string[];
  logger?: WorkerLogger;
  onSecretRejected: (systemCode: string, error: unknown) => Promise<void>;
}

async function ensurePasswordAccount(
  task: OutboxTaskFor<"ensure_account">,
  ctx: OutboxHandlerContext,
  deps: AccountHandlerDeps,
  system: { systemId: string; systemCode: string; connector: Connector },
): Promise<{ result: "changed" | "already" | "skipped"; externalId?: string }> {
  if (!isPasswordAccountConnector(system.connector)) {
    throw new TaskError("permanent", "The connector does not support password account creation", {
      code: "system_denied",
    });
  }
  const connector = system.connector;
  const prepared = await ctx.db.transaction().execute(async (trx) => {
    const person = await trx
      .selectFrom("person")
      .select(["id", "login", "status"])
      .where("id", "=", task.personId)
      .forUpdate()
      .executeTakeFirst();
    if (!person) throw new TaskError("permanent", "Person was not found", { code: "unknown" });
    if (person.status !== "active") return { result: "skipped" as const };
    const existing = await trx
      .selectFrom("external_account")
      .select("external_id")
      .where("system_id", "=", system.systemId)
      .where("person_id", "=", person.id)
      .executeTakeFirst();
    if (existing) return { result: "already" as const, externalId: existing.external_id };
    let claim = await trx
      .selectFrom("yandex_mdb_creation_claim")
      .select(["name", "attempt_key"])
      .where("system_id", "=", system.systemId)
      .where("person_id", "=", person.id)
      .executeTakeFirst();
    if (!claim) {
      const name = yandexMdbPasswordUserName(person.login);
      if (!name)
        throw new TaskError("permanent", "The login cannot name a Yandex Managed PostgreSQL user", {
          code: "yandex_mdb_user_name_invalid",
        });
      const holder = await trx
        .selectFrom("external_account")
        .select("person_id")
        .where("system_id", "=", system.systemId)
        .where("external_id", "=", name)
        .executeTakeFirst();
      if (holder?.person_id && holder.person_id !== person.id) {
        throw new TaskError("permanent", "The cluster user name belongs to another person", {
          code: "yandex_mdb_user_conflict",
        });
      }
      await trx
        .insertInto("yandex_mdb_creation_claim")
        .values({
          system_id: system.systemId,
          person_id: person.id,
          name,
          attempt_key: crypto.randomUUID(),
        })
        .onConflict((conflict) => conflict.doNothing())
        .execute();
      claim = await trx
        .selectFrom("yandex_mdb_creation_claim")
        .select(["name", "attempt_key"])
        .where("system_id", "=", system.systemId)
        .where("person_id", "=", person.id)
        .executeTakeFirst();
      if (!claim)
        throw new TaskError("permanent", "Another person claimed the cluster user name", {
          code: "yandex_mdb_user_conflict",
        });
    }
    return {
      result: "claim" as const,
      name: claim.name,
      claimKey: claim.attempt_key,
      personId: person.id,
    };
  });
  if (prepared.result !== "claim") return prepared;

  let proof: Awaited<ReturnType<typeof connector.ensurePasswordAccount>>;
  try {
    proof = await connector.ensurePasswordAccount({
      systemId: system.systemId,
      personId: prepared.personId,
      name: prepared.name,
      claimKey: prepared.claimKey,
    });
  } catch (error) {
    await deps.onSecretRejected(system.systemCode, error);
    toTaskError(error, deps.secretValues ?? [], system.systemCode);
  }

  let committedTrx: DbTransaction | undefined;
  const outcome = await ctx.db.transaction().execute(async (trx) => {
    committedTrx = trx;
    const person = await trx
      .selectFrom("person")
      .select(["id", "status"])
      .where("id", "=", prepared.personId)
      .forUpdate()
      .executeTakeFirst();
    if (person?.status !== "active") return { result: "skipped" as const };
    const claim = await trx
      .selectFrom("yandex_mdb_creation_claim")
      .select(["attempt_key"])
      .where("system_id", "=", system.systemId)
      .where("person_id", "=", person.id)
      .where("name", "=", prepared.name)
      .forUpdate()
      .executeTakeFirst();
    if (!claim || claim.attempt_key !== proof.claimKey) {
      const existing = await trx
        .selectFrom("external_account")
        .select("external_id")
        .where("system_id", "=", system.systemId)
        .where("person_id", "=", person.id)
        .executeTakeFirst();
      if (existing?.external_id === prepared.name)
        return { result: "already" as const, externalId: existing.external_id };
      throw new TaskError("retryable", "The password account creation claim changed", {
        code: "system_unavailable",
      });
    }
    const existing = await trx
      .selectFrom("external_account")
      .select(["id", "person_id"])
      .where("system_id", "=", system.systemId)
      .where("external_id", "=", prepared.name)
      .forUpdate()
      .executeTakeFirst();
    if (existing?.person_id && existing.person_id !== person.id)
      throw new TaskError("permanent", "The cluster user belongs to another person", {
        code: "yandex_mdb_user_conflict",
      });
    if (existing && existing.person_id !== person.id) {
      await closePasswordOrdersForAccount(trx, existing.id, ctx.clock.now());
    }
    const account = existing
      ? await trx
          .updateTable("external_account")
          .set({ person_id: person.id, login: prepared.name, created_by_dopusk: true })
          .where("id", "=", existing.id)
          .returning("id")
          .executeTakeFirstOrThrow()
      : await trx
          .insertInto("external_account")
          .values({
            system_id: system.systemId,
            person_id: person.id,
            external_id: prepared.name,
            login: prepared.name,
            created_by_dopusk: true,
          })
          .returning("id")
          .executeTakeFirstOrThrow();
    const connection = deps.config.systems.find(
      (entry) => entry.code === system.systemCode,
    )?.connection;
    const parsed = postgresConnectionSchema.safeParse(connection);
    if (
      !parsed.success ||
      parsed.data.auth?.provider !== "yandex_mdb" ||
      parsed.data.auth.method !== "password"
    ) {
      throw new TaskError("permanent", "The system no longer uses password authentication", {
        code: "yandex_mdb_auth_method_mismatch",
      });
    }
    await trx
      .insertInto("yandex_mdb_password_state")
      .values({
        external_account_id: account.id,
        cluster_id: parsed.data.auth.clusterId,
        name: prepared.name,
        role_oid: proof.roleOid,
      })
      .onConflict((conflict) =>
        conflict.column("external_account_id").doUpdateSet({
          cluster_id: parsed.data.auth?.provider === "yandex_mdb" ? parsed.data.auth.clusterId : "",
          name: prepared.name,
          role_oid: proof.roleOid,
          sessions_ended: true,
          deferred_entitlement_ids: [],
          end_requested: false,
          end_role: null,
          write_key: null,
          operation_id: null,
          write_kind: null,
          write_login: null,
          write_outcome: null,
        }),
      )
      .execute();
    await trx
      .deleteFrom("yandex_mdb_creation_claim")
      .where("system_id", "=", system.systemId)
      .where("person_id", "=", person.id)
      .where("name", "=", prepared.name)
      .where("attempt_key", "=", proof.claimKey)
      .execute();
    await audit(
      trx,
      SYSTEM_ACTOR,
      {
        action: AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP,
        objectType: AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT,
        objectId: Number(account.id),
        details: {
          operation: "ensure_account",
          result: "changed",
          systemCode: system.systemCode,
          personId: person.id,
          externalId: prepared.name,
          createdByDopusk: true,
          authMethod: "password",
        },
      },
      { clock: ctx.clock, secretValues: deps.secretValues ?? [] },
    );
    return { result: "changed" as const, externalId: prepared.name };
  });
  if (committedTrx) flushTransactionAuditLogs(committedTrx, deps.logger);
  return outcome;
}

function isPlainRecord(value: Json): value is Record<string, Json | undefined> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// The sign-in account a federated user is named after. An account dopusk has just created has no
// snapshot row yet, so only an explicit "disabled" in the snapshot rules it out.
async function requireSignInAccount(
  trx: DbTransaction,
  personId: string,
  signInSystemCode: string,
): Promise<ConnectorAccount> {
  const account = await trx
    .selectFrom("external_account")
    .innerJoin("target_system", "target_system.id", "external_account.system_id")
    .leftJoin("external_object", (join) =>
      join
        .onRef("external_object.system_id", "=", "external_account.system_id")
        .onRef("external_object.external_id", "=", "external_account.external_id")
        .on("external_object.kind", "=", "account")
        .on("external_object.parent_external_id", "=", ""),
    )
    .select(["external_account.external_id", "external_account.login", "external_object.attrs"])
    .where("target_system.code", "=", signInSystemCode)
    .where("external_account.person_id", "=", personId)
    .where("external_account.disabled_at", "is", null)
    .executeTakeFirst();
  if (!account || (isPlainRecord(account.attrs) && account.attrs.enabled === false)) {
    throw new TaskError("permanent", `Person ${personId} has no enabled sign-in account`, {
      code: "yandex_mdb_iam_subject_missing",
    });
  }
  return {
    externalId: account.external_id,
    ...(account.login !== null ? { login: account.login } : {}),
  };
}

function requireConnectorMethod<T>(method: T | undefined, systemCode: string, name: string): T {
  if (method === undefined) {
    throw new TaskError("permanent", `Connector for system "${systemCode}" does not have ${name}`, {
      code: "unknown",
    });
  }
  return method;
}

// Writes the NameID into the sign-in account, then adds or finds the federated user it names.
async function ensureFederatedSubject(
  trx: DbTransaction,
  deps: AccountHandlerDeps,
  input: { readonly personId: string; readonly systemCode: string; readonly connector: Connector },
): Promise<FederatedUserResult> {
  const secretValues = deps.secretValues ?? [];
  const signInCode = deps.config.auth.identitySystem;
  const account = await requireSignInAccount(trx, input.personId, signInCode);
  const signIn = await resolveConfiguredConnector({ systemCode: signInCode }, deps);
  const writeNameId = requireConnectorMethod(
    signIn.ensureFederationNameId?.bind(signIn),
    signInCode,
    "ensureFederationNameId",
  );
  const addUser = requireConnectorMethod(
    input.connector.ensureFederatedUser?.bind(input.connector),
    input.systemCode,
    "ensureFederatedUser",
  );
  try {
    await writeNameId(account);
  } catch (error) {
    await deps.onSecretRejected(signInCode, error);
    toTaskError(error, secretValues, signInCode);
  }
  try {
    return await addUser(account.externalId);
  } catch (error) {
    await deps.onSecretRejected(input.systemCode, error);
    toTaskError(error, secretValues, input.systemCode);
  }
}

interface Federation {
  readonly systemCode: string;
  readonly connector: Connector;
}

// The system that manages the federated user an account is named by: its own or, for a cluster
// without a federation, one where the same person has an account under the same ID.
async function findFederation(
  trx: DbTransaction,
  deps: AccountHandlerDeps,
  input: Federation & {
    readonly personId: string;
    readonly systemId: string;
    readonly externalId: string;
    readonly schema: ConnectorSchema | undefined;
  },
): Promise<Federation | undefined> {
  if (input.schema?.iamSubjectFromFederation) {
    return { systemCode: input.systemCode, connector: input.connector };
  }
  if (!input.schema?.namesAccountsByIamSubject) {
    return undefined;
  }
  const namesakes = await trx
    .selectFrom("external_account")
    .innerJoin("target_system", "target_system.id", "external_account.system_id")
    .select("target_system.code")
    .where("external_account.person_id", "=", input.personId)
    .where("external_account.external_id", "=", input.externalId)
    .where("external_account.system_id", "!=", input.systemId)
    .orderBy("target_system.code")
    .execute();
  for (const { code } of namesakes) {
    let connector: Connector;
    try {
      connector = deps.resolveConnector(code);
    } catch {
      // A system dropped from the configuration is not managed any more.
      continue;
    }
    if (connector.describe().iamSubjectFromFederation) {
      return { systemCode: code, connector };
    }
  }
  return undefined;
}

interface FederatedSuspension {
  readonly result?: MutationResult["result"];
  // Given up on: recorded in the audit log.
  readonly errorCode?: string;
  // Thrown only after the commit, so that the disable and the cleanup are kept.
  readonly retry?: TaskError;
}

// The federated user stays active while an enabled account of the person is named by it. Database
// access is already closed, so this is the second barrier: a failure never undoes the disable.
async function suspendUnusedFederatedUser(
  trx: DbTransaction,
  deps: AccountHandlerDeps,
  input: {
    readonly personId: string;
    readonly systemId: string;
    readonly subjectId: string;
    readonly federation: Federation | undefined;
    readonly lastAttempt: boolean;
  },
): Promise<FederatedSuspension> {
  if (input.federation === undefined) {
    return {};
  }
  const { systemCode, connector } = input.federation;
  const stillUsed = await trx
    .selectFrom("external_account")
    .select("id")
    .where("person_id", "=", input.personId)
    .where("external_id", "=", input.subjectId)
    .where("system_id", "!=", input.systemId)
    .where("disabled_at", "is", null)
    .executeTakeFirst();
  if (stillUsed) {
    return {};
  }
  try {
    const suspend = requireConnectorMethod(
      connector.suspendFederatedUser?.bind(connector),
      systemCode,
      "suspendFederatedUser",
    );
    return { result: (await suspend(input.subjectId)).result };
  } catch (error) {
    await deps.onSecretRejected(systemCode, error);
    recordConnectorError(systemCode, classifyConnectorFailureKind(error));
    const typed = error instanceof ConnectorError || error instanceof TaskError ? error : undefined;
    const code = typed instanceof ConnectorError ? typed.reason : typed?.code;
    if (typed?.kind === "permanent" || input.lastAttempt) {
      return { errorCode: code ?? "unknown" };
    }
    const message = error instanceof Error ? error.message : String(error);
    return {
      retry: new TaskError("retryable", redactSecrets(message, deps.secretValues ?? []), {
        ...(code !== undefined ? { code } : {}),
        cause: error,
      }),
    };
  }
}

function isResendEmailTask(task: OutboxTaskFor<"ensure_account">): boolean {
  if (isPlainRecord(task.payload) && typeof task.payload.resendEmail === "boolean") {
    return task.payload.resendEmail;
  }
  return task.idempotencyKey.endsWith(":invite");
}

function hasResendMethod(connector: Connector): connector is ResendEmailConnector {
  return (
    "resendUpdatePasswordEmail" in connector &&
    typeof (connector as { resendUpdatePasswordEmail?: unknown }).resendUpdatePasswordEmail ===
      "function"
  );
}

function isOffboardingDisableTask(task: OutboxTaskFor<"disable_account">): boolean {
  if (!isPlainRecord(task.payload)) {
    return false;
  }
  const requestId = task.payload.requestId;
  return (
    (typeof requestId === "number" && Number.isFinite(requestId)) ||
    (typeof requestId === "string" && requestId.trim().length > 0)
  );
}

function extractDriftEventId(
  task: OutboxTaskFor<"disable_account"> | OutboxTaskFor<"enable_account">,
): string | null {
  if (!isPlainRecord(task.payload)) {
    return null;
  }
  const driftEventId = task.payload.driftEventId;
  if (typeof driftEventId === "number" && Number.isSafeInteger(driftEventId) && driftEventId > 0) {
    return String(driftEventId);
  }
  if (typeof driftEventId === "string") {
    const trimmed = driftEventId.trim();
    if (/^[1-9]\d*$/.test(trimmed)) {
      return trimmed;
    }
  }
  return null;
}

async function recordAccountDriftFailure(
  trx: DbTransaction,
  task: OutboxTaskFor<"disable_account"> | OutboxTaskFor<"enable_account">,
  error: OutboxFailureInfo,
  deps: AccountHandlerDeps,
  ctx: { clock: Clock },
): Promise<void> {
  const driftEventId = extractDriftEventId(task);
  if (driftEventId === null) {
    return;
  }

  const newerTask = await trx
    .selectFrom("outbox_task")
    .select("id")
    .where("person_id", "=", task.personId)
    .where("system_id", "=", task.systemId)
    .where("operation", "=", task.operation)
    .where("id", ">", task.id)
    .limit(1)
    .executeTakeFirst();
  if (newerTask) {
    return;
  }

  const reasonCode = normalizeFailureReason(error);
  const updated = await trx
    .updateTable("drift_event")
    .set({ last_error: reasonCode })
    .where("id", "=", driftEventId)
    .where("kind", "=", "account")
    .where("resolved_at", "is", null)
    .returning(["id", "external_account_id"])
    .executeTakeFirst();
  if (!updated || !deps.notifier) {
    return;
  }

  const [person, system, account] = await Promise.all([
    trx
      .selectFrom("person")
      .select(["full_name", "login"])
      .where("id", "=", task.personId)
      .executeTakeFirst(),
    trx
      .selectFrom("target_system")
      .select(["name"])
      .where("id", "=", task.systemId)
      .executeTakeFirst(),
    updated.external_account_id !== null
      ? trx
          .selectFrom("external_account")
          .select(["login", "external_id"])
          .where("id", "=", updated.external_account_id)
          .executeTakeFirst()
      : Promise.resolve(undefined),
  ]);
  if (!system) {
    return;
  }

  await deps.notifier.notify(trx, {
    event: "drift.account_failed",
    dedupeKey: `drift.account_failed:${task.id}`,
    payload: {
      driftEventId: updated.id,
      personName:
        person?.full_name ??
        person?.login ??
        account?.login ??
        account?.external_id ??
        task.personId,
      systemName: system.name,
      occurredAt: ctx.clock.now().toISOString(),
      reasonCode,
    },
  });
}

function extractExternalAccountId(task: OutboxTaskFor<"remove_account_access">): string | null {
  if (!isPlainRecord(task.payload)) {
    return null;
  }
  const value = task.payload.externalAccountId;
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return String(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^[1-9]\d*$/.test(trimmed)) {
      return trimmed;
    }
  }
  return null;
}

function readExternalRefObject(externalRef: Json): string | undefined {
  if (!isPlainRecord(externalRef) || typeof externalRef.object !== "string") {
    return undefined;
  }
  const trimmed = externalRef.object.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

async function matchesRequestedByOwnAccount(
  trx: DbTransaction,
  requestedBy: string | null,
  account: { external_id: string; login: string | null },
  snapshotEmail: string | undefined,
): Promise<boolean> {
  if (requestedBy === null) {
    return false;
  }
  const [adminPerson, adminAuthUsers] = await Promise.all([
    trx
      .selectFrom("person")
      .select(["login", "email"])
      .where("id", "=", requestedBy)
      .executeTakeFirst(),
    trx.selectFrom("auth_user").select(["email"]).where("person_id", "=", requestedBy).execute(),
  ]);
  const ownIdentifiers = normalizeAccountIdentifiers([
    ...(adminPerson?.login ? [adminPerson.login] : []),
    ...(adminPerson?.email ? [adminPerson.email] : []),
    ...adminAuthUsers.map((row) => row.email),
  ]);
  return matchesAccountIdentifierSet(account, snapshotEmail, ownIdentifiers);
}

interface TokenAccountConnector {
  getTokenAccount(): Promise<(ConnectorAccount & { readonly email?: string }) | undefined>;
}

function hasGetTokenAccount(connector: Connector): connector is Connector & TokenAccountConnector {
  return (
    "getTokenAccount" in connector &&
    typeof (connector as { getTokenAccount?: unknown }).getTokenAccount === "function"
  );
}

async function readConnectorTokenIdentifiers(connector: Connector): Promise<readonly string[]> {
  if (!hasGetTokenAccount(connector)) {
    return [];
  }
  const tokenAccount = await connector.getTokenAccount();
  if (!tokenAccount) {
    throw new TaskError("retryable", "Unable to determine connector token account", {
      code: "system_unavailable",
    });
  }
  return [tokenAccount.externalId, tokenAccount.login, tokenAccount.email].filter(
    (value): value is string => typeof value === "string" && value.trim().length > 0,
  );
}

function readSnapshotEmail(attrs: Json | undefined): string | undefined {
  if (!attrs || !isPlainRecord(attrs) || typeof attrs.email !== "string") {
    return undefined;
  }
  const trimmed = attrs.email.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readConnectionProtectedAccounts(
  connection: SystemConfig["connection"] | undefined,
): readonly string[] {
  const raw = connection?.protectedAccounts;
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.filter(
    (value): value is string => typeof value === "string" && value.trim().length > 0,
  );
}

// This GitLab keeps the login of an identity account, not its subject, as the identity's extern_uid.
export function usesIdentityLogin(system: SystemConfig): boolean {
  return system.type === GITLAB_CONNECTOR_TYPE && system.connection.oidcUidField === "login";
}

function matchesAnyProtectedEmail(
  account: { external_id: string; login: string | null },
  emails: readonly (string | undefined)[],
  protectedSet: ReadonlySet<string>,
): boolean {
  if (protectedSet.size === 0) {
    return false;
  }
  if (matchesAccountIdentifierSet(account, undefined, protectedSet)) {
    return true;
  }
  return emails.some(
    (email) => email !== undefined && matchesAccountIdentifierSet(account, email, protectedSet),
  );
}

function serializeRemainingMemberships(
  items: readonly OffboardingRemainingMembership[],
): JsonValue[] {
  return items.map((item) => ({
    object: item.object,
    ...(item.name !== undefined ? { name: item.name } : {}),
    reason: item.reason,
  }));
}

function serializeRemainingDirectRoles(
  items: readonly OffboardingRemainingDirectRole[],
): JsonValue[] {
  return items.map((item) => ({ role: item.role, reason: item.reason }));
}

interface UnmanagedAccessCleanup {
  readonly removedMemberships: readonly string[];
  readonly removedDirectRoles: readonly string[];
  readonly remainingMemberships: readonly OffboardingRemainingMembership[];
  readonly remainingDirectRoles: readonly OffboardingRemainingDirectRole[];
}

interface DirectRoleFailure {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
}

interface DirectRoleRemovalOutcome extends AccountDirectRoleRemoval {
  readonly error?: DirectRoleFailure;
}

function buildUnmanagedAccessCleanupError(
  accountLabel: string,
  externalId: string,
  cleanup: UnmanagedAccessCleanup,
  hasRetryableFailure: boolean,
  directRolesError?: DirectRoleFailure,
  suspensionRetry?: TaskError,
): TaskError {
  const parts = [
    ...(cleanup.remainingMemberships.length > 0
      ? [`${cleanup.remainingMemberships.length} membership(s)`]
      : []),
    ...(cleanup.remainingDirectRoles.length > 0
      ? [`${cleanup.remainingDirectRoles.length} direct role(s)`]
      : []),
  ];
  const message =
    parts.length > 0
      ? `Failed to remove ${parts.join(" and ")} for account "${accountLabel}"`
      : (directRolesError?.message ??
        suspensionRetry?.message ??
        `Failed to remove access for account "${accountLabel}"`);
  const retryable = hasRetryableFailure || suspensionRetry !== undefined;
  return new TaskError(retryable ? "retryable" : "permanent", message, {
    code:
      cleanup.remainingMemberships[0]?.reason ??
      cleanup.remainingDirectRoles[0]?.reason ??
      directRolesError?.code ??
      suspensionRetry?.code ??
      "unknown",
    ...(suspensionRetry !== undefined ? { cause: suspensionRetry.cause } : {}),
    details: {
      externalId,
      ...(cleanup.removedMemberships.length > 0
        ? { removedMemberships: [...cleanup.removedMemberships] }
        : {}),
      ...(cleanup.remainingMemberships.length > 0
        ? { remainingMemberships: serializeRemainingMemberships(cleanup.remainingMemberships) }
        : {}),
      ...(cleanup.removedDirectRoles.length > 0
        ? { removedDirectRoles: [...cleanup.removedDirectRoles] }
        : {}),
      ...(cleanup.remainingDirectRoles.length > 0
        ? { remainingDirectRoles: serializeRemainingDirectRoles(cleanup.remainingDirectRoles) }
        : {}),
      ...(directRolesError !== undefined ? { directRolesError: directRolesError.code } : {}),
    },
  });
}

const NO_DIRECT_ROLE_REMOVAL: DirectRoleRemovalOutcome = {
  removedDirectRoles: [],
  remainingDirectRoles: [],
  hasRetryableFailure: false,
};

// Connectors that cannot map user roles keep their accounts' direct roles. Once an account is
// disabled, failures other than a rejected secret become a failed step so disabled_at and the
// disable audit event stay committed.
async function removeAccountDirectRoles(input: {
  readonly connector: Connector;
  readonly account: ConnectorAccount;
  readonly systemCode: string;
  readonly secretValues: readonly string[];
  readonly onSecretRejected: (systemCode: string, error: unknown) => Promise<void>;
}): Promise<DirectRoleRemovalOutcome> {
  if (!supportsDirectRoleRemoval(input.connector)) {
    return NO_DIRECT_ROLE_REMOVAL;
  }
  try {
    return await input.connector.removeAccountDirectRoles(input.account);
  } catch (error) {
    await input.onSecretRejected(input.systemCode, error);
    if (error instanceof ConnectorSecretRejectedError) {
      toTaskError(error, input.secretValues, input.systemCode);
    }
    recordConnectorError(input.systemCode, classifyConnectorFailureKind(error));
    if (error instanceof ConnectorError) {
      return {
        ...NO_DIRECT_ROLE_REMOVAL,
        error: {
          code: error.reason,
          message: redactSecrets(error.message, input.secretValues),
          retryable: error.kind === "retryable",
        },
      };
    }
    if (error instanceof TaskError) {
      return {
        ...NO_DIRECT_ROLE_REMOVAL,
        error: {
          code: error.code ?? "unknown",
          message: redactSecrets(error.message, input.secretValues),
          retryable: error.kind === "retryable",
        },
      };
    }
    const message = error instanceof Error ? error.message : String(error);
    return {
      ...NO_DIRECT_ROLE_REMOVAL,
      error: {
        code: "unknown",
        message: redactSecrets(message, input.secretValues),
        retryable: true,
      },
    };
  }
}

type TokenLookupOutcome =
  | { readonly kind: "ok"; readonly isTokenAccount: boolean }
  | {
      readonly kind: "error";
      readonly reason: OffboardingRemainingMembership["reason"];
      readonly retryable: boolean;
    };

async function checkConnectorTokenAccount(input: {
  readonly connector: Connector;
  readonly systemCode: string;
  readonly account: { external_id: string; login: string | null };
  readonly emails: readonly (string | undefined)[];
  readonly onSecretRejected: (systemCode: string, error: unknown) => Promise<void>;
}): Promise<TokenLookupOutcome> {
  try {
    const tokenIdentifiers = await readConnectorTokenIdentifiers(input.connector);
    const isTokenAccount =
      tokenIdentifiers.length > 0 &&
      matchesAnyProtectedEmail(
        input.account,
        input.emails,
        normalizeAccountIdentifiers(tokenIdentifiers),
      );
    return { kind: "ok", isTokenAccount };
  } catch (error) {
    await input.onSecretRejected(input.systemCode, error);
    if (error instanceof ConnectorError) {
      return {
        kind: "error",
        reason: error.reason,
        retryable: error.kind === "retryable",
      };
    }
    if (error instanceof TaskError) {
      const reason =
        error.code === "system_denied" || error.code === "system_unavailable"
          ? error.code
          : "system_unavailable";
      return {
        kind: "error",
        reason,
        retryable: error.kind === "retryable",
      };
    }
    return { kind: "error", reason: "system_unavailable", retryable: true };
  }
}

interface SnapshotMembershipCleanupResult {
  readonly tokenAccount: boolean;
  readonly inScopeObjects: readonly string[];
  readonly removedMemberships: readonly string[];
  readonly remainingMemberships: readonly OffboardingRemainingMembership[];
  readonly hasRetryableFailure: boolean;
  // The system no longer has the account, so there was nothing left to revoke.
  readonly accountMissing?: true;
}

const NO_MEMBERSHIP_CLEANUP: SnapshotMembershipCleanupResult = {
  tokenAccount: false,
  inScopeObjects: [],
  removedMemberships: [],
  remainingMemberships: [],
  hasRetryableFailure: false,
};

async function cleanupAccountSnapshotMemberships(input: {
  readonly trx: DbTransaction;
  readonly systemId: string;
  readonly systemCode: string;
  readonly account: { external_id: string; login: string | null };
  readonly connectorAccount: ConnectorAccount;
  readonly emails: readonly (string | undefined)[];
  readonly connection: SystemConfig["connection"] | undefined;
  readonly schema: ConnectorSchema | undefined;
  readonly connector: Connector;
  readonly signal: AbortSignal;
  readonly onSecretRejected: (systemCode: string, error: unknown) => Promise<void>;
}): Promise<SnapshotMembershipCleanupResult> {
  const memberships = await loadAccountSnapshotMemberships(
    input.trx,
    input.systemId,
    input.account.external_id,
  );
  const inScopeTargets = filterInScopeSnapshotMemberships(
    memberships,
    input.connection,
    input.schema,
  );
  const inScopeObjects = inScopeTargets.map(({ membership }) => membership.object);
  if (inScopeTargets.length === 0) {
    return NO_MEMBERSHIP_CLEANUP;
  }

  const nothingRemoved = (
    reason: OffboardingRemainingMembership["reason"],
    retryable: boolean,
  ): SnapshotMembershipCleanupResult => ({
    tokenAccount: false,
    inScopeObjects,
    removedMemberships: [],
    remainingMemberships: inScopeTargets.map(({ membership }) => ({
      object: membership.object,
      ...(membership.name !== undefined ? { name: membership.name } : {}),
      reason,
    })),
    hasRetryableFailure: retryable,
  });

  const tokenCheck = await checkConnectorTokenAccount({
    connector: input.connector,
    systemCode: input.systemCode,
    account: input.account,
    emails: input.emails,
    onSecretRejected: input.onSecretRejected,
  });
  if (tokenCheck.kind === "error") {
    return nothingRemoved(tokenCheck.reason, tokenCheck.retryable);
  }
  if (tokenCheck.isTokenAccount) {
    return {
      tokenAccount: true,
      inScopeObjects,
      removedMemberships: [],
      remainingMemberships: [],
      hasRetryableFailure: false,
    };
  }

  // Memberships seen under an ID the system no longer has went with it: a call for them would
  // reach the member the connector finds by address instead.
  let exactAccount = input.connectorAccount;
  if (input.connector.resolveAccount) {
    let resolved: ConnectorAccount | null;
    try {
      resolved = await input.connector.resolveAccount(input.connectorAccount, {
        signal: input.signal,
      });
    } catch (error) {
      await input.onSecretRejected(input.systemCode, error);
      return error instanceof ConnectorError
        ? nothingRemoved(error.reason, error.kind === "retryable")
        : nothingRemoved("system_unavailable", true);
    }
    if (resolved?.externalId !== input.connectorAccount.externalId) {
      return { ...NO_MEMBERSHIP_CLEANUP, inScopeObjects, accountMissing: true };
    }
    // The member can still disappear before a revocation: none may move on to another one.
    exactAccount = { ...input.connectorAccount, exactIdOnly: true };
  }

  const cleanup = await removeAccountSnapshotMemberships({
    memberships,
    account: exactAccount,
    connection: input.connection,
    schema: input.schema,
    connector: input.connector,
    signal: input.signal,
    onError: (error) => input.onSecretRejected(input.systemCode, error),
  });
  return {
    tokenAccount: false,
    inScopeObjects,
    removedMemberships: cleanup.removedMemberships,
    remainingMemberships: cleanup.remainingMemberships,
    hasRetryableFailure: cleanup.hasRetryableFailure,
    ...(cleanup.accountMissing ? { accountMissing: true } : {}),
  };
}

interface AccountProtectionState {
  readonly accountProtected: boolean;
  readonly membershipsSkipped: boolean;
  readonly emails: readonly (string | undefined)[];
  readonly previousExternalIds: readonly string[];
}

async function resolveAccountProtection(
  trx: DbTransaction,
  deps: AccountHandlerDeps,
  ctx: OutboxHandlerContext,
  systemId: string,
  personId: string | null,
  account: { id: string; external_id: string; login: string | null },
  connection: SystemConfig["connection"] | undefined,
  schema: ConnectorSchema | undefined,
  knownPersonEmail?: string | null,
): Promise<AccountProtectionState> {
  const [personRow, snapshotAccount, defaults, previousExternalIds] = await Promise.all([
    personId === null
      ? Promise.resolve(undefined)
      : knownPersonEmail === undefined
        ? trx.selectFrom("person").select(["email"]).where("id", "=", personId).executeTakeFirst()
        : Promise.resolve({ email: knownPersonEmail }),
    trx
      .selectFrom("external_object")
      .select(["attrs"])
      .where("system_id", "=", systemId)
      .where("kind", "=", "account")
      .where("parent_external_id", "=", "")
      .where("external_id", "=", account.external_id)
      .executeTakeFirst(),
    loadDefaultProtectedAccounts(trx, deps.config, systemId, ctx.clock),
    loadPreviousExternalIds(trx, account.id),
  ]);
  const personEmail = personRow?.email?.trim() || undefined;
  const snapshotEmail = readSnapshotEmail(snapshotAccount?.attrs);
  const emails = [personEmail, snapshotEmail];
  const defaultProtectedSet = normalizeAccountIdentifiers(defaults.identifiers);
  const configuredProtectedSet = normalizeAccountIdentifiers(
    readConnectionProtectedAccounts(connection),
  );
  const hasAdminEmail = emails.some(
    (email) => email !== undefined && defaults.adminEmails.has(normalizeEmail(email)),
  );
  // An account found under a new ID stays protected by the ones it had before.
  const previousAccounts = previousExternalIds.map((id) => ({ external_id: id, login: null }));
  const accountProtected =
    (personId !== null && defaults.adminPersonIds.has(personId)) ||
    hasAdminEmail ||
    [account, ...previousAccounts].some(
      (known) =>
        defaults.tokenAccountExternalIds.has(known.external_id) ||
        matchesAnyProtectedEmail(known, emails, defaultProtectedSet) ||
        matchesAnyProtectedEmail(known, emails, configuredProtectedSet),
    );

  const membershipProtectedAccounts = collectMembershipProtectedAccounts({ defaults, schema });
  const membershipsSkipped =
    accountProtected ||
    isDriftAccountProtected({
      account,
      snapshotAttrs: snapshotAccount?.attrs,
      snapshotEmail: snapshotEmail ?? personEmail,
      protectedAccounts: membershipProtectedAccounts,
      connection,
    }) ||
    (personEmail !== undefined &&
      personEmail !== snapshotEmail &&
      isDriftAccountProtected({
        account,
        snapshotAttrs: snapshotAccount?.attrs,
        snapshotEmail: personEmail,
        protectedAccounts: membershipProtectedAccounts,
        connection,
      }));

  return { accountProtected, membershipsSkipped, emails, previousExternalIds };
}

export function registerAccountHandlers(
  registry: OutboxRegistry,
  deps: AccountHandlerDeps,
): OutboxRegistry {
  const secretValues = deps.secretValues ?? [];

  registry.register("ensure_account", {
    execute: async (task, ctx) => {
      const { systemId, systemCode, connector } = await resolveSystemAndConnector(
        ctx,
        task.systemId,
        deps,
      );
      const systemConfig = deps.config.systems.find((entry) => entry.code === systemCode);
      const resendEmail = isResendEmailTask(task);

      if (!resendEmail && systemConfig?.type === "postgres") {
        const parsed = postgresConnectionSchema.safeParse(systemConfig.connection);
        if (
          parsed.success &&
          parsed.data.auth?.provider === "yandex_mdb" &&
          parsed.data.auth.method === "password"
        ) {
          return ensurePasswordAccount(task, ctx, deps, { systemId, systemCode, connector });
        }
      }

      let committedTrx: DbTransaction | undefined;
      const outcome = await ctx.db.transaction().execute(async (trx) => {
        committedTrx = trx;
        const person = await trx
          .selectFrom("person")
          .select(["id", "login", "full_name", "email", "status"])
          .where("id", "=", task.personId)
          .forUpdate()
          .executeTakeFirst();

        if (!person) {
          throw new TaskError("permanent", `Person ${task.personId} not found`, {
            code: "unknown",
          });
        }

        if (person.status === "disabled") {
          return { result: "skipped" as const };
        }

        if (resendEmail) {
          if (isPlainRecord(task.payload) && task.payload.onlyBeforeFirstLogin === true) {
            const user = await trx
              .selectFrom("auth_user")
              .select("id")
              .where("person_id", "=", person.id)
              .executeTakeFirst();
            if (user) return { result: "skipped" as const };
          }
          const existingAccount = await trx
            .selectFrom("external_account")
            .select(["id", "external_id", "login", "disabled_at"])
            .where("system_id", "=", systemId)
            .where("person_id", "=", person.id)
            .forUpdate()
            .executeTakeFirst();

          if (!existingAccount || existingAccount.disabled_at !== null) {
            throw new TaskError(
              "permanent",
              `No active external account for person ${person.id} in system "${systemCode}"`,
              { code: "account_missing" },
            );
          }

          if (!person.email || person.email.trim() === "") {
            throw new TaskError("permanent", `Person "${person.login}" has no email address`, {
              code: "email_missing",
            });
          }

          if (!hasResendMethod(connector)) {
            throw new TaskError(
              "permanent",
              `Connector for system "${systemCode}" does not support resending invites`,
              { code: "unknown" },
            );
          }

          try {
            await connector.resendUpdatePasswordEmail({
              externalId: existingAccount.external_id,
              login: existingAccount.login ?? person.login,
            });
          } catch (error) {
            await deps.onSecretRejected(systemCode, error);
            toTaskError(error, secretValues, systemCode);
          }

          const details: AuditDetails = {
            operation: "resend_invite",
            systemCode,
            personId: person.id,
            externalId: existingAccount.external_id,
          };
          await audit(
            trx,
            SYSTEM_ACTOR,
            {
              action: AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP,
              objectType: AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT,
              objectId: Number(existingAccount.id),
              details,
            },
            { clock: ctx.clock, secretValues },
          );

          return {
            result: "resent" as const,
            externalId: existingAccount.external_id,
          };
        }

        if (!connector.ensureAccount) {
          throw new TaskError(
            "permanent",
            `Connector for system "${systemCode}" does not support account creation`,
            { code: "unknown" },
          );
        }

        const existingForPerson = await trx
          .selectFrom("external_account")
          .select(["id", "external_id", "login", "created_by_dopusk"])
          .where("system_id", "=", systemId)
          .where("person_id", "=", person.id)
          .forUpdate()
          .executeTakeFirst();

        let externUid: string | undefined;
        if (systemCode !== deps.config.auth.identitySystem) {
          const identityAccount = await trx
            .selectFrom("external_account")
            .innerJoin("target_system", "target_system.id", "external_account.system_id")
            .select(["external_account.external_id", "external_account.login"])
            .where("target_system.code", "=", deps.config.auth.identitySystem)
            .where("external_account.person_id", "=", person.id)
            .where("external_account.disabled_at", "is", null)
            .executeTakeFirst();
          if (systemConfig && usesIdentityLogin(systemConfig)) {
            // No fallback to the subject: this GitLab keeps the login and would not know the subject.
            const login = identityAccount?.login?.trim();
            if (login) {
              externUid = login;
            } else if (identityAccount && systemConfig.connection.createAccounts !== false) {
              throw new TaskError(
                "permanent",
                `Identity account of person "${person.login}" in "${deps.config.auth.identitySystem}" has no login to use as GitLab extern_uid`,
                { code: "unknown" },
              );
            }
          } else {
            externUid = identityAccount?.external_id;
          }
        }

        let iamSubjectId: string | undefined;
        let federatedUser: FederatedUserResult["result"] | undefined;
        const accountSchema = connector.describe();
        if (accountSchema.namesAccountsByIamSubject) {
          if (accountSchema.iamSubjectFromFederation) {
            ({ subjectId: iamSubjectId, result: federatedUser } = await ensureFederatedSubject(
              trx,
              deps,
              { personId: person.id, systemCode, connector },
            ));
            // Refused before a second cluster user is created next to the linked one.
            if (existingForPerson && existingForPerson.external_id !== iamSubjectId) {
              throw new TaskError(
                "permanent",
                `The account of person ${person.id} is not named by their federated user ID`,
                { code: "yandex_mdb_iam_subject_conflict" },
              );
            }
          } else {
            iamSubjectId = await requireIamSubject(trx, {
              personId: person.id,
              signInSystemCode: deps.config.auth.identitySystem,
              accountName: existingForPerson?.external_id,
            });
          }
          const holder = await trx
            .selectFrom("external_account")
            .select("person_id")
            .where("system_id", "=", systemId)
            .where("external_id", "=", iamSubjectId)
            .forUpdate()
            .executeTakeFirst();
          if (holder?.person_id && holder.person_id !== person.id) {
            throw new TaskError(
              "permanent",
              `The IAM subject ID of person ${person.id} names an account of another person in "${systemCode}"`,
              { code: "yandex_mdb_iam_subject_conflict" },
            );
          }
        }

        let ensured: Awaited<ReturnType<NonNullable<Connector["ensureAccount"]>>>;
        try {
          ensured = await connector.ensureAccount({
            login: person.login,
            ...(person.email !== null ? { email: person.email } : {}),
            fullName: person.full_name,
            ...(externUid !== undefined ? { externUid } : {}),
            ...(iamSubjectId !== undefined ? { iamSubjectId } : {}),
          });
        } catch (error) {
          await deps.onSecretRejected(systemCode, error);
          toTaskError(error, secretValues, systemCode);
        }

        let accountId: string;
        let createdByDopusk: boolean;

        if (existingForPerson) {
          if (existingForPerson.external_id !== ensured.account.externalId) {
            throw new TaskError(
              "permanent",
              `Person ${person.id} is already linked to another external account in "${systemCode}"`,
              { code: "unknown" },
            );
          }
          accountId = existingForPerson.id;
          createdByDopusk = existingForPerson.created_by_dopusk;
        } else {
          const existingByExternal = await trx
            .selectFrom("external_account")
            .select(["id", "person_id", "created_by_dopusk"])
            .where("system_id", "=", systemId)
            .where("external_id", "=", ensured.account.externalId)
            .forUpdate()
            .executeTakeFirst();

          if (existingByExternal) {
            if (existingByExternal.person_id !== null) {
              throw new TaskError(
                "permanent",
                `External account "${ensured.account.externalId}" in "${systemCode}" is already linked to another person`,
                { code: "unknown" },
              );
            }
            createdByDopusk = existingByExternal.created_by_dopusk || ensured.result === "changed";
            await trx
              .updateTable("external_account")
              .set({
                person_id: person.id,
                login: ensured.account.login ?? person.login,
                created_by_dopusk: createdByDopusk,
              })
              .where("id", "=", existingByExternal.id)
              .execute();
            await clearPasswordAccountInstance(trx, existingByExternal.id, ctx.clock.now());
            accountId = existingByExternal.id;
          } else {
            createdByDopusk = ensured.result === "changed";
            const inserted = await trx
              .insertInto("external_account")
              .values({
                system_id: systemId,
                external_id: ensured.account.externalId,
                login: ensured.account.login ?? person.login,
                person_id: person.id,
                created_by_dopusk: createdByDopusk,
              })
              .returning("id")
              .executeTakeFirstOrThrow();
            accountId = inserted.id;
          }
        }

        let inviteSent = false;
        if (ensured.passwordSetupPending && !existingForPerson && hasResendMethod(connector)) {
          // The account exists but its password setup is still pending and dopusk has never
          // completed ensure_account for this person: the first invitation has not reached them.
          try {
            await connector.resendUpdatePasswordEmail(ensured.account);
          } catch (error) {
            await deps.onSecretRejected(systemCode, error);
            toTaskError(error, secretValues, systemCode);
          }
          inviteSent = true;
        }

        if (person.status === "pending" && systemCode === deps.config.auth.identitySystem) {
          await trx
            .updateTable("person")
            .set({ status: "active" })
            .where("id", "=", person.id)
            .where("status", "=", "pending")
            .execute();
        }

        const details: AuditDetails = {
          operation: "ensure_account",
          result: ensured.result,
          systemCode,
          personId: person.id,
          externalId: ensured.account.externalId,
          createdByDopusk,
          ...(inviteSent ? { inviteSent: true } : {}),
          ...(federatedUser !== undefined ? { federatedUser } : {}),
        };
        await audit(
          trx,
          SYSTEM_ACTOR,
          {
            action: AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP,
            objectType: AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT,
            objectId: Number(accountId),
            details,
          },
          { clock: ctx.clock, secretValues },
        );

        return {
          result: ensured.result,
          externalId: ensured.account.externalId,
        };
      });

      if (committedTrx) {
        flushTransactionAuditLogs(committedTrx, deps.logger);
      }

      return "externalId" in outcome && outcome.externalId !== undefined
        ? { result: outcome.result, externalId: outcome.externalId }
        : { result: outcome.result };
    },
  });

  registry.register("disable_account", {
    execute: async (task, ctx) => {
      const { systemId, systemCode, connector } = await resolveSystemAndConnector(
        ctx,
        task.systemId,
        deps,
      );

      if (!connector.disableAccount) {
        throw new TaskError(
          "permanent",
          `Connector for system "${systemCode}" does not support disabling accounts`,
          { code: "unknown" },
        );
      }
      const disableAccount = connector.disableAccount.bind(connector);
      const systemConfig = deps.config.systems.find((entry) => entry.code === systemCode);
      const connection = systemConfig?.connection;
      const removeUnmanagedAccess = systemConfig?.offboardingUnmanagedAccess !== "keep";
      const schema =
        connector.describe() ??
        (systemConfig ? getConnectorSchema(systemConfig.type, connection) : undefined);

      let committedTrx: DbTransaction | undefined;
      const outcome = await ctx.db.transaction().execute(async (trx) => {
        committedTrx = trx;
        const now = ctx.clock.now();
        // Disables of accounts named by a federated user take turns for one person: side by side, each
        // would still see the other account enabled and neither would suspend the user.
        const person = await trx
          .selectFrom("person")
          .select(["id", "login", "full_name", "status", "email", "disabled_at"])
          .where("id", "=", task.personId)
          .$call((query) =>
            schema?.namesAccountsByIamSubject ? query.forNoKeyUpdate() : query.forShare(),
          )
          .executeTakeFirst();
        const driftEventId = extractDriftEventId(task);
        const isDriftTask = driftEventId !== null;
        let drift:
          | { id: string; kind: string; resolved_at: Date | null; last_error: string | null }
          | undefined;
        let requestedBy: string | null = task.requestedBy;
        let systemName = systemConfig?.name ?? systemCode;
        if (driftEventId !== null) {
          const [driftRow, currentTask, systemRow] = await Promise.all([
            trx
              .selectFrom("drift_event")
              .select(["id", "kind", "resolved_at", "last_error"])
              .where("id", "=", driftEventId)
              .forUpdate()
              .executeTakeFirst(),
            trx
              .selectFrom("outbox_task")
              .select("requested_by")
              .where("id", "=", task.id)
              .executeTakeFirst(),
            trx
              .selectFrom("target_system")
              .select("name")
              .where("id", "=", systemId)
              .executeTakeFirst(),
          ]);
          drift = driftRow;
          if (currentTask !== undefined) {
            requestedBy = currentTask.requested_by;
          }
          if (systemRow) {
            systemName = systemRow.name;
          }
          if (drift !== undefined && drift.resolved_at !== null) {
            return { taskResult: { result: "skipped" as const } };
          }
          if (requestedBy === null) {
            const systemCeiling = systemConfig?.reconcileCeiling ?? "observe";
            const effective = resolveEffectiveReconcileMode({
              entitlementMode: "enforce",
              systemCeiling,
              globalCeiling: deps.config.reconcileCeiling,
            });
            if (effective.mode !== "enforce") {
              if (drift && drift.kind === "account") {
                await audit(
                  trx,
                  SYSTEM_ACTOR,
                  {
                    action: AUDIT_ACTION.DRIFT_ENFORCE_SKIPPED,
                    objectType: AUDIT_OBJECT_TYPE.DRIFT_EVENT,
                    objectId: Number(drift.id),
                    details: {
                      mode: "automatic",
                      skipReason: effective.reason,
                      operation: task.operation,
                      taskId: Number(task.id),
                      systemCode,
                      systemName,
                      systemCeiling,
                      effectiveMode: effective.mode,
                      ...(deps.config.reconcileCeiling !== undefined
                        ? { globalCeiling: deps.config.reconcileCeiling }
                        : {}),
                    },
                  },
                  { clock: ctx.clock, secretValues },
                );
              }
              return { taskResult: { result: "skipped" as const } };
            }
            if (drift && drift.last_error !== null) {
              return { taskResult: { result: "skipped" as const } };
            }
          }
        }
        if ((isOffboardingDisableTask(task) || isDriftTask) && person?.status !== "disabled") {
          // Reactivated before this offboarding/drift task (or its retry) ran: leave account active.
          return {
            taskResult: {
              result: "skipped" as const,
            },
          };
        }

        const account = await trx
          .selectFrom("external_account")
          .select(["id", "external_id", "login", "person_id", "disabled_at"])
          .where("system_id", "=", systemId)
          .where("person_id", "=", task.personId)
          .forUpdate()
          .executeTakeFirst();

        if (!account) {
          throw new TaskError(
            "permanent",
            `External account for person ${task.personId} in system "${systemCode}" not found`,
            { code: "account_missing" },
          );
        }

        const connectorAccount: ConnectorAccount = {
          externalId: account.external_id,
          ...(account.login !== null ? { login: account.login } : {}),
        };
        const accountLabel = account.login ?? account.external_id;
        const personEmail = person?.email ?? null;
        const federation = await findFederation(trx, deps, {
          personId: task.personId,
          systemId,
          systemCode,
          externalId: account.external_id,
          connector,
          schema,
        });

        // A mark older than this offboarding proves nothing: a reactivated person's account keeps it
        // until `enable_account` succeeds and may have been enabled meanwhile. Only a mark left by an
        // earlier attempt of this offboarding lets the task skip the disable.
        const offboardedAt = person?.disabled_at ?? null;
        const markedByThisOffboarding =
          account.disabled_at !== null &&
          (offboardedAt === null || account.disabled_at >= offboardedAt);
        if (markedByThisOffboarding && !isDriftTask) {
          if (!removeUnmanagedAccess && federation === undefined) {
            return {
              taskResult: {
                result: "already" as const,
                externalId: account.external_id,
              },
            };
          }

          const protection = await resolveAccountProtection(
            trx,
            deps,
            ctx,
            systemId,
            task.personId,
            account,
            connection,
            schema,
            personEmail,
          );
          if (protection.accountProtected) {
            throw new TaskError("permanent", `Account "${accountLabel}" is protected`, {
              code: "protected_account",
            });
          }

          const priorRemoved = extractOffboardingMembershipResult(task.result).removedMemberships;
          const priorRemovedDirectRoles = extractOffboardingDirectRoleResult(
            task.result,
          ).removedDirectRoles;
          // Tried again here: an earlier attempt may have left the federated user active.
          const suspension = await suspendUnusedFederatedUser(trx, deps, {
            personId: task.personId,
            systemId,
            subjectId: account.external_id,
            federation,
            lastAttempt: ctx.retryCount >= ctx.retryLimit,
          });
          const cleanupSkipped = !removeUnmanagedAccess || protection.membershipsSkipped;
          const directRoles = cleanupSkipped
            ? NO_DIRECT_ROLE_REMOVAL
            : await removeAccountDirectRoles({
                connector,
                account: connectorAccount,
                systemCode,
                secretValues,
                onSecretRejected: deps.onSecretRejected,
              });
          const cleanup = cleanupSkipped
            ? NO_MEMBERSHIP_CLEANUP
            : await cleanupAccountSnapshotMemberships({
                trx,
                systemId,
                systemCode,
                account,
                connectorAccount,
                emails: protection.emails,
                connection,
                schema,
                connector,
                signal: ctx.signal,
                onSecretRejected: deps.onSecretRejected,
              });
          if (cleanup.tokenAccount) {
            throw new TaskError("permanent", `Account "${accountLabel}" is protected`, {
              code: "protected_account",
            });
          }

          const mergedRemoved = mergeRemovedMemberships(priorRemoved, cleanup.removedMemberships);
          const mergedRemovedDirectRoles = mergeRemovedMemberships(
            priorRemovedDirectRoles,
            directRoles.removedDirectRoles,
          );
          const hasRetryableFailure =
            cleanup.hasRetryableFailure ||
            directRoles.hasRetryableFailure ||
            (directRoles.error?.retryable ?? false);

          const changed =
            cleanup.removedMemberships.length > 0 ||
            directRoles.removedDirectRoles.length > 0 ||
            suspension.result === "changed";
          const failed =
            cleanup.remainingMemberships.length > 0 ||
            directRoles.remainingDirectRoles.length > 0 ||
            directRoles.error !== undefined;
          const taskResult = {
            result: changed ? ("changed" as const) : ("already" as const),
            externalId: account.external_id,
            ...(mergedRemoved.length > 0 ? { removedMemberships: mergedRemoved } : {}),
            ...(mergedRemovedDirectRoles.length > 0
              ? { removedDirectRoles: mergedRemovedDirectRoles }
              : {}),
          };
          const nothingToRecord = !changed && !failed && suspension.errorCode === undefined;
          if (nothingToRecord && suspension.retry === undefined) {
            return { taskResult };
          }

          const details: AuditDetails = {
            operation: "disable_account",
            result: changed ? "changed" : "already",
            systemCode,
            personId: task.personId,
            externalId: account.external_id,
            ...(cleanup.removedMemberships.length > 0
              ? { removedMemberships: [...cleanup.removedMemberships] }
              : {}),
            ...(cleanup.remainingMemberships.length > 0
              ? {
                  remainingMemberships: serializeRemainingMemberships(cleanup.remainingMemberships),
                }
              : {}),
            ...(directRoles.removedDirectRoles.length > 0
              ? { removedDirectRoles: [...directRoles.removedDirectRoles] }
              : {}),
            ...(directRoles.remainingDirectRoles.length > 0
              ? {
                  remainingDirectRoles: serializeRemainingDirectRoles(
                    directRoles.remainingDirectRoles,
                  ),
                }
              : {}),
            ...(directRoles.error !== undefined
              ? { directRolesError: directRoles.error.code }
              : {}),
            ...(suspension.result === "changed" ? { federatedUser: suspension.result } : {}),
            ...(suspension.errorCode !== undefined
              ? { federatedUserError: suspension.errorCode }
              : {}),
          };
          if (!nothingToRecord) {
            await audit(
              trx,
              SYSTEM_ACTOR,
              {
                action: AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP,
                objectType: AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT,
                objectId: Number(account.id),
                details,
              },
              { clock: ctx.clock, secretValues },
            );
          }

          if (failed || suspension.retry !== undefined) {
            return {
              failure: buildUnmanagedAccessCleanupError(
                accountLabel,
                account.external_id,
                {
                  removedMemberships: mergedRemoved,
                  removedDirectRoles: mergedRemovedDirectRoles,
                  remainingMemberships: cleanup.remainingMemberships,
                  remainingDirectRoles: directRoles.remainingDirectRoles,
                },
                hasRetryableFailure,
                directRoles.error,
                suspension.retry,
              ),
            };
          }

          return { taskResult };
        }

        const protection = await resolveAccountProtection(
          trx,
          deps,
          ctx,
          systemId,
          task.personId,
          account,
          connection,
          schema,
          personEmail,
        );
        if (protection.accountProtected || (isDriftTask && protection.membershipsSkipped)) {
          throw new TaskError("permanent", `Account "${accountLabel}" is protected`, {
            code: "protected_account",
          });
        }

        let target: ConnectorAccount | null = connectorAccount;
        if (connector.resolveAccount) {
          let resolved: ConnectorAccount | null;
          try {
            resolved = await connector.resolveAccount(connectorAccount, { signal: ctx.signal });
          } catch (error) {
            await deps.onSecretRejected(systemCode, error);
            toTaskError(error, secretValues, systemCode);
          }
          // The disable is held to the ID the lookup found. Under its own ID the stored login stays
          // part of the connector's protection check; under another one the stored ID does.
          if (resolved) {
            const found = resolved.externalId === account.external_id ? connectorAccount : resolved;
            target = withPreviousExternalIds({ ...found, exactIdOnly: true }, [
              ...protection.previousExternalIds,
              account.external_id,
            ]);
            // Held until the disable is recorded: until then nobody links the account by hand, and
            // no grant synchronization starts a call for it.
            await lockExternalAccountTarget(trx, systemId, target.externalId);
            const holder = await trx
              .selectFrom("external_account")
              .select("person_id")
              .where("system_id", "=", systemId)
              .where("external_id", "=", target.externalId)
              .executeTakeFirst();
            if (holder?.person_id && holder.person_id !== account.person_id) {
              throw new TaskError(
                "permanent",
                `The account to disable for "${accountLabel}" is linked to another person`,
                { code: "email_mismatch" },
              );
            }
            const claimed = await hasActiveTargetClaim(
              trx,
              systemId,
              target.externalId,
              ctx.clock.now(),
              { excludePersonId: task.personId },
            );
            if (claimed) {
              throw new TaskError(
                "retryable",
                `The account to disable for "${accountLabel}" is being synced for another person`,
                { code: "system_unavailable" },
              );
            }
          } else {
            target = null;
          }
        }
        // The stored ID is gone and the connector would reach another one, which may be protected.
        if (target && target.externalId !== account.external_id) {
          const reached = await resolveAccountProtection(
            trx,
            deps,
            ctx,
            systemId,
            task.personId,
            { id: account.id, external_id: target.externalId, login: target.login ?? null },
            connection,
            schema,
            personEmail,
          );
          if (reached.accountProtected || (isDriftTask && reached.membershipsSkipped)) {
            throw new TaskError("permanent", `Account "${accountLabel}" is protected`, {
              code: "protected_account",
            });
          }
        }

        let disabled: Awaited<ReturnType<NonNullable<Connector["disableAccount"]>>>;
        let accountMissing = false;
        if (!target) {
          disabled = { result: "already" };
          accountMissing = true;
        } else {
          try {
            disabled = await disableAccount(target, { signal: ctx.signal });
            accountMissing = disabled.result === "already" && disabled.accountMissing === true;
          } catch (error) {
            if (
              error instanceof ConnectorError &&
              error.kind === "permanent" &&
              error.reason === "account_missing"
            ) {
              // An account that is gone cannot sign in: the goal of the step is met.
              disabled = { result: "already" };
              accountMissing = true;
            } else {
              await deps.onSecretRejected(systemCode, error);
              toTaskError(error, secretValues, systemCode);
            }
          }
        }

        await trx
          .updateTable("external_account")
          .set({ disabled_at: now })
          .where("id", "=", account.id)
          .execute();

        const suspension = await suspendUnusedFederatedUser(trx, deps, {
          personId: task.personId,
          systemId,
          subjectId: account.external_id,
          federation,
          lastAttempt: ctx.retryCount >= ctx.retryLimit,
        });

        let removedMemberships: readonly string[] = [];
        let remainingMemberships: readonly OffboardingRemainingMembership[] = [];
        let removedDirectRoles: readonly string[] = [];
        let remainingDirectRoles: readonly OffboardingRemainingDirectRole[] = [];
        let directRolesError: DirectRoleFailure | undefined;
        let hasRetryableFailure = false;

        if (
          !accountMissing &&
          removeUnmanagedAccess &&
          !protection.membershipsSkipped &&
          !isDriftTask
        ) {
          const directRoles = await removeAccountDirectRoles({
            connector,
            account: connectorAccount,
            systemCode,
            secretValues,
            onSecretRejected: deps.onSecretRejected,
          });
          removedDirectRoles = directRoles.removedDirectRoles;
          remainingDirectRoles = directRoles.remainingDirectRoles;
          directRolesError = directRoles.error;
          hasRetryableFailure =
            directRoles.hasRetryableFailure || (directRoles.error?.retryable ?? false);

          const cleanup = await cleanupAccountSnapshotMemberships({
            trx,
            systemId,
            systemCode,
            account,
            connectorAccount,
            emails: protection.emails,
            connection,
            schema,
            connector,
            signal: ctx.signal,
            onSecretRejected: deps.onSecretRejected,
          });
          removedMemberships = cleanup.removedMemberships;
          remainingMemberships = cleanup.remainingMemberships;
          hasRetryableFailure = hasRetryableFailure || cleanup.hasRetryableFailure;
        }

        const finalResult: "changed" | "already" =
          disabled.result === "changed" ||
          removedMemberships.length > 0 ||
          removedDirectRoles.length > 0
            ? "changed"
            : "already";

        const details: AuditDetails = {
          operation: "disable_account",
          result: finalResult,
          systemCode,
          personId: task.personId,
          externalId: account.external_id,
          ...(accountMissing ? { accountMissing: true } : {}),
          ...(removedMemberships.length > 0 ? { removedMemberships: [...removedMemberships] } : {}),
          ...(remainingMemberships.length > 0
            ? { remainingMemberships: serializeRemainingMemberships(remainingMemberships) }
            : {}),
          ...(removedDirectRoles.length > 0 ? { removedDirectRoles: [...removedDirectRoles] } : {}),
          ...(remainingDirectRoles.length > 0
            ? { remainingDirectRoles: serializeRemainingDirectRoles(remainingDirectRoles) }
            : {}),
          ...(directRolesError !== undefined ? { directRolesError: directRolesError.code } : {}),
          ...(suspension.errorCode !== undefined
            ? { federatedUserError: suspension.errorCode }
            : {}),
        };
        await audit(
          trx,
          SYSTEM_ACTOR,
          {
            action: AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP,
            objectType: AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT,
            objectId: Number(account.id),
            details,
          },
          { clock: ctx.clock, secretValues },
        );

        // A resolved drift makes the retry skip: it stays open until the suspension is settled.
        if (
          drift &&
          drift.kind === "account" &&
          drift.resolved_at === null &&
          suspension.retry === undefined
        ) {
          await trx
            .updateTable("drift_event")
            .set({ resolved_at: now, resolution: "enforced", last_error: null })
            .where("id", "=", drift.id)
            .where("resolved_at", "is", null)
            .execute();

          await audit(
            trx,
            SYSTEM_ACTOR,
            {
              action: AUDIT_ACTION.DRIFT_RESOLVED,
              objectType: AUDIT_OBJECT_TYPE.DRIFT_EVENT,
              objectId: Number(drift.id),
              details: {
                reason: "reconcile_enforced",
                operation: "disable_account",
                result: finalResult,
                systemCode,
                systemName,
                accountId: Number(account.id),
                externalId: account.external_id,
                ...(account.login !== null ? { accountLogin: account.login } : {}),
                ...(person
                  ? {
                      personId: Number(person.id),
                      personLogin: person.login,
                      personName: person.full_name,
                    }
                  : { personId: Number(task.personId) }),
                ...(requestedBy !== null ? { requestedBy: Number(requestedBy) } : {}),
              },
            },
            { clock: ctx.clock, secretValues },
          );

          if (deps.notifier) {
            await deps.notifier.notify(trx, {
              event: "drift.account_disabled",
              dedupeKey: `drift.account_disabled:${drift.id}`,
              payload: {
                personName: person?.full_name ?? account.login ?? account.external_id,
                systemName,
                resolvedAt: now.toISOString(),
              },
            });
          }
        }

        if (
          remainingMemberships.length > 0 ||
          remainingDirectRoles.length > 0 ||
          directRolesError !== undefined ||
          suspension.retry !== undefined
        ) {
          return {
            failure: buildUnmanagedAccessCleanupError(
              accountLabel,
              account.external_id,
              {
                removedMemberships,
                removedDirectRoles,
                remainingMemberships,
                remainingDirectRoles,
              },
              hasRetryableFailure,
              directRolesError,
              suspension.retry,
            ),
          };
        }

        return {
          taskResult: {
            result: finalResult,
            externalId: account.external_id,
            ...(accountMissing ? { accountMissing: true } : {}),
            ...(removedMemberships.length > 0
              ? { removedMemberships: [...removedMemberships] }
              : {}),
            ...(removedDirectRoles.length > 0
              ? { removedDirectRoles: [...removedDirectRoles] }
              : {}),
          },
        };
      });

      if (committedTrx) {
        flushTransactionAuditLogs(committedTrx, deps.logger);
      }

      if ("failure" in outcome && outcome.failure) {
        throw outcome.failure;
      }

      return outcome.taskResult;
    },
    onFailure: (trx, task, error, ctx) => recordAccountDriftFailure(trx, task, error, deps, ctx),
  });

  registry.register("enable_account", {
    execute: async (task, ctx) => {
      const { systemId, systemCode, connector } = await resolveSystemAndConnector(
        ctx,
        task.systemId,
        deps,
      );

      if (!connector.enableAccount) {
        throw new TaskError(
          "permanent",
          `Connector for system "${systemCode}" does not support enabling accounts`,
          { code: "unknown" },
        );
      }
      const enableAccount = connector.enableAccount.bind(connector);
      const systemConfig = deps.config.systems.find((entry) => entry.code === systemCode);
      const connection = systemConfig?.connection;
      const schema =
        connector.describe() ??
        (systemConfig ? getConnectorSchema(systemConfig.type, connection) : undefined);

      let committedTrx: DbTransaction | undefined;
      const outcome = await ctx.db.transaction().execute(async (trx) => {
        committedTrx = trx;
        const now = ctx.clock.now();
        const person = await trx
          .selectFrom("person")
          .select(["id", "login", "full_name", "status", "email"])
          .where("id", "=", task.personId)
          .forUpdate()
          .executeTakeFirst();
        if (!person) {
          throw new TaskError("permanent", `Person ${task.personId} not found`, {
            code: "unknown",
          });
        }
        const driftEventId = extractDriftEventId(task);
        const isDriftTask = driftEventId !== null;
        let drift:
          | { id: string; kind: string; resolved_at: Date | null; last_error: string | null }
          | undefined;
        let requestedBy: string | null = task.requestedBy;
        let systemName = systemConfig?.name ?? systemCode;
        if (driftEventId !== null) {
          const [driftRow, currentTask, systemRow] = await Promise.all([
            trx
              .selectFrom("drift_event")
              .select(["id", "kind", "resolved_at", "last_error"])
              .where("id", "=", driftEventId)
              .forUpdate()
              .executeTakeFirst(),
            trx
              .selectFrom("outbox_task")
              .select("requested_by")
              .where("id", "=", task.id)
              .executeTakeFirst(),
            trx
              .selectFrom("target_system")
              .select("name")
              .where("id", "=", systemId)
              .executeTakeFirst(),
          ]);
          drift = driftRow;
          if (currentTask !== undefined) {
            requestedBy = currentTask.requested_by;
          }
          if (systemRow) {
            systemName = systemRow.name;
          }
          if (drift !== undefined && drift.resolved_at !== null) {
            return { result: "skipped" as const };
          }
          if (requestedBy === null) {
            const systemCeiling = systemConfig?.reconcileCeiling ?? "observe";
            const effective = resolveEffectiveReconcileMode({
              entitlementMode: "enforce",
              systemCeiling,
              globalCeiling: deps.config.reconcileCeiling,
            });
            if (effective.mode !== "enforce") {
              if (drift && drift.kind === "account") {
                await audit(
                  trx,
                  SYSTEM_ACTOR,
                  {
                    action: AUDIT_ACTION.DRIFT_ENFORCE_SKIPPED,
                    objectType: AUDIT_OBJECT_TYPE.DRIFT_EVENT,
                    objectId: Number(drift.id),
                    details: {
                      mode: "automatic",
                      skipReason: effective.reason,
                      operation: task.operation,
                      taskId: Number(task.id),
                      systemCode,
                      systemName,
                      systemCeiling,
                      effectiveMode: effective.mode,
                      ...(deps.config.reconcileCeiling !== undefined
                        ? { globalCeiling: deps.config.reconcileCeiling }
                        : {}),
                    },
                  },
                  { clock: ctx.clock, secretValues },
                );
              }
              return { result: "skipped" as const };
            }
            if (drift && drift.last_error !== null) {
              return { result: "skipped" as const };
            }
          }
        }
        // Offboarded again before the task ran: the account must stay disabled.
        if (person.status === "disabled") {
          return { result: "skipped" as const };
        }

        const account = await trx
          .selectFrom("external_account")
          .select(["id", "external_id", "login", "disabled_at"])
          .where("system_id", "=", systemId)
          .where("person_id", "=", task.personId)
          .forUpdate()
          .executeTakeFirst();
        if (!account) {
          throw new TaskError(
            "permanent",
            `External account for person ${task.personId} in system "${systemCode}" not found`,
            { code: "account_missing" },
          );
        }

        const protection = await resolveAccountProtection(
          trx,
          deps,
          ctx,
          systemId,
          task.personId,
          account,
          connection,
          schema,
          person.email,
        );
        // Offboarding disables excluded and bot accounts too, so only drift enforcement keeps them disabled.
        if (protection.accountProtected || (isDriftTask && protection.membershipsSkipped)) {
          throw new TaskError(
            "permanent",
            `Account "${account.login ?? account.external_id}" is protected`,
            { code: "protected_account" },
          );
        }

        if (schema?.namesAccountsByIamSubject && !schema.iamSubjectFromFederation) {
          await requireIamSubject(trx, {
            personId: person.id,
            signInSystemCode: deps.config.auth.identitySystem,
            accountName: account.external_id,
            anyAccountState: true,
          });
        }
        const federation = await findFederation(trx, deps, {
          personId: person.id,
          systemId,
          systemCode,
          externalId: account.external_id,
          connector,
          schema,
        });
        let reactivated: Federation | undefined;
        let federatedUserError: string | undefined;
        if (federation) {
          const reactivate = requireConnectorMethod(
            federation.connector.reactivateFederatedUser?.bind(federation.connector),
            federation.systemCode,
            "reactivateFederatedUser",
          );
          try {
            await reactivate(account.external_id);
            reactivated = federation;
          } catch (error) {
            // Reached through a namesake, the ID may come from the attribute and name no federated
            // user: there is nothing to reactivate.
            if (
              !schema?.iamSubjectFromFederation &&
              error instanceof ConnectorError &&
              error.reason === "yandex_mdb_iam_subject_conflict"
            ) {
              federatedUserError = error.reason;
            } else {
              await deps.onSecretRejected(federation.systemCode, error);
              toTaskError(error, secretValues, federation.systemCode);
            }
          }
        }

        let enabled: Awaited<ReturnType<NonNullable<Connector["enableAccount"]>>>;
        try {
          enabled = await enableAccount({
            externalId: account.external_id,
            ...(account.login !== null ? { login: account.login } : {}),
          });
        } catch (error) {
          await deps.onSecretRejected(systemCode, error);
          const final =
            ctx.retryCount >= ctx.retryLimit ||
            ((error instanceof ConnectorError || error instanceof TaskError) &&
              error.kind === "permanent");
          // The reactivation above is already applied, and no retry will follow to use it.
          if (final && account.disabled_at !== null) {
            await suspendUnusedFederatedUser(trx, deps, {
              personId: task.personId,
              systemId,
              subjectId: account.external_id,
              federation: reactivated,
              lastAttempt: true,
            });
          }
          toTaskError(error, secretValues, systemCode);
        }

        await trx
          .updateTable("external_account")
          .set({ disabled_at: null })
          .where("id", "=", account.id)
          .execute();

        const details: AuditDetails = {
          operation: "enable_account",
          result: enabled.result,
          systemCode,
          personId: task.personId,
          externalId: account.external_id,
          ...(federatedUserError !== undefined ? { federatedUserError } : {}),
        };
        await audit(
          trx,
          SYSTEM_ACTOR,
          {
            action: AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP,
            objectType: AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT,
            objectId: Number(account.id),
            details,
          },
          { clock: ctx.clock, secretValues },
        );

        if (drift && drift.kind === "account" && drift.resolved_at === null) {
          await trx
            .updateTable("drift_event")
            .set({ resolved_at: now, resolution: "enforced", last_error: null })
            .where("id", "=", drift.id)
            .where("resolved_at", "is", null)
            .execute();

          await audit(
            trx,
            SYSTEM_ACTOR,
            {
              action: AUDIT_ACTION.DRIFT_RESOLVED,
              objectType: AUDIT_OBJECT_TYPE.DRIFT_EVENT,
              objectId: Number(drift.id),
              details: {
                reason: "reconcile_enforced",
                operation: "enable_account",
                result: enabled.result,
                systemCode,
                systemName,
                accountId: Number(account.id),
                externalId: account.external_id,
                ...(account.login !== null ? { accountLogin: account.login } : {}),
                personId: Number(person.id),
                personLogin: person.login,
                personName: person.full_name,
                ...(requestedBy !== null ? { requestedBy: Number(requestedBy) } : {}),
              },
            },
            { clock: ctx.clock, secretValues },
          );

          if (deps.notifier) {
            await deps.notifier.notify(trx, {
              event: "drift.account_enabled",
              dedupeKey: `drift.account_enabled:${drift.id}`,
              payload: {
                personName: person.full_name,
                systemName,
                resolvedAt: now.toISOString(),
              },
            });
          }
        }

        return { result: enabled.result, externalId: account.external_id };
      });

      if (committedTrx) {
        flushTransactionAuditLogs(committedTrx, deps.logger);
      }

      return outcome;
    },
    onFailure: (trx, task, error, ctx) => recordAccountDriftFailure(trx, task, error, deps, ctx),
  });

  registry.register("remove_account_access", {
    execute: async (task, ctx) => {
      const externalAccountId = extractExternalAccountId(task);
      if (externalAccountId === null) {
        throw new TaskError("permanent", "Task payload is missing externalAccountId", {
          code: "unknown",
        });
      }

      const { systemId, systemCode, connector } = await resolveSystemAndConnector(
        ctx,
        task.systemId,
        deps,
      );
      const systemConfig = deps.config.systems.find((entry) => entry.code === systemCode);
      if (isPlainRecord(task.payload) && task.payload.mdbEndRecovery === true) {
        if (!systemConfig) return { result: "already" };
        const ceiling = getEffectiveSystemCeiling(
          systemConfig.reconcileCeiling,
          deps.config.reconcileCeiling,
        );
        const prepared = await ctx.db.transaction().execute(async (trx) => {
          const account = await trx
            .selectFrom("external_account")
            .select(["id", "external_id", "login"])
            .where("id", "=", externalAccountId)
            .where("system_id", "=", systemId)
            .forUpdate()
            .executeTakeFirst();
          if (!account) return undefined;
          const targets = await passwordRecoveryTargets(trx, {
            accountId: account.id,
            systemId,
            ceiling,
            now: ctx.clock.now(),
          });
          return { account, targets };
        });
        if (!prepared || prepared.targets.length === 0) {
          return { result: "already" as const };
        }
        const connectorAccount: ConnectorAccount = {
          externalId: prepared.account.external_id,
          ...(prepared.account.login !== null ? { login: prepared.account.login } : {}),
        };
        let changed = false;
        let recovered = false;
        for (const target of prepared.targets) {
          try {
            let mutation: MutationResult;
            if (isPasswordRecoveryConnector(connector)) {
              let allowed = false;
              mutation = await connector.recoverPasswordEnd(
                connectorAccount,
                target,
                async (lockClient) => {
                  const current = await passwordRecoveryTargets(lockClient, {
                    accountId: prepared.account.id,
                    systemId,
                    ceiling,
                    now: ctx.clock.now(),
                    lockGrants: false,
                  });
                  allowed = current.some((entry) => entry.object === target.object);
                  return allowed;
                },
              );
              recovered ||= allowed;
            } else {
              mutation = await connector.revoke(connectorAccount, target);
              recovered = true;
            }
            changed ||= mutation.result === "changed";
          } catch (error) {
            await deps.onSecretRejected(systemCode, error);
            toTaskError(error, secretValues, systemCode);
          }
        }
        if (recovered) {
          let committedTrx: DbTransaction | undefined;
          await ctx.db.transaction().execute(async (trx) => {
            committedTrx = trx;
            await audit(
              trx,
              SYSTEM_ACTOR,
              {
                action: AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP,
                objectType: AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT,
                objectId: Number(prepared.account.id),
                details: {
                  operation: "password_end_recovery",
                  result: changed ? "changed" : "already",
                  systemCode,
                  accountId: Number(prepared.account.id),
                },
              },
              { clock: ctx.clock, secretValues },
            );
          });
          if (committedTrx) flushTransactionAuditLogs(committedTrx, deps.logger);
        }
        return { result: changed ? ("changed" as const) : ("already" as const) };
      }
      const connection = systemConfig?.connection;
      const schema =
        connector.describe() ??
        (systemConfig ? getConnectorSchema(systemConfig.type, connection) : undefined);

      let committedTrx: DbTransaction | undefined;
      const outcome = await ctx.db.transaction().execute(async (trx) => {
        committedTrx = trx;
        const now = ctx.clock.now();

        // Lock open extra and direct_role drift rows before external_account to match drift lock order.
        const openDrifts = await trx
          .selectFrom("drift_event")
          .select(["id", "kind", "entitlement_id"])
          .where("external_account_id", "=", externalAccountId)
          .where("kind", "in", ["extra", "direct_role"])
          .where("resolved_at", "is", null)
          .orderBy("id", "asc")
          .forUpdate()
          .execute();

        const account = await trx
          .selectFrom("external_account")
          .select(["id", "system_id", "external_id", "login", "person_id", "disabled_at"])
          .where("id", "=", externalAccountId)
          .where("system_id", "=", systemId)
          .forUpdate()
          .executeTakeFirst();

        if (!account) {
          throw new TaskError(
            "permanent",
            `External account ${externalAccountId} in system "${systemCode}" not found`,
            { code: "account_missing" },
          );
        }

        const accountLabel = account.login ?? account.external_id;
        if (account.person_id !== null) {
          throw new TaskError(
            "permanent",
            `External account "${accountLabel}" is already linked to a person`,
            { code: "account_linked" },
          );
        }

        const [systemRow, snapshotAccount, currentTask] = await Promise.all([
          trx
            .selectFrom("target_system")
            .select(["name", "connector_type"])
            .where("id", "=", systemId)
            .executeTakeFirstOrThrow(),
          trx
            .selectFrom("external_object")
            .select(["attrs", "seen_at"])
            .where("system_id", "=", systemId)
            .where("kind", "=", "account")
            .where("parent_external_id", "=", "")
            .where("external_id", "=", account.external_id)
            .executeTakeFirst(),
          trx
            .selectFrom("outbox_task")
            .select("requested_by")
            .where("id", "=", task.id)
            .executeTakeFirst(),
        ]);

        const requestedBy = currentTask !== undefined ? currentTask.requested_by : task.requestedBy;
        const snapshotEmail = readSnapshotEmail(snapshotAccount?.attrs);
        const [protection, isOwnAccount] = await Promise.all([
          resolveAccountProtection(trx, deps, ctx, systemId, null, account, connection, schema),
          matchesRequestedByOwnAccount(trx, requestedBy, account, snapshotEmail),
        ]);
        if (protection.accountProtected || protection.membershipsSkipped || isOwnAccount) {
          throw new TaskError("permanent", `Account "${accountLabel}" is protected`, {
            code: "protected_account",
          });
        }

        if (
          !isAccountDisabledState({
            connectorType: systemRow.connector_type,
            disabledAt: account.disabled_at,
            snapshotAttrs: snapshotAccount?.attrs,
            snapshotSeenAt: snapshotAccount?.seen_at,
          })
        ) {
          throw new TaskError("permanent", `External account "${accountLabel}" is not disabled`, {
            code: "account_not_disabled",
          });
        }

        const connectorAccount: ConnectorAccount = {
          externalId: account.external_id,
          ...(account.login !== null ? { login: account.login } : {}),
        };
        const priorRemoved = extractOffboardingMembershipResult(task.result).removedMemberships;
        const priorRemovedDirectRoles = extractOffboardingDirectRoleResult(
          task.result,
        ).removedDirectRoles;
        const directRoles = await removeAccountDirectRoles({
          connector,
          account: connectorAccount,
          systemCode,
          secretValues,
          onSecretRejected: deps.onSecretRejected,
        });
        if (directRoles.error?.code === "protected_account") {
          throw new TaskError("permanent", `Account "${accountLabel}" is protected`, {
            code: "protected_account",
          });
        }

        const cleanup = await cleanupAccountSnapshotMemberships({
          trx,
          systemId,
          systemCode,
          account,
          connectorAccount,
          emails: protection.emails,
          connection,
          schema,
          connector,
          signal: ctx.signal,
          onSecretRejected: deps.onSecretRejected,
        });
        if (cleanup.tokenAccount) {
          throw new TaskError("permanent", `Account "${accountLabel}" is protected`, {
            code: "protected_account",
          });
        }

        const mergedRemoved = mergeRemovedMemberships(priorRemoved, cleanup.removedMemberships);
        const mergedRemovedDirectRoles = mergeRemovedMemberships(
          priorRemovedDirectRoles,
          directRoles.removedDirectRoles,
        );
        const hasRetryableFailure =
          cleanup.hasRetryableFailure ||
          directRoles.hasRetryableFailure ||
          (directRoles.error?.retryable ?? false);
        const remainingObjects = new Set(cleanup.remainingMemberships.map((entry) => entry.object));
        const removedThisAttempt = new Set(cleanup.removedMemberships);
        const succeededInScopeObjects = new Set(
          cleanup.inScopeObjects.filter((object) => !remainingObjects.has(object)),
        );

        const extraDrifts = openDrifts.filter((row) => row.kind === "extra");
        if (extraDrifts.length > 0 && succeededInScopeObjects.size > 0) {
          const entIds = [
            ...new Set(
              extraDrifts
                .map((row) => row.entitlement_id)
                .filter((eid): eid is string => eid !== null),
            ),
          ];
          const entitlements =
            entIds.length > 0
              ? await trx
                  .selectFrom("entitlement")
                  .select(["id", "code", "name", "external_ref"])
                  .where("id", "in", entIds)
                  .where("system_id", "=", systemId)
                  .execute()
              : [];
          const entById = new Map(entitlements.map((row) => [row.id, row]));

          for (const drift of extraDrifts) {
            if (drift.entitlement_id === null) continue;
            const ent = entById.get(drift.entitlement_id);
            if (!ent) continue;
            const object = readExternalRefObject(ent.external_ref);
            if (!object || !succeededInScopeObjects.has(object)) continue;

            // What this attempt removed before the account disappeared is still its own work.
            const removed = removedThisAttempt.has(object);
            const disappeared = cleanup.accountMissing && !removed;
            const resolution = disappeared ? "disappeared" : "enforced";
            await trx
              .updateTable("drift_event")
              .set({ resolved_at: now, resolution, last_error: null })
              .where("id", "=", drift.id)
              .where("resolved_at", "is", null)
              .execute();

            await audit(
              trx,
              SYSTEM_ACTOR,
              {
                action: AUDIT_ACTION.DRIFT_RESOLVED,
                objectType: AUDIT_OBJECT_TYPE.DRIFT_EVENT,
                objectId: Number(drift.id),
                details: {
                  reason: disappeared ? "disappeared" : "reconcile_enforced",
                  operation: "remove_account_access",
                  ...(disappeared ? {} : { result: removed ? "changed" : "already" }),
                  entitlementId: Number(ent.id),
                  entitlementCode: ent.code,
                  entitlementName: ent.name,
                  systemCode,
                  systemName: systemRow.name,
                  accountId: Number(account.id),
                  externalId: account.external_id,
                  ...(account.login !== null ? { accountLogin: account.login } : {}),
                  ...(requestedBy !== null ? { requestedBy: Number(requestedBy) } : {}),
                },
              },
              { clock: ctx.clock, secretValues },
            );
          }
        }

        const directRolesIgnored =
          systemRow.connector_type === KEYCLOAK_CONNECTOR_TYPE &&
          keycloakDirectRolesSchema.safeParse(connection?.directRoles).data?.mode === "ignore";
        const directRoleDrifts = openDrifts.filter((row) => row.kind === "direct_role");
        if (
          directRoleDrifts.length > 0 &&
          supportsDirectRoleRemoval(connector) &&
          !directRolesIgnored &&
          directRoles.remainingDirectRoles.length === 0 &&
          directRoles.error === undefined
        ) {
          for (const drift of directRoleDrifts) {
            await trx
              .updateTable("drift_event")
              .set({ resolved_at: now, resolution: "enforced", last_error: null })
              .where("id", "=", drift.id)
              .where("resolved_at", "is", null)
              .execute();

            await audit(
              trx,
              SYSTEM_ACTOR,
              {
                action: AUDIT_ACTION.DRIFT_RESOLVED,
                objectType: AUDIT_OBJECT_TYPE.DRIFT_EVENT,
                objectId: Number(drift.id),
                details: {
                  reason: "reconcile_enforced",
                  operation: "remove_account_access",
                  kind: "direct_role",
                  result: directRoles.removedDirectRoles.length > 0 ? "changed" : "already",
                  systemCode,
                  systemName: systemRow.name,
                  accountId: Number(account.id),
                  externalId: account.external_id,
                  ...(account.login !== null ? { accountLogin: account.login } : {}),
                  ...(directRoles.removedDirectRoles.length > 0
                    ? { removedDirectRoles: [...directRoles.removedDirectRoles] }
                    : {}),
                  ...(requestedBy !== null ? { requestedBy: Number(requestedBy) } : {}),
                },
              },
              { clock: ctx.clock, secretValues },
            );
          }
        }

        const attemptResult: "changed" | "already" =
          cleanup.removedMemberships.length > 0 || directRoles.removedDirectRoles.length > 0
            ? "changed"
            : "already";
        const details: AuditDetails = {
          operation: "remove_account_access",
          result: attemptResult,
          systemCode,
          accountId: Number(account.id),
          externalId: account.external_id,
          ...(account.login !== null ? { accountLogin: account.login } : {}),
          ...(requestedBy !== null ? { requestedBy: Number(requestedBy) } : {}),
          ...(cleanup.accountMissing ? { accountMissing: true } : {}),
          ...(cleanup.removedMemberships.length > 0
            ? { removedMemberships: [...cleanup.removedMemberships] }
            : {}),
          ...(cleanup.remainingMemberships.length > 0
            ? {
                remainingMemberships: serializeRemainingMemberships(cleanup.remainingMemberships),
              }
            : {}),
          ...(directRoles.removedDirectRoles.length > 0
            ? { removedDirectRoles: [...directRoles.removedDirectRoles] }
            : {}),
          ...(directRoles.remainingDirectRoles.length > 0
            ? {
                remainingDirectRoles: serializeRemainingDirectRoles(
                  directRoles.remainingDirectRoles,
                ),
              }
            : {}),
          ...(directRoles.error !== undefined ? { directRolesError: directRoles.error.code } : {}),
        };
        await audit(
          trx,
          SYSTEM_ACTOR,
          {
            action: AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP,
            objectType: AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT,
            objectId: Number(account.id),
            details,
          },
          { clock: ctx.clock, secretValues },
        );

        if (
          cleanup.remainingMemberships.length > 0 ||
          directRoles.remainingDirectRoles.length > 0 ||
          directRoles.error !== undefined
        ) {
          return {
            failure: buildUnmanagedAccessCleanupError(
              accountLabel,
              account.external_id,
              {
                removedMemberships: mergedRemoved,
                removedDirectRoles: mergedRemovedDirectRoles,
                remainingMemberships: cleanup.remainingMemberships,
                remainingDirectRoles: directRoles.remainingDirectRoles,
              },
              hasRetryableFailure,
              directRoles.error,
            ),
          };
        }

        return {
          taskResult: {
            result:
              mergedRemoved.length > 0 || mergedRemovedDirectRoles.length > 0
                ? ("changed" as const)
                : ("already" as const),
            externalId: account.external_id,
            ...(mergedRemoved.length > 0 ? { removedMemberships: mergedRemoved } : {}),
            ...(mergedRemovedDirectRoles.length > 0
              ? { removedDirectRoles: mergedRemovedDirectRoles }
              : {}),
          },
        };
      });

      if (committedTrx) {
        flushTransactionAuditLogs(committedTrx, deps.logger);
      }

      if ("failure" in outcome && outcome.failure) {
        throw outcome.failure;
      }

      return outcome.taskResult;
    },
    onFailure: async (trx, task, error) => {
      if (isPlainRecord(task.payload) && task.payload.mdbEndRecovery === true) return;
      const externalAccountId = extractExternalAccountId(task);
      if (externalAccountId === null) {
        return;
      }
      const newerTask = await trx
        .selectFrom("outbox_task")
        .select("id")
        .where("system_id", "=", task.systemId)
        .where("operation", "=", "remove_account_access")
        .where("idempotency_key", "=", task.idempotencyKey)
        .where("id", ">", task.id)
        .limit(1)
        .executeTakeFirst();
      if (newerTask) {
        return;
      }

      const reasonCode = normalizeFailureReason(error);
      const remainingEntries = Array.isArray(error.details?.remainingMemberships)
        ? error.details.remainingMemberships
        : undefined;
      const remainingDirectRoleEntries = Array.isArray(error.details?.remainingDirectRoles)
        ? error.details.remainingDirectRoles
        : undefined;
      const remainingObjects = new Set<string>();
      if (remainingEntries) {
        for (const entry of remainingEntries) {
          if (isPlainRecord(entry) && typeof entry.object === "string" && entry.object.trim()) {
            remainingObjects.add(entry.object.trim());
          }
        }
      }
      const hasDirectRoleFailure =
        (remainingDirectRoleEntries !== undefined && remainingDirectRoleEntries.length > 0) ||
        error.details?.directRolesError !== undefined;
      const hasGenericFailure =
        remainingEntries === undefined &&
        !hasDirectRoleFailure &&
        remainingDirectRoleEntries === undefined;
      const membershipsFailed = remainingObjects.size > 0 || hasGenericFailure;
      const directRolesFailed = hasDirectRoleFailure || hasGenericFailure;

      const [openExtraDrifts, openDirectRoleDrifts] = await Promise.all([
        membershipsFailed
          ? trx
              .selectFrom("drift_event")
              .innerJoin("entitlement", "entitlement.id", "drift_event.entitlement_id")
              .select(["drift_event.id", "entitlement.external_ref"])
              .where("drift_event.external_account_id", "=", externalAccountId)
              .where("drift_event.kind", "=", "extra")
              .where("drift_event.resolved_at", "is", null)
              .where("entitlement.system_id", "=", task.systemId)
              .execute()
          : Promise.resolve([]),
        directRolesFailed
          ? trx
              .selectFrom("drift_event")
              .innerJoin(
                "external_account",
                "external_account.id",
                "drift_event.external_account_id",
              )
              .select(["drift_event.id"])
              .where("drift_event.external_account_id", "=", externalAccountId)
              .where("drift_event.kind", "=", "direct_role")
              .where("drift_event.resolved_at", "is", null)
              .where("external_account.system_id", "=", task.systemId)
              .execute()
          : Promise.resolve([]),
      ]);

      const targetDriftIds = [
        ...openExtraDrifts
          .filter((row) => {
            if (remainingObjects.size === 0) return true;
            const object = readExternalRefObject(row.external_ref);
            return object !== undefined && remainingObjects.has(object);
          })
          .map((row) => row.id),
        ...openDirectRoleDrifts.map((row) => row.id),
      ];

      if (targetDriftIds.length > 0) {
        await trx
          .updateTable("drift_event")
          .set({ last_error: reasonCode })
          .where("id", "in", targetDriftIds)
          .where("resolved_at", "is", null)
          .execute();
      }
    },
  });

  return registry;
}
