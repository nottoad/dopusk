import { type AppConfig, getEffectiveSystemCeiling, redactSecrets } from "@dopusk/config";
import {
  KEYCLOAK_CONNECTOR_TYPE,
  keycloakDirectRolesSchema,
} from "@dopusk/connector-keycloak/schema";
import {
  type ConnectorErrorReason,
  connectorErrorReasonSchema,
  DEFAULT_LIST_LIMIT,
  type DriftAccountState,
  type DriftItem,
  type DriftListQuery,
  type DriftListResponse,
  type DriftResolution,
  driftKindSchema,
  type GrantBundleHolder,
  MAX_LIST_LIMIT,
  managedBySchema,
  type PersonKind,
  type PersonStatus,
  type PersonSummary,
  type ReconcileMode,
  type ReconcileRun,
  type ReconcileRunStatus,
  type ReconcileRunsQuery,
  type ReconcileRunsResponse,
  type ReconcileSummaryResponse,
  type SystemSummaryRef,
} from "@dopusk/contract";
import type { DB, DopuskDatabase, Json } from "@dopusk/db";
import { sql, type Transaction } from "kysely";
import type { Actor } from "../actor";
import { requireAdmin } from "../auth";
import { asReconcileMode, capMode, systemCeiling } from "../catalog/service";
import { findSystemConnection, getConnectorSchema } from "../connector-schemas";
import { AppError } from "../errors";
import {
  isAccountMissingInSnapshot,
  hasAccountDirectory as systemHasAccountDirectory,
} from "../external-accounts/snapshot-presence";
import {
  type CatalogRoleCarrier,
  detectDefaultRoleCatalogRolesBySystem,
  loadCatalogRoleCarriers,
  parseDriftDetails,
  resolveDirectRoleEffectiveMode,
} from "../reconcile";
import { getSystemSnapshotMeta } from "../snapshot";
import { requireDriftAdmin } from "./access";

export type DriftDb = DopuskDatabase | Transaction<DB>;

export interface DriftReadOptions {
  config: AppConfig;
  secretValues?: readonly string[];
}

const POSITIVE_INT_RE = /^[1-9]\d*$/;
const MAX_PG_BIGINT = 9_223_372_036_854_775_807n;
const CONNECTOR_ERROR_REASON_SET: ReadonlySet<string> = new Set(connectorErrorReasonSchema.options);

interface TimestampCursor {
  at: string;
  id: string;
}

interface DriftRow {
  id: string;
  kind: string;
  run_id: string;
  grant_id: string | null;
  detected_at: Date;
  resolved_at: Date | null;
  resolution: string | null;
  details: Json;
  last_error: string | null;
  entitlement_id: string | null;
  entitlement_code: string | null;
  entitlement_name: string | null;
  managed_by: string | null;
  reconcile_mode: string | null;
  system_id: string;
  system_code: string;
  system_name: string;
  connector_type: string;
  system_mark: number;
  system_icon_at: Date | null;
  extra_account_id: string | null;
  extra_account_external_id: string | null;
  extra_account_login: string | null;
  extra_account_person_id: string | null;
  extra_account_disabled_at: Date | null;
  grant_account_id: string | null;
  grant_account_external_id: string | null;
  grant_account_login: string | null;
  grant_account_person_id: string | null;
  grant_account_disabled_at: Date | null;
  person_id: string | null;
  person_login: string | null;
  person_full_name: string | null;
  person_kind: string | null;
  person_status: string | null;
  person_title: string | null;
  person_team: string | null;
  person_owner_id: string | null;
  snapshot_account_id: string | null;
  snapshot_attrs: Json | null;
  snapshot_seen_at: Date | null;
  system_has_account_snapshot: boolean | number;
  snapshot_has_membership: boolean | number;
}

interface ReconcileRunRow {
  id: string;
  system_id: string;
  started_at: Date;
  finished_at: Date | null;
  status: string;
  ceiling: string;
  entitlements_checked: number;
  extra_found: number;
  missing_found: number;
  object_found: number;
  account_found: number;
  direct_role_found: number;
  enforced: number;
  error: string | null;
  system_code: string;
  system_name: string;
  system_mark: number;
  system_icon_at: Date | null;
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

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function toIsoString(value: Date | string): string {
  return toDate(value).toISOString();
}

function invalidCursor(): AppError {
  return new AppError("validation", "Invalid pagination cursor", {
    issues: [{ path: "cursor", message: "Invalid pagination cursor" }],
  });
}

function encodeTimestampCursor(at: Date | string, id: string): string {
  return Buffer.from(JSON.stringify({ at: toIsoString(at), id }), "utf8").toString("base64url");
}

function decodeTimestampCursor(raw: string): TimestampCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw invalidCursor();
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("at" in parsed) ||
    !("id" in parsed) ||
    typeof parsed.at !== "string" ||
    typeof parsed.id !== "string" ||
    !POSITIVE_INT_RE.test(parsed.id) ||
    BigInt(parsed.id) > MAX_PG_BIGINT
  ) {
    throw invalidCursor();
  }
  const timestamp = new Date(parsed.at);
  if (Number.isNaN(timestamp.getTime())) {
    throw invalidCursor();
  }
  return { at: timestamp.toISOString(), id: parsed.id };
}

export function extractSnapshotEmail(attrs: Json | null | undefined): string | undefined {
  if (attrs === null || attrs === undefined || typeof attrs !== "object" || Array.isArray(attrs)) {
    return undefined;
  }
  const raw = (attrs as Record<string, unknown>).email;
  if (typeof raw !== "string") {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function extractSnapshotEnabled(attrs: Json | null | undefined): boolean | undefined {
  if (attrs === null || attrs === undefined || typeof attrs !== "object" || Array.isArray(attrs)) {
    return undefined;
  }
  const raw = (attrs as Record<string, unknown>).enabled;
  return typeof raw === "boolean" ? raw : undefined;
}

// Reads whether a connector's snapshot reports an account as enabled again; used only to clear
// disabled_by_dopusk after an external re-enable (not for disabled_in_source, since PostgreSQL
// NOLOGIN without disabled_at is normal in JIT mode).
function extractSnapshotAccountEnabled(
  connectorType: string,
  attrs: Json | null | undefined,
): boolean | undefined {
  if (attrs === null || attrs === undefined || typeof attrs !== "object" || Array.isArray(attrs)) {
    return undefined;
  }
  const record = attrs as Record<string, unknown>;
  switch (connectorType) {
    case "postgres":
      return typeof record.canLogin === "boolean" ? record.canLogin : undefined;
    case "tailscale": {
      if (typeof record.status !== "string") {
        return undefined;
      }
      const normalized = record.status.trim().toLowerCase();
      return normalized.length > 0 ? normalized !== "suspended" : undefined;
    }
    case "headscale":
      return undefined;
    default:
      return typeof record.enabled === "boolean" ? record.enabled : undefined;
  }
}

export function isAccountDisabledState(input: {
  readonly connectorType: string;
  readonly disabledAt: Date | string | null;
  readonly snapshotAttrs: Json | null | undefined;
  readonly snapshotSeenAt: Date | string | null | undefined;
}): boolean {
  if (input.disabledAt !== null) {
    const snapshotAccountEnabled = extractSnapshotAccountEnabled(
      input.connectorType,
      input.snapshotAttrs,
    );
    const snapshotSeenAt =
      input.snapshotSeenAt !== null && input.snapshotSeenAt !== undefined
        ? toDate(input.snapshotSeenAt)
        : null;
    const disabledAt = toDate(input.disabledAt);
    if (
      snapshotAccountEnabled === true &&
      snapshotSeenAt !== null &&
      snapshotSeenAt.getTime() > disabledAt.getTime()
    ) {
      return false;
    }
    return true;
  }
  return extractSnapshotEnabled(input.snapshotAttrs) === false;
}

function resolveAccountSourceState(
  row: DriftRow,
  accountId: string | null,
  accountDisabledAt: Date | null,
  hasAccountDirectory: boolean,
): DriftAccountState | undefined {
  if (accountId === null) {
    return undefined;
  }
  if (row.snapshot_account_id === null) {
    if (
      isAccountMissingInSnapshot({
        hasAccountDirectory,
        systemHasAccountSnapshot: row.system_has_account_snapshot,
        inAccountSnapshot: false,
        snapshotHasMembership: row.snapshot_has_membership,
      })
    ) {
      return "not_in_system";
    }
    return accountDisabledAt !== null ? "disabled_by_dopusk" : undefined;
  }
  if (accountDisabledAt !== null) {
    const snapshotAccountEnabled = extractSnapshotAccountEnabled(
      row.connector_type,
      row.snapshot_attrs,
    );
    const snapshotSeenAt = row.snapshot_seen_at !== null ? toDate(row.snapshot_seen_at) : null;
    const disabledAt = toDate(accountDisabledAt);
    if (
      snapshotAccountEnabled === true &&
      snapshotSeenAt !== null &&
      snapshotSeenAt.getTime() > disabledAt.getTime()
    ) {
      return undefined;
    }
    return "disabled_by_dopusk";
  }
  if (extractSnapshotEnabled(row.snapshot_attrs) === false) {
    return "disabled_in_source";
  }
  return undefined;
}

async function loadOpenExtraCounts(
  db: DriftDb,
  accountIds: readonly string[],
  config: AppConfig,
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (accountIds.length === 0) {
    return counts;
  }
  const ignoredDirectRoleSystemCodes = config.systems
    .filter(
      (sys) =>
        sys.type === KEYCLOAK_CONNECTOR_TYPE &&
        keycloakDirectRolesSchema.safeParse(sys.connection?.directRoles).data?.mode === "ignore",
    )
    .map((sys) => sys.code);

  const rows = await db
    .selectFrom("drift_event")
    .innerJoin("external_account", "external_account.id", "drift_event.external_account_id")
    .innerJoin("target_system", "target_system.id", "external_account.system_id")
    .leftJoin("entitlement", "entitlement.id", "drift_event.entitlement_id")
    .select(["drift_event.external_account_id", (eb) => eb.fn.countAll<string>().as("cnt")])
    .where("drift_event.resolved_at", "is", null)
    .where("drift_event.external_account_id", "in", [...accountIds])
    .where((eb) => {
      const directRoleCond =
        ignoredDirectRoleSystemCodes.length > 0
          ? eb.and([
              eb("drift_event.kind", "=", "direct_role"),
              eb("target_system.code", "not in", ignoredDirectRoleSystemCodes),
            ])
          : eb("drift_event.kind", "=", "direct_role");
      return eb.or([
        eb.and([
          eb("drift_event.kind", "=", "extra"),
          eb("entitlement.system_id", "=", eb.ref("external_account.system_id")),
        ]),
        directRoleCond,
      ]);
    })
    .groupBy("drift_event.external_account_id")
    .execute();
  for (const row of rows) {
    if (row.external_account_id !== null) {
      const cnt = Number(row.cnt);
      if (cnt > 0) {
        counts.set(row.external_account_id, cnt);
      }
    }
  }
  return counts;
}

export function toSystemRef(row: {
  system_code: string;
  system_name: string;
  system_mark: number;
  system_icon_at: Date | null;
}): SystemSummaryRef {
  return {
    code: row.system_code,
    name: row.system_name,
    mark: row.system_mark,
    ...(row.system_icon_at !== null ? { iconAt: toIsoString(row.system_icon_at) } : {}),
  };
}

function toLastError(value: string | null): ConnectorErrorReason | undefined {
  if (value === null) {
    return undefined;
  }
  return CONNECTOR_ERROR_REASON_SET.has(value) ? (value as ConnectorErrorReason) : "unknown";
}

function toPersonSummary(row: DriftRow): PersonSummary | undefined {
  if (
    row.person_id === null ||
    row.person_login === null ||
    row.person_full_name === null ||
    row.person_kind === null ||
    row.person_status === null
  ) {
    return undefined;
  }
  return {
    id: Number(row.person_id),
    login: row.person_login,
    fullName: row.person_full_name,
    kind: row.person_kind as PersonKind,
    status: row.person_status as PersonStatus,
    ...(row.person_title !== null ? { title: row.person_title } : {}),
    ...(row.person_team !== null ? { team: row.person_team } : {}),
  };
}

function parseObjectDetails(details: Json): DriftItem["object"] {
  if (typeof details !== "object" || details === null || Array.isArray(details)) {
    return undefined;
  }
  if (details.group_missing === true) {
    return { groupMissing: true };
  }
  const roles = details.roles;
  if (typeof roles !== "object" || roles === null || Array.isArray(roles)) {
    return undefined;
  }
  const missingRoles = Array.isArray(roles.missing)
    ? roles.missing.filter((value): value is string => typeof value === "string")
    : [];
  const extraRoles = Array.isArray(roles.extra)
    ? roles.extra.filter((value): value is string => typeof value === "string")
    : [];
  if (missingRoles.length === 0 && extraRoles.length === 0) {
    return undefined;
  }
  return {
    ...(missingRoles.length > 0 ? { missingRoles } : {}),
    ...(extraRoles.length > 0 ? { extraRoles } : {}),
  };
}

async function loadDirectRoleCarriers(
  db: DriftDb,
  rows: readonly Pick<DriftRow, "kind" | "system_id">[],
): Promise<Map<string, CatalogRoleCarrier[]>> {
  const systemIds = new Set(
    rows.filter((row) => row.kind === "direct_role").map((row) => row.system_id),
  );
  const carriers = new Map<string, CatalogRoleCarrier[]>();
  for (const systemId of systemIds) {
    carriers.set(systemId, await loadCatalogRoleCarriers(db, systemId));
  }
  return carriers;
}

// Access packages holding the grants of `missing` items through a live source.
async function loadBundleHolders(
  db: DriftDb,
  rows: readonly Pick<DriftRow, "kind" | "grant_id">[],
): Promise<Map<string, GrantBundleHolder[]>> {
  const result = new Map<string, GrantBundleHolder[]>();
  const grantIds = [
    ...new Set(
      rows.flatMap((row) =>
        row.kind === "missing" && row.grant_id !== null ? [row.grant_id] : [],
      ),
    ),
  ];
  if (grantIds.length === 0) {
    return result;
  }
  const holders = await db
    .selectFrom("access_grant_source")
    .innerJoin("bundle_grant", "bundle_grant.id", "access_grant_source.bundle_grant_id")
    .innerJoin("access_bundle", "access_bundle.id", "bundle_grant.bundle_id")
    .select([
      "access_grant_source.grant_id",
      "bundle_grant.id as bundle_grant_id",
      "access_bundle.id as bundle_id",
      "access_bundle.name as bundle_name",
    ])
    .where("access_grant_source.grant_id", "in", grantIds)
    .where("access_grant_source.released_at", "is", null)
    .orderBy("bundle_grant.id")
    .execute();
  for (const holder of holders) {
    const list = result.get(holder.grant_id) ?? [];
    list.push({
      bundleGrantId: Number(holder.bundle_grant_id),
      bundle: { id: Number(holder.bundle_id), name: holder.bundle_name },
    });
    result.set(holder.grant_id, list);
  }
  return result;
}

function mapDriftRow(
  row: DriftRow,
  callerPersonId: number | null,
  config: AppConfig,
  openExtraCounts: ReadonlyMap<string, number>,
  directRoleCarriers: ReadonlyMap<string, readonly CatalogRoleCarrier[]>,
  bundleHolders: ReadonlyMap<string, readonly GrantBundleHolder[]>,
): DriftItem {
  const parsedDetails = parseDriftDetails(row.details);
  const ceiling = systemCeiling(row.system_code, config);
  // A direct_role item has no entitlement of its own; its mode comes from the entitlements
  // carrying its roles, the same rule the automatic removal applies.
  const effectiveMode =
    row.kind === "direct_role"
      ? resolveDirectRoleEffectiveMode(
          directRoleCarriers.get(row.system_id) ?? [],
          parsedDetails.catalogRoles ?? [],
          { systemCeiling: ceiling },
        ).mode
      : row.reconcile_mode !== null
        ? capMode(asReconcileMode(row.reconcile_mode), ceiling)
        : ceiling;
  const accountId = row.extra_account_id ?? row.grant_account_id;
  const accountExternalId = row.extra_account_external_id ?? row.grant_account_external_id;
  const accountLogin = row.extra_account_login ?? row.grant_account_login;
  const accountPersonId = row.extra_account_person_id ?? row.grant_account_person_id;
  const accountDisabledAt = row.extra_account_disabled_at ?? row.grant_account_disabled_at;
  const accountEmail = extractSnapshotEmail(row.snapshot_attrs);
  const connection = findSystemConnection(config.systems, row.system_code, row.connector_type);
  const schema = getConnectorSchema(row.connector_type, connection);
  const hasAccountDirectory = systemHasAccountDirectory(
    row.connector_type,
    row.system_code,
    config.systems,
  );
  const sourceState = resolveAccountSourceState(
    row,
    accountId,
    accountDisabledAt,
    hasAccountDirectory,
  );
  const openExtraCount = accountId !== null ? openExtraCounts.get(accountId) : undefined;

  const account =
    accountId !== null && accountExternalId !== null
      ? {
          id: Number(accountId),
          externalId: accountExternalId,
          ...(accountLogin !== null ? { login: accountLogin } : {}),
          ...(accountEmail !== undefined ? { email: accountEmail } : {}),
          ...(accountPersonId !== null ? { personId: Number(accountPersonId) } : {}),
          ...(sourceState !== undefined ? { sourceState } : {}),
          ...(openExtraCount !== undefined ? { openExtraCount } : {}),
        }
      : undefined;

  const system = toSystemRef(row);
  const entitlement =
    row.entitlement_id !== null && row.entitlement_code !== null && row.entitlement_name !== null
      ? {
          id: Number(row.entitlement_id),
          code: row.entitlement_code,
          name: row.entitlement_name,
          system,
        }
      : undefined;
  const person = toPersonSummary(row);
  const kind = driftKindSchema.parse(row.kind);
  const actualLevel = parsedDetails.actualLevel ?? parsedDetails.level?.actual;
  const object = kind === "object" ? parseObjectDetails(row.details) : undefined;
  const accountState =
    kind === "account" && parsedDetails.accountState !== undefined
      ? {
          actualEnabled: parsedDetails.accountState.actualEnabled,
          expectedEnabled: parsedDetails.accountState.expectedEnabled,
          supported:
            schema?.capabilities.includes(
              parsedDetails.accountState.expectedEnabled ? "enableAccount" : "disableAccount",
            ) ?? false,
        }
      : undefined;
  const directRoles =
    kind === "direct_role" && parsedDetails.directRoles !== undefined
      ? {
          roles: [...parsedDetails.directRoles],
          catalogRoles: [...(parsedDetails.catalogRoles ?? [])],
          ...(parsedDetails.viaComposite && parsedDetails.viaComposite.length > 0
            ? {
                viaComposite: parsedDetails.viaComposite.map((entry) => ({
                  directRole: entry.directRole,
                  catalogRoles: [...entry.catalogRoles],
                })),
              }
            : {}),
        }
      : undefined;
  const lastError = toLastError(row.last_error);
  const heldBy =
    row.kind === "missing" && row.grant_id !== null ? bundleHolders.get(row.grant_id) : undefined;

  return {
    id: Number(row.id),
    kind,
    system,
    ...(entitlement !== undefined ? { entitlement } : {}),
    effectiveMode,
    managedBy: row.managed_by !== null ? managedBySchema.parse(row.managed_by) : "dopusk",
    ...(account !== undefined ? { account } : {}),
    ...(person !== undefined ? { person } : {}),
    ...(row.grant_id !== null ? { grantId: Number(row.grant_id) } : {}),
    ...(heldBy !== undefined && heldBy.length > 0 ? { heldBy: [...heldBy] } : {}),
    ...(actualLevel !== undefined ? { actualLevel } : {}),
    ...(parsedDetails.level !== undefined ? { level: parsedDetails.level } : {}),
    ...(object !== undefined ? { object } : {}),
    ...(accountState !== undefined ? { accountState } : {}),
    ...(directRoles !== undefined ? { directRoles } : {}),
    ...(lastError !== undefined ? { lastError } : {}),
    runId: Number(row.run_id),
    detectedAt: toIsoString(row.detected_at),
    ...(row.resolved_at !== null ? { resolvedAt: toIsoString(row.resolved_at) } : {}),
    ...(row.resolution !== null ? { resolution: row.resolution as DriftResolution } : {}),
    // A service identity is its owner's own account, as the drift actions treat it.
    isOwnAccount:
      callerPersonId !== null &&
      [row.person_id, row.person_owner_id].some(
        (personId) => personId !== null && Number(personId) === callerPersonId,
      ),
  };
}

function driftBaseQuery(db: DriftDb) {
  return db
    .selectFrom("drift_event")
    .leftJoin("entitlement", "entitlement.id", "drift_event.entitlement_id")
    .leftJoin("access_grant", "access_grant.id", "drift_event.grant_id")
    .leftJoin(
      "external_account as extra_account",
      "extra_account.id",
      "drift_event.external_account_id",
    )
    .innerJoin("target_system", (join) =>
      join.on(
        "target_system.id",
        "=",
        sql<string>`coalesce(${sql.ref("entitlement.system_id")}, ${sql.ref("extra_account.system_id")})`,
      ),
    )
    .leftJoin("external_account as grant_account", (join) =>
      join
        .onRef("grant_account.system_id", "=", "entitlement.system_id")
        .onRef("grant_account.person_id", "=", "access_grant.person_id"),
    )
    .leftJoin("person", (join) =>
      join.on(
        "person.id",
        "=",
        sql<string>`coalesce(${sql.ref("extra_account.person_id")}, ${sql.ref("access_grant.person_id")})`,
      ),
    )
    .leftJoin("external_object", (join) =>
      join
        .onRef("external_object.system_id", "=", "target_system.id")
        .on("external_object.kind", "=", "account")
        .on("external_object.parent_external_id", "=", "")
        .on(
          "external_object.external_id",
          "=",
          sql<string>`coalesce(${sql.ref("extra_account.external_id")}, ${sql.ref("grant_account.external_id")})`,
        ),
    )
    .select([
      "drift_event.id",
      "drift_event.kind",
      "drift_event.run_id",
      "drift_event.grant_id",
      "drift_event.detected_at",
      "drift_event.resolved_at",
      "drift_event.resolution",
      "drift_event.details",
      "drift_event.last_error",
      "entitlement.id as entitlement_id",
      "entitlement.code as entitlement_code",
      "entitlement.name as entitlement_name",
      "entitlement.managed_by",
      "entitlement.reconcile_mode",
      "target_system.id as system_id",
      "target_system.code as system_code",
      "target_system.name as system_name",
      "target_system.connector_type as connector_type",
      "target_system.mark as system_mark",
      "target_system.icon_at as system_icon_at",
      "extra_account.id as extra_account_id",
      "extra_account.external_id as extra_account_external_id",
      "extra_account.login as extra_account_login",
      "extra_account.person_id as extra_account_person_id",
      "extra_account.disabled_at as extra_account_disabled_at",
      "grant_account.id as grant_account_id",
      "grant_account.external_id as grant_account_external_id",
      "grant_account.login as grant_account_login",
      "grant_account.person_id as grant_account_person_id",
      "grant_account.disabled_at as grant_account_disabled_at",
      "person.id as person_id",
      "person.login as person_login",
      "person.full_name as person_full_name",
      "person.kind as person_kind",
      "person.status as person_status",
      "person.title as person_title",
      "person.team as person_team",
      "person.owner_id as person_owner_id",
      "external_object.id as snapshot_account_id",
      "external_object.attrs as snapshot_attrs",
      "external_object.seen_at as snapshot_seen_at",
    ])
    .select((eb) => [
      eb
        .exists(
          eb
            .selectFrom("external_object as snap_acc")
            .select("snap_acc.id")
            .whereRef("snap_acc.system_id", "=", "target_system.id")
            .where("snap_acc.kind", "=", "account"),
        )
        .as("system_has_account_snapshot"),
      eb
        .exists(
          eb
            .selectFrom("external_object as snap_mem")
            .select("snap_mem.id")
            .whereRef("snap_mem.system_id", "=", "target_system.id")
            .where("snap_mem.kind", "=", "membership")
            .where(
              "snap_mem.external_id",
              "=",
              sql<string>`coalesce(${sql.ref("extra_account.external_id")}, ${sql.ref("grant_account.external_id")})`,
            ),
        )
        .as("snapshot_has_membership"),
    ]);
}

export async function loadDriftItemById(
  db: DriftDb,
  driftId: string,
  callerPersonId: number | null,
  config: AppConfig,
): Promise<DriftItem | undefined> {
  const row = await driftBaseQuery(db).where("drift_event.id", "=", driftId).executeTakeFirst();
  if (!row) {
    return undefined;
  }
  const accountId = row.extra_account_id ?? row.grant_account_id;
  const openExtraCounts = await loadOpenExtraCounts(
    db,
    accountId !== null ? [accountId] : [],
    config,
  );
  return mapDriftRow(
    row,
    callerPersonId,
    config,
    openExtraCounts,
    await loadDirectRoleCarriers(db, [row]),
    await loadBundleHolders(db, [row]),
  );
}

function mapRunRow(row: ReconcileRunRow, secretValues: readonly string[]): ReconcileRun {
  return {
    id: Number(row.id),
    system: toSystemRef(row),
    startedAt: toIsoString(row.started_at),
    ...(row.finished_at !== null ? { finishedAt: toIsoString(row.finished_at) } : {}),
    status: row.status as ReconcileRunStatus,
    ceiling: asReconcileMode(row.ceiling),
    entitlementsChecked: row.entitlements_checked,
    extraFound: row.extra_found,
    missingFound: row.missing_found,
    objectFound: row.object_found,
    accountFound: row.account_found,
    directRoleFound: row.direct_role_found,
    enforced: row.enforced,
    ...(row.error !== null ? { error: redactSecrets(row.error, secretValues) } : {}),
  };
}

export async function listDrift(
  db: DriftDb,
  actor: Actor | null,
  query: DriftListQuery,
  options: DriftReadOptions,
): Promise<DriftListResponse> {
  const admin = requireDriftAdmin(actor);
  const limit = pageLimit(query.limit);
  const cursor = query.cursor === undefined ? undefined : decodeTimestampCursor(query.cursor);

  let builder = driftBaseQuery(db);
  if (query.system !== undefined) {
    builder = builder.where("target_system.code", "=", assertNoNulByte(query.system, "system"));
  }
  if (query.entitlement !== undefined) {
    builder = builder.where("drift_event.entitlement_id", "=", String(query.entitlement));
  }
  if (query.kind !== undefined) {
    builder = builder.where("drift_event.kind", "=", query.kind);
  }
  if (query.managedBy === "leads") {
    builder = builder.where("entitlement.managed_by", "=", "leads");
  } else if (query.managedBy === "dopusk") {
    builder = builder.where(
      sql<boolean>`coalesce(${sql.ref("entitlement.managed_by")}, 'dopusk') = 'dopusk'`,
    );
  }
  if (query.open === true) {
    builder = builder.where("drift_event.resolved_at", "is", null);
  } else if (query.open === false) {
    builder = builder.where("drift_event.resolved_at", "is not", null);
  }
  if (cursor) {
    builder = builder.where(
      sql<boolean>`(${sql.ref("drift_event.detected_at")}, ${sql.ref("drift_event.id")}) < (${cursor.at}::timestamptz, ${cursor.id}::bigint)`,
    );
  }

  const rows = await builder
    .orderBy("drift_event.detected_at", "desc")
    .orderBy("drift_event.id", "desc")
    .limit(limit + 1)
    .execute();

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  const accountIds = [
    ...new Set(
      page
        .map((row) => row.extra_account_id ?? row.grant_account_id)
        .filter((id): id is string => id !== null),
    ),
  ];
  const openExtraCounts = await loadOpenExtraCounts(db, accountIds, options.config);
  const [directRoleCarriers, bundleHolders] = await Promise.all([
    loadDirectRoleCarriers(db, page),
    loadBundleHolders(db, page),
  ]);

  return {
    items: page.map((row) =>
      mapDriftRow(
        row,
        admin.personId,
        options.config,
        openExtraCounts,
        directRoleCarriers,
        bundleHolders,
      ),
    ),
    nextCursor: hasMore && last ? encodeTimestampCursor(last.detected_at, last.id) : null,
  };
}

export async function listReconcileRuns(
  db: DriftDb,
  actor: Actor | null,
  query: ReconcileRunsQuery,
  options: Pick<DriftReadOptions, "secretValues"> = {},
): Promise<ReconcileRunsResponse> {
  requireAdmin(actor);
  const limit = pageLimit(query.limit);
  const cursor = query.cursor === undefined ? undefined : decodeTimestampCursor(query.cursor);
  const secretValues = options.secretValues ?? [];

  let builder = db
    .selectFrom("reconcile_run")
    .innerJoin("target_system", "target_system.id", "reconcile_run.system_id")
    .select([
      "reconcile_run.id",
      "reconcile_run.system_id",
      "reconcile_run.started_at",
      "reconcile_run.finished_at",
      "reconcile_run.status",
      "reconcile_run.ceiling",
      "reconcile_run.entitlements_checked",
      "reconcile_run.extra_found",
      "reconcile_run.missing_found",
      "reconcile_run.object_found",
      "reconcile_run.account_found",
      "reconcile_run.direct_role_found",
      "reconcile_run.enforced",
      "reconcile_run.error",
      "target_system.code as system_code",
      "target_system.name as system_name",
      "target_system.mark as system_mark",
      "target_system.icon_at as system_icon_at",
    ]);

  if (query.system !== undefined) {
    builder = builder.where("target_system.code", "=", assertNoNulByte(query.system, "system"));
  }
  if (cursor) {
    builder = builder.where(
      sql<boolean>`(${sql.ref("reconcile_run.started_at")}, ${sql.ref("reconcile_run.id")}) < (${cursor.at}::timestamptz, ${cursor.id}::bigint)`,
    );
  }

  const rows = await builder
    .orderBy("reconcile_run.started_at", "desc")
    .orderBy("reconcile_run.id", "desc")
    .limit(limit + 1)
    .execute();

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];

  return {
    items: page.map((row) => mapRunRow(row, secretValues)),
    nextCursor: hasMore && last ? encodeTimestampCursor(last.started_at, last.id) : null,
  };
}

export async function getReconcileSummary(
  db: DriftDb,
  actor: Actor | null,
  options: DriftReadOptions,
): Promise<ReconcileSummaryResponse> {
  requireAdmin(actor);
  const secretValues = options.secretValues ?? [];

  const dbSystems = await db
    .selectFrom("target_system")
    .select(["id", "code", "name", "mark", "icon_at", "connector_type"])
    .execute();
  const dbByCode = new Map(dbSystems.map((row) => [row.code, row]));
  const systemIds = dbSystems.map((row) => row.id);
  const keycloakSystemIds = dbSystems
    .filter((row) => row.connector_type === KEYCLOAK_CONNECTOR_TYPE)
    .map((row) => row.id);

  const lastRunBySystemId = new Map<string, ReconcileRun>();
  const openCountBySystemId = new Map<string, number>();
  let defaultRoleCatalogRolesBySystem = new Map<string, string[]>();

  if (systemIds.length > 0) {
    const [lastRunRows, openCountRows, detectedDefaultRoleCatalogRoles] = await Promise.all([
      db
        .selectFrom("reconcile_run")
        .innerJoin("target_system", "target_system.id", "reconcile_run.system_id")
        .distinctOn("reconcile_run.system_id")
        .select([
          "reconcile_run.id",
          "reconcile_run.system_id",
          "reconcile_run.started_at",
          "reconcile_run.finished_at",
          "reconcile_run.status",
          "reconcile_run.ceiling",
          "reconcile_run.entitlements_checked",
          "reconcile_run.extra_found",
          "reconcile_run.missing_found",
          "reconcile_run.object_found",
          "reconcile_run.account_found",
          "reconcile_run.direct_role_found",
          "reconcile_run.enforced",
          "reconcile_run.error",
          "target_system.code as system_code",
          "target_system.name as system_name",
          "target_system.mark as system_mark",
          "target_system.icon_at as system_icon_at",
        ])
        .where("reconcile_run.system_id", "in", systemIds)
        .orderBy("reconcile_run.system_id", "asc")
        .orderBy("reconcile_run.started_at", "desc")
        .orderBy("reconcile_run.id", "desc")
        .execute(),
      db
        .selectFrom("drift_event")
        .leftJoin("entitlement", "entitlement.id", "drift_event.entitlement_id")
        .leftJoin("external_account", "external_account.id", "drift_event.external_account_id")
        .select([
          sql<string>`coalesce(${sql.ref("entitlement.system_id")}, ${sql.ref("external_account.system_id")})`.as(
            "system_id",
          ),
          (eb) => eb.fn.countAll<string>().as("cnt"),
        ])
        .where(
          sql<string>`coalesce(${sql.ref("entitlement.system_id")}, ${sql.ref("external_account.system_id")})`,
          "in",
          systemIds,
        )
        .where("drift_event.resolved_at", "is", null)
        .groupBy(
          sql`coalesce(${sql.ref("entitlement.system_id")}, ${sql.ref("external_account.system_id")})`,
        )
        .execute(),
      detectDefaultRoleCatalogRolesBySystem(db, keycloakSystemIds),
    ]);

    defaultRoleCatalogRolesBySystem = detectedDefaultRoleCatalogRoles;

    for (const row of lastRunRows) {
      lastRunBySystemId.set(row.system_id, mapRunRow(row, secretValues));
    }
    for (const row of openCountRows) {
      openCountBySystemId.set(row.system_id, Number(row.cnt));
    }
  }

  const systems: ReconcileSummaryResponse["systems"] = [];
  for (const system of options.config.systems) {
    const dbRow = dbByCode.get(system.code);
    const meta = dbRow
      ? await getSystemSnapshotMeta(db, dbRow.id)
      : { snapshotAt: null, snapshotMissing: true };
    const lastRun = dbRow ? lastRunBySystemId.get(dbRow.id) : undefined;
    const defaultRoleCatalogRoles = dbRow
      ? defaultRoleCatalogRolesBySystem.get(dbRow.id)
      : undefined;
    const ceiling: ReconcileMode = getEffectiveSystemCeiling(
      system.reconcileCeiling,
      options.config.reconcileCeiling,
    );

    systems.push({
      system: {
        code: system.code,
        name: system.name,
        mark: dbRow?.mark ?? system.mark ?? 0,
        ...(dbRow?.icon_at !== null && dbRow?.icon_at !== undefined
          ? { iconAt: toIsoString(dbRow.icon_at) }
          : {}),
      },
      ceiling,
      ...(lastRun !== undefined ? { lastRun } : {}),
      snapshotAt: meta.snapshotAt ? meta.snapshotAt.toISOString() : null,
      snapshotMissing: meta.snapshotMissing,
      openDriftCount: dbRow ? (openCountBySystemId.get(dbRow.id) ?? 0) : 0,
      ...(defaultRoleCatalogRoles && defaultRoleCatalogRoles.length > 0
        ? { defaultRoleCatalogRoles }
        : {}),
    });
  }

  return {
    systems,
    ...(options.config.reconcileCeiling !== undefined
      ? { globalCeiling: options.config.reconcileCeiling }
      : {}),
  };
}
