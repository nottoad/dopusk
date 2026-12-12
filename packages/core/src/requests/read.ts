import { type SystemConfig, systemClock } from "@dopusk/config";
import type {
  AdminSettings,
  CancelReason,
  RequestDetail,
  RequestItemDetail,
  RequestItemStatus,
  RequestKind,
  RequestStatus,
  RequestsListQuery,
  RequestsListResponse,
  SystemSummaryRef,
} from "@dopusk/contract";
import { DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT, requestItemKindSchema } from "@dopusk/contract";
import { type RawBuilder, sql } from "kysely";
import type { Actor } from "../actor";
import { canOpenCard } from "../approvals/person-links";
import { resolveApproversForItems } from "../approvals/pool";
import {
  bestCoverage,
  coversLevel,
  loadCoverageGraph,
  loadCoveringGrants,
} from "../catalog/coverage";
import { asApprovalClass, asApprovals } from "../catalog/service";
import type { Clock } from "../clock";
import { AppError } from "../errors";
import { loadRequestOffboarding } from "../offboarding/request-progress";
import { resolveOnboardingAccountStep } from "../onboarding/status";
import { getSettings } from "../settings";
import {
  type Caller,
  callerOf,
  isArchivableRequest,
  loadRequestRow,
  mayArchiveRequest,
  PERSON_COLUMNS,
  type PersonSummaryRow,
  type RequestRow,
  type RequestsDb,
  toPersonSummary,
} from "./common";

export interface ItemDetailRow {
  id: string;
  entitlement_id: string;
  system_id: string;
  kind: string;
  grant_id: string | null;
  requested_until: Date | null;
  level: string | null;
  current_level: string | null;
  peer_approval: boolean;
  status: string;
  cancel_reason: string | null;
  code: string;
  name: string;
  approval_class: string;
  approvals_required: number | null;
  system_code: string;
  system_name: string;
  system_mark: number;
  system_icon_at: Date | null;
}

interface ApprovalRow extends PersonSummaryRow {
  request_item_id: string;
  step: number;
  decision: string;
  comment: string | null;
  decided_at: Date;
}

function toSystemRef(
  row: Pick<ItemDetailRow, "system_code" | "system_name" | "system_mark" | "system_icon_at">,
): SystemSummaryRef {
  return {
    code: row.system_code,
    name: row.system_name,
    mark: row.system_mark,
    ...(row.system_icon_at !== null ? { iconAt: row.system_icon_at.toISOString() } : {}),
  };
}

async function loadItemDetailRows(db: RequestsDb, requestId: string): Promise<ItemDetailRow[]> {
  return db
    .selectFrom("request_item")
    .leftJoin("access_grant", "access_grant.id", "request_item.grant_id")
    .innerJoin("entitlement", "entitlement.id", "request_item.entitlement_id")
    .innerJoin("target_system", "target_system.id", "entitlement.system_id")
    .select((eb) => [
      "request_item.id",
      "request_item.entitlement_id",
      "request_item.kind",
      "request_item.grant_id",
      "request_item.requested_until",
      "request_item.level",
      "request_item.peer_approval",
      "access_grant.level as current_level",
      "request_item.status",
      "request_item.cancel_reason",
      "entitlement.code",
      "entitlement.system_id",
      "entitlement.name",
      "entitlement.approval_class",
      "entitlement.approvals_required",
      eb.ref("target_system.code").as("system_code"),
      eb.ref("target_system.name").as("system_name"),
      eb.ref("target_system.mark").as("system_mark"),
      eb.ref("target_system.icon_at").as("system_icon_at"),
    ])
    .where("request_item.request_id", "=", requestId)
    .orderBy("request_item.id", "asc")
    .execute();
}

async function loadApprovalRows(db: RequestsDb, requestId: string): Promise<ApprovalRow[]> {
  return db
    .selectFrom("approval")
    .innerJoin("request_item", "request_item.id", "approval.request_item_id")
    .innerJoin("person", "person.id", "approval.approver_id")
    .select([
      "approval.request_item_id",
      "approval.step",
      "approval.decision",
      "approval.comment",
      "approval.decided_at",
      ...PERSON_COLUMNS,
    ])
    .where("request_item.request_id", "=", requestId)
    .orderBy("approval.step", "asc")
    .execute();
}

export function stepsTotalOf(
  row: Pick<ItemDetailRow, "approval_class" | "approvals_required"> &
    Partial<Pick<ItemDetailRow, "peer_approval">>,
  settings: AdminSettings,
): 1 | 2 {
  if (row.peer_approval) return 1;
  const approvalClass = asApprovalClass(row.approval_class);
  return (
    asApprovals(row.approvals_required) ??
    (approvalClass === "privileged"
      ? settings.approvals.privilegedRequired
      : settings.approvals.standardMode === "owner_then_admin"
        ? 2
        : 1)
  );
}

function toItemDetail(
  row: ItemDetailRow,
  approvals: readonly ApprovalRow[],
  settings: AdminSettings,
  isAuthor: boolean,
  isOpen: boolean,
  bundled: boolean,
): RequestItemDetail {
  const stepsTotal = stepsTotalOf(row, settings);
  return {
    id: Number(row.id),
    entitlement: {
      id: Number(row.entitlement_id),
      code: row.code,
      name: row.name,
      system: toSystemRef(row),
      approvalClass: asApprovalClass(row.approval_class),
      approvalsRequired: stepsTotal,
    },
    kind: requestItemKindSchema.parse(row.kind),
    ...(row.kind === "level" && row.current_level !== null && row.status !== "provisioned"
      ? { currentLevel: row.current_level }
      : {}),
    ...(row.grant_id !== null ? { grantId: Number(row.grant_id) } : {}),
    ...(row.requested_until !== null ? { requestedUntil: row.requested_until.toISOString() } : {}),
    ...(row.level !== null ? { level: row.level } : {}),
    status: row.status as RequestItemStatus,
    ...(row.cancel_reason !== null ? { cancelReason: row.cancel_reason as CancelReason } : {}),
    stepsTotal,
    // An access package request is cancelled as a whole.
    canCancel: isAuthor && isOpen && !bundled && row.status === "pending" && approvals.length === 0,
    canDecide: false,
    decisions: approvals.map((approval) => ({
      step: approval.step === 2 ? 2 : 1,
      approver: toPersonSummary(approval),
      decision: approval.decision === "rejected" ? "rejected" : "approved",
      ...(approval.comment !== null ? { comment: approval.comment } : {}),
      decidedAt: approval.decided_at.toISOString(),
    })),
    timeline: [],
  };
}

export async function buildRequestDetail(
  db: RequestsDb,
  request: RequestRow,
  caller: Caller,
  identitySystemCode?: string,
  now?: Date,
  systems?: readonly SystemConfig[],
): Promise<RequestDetail> {
  const [persons, itemRows, approvals, settings, bundle] = await Promise.all([
    db
      .selectFrom("person")
      .select(PERSON_COLUMNS)
      .where("id", "in", [request.author_id, request.beneficiary_id])
      .execute(),
    loadItemDetailRows(db, request.id),
    loadApprovalRows(db, request.id),
    getSettings(db),
    request.bundle_id === null
      ? undefined
      : db
          .selectFrom("access_bundle")
          .select(["id", "code", "name"])
          .where("id", "=", request.bundle_id)
          .executeTakeFirst(),
  ]);
  const personById = new Map(persons.map((row) => [row.id, row]));
  const author = personById.get(request.author_id);
  const beneficiary = personById.get(request.beneficiary_id);
  if (!author || !beneficiary) {
    throw new AppError("internal", "Request participants not found");
  }
  const accountStep =
    identitySystemCode === undefined
      ? undefined
      : await resolveOnboardingAccountStep(db, request, identitySystemCode);
  // The steps name accounts and access of the person, which request visibility does not open.
  const offboarding =
    request.kind === "offboarding" && caller.isAdmin
      ? await loadRequestOffboarding(db, request)
      : undefined;
  const isAuthor = author.id === String(caller.personId);
  const isOpen = request.closed_at === null;
  const hasCardLink = await canOpenCard(settings, caller, request, async () => {
    if (approvals.some(({ id }) => id === String(caller.personId))) return true;
    if (!isOpen) return false;

    const pendingIds = itemRows
      .filter(({ status }) => status === "pending")
      .map(({ id }) => Number(id));
    const pools = await resolveApproversForItems(db, pendingIds, {
      clock: now === undefined ? undefined : { now: () => now },
    });
    return [...pools.values()].some(
      ({ step, eligiblePersonIds }) =>
        step !== undefined && eligiblePersonIds.includes(caller.personId),
    );
  });
  const approvalsByItem = new Map<string, ApprovalRow[]>();
  for (const approval of approvals) {
    const list = approvalsByItem.get(approval.request_item_id) ?? [];
    list.push(approval);
    approvalsByItem.set(approval.request_item_id, list);
  }
  const pending =
    now === undefined
      ? []
      : itemRows.filter((row) => row.status === "pending" && row.kind === "grant");
  const targets = pending.map((row) => ({ id: row.entitlement_id, system_id: row.system_id }));
  const coverage =
    now !== undefined && targets.length > 0
      ? await loadCoveringGrants(
          db,
          await loadCoverageGraph(
            db,
            [...new Set(targets.map(({ system_id }) => system_id))],
            systems,
          ),
          targets,
          request.beneficiary_id,
          now,
          settings,
          caller,
        )
      : undefined;
  const items = itemRows.map((row) => {
    const item = toItemDetail(
      row,
      approvalsByItem.get(row.id) ?? [],
      settings,
      isAuthor,
      isOpen,
      request.bundle_id !== null,
    );
    if (row.status === "pending" && row.kind === "grant") {
      const candidates = coverage?.visible.get(row.entitlement_id);
      const covered = bestCoverage(
        candidates?.filter((candidate) => coversLevel(candidate, row.level)),
      );
      if (covered) item.covered = covered;
    }
    return item;
  });
  return {
    id: Number(request.id),
    kind: request.kind as RequestKind,
    author: { ...toPersonSummary(author), canOpenCard: hasCardLink },
    beneficiary: { ...toPersonSummary(beneficiary), canOpenCard: hasCardLink },
    justification: request.justification,
    status: request.status as RequestStatus,
    createdAt: request.created_at.toISOString(),
    ...(request.closed_at !== null ? { closedAt: request.closed_at.toISOString() } : {}),
    ...(request.archived_at !== null ? { archivedAt: request.archived_at.toISOString() } : {}),
    canArchive:
      identitySystemCode !== undefined &&
      mayArchiveRequest(request, caller) &&
      (await isArchivableRequest(db, request, identitySystemCode)),
    ...(accountStep !== undefined ? { accountStep } : {}),
    ...(offboarding !== undefined ? { offboarding } : {}),
    ...(bundle !== undefined
      ? { bundle: { id: Number(bundle.id), code: bundle.code, name: bundle.name } }
      : {}),
    canCancel:
      isAuthor &&
      isOpen &&
      approvals.length === 0 &&
      items.some((item) => item.status === "pending"),
    items,
  };
}

// Participants of a request: the requester, the recipient, owners of its standard items
// (they decide at every standard mode), those who decided, and admins.
async function isItemApprover(
  db: RequestsDb,
  requestId: string,
  personId: number,
): Promise<boolean> {
  const pid = String(personId);
  const [decided, owns] = await Promise.all([
    db
      .selectFrom("approval")
      .innerJoin("request_item", "request_item.id", "approval.request_item_id")
      .select("approval.id")
      .where("request_item.request_id", "=", requestId)
      .where("approval.approver_id", "=", pid)
      .limit(1)
      .executeTakeFirst(),
    db
      .selectFrom("request_item")
      .innerJoin("entitlement", "entitlement.id", "request_item.entitlement_id")
      .select("request_item.id")
      .where("request_item.request_id", "=", requestId)
      .where("entitlement.approval_class", "=", "standard")
      .where((eb) =>
        eb.or([
          eb.exists(
            eb
              .selectFrom("entitlement_owner")
              .select("entitlement_owner.person_id")
              .whereRef("entitlement_owner.entitlement_id", "=", "request_item.entitlement_id")
              .where("entitlement_owner.person_id", "=", pid),
          ),
          eb.exists(
            eb
              .selectFrom("system_owner")
              .select("system_owner.person_id")
              .whereRef("system_owner.system_id", "=", "entitlement.system_id")
              .where("system_owner.person_id", "=", pid),
          ),
        ]),
      )
      .limit(1)
      .executeTakeFirst(),
  ]);
  return decided !== undefined || owns !== undefined;
}

export async function canReadRequest(
  db: RequestsDb,
  request: RequestRow,
  caller: Caller,
): Promise<boolean> {
  const pid = String(caller.personId);
  if (caller.isAdmin || request.author_id === pid || request.beneficiary_id === pid) {
    return true;
  }
  const ownedBeneficiary = await db
    .selectFrom("person")
    .select("id")
    .where("id", "=", request.beneficiary_id)
    .where("owner_id", "=", pid)
    .executeTakeFirst();
  if (ownedBeneficiary) {
    return true;
  }
  if ((await getSettings(db)).requestVisibility === "all") {
    return true;
  }
  return isItemApprover(db, request.id, caller.personId);
}

export async function assertCanReadRequest(
  db: RequestsDb,
  request: RequestRow,
  caller: Caller,
): Promise<void> {
  if (!(await canReadRequest(db, request, caller))) {
    throw new AppError("forbidden", "Request is hidden by the request visibility setting", {
      reason: "visibility",
    });
  }
}

export async function getRequestDetail(
  db: RequestsDb,
  actor: Actor | null,
  id: number,
  identitySystemCode: string,
  clock: Clock = systemClock,
  systems?: readonly SystemConfig[],
): Promise<RequestDetail> {
  const caller = callerOf(actor);
  const request = await loadRequestRow(db, id);
  await assertCanReadRequest(db, request, caller);
  return buildRequestDetail(db, request, caller, identitySystemCode, clock.now(), systems);
}

function pageLimit(limit: number | undefined): number {
  return Math.min(Math.max(1, limit ?? DEFAULT_LIST_LIMIT), MAX_LIST_LIMIT);
}

interface RequestCursor {
  createdAt: Date;
  id: string;
}

function invalidCursor(): AppError {
  return new AppError("validation", "Invalid pagination cursor", {
    issues: [{ path: "cursor", message: "Invalid pagination cursor" }],
  });
}

function encodeCursor(cursor: RequestCursor): string {
  return Buffer.from(
    JSON.stringify({ createdAt: cursor.createdAt.toISOString(), id: cursor.id }),
    "utf8",
  ).toString("base64url");
}

function decodeCursor(raw: string): RequestCursor {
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
    !("id" in parsed) ||
    typeof parsed.createdAt !== "string" ||
    typeof parsed.id !== "string" ||
    !/^[1-9]\d{0,17}$/.test(parsed.id)
  ) {
    throw invalidCursor();
  }
  const createdAt = new Date(parsed.createdAt);
  if (Number.isNaN(createdAt.getTime())) {
    throw invalidCursor();
  }
  return { createdAt, id: parsed.id };
}

function searchExpression(q: string): RawBuilder<boolean> {
  if (q.includes("\0")) {
    throw new AppError("validation", "Invalid search query", {
      issues: [{ path: "q", message: "Must not contain NUL bytes" }],
    });
  }
  const pattern = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
  const personMatches = (column: string) =>
    sql<boolean>`exists (select 1 from person p where p.id = ${sql.ref(column)}
      and (p.login collate "und-x-icu" ilike ${pattern} or p.full_name collate "und-x-icu" ilike ${pattern}))`;
  const byName = sql<boolean>`(${sql.join(
    [personMatches("request.author_id"), personMatches("request.beneficiary_id")],
    sql` or `,
  )})`;
  // A short number also matches the request number; longer ones only search by name.
  const requestId = /^\d{1,15}$/.test(q) ? Number(q) : undefined;
  return requestId !== undefined
    ? sql<boolean>`(${sql.ref("request.id")} = ${requestId} or ${byName})`
    : byName;
}

export async function listRequests(
  db: RequestsDb,
  actor: Actor | null,
  query: RequestsListQuery,
): Promise<RequestsListResponse> {
  const caller = callerOf(actor);
  const pid = String(caller.personId);
  // Under "participants" everything beyond the caller's own requests is admin-only.
  const restricted =
    (await getSettings(db)).requestVisibility === "participants" && !caller.isAdmin;
  const person = query.person;
  const ownsFilteredPerson =
    restricted && person !== undefined && person !== caller.personId
      ? Boolean(
          await db
            .selectFrom("person")
            .select("id")
            .where("id", "=", String(person))
            .where("owner_id", "=", pid)
            .executeTakeFirst(),
        )
      : false;
  if (
    restricted &&
    (query.scope === "all" ||
      query.entitlement !== undefined ||
      (person !== undefined && person !== caller.personId && !ownsFilteredPerson))
  ) {
    throw new AppError("forbidden", "Requests are hidden by the request visibility setting", {
      reason: "visibility",
    });
  }

  const limit = pageLimit(query.limit);
  const cursor = query.cursor === undefined ? undefined : decodeCursor(query.cursor);

  let builder = db
    .selectFrom("request")
    .selectAll()
    .where("request.archived_at", query.archive === "archived" ? "is not" : "is", null);
  if (query.scope !== "all") {
    builder = builder.where((eb) =>
      eb.or([
        eb("request.author_id", "=", pid),
        eb("request.beneficiary_id", "=", pid),
        eb.exists(
          eb
            .selectFrom("person")
            .select("person.id")
            .whereRef("person.id", "=", "request.beneficiary_id")
            .where("person.owner_id", "=", pid),
        ),
      ]),
    );
  }
  if (person !== undefined) {
    builder = builder.where((eb) =>
      eb.or([
        eb("request.author_id", "=", String(person)),
        eb("request.beneficiary_id", "=", String(person)),
      ]),
    );
  }
  if (query.status !== undefined) {
    builder = builder.where("request.status", "=", query.status);
  }
  if (query.kind !== undefined) {
    builder = builder.where("request.kind", "=", query.kind);
  }
  if (query.entitlement !== undefined) {
    builder = builder.where((eb) =>
      eb.exists(
        eb
          .selectFrom("request_item")
          .select("request_item.id")
          .whereRef("request_item.request_id", "=", "request.id")
          .where("request_item.entitlement_id", "=", String(query.entitlement)),
      ),
    );
  }
  if (query.q !== undefined) {
    builder = builder.where(searchExpression(query.q));
  }
  if (cursor) {
    builder = builder.where(
      sql<boolean>`(${sql.ref("request.created_at")}, ${sql.ref("request.id")}) < (${cursor.createdAt.toISOString()}::timestamptz, ${cursor.id}::bigint)`,
    );
  }

  const rows = await builder
    .orderBy("request.created_at", "desc")
    .orderBy("request.id", "desc")
    .limit(limit + 1)
    .execute();
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;

  const [persons, itemRows] = await Promise.all([
    page.length === 0
      ? []
      : db
          .selectFrom("person")
          .select(PERSON_COLUMNS)
          .where("id", "in", [
            ...new Set(page.flatMap((row) => [row.author_id, row.beneficiary_id])),
          ])
          .execute(),
    page.length === 0
      ? []
      : db
          .selectFrom("request_item")
          .innerJoin("entitlement", "entitlement.id", "request_item.entitlement_id")
          .innerJoin("target_system", "target_system.id", "entitlement.system_id")
          .select([
            "request_item.request_id",
            "request_item.kind",
            "request_item.status",
            "target_system.code as system_code",
            "target_system.name as system_name",
            "target_system.mark as system_mark",
            "target_system.icon_at as system_icon_at",
          ])
          .where(
            "request_item.request_id",
            "in",
            page.map((row) => row.id),
          )
          .orderBy("request_item.id")
          .execute(),
  ]);
  const personById = new Map(persons.map((row) => [row.id, toPersonSummary(row)]));
  const stats = new Map<
    string,
    {
      itemsCount: number;
      grantedCount: number;
      hasExtensions: boolean;
      systems: Map<string, SystemSummaryRef>;
    }
  >();
  for (const item of itemRows) {
    const stat = stats.get(item.request_id) ?? {
      itemsCount: 0,
      grantedCount: 0,
      hasExtensions: false,
      systems: new Map<string, SystemSummaryRef>(),
    };
    stat.itemsCount += 1;
    if (item.status === "provisioned") {
      stat.grantedCount += 1;
    }
    if (item.kind === "extension") {
      stat.hasExtensions = true;
    }
    if (!stat.systems.has(item.system_code)) {
      stat.systems.set(item.system_code, toSystemRef(item));
    }
    stats.set(item.request_id, stat);
  }

  const last = page[page.length - 1];
  return {
    items: page.map((row) => {
      const author = personById.get(row.author_id);
      const beneficiary = personById.get(row.beneficiary_id);
      if (!author || !beneficiary) {
        throw new AppError("internal", "Request participants not found");
      }
      const stat = stats.get(row.id);
      return {
        id: Number(row.id),
        kind: row.kind as RequestKind,
        hasExtensions: stat?.hasExtensions ?? false,
        author,
        beneficiary,
        itemsCount: stat?.itemsCount ?? 0,
        grantedCount: stat?.grantedCount ?? 0,
        systems: stat ? [...stat.systems.values()].slice(0, 2) : [],
        systemsCount: stat?.systems.size ?? 0,
        status: row.status as RequestStatus,
        createdAt: row.created_at.toISOString(),
        ...(row.closed_at !== null ? { closedAt: row.closed_at.toISOString() } : {}),
        ...(row.archived_at !== null ? { archivedAt: row.archived_at.toISOString() } : {}),
      };
    }),
    nextCursor: hasMore && last ? encodeCursor({ createdAt: last.created_at, id: last.id }) : null,
  };
}
