import { type SystemConfig, systemClock } from "@dopusk/config";
import type {
  AdminSettings,
  ApprovalQueueItem,
  ApprovalsDecidedResponse,
  ApprovalsListResponse,
  CancelReason,
  DecidedApprovalItem,
  ItemDecisionBody,
  ItemDecisionResponse,
  ListQuery,
  RequestKind,
} from "@dopusk/contract";
import { DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT, requestItemKindSchema } from "@dopusk/contract";
import type { DB, DopuskDatabase, Entitlement, RequestItem } from "@dopusk/db";
import { type Selectable, sql, type Transaction } from "kysely";
import type { Actor } from "../actor";
import {
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  type AuditedTransactionContext,
  type AuditLogger,
  type AuditReceipt,
  audit,
  auditedTransaction,
} from "../audit";
import type { UserActor } from "../auth";
import { decideBundleRequest } from "../bundles/approval";
import { recalculateRequestStatuses } from "../catalog/request-status";
import { asApprovalClass, asApprovals } from "../catalog/service";
import type { Clock } from "../clock";
import { AppError } from "../errors";
import { lockPersonSystemAccess } from "../external-accounts/snapshot-presence";
import { enqueueLevelChange } from "../grants/change";
import { insertDirectSource, releaseSources } from "../grants/sources";
import type { OutboxService } from "../outbox";
import {
  type Caller,
  callerOf,
  lockRequestRow,
  PERSON_COLUMNS,
  type PersonSummaryRow,
  type RequestPrincipal,
  type RequestRow,
  requireRequestPrincipal,
  toCaller,
  toPersonSummary,
} from "../requests/common";
import type { RequestNotifier } from "../requests/notifications";
import { assertCanReadRequest, buildRequestDetail, stepsTotalOf } from "../requests/read";
import { getSettings } from "../settings";
import {
  type ApprovalNotifier,
  notifyItemApproved,
  notifyItemRejected,
  notifyStep2AwaitingApproval,
} from "./notifications";
import { canOpenCard } from "./person-links";
import {
  type ApprovalDb,
  approversOf,
  type ItemApprovers,
  loadActiveAdmins,
  loadActiveOwnersByEntitlement,
  loadBundleItemContexts,
  type PriorApprovalRecord,
  resolveItemStepPool,
} from "./pool";

export interface ApprovalReadOptions {
  clock?: Clock;
}

export interface OnboardingApprovalHookContext {
  requestId: number;
  itemId: number;
  beneficiaryId: number;
  grantId: number;
  entitlementId: number;
  actor: UserActor;
  now: Date;
}

interface ExtensionApprovalHookContext {
  requestId: number;
  itemId: number;
  grantId: number;
  beneficiaryId: number;
  entitlementId: number;
  requestedUntil: Date | null;
  step: 1 | 2;
  stepsTotal: 1 | 2;
  comment?: string;
  actor: RequestPrincipal;
  now: Date;
  clock: Clock;
}

export interface ApprovalDecisionOptions {
  clock?: Clock;
  correlationId?: string;
  logger?: AuditLogger;
  secretValues?: readonly string[];
  outbox: OutboxService;
  notify: ApprovalNotifier;
  // Connections of the systems, for the levels of the grants an access package request activates.
  systems?: readonly SystemConfig[];
  onOnboardingFirstItemApproved?: (
    trx: Transaction<DB>,
    ctx: OnboardingApprovalHookContext,
  ) => Promise<void>;
}

// Runs on every approving step of an extension item. A null result on an earlier step
// allows approval to continue.
export type ExtensionApprovalHook = (
  trx: Transaction<DB>,
  ctx: ExtensionApprovalHookContext,
  audit: (input: {
    action: (typeof AUDIT_ACTION)[keyof typeof AUDIT_ACTION];
    objectType: (typeof AUDIT_OBJECT_TYPE)[keyof typeof AUDIT_OBJECT_TYPE];
    objectId?: number;
    details?: Record<string, unknown>;
  }) => Promise<AuditReceipt>,
) => Promise<AuditReceipt | null>;

const APPROVAL_STEP_UNIQUE_CONSTRAINT = "approval_request_item_id_step_key";
const MIN_REJECTION_COMMENT_LENGTH = 10;

function pageLimit(limit: number | undefined): number {
  return Math.min(Math.max(1, limit ?? DEFAULT_LIST_LIMIT), MAX_LIST_LIMIT);
}

function invalidCursor(): AppError {
  return new AppError("validation", "Invalid pagination cursor", {
    issues: [{ path: "cursor", message: "Invalid pagination cursor" }],
  });
}

interface PendingCursor {
  createdAt: Date;
  itemId: string;
}

function encodePendingCursor(cursor: PendingCursor): string {
  return Buffer.from(
    JSON.stringify({ createdAt: cursor.createdAt.toISOString(), itemId: cursor.itemId }),
    "utf8",
  ).toString("base64url");
}

function decodePendingCursor(raw: string): PendingCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw invalidCursor();
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("createdAt" in parsed) ||
    !("itemId" in parsed) ||
    typeof parsed.createdAt !== "string" ||
    typeof parsed.itemId !== "string" ||
    !/^[1-9]\d{0,17}$/.test(parsed.itemId)
  ) {
    throw invalidCursor();
  }
  const createdAt = new Date(parsed.createdAt);
  if (Number.isNaN(createdAt.getTime())) {
    throw invalidCursor();
  }
  return { createdAt, itemId: parsed.itemId };
}

interface DecidedCursor {
  decidedAt: Date;
  approvalId: string;
}

function encodeDecidedCursor(cursor: DecidedCursor): string {
  return Buffer.from(
    JSON.stringify({ decidedAt: cursor.decidedAt.toISOString(), approvalId: cursor.approvalId }),
    "utf8",
  ).toString("base64url");
}

function decodeDecidedCursor(raw: string): DecidedCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw invalidCursor();
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("decidedAt" in parsed) ||
    !("approvalId" in parsed) ||
    typeof parsed.decidedAt !== "string" ||
    typeof parsed.approvalId !== "string" ||
    !/^[1-9]\d{0,17}$/.test(parsed.approvalId)
  ) {
    throw invalidCursor();
  }
  const decidedAt = new Date(parsed.decidedAt);
  if (Number.isNaN(decidedAt.getTime())) {
    throw invalidCursor();
  }
  return { decidedAt, approvalId: parsed.approvalId };
}

async function assertOwnerOrAdmin(db: ApprovalDb, caller: Caller): Promise<void> {
  if (caller.isAdmin) {
    return;
  }
  const pid = String(caller.personId);
  const [own, inherited] = await Promise.all([
    db
      .selectFrom("entitlement_owner")
      .select("person_id")
      .where("person_id", "=", pid)
      .limit(1)
      .executeTakeFirst(),
    db
      .selectFrom("system_owner")
      .select("person_id")
      .where("person_id", "=", pid)
      .limit(1)
      .executeTakeFirst(),
  ]);
  if (!own && !inherited) {
    throw new AppError("forbidden", "Owner or admin access required", {
      reason: "owner_or_admin_required",
    });
  }
}

async function toQueueItem(
  row: {
    item_id: string;
    request_id: string;
    request_kind: string;
    request_created_at: Date;
    justification: string;
    author_id: string;
    beneficiary_id: string;
    kind: string;
    grant_id: string | null;
    requested_until: Date | null;
    level: string | null;
    current_level: string | null;
    entitlement_id: string;
    entitlement_code: string;
    entitlement_name: string;
    approval_class: string;
    system_code: string;
    system_name: string;
    system_mark: number;
    system_icon_at: Date | null;
    bundle_id: string | null;
    bundle_code: string | null;
    bundle_name: string | null;
  },
  author: PersonSummaryRow,
  beneficiary: PersonSummaryRow & { owner_id?: string | null },
  step: 1 | 2,
  stepsTotal: 1 | 2,
  caller: Caller,
  settings: AdminSettings,
  hasApprovalStep: boolean,
): Promise<ApprovalQueueItem> {
  const pid = String(caller.personId);
  const hasCardLink = await canOpenCard(settings, caller, row, () => hasApprovalStep);
  return {
    itemId: Number(row.item_id),
    requestId: Number(row.request_id),
    requestKind: row.request_kind as RequestKind,
    requestCreatedAt: row.request_created_at.toISOString(),
    justification: row.justification,
    author: { ...toPersonSummary(author), canOpenCard: hasCardLink },
    beneficiary: { ...toPersonSummary(beneficiary), canOpenCard: hasCardLink },
    entitlement: {
      id: Number(row.entitlement_id),
      code: row.entitlement_code,
      name: row.entitlement_name,
      system: {
        code: row.system_code,
        name: row.system_name,
        mark: row.system_mark,
        ...(row.system_icon_at !== null ? { iconAt: row.system_icon_at.toISOString() } : {}),
      },
      approvalClass: asApprovalClass(row.approval_class),
    },
    kind: requestItemKindSchema.parse(row.kind),
    ...(row.kind === "level" && row.current_level !== null
      ? { currentLevel: row.current_level }
      : {}),
    ...(row.grant_id !== null ? { grantId: Number(row.grant_id) } : {}),
    ...(row.requested_until !== null ? { requestedUntil: row.requested_until.toISOString() } : {}),
    ...(row.level !== null ? { level: row.level } : {}),
    step,
    stepsTotal,
    isOwn: row.author_id === pid || row.beneficiary_id === pid || beneficiary.owner_id === pid,
    ...(row.bundle_id !== null && row.bundle_code !== null && row.bundle_name !== null
      ? { bundle: { id: Number(row.bundle_id), code: row.bundle_code, name: row.bundle_name } }
      : {}),
  };
}

export async function listPendingApprovals(
  db: ApprovalDb,
  actor: Actor | null,
  query: ListQuery = {},
  options: ApprovalReadOptions = {},
): Promise<ApprovalsListResponse> {
  const caller = callerOf(actor);
  await assertOwnerOrAdmin(db, caller);

  const limit = pageLimit(query.limit);
  const cursor = query.cursor !== undefined ? decodePendingCursor(query.cursor) : undefined;
  const now = (options.clock ?? systemClock).now();

  const rows = await db
    .selectFrom("request_item")
    .innerJoin("request", "request.id", "request_item.request_id")
    .leftJoin("access_grant", "access_grant.id", "request_item.grant_id")
    .leftJoin("access_bundle", "access_bundle.id", "request.bundle_id")
    .innerJoin("entitlement", "entitlement.id", "request_item.entitlement_id")
    .innerJoin("target_system", "target_system.id", "entitlement.system_id")
    .select((eb) => [
      eb.ref("request_item.id").as("item_id"),
      "request_item.request_id",
      "request_item.entitlement_id",
      "request_item.kind",
      "request_item.grant_id",
      "request_item.requested_until",
      "request_item.level",
      "request_item.peer_approval",
      "access_grant.level as current_level",
      "request_item.status",
      eb.ref("request.kind").as("request_kind"),
      eb.ref("request.created_at").as("request_created_at"),
      "request.justification",
      "request.author_id",
      "request.beneficiary_id",
      "entitlement.system_id",
      eb.ref("entitlement.code").as("entitlement_code"),
      eb.ref("entitlement.name").as("entitlement_name"),
      "entitlement.approval_class",
      "entitlement.approvals_required",
      eb.ref("target_system.code").as("system_code"),
      eb.ref("target_system.name").as("system_name"),
      eb.ref("target_system.mark").as("system_mark"),
      eb.ref("target_system.icon_at").as("system_icon_at"),
      "request.bundle_id",
      eb.ref("access_bundle.code").as("bundle_code"),
      eb.ref("access_bundle.name").as("bundle_name"),
    ])
    .where("request.kind", "in", ["access", "onboarding"])
    .where("request.closed_at", "is", null)
    .where("request_item.status", "=", "pending")
    .orderBy("request.created_at", "asc")
    .orderBy("request_item.id", "asc")
    .execute();

  if (rows.length === 0) {
    return {
      items: [],
      nextCursor: null,
      ...(caller.isAdmin ? { noApprover: [] } : {}),
    };
  }

  const itemIds = rows.map((row) => row.item_id);
  const personIds = [...new Set(rows.flatMap((row) => [row.author_id, row.beneficiary_id]))];
  const entitlementKeys = rows.map((row) => ({
    id: row.entitlement_id,
    system_id: row.system_id,
  }));

  const [settings, admins, ownersByEnt, priorRows, persons] = await Promise.all([
    getSettings(db),
    loadActiveAdmins(db, now),
    loadActiveOwnersByEntitlement(db, entitlementKeys),
    db
      .selectFrom("approval")
      .select(["request_item_id", "step", "approver_id", "decision"])
      .where("request_item_id", "in", itemIds)
      .orderBy("step", "asc")
      .execute(),
    db
      .selectFrom("person")
      .select([...PERSON_COLUMNS, "owner_id"])
      .where("id", "in", personIds)
      .execute(),
  ]);

  const bundleContexts = await loadBundleItemContexts(
    db,
    rows.flatMap((row) => (row.bundle_id !== null ? [row.request_id] : [])),
    settings,
  );
  const personById = new Map(persons.map((person) => [person.id, person]));
  const approvalsByItem = new Map<string, PriorApprovalRecord[]>();
  for (const row of priorRows) {
    const list = approvalsByItem.get(row.request_item_id) ?? [];
    list.push({ step: row.step, approver_id: row.approver_id, decision: row.decision });
    approvalsByItem.set(row.request_item_id, list);
  }

  const eligibleAll: Array<{
    queueItem: ApprovalQueueItem;
    createdAt: Date;
    itemId: string;
  }> = [];
  const noApproverAll: ApprovalQueueItem[] = [];

  for (const row of rows) {
    const author = personById.get(row.author_id);
    const beneficiary = personById.get(row.beneficiary_id);
    if (!author || !beneficiary) {
      throw new AppError("internal", "Request participants not found");
    }

    const resolution: ItemApprovers = resolveItemStepPool({
      itemId: Number(row.item_id),
      status: "pending",
      approvalClass: asApprovalClass(row.approval_class),
      peerApproval: row.peer_approval,
      approvalsRequired: asApprovals(row.approvals_required),
      settings,
      authorId: row.author_id,
      beneficiaryId: row.beneficiary_id,
      beneficiaryOwnerId: beneficiary.owner_id,
      priorApprovals: approvalsByItem.get(row.item_id) ?? [],
      owners: ownersByEnt.get(row.entitlement_id)?.owners ?? [],
      systemOwners: ownersByEnt.get(row.entitlement_id)?.systemOwners ?? [],
      admins,
      ...bundleContexts.get(row.item_id),
    });

    if (resolution.step === undefined) {
      // Shrinking stepsTotal after step 1 leaves a pending item without a regular step; surface it in admin noApprover[].
      if (caller.isAdmin && resolution.approvers?.noApprover) {
        noApproverAll.push(
          await toQueueItem(
            row,
            author,
            beneficiary,
            2,
            resolution.stepsTotal,
            caller,
            settings,
            false,
          ),
        );
      }
      continue;
    }

    const isEligible = resolution.eligiblePersonIds.includes(caller.personId);
    if (!isEligible && !(caller.isAdmin && resolution.approvers?.noApprover)) continue;
    const queueItem = await toQueueItem(
      row,
      author,
      beneficiary,
      resolution.step,
      resolution.stepsTotal,
      caller,
      settings,
      isEligible,
    );
    if (isEligible) {
      eligibleAll.push({
        queueItem,
        createdAt: row.request_created_at,
        itemId: row.item_id,
      });
    } else {
      noApproverAll.push(queueItem);
    }
  }

  const afterCursor = cursor
    ? eligibleAll.filter((entry) => {
        const entryMs = entry.createdAt.getTime();
        const cursorMs = cursor.createdAt.getTime();
        if (entryMs > cursorMs) return true;
        if (entryMs < cursorMs) return false;
        return BigInt(entry.itemId) > BigInt(cursor.itemId);
      })
    : eligibleAll;

  const hasMore = afterCursor.length > limit;
  const pageEntries = hasMore ? afterCursor.slice(0, limit) : afterCursor;
  const last = pageEntries[pageEntries.length - 1];

  return {
    items: pageEntries.map((entry) => entry.queueItem),
    nextCursor:
      hasMore && last
        ? encodePendingCursor({ createdAt: last.createdAt, itemId: last.itemId })
        : null,
    ...(caller.isAdmin ? { noApprover: noApproverAll } : {}),
  };
}

export async function listDecidedApprovals(
  db: ApprovalDb,
  actor: Actor | null,
  query: ListQuery = {},
  _options: ApprovalReadOptions = {},
): Promise<ApprovalsDecidedResponse> {
  const caller = callerOf(actor);
  await assertOwnerOrAdmin(db, caller);

  const limit = pageLimit(query.limit);
  const cursor = query.cursor !== undefined ? decodeDecidedCursor(query.cursor) : undefined;

  let builder = db
    .selectFrom("approval")
    .innerJoin("request_item", "request_item.id", "approval.request_item_id")
    .innerJoin("request", "request.id", "request_item.request_id")
    .leftJoin("access_grant", "access_grant.id", "request_item.grant_id")
    .leftJoin("access_bundle", "access_bundle.id", "request.bundle_id")
    .innerJoin("entitlement", "entitlement.id", "request_item.entitlement_id")
    .innerJoin("target_system", "target_system.id", "entitlement.system_id")
    .select((eb) => [
      eb.ref("approval.id").as("approval_id"),
      "approval.step",
      "approval.decision",
      "approval.comment",
      "approval.decided_at",
      eb.ref("request_item.id").as("item_id"),
      "request_item.request_id",
      "request_item.entitlement_id",
      "request_item.kind",
      "request_item.grant_id",
      "request_item.requested_until",
      "request_item.level",
      "request_item.peer_approval",
      "access_grant.level as current_level",
      eb.ref("request.kind").as("request_kind"),
      eb.ref("request.created_at").as("request_created_at"),
      "request.justification",
      "request.author_id",
      "request.beneficiary_id",
      eb.ref("entitlement.code").as("entitlement_code"),
      eb.ref("entitlement.name").as("entitlement_name"),
      "entitlement.approval_class",
      "entitlement.approvals_required",
      eb.ref("target_system.code").as("system_code"),
      eb.ref("target_system.name").as("system_name"),
      eb.ref("target_system.mark").as("system_mark"),
      eb.ref("target_system.icon_at").as("system_icon_at"),
      "request.bundle_id",
      eb.ref("access_bundle.code").as("bundle_code"),
      eb.ref("access_bundle.name").as("bundle_name"),
    ])
    .where("approval.approver_id", "=", String(caller.personId));

  if (cursor) {
    builder = builder.where(
      sql<boolean>`(${sql.ref("approval.decided_at")}, ${sql.ref("approval.id")}) < (${cursor.decidedAt.toISOString()}::timestamptz, ${cursor.approvalId}::bigint)`,
    );
  }

  const rows = await builder
    .orderBy("approval.decided_at", "desc")
    .orderBy("approval.id", "desc")
    .limit(limit + 1)
    .execute();

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  if (page.length === 0) {
    return { items: [], nextCursor: null };
  }

  const personIds = [...new Set(page.flatMap((row) => [row.author_id, row.beneficiary_id]))];
  const [settings, persons] = await Promise.all([
    getSettings(db),
    db
      .selectFrom("person")
      .select([...PERSON_COLUMNS, "owner_id"])
      .where("id", "in", personIds)
      .execute(),
  ]);
  const personById = new Map(persons.map((person) => [person.id, person]));

  const items: DecidedApprovalItem[] = await Promise.all(
    page.map(async (row) => {
      const author = personById.get(row.author_id);
      const beneficiary = personById.get(row.beneficiary_id);
      if (!author || !beneficiary) {
        throw new AppError("internal", "Request participants not found");
      }
      const stepsTotal = stepsTotalOf(row, settings);
      const step: 1 | 2 = row.step === 2 ? 2 : 1;
      return {
        item: await toQueueItem(row, author, beneficiary, step, stepsTotal, caller, settings, true),
        decision: row.decision === "rejected" ? "rejected" : "approved",
        ...(row.comment !== null ? { comment: row.comment } : {}),
        decidedAt: row.decided_at.toISOString(),
      };
    }),
  );

  const last = page[page.length - 1];
  return {
    items,
    nextCursor:
      hasMore && last
        ? encodeDecidedCursor({ decidedAt: last.decided_at, approvalId: last.approval_id })
        : null,
  };
}

function normalizeComment(comment: string | undefined): string | undefined {
  const trimmed = comment?.trim();
  return trimmed ? trimmed : undefined;
}

function alreadyDecidedConflict(personName: string): AppError {
  return new AppError("conflict", "Item already has a decision", {
    reason: "already_decided",
    person: personName,
  });
}

function isStepUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "23505" &&
    "constraint" in error &&
    error.constraint === APPROVAL_STEP_UNIQUE_CONSTRAINT
  );
}

async function insertApprovalRecord(
  trx: Transaction<DB>,
  values: {
    request_item_id: string;
    step: 1 | 2;
    approver_id: string;
    decision: "approved" | "rejected";
    comment: string | null;
    decided_at: Date;
  },
): Promise<void> {
  try {
    await trx.insertInto("approval").values(values).execute();
  } catch (error) {
    if (isStepUniqueViolation(error)) {
      const winner = await trx
        .selectFrom("approval")
        .innerJoin("person", "person.id", "approval.approver_id")
        .select("person.full_name")
        .where("approval.request_item_id", "=", values.request_item_id)
        .where("approval.step", "=", values.step)
        .executeTakeFirst();
      throw alreadyDecidedConflict(winner?.full_name ?? "another approver");
    }
    throw error;
  }
}

async function cancelItemOnApproval(
  trx: Transaction<DB>,
  record: Parameters<ExtensionApprovalHook>[2],
  ctx: {
    itemId: string;
    requestId: string;
    entitlementName: string;
    reason: Extract<CancelReason, "term_passed" | "already_granted" | "grant_revoked">;
    now: Date;
  },
): Promise<AuditReceipt> {
  await trx
    .updateTable("request_item")
    .set({ status: "cancelled", cancel_reason: ctx.reason })
    .where("id", "=", ctx.itemId)
    .execute();
  await recalculateRequestStatuses(trx, [ctx.requestId], ctx.now);
  return record({
    action: AUDIT_ACTION.REQUEST_ITEM_CANCELLED,
    objectType: AUDIT_OBJECT_TYPE.REQUEST_ITEM,
    objectId: Number(ctx.itemId),
    details: {
      requestId: Number(ctx.requestId),
      entitlementName: ctx.entitlementName,
      reason: ctx.reason,
    },
  });
}

function participantIds(request: { author_id: string; beneficiary_id: string }): number[] {
  return [...new Set([Number(request.author_id), Number(request.beneficiary_id)])];
}

async function approveGrant(
  trx: Transaction<DB>,
  request: RequestRow,
  item: Selectable<RequestItem>,
  systemId: string,
  approval: { step: 1 | 2; personId: number; now: Date; comment?: string },
  outbox: OutboxService,
) {
  await lockPersonSystemAccess(trx, request.beneficiary_id, systemId, {
    personIds: [request.author_id, String(approval.personId)],
    entitlementIds: [item.entitlement_id],
  });
  const grant = await trx
    .insertInto("access_grant")
    .values({
      person_id: request.beneficiary_id,
      entitlement_id: item.entitlement_id,
      request_item_id: item.id,
      origin: "request",
      status: "pending",
      valid_from: approval.now,
      expires_at: item.requested_until,
      level: item.level,
    })
    .onConflict((oc) =>
      oc
        .columns(["person_id", "entitlement_id"])
        .where("status", "in", ["pending", "active", "revoking"])
        .doNothing(),
    )
    .returning(["id", "expires_at"])
    .executeTakeFirst();
  if (!grant) return undefined;
  await insertDirectSource(trx, {
    grantId: grant.id,
    requestItemId: item.id,
    level: item.level,
    expiresAt: item.requested_until,
    createdAt: approval.now,
  });

  await insertApprovalRecord(trx, {
    request_item_id: item.id,
    step: approval.step,
    approver_id: String(approval.personId),
    decision: "approved",
    comment: approval.comment ?? null,
    decided_at: approval.now,
  });
  await trx
    .updateTable("request_item")
    .set({ status: "approved" })
    .where("id", "=", item.id)
    .execute();
  await outbox.enqueue(trx, {
    operation: "sync_grant",
    grantId: grant.id,
    grantStatus: "pending",
    expiresAt: grant.expires_at,
    requestedBy: approval.personId,
  });
  return grant;
}

interface OwnerRequestApproval {
  request: RequestRow;
  requesterName: string;
  items: readonly Selectable<RequestItem>[];
  entitlements: ReadonlyMap<string, Selectable<Entitlement>>;
  settings: AdminSettings;
  now: Date;
  notify: RequestNotifier;
  outbox?: OutboxService;
  secretValues?: readonly string[];
}

export async function autoApproveOwnerRequest(
  context: Pick<AuditedTransactionContext, "trx" | "actor" | "clock" | "correlationId">,
  input: OwnerRequestApproval,
) {
  const { trx, actor, clock, correlationId } = context;
  const { request, requesterName, items, entitlements, settings, now, notify, outbox } = input;
  const decidedItemIds = new Set<string>();
  const receipts: AuditReceipt[] = [];
  if (
    !settings.approvals.autoApproveOwnerRequests ||
    actor.kind !== "user" ||
    request.kind !== "access" ||
    request.author_id !== String(actor.personId) ||
    request.author_id === request.beneficiary_id
  ) {
    return { decidedItemIds, receipts };
  }

  const beneficiary = await trx
    .selectFrom("person")
    .select("owner_id")
    .where("id", "=", request.beneficiary_id)
    .executeTakeFirst();
  if (beneficiary?.owner_id === request.author_id) {
    return { decidedItemIds, receipts };
  }

  const ownersByEntitlement = await loadActiveOwnersByEntitlement(trx, [...entitlements.values()]);
  const record: AuditedTransactionContext["audit"] = (entry) =>
    audit(trx, { kind: "system", login: "system" }, entry, {
      clock,
      correlationId,
      secretValues: input.secretValues,
    });

  for (const item of items) {
    const entitlement = entitlements.get(item.entitlement_id);
    if (entitlement?.approval_class !== "standard" || item.kind !== "grant") continue;
    const owners = ownersByEntitlement.get(entitlement.id);
    const primaryOwners =
      (owners?.owners.length ?? 0) > 0 ? (owners?.owners ?? []) : (owners?.systemOwners ?? []);
    const isOwner = primaryOwners.some((owner) => owner.id === request.author_id);
    if (!isOwner) continue;

    decidedItemIds.add(item.id);
    const stepsTotal = stepsTotalOf(entitlement, settings);
    const event = {
      requestId: Number(request.id),
      itemId: Number(item.id),
      resource: entitlement.name,
    };
    let grantId: number | undefined;
    if (stepsTotal === 2) {
      await insertApprovalRecord(trx, {
        request_item_id: item.id,
        step: 1,
        approver_id: request.author_id,
        decision: "approved",
        comment: null,
        decided_at: now,
      });
      await notifyStep2AwaitingApproval(trx, notify, {
        ...event,
        requesterName,
        expiresAt: item.requested_until,
        clock,
      });
    } else {
      if (!outbox) throw new AppError("internal", "Grant queue is unavailable");
      const grant = await approveGrant(
        trx,
        request,
        item,
        entitlement.system_id,
        { step: 1, personId: actor.personId, now },
        outbox,
      );
      if (!grant) {
        receipts.push(
          await cancelItemOnApproval(trx, record, {
            itemId: item.id,
            requestId: request.id,
            entitlementName: entitlement.name,
            reason: "already_granted",
            now,
          }),
        );
        continue;
      }
      grantId = Number(grant.id);
      await notifyItemApproved(trx, notify, {
        ...event,
        recipientId: actor.personId,
        recipients: participantIds(request),
        approverName: requesterName,
        decidedAt: now,
      });
    }

    receipts.push(
      await record({
        action: AUDIT_ACTION.DECISION_RECORDED,
        objectType: AUDIT_OBJECT_TYPE.REQUEST_ITEM,
        objectId: event.itemId,
        details: {
          requestId: event.requestId,
          entitlementName: event.resource,
          approverId: actor.personId,
          step: 1,
          stepsTotal,
          decision: "approved",
          reason: "owner_request_auto_approved",
          ...(grantId !== undefined ? { grantId } : {}),
        },
      }),
    );
  }
  if (decidedItemIds.size > 0) await recalculateRequestStatuses(trx, [request.id], now);
  return { decidedItemIds, receipts };
}

// The decided item with its next step, as the decision response shows it.
async function decidedItem(
  trx: Transaction<DB>,
  requestId: string,
  itemId: string,
  caller: Caller,
  clock: Clock,
) {
  const detail = await buildRequestDetail(trx, await lockRequestRow(trx, requestId), caller);
  const updatedItem = detail.items.find((entry) => entry.id === Number(itemId));
  if (!updatedItem) {
    throw new AppError("internal", "Decided item not found");
  }

  if (updatedItem.status === "pending") {
    const nextApprovers = await approversOf(trx, updatedItem.id, { clock });
    if (nextApprovers.step !== undefined) {
      updatedItem.currentStep = nextApprovers.step;
    }
    if (nextApprovers.approvers !== undefined) {
      updatedItem.currentApprovers = {
        kind: nextApprovers.approvers.kind,
        ...(nextApprovers.approvers.people !== undefined
          ? { people: nextApprovers.approvers.people }
          : {}),
        ...(nextApprovers.approvers.noApprover !== undefined
          ? { noApprover: nextApprovers.approvers.noApprover }
          : {}),
        ...(nextApprovers.approvers.escalationReason !== undefined
          ? {
              escalationReason: nextApprovers.approvers.escalationReason,
              escalation: nextApprovers.approvers.escalationReason,
            }
          : {}),
      };
    }
  }

  return updatedItem;
}

export async function decideRequestItem(
  db: DopuskDatabase,
  actor: Actor | null,
  itemId: number,
  body: ItemDecisionBody,
  options: ApprovalDecisionOptions & { onExtensionApproved: ExtensionApprovalHook },
): Promise<ItemDecisionResponse> {
  const principal = requireRequestPrincipal(actor);
  if (body.decision !== "approved" && body.decision !== "rejected") {
    throw new AppError("validation", "Invalid decision", {
      issues: [{ path: "decision", message: "Decision must be approved or rejected" }],
    });
  }

  const comment = normalizeComment(body.comment);
  if (body.decision === "rejected" && (!comment || comment.length < MIN_REJECTION_COMMENT_LENGTH)) {
    throw new AppError("validation", "Comment must be at least 10 characters", {
      issues: [
        {
          path: "comment",
          message: "Comment must be at least 10 characters",
        },
      ],
    });
  }

  return auditedTransaction<ItemDecisionResponse>(
    db,
    {
      actor: principal,
      clock: options.clock,
      correlationId: options.correlationId,
      logger: options.logger,
      secretValues: options.secretValues,
    },
    async ({ trx, audit: record, clock }) => {
      const now = clock.now();
      const caller = toCaller(principal);
      const pointer = await trx
        .selectFrom("request_item")
        .select(["id", "request_id"])
        .where("id", "=", String(itemId))
        .executeTakeFirst();
      if (!pointer) {
        throw new AppError("not_found", "Request item not found");
      }

      const request = await lockRequestRow(trx, pointer.request_id);
      if (request.bundle_id !== null) {
        const decided = await decideBundleRequest(
          {
            trx,
            record,
            clock,
            outbox: options.outbox,
            notify: options.notify,
            ...(options.systems !== undefined ? { systems: options.systems } : {}),
          },
          {
            request,
            itemId: pointer.id,
            principal,
            caller,
            decision: body.decision,
            ...(comment !== undefined ? { comment } : {}),
          },
        );
        const [first, ...rest] = decided.receipts;
        if (!first) {
          throw new AppError("internal", "Access package decision produced no audit receipt");
        }
        return {
          result: {
            item: await decidedItem(trx, request.id, pointer.id, caller, clock),
            step: decided.step,
            decidedItemIds: decided.decidedItemIds.map(Number),
          },
          audits: [first, ...rest],
        };
      }
      const item = await trx
        .selectFrom("request_item")
        .selectAll()
        .where("id", "=", pointer.id)
        .forUpdate()
        .executeTakeFirstOrThrow();

      // Check visibility before exposing prior decision details on non-pending items.
      await assertCanReadRequest(trx, request, caller);

      const priorApprovalRows = await trx
        .selectFrom("approval")
        .innerJoin("person", "person.id", "approval.approver_id")
        .select(["approval.step", "approval.approver_id", "approval.decision", "person.full_name"])
        .where("approval.request_item_id", "=", item.id)
        .orderBy("approval.step", "asc")
        .execute();

      if (item.status !== "pending") {
        const latest = priorApprovalRows[priorApprovalRows.length - 1];
        if (latest) {
          throw alreadyDecidedConflict(latest.full_name);
        }
        throw new AppError("conflict", "Item is no longer pending", { reason: "item_not_pending" });
      }

      const beneficiaryRow = await trx
        .selectFrom("person")
        .select("owner_id")
        .where("id", "=", request.beneficiary_id)
        .executeTakeFirst();
      const beneficiaryOwnerId = beneficiaryRow?.owner_id ?? null;

      const actorPersonIdStr = String(principal.personId);
      if (
        request.author_id === actorPersonIdStr ||
        request.beneficiary_id === actorPersonIdStr ||
        beneficiaryOwnerId === actorPersonIdStr
      ) {
        throw new AppError("forbidden", "Cannot decide your own request", {
          reason: "own_request",
        });
      }

      if (priorApprovalRows.some((row) => row.approver_id === actorPersonIdStr)) {
        throw new AppError("forbidden", "Approver already decided a previous step on this item", {
          reason: "previous_step_approver",
        });
      }

      const entitlement = await trx
        .selectFrom("entitlement")
        .selectAll()
        .where("id", "=", item.entitlement_id)
        .executeTakeFirstOrThrow();
      const approvalClass = asApprovalClass(entitlement.approval_class);
      if (
        principal.kind === "agent" &&
        (request.kind !== "access" || approvalClass !== "standard")
      ) {
        throw new AppError("forbidden", "Agent decision is outside the approval policy", {
          reason: "not_eligible",
        });
      }

      const [settings, admins, ownersByEnt] = await Promise.all([
        getSettings(trx),
        loadActiveAdmins(trx, now),
        loadActiveOwnersByEntitlement(trx, [
          { id: entitlement.id, system_id: entitlement.system_id },
        ]),
      ]);

      const resolution = resolveItemStepPool({
        itemId: Number(item.id),
        status: "pending",
        approvalClass,
        peerApproval: item.peer_approval,
        approvalsRequired: asApprovals(entitlement.approvals_required),
        settings,
        authorId: request.author_id,
        beneficiaryId: request.beneficiary_id,
        beneficiaryOwnerId,
        priorApprovals: priorApprovalRows,
        owners: ownersByEnt.get(entitlement.id)?.owners ?? [],
        systemOwners: ownersByEnt.get(entitlement.id)?.systemOwners ?? [],
        admins,
      });

      if (resolution.step === undefined && !resolution.approvers?.noApprover) {
        throw new AppError("conflict", "Item has no pending approval step", {
          reason: "no_pending_step",
        });
      }
      if (!resolution.eligiblePersonIds.includes(principal.personId)) {
        throw new AppError("forbidden", "You are not eligible to decide this item", {
          reason: "not_eligible",
        });
      }

      const step = resolution.step ?? 2;
      const participants = await trx
        .selectFrom("person")
        .select(["id", "full_name"])
        .where("id", "in", [request.author_id, actorPersonIdStr])
        .execute();
      const nameById = new Map(participants.map((row) => [row.id, row.full_name]));
      const requesterName = nameById.get(request.author_id) ?? "";
      const approverName = nameById.get(actorPersonIdStr) ?? principal.login;

      const extensionContext = (): ExtensionApprovalHookContext => {
        if (item.grant_id === null) {
          throw new AppError("internal", "Extension item is missing grantId");
        }
        return {
          requestId: Number(request.id),
          itemId: Number(item.id),
          grantId: Number(item.grant_id),
          beneficiaryId: Number(request.beneficiary_id),
          entitlementId: Number(item.entitlement_id),
          requestedUntil: item.requested_until,
          step,
          stepsTotal: resolution.stepsTotal,
          ...(comment !== undefined ? { comment } : {}),
          actor: principal,
          now,
          clock,
        };
      };

      const changeGrant =
        body.decision === "approved" && (item.kind === "level" || item.kind === "revocation")
          ? await trx
              .selectFrom("access_grant")
              .selectAll()
              .where("id", "=", item.grant_id)
              .forUpdate()
              .executeTakeFirst()
          : undefined;
      const changeCancelled =
        body.decision === "approved" &&
        (item.kind === "level" || item.kind === "revocation") &&
        (!changeGrant ||
          (changeGrant.status !== "active" &&
            !(item.kind === "revocation" && changeGrant.status === "pending")) ||
          (changeGrant.expires_at !== null && changeGrant.expires_at <= clock.now()));

      // A step before the last one has no extension work to do, but an item whose grant is
      // gone is cancelled right away instead of collecting approvals.
      const cancelledExtension =
        body.decision === "approved" && item.kind === "extension" && step < resolution.stepsTotal
          ? await options.onExtensionApproved(trx, extensionContext(), record)
          : null;

      let receipt: AuditReceipt;

      if (changeCancelled) {
        receipt = await cancelItemOnApproval(trx, record, {
          itemId: item.id,
          requestId: request.id,
          entitlementName: entitlement.name,
          reason: "grant_revoked",
          now: clock.now(),
        });
      } else if (cancelledExtension) {
        receipt = cancelledExtension;
      } else if (body.decision === "rejected") {
        const rejectionComment = comment ?? "";
        await insertApprovalRecord(trx, {
          request_item_id: item.id,
          step,
          approver_id: actorPersonIdStr,
          decision: "rejected",
          comment: rejectionComment,
          decided_at: now,
        });
        await trx
          .updateTable("request_item")
          .set({ status: "rejected" })
          .where("id", "=", item.id)
          .execute();
        await recalculateRequestStatuses(trx, [request.id], now);
        await notifyItemRejected(trx, options.notify, {
          requestId: Number(request.id),
          itemId: Number(item.id),
          recipientId: Number(request.author_id),
          recipients: participantIds(request),
          resource: entitlement.name,
          approverName,
          decidedAt: now,
          comment: rejectionComment,
        });
        receipt = await record({
          action: AUDIT_ACTION.DECISION_RECORDED,
          objectType: AUDIT_OBJECT_TYPE.REQUEST_ITEM,
          objectId: Number(item.id),
          details: {
            requestId: Number(request.id),
            entitlementName: entitlement.name,
            step,
            stepsTotal: resolution.stepsTotal,
            decision: "rejected",
            ...(resolution.approvers?.escalationReason
              ? { escalationReason: resolution.approvers.escalationReason }
              : {}),
            comment: rejectionComment,
          },
        });
      } else if (step < resolution.stepsTotal) {
        await insertApprovalRecord(trx, {
          request_item_id: item.id,
          step,
          approver_id: actorPersonIdStr,
          decision: "approved",
          comment: comment ?? null,
          decided_at: now,
        });
        await notifyStep2AwaitingApproval(trx, options.notify, {
          requestId: Number(request.id),
          itemId: Number(item.id),
          resource: entitlement.name,
          requesterName,
          expiresAt: item.requested_until,
          clock,
        });
        receipt = await record({
          action: AUDIT_ACTION.DECISION_RECORDED,
          objectType: AUDIT_OBJECT_TYPE.REQUEST_ITEM,
          objectId: Number(item.id),
          details: {
            requestId: Number(request.id),
            entitlementName: entitlement.name,
            step,
            stepsTotal: resolution.stepsTotal,
            decision: "approved",
            ...(resolution.approvers?.escalationReason
              ? { escalationReason: resolution.approvers.escalationReason }
              : {}),
            ...(comment !== undefined ? { comment } : {}),
          },
        });
      } else if (changeGrant) {
        await insertApprovalRecord(trx, {
          request_item_id: item.id,
          step,
          approver_id: actorPersonIdStr,
          decision: "approved",
          comment: comment ?? null,
          decided_at: now,
        });
        if (item.kind === "revocation") {
          // Closed first, so the cancellation of the grant's open changes passes over it.
          await trx
            .updateTable("request_item")
            .set({ status: "provisioned" })
            .where("id", "=", item.id)
            .execute();
          await releaseSources(
            trx,
            {
              grantId: changeGrant.id,
              scope: "all",
              cause: {
                reason: "manual",
                comment: request.justification,
                details: { requestId: Number(request.id), requestItemId: Number(item.id) },
              },
            },
            {
              now,
              clock,
              record,
              outbox: options.outbox,
              requestedBy: principal.personId,
            },
          );
        } else {
          await enqueueLevelChange(
            trx,
            options.outbox,
            changeGrant.id,
            item.id,
            principal.personId,
          );
        }
        await trx
          .updateTable("request_item")
          .set({ status: item.kind === "revocation" ? "provisioned" : "approved" })
          .where("id", "=", item.id)
          .execute();
        await recalculateRequestStatuses(trx, [request.id], now);
        await notifyItemApproved(trx, options.notify, {
          requestId: Number(request.id),
          itemId: Number(item.id),
          recipientId: Number(request.author_id),
          recipients: participantIds(request),
          resource: entitlement.name,
          approverName,
          decidedAt: now,
        });
        receipt = await record({
          action: AUDIT_ACTION.DECISION_RECORDED,
          objectType: AUDIT_OBJECT_TYPE.REQUEST_ITEM,
          objectId: Number(item.id),
          details: {
            requestId: Number(request.id),
            entitlementName: entitlement.name,
            grantId: Number(changeGrant.id),
            step,
            stepsTotal: resolution.stepsTotal,
            decision: "approved",
            ...(resolution.approvers?.escalationReason
              ? { escalationReason: resolution.approvers.escalationReason }
              : {}),
            ...(comment !== undefined ? { comment } : {}),
          },
        });
      } else if (item.kind === "extension") {
        const extensionReceipt = await options.onExtensionApproved(
          trx,
          extensionContext(),
          (entry) =>
            record({
              ...entry,
              details: {
                ...entry.details,
                ...(entry.action === AUDIT_ACTION.GRANT_EXTENDED &&
                resolution.approvers?.escalationReason
                  ? { escalationReason: resolution.approvers.escalationReason }
                  : {}),
              },
            }),
        );
        if (!extensionReceipt) {
          throw new AppError("internal", "Extension approval produced no audit receipt");
        }
        receipt = extensionReceipt;
      } else if (item.requested_until !== null && item.requested_until.getTime() <= now.getTime()) {
        receipt = await cancelItemOnApproval(trx, record, {
          itemId: item.id,
          requestId: request.id,
          entitlementName: entitlement.name,
          reason: "term_passed",
          now,
        });
      } else {
        if (
          principal.kind === "user" &&
          request.kind === "onboarding" &&
          options.onOnboardingFirstItemApproved
        ) {
          // onOnboardingFirstItemApproved locks the person FOR UPDATE: take that lock before the
          // advisory lock of approveGrant.
          await trx
            .selectFrom("person")
            .select("id")
            .where("id", "=", request.beneficiary_id)
            .forUpdate()
            .executeTakeFirst();
        }
        const insertedGrant = await approveGrant(
          trx,
          request,
          item,
          entitlement.system_id,
          {
            step,
            personId: principal.personId,
            now,
            ...(comment !== undefined ? { comment } : {}),
          },
          options.outbox,
        );

        if (!insertedGrant) {
          receipt = await cancelItemOnApproval(trx, record, {
            itemId: item.id,
            requestId: request.id,
            entitlementName: entitlement.name,
            reason: "already_granted",
            now,
          });
        } else {
          if (
            principal.kind === "user" &&
            request.kind === "onboarding" &&
            options.onOnboardingFirstItemApproved
          ) {
            const approvedRow = await trx
              .selectFrom("request_item")
              .select((eb) => eb.fn.count<string>("id").as("cnt"))
              .where("request_id", "=", request.id)
              .where("status", "in", ["approved", "provisioned"])
              .executeTakeFirstOrThrow();
            if (Number(approvedRow.cnt) === 1) {
              await options.onOnboardingFirstItemApproved(trx, {
                requestId: Number(request.id),
                itemId: Number(item.id),
                beneficiaryId: Number(request.beneficiary_id),
                grantId: Number(insertedGrant.id),
                entitlementId: Number(item.entitlement_id),
                actor: principal,
                now,
              });
            }
          }

          await recalculateRequestStatuses(trx, [request.id], now);
          await notifyItemApproved(trx, options.notify, {
            requestId: Number(request.id),
            itemId: Number(item.id),
            recipientId: Number(request.author_id),
            recipients: participantIds(request),
            resource: entitlement.name,
            approverName,
            decidedAt: now,
          });
          receipt = await record({
            action: AUDIT_ACTION.DECISION_RECORDED,
            objectType: AUDIT_OBJECT_TYPE.REQUEST_ITEM,
            objectId: Number(item.id),
            details: {
              requestId: Number(request.id),
              entitlementName: entitlement.name,
              grantId: Number(insertedGrant.id),
              step,
              stepsTotal: resolution.stepsTotal,
              decision: "approved",
              ...(resolution.approvers?.escalationReason
                ? { escalationReason: resolution.approvers.escalationReason }
                : {}),
              ...(comment !== undefined ? { comment } : {}),
            },
          });
        }
      }

      return {
        result: { item: await decidedItem(trx, request.id, item.id, caller, clock), step },
        audit: receipt,
      };
    },
  );
}
