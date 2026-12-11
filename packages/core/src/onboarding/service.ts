import { type AppConfig, normalizeEmail, systemClock } from "@dopusk/config";
import {
  type CatalogTerm,
  type ConnectorErrorReason,
  type CreateRequestItemInput,
  connectorErrorReasonSchema,
  type OnboardingCheckQuery,
  type OnboardingCheckResponse,
  type OnboardingCreateBody,
  type RequestDetail,
  type TaskAccepted,
} from "@dopusk/contract";
import type { DB, DopuskDatabase, Entitlement, Json } from "@dopusk/db";
import { type Selectable, sql, type Transaction } from "kysely";
import type { Actor } from "../actor";
import type { OnboardingApprovalHookContext } from "../approvals";
import {
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  type AuditLogger,
  audit,
  auditedTransaction,
} from "../audit";
import { requireAdmin } from "../auth";
import { resolveRequestedLevel } from "../catalog/levels";
import { toTerm } from "../catalog/service";
import type { Clock } from "../clock";
import { findSystemConnection } from "../connector-schemas";
import { AppError, type ValidationIssue } from "../errors";
import type { OutboxFailureInfo, OutboxService, OutboxTaskFor } from "../outbox";
import { callerOf, PERSON_COLUMNS } from "../requests/common";
import { buildRequestDetail, stepsTotalOf } from "../requests/read";
import { getSettings } from "../settings";
import { getSystemSnapshotMeta } from "../snapshot";
import {
  notifyOnboardingAccountFailed,
  notifyOnboardingAwaitingApproval,
  type OnboardingNotifier,
} from "./notifications";
import { deriveOnboardingRequestStatus, findLatestOnboardingAccountTask } from "./status";

const SYSTEM_ACTOR: Actor = { kind: "system", login: "system" };
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_PG_BIGINT = 9_223_372_036_854_775_807n;
const CONNECTOR_ERROR_REASON_SET: ReadonlySet<string> = new Set(connectorErrorReasonSchema.options);

type EntitlementRow = Selectable<Entitlement> & { connector_type: string; system_code: string };

export interface OnboardingOptions {
  config: AppConfig;
  clock?: Clock;
  correlationId?: string;
  logger?: AuditLogger;
  secretValues?: readonly string[];
  notify: OnboardingNotifier;
}

export interface OnboardingApprovalHookOptions {
  config: AppConfig;
  outbox: OutboxService;
}

export interface OnboardingRetryOptions {
  config: AppConfig;
  outbox: OutboxService;
  clock?: Clock;
  correlationId?: string;
  logger?: AuditLogger;
  secretValues?: readonly string[];
}

export interface OnboardingAccountLifecycleDeps {
  config: AppConfig;
  notify: OnboardingNotifier;
  logger?: AuditLogger;
  secretValues?: readonly string[];
}

function assertNoNulByte(value: string, path: string): string {
  if (value.includes("\0")) {
    throw new AppError("validation", `Invalid ${path}`, {
      issues: [{ path, message: "Must not contain NUL bytes" }],
    });
  }
  return value;
}

function isEmailShape(email: string): boolean {
  const at = email.indexOf("@");
  const dot = email.lastIndexOf(".");
  return (
    at > 0 &&
    email.indexOf("@", at + 1) === -1 &&
    dot > at + 1 &&
    dot < email.length - 1 &&
    !/\s/.test(email)
  );
}

function normalizePositiveId(id: number, path: string): string {
  if (!Number.isSafeInteger(id) || id <= 0 || BigInt(id) > MAX_PG_BIGINT) {
    throw new AppError("validation", `Invalid ${path}`, {
      issues: [{ path, message: "Expected a positive integer" }],
    });
  }
  return String(id);
}

function conflictDetails(
  field: "login" | "email",
  reason: "login_taken" | "email_taken",
): Record<string, unknown> {
  return { field, reason };
}

function isPlainRecord(value: Json): value is Record<string, Json | undefined> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isResendEmailTask(task: OutboxTaskFor<"ensure_account">): boolean {
  if (isPlainRecord(task.payload) && typeof task.payload.resendEmail === "boolean") {
    return task.payload.resendEmail;
  }
  return task.idempotencyKey.endsWith(":invite");
}

function toConnectorErrorReason(error: OutboxFailureInfo): ConnectorErrorReason {
  if (error.code !== undefined && CONNECTOR_ERROR_REASON_SET.has(error.code)) {
    return error.code as ConnectorErrorReason;
  }
  return error.kind === "retryable" ? "system_unavailable" : "unknown";
}

function uniqueConstraintName(error: unknown): string | undefined {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "23505" &&
    "constraint" in error &&
    typeof error.constraint === "string"
  ) {
    return error.constraint;
  }
  return undefined;
}

type ResolvedUntil = { until: Date | null } | { issue: ValidationIssue };

function resolveOnboardingRequestedUntil(
  item: CreateRequestItemInput,
  term: CatalogTerm,
  now: Date,
  path: string,
): ResolvedUntil {
  const expiryPath = `${path}.requestedUntil`;
  if (item.perpetual === true) {
    if (item.requestedUntil !== undefined) {
      return {
        issue: { path: `${path}.perpetual`, message: "Choose either an expiry date or no expiry" },
      };
    }
    if (!term.perpetual) {
      return {
        issue: { path: `${path}.perpetual`, message: "This access requires an expiry date" },
      };
    }
    return { until: null };
  }
  if (item.requestedUntil === undefined) {
    if (term.perpetual) {
      return { until: null };
    }
    if (term.defaultDays === undefined) {
      return { issue: { path: expiryPath, message: "Expiry date is required" } };
    }
    return { until: new Date(now.getTime() + term.defaultDays * DAY_MS) };
  }
  if (term.perpetual && term.maxDays === undefined) {
    return { issue: { path: expiryPath, message: "This access has no expiry" } };
  }
  const until = new Date(item.requestedUntil);
  if (Number.isNaN(until.getTime())) {
    return { issue: { path: expiryPath, message: "Expiry date is invalid" } };
  }
  if (until.getTime() <= now.getTime()) {
    return { issue: { path: expiryPath, message: "Expiry date must be in the future" } };
  }
  if (
    term.maxDays !== undefined &&
    Math.floor((until.getTime() - now.getTime()) / DAY_MS) > term.maxDays
  ) {
    return {
      issue: { path: expiryPath, message: `Duration exceeds the maximum of ${term.maxDays} days` },
    };
  }
  return { until };
}

async function isLoginTakenInDopusk(
  db: DopuskDatabase | Transaction<DB>,
  login: string,
): Promise<boolean> {
  const lowerLogin = login.toLowerCase();
  const row = await db
    .selectFrom("person")
    .select("id")
    .where(sql<boolean>`lower(${sql.ref("login")}) = ${lowerLogin}`)
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}

async function isEmailTakenInDopusk(
  db: DopuskDatabase | Transaction<DB>,
  email: string,
): Promise<boolean> {
  const normalizedEmail = normalizeEmail(email);
  if (normalizedEmail.length === 0) {
    return false;
  }
  const row = await db
    .selectFrom("person")
    .select("id")
    .where("email", "is not", null)
    .where("kind", "in", ["employee", "guest"])
    .where("email", "=", normalizedEmail)
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}

async function isLoginTakenInSnapshot(
  db: DopuskDatabase | Transaction<DB>,
  identitySystemId: string,
  login: string,
): Promise<boolean> {
  const lowerLogin = login.toLowerCase();
  const row = await db
    .selectFrom("external_object")
    .select("id")
    .where("system_id", "=", identitySystemId)
    .where("kind", "=", "account")
    .where(
      sql<boolean>`(
        lower(${sql.ref("name")}) = ${lowerLogin}
        or lower(coalesce(${sql.ref("attrs")}->>'login', '')) = ${lowerLogin}
      )`,
    )
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}

async function isEmailTakenInSnapshot(
  db: DopuskDatabase | Transaction<DB>,
  identitySystemId: string,
  email: string,
): Promise<boolean> {
  const normalizedEmail = normalizeEmail(email);
  const row = await db
    .selectFrom("external_object")
    .select("id")
    .where("system_id", "=", identitySystemId)
    .where("kind", "=", "account")
    .where(sql<boolean>`lower(coalesce(${sql.ref("attrs")}->>'email', '')) = ${normalizedEmail}`)
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}

export async function checkOnboardingAvailability(
  db: DopuskDatabase,
  actor: Actor | null,
  query: OnboardingCheckQuery,
  config: AppConfig,
): Promise<OnboardingCheckResponse> {
  requireAdmin(actor);

  const rawLogin = query.login !== undefined ? assertNoNulByte(query.login, "login").trim() : "";
  const rawEmail =
    query.email !== undefined ? normalizeEmail(assertNoNulByte(query.email, "email")) : "";

  const identitySystem = await db
    .selectFrom("target_system")
    .select("id")
    .where("code", "=", config.auth.identitySystem)
    .executeTakeFirst();

  const meta = identitySystem
    ? await getSystemSnapshotMeta(db, identitySystem.id)
    : { snapshotAt: null, snapshotMissing: true };

  const [loginInDopusk, emailInDopusk, loginInSnapshot, emailInSnapshot] = await Promise.all([
    rawLogin.length > 0 ? isLoginTakenInDopusk(db, rawLogin) : Promise.resolve(false),
    rawEmail.length > 0 ? isEmailTakenInDopusk(db, rawEmail) : Promise.resolve(false),
    identitySystem && !meta.snapshotMissing && rawLogin.length > 0
      ? isLoginTakenInSnapshot(db, identitySystem.id, rawLogin)
      : Promise.resolve(false),
    identitySystem && !meta.snapshotMissing && rawEmail.length > 0
      ? isEmailTakenInSnapshot(db, identitySystem.id, rawEmail)
      : Promise.resolve(false),
  ]);

  return {
    takenInDopusk: loginInDopusk || emailInDopusk,
    takenInSnapshot: loginInSnapshot || emailInSnapshot,
    snapshotAt: meta.snapshotAt ? meta.snapshotAt.toISOString() : null,
    snapshotMissing: meta.snapshotMissing,
  };
}

export async function createOnboarding(
  db: DopuskDatabase,
  actor: Actor | null,
  input: OnboardingCreateBody,
  options: OnboardingOptions,
): Promise<RequestDetail> {
  const admin = requireAdmin(actor);

  const login = assertNoNulByte(input.login, "login").trim();
  const fullName = assertNoNulByte(input.fullName, "fullName").trim();
  const email = normalizeEmail(assertNoNulByte(input.email, "email"));
  const justification = assertNoNulByte(input.justification, "justification").trim();

  const topIssues: ValidationIssue[] = [];
  if (login.length === 0) {
    topIssues.push({ path: "login", message: "Login is required" });
  }
  if (fullName.length === 0) {
    topIssues.push({ path: "fullName", message: "Full name is required" });
  }
  if (!isEmailShape(email)) {
    topIssues.push({ path: "email", message: "Valid email is required" });
  }
  if (input.kind !== "employee" && input.kind !== "guest") {
    topIssues.push({ path: "kind", message: "Kind must be employee or guest" });
  }
  if (justification.length === 0) {
    topIssues.push({ path: "justification", message: "Justification is required" });
  }
  if (input.items.length === 0) {
    topIssues.push({ path: "items", message: "At least one item is required" });
  }
  if (topIssues.length > 0) {
    throw new AppError("validation", "Onboarding validation failed", { issues: topIssues });
  }

  return auditedTransaction(
    db,
    {
      actor: admin,
      clock: options.clock,
      correlationId: options.correlationId,
      logger: options.logger,
      secretValues: options.secretValues,
    },
    async ({ trx, audit: record, clock }) => {
      const now = clock.now();
      const settings = await getSettings(trx);

      const entitlements = new Map<string, EntitlementRow>();
      for (const entitlementId of [
        ...new Set(input.items.map((item) => String(item.entitlementId))),
      ].sort((a, b) => Number(a) - Number(b))) {
        const row = await trx
          .selectFrom("entitlement")
          .innerJoin("target_system", "target_system.id", "entitlement.system_id")
          .selectAll("entitlement")
          .select(["target_system.connector_type", "target_system.code as system_code"])
          .where("entitlement.id", "=", entitlementId)
          .forUpdate("entitlement")
          .executeTakeFirst();
        if (row) {
          entitlements.set(row.id, row);
        }
      }

      const issues: ValidationIssue[] = [];
      const prepared: Array<{
        index: number;
        entitlement: EntitlementRow;
        requestedUntil: Date | null;
        level: string | null;
      }> = [];
      const seen = new Set<string>();

      for (const [index, item] of input.items.entries()) {
        const path = `items.${index}`;
        const entitlement = entitlements.get(String(item.entitlementId));
        if (!entitlement) {
          issues.push({ path: `${path}.entitlementId`, message: "Access not found" });
          continue;
        }
        if (!entitlement.is_requestable || entitlement.retired_at !== null) {
          issues.push({ path: `${path}.entitlementId`, message: "not_requestable" });
          continue;
        }
        if (seen.has(entitlement.id)) {
          issues.push({
            path: `${path}.entitlementId`,
            message: "Access is already in the request",
          });
          continue;
        }
        seen.add(entitlement.id);
        const term = resolveOnboardingRequestedUntil(
          item,
          toTerm(entitlement, settings),
          now,
          path,
        );
        if ("issue" in term) {
          issues.push(term.issue);
          continue;
        }
        const connection = findSystemConnection(
          options.config.systems,
          entitlement.system_code,
          entitlement.connector_type,
        );
        const level = resolveRequestedLevel(entitlement, item.level, connection);
        if (level === undefined) {
          issues.push({ path: `${path}.level`, message: "level_not_allowed" });
          continue;
        }
        prepared.push({ index, entitlement, requestedUntil: term.until, level });
      }

      if (issues.length > 0) {
        throw new AppError("validation", "Onboarding validation failed", { issues });
      }

      const identitySystem = await trx
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", options.config.auth.identitySystem)
        .executeTakeFirst();

      if (await isLoginTakenInDopusk(trx, login)) {
        throw new AppError(
          "conflict",
          "Login is already taken",
          conflictDetails("login", "login_taken"),
        );
      }
      if (identitySystem && (await isLoginTakenInSnapshot(trx, identitySystem.id, login))) {
        throw new AppError(
          "conflict",
          "Login is already taken",
          conflictDetails("login", "login_taken"),
        );
      }
      if (await isEmailTakenInDopusk(trx, email)) {
        throw new AppError(
          "conflict",
          "Email is already taken",
          conflictDetails("email", "email_taken"),
        );
      }
      if (identitySystem && (await isEmailTakenInSnapshot(trx, identitySystem.id, email))) {
        throw new AppError(
          "conflict",
          "Email is already taken",
          conflictDetails("email", "email_taken"),
        );
      }

      let person: { id: string };
      try {
        person = await trx
          .insertInto("person")
          .values({
            login,
            full_name: fullName,
            email,
            kind: input.kind,
            status: "pending",
            created_at: now,
          })
          .returning("id")
          .executeTakeFirstOrThrow();
      } catch (error) {
        const constraint = uniqueConstraintName(error);
        if (constraint === "person_login_key") {
          throw new AppError(
            "conflict",
            "Login is already taken",
            conflictDetails("login", "login_taken"),
          );
        }
        if (constraint === "person_email_uq") {
          throw new AppError(
            "conflict",
            "Email is already taken",
            conflictDetails("email", "email_taken"),
          );
        }
        throw error;
      }

      const request = await trx
        .insertInto("request")
        .values({
          kind: "onboarding",
          author_id: String(admin.personId),
          beneficiary_id: person.id,
          justification,
          status: "pending",
          created_at: now,
        })
        .returningAll()
        .executeTakeFirstOrThrow();

      const insertedItems = await trx
        .insertInto("request_item")
        .values(
          prepared.map((item) => ({
            request_id: request.id,
            entitlement_id: item.entitlement.id,
            requested_until: item.requestedUntil,
            level: item.level,
          })),
        )
        .returningAll()
        .execute();

      const requester = await trx
        .selectFrom("person")
        .select(PERSON_COLUMNS)
        .where("id", "=", request.author_id)
        .executeTakeFirstOrThrow();

      const insertedByEntitlement = new Map(insertedItems.map((row) => [row.entitlement_id, row]));
      const notifiable = prepared.map((item) => ({
        id: insertedByEntitlement.get(item.entitlement.id)?.id ?? "",
        entitlementName: item.entitlement.name,
        requestedUntil: item.requestedUntil,
        stepsTotal: stepsTotalOf(item.entitlement, settings),
      }));

      await notifyOnboardingAwaitingApproval(
        trx,
        options.notify,
        { id: request.id, requesterName: requester.full_name },
        notifiable,
        clock,
      );

      const receipt = await record({
        action: AUDIT_ACTION.PERSON_ONBOARDED,
        objectType: AUDIT_OBJECT_TYPE.PERSON,
        objectId: Number(person.id),
        details: {
          requestId: Number(request.id),
          personLogin: login,
          personName: fullName,
          personKind: input.kind,
          items: notifiable.map((item) => ({
            itemId: Number(item.id),
            entitlementName: item.entitlementName,
            requestedUntil: item.requestedUntil?.toISOString() ?? null,
          })),
        },
      });

      return {
        result: await buildRequestDetail(
          trx,
          request,
          callerOf(admin),
          options.config.auth.identitySystem,
        ),
        audit: receipt,
      };
    },
  );
}

export function createOnboardingApprovalHook(options: OnboardingApprovalHookOptions) {
  return async (trx: Transaction<DB>, ctx: OnboardingApprovalHookContext): Promise<void> => {
    const person = await trx
      .selectFrom("person")
      .select(["id", "status"])
      .where("id", "=", String(ctx.beneficiaryId))
      .forUpdate()
      .executeTakeFirst();

    if (person?.status !== "pending") {
      return;
    }

    const identitySystem = await trx
      .selectFrom("target_system")
      .select("id")
      .where("code", "=", options.config.auth.identitySystem)
      .executeTakeFirst();

    if (!identitySystem) {
      throw new AppError("internal", "Identity system is not synced to target_system");
    }

    const [existingAccount, existingDoneTask] = await Promise.all([
      trx
        .selectFrom("external_account")
        .select("id")
        .where("system_id", "=", identitySystem.id)
        .where("person_id", "=", person.id)
        .executeTakeFirst(),
      trx
        .selectFrom("outbox_task")
        .select("id")
        .where("operation", "=", "ensure_account")
        .where("person_id", "=", person.id)
        .where("system_id", "=", identitySystem.id)
        .where("idempotency_key", "not like", "%:invite")
        .where("status", "=", "done")
        .limit(1)
        .executeTakeFirst(),
    ]);

    if (existingAccount || existingDoneTask) {
      return;
    }

    await options.outbox.enqueue(trx, {
      operation: "ensure_account",
      personId: person.id,
      systemId: identitySystem.id,
      requestedBy: ctx.actor.personId,
      payload: { onboardingRequestId: ctx.requestId },
    });
  };
}

export async function retryOnboardingAccount(
  db: DopuskDatabase,
  actor: Actor | null,
  requestId: number,
  options: OnboardingRetryOptions,
): Promise<TaskAccepted> {
  const admin = requireAdmin(actor);
  const reqId = normalizePositiveId(requestId, "requestId");
  const clock = options.clock ?? systemClock;
  const now = clock.now();

  return auditedTransaction(
    db,
    {
      actor: admin,
      clock,
      correlationId: options.correlationId,
      logger: options.logger,
      secretValues: options.secretValues,
    },
    async ({ trx, audit: record }) => {
      const request = await trx
        .selectFrom("request")
        .select(["id", "kind", "beneficiary_id", "status"])
        .where("id", "=", reqId)
        .forUpdate()
        .executeTakeFirst();

      if (request?.kind !== "onboarding") {
        throw new AppError("not_found", "Onboarding request not found");
      }

      const person = await trx
        .selectFrom("person")
        .select(["id", "status"])
        .where("id", "=", request.beneficiary_id)
        .forUpdate()
        .executeTakeFirst();

      if (!person) {
        throw new AppError("not_found", "Person not found");
      }
      if (person.status === "disabled") {
        throw new AppError("conflict", "Person is disabled", { reason: "person_disabled" });
      }

      const identitySystem = await trx
        .selectFrom("target_system")
        .select(["id", "code"])
        .where("code", "=", options.config.auth.identitySystem)
        .executeTakeFirst();

      if (!identitySystem) {
        throw new AppError("internal", "Identity system is not synced to target_system");
      }

      const [existingAccount, latestTask, itemRows] = await Promise.all([
        trx
          .selectFrom("external_account")
          .select("id")
          .where("system_id", "=", identitySystem.id)
          .where("person_id", "=", person.id)
          .executeTakeFirst(),
        findLatestOnboardingAccountTask(trx, person.id, identitySystem.id),
        trx
          .selectFrom("request_item")
          .select("status")
          .where("request_id", "=", request.id)
          .execute(),
      ]);

      if (existingAccount || person.status === "active") {
        throw new AppError("conflict", "Account already exists for this person", {
          reason: "account_exists",
        });
      }

      const hasApprovedItem = itemRows.some(
        (item) =>
          item.status === "approved" || item.status === "provisioned" || item.status === "failed",
      );
      if (!hasApprovedItem) {
        throw new AppError("conflict", "No onboarding item has been approved yet", {
          reason: "no_approved_item",
        });
      }

      if (
        request.status !== "failed" &&
        latestTask?.status !== "failed" &&
        latestTask?.status !== "queued"
      ) {
        throw new AppError("conflict", "Onboarding account creation has not failed", {
          reason: "account_not_failed",
        });
      }

      const task = await options.outbox.enqueue(trx, {
        operation: "ensure_account",
        personId: person.id,
        systemId: identitySystem.id,
        requestedBy: admin.personId,
        payload: { onboardingRequestId: Number(request.id) },
      });

      await trx
        .updateTable("request")
        .set({ archived_at: null })
        .where("id", "=", request.id)
        .execute();

      await deriveOnboardingRequestStatus(trx, request.id, identitySystem.code, now);

      const receipt = await record({
        action: AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP,
        objectType: AUDIT_OBJECT_TYPE.PERSON,
        objectId: Number(person.id),
        details: {
          operation: "retry_ensure_account",
          requestId: Number(request.id),
          systemCode: identitySystem.code,
          personId: Number(person.id),
          taskId: Number(task.id),
        },
      });

      return { result: { taskId: Number(task.id) }, audit: receipt };
    },
  );
}

export async function handleOnboardingEnsureAccountFailure(
  trx: Transaction<DB>,
  task: OutboxTaskFor<"ensure_account">,
  error: OutboxFailureInfo,
  deps: OnboardingAccountLifecycleDeps,
  ctx: { clock: Clock },
): Promise<void> {
  if (isResendEmailTask(task)) {
    return;
  }

  const system = await trx
    .selectFrom("target_system")
    .select(["id", "code", "name"])
    .where("id", "=", task.systemId)
    .executeTakeFirst();

  if (!system || system.code !== deps.config.auth.identitySystem) {
    return;
  }

  const newerTask = await trx
    .selectFrom("outbox_task")
    .select("id")
    .where("operation", "=", "ensure_account")
    .where("person_id", "=", task.personId)
    .where("system_id", "=", task.systemId)
    .where("idempotency_key", "not like", "%:invite")
    .where("id", ">", task.id)
    .limit(1)
    .executeTakeFirst();
  if (newerTask) {
    return;
  }

  const person = await trx
    .selectFrom("person")
    .select(["id", "login", "full_name", "status"])
    .where("id", "=", task.personId)
    .forUpdate()
    .executeTakeFirst();
  if (person?.status !== "pending") {
    return;
  }

  const existingAccount = await trx
    .selectFrom("external_account")
    .select("id")
    .where("system_id", "=", system.id)
    .where("person_id", "=", person.id)
    .executeTakeFirst();
  if (existingAccount) {
    return;
  }

  const openRequests = await trx
    .selectFrom("request")
    .select(["id", "status"])
    .where("kind", "=", "onboarding")
    .where("beneficiary_id", "=", person.id)
    .where("closed_at", "is", null)
    .forUpdate()
    .execute();

  if (openRequests.length === 0) {
    return;
  }

  const now = ctx.clock.now();
  const reasonCode = toConnectorErrorReason(error);
  const secretValues = deps.secretValues ?? [];

  for (const req of openRequests) {
    if (req.status !== "failed") {
      await trx
        .updateTable("request")
        .set({ status: "failed", closed_at: null })
        .where("id", "=", req.id)
        .execute();
    }
  }

  await notifyOnboardingAccountFailed(trx, deps.notify, {
    personId: Number(person.id),
    personName: person.full_name,
    systemName: system.name,
    occurredAt: now,
    reasonCode,
    taskId: task.id,
  });

  await audit(
    trx,
    SYSTEM_ACTOR,
    {
      action: AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP,
      objectType: AUDIT_OBJECT_TYPE.PERSON,
      objectId: Number(person.id),
      details: {
        operation: "ensure_account",
        result: "failed",
        systemCode: system.code,
        personId: Number(person.id),
        personLogin: person.login,
        requestId: Number(openRequests[0]?.id ?? 0),
        reason: reasonCode,
        taskId: Number(task.id),
      },
    },
    { clock: ctx.clock, secretValues },
  );
}

export async function handleOnboardingEnsureAccountSuccess(
  trx: Transaction<DB>,
  task: OutboxTaskFor<"ensure_account">,
  deps: Pick<OnboardingAccountLifecycleDeps, "config">,
  ctx: { clock: Clock },
): Promise<void> {
  if (isResendEmailTask(task)) {
    return;
  }

  const system = await trx
    .selectFrom("target_system")
    .select(["id", "code"])
    .where("id", "=", task.systemId)
    .executeTakeFirst();

  if (!system || system.code !== deps.config.auth.identitySystem) {
    return;
  }

  const openRequests = await trx
    .selectFrom("request")
    .select("id")
    .where("kind", "=", "onboarding")
    .where("beneficiary_id", "=", task.personId)
    .where("closed_at", "is", null)
    .forUpdate()
    .execute();

  const now = ctx.clock.now();
  for (const req of openRequests) {
    await deriveOnboardingRequestStatus(trx, req.id, system.code, now);
  }
}
