import { systemClock } from "@dopusk/config";
import {
  type CreateRecertificationCampaignBody,
  DEFAULT_LIST_LIMIT,
  type DecideRecertificationItemBody,
  grantStatusSchema,
  MAX_LIST_LIMIT,
  MAX_RECERTIFICATION_NOTE_LENGTH,
  MAX_RECERTIFICATION_TITLE_LENGTH,
  type RecertificationCampaign,
  type RecertificationCampaignsQuery,
  type RecertificationDecision,
  type RecertificationItem,
  type RecertificationItemStatus,
  type RecertificationTasksQuery,
  recertificationCampaignStatusSchema,
  recertificationItemStatusSchema,
} from "@dopusk/contract";
import type { DB, DopuskDatabase, Person } from "@dopusk/db";
import { type ExpressionBuilder, type Nullable, sql, type Transaction } from "kysely";
import type { Actor } from "../actor";
import {
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  type AuditLogger,
  type AuditReceipt,
  audit,
  auditedTransaction,
  discardTransactionAuditLogs,
  flushTransactionAuditLogs,
  type RecordAuditInput,
} from "../audit";
import { requireAdmin, type UserActor } from "../auth";
import type { Clock } from "../clock";
import { AppError } from "../errors";
import { ExtensionBusyError, type ExtensionNotifier, waitForExtensionHolders } from "../extension";
import { grantChangeAuthority } from "../grants/change";
import { releaseSources } from "../grants/sources";
import type { ListPage } from "../list";
import { withDeadlockRetry } from "../offboarding/service";
import type { OutboxService } from "../outbox";
import { requireUser, toPersonSummary } from "../requests/common";
import { getSettings } from "../settings";

const DAY_MS = 86_400_000;
const MAX_DECISION_TRIES = 3;
const MAX_PG_BIGINT = 9_223_372_036_854_775_807n;
const SYSTEM_ACTOR: Actor = { kind: "system", login: "system" };

type RecertDb = DopuskDatabase | Transaction<DB>;
type ItemEb = ExpressionBuilder<
  DB & { holder: Person } & { decider: Nullable<Person> },
  | "recertification_item"
  | "access_grant"
  | "entitlement"
  | "target_system"
  | "holder"
  | "recertification_campaign"
  | "decider"
>;

export interface RecertificationOptions {
  clock?: Clock;
  correlationId?: string;
  logger?: AuditLogger;
  secretValues?: readonly string[];
}

export interface RecertificationDecisionOptions extends RecertificationOptions {
  outbox: OutboxService;
  notify?: ExtensionNotifier;
}

export interface RecertificationRunResult {
  enabled: boolean;
  createdCampaignId: number | null;
}

// A transaction that flushes its audit events after commit, as auditedTransaction does. A skipped
// decision and a check that finds nothing to do record no event, which auditedTransaction refuses.
async function inTransaction<T>(
  db: DopuskDatabase,
  logger: AuditLogger | undefined,
  fn: (trx: Transaction<DB>) => Promise<T>,
): Promise<T> {
  let used: Transaction<DB> | undefined;
  try {
    const result = await db.transaction().execute(async (trx) => {
      used = trx;
      return fn(trx);
    });
    if (used) {
      flushTransactionAuditLogs(used, logger);
    }
    return result;
  } catch (error) {
    if (used) {
      discardTransactionAuditLogs(used);
    }
    throw error;
  }
}

function normalizeId(id: number, subject: string): string {
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new AppError("validation", `Invalid ${subject} ID`, {
      issues: [{ path: "id", message: "Expected a positive integer" }],
    });
  }
  return String(id);
}

function normalizeTitle(raw: string): string {
  const title = raw.trim();
  if (title.length === 0 || title.length > MAX_RECERTIFICATION_TITLE_LENGTH) {
    throw new AppError("validation", "Invalid campaign title", {
      issues: [
        { path: "title", message: `Expected 1 to ${MAX_RECERTIFICATION_TITLE_LENGTH} characters` },
      ],
    });
  }
  return title;
}

function normalizeNote(raw: string | undefined): string | undefined {
  const note = raw?.trim();
  if (note !== undefined && note.length > MAX_RECERTIFICATION_NOTE_LENGTH) {
    throw new AppError("validation", "Invalid decision note", {
      issues: [
        { path: "note", message: `Expected at most ${MAX_RECERTIFICATION_NOTE_LENGTH} characters` },
      ],
    });
  }
  return note ? note : undefined;
}

function pageLimit(limit: number | undefined): number {
  return Math.min(Math.max(1, limit ?? DEFAULT_LIST_LIMIT), MAX_LIST_LIMIT);
}

function invalidCursor(): AppError {
  return new AppError("validation", "Invalid pagination cursor", {
    issues: [{ path: "cursor", message: "Invalid pagination cursor" }],
  });
}

function decodeCursor(raw: string): string {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    const id =
      typeof parsed === "object" && parsed !== null && "id" in parsed ? parsed.id : undefined;
    if (typeof id === "string" && /^[1-9][0-9]*$/.test(id) && BigInt(id) <= MAX_PG_BIGINT) {
      return id;
    }
  } catch {
    // Reported below as an invalid cursor.
  }
  throw invalidCursor();
}

function encodeCursor(id: string): string {
  return Buffer.from(JSON.stringify({ id }), "utf8").toString("base64url");
}

type CampaignScope =
  | { kind: "all" }
  | { kind: "system"; systemId: string }
  | { kind: "entitlement"; entitlementId: string };

interface CampaignDraft {
  title: string;
  scope: CampaignScope;
  dueAt: Date;
  createdByPersonId: string | null;
}

async function insertCampaign(
  trx: Transaction<DB>,
  draft: CampaignDraft,
  now: Date,
): Promise<{ id: string; itemCount: number }> {
  const campaign = await trx
    .insertInto("recertification_campaign")
    .values({
      title: draft.title,
      scope_kind: draft.scope.kind,
      system_id: draft.scope.kind === "system" ? draft.scope.systemId : null,
      entitlement_id: draft.scope.kind === "entitlement" ? draft.scope.entitlementId : null,
      status: "open",
      due_at: draft.dueAt,
      created_by_person_id: draft.createdByPersonId,
      created_at: now,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const campaignId = campaign.id;

  const inserted = await trx
    .insertInto("recertification_item")
    .columns(["campaign_id", "grant_id", "person_id", "entitlement_id", "created_at"])
    .expression((eb) => {
      let grants = eb
        .selectFrom("access_grant")
        .innerJoin("entitlement", "entitlement.id", "access_grant.entitlement_id")
        .where("access_grant.status", "=", "active");
      if (draft.scope.kind === "system") {
        grants = grants.where("entitlement.system_id", "=", draft.scope.systemId);
      } else if (draft.scope.kind === "entitlement") {
        grants = grants.where("access_grant.entitlement_id", "=", draft.scope.entitlementId);
      }
      return grants.select([
        sql`${campaignId}::bigint`.as("campaign_id"),
        "access_grant.id as grant_id",
        "access_grant.person_id",
        "access_grant.entitlement_id",
        sql`${now.toISOString()}::timestamptz`.as("created_at"),
      ]);
    })
    .execute();
  return { id: campaignId, itemCount: Number(inserted[0]?.numInsertedOrUpdatedRows ?? 0) };
}

function recordCampaignCreated(
  record: (input: RecordAuditInput) => Promise<AuditReceipt>,
  campaign: { id: string; itemCount: number },
  draft: CampaignDraft,
): Promise<AuditReceipt> {
  return record({
    action: AUDIT_ACTION.RECERTIFICATION_CAMPAIGN_CREATED,
    objectType: AUDIT_OBJECT_TYPE.RECERTIFICATION_CAMPAIGN,
    objectId: Number(campaign.id),
    details: {
      title: draft.title,
      scopeKind: draft.scope.kind,
      ...(draft.scope.kind === "system" ? { systemId: Number(draft.scope.systemId) } : {}),
      ...(draft.scope.kind === "entitlement"
        ? { entitlementId: Number(draft.scope.entitlementId) }
        : {}),
      dueAt: draft.dueAt.toISOString(),
      itemCount: campaign.itemCount,
      source: draft.createdByPersonId === null ? "periodic" : "manual",
    },
  });
}

const CAMPAIGN_COLUMNS = [
  "recertification_campaign.id",
  "recertification_campaign.title",
  "recertification_campaign.scope_kind",
  "recertification_campaign.system_id",
  "recertification_campaign.entitlement_id",
  "recertification_campaign.status",
  "recertification_campaign.due_at",
  "recertification_campaign.created_at",
  "recertification_campaign.completed_at",
  "recertification_campaign.cancelled_at",
  "target_system.code as system_code",
  "target_system.name as system_name",
  "entitlement.code as entitlement_code",
  "entitlement.name as entitlement_name",
  "entitlement_system.id as entitlement_system_id",
  "entitlement_system.code as entitlement_system_code",
  "entitlement_system.name as entitlement_system_name",
  "creator.id as creator_id",
  "creator.login as creator_login",
  "creator.full_name as creator_full_name",
] as const;

function campaignSource(db: RecertDb) {
  return db
    .selectFrom("recertification_campaign")
    .leftJoin("target_system", "target_system.id", "recertification_campaign.system_id")
    .leftJoin("entitlement", "entitlement.id", "recertification_campaign.entitlement_id")
    .leftJoin(
      "target_system as entitlement_system",
      "entitlement_system.id",
      "entitlement.system_id",
    )
    .leftJoin("person as creator", "creator.id", "recertification_campaign.created_by_person_id");
}

async function fetchCampaign(db: RecertDb, campaignId: string) {
  return campaignSource(db)
    .select(CAMPAIGN_COLUMNS)
    .where("recertification_campaign.id", "=", campaignId)
    .executeTakeFirstOrThrow();
}

type CampaignRow = Awaited<ReturnType<typeof fetchCampaign>>;

async function loadCounts(
  db: RecertDb,
  campaignIds: readonly string[],
): Promise<Map<string, RecertificationCampaign["counts"]>> {
  const counts = new Map<string, RecertificationCampaign["counts"]>();
  for (const campaignId of campaignIds) {
    counts.set(campaignId, { total: 0, pending: 0, confirmed: 0, revoked: 0, skipped: 0 });
  }
  if (campaignIds.length === 0) {
    return counts;
  }
  const rows = await db
    .selectFrom("recertification_item")
    .select((eb) => ["campaign_id", "status", eb.fn.countAll<string>().as("count")])
    .where("campaign_id", "in", [...campaignIds])
    .groupBy(["campaign_id", "status"])
    .execute();
  for (const row of rows) {
    const entry = counts.get(row.campaign_id);
    if (entry) {
      entry.total += Number(row.count);
      entry[recertificationItemStatusSchema.parse(row.status)] = Number(row.count);
    }
  }
  return counts;
}

function toCampaign(
  row: CampaignRow,
  counts: RecertificationCampaign["counts"] | undefined,
): RecertificationCampaign {
  const base = {
    id: Number(row.id),
    title: row.title,
    status: recertificationCampaignStatusSchema.parse(row.status),
    dueAt: row.due_at.toISOString(),
    createdAt: row.created_at.toISOString(),
    ...(row.completed_at !== null ? { completedAt: row.completed_at.toISOString() } : {}),
    ...(row.cancelled_at !== null ? { cancelledAt: row.cancelled_at.toISOString() } : {}),
    ...(row.creator_id !== null
      ? {
          createdBy: {
            id: Number(row.creator_id),
            login: row.creator_login ?? "",
            fullName: row.creator_full_name ?? "",
          },
        }
      : {}),
    counts: counts ?? { total: 0, pending: 0, confirmed: 0, revoked: 0, skipped: 0 },
  };
  if (row.scope_kind === "system") {
    return {
      ...base,
      scope: {
        kind: "system",
        systemId: Number(row.system_id),
        systemCode: row.system_code ?? "",
        systemName: row.system_name ?? "",
      },
    };
  }
  if (row.scope_kind === "entitlement") {
    return {
      ...base,
      scope: {
        kind: "entitlement",
        entitlementId: Number(row.entitlement_id),
        entitlementCode: row.entitlement_code ?? "",
        entitlementName: row.entitlement_name ?? "",
        systemId: Number(row.entitlement_system_id),
        systemCode: row.entitlement_system_code ?? "",
        systemName: row.entitlement_system_name ?? "",
      },
    };
  }
  return { ...base, scope: { kind: "all" } };
}

async function loadCampaign(db: RecertDb, campaignId: string): Promise<RecertificationCampaign> {
  const row = await fetchCampaign(db, campaignId);
  return toCampaign(row, (await loadCounts(db, [campaignId])).get(campaignId));
}

async function completeIfDecided(
  trx: Transaction<DB>,
  campaignId: string,
  now: Date,
  record: (input: RecordAuditInput) => Promise<AuditReceipt>,
): Promise<AuditReceipt | undefined> {
  const completed = await trx
    .updateTable("recertification_campaign")
    .set({ status: "completed", completed_at: now })
    .where("id", "=", campaignId)
    .where("status", "=", "open")
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom("recertification_item")
            .select("id")
            .whereRef("recertification_item.campaign_id", "=", "recertification_campaign.id")
            .where("recertification_item.status", "=", "pending"),
        ),
      ),
    )
    .returning("title")
    .executeTakeFirst();
  if (!completed) {
    return undefined;
  }
  const counts = (await loadCounts(trx, [campaignId])).get(campaignId);
  return record({
    action: AUDIT_ACTION.RECERTIFICATION_CAMPAIGN_COMPLETED,
    objectType: AUDIT_OBJECT_TYPE.RECERTIFICATION_CAMPAIGN,
    objectId: Number(campaignId),
    details: {
      title: completed.title,
      total: counts?.total ?? 0,
      confirmed: counts?.confirmed ?? 0,
      revoked: counts?.revoked ?? 0,
      skipped: counts?.skipped ?? 0,
    },
  });
}

const ITEM_COLUMNS = [
  "recertification_item.id",
  "recertification_item.campaign_id",
  "recertification_item.status",
  "recertification_item.decided_at",
  "recertification_item.decision_note",
  "recertification_item.created_at",
  "recertification_campaign.title as campaign_title",
  "recertification_campaign.due_at as campaign_due_at",
  "access_grant.id as grant_id",
  "access_grant.status as grant_status",
  "access_grant.level as grant_level",
  "access_grant.valid_from as grant_valid_from",
  "access_grant.expires_at as grant_expires_at",
  "access_grant.person_id as holder_id",
  "entitlement.id as entitlement_id",
  "entitlement.code as entitlement_code",
  "entitlement.name as entitlement_name",
  "target_system.id as system_id",
  "target_system.code as system_code",
  "target_system.name as system_name",
  "target_system.mark as system_mark",
  "target_system.icon_at as system_icon_at",
  "holder.login as holder_login",
  "holder.full_name as holder_full_name",
  "holder.kind as holder_kind",
  "holder.status as holder_status",
  "holder.title as holder_title",
  "holder.team as holder_team",
  "decider.id as decider_id",
  "decider.login as decider_login",
  "decider.full_name as decider_full_name",
] as const;

function itemSource(db: RecertDb) {
  return db
    .selectFrom("recertification_item")
    .innerJoin("access_grant", "access_grant.id", "recertification_item.grant_id")
    .innerJoin("entitlement", "entitlement.id", "recertification_item.entitlement_id")
    .innerJoin("target_system", "target_system.id", "entitlement.system_id")
    .innerJoin("person as holder", "holder.id", "access_grant.person_id")
    .innerJoin(
      "recertification_campaign",
      "recertification_campaign.id",
      "recertification_item.campaign_id",
    )
    .leftJoin("person as decider", "decider.id", "recertification_item.decided_by_person_id");
}

async function fetchItem(db: RecertDb, itemId: string) {
  return itemSource(db)
    .select(ITEM_COLUMNS)
    .where("recertification_item.id", "=", itemId)
    .executeTakeFirstOrThrow();
}

type ItemRow = Awaited<ReturnType<typeof fetchItem>>;

function toItem(row: ItemRow): RecertificationItem {
  return {
    id: Number(row.id),
    campaignId: Number(row.campaign_id),
    campaignTitle: row.campaign_title,
    campaignDueAt: row.campaign_due_at.toISOString(),
    status: recertificationItemStatusSchema.parse(row.status),
    grant: {
      id: Number(row.grant_id),
      status: grantStatusSchema.parse(row.grant_status),
      ...(row.grant_level !== null ? { level: row.grant_level } : {}),
      validFrom: row.grant_valid_from.toISOString(),
      ...(row.grant_expires_at !== null ? { expiresAt: row.grant_expires_at.toISOString() } : {}),
    },
    person: toPersonSummary({
      id: row.holder_id,
      login: row.holder_login,
      full_name: row.holder_full_name,
      kind: row.holder_kind,
      status: row.holder_status,
      title: row.holder_title,
      team: row.holder_team,
    }),
    entitlement: {
      id: Number(row.entitlement_id),
      code: row.entitlement_code,
      name: row.entitlement_name,
    },
    system: {
      id: Number(row.system_id),
      code: row.system_code,
      name: row.system_name,
      mark: row.system_mark,
      ...(row.system_icon_at !== null ? { iconAt: row.system_icon_at.toISOString() } : {}),
    },
    ...(row.decider_id !== null
      ? {
          decidedBy: {
            id: Number(row.decider_id),
            login: row.decider_login ?? "",
            fullName: row.decider_full_name ?? "",
          },
        }
      : {}),
    ...(row.decided_at !== null ? { decidedAt: row.decided_at.toISOString() } : {}),
    ...(row.decision_note !== null ? { decisionNote: row.decision_note } : {}),
    createdAt: row.created_at.toISOString(),
  };
}

// Option B2 of #109: item owners decide, system owners decide an item without another item owner,
// and admins decide everything. Nobody decides their own access or that of a service identity they
// own.
function deciderFilter(eb: ItemEb, decider: { personId: string; isAdmin: boolean }) {
  const notOwn = eb.and([
    eb("access_grant.person_id", "!=", decider.personId),
    eb("holder.owner_id", "is distinct from", decider.personId),
  ]);
  if (decider.isAdmin) {
    return notOwn;
  }
  const otherItemOwners = eb
    .selectFrom("entitlement_owner")
    .innerJoin("person as item_owner", "item_owner.id", "entitlement_owner.person_id")
    .select("entitlement_owner.person_id")
    .whereRef("entitlement_owner.entitlement_id", "=", "recertification_item.entitlement_id")
    .where("item_owner.status", "=", "active")
    .whereRef("entitlement_owner.person_id", "<>", "access_grant.person_id")
    .whereRef("entitlement_owner.person_id", "is distinct from", "holder.owner_id");
  const systemOwners = eb
    .selectFrom("system_owner")
    .innerJoin("person as owner", "owner.id", "system_owner.person_id")
    .select("system_owner.person_id")
    .whereRef("system_owner.system_id", "=", "target_system.id")
    .where("owner.status", "=", "active");
  return eb.and([
    notOwn,
    eb.or([
      eb.exists(otherItemOwners.where("entitlement_owner.person_id", "=", decider.personId)),
      eb.and([
        eb.not(eb.exists(otherItemOwners)),
        eb.exists(systemOwners.where("system_owner.person_id", "=", decider.personId)),
      ]),
    ]),
  ]);
}

export async function createRecertificationCampaign(
  db: DopuskDatabase,
  actor: Actor | null,
  body: CreateRecertificationCampaignBody,
  options: RecertificationOptions = {},
): Promise<RecertificationCampaign> {
  const admin = requireAdmin(actor);
  const title = normalizeTitle(body.title);
  const clock = options.clock ?? systemClock;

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
      const now = clock.now();
      const settings = await getSettings(trx);
      if (!settings.recertificationEnabled) {
        throw new AppError("conflict", "Recertification is disabled in the settings", {
          reason: "recertification_disabled",
        });
      }
      const dueAt =
        body.dueAt === undefined
          ? new Date(now.getTime() + settings.recertificationDueDays * DAY_MS)
          : new Date(body.dueAt);
      if (Number.isNaN(dueAt.getTime()) || dueAt.getTime() <= now.getTime()) {
        throw new AppError("validation", "Invalid campaign due date", {
          issues: [{ path: "dueAt", message: "Expected a future moment" }],
        });
      }

      let scope: CampaignScope;
      if (body.scope?.kind === "system") {
        const system = await trx
          .selectFrom("target_system")
          .select("id")
          .where("id", "=", normalizeId(body.scope.systemId, "system"))
          .executeTakeFirst();
        if (!system) {
          throw new AppError("not_found", "Target system not found");
        }
        scope = { kind: "system", systemId: system.id };
      } else if (body.scope?.kind === "entitlement") {
        const entitlement = await trx
          .selectFrom("entitlement")
          .select("id")
          .where("id", "=", normalizeId(body.scope.entitlementId, "entitlement"))
          .executeTakeFirst();
        if (!entitlement) {
          throw new AppError("not_found", "Entitlement not found");
        }
        scope = { kind: "entitlement", entitlementId: entitlement.id };
      } else if (body.scope?.kind === "all") {
        scope = { kind: "all" };
      } else {
        throw new AppError("validation", "Invalid campaign scope", {
          issues: [{ path: "scope.kind", message: "Expected all, system or entitlement" }],
        });
      }

      const draft = { title, scope, dueAt, createdByPersonId: String(admin.personId) };
      const campaign = await insertCampaign(trx, draft, now);
      const created = await recordCampaignCreated(record, campaign, draft);
      const completed = await completeIfDecided(trx, campaign.id, now, record);
      return {
        result: await loadCampaign(trx, campaign.id),
        audits: completed ? [created, completed] : [created],
      };
    },
  );
}

export async function listRecertificationCampaigns(
  db: DopuskDatabase,
  actor: Actor | null,
  query: RecertificationCampaignsQuery,
): Promise<ListPage<RecertificationCampaign>> {
  requireAdmin(actor);
  const limit = pageLimit(query.limit);
  const afterId = query.cursor === undefined ? undefined : decodeCursor(query.cursor);

  let rows = campaignSource(db).select(CAMPAIGN_COLUMNS);
  if (query.status !== undefined) {
    rows = rows.where("recertification_campaign.status", "=", query.status);
  }
  if (query.scopeKind !== undefined) {
    rows = rows.where("recertification_campaign.scope_kind", "=", query.scopeKind);
  }
  if (query.systemId !== undefined) {
    rows = rows.where("recertification_campaign.system_id", "=", String(query.systemId));
  }
  if (query.entitlementId !== undefined) {
    rows = rows.where("recertification_campaign.entitlement_id", "=", String(query.entitlementId));
  }
  if (afterId !== undefined) {
    rows = rows.where("recertification_campaign.id", "<", afterId);
  }
  const page = await rows
    .orderBy("recertification_campaign.id", "desc")
    .limit(limit + 1)
    .execute();
  const hasMore = page.length > limit;
  const items = hasMore ? page.slice(0, limit) : page;
  const counts = await loadCounts(
    db,
    items.map((row) => row.id),
  );
  const last = items.at(-1);

  return {
    items: items.map((row) => toCampaign(row, counts.get(row.id))),
    nextCursor: hasMore && last ? encodeCursor(last.id) : null,
  };
}

export async function listRecertificationTasks(
  db: DopuskDatabase,
  actor: Actor | null,
  query: RecertificationTasksQuery,
): Promise<ListPage<RecertificationItem>> {
  const user = requireUser(actor);
  const limit = pageLimit(query.limit);
  const afterId = query.cursor === undefined ? undefined : decodeCursor(query.cursor);

  let rows = itemSource(db)
    .select(ITEM_COLUMNS)
    .where((eb) =>
      deciderFilter(eb, { personId: String(user.personId), isAdmin: user.role === "admin" }),
    );
  if (query.status !== undefined) {
    rows = rows.where("recertification_item.status", "=", query.status);
  }
  if (query.campaignId !== undefined) {
    rows = rows.where("recertification_item.campaign_id", "=", String(query.campaignId));
  }
  if (afterId !== undefined) {
    rows = rows.where("recertification_item.id", "<", afterId);
  }
  const page = await rows
    .orderBy("recertification_item.id", "desc")
    .limit(limit + 1)
    .execute();
  const hasMore = page.length > limit;
  const items = hasMore ? page.slice(0, limit) : page;
  const last = items.at(-1);

  return {
    items: items.map(toItem),
    nextCursor: hasMore && last ? encodeCursor(last.id) : null,
  };
}

function notPending(): AppError {
  return new AppError("conflict", "Recertification item is already decided", {
    reason: "item_not_pending",
  });
}

function itemNotFound(): AppError {
  return new AppError("not_found", "Recertification item not found");
}

function ownAccess(): AppError {
  return new AppError("forbidden", "Nobody decides their own access", {
    reason: "recertification_own_access",
  });
}

function ownerRequired(): AppError {
  return new AppError("forbidden", "Only an owner of the access may decide it", {
    reason: "owner_required",
  });
}

function campaignClosed(): AppError {
  return new AppError("conflict", "Recertification campaign is already closed", {
    reason: "recertification_campaign_not_open",
  });
}

// The grant moved to another holder, or the holder got another owner, before the holder was locked.
class RetryDecisionWithHolderError extends Error {}

async function decideOnce(
  db: DopuskDatabase,
  user: UserActor,
  itemId: string,
  action: RecertificationDecision,
  note: string | undefined,
  options: RecertificationDecisionOptions,
): Promise<RecertificationItem> {
  const clock = options.clock ?? systemClock;
  const correlationId = options.correlationId ?? crypto.randomUUID();

  return inTransaction(db, options.logger, async (trx) => {
    const now = clock.now();
    const record = (input: RecordAuditInput) =>
      audit(trx, user, input, { clock, correlationId, secretValues: options.secretValues });

    const authorize = async () => {
      const task = await itemSource(trx)
        .select((eb) => [
          "recertification_item.campaign_id",
          "access_grant.person_id as holder_id",
          "holder.owner_id as holder_owner_id",
          deciderFilter(eb, { personId: String(user.personId), isAdmin: user.role === "admin" }).as(
            "may_decide",
          ),
        ])
        .where("recertification_item.id", "=", itemId)
        .executeTakeFirst();
      if (!task) {
        throw itemNotFound();
      }
      if (
        task.holder_id === String(user.personId) ||
        task.holder_owner_id === String(user.personId)
      ) {
        throw ownAccess();
      }
      if (!task.may_decide) {
        throw ownerRequired();
      }
      return task;
    };

    // Authorization comes before any lock and any state check: a caller who may not decide the
    // task gets the same refusal whether it is pending, decided or skipped.
    const task = await authorize();

    // The holder, the decider, whose row decided_by and requested_by reference, and the holder's
    // owner, whom a cancelled change may notify, are locked in id order, as an ownership transfer
    // and a merge lock people, and before the campaign, item and grant, as offboarding locks a
    // person before grants.
    const people = new Set([String(user.personId), task.holder_id]);
    if (task.holder_owner_id !== null) {
      people.add(task.holder_owner_id);
    }
    for (const id of [...people].sort((a, b) => Number(a) - Number(b))) {
      const person = trx.selectFrom("person").select("owner_id").where("id", "=", id);
      if (id === task.holder_id) {
        const holder = await person.forShare().executeTakeFirst();
        // A new owner has to be locked in id order too, so the decision starts over.
        if (holder && holder.owner_id !== task.holder_owner_id) {
          throw new RetryDecisionWithHolderError();
        }
      } else {
        await person.forKeyShare().execute();
      }
    }
    // The campaign lock serializes decisions with a cancellation, which skips the pending items.
    const campaign = await trx
      .selectFrom("recertification_campaign")
      .select(["id", "status"])
      .where("id", "=", task.campaign_id)
      .forUpdate()
      .executeTakeFirst();
    if (!campaign) {
      throw itemNotFound();
    }
    const row = await itemSource(trx)
      .select([...ITEM_COLUMNS, "entitlement.system_id as entitlement_system_id"])
      .where("recertification_item.id", "=", itemId)
      .forUpdate(["recertification_item", "access_grant"])
      .executeTakeFirst();
    if (!row) {
      throw itemNotFound();
    }
    if (row.holder_id !== task.holder_id) {
      throw new RetryDecisionWithHolderError();
    }
    // Ownership may have changed before the holder was locked.
    await authorize();
    if (row.status !== "pending") {
      throw notPending();
    }
    if (campaign.status !== "open") {
      throw campaignClosed();
    }

    let status: RecertificationItemStatus;
    if (action === "revoke" && (row.grant_status === "active" || row.grant_status === "pending")) {
      // A co-owner's access is revoked through a peer revocation request, not by one owner.
      if (
        user.role !== "admin" &&
        (
          await grantChangeAuthority(
            trx,
            user,
            { person_id: row.holder_id, entitlement_id: row.entitlement_id },
            row.entitlement_system_id,
          )
        ).peerApproval
      ) {
        throw new AppError(
          "conflict",
          "A co-owner's access is revoked through a peer revocation request",
          { reason: "recertification_peer_approval_required" },
        );
      }
      await releaseSources(
        trx,
        {
          grantId: row.grant_id,
          scope: "all",
          cause: {
            reason: "manual",
            ...(note !== undefined ? { comment: note } : {}),
            details: { campaignId: Number(campaign.id), recertificationItemId: Number(itemId) },
          },
        },
        {
          now,
          clock,
          record,
          outbox: options.outbox,
          requestedBy: user.personId,
          notify: options.notify,
        },
      );
      status = "revoked";
    } else if (
      action === "confirm" &&
      row.grant_status === "active" &&
      (row.grant_expires_at === null || row.grant_expires_at.getTime() > now.getTime())
    ) {
      status = "confirmed";
    } else {
      status = "skipped";
    }

    const decided = status === "confirmed" || status === "revoked";
    await trx
      .updateTable("recertification_item")
      .set({
        status,
        decided_at: now,
        decided_by_person_id: decided ? String(user.personId) : null,
        decision_note: decided ? (note ?? null) : null,
      })
      .where("id", "=", itemId)
      .execute();
    if (decided) {
      await record({
        action: AUDIT_ACTION.RECERTIFICATION_ITEM_DECIDED,
        objectType: AUDIT_OBJECT_TYPE.RECERTIFICATION_ITEM,
        objectId: Number(itemId),
        details: {
          decision: status,
          campaignId: Number(campaign.id),
          grantId: Number(row.grant_id),
          systemCode: row.system_code,
          systemName: row.system_name,
          entitlementId: Number(row.entitlement_id),
          entitlementCode: row.entitlement_code,
          entitlementName: row.entitlement_name,
          personId: Number(row.holder_id),
          personLogin: row.holder_login,
          personName: row.holder_full_name,
          ...(note !== undefined ? { comment: note } : {}),
        },
      });
    }
    await completeIfDecided(trx, campaign.id, now, record);
    return toItem(await fetchItem(trx, itemId));
  });
}

export async function decideRecertificationItem(
  db: DopuskDatabase,
  actor: Actor | null,
  itemId: number,
  body: DecideRecertificationItemBody,
  options: RecertificationDecisionOptions,
): Promise<RecertificationItem> {
  const user = requireUser(actor);
  const id = normalizeId(itemId, "recertification item");
  // A direct caller skips the contract schema, as the MCP adapter does.
  if (body.action !== "confirm" && body.action !== "revoke") {
    throw new AppError("validation", "Invalid decision", {
      issues: [{ path: "action", message: "Decision must be confirm or revoke" }],
    });
  }
  const note = normalizeNote(body.note);

  // A pending extension held by a concurrent decision rolls the decision back, like a revocation.
  // A deadlock restarts one transaction on its own budget, so the attempts here are not spent.
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await withDeadlockRetry(() => decideOnce(db, user, id, body.action, note, options));
    } catch (error) {
      if (error instanceof RetryDecisionWithHolderError) {
        if (attempt >= MAX_DECISION_TRIES) {
          throw new AppError("conflict", "Recertification decision exceeded lock retry limit");
        }
        continue;
      }
      if (!(error instanceof ExtensionBusyError)) {
        throw error;
      }
      if (attempt >= MAX_DECISION_TRIES) {
        throw new AppError("conflict", "A pending extension of the grant is being decided");
      }
      await waitForExtensionHolders(db, error);
    }
  }
}

export async function cancelRecertificationCampaign(
  db: DopuskDatabase,
  actor: Actor | null,
  campaignId: number,
  options: RecertificationOptions = {},
): Promise<RecertificationCampaign> {
  const admin = requireAdmin(actor);
  const id = normalizeId(campaignId, "recertification campaign");
  const clock = options.clock ?? systemClock;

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
      const campaign = await trx
        .selectFrom("recertification_campaign")
        .select(["status", "title"])
        .where("id", "=", id)
        .forUpdate()
        .executeTakeFirst();
      if (!campaign) {
        throw new AppError("not_found", "Recertification campaign not found");
      }
      if (campaign.status !== "open") {
        throw campaignClosed();
      }
      const now = clock.now();
      await trx
        .updateTable("recertification_campaign")
        .set({ status: "cancelled", cancelled_at: now })
        .where("id", "=", id)
        .execute();
      const skipped = await trx
        .updateTable("recertification_item")
        .set({ status: "skipped", decided_at: now })
        .where("campaign_id", "=", id)
        .where("status", "=", "pending")
        .returning("id")
        .execute();
      const cancelled = await record({
        action: AUDIT_ACTION.RECERTIFICATION_CAMPAIGN_CANCELLED,
        objectType: AUDIT_OBJECT_TYPE.RECERTIFICATION_CAMPAIGN,
        objectId: Number(id),
        details: { title: campaign.title, skippedItems: skipped.length },
      });
      return { result: await loadCampaign(trx, id), audit: cancelled };
    },
  );
}

export async function runRecertificationCheck(
  db: DopuskDatabase,
  options: RecertificationOptions = {},
): Promise<RecertificationRunResult> {
  const clock = options.clock ?? systemClock;
  const correlationId = options.correlationId ?? crypto.randomUUID();

  return inTransaction(db, options.logger, async (trx) => {
    // One campaign per period, also when two workers run the check together.
    await sql`SELECT pg_advisory_xact_lock(hashtext('dopusk.recertification'))`.execute(trx);
    const now = clock.now();
    const settings = await getSettings(trx);
    if (!settings.recertificationEnabled) {
      return { enabled: false, createdCampaignId: null };
    }
    const last = await trx
      .selectFrom("recertification_campaign")
      .select("id")
      .where("scope_kind", "=", "all")
      .where((eb) =>
        eb.or([
          eb("status", "=", "open"),
          eb(
            "created_at",
            ">",
            new Date(now.getTime() - settings.recertificationPeriodDays * DAY_MS),
          ),
        ]),
      )
      .limit(1)
      .executeTakeFirst();
    if (last) {
      return { enabled: true, createdCampaignId: null };
    }
    const record = (input: RecordAuditInput) =>
      audit(trx, SYSTEM_ACTOR, input, { clock, correlationId, secretValues: options.secretValues });
    const draft = {
      title: now.toISOString().slice(0, 10),
      scope: { kind: "all" },
      dueAt: new Date(now.getTime() + settings.recertificationDueDays * DAY_MS),
      createdByPersonId: null,
    } satisfies CampaignDraft;
    const campaign = await insertCampaign(trx, draft, now);
    await recordCampaignCreated(record, campaign, draft);
    await completeIfDecided(trx, campaign.id, now, record);
    return { enabled: true, createdCampaignId: Number(campaign.id) };
  });
}
