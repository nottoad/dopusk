import type {
  AdminBundle,
  AdminBundlesQuery,
  AdminBundlesResponse,
  AdminSettings,
  BundleComponent,
  CatalogBundle,
  CatalogBundleDetail,
  CatalogBundlesQuery,
  CatalogBundlesResponse,
} from "@dopusk/contract";
import type { DB, DopuskDatabase } from "@dopusk/db";
import { type RawBuilder, type Selectable, sql, type Transaction } from "kysely";
import type { Actor } from "../actor";
import { requireAdmin, requireAuth } from "../auth";
import { seesOthersAccess } from "../catalog/coverage";
import { ownersByEntitlement } from "../catalog/owners";
import { toTerm } from "../catalog/service";
import { AppError } from "../errors";
import { canReadRequest } from "../requests/read";
import { getSettings } from "../settings";
import { bundleTerm, isBundleRequestable } from "./term";

type BundleDb = DopuskDatabase | Transaction<DB>;
export type BundleRow = Selectable<DB["access_bundle"]>;

export interface ComponentRow {
  bundle_id: string;
  entitlement_id: string;
  level: string | null;
  code: string;
  name: string;
  system_id: string;
  retired_at: Date | null;
  term_policy: string;
  default_term_days: number | null;
  max_term_days: number | null;
  approval_class: string;
  system_code: string;
  system_name: string;
  system_mark: number;
  system_icon_at: Date | null;
}

interface Caller {
  personId: number | null;
  isAdmin: boolean;
}

export function bundleNotFound(): AppError {
  return new AppError("not_found", "Access package not found");
}

export async function loadComponents(
  db: BundleDb,
  bundleIds: readonly string[],
): Promise<Map<string, ComponentRow[]>> {
  const result = new Map<string, ComponentRow[]>();
  if (bundleIds.length === 0) {
    return result;
  }
  const rows = await db
    .selectFrom("access_bundle_item")
    .innerJoin("entitlement", "entitlement.id", "access_bundle_item.entitlement_id")
    .innerJoin("target_system", "target_system.id", "entitlement.system_id")
    .select([
      "access_bundle_item.bundle_id",
      "access_bundle_item.entitlement_id",
      "access_bundle_item.level",
      "entitlement.code",
      "entitlement.name",
      "entitlement.system_id",
      "entitlement.retired_at",
      "entitlement.term_policy",
      "entitlement.default_term_days",
      "entitlement.max_term_days",
      "entitlement.approval_class",
      "target_system.code as system_code",
      "target_system.name as system_name",
      "target_system.mark as system_mark",
      "target_system.icon_at as system_icon_at",
    ])
    .where("access_bundle_item.bundle_id", "in", [...bundleIds])
    .orderBy("access_bundle_item.bundle_id")
    .orderBy("access_bundle_item.entitlement_id")
    .execute();
  for (const row of rows) {
    const list = result.get(row.bundle_id) ?? [];
    list.push(row);
    result.set(row.bundle_id, list);
  }
  return result;
}

function toComponent(row: ComponentRow): BundleComponent {
  return {
    entitlement: {
      id: Number(row.entitlement_id),
      code: row.code,
      name: row.name,
      system: {
        code: row.system_code,
        name: row.system_name,
        mark: row.system_mark,
        ...(row.system_icon_at !== null ? { iconAt: row.system_icon_at.toISOString() } : {}),
      },
      ...(row.retired_at !== null ? { retired: true as const } : {}),
    },
    ...(row.level !== null ? { level: row.level } : {}),
  };
}

export function offerOf(
  bundle: Pick<BundleRow, "is_requestable" | "retired_at">,
  components: readonly ComponentRow[],
  settings: AdminSettings,
) {
  return {
    term: bundleTerm(components.map((component) => toTerm(component, settings))),
    requestable: isBundleRequestable(bundle, components),
  };
}

function searchExpression(q: string): RawBuilder<boolean> {
  if (q.includes("\0")) {
    throw new AppError("validation", "Invalid search query", {
      issues: [{ path: "q", message: "Must not contain NUL bytes" }],
    });
  }
  const pattern = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
  const conditions = ["name", "code", "description"].map(
    (column) =>
      sql<boolean>`${sql.ref(`access_bundle.${column}`)} collate "und-x-icu" ilike ${pattern}`,
  );
  return sql<boolean>`(${sql.join(conditions, sql` or `)})`;
}

async function countsOf(db: BundleDb, bundleIds: readonly string[]) {
  if (bundleIds.length === 0) {
    return { grants: new Map<string, number>(), requests: new Map<string, number>() };
  }
  const [grants, requests] = await Promise.all([
    db
      .selectFrom("bundle_grant")
      .select((eb) => ["bundle_id", eb.fn.countAll<string>().as("count")])
      .where("bundle_id", "in", [...bundleIds])
      .where("status", "=", "active")
      .groupBy("bundle_id")
      .execute(),
    db
      .selectFrom("request")
      .select((eb) => [
        "request.bundle_id",
        eb.fn.count<string>("request.id").distinct().as("count"),
      ])
      .where("request.bundle_id", "in", [...bundleIds])
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom("request_item")
            .select("request_item.id")
            .whereRef("request_item.request_id", "=", "request.id")
            .where("request_item.status", "=", "pending"),
        ),
      )
      .groupBy("request.bundle_id")
      .execute(),
  ]);
  return {
    grants: new Map(grants.map((row) => [row.bundle_id, Number(row.count)])),
    requests: new Map(
      requests.flatMap((row) =>
        row.bundle_id === null ? [] : [[row.bundle_id, Number(row.count)]],
      ),
    ),
  };
}

async function toAdminBundles(db: BundleDb, rows: readonly BundleRow[]): Promise<AdminBundle[]> {
  const ids = rows.map((row) => row.id);
  const [settings, components, counts] = await Promise.all([
    getSettings(db),
    loadComponents(db, ids),
    countsOf(db, ids),
  ]);
  return rows.map((row) => {
    const own = components.get(row.id) ?? [];
    const { term, requestable } = offerOf(row, own, settings);
    return {
      id: Number(row.id),
      code: row.code,
      name: row.name,
      ...(row.description !== null ? { description: row.description } : {}),
      ...(row.details !== null ? { details: row.details } : {}),
      isRequestable: row.is_requestable,
      requestable,
      revision: row.revision,
      retired: row.retired_at !== null,
      ...(row.retired_at !== null ? { retiredAt: row.retired_at.toISOString() } : {}),
      createdAt: row.created_at.toISOString(),
      components: own.map(toComponent),
      term,
      activeGrantsCount: counts.grants.get(row.id) ?? 0,
      pendingRequestsCount: counts.requests.get(row.id) ?? 0,
    };
  });
}

export async function adminBundleRecord(db: BundleDb, row: BundleRow): Promise<AdminBundle> {
  const [record] = await toAdminBundles(db, [row]);
  if (!record) {
    throw bundleNotFound();
  }
  return record;
}

export async function listAdminBundles(
  db: DopuskDatabase,
  actor: Actor | null,
  query: AdminBundlesQuery,
): Promise<AdminBundlesResponse> {
  requireAdmin(actor);
  let builder = db.selectFrom("access_bundle").selectAll();
  if (query.q !== undefined) {
    builder = builder.where(searchExpression(query.q));
  }
  if (query.retired !== undefined) {
    builder = builder.where("retired_at", query.retired ? "is not" : "is", null);
  }
  const rows = await builder.orderBy("name").orderBy("id").execute();
  return { items: await toAdminBundles(db, rows) };
}

export async function getAdminBundle(
  db: DopuskDatabase,
  actor: Actor | null,
  id: number,
): Promise<AdminBundle> {
  requireAdmin(actor);
  const row = await db
    .selectFrom("access_bundle")
    .selectAll()
    .where("id", "=", String(id))
    .executeTakeFirst();
  if (!row) {
    throw bundleNotFound();
  }
  return adminBundleRecord(db, row);
}

function callerOf(actor: Actor | null): Caller {
  const authed = requireAuth(actor);
  return {
    personId: authed.kind === "user" ? authed.personId : null,
    isAdmin: authed.kind === "user" && authed.role === "admin",
  };
}

interface RecipientMarkers {
  held: Map<string, number>;
  pending: Map<string, number>;
  heldEntitlements: Set<string>;
}

// Markers of the recipient follow the catalog rules: held packages and access only when the caller
// may see the recipient's access, a pending request only when the caller may read that request.
async function loadMarkers(
  db: BundleDb,
  caller: Caller,
  recipientId: number,
  bundleIds: readonly string[],
  entitlementIds: readonly string[],
): Promise<RecipientMarkers> {
  const recipient = String(recipientId);
  const [held, requests, grants] = await Promise.all([
    db
      .selectFrom("bundle_grant")
      .select(["id", "bundle_id"])
      .where("person_id", "=", recipient)
      .where("status", "=", "active")
      .where("bundle_id", "in", [...bundleIds])
      .execute(),
    db
      .selectFrom("request")
      .selectAll()
      .where("beneficiary_id", "=", recipient)
      .where("bundle_id", "in", [...bundleIds])
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom("request_item")
            .select("request_item.id")
            .whereRef("request_item.request_id", "=", "request.id")
            .where("request_item.status", "=", "pending"),
        ),
      )
      .orderBy("id")
      .execute(),
    entitlementIds.length === 0
      ? []
      : db
          .selectFrom("access_grant")
          .select("entitlement_id")
          .where("person_id", "=", recipient)
          .where("status", "=", "active")
          .where("entitlement_id", "in", [...entitlementIds])
          .execute(),
  ]);
  const pending = new Map<string, number>();
  for (const request of requests) {
    if (request.bundle_id === null || pending.has(request.bundle_id)) {
      continue;
    }
    const readable =
      recipientId === caller.personId ||
      (caller.personId === null
        ? (await getSettings(db)).requestVisibility === "all"
        : await canReadRequest(db, request, {
            personId: caller.personId,
            isAdmin: caller.isAdmin,
          }));
    if (readable) {
      pending.set(request.bundle_id, Number(request.id));
    }
  }
  return {
    held: new Map(held.map((row) => [row.bundle_id, Number(row.id)])),
    pending,
    heldEntitlements: new Set(grants.map((row) => row.entitlement_id)),
  };
}

async function toCatalogBundles(
  db: DopuskDatabase,
  caller: Caller,
  recipientId: number | null,
  rows: readonly BundleRow[],
): Promise<CatalogBundle[]> {
  const ids = rows.map((row) => row.id);
  const [settings, components] = await Promise.all([getSettings(db), loadComponents(db, ids)]);
  const all = [...components.values()].flat();
  const entitlementIds = [...new Set(all.map((component) => component.entitlement_id))];
  const markers =
    recipientId === null || rows.length === 0
      ? undefined
      : await loadMarkers(db, caller, recipientId, ids, entitlementIds);
  const self = recipientId === caller.personId;
  const owners =
    markers === undefined || self
      ? undefined
      : await ownersByEntitlement(
          db,
          all.map((component) => ({
            id: component.entitlement_id,
            system_id: component.system_id,
          })),
        );
  const seesHeld = self || seesOthersAccess(settings, caller, []);

  return rows.map((row) => {
    const own = components.get(row.id) ?? [];
    const held = seesHeld ? markers?.held.get(row.id) : undefined;
    const pending = markers?.pending.get(row.id);
    const componentsHeld = own.filter(
      (component) =>
        markers?.heldEntitlements.has(component.entitlement_id) === true &&
        (self || seesOthersAccess(settings, caller, owners?.get(component.entitlement_id) ?? [])),
    ).length;
    return {
      id: Number(row.id),
      code: row.code,
      name: row.name,
      ...(row.description !== null ? { description: row.description } : {}),
      components: own.map(toComponent),
      term: offerOf(row, own, settings).term,
      ...(held !== undefined ? { heldBundleGrantId: held } : {}),
      ...(pending !== undefined ? { pendingRequestId: pending } : {}),
      componentsHeld,
    };
  });
}

function requestableBundles(db: DopuskDatabase) {
  return db
    .selectFrom("access_bundle")
    .selectAll()
    .where("is_requestable", "=", true)
    .where("retired_at", "is", null)
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom("access_bundle_item")
            .innerJoin("entitlement", "entitlement.id", "access_bundle_item.entitlement_id")
            .select("access_bundle_item.entitlement_id")
            .whereRef("access_bundle_item.bundle_id", "=", "access_bundle.id")
            .where("entitlement.retired_at", "is not", null),
        ),
      ),
    );
}

export async function listCatalogBundles(
  db: DopuskDatabase,
  actor: Actor | null,
  query: CatalogBundlesQuery,
): Promise<CatalogBundlesResponse> {
  const caller = callerOf(actor);
  let builder = requestableBundles(db);
  if (query.q !== undefined) {
    builder = builder.where(searchExpression(query.q));
  }
  const rows = await builder.orderBy("name").orderBy("id").execute();
  return { items: await toCatalogBundles(db, caller, query.for ?? caller.personId, rows) };
}

export async function getCatalogBundle(
  db: DopuskDatabase,
  actor: Actor | null,
  id: number,
  query: Pick<CatalogBundlesQuery, "for">,
): Promise<CatalogBundleDetail> {
  const caller = callerOf(actor);
  const row = await requestableBundles(db).where("id", "=", String(id)).executeTakeFirst();
  if (!row) {
    throw bundleNotFound();
  }
  const [item] = await toCatalogBundles(db, caller, query.for ?? caller.personId, [row]);
  if (!item) {
    throw bundleNotFound();
  }
  return { ...item, ...(row.details !== null ? { details: row.details } : {}) };
}
