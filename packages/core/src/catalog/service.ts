import { type AppConfig, getEffectiveSystemCeiling } from "@dopusk/config";
import type { ConnectorSchemaMap } from "@dopusk/connector-kit";
import {
  type AdminEntitlementDetail,
  type AdminSettings,
  type ApprovalClass,
  type CatalogTerm,
  type CreateEntitlementBody,
  type DeleteEntitlementResponse,
  type GovernancePending,
  linkModeSchema,
  type ManagedBy,
  managedBySchema,
  type ReconcileMode,
  type RetireEntitlementResponse,
  type RevisionBody,
  type TermPolicy,
  type UpdateEntitlementBody,
} from "@dopusk/contract";
import type { DB, DopuskDatabase, Entitlement, Json, TargetSystem } from "@dopusk/db";
import { type Selectable, sql, type Transaction } from "kysely";
import type { Actor } from "../actor";
import {
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  type AuditedTransactionContext,
  type AuditedTransactionOptions,
  type AuditLogger,
  type AuditReceipt,
  auditedTransaction,
} from "../audit";
import { requireAdmin, type UserActor } from "../auth";
import type { Clock } from "../clock";
import { AppError, type ValidationIssue } from "../errors";
import { createGovernanceRequest } from "../governance/request";
import type { OutboxService } from "../outbox";
import { snapshotGroupEnforceBlock } from "../reconcile/group-membership";
import { getSettings } from "../settings";
import {
  lockSettings,
  readLeadsManagementEnabled,
  readReconcileModeRequiresApproval,
} from "../settings/read-key";
import { applyStateOf } from "./apply-state";
import { coverDetails, loadCoverageGraph } from "./coverage";
import {
  assertSnapshotRolesAllowed,
  externalObject,
  jsonEquals,
  removedRoles,
  toContractExternalRef,
  validateExternalRef,
} from "./external-ref";
import { adminLinkFields, linkForWrite } from "./links";
import { ownersByEntitlement } from "./owners";
import { recalculateRequestStatuses } from "./request-status";
import { normalizeTags } from "./tags";

export type CatalogDb = DopuskDatabase | Transaction<DB>;
type EntitlementRow = Selectable<Entitlement>;
// Lists and cards never read the favicon bytes; only the icon route selects them.
export type SystemRow = Pick<Selectable<TargetSystem>, "id" | "code" | "name" | "mark" | "icon_at">;

const SYSTEM_SUMMARY_COLUMNS = ["id", "code", "name", "mark", "icon_at"] as const;
const APPLICATION_SUMMARY_COLUMNS = ["id", "slug", "name", "mark"] as const;

export interface CatalogOptions {
  clock?: Clock;
  correlationId?: string;
  logger?: AuditLogger;
  secretValues?: readonly string[];
  config: AppConfig;
  schemas: ConnectorSchemaMap;
  outbox: OutboxService;
  notify: CatalogNotifier;
}

type CatalogNotifierEvent =
  | {
      event: "item.cancelled_retired";
      dedupeKey: string;
      recipientId: number;
      recipients: readonly number[];
      payload: { requestId: number; resource: string; retiredAt: string };
    }
  | {
      event: "extension.cancelled_retired";
      dedupeKey: string;
      recipientId: number;
      recipients: readonly number[];
      payload: { requestId: number; resource: string; retiredAt: string; expiresAt: string };
    };

type CatalogNotifier = (trx: Transaction<DB>, event: CatalogNotifierEvent) => Promise<unknown>;

const MODE_RANK: Record<ReconcileMode, number> = { off: 0, observe: 1, enforce: 2 };
const UNIQUE_CODE_CONSTRAINT = "entitlement_system_id_code_key";
const UNIQUE_OBJECT_CONSTRAINT = "entitlement_object_uq";

export function asApprovalClass(value: string): ApprovalClass {
  return value === "privileged" ? "privileged" : "standard";
}

export function asTermPolicy(value: string): TermPolicy {
  if (value === "fixed" || value === "perpetual") {
    return value;
  }
  return "class";
}

export function asReconcileMode(value: string): ReconcileMode {
  if (value === "off" || value === "enforce") {
    return value;
  }
  return "observe";
}

export function asApprovals(value: number | null): 1 | 2 | null {
  return value === 1 || value === 2 ? value : null;
}

export function resolveApprovalsRequired(
  configured: 1 | 2 | null,
  approvalClass: ApprovalClass,
  settings: AdminSettings,
): 1 | 2 {
  if (configured !== null) {
    return configured;
  }
  if (approvalClass === "privileged") {
    return settings.approvals.privilegedRequired;
  }
  return settings.approvals.standardMode === "owner_then_admin" ? 2 : 1;
}

function auditOptions(actor: UserActor, options: CatalogOptions): AuditedTransactionOptions {
  return {
    actor,
    clock: options.clock,
    correlationId: options.correlationId,
    logger: options.logger,
    secretValues: options.secretValues,
  };
}

function isUniqueViolation(error: unknown, constraint: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "23505" &&
    "constraint" in error &&
    error.constraint === constraint
  );
}

function rethrowUniqueViolation(error: unknown): never {
  if (isUniqueViolation(error, UNIQUE_OBJECT_CONSTRAINT)) {
    throw new AppError("conflict", "An entitlement for this external object already exists", {
      field: "externalRef.object",
      reason: "external_object_taken",
    });
  }
  if (isUniqueViolation(error, UNIQUE_CODE_CONSTRAINT)) {
    throw new AppError("validation", "Entitlement code already exists in this system", {
      issues: [{ path: "code", message: "Code already exists in this system" }],
    });
  }
  throw error;
}

interface TermFields {
  termPolicy: TermPolicy;
  defaultTermDays: number | null;
  maxTermDays: number | null;
}

function resolveTermFields(
  termPolicy: TermPolicy,
  defaultTermDays: number | null,
  maxTermDays: number | null,
  onlyDefaultTouched: boolean,
): TermFields {
  if (termPolicy !== "fixed") {
    return { termPolicy, defaultTermDays: null, maxTermDays: null };
  }
  const issues: ValidationIssue[] = [];
  if (defaultTermDays === null) {
    issues.push({
      path: "defaultTermDays",
      message: "Custom duration requires a default duration",
    });
  }
  if (maxTermDays === null) {
    issues.push({ path: "maxTermDays", message: "Custom duration requires a maximum duration" });
  }
  if (defaultTermDays !== null && maxTermDays !== null && defaultTermDays > maxTermDays) {
    issues.push({
      path: onlyDefaultTouched ? "defaultTermDays" : "maxTermDays",
      message: "Maximum duration cannot be smaller than default duration",
    });
  }
  if (issues.length > 0) {
    throw new AppError("validation", "Invalid duration", { issues });
  }
  return { termPolicy, defaultTermDays, maxTermDays };
}

function staleRevision(currentRevision: number): AppError {
  return new AppError("conflict", "Entitlement revision conflict", {
    reason: "stale_revision",
    currentRevision,
  });
}

async function lockEntitlement(trx: Transaction<DB>, id: number): Promise<EntitlementRow> {
  const row = await trx
    .selectFrom("entitlement")
    .selectAll()
    .where("id", "=", String(id))
    .forUpdate()
    .executeTakeFirst();
  if (!row) {
    throw new AppError("not_found", "Entitlement not found");
  }
  return row;
}

export async function loadSystem(db: CatalogDb, systemId: string): Promise<SystemRow> {
  return db
    .selectFrom("target_system")
    .select(SYSTEM_SUMMARY_COLUMNS)
    .where("id", "=", systemId)
    .executeTakeFirstOrThrow();
}

async function loadSystemByCode(trx: Transaction<DB>, code: string): Promise<SystemRow> {
  const system = await trx
    .selectFrom("target_system")
    .select(SYSTEM_SUMMARY_COLUMNS)
    .where("code", "=", code)
    .executeTakeFirst();
  if (!system) {
    throw new AppError("validation", `Unknown system "${code}"`, {
      issues: [{ path: "system", message: "Unknown system" }],
    });
  }
  return system;
}

function hasGrants(trx: Transaction<DB>, entitlementId: string): Promise<boolean> {
  return trx
    .selectFrom("access_grant")
    .select("id")
    .where("entitlement_id", "=", entitlementId)
    .limit(1)
    .executeTakeFirst()
    .then((row) => row !== undefined);
}

async function countActiveGrants(db: CatalogDb, entitlementId: string): Promise<number> {
  const row = await db
    .selectFrom("access_grant")
    .select((eb) => eb.fn.countAll<string>().as("cnt"))
    .where("entitlement_id", "=", entitlementId)
    .where("status", "=", "active")
    .executeTakeFirst();
  return Number(row?.cnt ?? 0);
}

async function countSnapshotMembers(
  trx: Transaction<DB>,
  systemId: string,
  object: string,
): Promise<number> {
  const row = await trx
    .selectFrom("external_object")
    .select((eb) => eb.fn.countAll<string>().as("cnt"))
    .where("system_id", "=", systemId)
    .where("kind", "=", "membership")
    .where("parent_external_id", "=", object)
    .executeTakeFirst();
  return Number(row?.cnt ?? 0);
}

async function enqueueApply(
  options: CatalogOptions,
  trx: Transaction<DB>,
  entitlementId: string,
  revision: number,
  requestedBy: number,
): Promise<string> {
  const task = await options.outbox.enqueue(trx, {
    operation: "apply_entitlement",
    entitlementId,
    revision,
    requestedBy,
  });
  return task.id;
}

export function capMode(mode: ReconcileMode, ceiling: ReconcileMode): ReconcileMode {
  return MODE_RANK[mode] <= MODE_RANK[ceiling] ? mode : ceiling;
}

// Retirement closes an item for requests without touching its stored flag,
// so restore re-applies it.
export function isRequestable(row: Pick<EntitlementRow, "is_requestable" | "retired_at">): boolean {
  return row.is_requestable && row.retired_at === null;
}

export function systemCeiling(systemCode: string, config: AppConfig): ReconcileMode {
  const configured = config.systems.find((entry) => entry.code === systemCode);
  return getEffectiveSystemCeiling(
    configured?.reconcileCeiling ?? "observe",
    config.reconcileCeiling,
  );
}

export function toTerm(
  row: Pick<
    EntitlementRow,
    "term_policy" | "default_term_days" | "max_term_days" | "approval_class"
  >,
  settings: AdminSettings,
): CatalogTerm {
  if (row.term_policy === "perpetual") {
    return { perpetual: true };
  }
  if (row.term_policy === "fixed") {
    if (row.default_term_days === null || row.max_term_days === null) {
      return { perpetual: false };
    }
    return { perpetual: false, defaultDays: row.default_term_days, maxDays: row.max_term_days };
  }
  const cls = settings.terms[asApprovalClass(row.approval_class)];
  return {
    perpetual: cls.perpetualDefault,
    ...(cls.defaultDays !== undefined ? { defaultDays: cls.defaultDays } : {}),
    ...(cls.maxDays !== undefined ? { maxDays: cls.maxDays } : {}),
  };
}

function auditSnapshot(row: EntitlementRow, systemCode: string): Record<string, unknown> {
  return {
    system: systemCode,
    code: row.code,
    name: row.name,
    description: row.description,
    details: row.details,
    tags: row.tags,
    linkMode: row.link_mode,
    link: row.link,
    externalRef: toContractExternalRef(row.external_ref),
    approvalClass: asApprovalClass(row.approval_class),
    termPolicy: asTermPolicy(row.term_policy),
    defaultTermDays: row.default_term_days,
    maxTermDays: row.max_term_days,
    approvalsRequired: row.approvals_required,
    isRequestable: row.is_requestable,
    managedBy: row.managed_by,
    reconcileMode: asReconcileMode(row.reconcile_mode),
    retiredAt: row.retired_at === null ? null : row.retired_at.toISOString(),
  };
}

export async function loadDetail(
  db: CatalogDb,
  row: EntitlementRow,
  system: SystemRow,
  options: Pick<CatalogOptions, "config">,
): Promise<AdminEntitlementDetail> {
  const object = externalObject(row.external_ref);
  const [
    settings,
    owners,
    activeGrants,
    pendingItems,
    latestTask,
    coverage,
    snapshot,
    application,
  ] = await Promise.all([
    getSettings(db),
    ownersByEntitlement(db, [row]).then((owners) => owners.get(row.id) ?? []),
    countActiveGrants(db, row.id),
    db
      .selectFrom("request_item")
      .select((eb) => eb.fn.countAll<string>().as("cnt"))
      .where("entitlement_id", "=", row.id)
      .where("status", "=", "pending")
      .executeTakeFirst(),
    db
      .selectFrom("outbox_task")
      .select(["status", "last_error", "result"])
      .where("entitlement_id", "=", row.id)
      .where("operation", "=", "apply_entitlement")
      .orderBy("id", "desc")
      .limit(1)
      .executeTakeFirst(),
    loadCoverageGraph(db, [row.system_id], options.config.systems),
    object === null
      ? undefined
      : db
          .selectFrom("external_object")
          .select("attrs")
          .where("system_id", "=", row.system_id)
          .where("kind", "=", "group")
          .where("parent_external_id", "=", "")
          .where("external_id", "=", object)
          .executeTakeFirst(),
    row.application_id === null
      ? undefined
      : db
          .selectFrom("application")
          .select(APPLICATION_SUMMARY_COLUMNS)
          .where("id", "=", row.application_id)
          .executeTakeFirst(),
  ]);

  const ceiling = systemCeiling(system.code, options.config);
  const reconcileMode = asReconcileMode(row.reconcile_mode);
  const approvalClass = asApprovalClass(row.approval_class);
  const externalRef = toContractExternalRef(row.external_ref);
  const configuredApprovals = asApprovals(row.approvals_required);

  return {
    id: Number(row.id),
    system: {
      code: system.code,
      name: system.name,
      mark: system.mark,
      ...(system.icon_at !== null ? { iconAt: system.icon_at.toISOString() } : {}),
    },
    ...(application
      ? {
          application: {
            id: application.id,
            slug: application.slug,
            name: application.name,
            mark: application.mark,
          },
        }
      : {}),
    code: row.code,
    name: row.name,
    ...(row.description !== null ? { description: row.description } : {}),
    ...(row.details !== null ? { details: row.details } : {}),
    tags: row.tags,
    ...adminLinkFields(row, snapshot?.attrs),
    externalObject: object ?? "",
    externalRef: externalRef ?? { object: object ?? "" },
    owners,
    term: toTerm(row, settings),
    termPolicy: asTermPolicy(row.term_policy),
    ...(row.default_term_days !== null ? { defaultTermDays: row.default_term_days } : {}),
    ...(row.max_term_days !== null ? { maxTermDays: row.max_term_days } : {}),
    approvalClass,
    approvalsRequired: resolveApprovalsRequired(configuredApprovals, approvalClass, settings),
    ...(configuredApprovals !== null ? { configuredApprovalsRequired: configuredApprovals } : {}),
    isRequestable: isRequestable(row),
    draft: !row.is_requestable && row.reconcile_mode === "off",
    managedBy: managedBySchema.parse(row.managed_by),
    reconcileMode,
    effectiveMode: capMode(reconcileMode, ceiling),
    ceiling,
    ...applyStateOf(latestTask),
    revision: row.revision,
    retired: row.retired_at !== null,
    ...(row.retired_at !== null ? { retiredAt: row.retired_at.toISOString() } : {}),
    activeGrantsCount: activeGrants,
    pendingItemsCount: Number(pendingItems?.cnt ?? 0),
    covers: coverDetails(coverage, row.id),
    nameParts: coverage.nameParts.get(row.id),
  };
}

function assertManagementMode(managedBy: ManagedBy, reconcileMode: ReconcileMode): void {
  if (managedBy === "leads" && reconcileMode === "enforce") {
    throw new AppError("conflict", "Access managed by leads cannot use enforce mode", {
      reason: "managed_by_leads",
    });
  }
}

async function assertLeadsManagementEnabled(trx: Transaction<DB>): Promise<void> {
  await lockSettings(trx);
  if (!(await readLeadsManagementEnabled(trx))) {
    throw new AppError("conflict", "Leads management is disabled", {
      reason: "leads_management_disabled",
    });
  }
}

async function assertEnforceAllowed(
  trx: Transaction<DB>,
  system: SystemRow,
  ref: Json,
  schemas: ConnectorSchemaMap,
): Promise<void> {
  const schema = Object.hasOwn(schemas, system.code) ? schemas[system.code] : undefined;
  const reason = await snapshotGroupEnforceBlock(trx, schema, system.id, ref);
  if (reason) {
    throw new AppError("conflict", "Group membership does not allow enforce mode", { reason });
  }
}

export async function createEntitlement(
  db: DopuskDatabase,
  actor: Actor | null,
  input: CreateEntitlementBody,
  options: CatalogOptions,
): Promise<AdminEntitlementDetail> {
  const admin = requireAdmin(actor);
  return auditedTransaction(db, auditOptions(admin, options), async ({ trx, audit: record }) => {
    const system = await loadSystemByCode(trx, input.system);
    const managedBy = input.managedBy ?? "dopusk";
    if (managedBy === "leads") await assertLeadsManagementEnabled(trx);
    assertManagementMode(managedBy, input.reconcileMode);
    const externalRef = validateExternalRef(options.schemas, system.code, input.externalRef);
    await assertSnapshotRolesAllowed(trx, system.id, externalRef);
    if (input.reconcileMode === "enforce") {
      await assertEnforceAllowed(trx, system, externalRef, options.schemas);
    }
    const term = resolveTermFields(
      input.termPolicy,
      input.defaultTermDays ?? null,
      input.maxTermDays ?? null,
      input.defaultTermDays !== undefined && input.maxTermDays === undefined,
    );
    const link = linkForWrite(input.linkMode ?? "auto", input.link ?? null);

    let inserted: EntitlementRow;
    try {
      inserted = await trx
        .insertInto("entitlement")
        .values({
          system_id: system.id,
          code: input.code,
          name: input.name,
          description: input.description ?? null,
          details: input.details ?? null,
          tags: normalizeTags(input.tags ?? [], "tags"),
          ...link,
          external_ref: externalRef,
          approval_class: input.approvalClass,
          term_policy: term.termPolicy,
          default_term_days: term.defaultTermDays,
          max_term_days: term.maxTermDays,
          approvals_required: input.approvalsRequired ?? null,
          is_requestable: input.isRequestable,
          managed_by: managedBy,
          reconcile_mode: input.reconcileMode,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    } catch (error) {
      rethrowUniqueViolation(error);
    }

    const taskId = await enqueueApply(options, trx, inserted.id, inserted.revision, admin.personId);
    const detail = await loadDetail(trx, inserted, system, options);
    const receipt = await record({
      action: AUDIT_ACTION.CATALOG_CHANGED,
      objectType: AUDIT_OBJECT_TYPE.ENTITLEMENT,
      objectId: Number(inserted.id),
      details: {
        revision: inserted.revision,
        before: null,
        after: auditSnapshot(inserted, system.code),
        taskId,
      },
    });
    return { result: detail, audit: receipt };
  });
}

export async function updateEntitlement(
  db: DopuskDatabase,
  actor: Actor | null,
  id: number,
  input: UpdateEntitlementBody,
  options: CatalogOptions,
): Promise<AdminEntitlementDetail | GovernancePending> {
  const admin = requireAdmin(actor);
  return auditedTransaction(db, auditOptions(admin, options), (ctx) =>
    updateEntitlementInTransaction(ctx, admin, id, input, options, false),
  );
}

export async function updateEntitlementInTransaction(
  ctx: AuditedTransactionContext,
  admin: UserActor,
  id: number,
  input: UpdateEntitlementBody,
  options: CatalogOptions,
  approved: boolean,
): Promise<{ result: AdminEntitlementDetail | GovernancePending; audit: AuditReceipt }> {
  const { trx, audit: record } = ctx;
  await lockSettings(trx);
  const current = await lockEntitlement(trx, id);
  if (input.revision !== current.revision) {
    throw staleRevision(current.revision);
  }
  const managedBy = input.managedBy ?? managedBySchema.parse(current.managed_by);
  const reconcileMode = input.reconcileMode ?? asReconcileMode(current.reconcile_mode);
  const system = await loadSystem(trx, current.system_id);

  let externalRef: Json = current.external_ref;
  let refChanged = false;
  let affected: number | undefined;
  if (input.externalRef !== undefined) {
    const validated = validateExternalRef(options.schemas, system.code, input.externalRef);
    refChanged = !jsonEquals(validated, current.external_ref);
    externalRef = validated;
  }

  const term = resolveTermFields(
    input.termPolicy ?? asTermPolicy(current.term_policy),
    input.defaultTermDays === undefined ? current.default_term_days : input.defaultTermDays,
    input.maxTermDays === undefined ? current.max_term_days : input.maxTermDays,
    input.defaultTermDays !== undefined && input.maxTermDays === undefined,
  );
  const link = linkForWrite(
    input.linkMode ?? linkModeSchema.parse(current.link_mode),
    input.link === undefined ? current.link : input.link,
  );

  const otherValues = {
    name: input.name ?? current.name,
    description: input.description === undefined ? current.description : input.description,
    details: input.details === undefined ? current.details : input.details,
    tags: input.tags === undefined ? current.tags : normalizeTags(input.tags, "tags"),
    ...link,
    external_ref: externalRef,
    approval_class: input.approvalClass ?? current.approval_class,
    term_policy: term.termPolicy,
    default_term_days: term.defaultTermDays,
    max_term_days: term.maxTermDays,
    approvals_required:
      input.approvalsRequired === undefined ? current.approvals_required : input.approvalsRequired,
    is_requestable:
      current.retired_at !== null
        ? current.is_requestable
        : (input.isRequestable ?? current.is_requestable),
    managed_by: managedBy,
  };

  if (
    !approved &&
    input.reconcileMode !== undefined &&
    reconcileMode !== asReconcileMode(current.reconcile_mode) &&
    (await readReconcileModeRequiresApproval(trx))
  ) {
    if (
      Object.entries(otherValues).some(
        ([key, value]) => !jsonEquals(value, current[key as keyof EntitlementRow]),
      )
    ) {
      throw new AppError(
        "conflict",
        "Submit the mode change for approval before saving other changes",
        { reason: "governance_separate_change" },
      );
    }
    assertManagementMode(managedBy, reconcileMode);
    if (input.managedBy === "leads") await assertLeadsManagementEnabled(trx);
    if (input.externalRef !== undefined)
      await assertSnapshotRolesAllowed(trx, system.id, externalRef);
    if (reconcileMode === "enforce")
      await assertEnforceAllowed(trx, system, externalRef, options.schemas);
    return createGovernanceRequest(ctx, admin, {
      kind: "reconcile_mode",
      entitlementId: current.id,
      previousMode: asReconcileMode(current.reconcile_mode),
      targetMode: reconcileMode,
      expectedRevision: current.revision,
      payload: {
        input: { revision: current.revision, reconcileMode },
        systemId: current.system_id,
        externalRef: current.external_ref,
      },
      summary: {
        code: current.code,
        name: current.name,
        system: system.code,
        externalRef: current.external_ref,
      },
    });
  }

  if (input.managedBy === "leads") await assertLeadsManagementEnabled(trx);
  assertManagementMode(managedBy, reconcileMode);
  if (input.externalRef !== undefined) {
    await assertSnapshotRolesAllowed(trx, system.id, externalRef);
    const currentObject = externalObject(current.external_ref);
    const nextObject = externalObject(externalRef);
    if (nextObject !== currentObject && (await hasGrants(trx, current.id))) {
      throw new AppError("conflict", "External object is immutable once grants exist", {
        field: "externalRef.object",
        reason: "external_object_locked",
      });
    }
    if (
      refChanged &&
      (await countActiveGrants(trx, current.id)) > 0 &&
      removedRoles(current.external_ref, externalRef)
    ) {
      affected = await countSnapshotMembers(
        trx,
        system.id,
        currentObject ?? nextObject ?? input.externalRef.object,
      );
      if (input.confirm !== true)
        throw new AppError(
          "conflict",
          "Confirm removing group roles of an entitlement with active grants",
          { affected, reason: "confirmation_required" },
        );
    }
  }
  if (reconcileMode === "enforce" && (input.reconcileMode !== undefined || refChanged)) {
    await assertEnforceAllowed(trx, system, externalRef, options.schemas);
  }

  let updated: EntitlementRow;
  try {
    updated = await trx
      .updateTable("entitlement")
      .set({
        ...otherValues,
        reconcile_mode: reconcileMode,
        revision: current.revision + 1,
      })
      .where("id", "=", current.id)
      .returningAll()
      .executeTakeFirstOrThrow();
  } catch (error) {
    rethrowUniqueViolation(error);
  }

  let taskId: string | undefined;
  if (refChanged) {
    taskId = await enqueueApply(options, trx, updated.id, updated.revision, admin.personId);
  }
  const detail = await loadDetail(trx, updated, system, options);
  const receipt = await record({
    action: AUDIT_ACTION.CATALOG_CHANGED,
    objectType: AUDIT_OBJECT_TYPE.ENTITLEMENT,
    objectId: Number(updated.id),
    details: {
      revision: updated.revision,
      before: auditSnapshot(current, system.code),
      after: auditSnapshot(updated, system.code),
      ...(affected !== undefined ? { affected } : {}),
      ...(taskId !== undefined ? { taskId } : {}),
    },
  });
  return { result: detail, audit: receipt };
}

async function notifyCancelledItems(
  options: CatalogOptions,
  trx: Transaction<DB>,
  items: ReadonlyArray<{ id: string; request_id: string; kind: string; grant_id: string | null }>,
  resource: string,
  retiredAt: Date,
): Promise<void> {
  const retiredAtIso = retiredAt.toISOString();
  for (const item of items) {
    const request = await trx
      .selectFrom("request")
      .select("author_id")
      .where("id", "=", item.request_id)
      .executeTakeFirst();
    if (!request) {
      continue;
    }
    const recipientId = Number(request.author_id);
    const base = { requestId: Number(item.request_id), resource, retiredAt: retiredAtIso };
    if (item.kind !== "extension") {
      await options.notify(trx, {
        event: "item.cancelled_retired",
        dedupeKey: `item.cancelled_retired:${item.id}`,
        recipientId,
        recipients: [recipientId],
        payload: base,
      });
      continue;
    }
    const grant =
      item.grant_id === null
        ? undefined
        : await trx
            .selectFrom("access_grant")
            .select("expires_at")
            .where("id", "=", item.grant_id)
            .executeTakeFirst();
    if (grant?.expires_at) {
      await options.notify(trx, {
        event: "extension.cancelled_retired",
        dedupeKey: `extension.cancelled_retired:${item.id}`,
        recipientId,
        recipients: [recipientId],
        payload: { ...base, expiresAt: grant.expires_at.toISOString() },
      });
    }
  }
}

export async function retireEntitlement(
  db: DopuskDatabase,
  actor: Actor | null,
  id: number,
  input: RevisionBody,
  options: CatalogOptions,
): Promise<RetireEntitlementResponse> {
  const admin = requireAdmin(actor);
  return auditedTransaction(
    db,
    auditOptions(admin, options),
    async ({ trx, audit: record, clock }) => {
      const now = clock.now();
      const current = await lockEntitlement(trx, id);
      if (input.revision !== current.revision) {
        throw staleRevision(current.revision);
      }
      if (current.retired_at !== null) {
        throw new AppError("conflict", "Entitlement is already retired", {
          reason: "already_retired",
        });
      }
      const system = await loadSystem(trx, current.system_id);

      const updated = await trx
        .updateTable("entitlement")
        .set({ retired_at: now, revision: current.revision + 1 })
        .where("id", "=", current.id)
        .returningAll()
        .executeTakeFirstOrThrow();

      // Requests before their items, the order a decision takes them in.
      await trx
        .selectFrom("request")
        .select("request.id")
        .where((eb) =>
          eb.exists(
            eb
              .selectFrom("request_item")
              .select("request_item.id")
              .whereRef("request_item.request_id", "=", "request.id")
              .where("request_item.entitlement_id", "=", current.id)
              .where("request_item.status", "=", "pending"),
          ),
        )
        .orderBy("request.id")
        .forUpdate()
        .execute();
      const cancelled = await trx
        .updateTable("request_item")
        .set({ status: "cancelled", cancel_reason: "retired" })
        .where("entitlement_id", "=", current.id)
        .where("status", "=", "pending")
        .returning(["id", "request_id", "kind", "grant_id"])
        .execute();
      // An access package request without one of its items closes as a whole.
      const closed =
        cancelled.length === 0
          ? []
          : await trx
              .updateTable("request_item")
              .set({ status: "cancelled", cancel_reason: "bundle_closed" })
              .where("status", "=", "pending")
              .where("request_id", "in", (eb) =>
                eb
                  .selectFrom("request")
                  .select("request.id")
                  .where(
                    "request.id",
                    "in",
                    cancelled.map((item) => item.request_id),
                  )
                  .where("request.bundle_id", "is not", null),
              )
              .returning("id")
              .execute();
      await recalculateRequestStatuses(
        trx,
        cancelled.map((item) => item.request_id),
        now,
      );
      await notifyCancelledItems(options, trx, cancelled, updated.name, now);
      const cancelledItems = cancelled.length + closed.length;

      const detail = await loadDetail(trx, updated, system, options);
      const receipt = await record({
        action: AUDIT_ACTION.CATALOG_CHANGED,
        objectType: AUDIT_OBJECT_TYPE.ENTITLEMENT,
        objectId: Number(updated.id),
        details: {
          revision: updated.revision,
          reason: "retired",
          before: auditSnapshot(current, system.code),
          after: auditSnapshot(updated, system.code),
          cancelledItems,
        },
      });
      return { result: { ...detail, cancelledItems }, audit: receipt };
    },
  );
}

export async function restoreEntitlement(
  db: DopuskDatabase,
  actor: Actor | null,
  id: number,
  input: RevisionBody,
  options: CatalogOptions,
): Promise<AdminEntitlementDetail> {
  const admin = requireAdmin(actor);
  return auditedTransaction(db, auditOptions(admin, options), async ({ trx, audit: record }) => {
    const current = await lockEntitlement(trx, id);
    if (input.revision !== current.revision) {
      throw staleRevision(current.revision);
    }
    if (current.retired_at === null) {
      throw new AppError("conflict", "Entitlement is not retired", { reason: "not_retired" });
    }
    const system = await loadSystem(trx, current.system_id);

    const updated = await trx
      .updateTable("entitlement")
      .set({ retired_at: null, revision: current.revision + 1 })
      .where("id", "=", current.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    const detail = await loadDetail(trx, updated, system, options);
    const receipt = await record({
      action: AUDIT_ACTION.CATALOG_CHANGED,
      objectType: AUDIT_OBJECT_TYPE.ENTITLEMENT,
      objectId: Number(updated.id),
      details: {
        revision: updated.revision,
        before: auditSnapshot(current, system.code),
        after: auditSnapshot(updated, system.code),
      },
    });
    return { result: detail, audit: receipt };
  });
}

export async function deleteEntitlement(
  db: DopuskDatabase,
  actor: Actor | null,
  id: number,
  options: CatalogOptions,
): Promise<DeleteEntitlementResponse> {
  const admin = requireAdmin(actor);
  return auditedTransaction(db, auditOptions(admin, options), async ({ trx, audit: record }) => {
    await lockSettings(trx);
    const current = await lockEntitlement(trx, id);
    const system = await loadSystem(trx, current.system_id);

    const [grant, requestItem, drift] = await Promise.all([
      trx
        .selectFrom("access_grant")
        .select("id")
        .where("entitlement_id", "=", current.id)
        .limit(1)
        .executeTakeFirst(),
      trx
        .selectFrom("request_item")
        .select("id")
        .where("entitlement_id", "=", current.id)
        .limit(1)
        .executeTakeFirst(),
      trx
        .selectFrom("drift_event")
        .select("id")
        .where("entitlement_id", "=", current.id)
        .where("kind", "!=", "object")
        .limit(1)
        .executeTakeFirst(),
    ]);
    if (grant || requestItem || drift) {
      throw new AppError("conflict", "Entitlement has grants, requests or drift events", {
        reason: "has_history",
      });
    }
    const bundleItem = await trx
      .selectFrom("access_bundle_item")
      .select("bundle_id")
      .where("entitlement_id", "=", current.id)
      .limit(1)
      .executeTakeFirst();
    if (bundleItem) {
      throw new AppError("conflict", "Entitlement is part of an access package", {
        reason: "entitlement_in_bundle",
      });
    }

    const pending = await trx
      .selectFrom("governance_request")
      .select("id")
      .where("status", "=", "pending")
      .where((eb) =>
        eb.or([
          eb("entitlement_id", "=", current.id),
          sql<boolean>`kind = 'member_import' AND payload->'entitlementIds' @> ${JSON.stringify([Number(current.id)])}::jsonb`,
        ]),
      )
      .limit(1)
      .executeTakeFirst();
    if (pending) {
      throw new AppError("conflict", "Entitlement has a pending governance request", {
        reason: "governance_pending",
      });
    }
    await trx.deleteFrom("governance_request").where("entitlement_id", "=", current.id).execute();

    const tasks = await trx
      .selectFrom("outbox_task")
      .select("id")
      .where("entitlement_id", "=", current.id)
      .forUpdate()
      .execute();
    if (tasks.length > 0) {
      const running = await sql<{ task_id: string }>`
        SELECT data->>'taskId' AS task_id
        FROM pgboss.job
        WHERE state = 'active' AND data->>'taskId' = ANY(${tasks.map((task) => task.id)}::text[])
      `.execute(trx);
      if (running.rows.length > 0) {
        throw new AppError("conflict", "Entitlement has a running apply task", {
          reason: "apply_running",
        });
      }
      await trx.deleteFrom("outbox_task").where("entitlement_id", "=", current.id).execute();
    }

    await trx
      .deleteFrom("drift_event")
      .where("entitlement_id", "=", current.id)
      .where("kind", "=", "object")
      .execute();
    await trx.deleteFrom("entitlement").where("id", "=", current.id).execute();
    const receipt = await record({
      action: AUDIT_ACTION.CATALOG_CHANGED,
      objectType: AUDIT_OBJECT_TYPE.ENTITLEMENT,
      objectId: Number(current.id),
      details: {
        revision: current.revision,
        before: auditSnapshot(current, system.code),
        after: null,
        removedTasks: tasks.map((task) => Number(task.id)),
      },
    });
    return { result: { deleted: true, id: Number(current.id) }, audit: receipt };
  });
}

export async function retryEntitlementApply(
  db: DopuskDatabase,
  actor: Actor | null,
  id: number,
  options: CatalogOptions,
): Promise<number> {
  const admin = requireAdmin(actor);
  return db.transaction().execute(async (trx) => {
    const row = await trx
      .selectFrom("entitlement")
      .select(["id", "revision"])
      .where("id", "=", String(id))
      .executeTakeFirst();
    if (!row) {
      throw new AppError("not_found", "Entitlement not found");
    }
    return Number(await enqueueApply(options, trx, row.id, row.revision, admin.personId));
  });
}
