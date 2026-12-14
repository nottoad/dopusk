import { type AppConfig, systemClock } from "@dopusk/config";
import type {
  AdminSettings,
  ArchiveRequestBody,
  CancelCommentBody,
  CancelReason,
  CatalogTerm,
  Coverage,
  CreateRequestBody,
  CreateRequestItemInput,
  RequestDetail,
  RequestItemDetail,
} from "@dopusk/contract";
import type { DB, DopuskDatabase, Entitlement, RequestItem } from "@dopusk/db";
import type { Selectable, Transaction } from "kysely";
import type { Actor } from "../actor";
import { autoApproveOwnerRequest } from "../approvals/service";
import {
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  type AuditedTransactionContext,
  type AuditLogger,
  type AuditReceipt,
  audit,
  auditedTransaction,
  flushTransactionAuditLogs,
} from "../audit";
import { recalculateRequestStatuses } from "../catalog";
import {
  bestCoverage,
  coversLevel,
  coversTerm,
  isBelowInherited,
  loadCoverageGraph,
  loadCoveringGrants,
} from "../catalog/coverage";
import { resolveRequestedLevel } from "../catalog/levels";
import { toTerm } from "../catalog/service";
import type { Clock } from "../clock";
import { findSystemConnection, getConnectorSchema } from "../connector-schemas";
import { AppError, type ValidationIssue } from "../errors";
import type { OutboxService, WorkerScheduleRegistration } from "../outbox";
import { getEffectiveSettings, getSettings } from "../settings";
import {
  type Caller,
  callerOf,
  lockRequestRow,
  mayArchiveRequest,
  PERSON_COLUMNS,
  type RequestPrincipal,
  type RequestRow,
  requireRequestPrincipal,
  requireUser,
  resolveRequestArchivability,
  toCaller,
} from "./common";
import {
  notifyAutoCancelled,
  notifyAwaitingApproval,
  notifyItemCancelledByRequester,
  notifyRecipient,
  notifySubmitted,
  type RequestNotifier,
} from "./notifications";
import { buildRequestDetail, stepsTotalOf } from "./read";

export interface RequestOptions {
  config?: Pick<AppConfig, "systems">;
  clock?: Clock;
  correlationId?: string;
  logger?: AuditLogger;
  secretValues?: readonly string[];
  identitySystemCode?: string;
  outbox?: OutboxService;
  notify: RequestNotifier;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const OPEN_GRANT_STATUSES = ["pending", "active", "revoking"] as const;
const AUTO_CANCEL_ACTOR: Actor = { kind: "system", login: "system" };
const AUTO_CANCEL_SCHEDULE_NAME = "requests.auto_cancel";
const DEFAULT_AUTO_CANCEL_CRON = "0 * * * *";

type EntitlementRow = Selectable<Entitlement> & { connector_type: string; system_code: string };
type ItemRow = Selectable<RequestItem>;
type RecordAudit = AuditedTransactionContext["audit"];

interface PreparedItem {
  index: number;
  entitlement: EntitlementRow;
  requestedUntil: Date | null;
  level: string | null;
}

interface ItemConflict {
  index: number;
  reason: "open_grant_exists" | "already_requested" | "level_below_inherited";
  reference: { index: number; entitlementId: number; grantId?: number; pendingItemId?: number };
}

// Decided per recipient, never per conflict: if the answer depended on which conflicts exist,
// a request mixing a known conflict with a probed item would tell hidden state apart.
export function mayKnowRecipientState(
  settings: AdminSettings,
  caller: Caller,
  beneficiaryId: string,
  beneficiaryOwnerId: string | null,
): boolean {
  return (
    beneficiaryId === String(caller.personId) ||
    beneficiaryOwnerId === String(caller.personId) ||
    caller.isAdmin ||
    (settings.accessVisibility === "all" && settings.requestVisibility === "all")
  );
}

// The refusal names the field the caller submitted: each item of a request, or the package.
export type ServiceAccountScope = "items" | "bundle";

export async function assertServiceIdentityAccounts(
  trx: Transaction<DB>,
  beneficiaryId: string,
  entitlementIds: readonly (number | string)[],
  systems: readonly AppConfig["systems"][number][] | undefined,
  scope: ServiceAccountScope,
): Promise<void> {
  const uniqueEntitlementIds = [...new Set(entitlementIds.map((id) => String(id)))];
  if (uniqueEntitlementIds.length === 0) {
    return;
  }

  const entRows = await trx
    .selectFrom("entitlement")
    .innerJoin("target_system", "target_system.id", "entitlement.system_id")
    .select([
      "entitlement.id",
      "entitlement.system_id",
      "target_system.connector_type",
      "target_system.code as system_code",
    ])
    .where("entitlement.id", "in", uniqueEntitlementIds)
    .execute();
  const byEntId = new Map(entRows.map((row) => [row.id, row]));

  const systemIds = [...new Set(entRows.map((row) => row.system_id))];
  const accounts =
    systemIds.length === 0
      ? []
      : await trx
          .selectFrom("external_account")
          .select("system_id")
          .where("person_id", "=", beneficiaryId)
          .where("system_id", "in", systemIds)
          .where("disabled_at", "is", null)
          .execute();
  const linkedSystemIds = new Set(accounts.map((row) => row.system_id));

  const missing: Array<{ index: number; entitlementId: number }> = [];
  for (const [index, entitlementId] of entitlementIds.entries()) {
    const ent = byEntId.get(String(entitlementId));
    if (!ent) {
      continue;
    }
    const connection = findSystemConnection(systems, ent.system_code, ent.connector_type);
    const schema = getConnectorSchema(ent.connector_type, connection);
    const isDerived = schema?.accountDirectory === "derived";
    const supportsCredentials = schema?.capabilities.includes("credentials") === true;
    if (isDerived || (!supportsCredentials && !linkedSystemIds.has(ent.system_id))) {
      missing.push({ index, entitlementId: Number(ent.id) });
    }
  }

  if (missing.length > 0) {
    throw new AppError("conflict", "The service identity has no linked account in this system", {
      reason: "service_account_missing",
      issues:
        scope === "bundle"
          ? [{ path: "bundleId", message: "service_account_missing" }]
          : missing.map((entry) => ({
              path: `items.${entry.index}.entitlementId`,
              message: "service_account_missing",
            })),
      items: missing,
    });
  }
}

async function assertRequestForOthersAllowed(
  trx: Transaction<DB>,
  settings: AdminSettings,
  principal: RequestPrincipal,
  caller: Caller,
): Promise<void> {
  // Both refusals precede the recipient lock and every conflict check. While requests are
  // visible only to participants, a refusal would reveal whether the recipient has a pending
  // item; admins read every request in that mode, so they may still request for others.
  if (settings.requestVisibility === "participants" && !caller.isAdmin) {
    throw new AppError("forbidden", "Requesting for another person is closed", {
      reason: "request_for_others_closed",
    });
  }
  if (!(await getEffectiveSettings(trx, principal)).requestForOthers) {
    throw new AppError("forbidden", "Requesting for another person is not allowed", {
      reason: "request_for_others_off",
    });
  }
}

export async function lockRequestBeneficiary(
  trx: Transaction<DB>,
  params: {
    principal: RequestPrincipal;
    caller: Caller;
    settings: AdminSettings;
    beneficiaryId: string;
    entitlementIds: readonly (number | string)[];
    systems: readonly AppConfig["systems"][number][] | undefined;
    scope: ServiceAccountScope;
  },
) {
  const { principal, caller, settings, beneficiaryId, entitlementIds, systems, scope } = params;
  const isOther = beneficiaryId !== String(principal.personId);
  const beneficiaryPreview = isOther
    ? await trx
        .selectFrom("person")
        .select(["id", "kind", "status", "owner_id"])
        .where("id", "=", beneficiaryId)
        .executeTakeFirst()
    : undefined;
  const isOwnServiceIdentityPreview =
    beneficiaryPreview?.kind === "service" &&
    beneficiaryPreview.owner_id === String(principal.personId);
  if (isOther && !isOwnServiceIdentityPreview) {
    await assertRequestForOthersAllowed(trx, settings, principal, caller);
  }
  if (
    beneficiaryPreview?.status === "active" &&
    beneficiaryPreview.kind === "service" &&
    beneficiaryPreview.owner_id !== null
  ) {
    // Reject missing service accounts and derived-account systems before acquiring row locks.
    await assertServiceIdentityAccounts(trx, beneficiaryId, entitlementIds, systems, scope);
  }
  // The recipient row lock serializes request creation for one recipient, so two
  // concurrent submissions cannot both pass the pending-item check below.
  const beneficiary = await trx
    .selectFrom("person")
    .select([...PERSON_COLUMNS, "owner_id"])
    .where("id", "=", beneficiaryId)
    .forUpdate()
    .executeTakeFirst();
  if (beneficiary?.status !== "active") {
    throw new AppError("validation", "Request validation failed", {
      issues: [
        {
          path: "beneficiaryId",
          message: beneficiary ? "Person is not active" : "Person not found",
        },
      ],
    });
  }
  const isOwnServiceIdentity =
    beneficiary.kind === "service" && beneficiary.owner_id === String(principal.personId);
  if (isOther && !isOwnServiceIdentity && isOwnServiceIdentityPreview) {
    await assertRequestForOthersAllowed(trx, settings, principal, caller);
  }
  if (beneficiary.kind === "service" && beneficiary.owner_id !== null) {
    await assertServiceIdentityAccounts(trx, beneficiaryId, entitlementIds, systems, scope);
  }
  return beneficiary;
}

function auditOptions(options: RequestOptions) {
  return {
    clock: options.clock,
    correlationId: options.correlationId,
    logger: options.logger,
    secretValues: options.secretValues,
  };
}

type ResolvedUntil = { until: Date | null } | { issue: ValidationIssue };

// Effective duration policy: `perpetual` permits no expiry (also the default when omitted);
// a maximum, when set, bounds an explicit expiry date. Days are counted as whole elapsed
// days, so an end-of-day date equal to the maximum passes.
export function resolveRequestedUntil(
  item: Pick<CreateRequestItemInput, "requestedUntil" | "perpetual">,
  term: CatalogTerm,
  now: Date,
  path: string,
): ResolvedUntil {
  const fieldPath = (field: string) => (path === "" ? field : `${path}.${field}`);
  const expiryPath = fieldPath("requestedUntil");
  if (item.perpetual === true) {
    if (item.requestedUntil !== undefined) {
      return {
        issue: {
          path: fieldPath("perpetual"),
          message: "Choose either an expiry date or no expiry",
        },
      };
    }
    if (!term.perpetual) {
      return {
        issue: { path: fieldPath("perpetual"), message: "This access requires an expiry date" },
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

export async function createRequest(
  db: DopuskDatabase,
  actor: Actor | null,
  input: CreateRequestBody,
  options: RequestOptions,
): Promise<RequestDetail> {
  const principal = requireRequestPrincipal(actor);
  const caller = toCaller(principal);
  if (input.items.length === 0) {
    throw new AppError("validation", "Request validation failed", {
      issues: [{ path: "items", message: "At least one item is required" }],
    });
  }
  return auditedTransaction(
    db,
    { actor: principal, ...auditOptions(options) },
    async ({ trx, audit: record, clock, correlationId }) => {
      const now = clock.now();
      const settings = await getSettings(trx);
      const beneficiaryId = String(input.beneficiaryId ?? principal.personId);
      const beneficiary = await lockRequestBeneficiary(trx, {
        principal,
        caller,
        settings,
        beneficiaryId,
        entitlementIds: input.items.map((item) => item.entitlementId),
        systems: options.config?.systems,
        scope: "items",
      });

      // Entitlement rows are locked in id order: a concurrent retirement either completes
      // first (and the retired access is rejected here) or cancels the items created here.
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
      const justification = input.justification?.trim() ?? "";
      const prepared: PreparedItem[] = [];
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
        const term = resolveRequestedUntil(item, toTerm(entitlement, settings), now, path);
        if ("issue" in term) {
          issues.push(term.issue);
          continue;
        }
        const connection = findSystemConnection(
          options.config?.systems,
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
      const privileged = prepared.some((item) => item.entitlement.approval_class === "privileged");
      if (justification === "" && (settings.justification === "always" || privileged)) {
        issues.push({ path: "justification", message: "Justification is required" });
      }
      if (issues.length > 0) {
        throw new AppError("validation", "Request validation failed", { issues });
      }

      const entitlementIds = prepared.map((item) => item.entitlement.id);
      const positions = prepared.map(({ entitlement }) => entitlement);
      const [grants, pendingItems, graph] = await Promise.all([
        trx
          .selectFrom("access_grant")
          .select(["id", "entitlement_id"])
          .where("person_id", "=", beneficiaryId)
          .where("status", "in", [...OPEN_GRANT_STATUSES])
          .where("entitlement_id", "in", entitlementIds)
          .execute(),
        trx
          .selectFrom("request_item")
          .innerJoin("request", "request.id", "request_item.request_id")
          .select(["request_item.id", "request_item.entitlement_id"])
          .where("request.beneficiary_id", "=", beneficiaryId)
          .where("request_item.status", "=", "pending")
          .where("request_item.entitlement_id", "in", entitlementIds)
          .execute(),
        loadCoverageGraph(
          trx,
          [...new Set(positions.map(({ system_id }) => system_id))],
          options.config?.systems,
        ),
      ]);
      const coverage = await loadCoveringGrants(
        trx,
        graph,
        positions,
        beneficiaryId,
        now,
        settings,
        caller,
      );
      const visibleCoverage = new Map<number, Coverage>();
      const auditCoverage = new Map<number, Coverage>();
      let requiresCoverageJustification = false;
      const conflicts: ItemConflict[] = [];
      for (const item of prepared) {
        const entitlementId = item.entitlement.id;
        const grant = grants.find((row) => row.entitlement_id === entitlementId);
        const pending = pendingItems.find((row) => row.entitlement_id === entitlementId);
        if (grant) {
          conflicts.push({
            index: item.index,
            reason: "open_grant_exists",
            reference: {
              index: item.index,
              entitlementId: Number(entitlementId),
              grantId: Number(grant.id),
            },
          });
        } else if (pending) {
          conflicts.push({
            index: item.index,
            reason: "already_requested",
            reference: {
              index: item.index,
              entitlementId: Number(entitlementId),
              pendingItemId: Number(pending.id),
            },
          });
        } else if (
          isBelowInherited(graph, entitlementId, item.level, coverage.all.get(entitlementId))
        ) {
          conflicts.push({
            index: item.index,
            reason: "level_below_inherited",
            reference: { index: item.index, entitlementId: Number(entitlementId) },
          });
        }

        const applicable = (coverage.all.get(entitlementId) ?? []).filter((candidate) =>
          coversLevel(candidate, item.level),
        );
        const visible = (coverage.visible.get(entitlementId) ?? []).filter((candidate) =>
          coversLevel(candidate, item.level),
        );
        const covered = bestCoverage(applicable);
        const shown = bestCoverage(visible);
        if (covered) auditCoverage.set(Number(entitlementId), covered);
        if (shown) visibleCoverage.set(Number(entitlementId), shown);
        if (visible.some((candidate) => coversTerm(candidate, item.requestedUntil))) {
          requiresCoverageJustification = true;
        }
      }
      if (conflicts.length > 0) {
        // One answer for any conflict, so neither its kind, its item nor an identifier leaks.
        if (!mayKnowRecipientState(settings, caller, beneficiaryId, beneficiary.owner_id)) {
          throw new AppError("conflict", "The request cannot be sent for this person", {
            reason: "request_unavailable",
          });
        }
        throw new AppError("conflict", "Requested access conflicts with the recipient's access", {
          reason: conflicts[0]?.reason,
          issues: conflicts.map((conflict) => ({
            path: `items.${conflict.index}.${conflict.reason === "level_below_inherited" ? "level" : "entitlementId"}`,
            message: conflict.reason,
          })),
          items: conflicts.map((conflict) => conflict.reference),
        });
      }
      if (justification === "" && requiresCoverageJustification) {
        throw new AppError("validation", "Justification is required", {
          issues: [{ path: "justification", message: "Justification is required" }],
        });
      }

      const request = await trx
        .insertInto("request")
        .values({
          kind: "access",
          author_id: String(principal.personId),
          beneficiary_id: beneficiaryId,
          justification,
          created_at: now,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      const items = await trx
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
      // Entitlements are unique within a request, so items map back to their inputs by id.
      const insertedByEntitlement = new Map(items.map((item) => [item.entitlement_id, item]));
      const notifiable = prepared.map((item) => ({
        id: insertedByEntitlement.get(item.entitlement.id)?.id ?? "",
        entitlementId: Number(item.entitlement.id),
        entitlementName: item.entitlement.name,
        requestedUntil: item.requestedUntil,
        stepsTotal: stepsTotalOf(item.entitlement, settings),
      }));
      const receipt = await record({
        action: AUDIT_ACTION.REQUEST_SENT,
        objectType: AUDIT_OBJECT_TYPE.REQUEST,
        objectId: Number(request.id),
        details: {
          beneficiaryId: Number(beneficiaryId),
          personName: beneficiary.full_name,
          items: notifiable.map((item) => {
            const cover = auditCoverage.get(item.entitlementId);
            return {
              itemId: Number(item.id),
              entitlementName: item.entitlementName,
              requestedUntil: item.requestedUntil?.toISOString() ?? null,
              ...(cover
                ? {
                    coveredBy: {
                      entitlementId: cover.by.id,
                      entitlementName: cover.by.name,
                      source: cover.source,
                      ...(cover.until ? { until: cover.until } : {}),
                    },
                  }
                : {}),
            };
          }),
        },
      });
      const automatic = await autoApproveOwnerRequest(
        { trx, actor: principal, clock, correlationId },
        {
          request,
          requesterName: requester.full_name,
          items,
          entitlements,
          settings,
          now,
          notify: options.notify,
          outbox: options.outbox,
          secretValues: options.secretValues,
        },
      );
      await notifyAwaitingApproval(
        trx,
        options.notify,
        { id: request.id, requesterName: requester.full_name },
        notifiable.filter((item) => !automatic.decidedItemIds.has(item.id)),
        clock,
      );
      await notifySubmitted(trx, options.notify, {
        id: request.id,
        authorId: Number(request.author_id),
        beneficiaryName: beneficiary.full_name,
        resources: notifiable.map((item) => item.entitlementName),
        requestedAt: now,
      });
      if (beneficiaryId !== request.author_id) {
        await notifyRecipient(
          trx,
          options.notify,
          {
            id: request.id,
            beneficiaryId: Number(beneficiaryId),
            requesterName: requester.full_name,
          },
          notifiable,
          now,
        );
      }

      const result = await buildRequestDetail(
        trx,
        automatic.decidedItemIds.size > 0 ? await lockRequestRow(trx, request.id) : request,
        caller,
      );
      for (const item of result.items) {
        const covered = visibleCoverage.get(item.entitlement.id);
        if (covered && item.status === "pending") item.covered = covered;
      }
      return { result, audits: [receipt, ...automatic.receipts] };
    },
  );
}

function assertAuthor(request: RequestRow, personId: number): void {
  if (request.author_id !== String(personId)) {
    throw new AppError("forbidden", "Only the requester can cancel", { reason: "author_only" });
  }
}

function normalizeComment(comment: string | undefined): string | undefined {
  const trimmed = comment?.trim();
  return trimmed ? trimmed : undefined;
}

async function lockItems(trx: Transaction<DB>, requestId: string): Promise<ItemRow[]> {
  return trx
    .selectFrom("request_item")
    .selectAll()
    .where("request_id", "=", requestId)
    .orderBy("id", "asc")
    .forUpdate()
    .execute();
}

async function firstDecision(
  trx: Transaction<DB>,
  requestId: string,
  itemId?: string,
): Promise<{ itemId: string; person: string } | undefined> {
  const query = trx
    .selectFrom("approval")
    .innerJoin("request_item", "request_item.id", "approval.request_item_id")
    .innerJoin("person", "person.id", "approval.approver_id")
    .select(["request_item.id as item_id", "person.full_name"])
    .where("request_item.request_id", "=", requestId);
  const row = await (itemId === undefined ? query : query.where("request_item.id", "=", itemId))
    .orderBy("approval.decided_at", "asc")
    .limit(1)
    .executeTakeFirst();
  return row ? { itemId: row.item_id, person: row.full_name } : undefined;
}

function alreadyDecided(decision: { itemId: string; person: string }): AppError {
  return new AppError("conflict", "Item already has a decision", {
    reason: "already_decided",
    itemId: Number(decision.itemId),
    person: decision.person,
  });
}

async function cancelItems(
  trx: Transaction<DB>,
  record: RecordAudit,
  items: readonly ItemRow[],
  context: { requestId: number; reason: CancelReason; comment?: string },
): Promise<{ cancelled: { id: string; entitlementName: string }[]; receipts: AuditReceipt[] }> {
  const names = await trx
    .selectFrom("entitlement")
    .select(["id", "name"])
    .where(
      "id",
      "in",
      items.map((item) => item.entitlement_id),
    )
    .execute();
  const nameOf = new Map(names.map((row) => [row.id, row.name]));
  await trx
    .updateTable("request_item")
    .set({ status: "cancelled", cancel_reason: context.reason })
    .where(
      "id",
      "in",
      items.map((item) => item.id),
    )
    .execute();
  const cancelled: { id: string; entitlementName: string }[] = [];
  const receipts: AuditReceipt[] = [];
  for (const item of items) {
    const entitlementName = nameOf.get(item.entitlement_id) ?? "";
    cancelled.push({ id: item.id, entitlementName });
    receipts.push(
      await record({
        action: AUDIT_ACTION.REQUEST_ITEM_CANCELLED,
        objectType: AUDIT_OBJECT_TYPE.REQUEST_ITEM,
        objectId: Number(item.id),
        details: {
          requestId: context.requestId,
          entitlementName,
          reason: context.reason,
          ...(context.comment !== undefined ? { comment: context.comment } : {}),
        },
      }),
    );
  }
  return { cancelled, receipts };
}

export async function archiveRequest(
  db: DopuskDatabase,
  actor: Actor | null,
  id: number,
  input: ArchiveRequestBody,
  options: {
    clock: Clock;
    correlationId?: string;
    secretValues?: readonly string[];
    identitySystemCode: string;
  },
): Promise<RequestDetail> {
  const user = requireUser(actor);
  return auditedTransaction(
    db,
    { actor: user, ...options },
    async ({ trx, audit: record, clock }) => {
      const request = await lockRequestRow(trx, String(id));
      const caller = callerOf(user);
      if (!mayArchiveRequest(request, caller)) {
        throw new AppError("forbidden", "Only a participant or administrator can archive", {
          reason: "archive_not_allowed",
        });
      }
      const archivability = await resolveRequestArchivability(
        trx,
        request,
        options.identitySystemCode,
      );
      if (!archivability.archivable) {
        throw new AppError("conflict", "Request cannot be archived", { reason: "not_archivable" });
      }
      const comment = input.comment?.trim() ?? "";
      if (archivability.commentRequired && !comment) {
        throw new AppError("validation", "Comment is required", {
          issues: [{ path: "comment", message: "Comment is required" }],
        });
      }
      const updated = await trx
        .updateTable("request")
        .set({ archived_at: clock.now() })
        .where("id", "=", request.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      const receipt = await record({
        action: AUDIT_ACTION.REQUEST_ARCHIVED,
        objectType: AUDIT_OBJECT_TYPE.REQUEST,
        objectId: Number(request.id),
        details: comment ? { comment } : {},
      });
      return {
        result: await buildRequestDetail(trx, updated, caller, options.identitySystemCode),
        audit: receipt,
      };
    },
  );
}

export async function cancelRequest(
  db: DopuskDatabase,
  actor: Actor | null,
  id: number,
  input: CancelCommentBody,
  options: RequestOptions,
): Promise<RequestDetail> {
  const user = requireUser(actor);
  return auditedTransaction(
    db,
    { actor: user, ...auditOptions(options) },
    async ({ trx, audit: record, clock }) => {
      const now = clock.now();
      const request = await lockRequestRow(trx, String(id));
      assertAuthor(request, user.personId);
      const pending = (await lockItems(trx, request.id)).filter(
        (item) => item.status === "pending",
      );
      const decision = await firstDecision(trx, request.id);
      const comment = normalizeComment(input.comment);
      if (decision) {
        throw alreadyDecided(decision);
      }
      if (request.closed_at !== null || pending.length === 0) {
        throw new AppError("conflict", "Request has nothing to cancel", {
          reason: "nothing_to_cancel",
        });
      }

      const [requester, beneficiary] = await Promise.all([
        trx
          .selectFrom("person")
          .select(PERSON_COLUMNS)
          .where("id", "=", request.author_id)
          .executeTakeFirstOrThrow(),
        trx
          .selectFrom("person")
          .select(PERSON_COLUMNS)
          .where("id", "=", request.beneficiary_id)
          .executeTakeFirstOrThrow(),
      ]);
      const requestReceipt = await record({
        action: AUDIT_ACTION.REQUEST_CANCELLED,
        objectType: AUDIT_OBJECT_TYPE.REQUEST,
        objectId: Number(request.id),
        details: {
          reason: "author_cancelled",
          personName: beneficiary.full_name,
          itemIds: pending.map((item) => Number(item.id)),
          ...(comment !== undefined ? { comment } : {}),
        },
      });
      const { cancelled, receipts } = await cancelItems(trx, record, pending, {
        requestId: Number(request.id),
        reason: "author_cancelled",
        ...(comment !== undefined ? { comment } : {}),
      });
      await recalculateRequestStatuses(trx, [request.id], now);
      await notifyItemCancelledByRequester(
        trx,
        options.notify,
        {
          requestId: Number(request.id),
          requesterName: requester.full_name,
          beneficiaryId: Number(request.beneficiary_id),
          isSelfRequest: request.beneficiary_id === request.author_id,
          cancelledAt: now,
        },
        cancelled,
      );
      return {
        result: await buildRequestDetail(
          trx,
          await lockRequestRow(trx, request.id),
          callerOf(user),
          options.identitySystemCode,
        ),
        audits: [requestReceipt, ...receipts],
      };
    },
  );
}

export async function cancelRequestItem(
  db: DopuskDatabase,
  actor: Actor | null,
  itemId: number,
  input: CancelCommentBody,
  options: RequestOptions,
): Promise<RequestItemDetail> {
  const user = requireUser(actor);
  return auditedTransaction(
    db,
    { actor: user, ...auditOptions(options) },
    async ({ trx, audit: record, clock }) => {
      const now = clock.now();
      const pointer = await trx
        .selectFrom("request_item")
        .select(["id", "request_id"])
        .where("id", "=", String(itemId))
        .executeTakeFirst();
      if (!pointer) {
        throw new AppError("not_found", "Request item not found");
      }
      // The request is locked first, like the whole-request cancellation does.
      const request = await lockRequestRow(trx, pointer.request_id);
      assertAuthor(request, user.personId);
      if (request.bundle_id !== null) {
        throw new AppError("conflict", "An access package request is cancelled as a whole", {
          reason: "bundle_request_item",
        });
      }
      const item = await trx
        .selectFrom("request_item")
        .selectAll()
        .where("id", "=", pointer.id)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const decision = await firstDecision(trx, request.id, item.id);
      const comment = normalizeComment(input.comment);
      if (decision) {
        throw alreadyDecided(decision);
      }
      if (request.closed_at !== null || item.status !== "pending") {
        throw new AppError("conflict", "Item has nothing to cancel", {
          reason: "nothing_to_cancel",
        });
      }

      const { cancelled, receipts } = await cancelItems(trx, record, [item], {
        requestId: Number(request.id),
        reason: "author_cancelled",
        ...(comment !== undefined ? { comment } : {}),
      });
      await recalculateRequestStatuses(trx, [request.id], now);
      const requester = await trx
        .selectFrom("person")
        .select(PERSON_COLUMNS)
        .where("id", "=", request.author_id)
        .executeTakeFirstOrThrow();
      await notifyItemCancelledByRequester(
        trx,
        options.notify,
        {
          requestId: Number(request.id),
          requesterName: requester.full_name,
          beneficiaryId: Number(request.beneficiary_id),
          isSelfRequest: request.beneficiary_id === request.author_id,
          cancelledAt: now,
        },
        cancelled,
      );
      const detail = await buildRequestDetail(
        trx,
        await lockRequestRow(trx, request.id),
        callerOf(user),
      );
      const cancelledItem = detail.items.find((entry) => entry.id === Number(item.id));
      const [receipt] = receipts;
      if (!cancelledItem || !receipt) {
        throw new AppError("internal", "Cancelled item not found");
      }
      return { result: cancelledItem, audit: receipt };
    },
  );
}

interface AutoCancelContext {
  cutoff: Date;
  days: number;
  clock: Clock;
  correlationId: string;
  logger?: AuditLogger;
  secretValues?: readonly string[];
  notify: RequestNotifier;
}

// Not `auditedTransaction`: a request closed by someone else after the candidate query
// leaves the transaction without an audit receipt.
async function autoCancelRequest(
  db: DopuskDatabase,
  requestId: string,
  context: AutoCancelContext,
): Promise<boolean> {
  let capturedTrx: Transaction<DB> | undefined;
  const cancelled = await db.transaction().execute(async (trx) => {
    capturedTrx = trx;
    const request = await lockRequestRow(trx, requestId);
    const pending = (await lockItems(trx, request.id)).filter((item) => item.status === "pending");
    if (
      request.closed_at !== null ||
      request.created_at > context.cutoff ||
      pending.length === 0 ||
      (await firstDecision(trx, request.id)) !== undefined
    ) {
      return false;
    }
    const now = context.clock.now();
    const auditWrite = {
      clock: context.clock,
      correlationId: context.correlationId,
      secretValues: context.secretValues,
    };
    const { cancelled: items } = await cancelItems(
      trx,
      (input) => audit(trx, AUTO_CANCEL_ACTOR, input, auditWrite),
      pending,
      { requestId: Number(request.id), reason: "auto_cancel_timeout" },
    );
    await recalculateRequestStatuses(trx, [request.id], now);
    const requester = await trx
      .selectFrom("person")
      .select(PERSON_COLUMNS)
      .where("id", "=", request.author_id)
      .executeTakeFirstOrThrow();
    await notifyAutoCancelled(trx, context.notify, {
      requestId: Number(request.id),
      requesterId: Number(request.author_id),
      requesterName: requester.full_name,
      cancelledAt: now,
      days: context.days,
    });
    await audit(
      trx,
      AUTO_CANCEL_ACTOR,
      {
        action: AUDIT_ACTION.REQUEST_AUTO_CANCELLED,
        objectType: AUDIT_OBJECT_TYPE.REQUEST,
        objectId: Number(request.id),
        correlationId: context.correlationId,
        details: {
          reason: "auto_cancel_timeout",
          days: context.days,
          itemIds: items.map((item) => Number(item.id)),
        },
      },
      auditWrite,
    );
    return true;
  });
  if (cancelled && capturedTrx) {
    flushTransactionAuditLogs(capturedTrx, context.logger);
  }
  return cancelled;
}

// Scheduled job: requests without any decision older than `autoCancelDays` are cancelled
// once; 0 turns the job off.
export async function autoCancelRequests(
  db: DopuskDatabase,
  options: RequestOptions,
): Promise<number> {
  const clock = options.clock ?? systemClock;
  const days = (await getSettings(db)).autoCancelDays;
  if (days === 0) {
    return 0;
  }
  const context: AutoCancelContext = {
    cutoff: new Date(clock.now().getTime() - days * DAY_MS),
    days,
    clock,
    correlationId: options.correlationId ?? crypto.randomUUID(),
    logger: options.logger,
    secretValues: options.secretValues,
    notify: options.notify,
  };
  const candidates = await db
    .selectFrom("request")
    .select("id")
    .where("kind", "in", ["access", "onboarding"])
    .where("closed_at", "is", null)
    .where("created_at", "<=", context.cutoff)
    .where((eb) =>
      eb.and([
        eb.exists(
          eb
            .selectFrom("request_item")
            .select("request_item.id")
            .whereRef("request_item.request_id", "=", "request.id")
            .where("request_item.status", "=", "pending"),
        ),
        eb.not(
          eb.exists(
            eb
              .selectFrom("approval")
              .innerJoin("request_item", "request_item.id", "approval.request_item_id")
              .select("approval.id")
              .whereRef("request_item.request_id", "=", "request.id"),
          ),
        ),
      ]),
    )
    .orderBy("id", "asc")
    .execute();

  let cancelled = 0;
  for (const candidate of candidates) {
    if (await autoCancelRequest(db, candidate.id, context)) {
      cancelled += 1;
    }
  }
  return cancelled;
}

export function createAutoCancelSchedule(
  options: Omit<RequestOptions, "clock"> & { cron?: string },
): WorkerScheduleRegistration {
  const { cron = DEFAULT_AUTO_CANCEL_CRON, ...requestOptions } = options;
  return {
    name: AUTO_CANCEL_SCHEDULE_NAME,
    cron,
    handler: async (ctx) => {
      await autoCancelRequests(ctx.db, { ...requestOptions, clock: ctx.clock });
    },
  };
}
