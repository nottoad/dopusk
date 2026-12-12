import { type SystemConfig, systemClock } from "@dopusk/config";
import type {
  CancelReason,
  ConnectorErrorReason,
  CurrentApprovers,
  RequestDetail,
  RequestItemDetail,
  TimelineStep,
} from "@dopusk/contract";
import { accessLevelSchema, connectorErrorReasonSchema } from "@dopusk/contract";
import type { Json } from "@dopusk/db";
import { sql } from "kysely";
import type { Actor } from "../actor";
import { type ItemApprovers, resolveApproversForItems, type StepApprovers } from "../approvals";
import { AUDIT_ACTION, AUDIT_OBJECT_TYPE } from "../audit";
import type { Clock } from "../clock";
import { levelChangeJobItemId } from "../grants/change";
import {
  type Caller,
  callerOf,
  loadRequestRow,
  type RequestRow,
  type RequestsDb,
} from "../requests/common";
import { assertCanReadRequest, buildRequestDetail } from "../requests/read";

export interface RequestTimelineOptions {
  clock?: Clock;
  identitySystemCode: string;
  systems?: readonly SystemConfig[];
}

interface GrantSummary {
  id: string;
  requestItemId: string | null;
  status: string;
  validFrom: Date;
}

interface SyncTaskSummary {
  grantId: string;
  status: string;
  attempts: number;
  result: Json | null;
  lastError: string | null;
  createdAt: Date;
  finishedAt: Date | null;
}

interface GrantSyncTasks {
  pending: SyncTaskSummary | undefined;
  active: SyncTaskSummary | undefined;
  other: SyncTaskSummary | undefined;
}

interface CancelAuditInfo {
  occurredAt: Date;
  comment?: string;
}

interface FailedAuditInfo {
  occurredAt: Date;
  reason?: ConnectorErrorReason;
}

type ProvisionOutcome = NonNullable<Extract<TimelineStep, { stage: "provisioned" }>["outcome"]>;

const CONNECTOR_ERROR_REASON_SET: ReadonlySet<string> = new Set(connectorErrorReasonSchema.options);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asConnectorErrorReason(value: unknown): ConnectorErrorReason | undefined {
  return typeof value === "string" && CONNECTOR_ERROR_REASON_SET.has(value)
    ? (value as ConnectorErrorReason)
    : undefined;
}

function asProvisionOutcome(value: unknown): ProvisionOutcome | undefined {
  return value === "changed" || value === "already" ? value : undefined;
}

function auditId(value: unknown): string | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? String(value)
    : undefined;
}

function resolveTaskFailureReason(
  result: Json | null,
  lastError: string | null,
): ConnectorErrorReason {
  if (isPlainRecord(result)) {
    const fromCode = asConnectorErrorReason(result.code);
    if (fromCode !== undefined) {
      return fromCode;
    }
    if (result.kind === "retryable") {
      return "system_unavailable";
    }
    if (result.kind === "permanent") {
      return asConnectorErrorReason(lastError) ?? "unknown";
    }
  }
  return asConnectorErrorReason(lastError) ?? "unknown";
}

function toCurrentApprovers(approvers: StepApprovers): CurrentApprovers {
  return {
    kind: approvers.kind,
    ...(approvers.people !== undefined ? { people: approvers.people } : {}),
    ...(approvers.noApprover !== undefined ? { noApprover: approvers.noApprover } : {}),
    ...(approvers.escalationReason !== undefined
      ? { escalationReason: approvers.escalationReason, escalation: approvers.escalationReason }
      : {}),
  };
}

async function loadGrantsByItemId(
  db: RequestsDb,
  items: readonly RequestItemDetail[],
): Promise<Map<number, GrantSummary>> {
  const byItemId = new Map<number, GrantSummary>();
  if (items.length === 0) {
    return byItemId;
  }

  const itemIds = items.map((item) => String(item.id));
  const extensionGrantIds = items
    .map((item) => item.grantId)
    .filter((grantId): grantId is number => grantId !== undefined)
    .map(String);

  // An access package item that joined an open grant holds it through a source, not as its creator.
  const sourceRows = await db
    .selectFrom("access_grant_source")
    .select(["request_item_id", "grant_id"])
    .where("request_item_id", "in", itemIds)
    .execute();
  const sourceGrantByItem = new Map(
    sourceRows.flatMap((row) =>
      row.request_item_id !== null ? [[row.request_item_id, row.grant_id] as const] : [],
    ),
  );
  const linkedGrantIds = [...extensionGrantIds, ...sourceGrantByItem.values()];

  const rows = await db
    .selectFrom("access_grant")
    .select(["id", "request_item_id", "status", "valid_from"])
    .where((eb) =>
      linkedGrantIds.length > 0
        ? eb.or([eb("request_item_id", "in", itemIds), eb("id", "in", linkedGrantIds)])
        : eb("request_item_id", "in", itemIds),
    )
    .execute();

  const byRequestItemId = new Map<string, GrantSummary>();
  const byGrantId = new Map<string, GrantSummary>();
  for (const row of rows) {
    const summary: GrantSummary = {
      id: row.id,
      requestItemId: row.request_item_id,
      status: row.status,
      validFrom: row.valid_from,
    };
    if (row.request_item_id !== null) {
      byRequestItemId.set(row.request_item_id, summary);
    }
    byGrantId.set(row.id, summary);
  }

  for (const item of items) {
    const sourceGrantId = sourceGrantByItem.get(String(item.id));
    const match =
      item.grantId !== undefined
        ? byGrantId.get(String(item.grantId))
        : (byRequestItemId.get(String(item.id)) ??
          (sourceGrantId !== undefined ? byGrantId.get(sourceGrantId) : undefined));
    if (match) {
      byItemId.set(item.id, match);
    }
  }

  return byItemId;
}

function syncTaskPhase(idempotencyKey: string): keyof GrantSyncTasks {
  if (idempotencyKey.includes(":active:")) {
    return "active";
  }
  return idempotencyKey.includes(":pending:") ? "pending" : "other";
}

async function loadLatestGrantSyncTasks(
  db: RequestsDb,
  grantIds: readonly string[],
): Promise<{
  latestByGrantId: Map<string, GrantSyncTasks>;
  activeByTaskId: Map<string, SyncTaskSummary>;
  levelByItemId: Map<string, SyncTaskSummary>;
}> {
  const latestByGrantId = new Map<string, GrantSyncTasks>();
  const activeByTaskId = new Map<string, SyncTaskSummary>();
  const levelByItemId = new Map<string, SyncTaskSummary>();
  if (grantIds.length === 0) {
    return { latestByGrantId, activeByTaskId, levelByItemId };
  }

  const rows = await db
    .selectFrom("outbox_task")
    .select([
      "id",
      "grant_id",
      "status",
      "attempts",
      "result",
      "last_error",
      "idempotency_key",
      "created_at",
      "finished_at",
    ])
    .where("operation", "=", "sync_grant")
    .where("grant_id", "in", grantIds)
    .where("idempotency_key", "not like", "%:revoking:%")
    .orderBy("id", "desc")
    .execute();

  // Rows are newest first: the first task seen per phase is the latest one.
  for (const row of rows) {
    if (row.grant_id === null) {
      continue;
    }
    let tasks = latestByGrantId.get(row.grant_id);
    if (tasks === undefined) {
      tasks = { pending: undefined, active: undefined, other: undefined };
      latestByGrantId.set(row.grant_id, tasks);
    }
    const phase = syncTaskPhase(row.idempotency_key);
    const task = {
      grantId: row.grant_id,
      status: row.status,
      attempts: row.attempts,
      result: row.result,
      lastError: row.last_error,
      createdAt: row.created_at,
      finishedAt: row.finished_at,
    };
    const levelItemId = levelChangeJobItemId(row.idempotency_key);
    if (levelItemId !== undefined) {
      if (!levelByItemId.has(levelItemId)) levelByItemId.set(levelItemId, task);
      continue;
    }
    tasks[phase] ??= task;
    if (phase === "active") {
      activeByTaskId.set(row.id, task);
    }
  }

  return { latestByGrantId, activeByTaskId, levelByItemId };
}

async function loadItemAuditContext(
  db: RequestsDb,
  itemIds: readonly string[],
  grantIds: readonly string[],
): Promise<{
  cancelByItemId: Map<string, CancelAuditInfo>;
  failedByItemId: Map<string, FailedAuditInfo>;
  failedByGrantId: Map<string, FailedAuditInfo>;
  escalatedDecisions: Set<string>;
  extensionTaskByItemId: Map<string, string>;
  outcomeByItemId: Map<string, ProvisionOutcome>;
  changedLevelsByItemId: Map<string, { at: Date; previousLevel?: string; level: string }>;
}> {
  const cancelByItemId = new Map<string, CancelAuditInfo>();
  const failedByItemId = new Map<string, FailedAuditInfo>();
  const failedByGrantId = new Map<string, FailedAuditInfo>();
  const escalatedDecisions = new Set<string>();
  const extensionTaskByItemId = new Map<string, string>();
  const outcomeByItemId = new Map<string, ProvisionOutcome>();
  const changedLevelsByItemId = new Map<
    string,
    { at: Date; previousLevel?: string; level: string }
  >();
  const context = {
    cancelByItemId,
    failedByItemId,
    failedByGrantId,
    escalatedDecisions,
    extensionTaskByItemId,
    outcomeByItemId,
    changedLevelsByItemId,
  };

  if (itemIds.length === 0) {
    return context;
  }

  const rows = await db
    .selectFrom("audit_event")
    .select(["action", "object_type", "object_id", "occurred_at", "actor_id", "details"])
    .where((eb) => {
      const itemFilter = eb.and([
        eb("object_type", "=", AUDIT_OBJECT_TYPE.REQUEST_ITEM),
        eb("object_id", "in", itemIds),
        eb("action", "in", [
          AUDIT_ACTION.REQUEST_ITEM_CANCELLED,
          AUDIT_ACTION.GRANT_FAILED,
          AUDIT_ACTION.DECISION_RECORDED,
        ]),
      ]);
      if (grantIds.length === 0) {
        return itemFilter;
      }
      return eb.or([
        itemFilter,
        eb.and([
          eb("object_type", "=", AUDIT_OBJECT_TYPE.ACCESS_GRANT),
          eb("object_id", "in", grantIds),
          eb.or([
            eb("action", "=", AUDIT_ACTION.GRANT_FAILED),
            eb.and([
              eb("action", "in", [
                AUDIT_ACTION.GRANT_EXTENDED,
                AUDIT_ACTION.GRANT_ACTIVATED,
                AUDIT_ACTION.GRANT_LEVEL_CHANGED,
              ]),
              eb(sql<string>`${eb.ref("details")}->>'requestItemId'`, "in", itemIds),
            ]),
          ]),
        ]),
      ]);
    })
    .orderBy("id", "desc")
    .execute();

  for (const row of rows) {
    if (row.object_id === null) {
      continue;
    }
    const details = isPlainRecord(row.details) ? row.details : undefined;
    if (
      row.action === AUDIT_ACTION.DECISION_RECORDED ||
      row.action === AUDIT_ACTION.GRANT_EXTENDED
    ) {
      const isExtension = row.action === AUDIT_ACTION.GRANT_EXTENDED;
      const itemId = isExtension ? auditId(details?.requestItemId) : row.object_id;
      const decision = isExtension ? "approved" : details?.decision;
      const step = details?.step;
      if (itemId !== undefined) {
        if (
          details?.escalationReason === "no_other_owner" &&
          row.actor_id !== null &&
          (step === 1 || step === 2) &&
          (decision === "approved" || decision === "rejected")
        ) {
          escalatedDecisions.add(`${itemId}:${step}:${row.actor_id}:${decision}`);
        }
        const taskId = isExtension ? auditId(details?.taskId) : undefined;
        if (taskId !== undefined && !extensionTaskByItemId.has(itemId)) {
          extensionTaskByItemId.set(itemId, taskId);
        }
      }
      continue;
    }

    if (
      row.action === AUDIT_ACTION.GRANT_ACTIVATED ||
      row.action === AUDIT_ACTION.GRANT_LEVEL_CHANGED
    ) {
      if (row.action === AUDIT_ACTION.GRANT_LEVEL_CHANGED) {
        const itemId = auditId(details?.requestItemId);
        const level = accessLevelSchema.safeParse(details?.level);
        const previousLevel = accessLevelSchema.safeParse(details?.previousLevel);
        if (itemId && level.success && !changedLevelsByItemId.has(itemId)) {
          changedLevelsByItemId.set(itemId, {
            at: row.occurred_at,
            level: level.data,
            ...(previousLevel.success ? { previousLevel: previousLevel.data } : {}),
          });
        }
      }
      const itemId = auditId(details?.requestItemId);
      const outcome = asProvisionOutcome(details?.result);
      if (itemId !== undefined && outcome !== undefined && !outcomeByItemId.has(itemId)) {
        outcomeByItemId.set(itemId, outcome);
      }
      continue;
    }

    if (
      row.object_type === AUDIT_OBJECT_TYPE.REQUEST_ITEM &&
      row.action === AUDIT_ACTION.REQUEST_ITEM_CANCELLED
    ) {
      if (!cancelByItemId.has(row.object_id)) {
        const rawComment = details?.comment;
        const comment =
          typeof rawComment === "string" && rawComment.trim().length > 0 ? rawComment : undefined;
        cancelByItemId.set(row.object_id, {
          occurredAt: row.occurred_at,
          ...(comment !== undefined ? { comment } : {}),
        });
      }
      continue;
    }

    if (row.action === AUDIT_ACTION.GRANT_FAILED) {
      const info: FailedAuditInfo = {
        occurredAt: row.occurred_at,
        reason: asConnectorErrorReason(details?.reason),
      };
      if (
        row.object_type === AUDIT_OBJECT_TYPE.REQUEST_ITEM &&
        !failedByItemId.has(row.object_id)
      ) {
        failedByItemId.set(row.object_id, info);
      } else if (details?.operation === "level_change") {
        const itemId = auditId(details.requestItemId);
        if (itemId && !failedByItemId.has(itemId)) failedByItemId.set(itemId, info);
      } else if (
        row.object_type === AUDIT_OBJECT_TYPE.ACCESS_GRANT &&
        !failedByGrantId.has(row.object_id)
      ) {
        failedByGrantId.set(row.object_id, info);
      }
    }
  }

  return context;
}

// ":active:" tasks belong to later extensions and reconciler re-issues, not to the item that granted access.
function selectSyncTask(
  kind: RequestItemDetail["kind"],
  tasks: GrantSyncTasks | undefined,
  lastDecisionAt: Date | undefined,
): SyncTaskSummary | undefined {
  if (tasks === undefined) {
    return undefined;
  }
  if (kind === "grant") {
    return tasks.pending ?? tasks.other;
  }
  const { active } = tasks;
  return active !== undefined &&
    lastDecisionAt !== undefined &&
    active.createdAt.getTime() >= lastDecisionAt.getTime()
    ? active
    : undefined;
}

function toProvisioningStep(at: Date | undefined, task: SyncTaskSummary | undefined): TimelineStep {
  const code = isPlainRecord(task?.result) ? asConnectorErrorReason(task.result.code) : undefined;
  const reason =
    task?.status === "queued" ? (code ?? asConnectorErrorReason(task.lastError)) : undefined;
  return {
    stage: "provisioning",
    ...(at !== undefined ? { at: at.toISOString() } : {}),
    ...(task !== undefined ? { attempts: task.attempts } : {}),
    ...(reason !== undefined ? { reason } : {}),
  };
}

function buildItemTimeline(
  detail: RequestDetail,
  item: RequestItemDetail,
  ctx: {
    approvers?: ItemApprovers;
    grant?: GrantSummary;
    syncTasks?: GrantSyncTasks;
    extensionTaskId?: string;
    extensionTask?: SyncTaskSummary;
    outcome?: ProvisionOutcome;
    levelTask?: SyncTaskSummary;
    changedLevels?: { at: Date; previousLevel?: string; level: string };
    escalatedDecisions: ReadonlySet<string>;
    cancelAudit?: CancelAuditInfo;
    failedAudit?: FailedAuditInfo;
  },
): TimelineStep[] {
  const { canOpenCard: _canOpenCard, ...author } = detail.author;
  const steps: TimelineStep[] = [
    {
      stage: "submitted",
      at: detail.createdAt,
      actor: author,
    },
  ];

  for (const decision of item.decisions) {
    steps.push({
      stage: decision.decision === "rejected" ? "rejected" : "approved",
      step: decision.step,
      at: decision.decidedAt,
      actor: decision.approver,
      ...(decision.comment !== undefined ? { comment: decision.comment } : {}),
      ...(ctx.escalatedDecisions.has(
        `${item.id}:${decision.step}:${decision.approver.id}:${decision.decision}`,
      )
        ? { escalation: "no_other_owner" }
        : {}),
    });
  }

  const lastDecisionAt =
    item.decisions.length > 0
      ? new Date(item.decisions[item.decisions.length - 1]?.decidedAt ?? detail.createdAt)
      : undefined;
  const syncTask =
    item.kind === "level" || item.kind === "revocation"
      ? ctx.levelTask
      : ctx.extensionTaskId !== undefined
        ? ctx.extensionTask
        : selectSyncTask(item.kind, ctx.syncTasks, lastDecisionAt);
  const metadataTask = item.kind === "extension" ? ctx.extensionTask : syncTask;
  const provisioningAt = syncTask?.createdAt ?? ctx.grant?.validFrom;

  switch (item.status) {
    case "pending": {
      if (ctx.approvers?.awaitingBundle) {
        steps.push({ stage: "awaiting_bundle" });
      } else if (ctx.approvers?.step !== undefined && ctx.approvers.approvers !== undefined) {
        steps.push({
          stage: "awaiting_approval",
          step: ctx.approvers.step,
          stepsTotal: ctx.approvers.stepsTotal,
          approvers: toCurrentApprovers(ctx.approvers.approvers),
        });
      }
      return steps;
    }
    case "rejected": {
      return steps;
    }
    case "cancelled": {
      const reason: CancelReason = item.cancelReason ?? "author_cancelled";
      const at = ctx.cancelAudit?.occurredAt.toISOString() ?? detail.closedAt;
      steps.push({
        stage: "cancelled",
        ...(at !== undefined ? { at } : {}),
        reason,
        ...(ctx.cancelAudit?.comment !== undefined ? { comment: ctx.cancelAudit.comment } : {}),
      });
      return steps;
    }
    case "approved": {
      steps.push(toProvisioningStep(provisioningAt, metadataTask));
      return steps;
    }
    case "provisioned": {
      if (item.kind === "grant" || syncTask !== undefined) {
        steps.push(toProvisioningStep(provisioningAt, metadataTask));
      }
      const provisionedAt = (
        ctx.changedLevels?.at ??
        (syncTask?.status === "done" ? syncTask.finishedAt : undefined) ??
        (item.kind === "grant" ? ctx.grant?.validFrom : undefined) ??
        lastDecisionAt ??
        new Date(detail.createdAt)
      ).toISOString();
      const result = metadataTask?.result;
      const outcome =
        ctx.outcome ??
        (metadataTask?.status === "done" && isPlainRecord(result)
          ? asProvisionOutcome(result.result)
          : undefined);
      steps.push({
        stage: "provisioned",
        at: provisionedAt,
        ...(outcome !== undefined ? { outcome } : {}),
        ...(ctx.changedLevels
          ? {
              level: ctx.changedLevels.level,
              ...(ctx.changedLevels.previousLevel !== undefined
                ? { previousLevel: ctx.changedLevels.previousLevel }
                : {}),
            }
          : {}),
      });
      return steps;
    }
    case "failed": {
      steps.push(toProvisioningStep(provisioningAt, metadataTask));
      const reason =
        ctx.failedAudit?.reason ??
        (syncTask ? resolveTaskFailureReason(syncTask.result, syncTask.lastError) : "unknown");
      const failedAt = (ctx.failedAudit?.occurredAt ?? syncTask?.finishedAt)?.toISOString();
      steps.push({
        stage: "failed",
        ...(failedAt !== undefined ? { at: failedAt } : {}),
        reason,
        ...(metadataTask !== undefined ? { attempts: metadataTask.attempts } : {}),
      });
      return steps;
    }
  }
}

async function buildRequestTimelineDetail(
  db: RequestsDb,
  request: RequestRow,
  caller: Caller,
  options: RequestTimelineOptions,
): Promise<RequestDetail> {
  const detail = await buildRequestDetail(
    db,
    request,
    caller,
    options.identitySystemCode,
    (options.clock ?? systemClock).now(),
    options.systems,
  );
  const pendingItemIds = detail.items
    .filter((item) => item.status === "pending")
    .map((item) => item.id);

  const [approversByItemId, grantsByItemId] = await Promise.all([
    resolveApproversForItems(db, pendingItemIds, { clock: options.clock }),
    loadGrantsByItemId(db, detail.items),
  ]);

  const grantIds = [...new Set([...grantsByItemId.values()].map((grant) => grant.id))];
  const itemIds = detail.items.map((item) => String(item.id));
  const [syncTasks, auditCtx] = await Promise.all([
    loadLatestGrantSyncTasks(db, grantIds),
    loadItemAuditContext(db, itemIds, grantIds),
  ]);

  const items: RequestItemDetail[] = detail.items.map((item) => {
    const itemIdStr = String(item.id);
    const approvers = approversByItemId.get(item.id);
    const grant = grantsByItemId.get(item.id);
    const grantTasks = grant ? syncTasks.latestByGrantId.get(grant.id) : undefined;
    const extensionTaskId = auditCtx.extensionTaskByItemId.get(itemIdStr);
    const extensionTask =
      extensionTaskId === undefined ? undefined : syncTasks.activeByTaskId.get(extensionTaskId);
    const cancelAudit = auditCtx.cancelByItemId.get(itemIdStr);
    const failedAudit =
      auditCtx.failedByItemId.get(itemIdStr) ??
      (grant && item.kind !== "level" ? auditCtx.failedByGrantId.get(grant.id) : undefined);

    const currentStep = item.status === "pending" ? approvers?.step : undefined;
    const currentApprovers =
      item.status === "pending" && approvers?.approvers !== undefined
        ? toCurrentApprovers(approvers.approvers)
        : undefined;
    const canDecide =
      item.status === "pending" &&
      (approvers?.eligiblePersonIds.includes(caller.personId) ?? false);

    return {
      ...item,
      ...(grant !== undefined ? { grantId: Number(grant.id) } : {}),
      ...(currentStep !== undefined ? { currentStep } : {}),
      ...(currentApprovers !== undefined ? { currentApprovers } : {}),
      canDecide,
      timeline: buildItemTimeline(detail, item, {
        approvers,
        grant,
        syncTasks: grantTasks,
        extensionTaskId,
        extensionTask: extensionTask?.grantId === grant?.id ? extensionTask : undefined,
        outcome: auditCtx.outcomeByItemId.get(itemIdStr),
        levelTask: syncTasks.levelByItemId.get(itemIdStr),
        changedLevels: auditCtx.changedLevelsByItemId.get(itemIdStr),
        escalatedDecisions: auditCtx.escalatedDecisions,
        cancelAudit,
        failedAudit,
      }),
    };
  });

  return {
    ...detail,
    items,
  };
}

export async function getRequestTimelineDetail(
  db: RequestsDb,
  actor: Actor | null,
  id: number,
  options: RequestTimelineOptions,
): Promise<RequestDetail> {
  const caller = callerOf(actor);
  const request = await loadRequestRow(db, id);
  await assertCanReadRequest(db, request, caller);
  return buildRequestTimelineDetail(db, request, caller, options);
}
