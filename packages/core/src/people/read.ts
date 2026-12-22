import { normalizeEmail, type SystemConfig, systemClock } from "@dopusk/config";
import { parseDirectRoleId } from "@dopusk/connector-keycloak/schema";
import type {
  BundleGrant,
  EntitlementHolder,
  EntitlementHoldersResponse,
  GrantOrigin,
  GrantStatus,
  ListQuery,
  PeopleListQuery,
  PeopleListResponse,
  PersonCard,
  PersonDirectoryItem,
  PersonGrant,
  PersonHistoryEntry,
  PersonKind,
  PersonStatus,
  PersonSummary,
  RequestKind,
  RevokeReason,
  ServiceIdentity,
  SystemSummaryRef,
} from "@dopusk/contract";
import { DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT } from "@dopusk/contract";
import type { DB, DopuskDatabase, JsonValue } from "@dopusk/db";
import { type ExpressionBuilder, type RawBuilder, sql, type Transaction } from "kysely";
import type { Actor } from "../actor";
import { isUserBanned, requireAuth } from "../auth";
import { isServiceIdentityOwner, loadBundleGrants } from "../bundles/read";
import { isResourceOwner, ownersByEntitlement } from "../catalog/owners";
import type { Clock } from "../clock";
import { AppError } from "../errors";
import { hasManualAccountLink } from "../external-accounts/manual-link";
import {
  findSystemIdsWithSelfUnlinkBlockers,
  hasAccountDirectory,
  hasVerifiedExternalAccountDirectory,
  isAccountMissingInSnapshot,
  snapshotHasMembership,
  systemHasAccountSnapshot,
} from "../external-accounts/snapshot-presence";
import { liveGrantSources } from "../grants/mine";
import { lastRevokeErrors } from "../grants/revoke-errors";
import { loadOffboardingProgress, loadOpenOffboardingPlan } from "../offboarding";
import { extractCatalogRoleKeys } from "../reconcile/direct-roles";
import { isDelegatedAgent, toCaller } from "../requests/common";
import { canReadRequest } from "../requests/read";
import { getSettings } from "../settings";

type PeopleDb = DopuskDatabase | Transaction<DB>;

export interface PersonCardOptions {
  clock?: Clock;
  systems?: readonly SystemConfig[];
  identitySystem?: string;
}

interface Caller {
  personId: number | null;
  isAdmin: boolean;
}

interface PersonRow {
  id: string;
  login: string;
  full_name: string;
  email: string | null;
  title: string | null;
  team: string | null;
  kind: string;
  status: string;
  created_at: Date;
  disabled_at: Date | null;
}

interface PersonCursor {
  fullName: string;
  id: string;
}

const PERSON_SUMMARY_COLUMNS = [
  "person.id",
  "person.login",
  "person.full_name",
  "person.kind",
  "person.status",
  "person.title",
  "person.team",
] as const;

const PERSON_DIRECTORY_COLUMNS = [
  ...PERSON_SUMMARY_COLUMNS,
  "person.email",
  "person.merged_into",
  "person.owner_id",
] as const;

function callerOf(actor: Actor | null): Caller {
  if (isDelegatedAgent(actor)) {
    return toCaller(actor);
  }
  const authed = requireAuth(actor);
  return {
    personId: authed.kind === "user" ? authed.personId : null,
    isAdmin: authed.kind === "user" && authed.role === "admin",
  };
}

function pageLimit(limit: number | undefined): number {
  return Math.min(Math.max(1, limit ?? DEFAULT_LIST_LIMIT), MAX_LIST_LIMIT);
}

function assertNoNulByte(value: string, path: string): string {
  if (value.includes("\0")) {
    throw new AppError("validation", `Invalid ${path} filter`, {
      issues: [{ path, message: "Must not contain NUL bytes" }],
    });
  }
  return value;
}

function escapeLikePattern(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

function invalidCursor(): AppError {
  return new AppError("validation", "Invalid pagination cursor", {
    issues: [{ path: "cursor", message: "Invalid pagination cursor" }],
  });
}

function encodeCursor(cursor: PersonCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function decodeCursor(raw: string): PersonCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw invalidCursor();
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("fullName" in parsed) ||
    !("id" in parsed) ||
    typeof parsed.fullName !== "string" ||
    parsed.fullName.includes("\0") ||
    typeof parsed.id !== "string" ||
    !/^[1-9]\d{0,17}$/.test(parsed.id)
  ) {
    throw invalidCursor();
  }
  return { fullName: parsed.fullName, id: parsed.id };
}

function toPersonSummary(row: {
  id: string;
  login: string;
  full_name: string;
  kind: string;
  status: string;
  title: string | null;
  team: string | null;
}): PersonSummary {
  return {
    id: Number(row.id),
    login: row.login,
    fullName: row.full_name,
    kind: row.kind as PersonKind,
    status: row.status as PersonStatus,
    ...(row.title !== null ? { title: row.title } : {}),
    ...(row.team !== null ? { team: row.team } : {}),
  };
}

export function toPersonDirectoryItem(
  row: {
    id: string;
    login: string;
    full_name: string;
    kind: string;
    status: string;
    title: string | null;
    team: string | null;
    email: string | null;
  },
  includeEmail: boolean,
  mergedInto?: PersonSummary,
  owner?: PersonSummary,
): PersonDirectoryItem {
  return {
    ...toPersonSummary(row),
    ...(includeEmail && row.email !== null ? { email: row.email } : {}),
    ...(mergedInto ? { mergedInto } : {}),
    ...(owner ? { owner } : {}),
  };
}

async function loadPersonSummaries(
  db: PeopleDb,
  ids: readonly string[],
): Promise<Map<string, PersonSummary>> {
  const uniqueIds = [...new Set(ids)];
  if (uniqueIds.length === 0) {
    return new Map();
  }
  const rows = await db
    .selectFrom("person")
    .select(PERSON_SUMMARY_COLUMNS)
    .where("person.id", "in", uniqueIds)
    .execute();
  return new Map(rows.map((row) => [row.id, toPersonSummary(row)]));
}

async function loadOwnedServiceIdentities(
  db: PeopleDb,
  ownerPerson: PersonRow,
): Promise<ServiceIdentity[]> {
  const ownerSummary = toPersonSummary(ownerPerson);
  const rows = await db
    .selectFrom("person")
    .select(["id", "login", "full_name", "status", "purpose", "created_at", "disabled_at"])
    .where("kind", "=", "service")
    .where("owner_id", "=", ownerPerson.id)
    .where("merged_into", "is", null)
    .orderBy("created_at", "desc")
    .orderBy("id", "desc")
    .execute();

  return rows.map((row) => ({
    id: Number(row.id),
    login: row.login,
    fullName: row.full_name,
    status: row.status as PersonStatus,
    owner: ownerSummary,
    ...(row.purpose !== null ? { purpose: row.purpose } : {}),
    createdAt: row.created_at.toISOString(),
    ...(row.disabled_at !== null ? { disabledAt: row.disabled_at.toISOString() } : {}),
  }));
}

function toSystemRef(row: {
  system_code: string;
  system_name: string;
  system_mark: number;
  system_icon_at: Date | null;
}): SystemSummaryRef {
  return {
    code: row.system_code,
    name: row.system_name,
    mark: row.system_mark,
    ...(row.system_icon_at !== null ? { iconAt: row.system_icon_at.toISOString() } : {}),
  };
}

function extractSnapshotEmail(attrs: JsonValue | null): string | undefined {
  if (typeof attrs !== "object" || attrs === null || Array.isArray(attrs)) {
    return undefined;
  }
  const raw = (attrs as Record<string, unknown>).email;
  return typeof raw === "string" && raw.trim().length > 0 ? raw : undefined;
}

function extractSnapshotDirectRoles(attrs: JsonValue | null): string[] {
  if (typeof attrs !== "object" || attrs === null || Array.isArray(attrs)) {
    return [];
  }
  const raw = (attrs as Record<string, unknown>).directRoles;
  if (!Array.isArray(raw) || raw.length === 0) {
    return [];
  }
  const keys = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== "string") {
      continue;
    }
    const key = parseDirectRoleId(entry);
    if (key !== null) {
      keys.add(key);
    }
  }
  return [...keys].sort();
}

function ownedByPersonFilter(
  eb: ExpressionBuilder<DB, "entitlement">,
  personId: string,
): RawBuilder<boolean> {
  return sql<boolean>`(${eb.exists(
    eb
      .selectFrom("system_owner")
      .select("system_owner.person_id")
      .whereRef("system_owner.system_id", "=", "entitlement.system_id")
      .where("system_owner.person_id", "=", personId),
  )} or ${eb.exists(
    eb
      .selectFrom("entitlement_owner")
      .select("entitlement_owner.person_id")
      .whereRef("entitlement_owner.entitlement_id", "=", "entitlement.id")
      .where("entitlement_owner.person_id", "=", personId),
  )})`;
}

export async function listPeople(
  db: DopuskDatabase,
  actor: Actor | null,
  query: PeopleListQuery,
): Promise<PeopleListResponse> {
  const caller = callerOf(actor);
  if (query.email !== undefined && !caller.isAdmin) {
    throw new AppError("forbidden", "Email filter is restricted to admins", {
      reason: "visibility",
    });
  }

  const limit = pageLimit(query.limit);
  const cursor = query.cursor === undefined ? undefined : decodeCursor(query.cursor);

  let builder = db.selectFrom("person").select(PERSON_DIRECTORY_COLUMNS);

  if (query.q !== undefined) {
    const q = assertNoNulByte(query.q, "q");
    const pattern = `%${escapeLikePattern(q)}%`;
    const targets = [
      sql<string>`${sql.ref("person.login")}`,
      sql<string>`${sql.ref("person.full_name")}`,
      ...(caller.isAdmin ? [sql<string>`${sql.ref("person.email")}`] : []),
    ];
    const conditions = targets.map((target) => sql`${target} collate "und-x-icu" ilike ${pattern}`);
    builder = builder.where(sql<boolean>`(${sql.join(conditions, sql` or `)})`);
  }

  if (query.includeMerged !== true) {
    builder = builder.where("person.merged_into", "is", null);
  }
  if (query.status !== undefined) {
    builder = builder.where("person.status", "=", query.status);
  }
  if (query.kind !== undefined) {
    builder = builder.where("person.kind", "=", query.kind);
  }
  if (query.email !== undefined) {
    const email = normalizeEmail(assertNoNulByte(query.email, "email"));
    builder = builder.where("person.email", "=", email);
  }
  if (cursor) {
    builder = builder.where(
      sql<boolean>`(${sql.ref("person.full_name")}, ${sql.ref("person.id")}) > (${cursor.fullName}::text, ${cursor.id}::bigint)`,
    );
  }

  const rows = await builder
    .orderBy("person.full_name", "asc")
    .orderBy("person.id", "asc")
    .limit(limit + 1)
    .execute();

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  const mergedTargetIds =
    query.includeMerged === true
      ? page.flatMap((row) => (row.merged_into !== null ? [row.merged_into] : []))
      : [];
  const serviceOwnerIds = page.flatMap((row) =>
    row.kind === "service" && row.owner_id !== null ? [row.owner_id] : [],
  );
  const relatedPeople = await loadPersonSummaries(db, [...mergedTargetIds, ...serviceOwnerIds]);

  return {
    items: page.map((row) =>
      toPersonDirectoryItem(
        row,
        caller.isAdmin,
        row.merged_into !== null ? relatedPeople.get(row.merged_into) : undefined,
        row.kind === "service" && row.owner_id !== null
          ? relatedPeople.get(row.owner_id)
          : undefined,
      ),
    ),
    nextCursor: hasMore && last ? encodeCursor({ fullName: last.full_name, id: last.id }) : null,
  };
}

async function loadOwnedResources(db: PeopleDb, personId: string): Promise<PersonCard["owns"]> {
  const rows = await db
    .selectFrom("entitlement")
    .innerJoin("target_system", "target_system.id", "entitlement.system_id")
    .leftJoin("system_owner", (join) =>
      join
        .onRef("system_owner.system_id", "=", "entitlement.system_id")
        .on("system_owner.person_id", "=", personId),
    )
    .leftJoin("entitlement_owner", (join) =>
      join
        .onRef("entitlement_owner.entitlement_id", "=", "entitlement.id")
        .on("entitlement_owner.person_id", "=", personId),
    )
    .select([
      "entitlement.id",
      "entitlement.code",
      "entitlement.name",
      "target_system.code as system_code",
      "target_system.name as system_name",
      "target_system.mark as system_mark",
      "target_system.icon_at as system_icon_at",
      "entitlement_owner.person_id as item_owner_id",
    ])
    .where((eb) =>
      eb.or([
        eb("system_owner.person_id", "is not", null),
        eb("entitlement_owner.person_id", "is not", null),
      ]),
    )
    .orderBy("entitlement.name", "asc")
    .orderBy("entitlement.id", "asc")
    .execute();

  return rows.map((row) => ({
    id: Number(row.id),
    code: row.code,
    name: row.name,
    system: toSystemRef(row),
    // A direct item owner row wins over system ownership: it is the one the offboarding handoff must
    // replace, and it is the one that overrides the system owners in the approval pool.
    inherited: row.item_owner_id === null,
  }));
}

async function loadOwnedSystems(db: PeopleDb, personId: string): Promise<SystemSummaryRef[]> {
  const rows = await db
    .selectFrom("system_owner")
    .innerJoin("target_system", "target_system.id", "system_owner.system_id")
    .select([
      "target_system.code as system_code",
      "target_system.name as system_name",
      "target_system.mark as system_mark",
      "target_system.icon_at as system_icon_at",
    ])
    .where("system_owner.person_id", "=", personId)
    .orderBy("target_system.name", "asc")
    .orderBy("target_system.code", "asc")
    .execute();

  return rows.map(toSystemRef);
}

async function loadApproversByItemId(
  db: PeopleDb,
  itemIds: readonly string[],
): Promise<Map<string, PersonSummary[]>> {
  if (itemIds.length === 0) {
    return new Map();
  }
  const rows = await db
    .selectFrom("approval")
    .innerJoin("person", "person.id", "approval.approver_id")
    .select(["approval.request_item_id", ...PERSON_SUMMARY_COLUMNS])
    .where("approval.request_item_id", "in", [...itemIds])
    .where("approval.decision", "=", "approved")
    .orderBy("approval.step", "asc")
    .orderBy("approval.id", "asc")
    .execute();

  const map = new Map<string, PersonSummary[]>();
  for (const row of rows) {
    const list = map.get(row.request_item_id) ?? [];
    list.push(toPersonSummary(row));
    map.set(row.request_item_id, list);
  }
  return map;
}

async function loadPersonGrants(
  db: PeopleDb,
  personId: string,
  ownerScopePersonId: number | null,
): Promise<PersonGrant[]> {
  let builder = db
    .selectFrom("access_grant")
    .innerJoin("entitlement", "entitlement.id", "access_grant.entitlement_id")
    .innerJoin("target_system", "target_system.id", "entitlement.system_id")
    .select([
      "access_grant.id",
      "access_grant.entitlement_id",
      "access_grant.request_item_id",
      "access_grant.status",
      "access_grant.level",
      "access_grant.origin",
      "access_grant.valid_from",
      "access_grant.expires_at",
      "entitlement.code as entitlement_code",
      "entitlement.name as entitlement_name",
      "target_system.code as system_code",
      "target_system.name as system_name",
      "target_system.mark as system_mark",
      "target_system.icon_at as system_icon_at",
    ])
    .where("access_grant.person_id", "=", personId)
    .where("access_grant.status", "in", ["active", "revoking"]);

  if (ownerScopePersonId !== null) {
    const ownerId = String(ownerScopePersonId);
    builder = builder.where((eb) =>
      eb.exists(
        eb
          .selectFrom("entitlement as owned_ent")
          .select("owned_ent.id")
          .whereRef("owned_ent.id", "=", "access_grant.entitlement_id")
          .where((entEb) => ownedByPersonFilter(entEb, ownerId)),
      ),
    );
  }

  const rows = await builder
    .orderBy("entitlement.name", "asc")
    .orderBy("access_grant.id", "asc")
    .execute();

  const itemIds = rows.flatMap((row) =>
    row.request_item_id !== null ? [row.request_item_id] : [],
  );
  const [approversByItem, revokeErrors, sourcesByGrant] = await Promise.all([
    loadApproversByItemId(db, itemIds),
    lastRevokeErrors(
      db,
      rows.filter((row) => row.status === "revoking").map((row) => row.id),
    ),
    liveGrantSources(
      db,
      rows.map((row) => row.id),
    ),
  ]);

  return rows.map((row) => ({
    id: Number(row.id),
    entitlement: {
      id: Number(row.entitlement_id),
      code: row.entitlement_code,
      name: row.entitlement_name,
      system: toSystemRef(row),
    },
    status: row.status as GrantStatus,
    ...(row.level !== null ? { level: row.level } : {}),
    ...(revokeErrors.has(row.id) ? { lastRevokeError: revokeErrors.get(row.id) } : {}),
    origin: row.origin as GrantOrigin,
    validFrom: row.valid_from.toISOString(),
    ...(row.expires_at !== null ? { expiresAt: row.expires_at.toISOString() } : {}),
    approvedBy:
      row.request_item_id !== null ? (approversByItem.get(row.request_item_id) ?? []) : [],
    sources: sourcesByGrant.get(row.id) ?? [],
    bundleManaged: (sourcesByGrant.get(row.id) ?? []).some((source) => source.kind === "bundle"),
  }));
}

// Active access packages of the person; a viewer who sees only the access they own sees the
// packages holding some of it, with those components only.
async function loadPersonBundleGrants(
  db: PeopleDb,
  personId: string,
  caller: { personId: number | null; isAdmin: boolean },
  now: Date,
  fullView: boolean,
): Promise<BundleGrant[]> {
  const rows = await db
    .selectFrom("bundle_grant")
    .selectAll()
    .where("person_id", "=", personId)
    .where("status", "=", "active")
    .orderBy("valid_from", "desc")
    .orderBy("id", "desc")
    .execute();
  const grants = await loadBundleGrants(db, caller, rows, now, { fullView });
  return fullView ? grants : grants.filter((grant) => grant.components.length > 0);
}

// The requests among `ids` that the caller may read: the same rule as the request itself.
async function readableRequestIds(
  db: PeopleDb,
  personId: number,
  ids: readonly string[],
): Promise<Set<string>> {
  if (ids.length === 0) {
    return new Set();
  }
  const rows = await db.selectFrom("request").selectAll().where("id", "in", ids).execute();
  const caller = { personId, isAdmin: false };
  const readable = await Promise.all(rows.map((row) => canReadRequest(db, row, caller)));
  return new Set(rows.filter((_, index) => readable[index]).map((row) => row.id));
}

// With `onlyReadableBy`, the history keeps the requests that person may read and the grants
// and revocations those requests made; accesses that came without a request drop out.
async function loadPersonHistory(
  db: PeopleDb,
  targetPerson: PersonRow,
  onlyReadableBy?: number,
): Promise<PersonHistoryEntry[]> {
  const personId = targetPerson.id;
  const targetSummary = toPersonSummary(targetPerson);

  const [allRequestRows, allGrantRows] = await Promise.all([
    db
      .selectFrom("request")
      .innerJoin("person as author", "author.id", "request.author_id")
      .select([
        "request.id",
        "request.kind",
        "request.status",
        "request.created_at",
        "author.id as author_id",
        "author.login as author_login",
        "author.full_name as author_full_name",
        "author.kind as author_kind",
        "author.status as author_status",
        "author.title as author_title",
        "author.team as author_team",
      ])
      .where((eb) =>
        eb.or([
          eb("request.author_id", "=", personId),
          eb("request.beneficiary_id", "=", personId),
        ]),
      )
      .orderBy("request.created_at", "desc")
      .orderBy("request.id", "desc")
      .execute(),
    db
      .selectFrom("access_grant")
      .innerJoin("entitlement", "entitlement.id", "access_grant.entitlement_id")
      .innerJoin("target_system", "target_system.id", "entitlement.system_id")
      .leftJoin("request_item", "request_item.id", "access_grant.request_item_id")
      .leftJoin("request", "request.id", "request_item.request_id")
      .leftJoin("person as author", "author.id", "request.author_id")
      .select([
        "access_grant.id",
        "access_grant.entitlement_id",
        "access_grant.request_item_id",
        "access_grant.origin",
        "access_grant.status",
        "access_grant.valid_from",
        "access_grant.revoked_at",
        "access_grant.revoke_reason",
        "entitlement.code as entitlement_code",
        "entitlement.name as entitlement_name",
        "target_system.code as system_code",
        "target_system.name as system_name",
        "target_system.mark as system_mark",
        "target_system.icon_at as system_icon_at",
        "request.id as request_id",
        "request.kind as request_kind",
        "author.id as author_id",
        "author.login as author_login",
        "author.full_name as author_full_name",
        "author.kind as author_kind",
        "author.status as author_status",
        "author.title as author_title",
        "author.team as author_team",
      ])
      .where("access_grant.person_id", "=", personId)
      .where("access_grant.status", "!=", "pending")
      .execute(),
  ]);

  const readable =
    onlyReadableBy === undefined
      ? undefined
      : await readableRequestIds(db, onlyReadableBy, [
          ...new Set([
            ...allRequestRows.map((row) => row.id),
            ...allGrantRows.flatMap((grant) =>
              grant.request_id !== null ? [grant.request_id] : [],
            ),
          ]),
        ]);
  const requestRows = readable
    ? allRequestRows.filter((row) => readable.has(row.id))
    : allRequestRows;
  const grantRows = readable
    ? allGrantRows.filter((grant) => grant.request_id !== null && readable.has(grant.request_id))
    : allGrantRows;

  const requestIds = requestRows.map((row) => row.id);
  const requestItemRows =
    requestIds.length === 0
      ? []
      : await db
          .selectFrom("request_item")
          .innerJoin("entitlement", "entitlement.id", "request_item.entitlement_id")
          .innerJoin("target_system", "target_system.id", "entitlement.system_id")
          .select([
            "request_item.id",
            "request_item.request_id",
            "request_item.kind",
            "request_item.status",
            "request_item.entitlement_id",
            "entitlement.code as entitlement_code",
            "entitlement.name as entitlement_name",
            "target_system.code as system_code",
            "target_system.name as system_name",
            "target_system.mark as system_mark",
            "target_system.icon_at as system_icon_at",
          ])
          .where("request_item.request_id", "in", requestIds)
          .orderBy("request_item.id", "asc")
          .execute();

  const allItemIds = [
    ...new Set([
      ...requestItemRows.map((item) => item.id),
      ...grantRows.flatMap((grant) =>
        grant.request_item_id !== null ? [grant.request_item_id] : [],
      ),
    ]),
  ];
  const approversByItem = await loadApproversByItemId(db, allItemIds);

  const itemsByRequest = new Map<string, typeof requestItemRows>();
  for (const item of requestItemRows) {
    const list = itemsByRequest.get(item.request_id) ?? [];
    list.push(item);
    itemsByRequest.set(item.request_id, list);
  }

  const entries: PersonHistoryEntry[] = [];

  for (const req of requestRows) {
    const author: PersonSummary = {
      id: Number(req.author_id),
      login: req.author_login,
      fullName: req.author_full_name,
      kind: req.author_kind as PersonKind,
      status: req.author_status as PersonStatus,
      ...(req.author_title !== null ? { title: req.author_title } : {}),
      ...(req.author_team !== null ? { team: req.author_team } : {}),
    };
    const items = itemsByRequest.get(req.id) ?? [];
    if (items.length === 0) {
      entries.push({
        id: Number(req.id) * 10 + 1,
        kind: "request",
        at: req.created_at.toISOString(),
        requestId: Number(req.id),
        requestKind: req.kind as RequestKind,
        actor: author,
        status: req.status,
      });
      continue;
    }

    for (const item of items) {
      const approvedBy = approversByItem.get(item.id) ?? [];
      entries.push({
        id: Number(item.id) * 10 + (item.kind === "extension" ? 3 : 2),
        kind: item.kind === "extension" ? "extension" : "request",
        at: req.created_at.toISOString(),
        requestId: Number(req.id),
        requestKind: req.kind as RequestKind,
        entitlement: {
          id: Number(item.entitlement_id),
          code: item.entitlement_code,
          name: item.entitlement_name,
          system: toSystemRef(item),
        },
        actor: author,
        ...(approvedBy.length > 0 ? { approvedBy } : {}),
        status: item.status,
      });
    }
  }

  for (const grant of grantRows) {
    const entitlement = {
      id: Number(grant.entitlement_id),
      code: grant.entitlement_code,
      name: grant.entitlement_name,
      system: toSystemRef(grant),
    };
    const requestAuthor =
      grant.origin === "request" &&
      grant.author_id !== null &&
      grant.author_login !== null &&
      grant.author_full_name !== null &&
      grant.author_kind !== null &&
      grant.author_status !== null
        ? {
            id: Number(grant.author_id),
            login: grant.author_login,
            fullName: grant.author_full_name,
            kind: grant.author_kind as PersonKind,
            status: grant.author_status as PersonStatus,
            ...(grant.author_title !== null ? { title: grant.author_title } : {}),
            ...(grant.author_team !== null ? { team: grant.author_team } : {}),
          }
        : undefined;
    const approvedBy =
      grant.request_item_id !== null ? (approversByItem.get(grant.request_item_id) ?? []) : [];

    entries.push({
      id: Number(grant.id) * 10 + 4,
      kind: "grant",
      at: grant.valid_from.toISOString(),
      ...(grant.request_id !== null ? { requestId: Number(grant.request_id) } : {}),
      ...(grant.request_kind !== null ? { requestKind: grant.request_kind as RequestKind } : {}),
      entitlement,
      ...(requestAuthor ? { actor: requestAuthor } : {}),
      ...(approvedBy.length > 0 ? { approvedBy } : {}),
      status: grant.status === "failed" ? "failed" : "active",
    });

    if (grant.status === "revoked" && grant.revoked_at !== null) {
      entries.push({
        id: Number(grant.id) * 10 + 5,
        kind: "revocation",
        at: grant.revoked_at.toISOString(),
        entitlement,
        ...(grant.revoke_reason === "given_up" ? { actor: targetSummary } : {}),
        ...(grant.revoke_reason !== null
          ? { revokeReason: grant.revoke_reason as RevokeReason }
          : {}),
        status: "revoked",
      });
    }
  }

  entries.sort((a, b) => {
    const timeDiff = new Date(b.at).getTime() - new Date(a.at).getTime();
    return timeDiff !== 0 ? timeDiff : b.id - a.id;
  });

  return entries;
}

async function loadAdminAuthUser(
  db: PeopleDb,
  personId: string,
  now: Date,
): Promise<PersonCard["authUser"]> {
  const row = await db
    .selectFrom("auth_user")
    .select(["id", "role", "banned", "ban_expires", "ban_reason"])
    .where("person_id", "=", personId)
    .executeTakeFirst();
  if (!row) {
    return undefined;
  }
  const banned = isUserBanned(row.banned, row.ban_expires, now);
  return {
    id: row.id,
    role: row.role === "admin" ? "admin" : "user",
    banned,
    ...(banned && row.ban_reason !== null ? { banReason: row.ban_reason } : {}),
  };
}

async function loadAdminAccounts(
  db: PeopleDb,
  personId: string,
  options: Pick<PersonCardOptions, "systems" | "identitySystem"> & {
    readonly canSelfUnlinkPerson?: boolean;
  },
): Promise<NonNullable<PersonCard["accounts"]>> {
  const rows = await db
    .selectFrom("external_account")
    .innerJoin("target_system", "target_system.id", "external_account.system_id")
    .leftJoin("external_object", (join) =>
      join
        .onRef("external_object.system_id", "=", "external_account.system_id")
        .on("external_object.kind", "=", "account")
        .on("external_object.parent_external_id", "=", "")
        .onRef("external_object.external_id", "=", "external_account.external_id"),
    )
    .select([
      "external_account.id",
      "external_account.system_id",
      "external_account.external_id",
      "external_account.login",
      "external_account.person_id",
      "external_account.created_by_dopusk",
      "external_account.created_at",
      "external_account.disabled_at",
      "target_system.code as system_code",
      "target_system.name as system_name",
      "target_system.connector_type as connector_type",
      "target_system.mark as system_mark",
      "target_system.icon_at as system_icon_at",
      "external_object.id as snapshot_account_id",
      "external_object.attrs as snapshot_attrs",
    ])
    .select((eb) => [
      hasManualAccountLink.as("manual_link"),
      systemHasAccountSnapshot(eb).as("system_has_account_snapshot"),
      snapshotHasMembership(eb).as("snapshot_has_membership"),
    ])
    .where("external_account.person_id", "=", personId)
    .orderBy("target_system.code", "asc")
    .orderBy("external_account.id", "asc")
    .execute();

  const directRoleKeysByRow = rows.map((row) => extractSnapshotDirectRoles(row.snapshot_attrs));
  const systemsWithDirectRoles = [
    ...new Set(
      rows
        .filter((_, index) => (directRoleKeysByRow[index]?.length ?? 0) > 0)
        .map((row) => row.system_id),
    ),
  ];
  const catalogRolesBySystemId = new Map<string, Set<string>>();
  if (systemsWithDirectRoles.length > 0) {
    const entitlementRows = await db
      .selectFrom("entitlement")
      .select(["system_id", "external_ref"])
      .where("system_id", "in", systemsWithDirectRoles)
      .where("retired_at", "is", null)
      .execute();
    for (const ent of entitlementRows) {
      let keys = catalogRolesBySystemId.get(ent.system_id);
      if (!keys) {
        keys = new Set<string>();
        catalogRolesBySystemId.set(ent.system_id, keys);
      }
      for (const key of extractCatalogRoleKeys(ent.external_ref)) {
        keys.add(key);
      }
    }
  }

  const rowStates = rows.map((row) => ({
    missingInSnapshot: isAccountMissingInSnapshot({
      hasAccountDirectory: hasAccountDirectory(
        row.connector_type,
        row.system_code,
        options.systems,
      ),
      systemHasAccountSnapshot: row.system_has_account_snapshot,
      inAccountSnapshot: row.snapshot_account_id !== null,
      snapshotHasMembership: row.snapshot_has_membership,
    }),
    hasVerifiedAccountDirectory: hasVerifiedExternalAccountDirectory(
      row.connector_type,
      row.system_code,
      options.systems,
    ),
    isIdentitySystem:
      options.identitySystem !== undefined && row.system_code === options.identitySystem,
  }));

  const canCheckSelfUnlink =
    options.canSelfUnlinkPerson === true && options.identitySystem !== undefined;
  const selfUnlinkCandidateSystemIds = canCheckSelfUnlink
    ? rows
        .filter((_, index) => {
          const state = rowStates[index];
          return (
            state?.missingInSnapshot === true &&
            state.hasVerifiedAccountDirectory &&
            !state.isIdentitySystem
          );
        })
        .map((row) => row.system_id)
    : [];
  const blockedSelfUnlinkSystemIds =
    selfUnlinkCandidateSystemIds.length > 0
      ? await findSystemIdsWithSelfUnlinkBlockers(db, personId, selfUnlinkCandidateSystemIds)
      : new Set<string>();

  return rows.map((row, index) => {
    const email = extractSnapshotEmail(row.snapshot_attrs);
    const { missingInSnapshot, hasVerifiedAccountDirectory, isIdentitySystem } = rowStates[
      index
    ] ?? {
      missingInSnapshot: false,
      hasVerifiedAccountDirectory: false,
      isIdentitySystem: false,
    };
    const canSelfUnlink =
      canCheckSelfUnlink &&
      missingInSnapshot &&
      hasVerifiedAccountDirectory &&
      !isIdentitySystem &&
      !blockedSelfUnlinkSystemIds.has(row.system_id);
    const directRoleKeys = directRoleKeysByRow[index] ?? [];
    const catalogRoles = catalogRolesBySystemId.get(row.system_id);
    const directRoles = directRoleKeys.map((role) => ({
      role,
      inCatalog: catalogRoles?.has(role) ?? false,
    }));
    return {
      id: Number(row.id),
      system: toSystemRef(row),
      externalId: row.external_id,
      ...(row.login !== null ? { login: row.login } : {}),
      ...(email !== undefined ? { email } : {}),
      ...(row.person_id !== null ? { personId: Number(row.person_id) } : {}),
      createdByDopusk: row.created_by_dopusk,
      ...(row.manual_link ? { manualLink: true as const } : {}),
      ...(missingInSnapshot ? { missingInSnapshot: true as const } : {}),
      ...(isIdentitySystem ? { identitySystem: true as const } : {}),
      ...(canSelfUnlink ? { canSelfUnlink: true as const } : {}),
      ...(directRoles.length > 0 ? { directRoles } : {}),
      createdAt: row.created_at.toISOString(),
      ...(row.disabled_at !== null ? { disabledAt: row.disabled_at.toISOString() } : {}),
    };
  });
}

export async function getPersonCard(
  db: DopuskDatabase,
  actor: Actor | null,
  id: number,
  options: PersonCardOptions = {},
): Promise<PersonCard> {
  const caller = callerOf(actor);
  const person = await db
    .selectFrom("person")
    .selectAll()
    .where("id", "=", String(id))
    .executeTakeFirst();
  if (!person) {
    throw new AppError("not_found", "Person not found");
  }

  const isSelf = caller.personId !== null && caller.personId === Number(person.id);
  const isServiceOwner = isServiceIdentityOwner(person.owner_id, caller);
  const isAdmin = caller.isAdmin;
  const seesFullAccess = isSelf || isServiceOwner || isAdmin;
  const settings = await getSettings(db);

  const callerIsOwner =
    !seesFullAccess && settings.accessVisibility === "owners_admins" && caller.personId !== null
      ? await isResourceOwner(db, caller.personId)
      : false;

  const accessVisible = seesFullAccess || settings.accessVisibility === "all" || callerIsOwner;
  const historyInFull = seesFullAccess || settings.requestVisibility === "all";
  const ownerScopePersonId = !seesFullAccess && callerIsOwner ? caller.personId : null;

  const relatedPersonIds = [
    ...(person.merged_into !== null ? [person.merged_into] : []),
    ...(person.kind === "service" && person.owner_id !== null ? [person.owner_id] : []),
  ];

  const [
    owns,
    ownedSystems,
    serviceIdentities,
    grants,
    bundleGrants,
    history,
    authUser,
    accounts,
    offboarding,
    offboardingPlan,
    relatedPeople,
  ] = await Promise.all([
    loadOwnedResources(db, person.id),
    loadOwnedSystems(db, person.id),
    isSelf || isAdmin ? loadOwnedServiceIdentities(db, person) : Promise.resolve(undefined),
    accessVisible ? loadPersonGrants(db, person.id, ownerScopePersonId) : Promise.resolve([]),
    accessVisible
      ? loadPersonBundleGrants(
          db,
          person.id,
          caller,
          (options.clock ?? systemClock).now(),
          seesFullAccess,
        )
      : Promise.resolve([]),
    historyInFull
      ? loadPersonHistory(db, person)
      : caller.personId !== null
        ? loadPersonHistory(db, person, caller.personId)
        : Promise.resolve([]),
    isAdmin
      ? loadAdminAuthUser(db, person.id, (options.clock ?? systemClock).now())
      : Promise.resolve(undefined),
    isAdmin
      ? loadAdminAccounts(db, person.id, {
          ...options,
          canSelfUnlinkPerson: isSelf && person.status === "active" && person.merged_into === null,
        })
      : Promise.resolve(undefined),
    isAdmin ? loadOffboardingProgress(db, person.id) : Promise.resolve(undefined),
    isAdmin ? loadOpenOffboardingPlan(db, person.id) : Promise.resolve(undefined),
    loadPersonSummaries(db, relatedPersonIds),
  ]);

  // Under "participants" a person who takes part in none of these requests sees the history as hidden.
  const historyVisible = historyInFull || history.length > 0;
  const mergedInto =
    person.merged_into !== null ? relatedPeople.get(person.merged_into) : undefined;
  const owner =
    person.kind === "service" && person.owner_id !== null
      ? relatedPeople.get(person.owner_id)
      : undefined;

  return {
    person: {
      ...toPersonDirectoryItem(person, isAdmin, mergedInto, owner),
      ...(person.kind === "service" && person.purpose !== null ? { purpose: person.purpose } : {}),
      createdAt: person.created_at.toISOString(),
      ...(person.disabled_at !== null ? { disabledAt: person.disabled_at.toISOString() } : {}),
    },
    owns,
    ownedSystems,
    ...(serviceIdentities !== undefined ? { serviceIdentities } : {}),
    accessVisible,
    grants,
    bundleGrants,
    historyVisible,
    history,
    ...(isAdmin && authUser !== undefined ? { authUser } : {}),
    ...(isAdmin && accounts !== undefined ? { accounts } : {}),
    ...(isAdmin && offboarding !== undefined ? { offboarding } : {}),
    ...(isAdmin && offboardingPlan !== undefined ? { offboardingPlan } : {}),
  };
}

export async function listEntitlementHolders(
  db: DopuskDatabase,
  actor: Actor | null,
  entitlementId: number,
  query: ListQuery,
): Promise<EntitlementHoldersResponse> {
  const caller = callerOf(actor);
  const entitlement = await db
    .selectFrom("entitlement")
    .select(["id", "system_id"])
    .where("id", "=", String(entitlementId))
    .executeTakeFirst();
  if (!entitlement) {
    throw new AppError("not_found", "Entitlement not found");
  }

  const [settings, ownerMap] = await Promise.all([
    getSettings(db),
    ownersByEntitlement(db, [entitlement]),
  ]);
  const owners = ownerMap.get(entitlement.id) ?? [];
  const visible =
    settings.accessVisibility === "all" ||
    caller.isAdmin ||
    (settings.accessVisibility === "owners_admins" &&
      owners.some((owner) => owner.id === caller.personId));

  if (!visible) {
    throw new AppError("forbidden", "Holders are hidden by the access visibility setting", {
      reason: "visibility",
    });
  }

  const limit = pageLimit(query.limit);
  const cursor = query.cursor === undefined ? undefined : decodeCursor(query.cursor);

  let builder = db
    .selectFrom("access_grant")
    .innerJoin("person", "person.id", "access_grant.person_id")
    .select([
      "access_grant.id as grant_id",
      "access_grant.level",
      "access_grant.origin",
      "access_grant.valid_from",
      "access_grant.expires_at",
      "access_grant.status as grant_status",
      ...PERSON_SUMMARY_COLUMNS,
    ])
    .where("access_grant.entitlement_id", "=", entitlement.id)
    .where("access_grant.status", "in", ["active", "revoking"]);

  if (cursor) {
    builder = builder.where(
      sql<boolean>`(${sql.ref("person.full_name")}, ${sql.ref("access_grant.id")}) > (${cursor.fullName}::text, ${cursor.id}::bigint)`,
    );
  }

  const rows = await builder
    .orderBy("person.full_name", "asc")
    .orderBy("access_grant.id", "asc")
    .limit(limit + 1)
    .execute();

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  const revokeErrors = await lastRevokeErrors(
    db,
    page.filter((row) => row.grant_status === "revoking").map((row) => row.grant_id),
  );

  const items: EntitlementHolder[] = page.map((row) => ({
    person: toPersonSummary(row),
    grantId: Number(row.grant_id),
    ...(row.level !== null ? { level: row.level } : {}),
    origin: row.origin as GrantOrigin,
    validFrom: row.valid_from.toISOString(),
    ...(row.expires_at !== null ? { expiresAt: row.expires_at.toISOString() } : {}),
    status: row.grant_status as GrantStatus,
    ...(revokeErrors.has(row.grant_id) ? { lastRevokeError: revokeErrors.get(row.grant_id) } : {}),
  }));

  return {
    items,
    nextCursor:
      hasMore && last ? encodeCursor({ fullName: last.full_name, id: last.grant_id }) : null,
  };
}
