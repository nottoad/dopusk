import { type AppConfig, type SystemConfig, systemClock } from "@dopusk/config";
import type {
  AdminCatalogItem,
  AdminCatalogListQuery,
  AdminCatalogListResponse,
  AdminCatalogTagsQuery,
  AdminEntitlementDetail,
  AdminSettings,
  ApplicationSummary,
  CatalogDetail,
  CatalogItem,
  CatalogListQuery,
  CatalogListResponse,
  CatalogLocation,
  CatalogTagsQuery,
  CatalogTagsResponse,
  OwnerPerson,
  SystemSummaryRef,
} from "@dopusk/contract";
import { DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT, managedBySchema } from "@dopusk/contract";
import type { DB, DopuskDatabase, Entitlement, Json } from "@dopusk/db";
import { type ExpressionBuilder, type RawBuilder, type Selectable, sql } from "kysely";
import type { Actor } from "../actor";
import { isOwnerOfEntitlement, requireAdmin, requireAuth } from "../auth";
import type { Clock } from "../clock";
import { findSystemConnection } from "../connector-schemas";
import { AppError } from "../errors";
import type { RequestRow } from "../requests/common";
import { canReadRequest } from "../requests/read";
import { getSettings } from "../settings";
import { applyStateOf } from "./apply-state";
import {
  bestCoverage,
  type CoverTarget,
  loadCoverageGraph,
  loadCoveringGrants,
  seesOthersAccess,
} from "./coverage";
import { externalObject } from "./external-ref";
import { catalogAccessLevels } from "./levels";
import { resolveLink } from "./links";
import { isResourceOwner, ownersByEntitlement } from "./owners";
import {
  asApprovalClass,
  asApprovals,
  asReconcileMode,
  asTermPolicy,
  type CatalogDb,
  capMode,
  isRequestable,
  loadDetail,
  loadSystem,
  resolveApprovalsRequired,
  systemCeiling,
  toTerm,
} from "./service";
import { normalizeTags } from "./tags";

export interface CatalogReadOptions {
  config: AppConfig;
  clock?: Clock;
}

type CatalogTable = "entitlement" | "target_system";
type CatalogEb = ExpressionBuilder<DB, CatalogTable>;

interface SummaryRow {
  id: string;
  system_id: string;
  code: string;
  name: string;
  description: string | null;
  details: string | null;
  tags: string[];
  approval_class: string;
  approvals_required: number | null;
  term_policy: string;
  default_term_days: number | null;
  max_term_days: number | null;
  is_requestable: boolean;
  managed_by: string;
  reconcile_mode: string;
  retired_at: Date | null;
  external_ref: Selectable<Entitlement>["external_ref"];
  attrs: Json | null;
  connector_type: string;
  system_code: string;
  system_name: string;
  system_mark: number;
  system_icon_at: Date | null;
  application_id: string | null;
  application_slug: string | null;
  application_name: string | null;
  application_mark: string | null;
}

type AdminRow = SummaryRow & Pick<Selectable<Entitlement>, "revision">;

const SUMMARY_COLUMNS = [
  "entitlement.id",
  "entitlement.system_id",
  "entitlement.code",
  "entitlement.name",
  "entitlement.description",
  "entitlement.details",
  "entitlement.tags",
  "entitlement.approval_class",
  "entitlement.approvals_required",
  "entitlement.term_policy",
  "entitlement.default_term_days",
  "entitlement.max_term_days",
  "entitlement.is_requestable",
  "entitlement.managed_by",
  "entitlement.reconcile_mode",
  "entitlement.retired_at",
  "entitlement.external_ref",
  "external_object.attrs",
  "target_system.connector_type",
  "target_system.code as system_code",
  "target_system.name as system_name",
  "target_system.mark as system_mark",
  "target_system.icon_at as system_icon_at",
  "application.id as application_id",
  "application.slug as application_slug",
  "application.name as application_name",
  "application.mark as application_mark",
] as const;

const ADMIN_COLUMNS = [...SUMMARY_COLUMNS, "entitlement.revision"] as const;

const LATEST_APPLY_STATUS = sql<string>`SELECT t.status FROM outbox_task t
  WHERE t.entitlement_id = ${sql.ref("entitlement.id")} AND t.operation = 'apply_entitlement'
  ORDER BY t.id DESC LIMIT 1`;

const SEARCH_COLUMNS = [
  sql<string>`${sql.ref("entitlement.name")}`,
  sql<string>`${sql.ref("entitlement.code")}`,
  sql<string>`${sql.ref("entitlement.description")}`,
  sql<string>`(${sql.ref("entitlement.external_ref")}->>'object')`,
] as const;

interface Caller {
  personId: number | null;
  isAdmin: boolean;
}

function callerOf(actor: Actor | null): Caller {
  const authed = requireAuth(actor);
  return {
    personId: authed.kind === "user" ? authed.personId : null,
    isAdmin: authed.kind === "user" && authed.role === "admin",
  };
}

function catalogQuery(db: CatalogDb, system?: string) {
  const builder = db
    .selectFrom("entitlement")
    .innerJoin("target_system", "target_system.id", "entitlement.system_id")
    .leftJoin("application", "application.id", "entitlement.application_id");
  return system === undefined ? builder : builder.where("target_system.code", "=", system);
}

export function requestableFilter(eb: CatalogEb) {
  return eb.and([
    eb("entitlement.is_requestable", "=", true),
    eb("entitlement.retired_at", "is", null),
  ]);
}

function requestableCatalogQuery(db: CatalogDb, system?: string) {
  return catalogQuery(db, system).where((eb) => requestableFilter(eb));
}

function withSnapshotObject(builder: ReturnType<typeof catalogQuery>) {
  return builder.leftJoin("external_object", (join) =>
    join
      .onRef("external_object.system_id", "=", "entitlement.system_id")
      .on("external_object.kind", "=", "group")
      .on("external_object.parent_external_id", "=", "")
      .on(
        "external_object.external_id",
        "=",
        sql<string>`${sql.ref("entitlement.external_ref")}->>'object'`,
      ),
  );
}

const LOCATION_PREFIX_KINDS = [
  ["group:", "group"],
  ["project:", "project"],
  ["team:", "team"],
  ["repo:", "repo"],
  ["role:", "role"],
  ["database:", "database"],
  ["db:", "database"],
] as const;

function hasUnsafePathChars(value: string): boolean {
  if (value.includes("://")) return true;
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function formatLocationPath(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || hasUnsafePathChars(trimmed)) return undefined;
  const segments = trimmed
    .split("/")
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
  if (segments.length === 0) return undefined;
  return segments.join(" / ");
}

function snapshotAttrString(attrs: unknown, key: string): string | undefined {
  if (typeof attrs !== "object" || attrs === null || Array.isArray(attrs)) return undefined;
  const value = Object.getOwnPropertyDescriptor(attrs, key)?.value;
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function parsePrefixedLocation(raw: string): CatalogLocation | undefined {
  for (const [prefix, kind] of LOCATION_PREFIX_KINDS) {
    if (raw.startsWith(prefix)) {
      const path = formatLocationPath(raw.slice(prefix.length));
      return path ? { kind, path } : undefined;
    }
  }
  return undefined;
}

export function resolveCatalogLocation(
  connectorType: string,
  externalRef: unknown,
  attrs?: unknown,
): CatalogLocation | undefined {
  const obj = externalObject(externalRef)?.trim();
  const fullPath = snapshotAttrString(attrs, "fullPath");
  const attrPath = snapshotAttrString(attrs, "path");

  switch (connectorType) {
    case "gitlab": {
      if (obj?.startsWith("group:")) {
        const path = formatLocationPath(fullPath ?? obj.slice("group:".length));
        return path ? { kind: "group", path } : undefined;
      }
      if (obj?.startsWith("project:")) {
        const path = formatLocationPath(fullPath ?? obj.slice("project:".length));
        return path ? { kind: "project", path } : undefined;
      }
      const path = formatLocationPath(fullPath ?? obj);
      if (!path) return undefined;
      const gitlabKind = snapshotAttrString(attrs, "gitlabKind");
      if (gitlabKind === "group" || gitlabKind === "project") {
        return { kind: gitlabKind, path };
      }
      return { path };
    }
    case "keycloak": {
      if (obj?.startsWith("role:") || obj?.startsWith("realm:")) {
        const path = formatLocationPath(obj.slice(obj.indexOf(":") + 1));
        return path ? { kind: "role", path } : undefined;
      }
      if (obj?.startsWith("client:")) {
        const rest = obj.slice("client:".length);
        const colon = rest.indexOf(":");
        const path = formatLocationPath(
          colon > 0 ? `${rest.slice(0, colon)}/${rest.slice(colon + 1)}` : rest,
        );
        return path ? { kind: "role", path } : undefined;
      }
      const path = formatLocationPath(attrPath ?? obj);
      return path ? { kind: "group", path } : undefined;
    }
    case "github": {
      if (!obj) return undefined;
      if (obj.startsWith("team:")) {
        const path = formatLocationPath(obj.slice("team:".length));
        return path ? { kind: "team", path } : undefined;
      }
      if (obj.startsWith("repo:")) {
        const path = formatLocationPath(obj.slice("repo:".length));
        return path ? { kind: "repo", path } : undefined;
      }
      if (obj.startsWith("org:")) {
        const path = formatLocationPath(obj.slice("org:".length));
        return path ? { path } : undefined;
      }
      const path = formatLocationPath(obj);
      if (!path) return undefined;
      return obj.includes("/") ? { kind: "repo", path } : { path };
    }
    case "postgres": {
      // PostgreSQL external_ref.object names a pre-existing group role (ARCHITECTURE.md).
      const path = formatLocationPath(obj);
      return path ? { kind: "role", path } : undefined;
    }
    case "google-workspace":
    case "tailscale":
    case "headscale": {
      if (!obj) return undefined;
      const raw = obj.startsWith("group:") ? obj.slice("group:".length) : obj;
      const path = formatLocationPath(raw);
      return path ? { kind: "group", path } : undefined;
    }
    case "kubernetes": {
      if (!obj) return undefined;
      if (obj.startsWith("ns:")) {
        const namespace = snapshotAttrString(attrs, "namespace");
        const path = formatLocationPath(namespace ?? obj.slice("ns:".length));
        return path ? { path } : undefined;
      }
      const path = formatLocationPath(obj);
      return path ? { path } : undefined;
    }
    case "ssh-ca":
    case "vpn": {
      const path = formatLocationPath(obj);
      return path ? { path } : undefined;
    }
    default: {
      if (obj) {
        const prefixed = parsePrefixedLocation(obj);
        if (prefixed) return prefixed;
      }
      const path = formatLocationPath(fullPath ?? attrPath ?? obj);
      return path ? { path } : undefined;
    }
  }
}

function tagFilter(tag: string | string[]): RawBuilder<boolean> {
  const tags = normalizeTags(typeof tag === "string" ? [tag] : tag, "tag");
  return sql<boolean>`${sql.ref("entitlement.tags")} @> ${tags}::text[]`;
}

async function listTagCounts(
  builder: ReturnType<typeof catalogQuery>,
): Promise<CatalogTagsResponse> {
  const rows = await builder
    .crossJoin(
      sql<{ tag: string }>`unnest(${sql.ref("entitlement.tags")})`.as<"tags">(sql`tags(tag)`),
    )
    .select("tags.tag")
    .select((eb) => eb.fn.count<string>("entitlement.id").distinct().as("count"))
    .groupBy("tags.tag")
    .orderBy("count", "desc")
    .orderBy("tags.tag", "asc")
    .execute();
  return { items: rows.map(({ tag, count }) => ({ tag, count: Number(count) })) };
}

export async function listCatalogTags(
  db: DopuskDatabase,
  actor: Actor | null,
  query: CatalogTagsQuery,
): Promise<CatalogTagsResponse> {
  requireAuth(actor);
  return listTagCounts(requestableCatalogQuery(db, query.system));
}

export async function listAdminCatalogTags(
  db: DopuskDatabase,
  actor: Actor | null,
  query: AdminCatalogTagsQuery,
): Promise<CatalogTagsResponse> {
  requireAdmin(actor);
  let builder = catalogQuery(db, query.system);
  if (query.retired !== undefined) {
    builder = builder.where("entitlement.retired_at", query.retired ? "is not" : "is", null);
  }
  return listTagCounts(builder);
}

function pageLimit(limit: number | undefined): number {
  return Math.min(Math.max(1, limit ?? DEFAULT_LIST_LIMIT), MAX_LIST_LIMIT);
}

interface CatalogCursor {
  name: string;
  id: string;
}

function invalidCursor(): AppError {
  return new AppError("validation", "Invalid pagination cursor", {
    issues: [{ path: "cursor", message: "Invalid pagination cursor" }],
  });
}

function encodeCursor(cursor: CatalogCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function decodeCursor(raw: string): CatalogCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw invalidCursor();
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("name" in parsed) ||
    !("id" in parsed) ||
    typeof parsed.name !== "string" ||
    typeof parsed.id !== "string" ||
    !/^[1-9]\d{0,17}$/.test(parsed.id)
  ) {
    throw invalidCursor();
  }
  return { name: parsed.name, id: parsed.id };
}

function searchExpression(q: string): RawBuilder<boolean> {
  if (q.includes("\0")) {
    throw new AppError("validation", "Invalid search query", {
      issues: [{ path: "q", message: "Must not contain NUL bytes" }],
    });
  }
  const pattern = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
  const conditions = SEARCH_COLUMNS.map(
    (target) => sql`${target} collate "und-x-icu" ilike ${pattern}`,
  );
  conditions.push(sql`exists (
    select 1 from unnest(${sql.ref("entitlement.tags")}) as tags(tag)
    where tags.tag collate "und-x-icu" ilike ${pattern}
  )`);
  return sql<boolean>`(${sql.join(conditions, sql` or `)})`;
}

function afterCursor(cursor: CatalogCursor): RawBuilder<boolean> {
  return sql<boolean>`(${sql.ref("entitlement.name")}, ${sql.ref("entitlement.id")}) > (${cursor.name}::text, ${cursor.id}::bigint)`;
}

function draftFilter(eb: CatalogEb) {
  return eb.and([
    eb("entitlement.is_requestable", "=", false),
    eb("entitlement.reconcile_mode", "=", "off"),
  ]);
}

function ownersFilter(eb: CatalogEb) {
  return eb.or([
    eb.exists(
      eb
        .selectFrom("system_owner")
        .select("system_owner.person_id")
        .whereRef("system_owner.system_id", "=", "entitlement.system_id"),
    ),
    eb.exists(
      eb
        .selectFrom("entitlement_owner")
        .select("entitlement_owner.person_id")
        .whereRef("entitlement_owner.entitlement_id", "=", "entitlement.id"),
    ),
  ]);
}

export function ownedByFilter(eb: CatalogEb, personId: string) {
  return eb.or([
    eb.exists(
      eb
        .selectFrom("system_owner")
        .select("system_owner.person_id")
        .whereRef("system_owner.system_id", "=", "entitlement.system_id")
        .where("system_owner.person_id", "=", personId),
    ),
    eb.exists(
      eb
        .selectFrom("entitlement_owner")
        .select("entitlement_owner.person_id")
        .whereRef("entitlement_owner.entitlement_id", "=", "entitlement.id")
        .where("entitlement_owner.person_id", "=", personId),
    ),
  ]);
}

function isDraft(row: Pick<SummaryRow, "is_requestable" | "reconcile_mode">): boolean {
  return !row.is_requestable && row.reconcile_mode === "off";
}

async function applyStates(
  db: CatalogDb,
  entitlementIds: readonly string[],
): Promise<Map<string, ReturnType<typeof applyStateOf>>> {
  if (entitlementIds.length === 0) {
    return new Map();
  }
  const rows = await db
    .selectFrom("outbox_task")
    .distinctOn(["entitlement_id"])
    .select(["entitlement_id", "status", "last_error", "result"])
    .where("operation", "=", "apply_entitlement")
    .where("entitlement_id", "in", [...entitlementIds])
    .orderBy("entitlement_id", "asc")
    .orderBy("id", "desc")
    .execute();
  return new Map(rows.map((row) => [String(row.entitlement_id), applyStateOf(row)]));
}

interface RecipientMarkers {
  grants: Map<string, { grantId: number; expiresAt?: string }>;
  pendingItems: Map<string, { itemId: number; requestId: number }>;
}

async function loadMarkers(
  db: CatalogDb,
  personId: number,
  entitlementIds: readonly string[],
  canReadPending: ((request: RequestRow) => Promise<boolean>) | undefined,
): Promise<RecipientMarkers> {
  if (entitlementIds.length === 0) {
    return { grants: new Map(), pendingItems: new Map() };
  }
  const [grants, items] = await Promise.all([
    db
      .selectFrom("access_grant")
      .select(["id", "entitlement_id", "expires_at"])
      .where("person_id", "=", String(personId))
      .where("status", "=", "active")
      .where("entitlement_id", "in", [...entitlementIds])
      .execute(),
    db
      .selectFrom("request_item")
      .innerJoin("request", "request.id", "request_item.request_id")
      .selectAll("request")
      .select(["request_item.id as item_id", "request_item.entitlement_id"])
      .where("request.beneficiary_id", "=", String(personId))
      .where("request_item.status", "=", "pending")
      .where("request_item.entitlement_id", "in", [...entitlementIds])
      .orderBy("request_item.id", "asc")
      .execute(),
  ]);
  // A pending item is a fact about its request, so it follows the request visibility; items come
  // in ascending order and the first readable one marks the access.
  const pendingItems = new Map<string, { itemId: number; requestId: number }>();
  const readable = new Map<string, boolean>();
  for (const item of items) {
    if (pendingItems.has(item.entitlement_id)) {
      continue;
    }
    let mayRead = readable.get(item.id);
    if (mayRead === undefined) {
      mayRead = canReadPending === undefined || (await canReadPending(item));
      readable.set(item.id, mayRead);
    }
    if (mayRead) {
      pendingItems.set(item.entitlement_id, {
        itemId: Number(item.item_id),
        requestId: Number(item.id),
      });
    }
  }
  return {
    grants: new Map(
      grants.map((grant) => [
        grant.entitlement_id,
        {
          grantId: Number(grant.id),
          ...(grant.expires_at !== null ? { expiresAt: grant.expires_at.toISOString() } : {}),
        },
      ]),
    ),
    pendingItems,
  };
}

async function callerReadsRequest(
  db: CatalogDb,
  caller: Caller,
  request: RequestRow,
): Promise<boolean> {
  if (caller.personId === null) {
    return (await getSettings(db)).requestVisibility === "all";
  }
  return canReadRequest(db, request, { personId: caller.personId, isAdmin: caller.isAdmin });
}

function markersFor(
  markers: RecipientMarkers,
  entitlementId: string,
  showGrant: boolean,
): Pick<CatalogItem, "mine" | "pendingItemId" | "pendingRequestId"> {
  const grant = showGrant ? markers.grants.get(entitlementId) : undefined;
  const pending = markers.pendingItems.get(entitlementId);
  return {
    ...(grant ? { mine: grant } : {}),
    ...(pending ? { pendingItemId: pending.itemId, pendingRequestId: pending.requestId } : {}),
  };
}

function toSystemRef(row: SummaryRow): SystemSummaryRef {
  return {
    code: row.system_code,
    name: row.system_name,
    mark: row.system_mark,
    ...(row.system_icon_at !== null ? { iconAt: row.system_icon_at.toISOString() } : {}),
  };
}

function toApplicationRef(row: SummaryRow): ApplicationSummary | undefined {
  if (
    row.application_id === null ||
    row.application_slug === null ||
    row.application_name === null
  ) {
    return undefined;
  }
  return {
    id: row.application_id,
    slug: row.application_slug,
    name: row.application_name,
    mark: row.application_mark,
  };
}

function toCatalogItem(
  row: SummaryRow,
  owners: readonly OwnerPerson[],
  settings: AdminSettings,
  config: AppConfig | undefined,
): CatalogItem {
  const approvalClass = asApprovalClass(row.approval_class);
  const connection = findSystemConnection(config?.systems, row.system_code, row.connector_type);
  const location = resolveCatalogLocation(row.connector_type, row.external_ref, row.attrs);
  const application = toApplicationRef(row);
  return {
    id: Number(row.id),
    system: toSystemRef(row),
    ...(application ? { application } : {}),
    code: row.code,
    name: row.name,
    ...(row.description !== null ? { description: row.description } : {}),
    ...(row.details !== null ? { details: row.details } : {}),
    tags: row.tags,
    owners: [...owners],
    term: toTerm(row, settings),
    managedBy: managedBySchema.parse(row.managed_by),
    ...catalogAccessLevels(row.connector_type, row.external_ref, connection),
    approvalClass,
    approvalsRequired: resolveApprovalsRequired(
      asApprovals(row.approvals_required),
      approvalClass,
      settings,
    ),
    ...(location ? { location } : {}),
  };
}

function toAdminItem(
  row: AdminRow,
  owners: readonly OwnerPerson[],
  settings: AdminSettings,
  applyState: ReturnType<typeof applyStateOf>,
  config: AppConfig,
): AdminCatalogItem {
  const reconcileMode = asReconcileMode(row.reconcile_mode);
  const ceiling = systemCeiling(row.system_code, config);
  return {
    ...toCatalogItem(row, owners, settings, config),
    externalObject: externalObject(row.external_ref) ?? "",
    termPolicy: asTermPolicy(row.term_policy),
    isRequestable: isRequestable(row),
    draft: isDraft(row),
    reconcileMode,
    effectiveMode: capMode(reconcileMode, ceiling),
    ceiling,
    ...applyState,
    revision: row.revision,
    retired: row.retired_at !== null,
    ...(row.retired_at !== null ? { retiredAt: row.retired_at.toISOString() } : {}),
  };
}

export async function listCatalog(
  db: DopuskDatabase,
  actor: Actor | null,
  query: CatalogListQuery,
  options?: CatalogReadOptions,
): Promise<CatalogListResponse> {
  const caller = callerOf(actor);
  const recipientId = query.for ?? caller.personId;
  const limit = pageLimit(query.limit);
  const cursor = query.cursor === undefined ? undefined : decodeCursor(query.cursor);

  let builder = withSnapshotObject(requestableCatalogQuery(db, query.system)).select(
    SUMMARY_COLUMNS,
  );
  const q = query.q;
  if (q !== undefined) {
    builder = builder.where(searchExpression(q));
  }
  if (query.tag !== undefined) {
    builder = builder.where(tagFilter(query.tag));
  }
  if (query.applicationId !== undefined) {
    builder = builder.where("entitlement.application_id", "=", query.applicationId);
  }
  if (cursor) {
    builder = builder.where(afterCursor(cursor));
  }

  const rows = await builder
    .orderBy("entitlement.name", "asc")
    .orderBy("entitlement.id", "asc")
    .limit(limit + 1)
    .execute();
  const hasMore = rows.length > limit;
  const page: SummaryRow[] = hasMore ? rows.slice(0, limit) : rows;

  const [settings, ownerMap, markers] = await Promise.all([
    getSettings(db),
    ownersByEntitlement(db, page),
    recipientId === null
      ? undefined
      : loadMarkers(
          db,
          recipientId,
          page.map((row) => row.id),
          recipientId === caller.personId
            ? undefined
            : (request) => callerReadsRequest(db, caller, request),
        ),
  ]);
  const coverage = await catalogCoverage(
    db,
    page,
    recipientId,
    settings,
    caller,
    (options?.clock ?? systemClock).now(),
    options?.config?.systems,
  );
  const items = page.map((row) => {
    const owners = ownerMap.get(row.id) ?? [];
    const item = { ...toCatalogItem(row, owners, settings, options?.config), ...coverage(row.id) };
    if (markers === undefined) {
      return item;
    }
    const showGrant = recipientId === caller.personId || seesOthersAccess(settings, caller, owners);
    return { ...item, ...markersFor(markers, row.id, showGrant) };
  });

  const last = page[page.length - 1];
  return {
    items,
    nextCursor: hasMore && last ? encodeCursor({ name: last.name, id: last.id }) : null,
  };
}

async function catalogCoverage(
  db: CatalogDb,
  rows: readonly CoverTarget[],
  recipientId: number | null,
  settings: AdminSettings,
  caller: Caller,
  now: Date,
  systems?: readonly SystemConfig[],
): Promise<(id: string) => Pick<CatalogItem, "covered" | "nameParts">> {
  if (rows.length === 0) return () => ({});
  const graph = await loadCoverageGraph(
    db,
    [...new Set(rows.map(({ system_id }) => system_id))],
    systems,
  );
  const grants =
    recipientId === null
      ? undefined
      : await loadCoveringGrants(db, graph, rows, String(recipientId), now, settings, caller);
  return (id) => {
    const nameParts = graph.nameParts.get(id);
    const covered = bestCoverage(grants?.visible.get(id));
    return { ...(nameParts ? { nameParts } : {}), ...(covered ? { covered } : {}) };
  };
}

export async function getCatalogItem(
  db: DopuskDatabase,
  actor: Actor | null,
  id: number,
  options: CatalogReadOptions,
): Promise<CatalogDetail> {
  const caller = callerOf(actor);
  const row = await withSnapshotObject(catalogQuery(db))
    .select(SUMMARY_COLUMNS)
    .select(["entitlement.link_mode", "entitlement.link"])
    .where("entitlement.id", "=", String(id))
    .executeTakeFirst();
  if (!row) {
    throw new AppError("not_found", "Entitlement not found");
  }

  const [settings, ownerMap, states, holders, markers] = await Promise.all([
    getSettings(db),
    ownersByEntitlement(db, [row]),
    applyStates(db, [row.id]),
    db
      .selectFrom("access_grant")
      .select((eb) => eb.fn.countAll<string>().as("cnt"))
      .where("entitlement_id", "=", row.id)
      .where("status", "in", ["active", "revoking"])
      .executeTakeFirst()
      .then((count) => Number(count?.cnt ?? 0)),
    caller.personId === null ? undefined : loadMarkers(db, caller.personId, [row.id], undefined),
  ]);
  const coverage = await catalogCoverage(
    db,
    [row],
    caller.personId,
    settings,
    caller,
    (options.clock ?? systemClock).now(),
    options.config.systems,
  );
  const owners = ownerMap.get(row.id) ?? [];
  const holdersVisible = seesOthersAccess(settings, caller, owners);
  const reconcileMode = asReconcileMode(row.reconcile_mode);
  const ceiling = systemCeiling(row.system_code, options.config);
  const isPrivileged = caller.isAdmin || owners.some((owner) => owner.id === caller.personId);
  const link = resolveLink(row, row.attrs ?? undefined);

  return {
    ...toCatalogItem(row, owners, settings, options.config),
    ...(link ? { link } : {}),
    ...coverage(row.id),
    ...(isDraft(row) && !isPrivileged ? { tags: [] } : {}),
    ...(markers ? markersFor(markers, row.id, true) : {}),
    isRequestable: isRequestable(row),
    holdersCount: holdersVisible ? holders : 0,
    holdersVisible,
    retired: row.retired_at !== null,
    ...(row.retired_at !== null ? { retiredAt: row.retired_at.toISOString() } : {}),
    draft: isDraft(row),
    ...(isPrivileged
      ? {
          reconcileMode,
          effectiveMode: capMode(reconcileMode, ceiling),
          ceiling,
          ...(states.get(row.id) ?? applyStateOf(undefined)),
        }
      : {}),
  };
}

export async function listAdminCatalog(
  db: DopuskDatabase,
  actor: Actor | null,
  query: AdminCatalogListQuery,
  options: CatalogReadOptions,
): Promise<AdminCatalogListResponse> {
  const caller = callerOf(actor);
  if (caller.personId === null) {
    throw new AppError("forbidden", "Owner or admin access required", {
      reason: "owner_or_admin_required",
    });
  }
  const personId = String(caller.personId);
  const limit = pageLimit(query.limit);
  const cursor = query.cursor === undefined ? undefined : decodeCursor(query.cursor);

  let builder = withSnapshotObject(catalogQuery(db, query.system)).select(ADMIN_COLUMNS);
  if (!caller.isAdmin) {
    if (!(await isResourceOwner(db, caller.personId))) {
      throw new AppError("forbidden", "Owner or admin access required", {
        reason: "owner_or_admin_required",
      });
    }
    builder = builder.where((eb) => ownedByFilter(eb, personId));
  }

  const q = query.q;
  if (q !== undefined) {
    builder = builder.where(searchExpression(q));
  }
  if (query.tag !== undefined) {
    builder = builder.where(tagFilter(query.tag));
  }
  if (query.applicationId !== undefined) {
    builder = builder.where("entitlement.application_id", "=", query.applicationId);
  }
  const draft = query.draft;
  if (draft !== undefined) {
    builder = builder.where((eb) => (draft ? draftFilter(eb) : eb.not(draftFilter(eb))));
  }
  const requestable = query.requestable;
  if (requestable !== undefined) {
    builder = builder.where((eb) =>
      requestable ? requestableFilter(eb) : eb.not(requestableFilter(eb)),
    );
  }
  const noOwners = query.noOwners;
  if (noOwners !== undefined) {
    builder = builder.where((eb) => (noOwners ? eb.not(ownersFilter(eb)) : ownersFilter(eb)));
  }
  if (query.noDescription !== undefined) {
    builder = builder.where(
      query.noDescription
        ? sql<boolean>`nullif(btrim(${sql.ref("entitlement.description")}), '') is null`
        : sql<boolean>`nullif(btrim(${sql.ref("entitlement.description")}), '') is not null`,
    );
  }
  if (query.noTags !== undefined) {
    builder = builder.where(
      sql<boolean>`(cardinality(${sql.ref("entitlement.tags")}) = 0) = ${query.noTags}`,
    );
  }
  const notApplied = query.notApplied;
  if (notApplied !== undefined) {
    builder = builder.where(
      notApplied
        ? sql<boolean>`((${LATEST_APPLY_STATUS}) = 'failed')`
        : sql<boolean>`((${LATEST_APPLY_STATUS}) is distinct from 'failed')`,
    );
  }
  const retired = query.retired;
  if (retired !== undefined) {
    builder = retired
      ? builder.where("entitlement.retired_at", "is not", null)
      : builder.where("entitlement.retired_at", "is", null);
  }
  if (cursor) {
    builder = builder.where(afterCursor(cursor));
  }

  const rows = await builder
    .orderBy("entitlement.name", "asc")
    .orderBy("entitlement.id", "asc")
    .limit(limit + 1)
    .execute();
  const hasMore = rows.length > limit;
  const page: AdminRow[] = hasMore ? rows.slice(0, limit) : rows;

  const [settings, ownerMap, states] = await Promise.all([
    getSettings(db),
    ownersByEntitlement(db, page),
    applyStates(
      db,
      page.map((row) => row.id),
    ),
  ]);
  const coverage = await catalogCoverage(
    db,
    page,
    caller.personId,
    settings,
    caller,
    (options.clock ?? systemClock).now(),
    options.config.systems,
  );
  const last = page[page.length - 1];
  return {
    items: page.map((row) => ({
      ...toAdminItem(
        row,
        ownerMap.get(row.id) ?? [],
        settings,
        states.get(row.id) ?? applyStateOf(undefined),
        options.config,
      ),
      ...coverage(row.id),
    })),
    nextCursor: hasMore && last ? encodeCursor({ name: last.name, id: last.id }) : null,
  };
}

export async function getEntitlementDetail(
  db: DopuskDatabase,
  actor: Actor | null,
  id: number,
  options: CatalogReadOptions,
): Promise<AdminEntitlementDetail> {
  const caller = callerOf(actor);
  const row = await db
    .selectFrom("entitlement")
    .selectAll()
    .where("id", "=", String(id))
    .executeTakeFirst();
  if (!row) {
    throw new AppError("not_found", "Entitlement not found");
  }
  if (
    !caller.isAdmin &&
    (caller.personId === null || !(await isOwnerOfEntitlement(db, caller.personId, id)))
  ) {
    throw new AppError("forbidden", "Owner or admin access required", {
      reason: "owner_or_admin_required",
    });
  }
  return loadDetail(db, row, await loadSystem(db, row.system_id), options);
}
