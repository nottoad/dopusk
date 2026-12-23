import { type SystemConfig, systemClock } from "@dopusk/config";
import { KUBERNETES_CONNECTOR_TYPE } from "@dopusk/connector-kubernetes/schema";
import {
  POSTGRES_CONNECTOR_TYPE,
  postgresConnectionSchema,
  YANDEX_MDB_CA_URL,
  YANDEX_MDB_CLIENT_PORT,
  yandexMdbPrimaryHost,
} from "@dopusk/connector-postgres/schema";
import type {
  DatabasePasswordRefusedReason,
  GrantOrigin,
  GrantSource,
  GrantStatus,
  GrantsMineQuery,
  GrantsMineResponse,
  MyGrant,
  PersonKind,
  PersonStatus,
  PersonSummary,
  RevokeReason,
} from "@dopusk/contract";
import { DEFAULT_LIST_LIMIT, isoDatetimeSchema, MAX_LIST_LIMIT } from "@dopusk/contract";
import type { AccessGrant, DB, DopuskDatabase } from "@dopusk/db";
import { type Selectable, sql, type Transaction } from "kysely";
import type { Actor } from "../actor";
import {
  bestCoverage,
  coversLevel,
  coversTerm,
  isBelowInherited,
  loadCoverageGraph,
  loadCoveringGrants,
} from "../catalog/coverage";
import { externalObject } from "../catalog/external-ref";
import { catalogAccessLevels } from "../catalog/levels";
import { resolveLink } from "../catalog/links";
import { asApprovalClass, toTerm } from "../catalog/service";
import type { Clock } from "../clock";
import { findSystemConnection } from "../connector-schemas";
import { AppError } from "../errors";
import { resolveNotificationMailboxes } from "../notification-mailboxes";
import { requireRequestPrincipal } from "../requests/common";
import { getSettings } from "../settings";
import { lastRevokeErrors } from "./revoke-errors";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface GrantReadOptions {
  clock?: Clock;
  systems?: readonly SystemConfig[];
  emailEnabled?: boolean;
}

interface ActiveGrantCursor {
  mode: "active";
  expiresAt: string | null;
  id: string;
}

interface HistoryGrantCursor {
  mode: "history";
  revokedAt: string;
  id: string;
}

type GrantsMineCursor = ActiveGrantCursor | HistoryGrantCursor;

const ID_RE = /^[1-9]\d{0,17}$/;

function pageLimit(limit: number | undefined): number {
  return Math.min(Math.max(1, limit ?? DEFAULT_LIST_LIMIT), MAX_LIST_LIMIT);
}

export function isEffectiveGrant(
  row: Pick<Selectable<AccessGrant>, "status" | "valid_from" | "expires_at">,
  now: Date,
): boolean {
  return (
    row.status === "active" &&
    row.valid_from <= now &&
    (row.expires_at === null || row.expires_at > now)
  );
}

// The card names the refusal that requestDatabasePassword would give, in the same order.
function databasePasswordRefusal(check: {
  account: string | null;
  state: { role_oid: string | null; pending: boolean; delivered_in_period: boolean } | undefined;
  holderActive: boolean;
  onceOnly: boolean;
  emailEnabled: boolean;
  mailboxes: number;
}): DatabasePasswordRefusedReason | undefined {
  if (!check.account) return "account_missing";
  if (!check.state?.role_oid) return "yandex_mdb_user_conflict";
  if (!check.holderActive) return "grant_not_active";
  if (check.state.pending) return "password_order_pending";
  if (check.onceOnly && check.state.delivered_in_period) return "password_reissue_off";
  if (!check.emailEnabled) return "mail_not_configured";
  if (check.mailboxes !== 1) return "email_missing";
  return undefined;
}

function invalidCursor(): AppError {
  return new AppError("validation", "Invalid pagination cursor", {
    issues: [{ path: "cursor", message: "Invalid pagination cursor" }],
  });
}

function encodeCursor(cursor: GrantsMineCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function decodeCursor(raw: string, expectedHistory: boolean): GrantsMineCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw invalidCursor();
  }
  if (typeof parsed !== "object" || parsed === null || !("id" in parsed) || !("mode" in parsed)) {
    throw invalidCursor();
  }
  const { id, mode } = parsed as { id: unknown; mode: unknown };
  if (typeof id !== "string" || !ID_RE.test(id)) {
    throw invalidCursor();
  }

  if (expectedHistory) {
    if (mode !== "history" || !("revokedAt" in parsed)) {
      throw invalidCursor();
    }
    const revokedAt = (parsed as { revokedAt: unknown }).revokedAt;
    if (
      typeof revokedAt !== "string" ||
      !isoDatetimeSchema.safeParse(revokedAt).success ||
      Number.isNaN(Date.parse(revokedAt))
    ) {
      throw invalidCursor();
    }
    return { mode: "history", revokedAt, id };
  }

  if (mode !== "active" || !("expiresAt" in parsed)) {
    throw invalidCursor();
  }
  const expiresAt = (parsed as { expiresAt: unknown }).expiresAt;
  if (
    expiresAt !== null &&
    (typeof expiresAt !== "string" ||
      !isoDatetimeSchema.safeParse(expiresAt).success ||
      Number.isNaN(Date.parse(expiresAt)))
  ) {
    throw invalidCursor();
  }
  return { mode: "active", expiresAt, id };
}

// Live sources of each grant: a direct one and one per access package that holds it.
export async function liveGrantSources(
  db: DopuskDatabase | Transaction<DB>,
  grantIds: readonly string[],
): Promise<Map<string, GrantSource[]>> {
  const result = new Map<string, GrantSource[]>();
  if (grantIds.length === 0) {
    return result;
  }
  const rows = await db
    .selectFrom("access_grant_source")
    .leftJoin("bundle_grant", "bundle_grant.id", "access_grant_source.bundle_grant_id")
    .leftJoin("access_bundle", "access_bundle.id", "bundle_grant.bundle_id")
    .select([
      "access_grant_source.grant_id",
      "access_grant_source.bundle_grant_id",
      "access_grant_source.level",
      "access_grant_source.expires_at",
      "access_bundle.id as bundle_id",
      "access_bundle.name as bundle_name",
    ])
    .where("access_grant_source.grant_id", "in", [...grantIds])
    .where("access_grant_source.released_at", "is", null)
    .orderBy("access_grant_source.id")
    .execute();
  for (const row of rows) {
    const list = result.get(row.grant_id) ?? [];
    list.push({
      kind: row.bundle_grant_id === null ? "direct" : "bundle",
      ...(row.bundle_grant_id !== null ? { bundleGrantId: Number(row.bundle_grant_id) } : {}),
      ...(row.bundle_id !== null && row.bundle_name !== null
        ? { bundle: { id: Number(row.bundle_id), name: row.bundle_name } }
        : {}),
      ...(row.level !== null ? { level: row.level } : {}),
      ...(row.expires_at !== null ? { expiresAt: row.expires_at.toISOString() } : {}),
    });
    result.set(row.grant_id, list);
  }
  return result;
}

export async function listMyGrants(
  db: DopuskDatabase,
  actor: Actor | null,
  query: GrantsMineQuery = {},
  options: GrantReadOptions = {},
): Promise<GrantsMineResponse> {
  const principal = requireRequestPrincipal(actor);

  const now = (options.clock ?? systemClock).now();
  const isHistory = query.history === true;
  const limit = pageLimit(query.limit);
  const cursor = query.cursor !== undefined ? decodeCursor(query.cursor, isHistory) : undefined;

  let builder = db
    .selectFrom("access_grant")
    .innerJoin("person", "person.id", "access_grant.person_id")
    .innerJoin("entitlement", "entitlement.id", "access_grant.entitlement_id")
    .innerJoin("target_system", "target_system.id", "entitlement.system_id")
    .leftJoin("external_object", (join) =>
      join
        .onRef("external_object.system_id", "=", "entitlement.system_id")
        .on("external_object.kind", "=", "group")
        .on("external_object.parent_external_id", "=", "")
        .on(
          "external_object.external_id",
          "=",
          sql<string>`${sql.ref("entitlement.external_ref")}->>'object'`,
        ),
    )
    .leftJoin("external_account", (join) =>
      join
        .onRef("external_account.system_id", "=", "target_system.id")
        .onRef("external_account.person_id", "=", "access_grant.person_id")
        .on("target_system.connector_type", "=", KUBERNETES_CONNECTOR_TYPE)
        .on("access_grant.status", "=", "active"),
    )
    .leftJoin("external_account as database_account", (join) =>
      join
        .onRef("database_account.system_id", "=", "target_system.id")
        .onRef("database_account.person_id", "=", "access_grant.person_id")
        .on("database_account.disabled_at", "is", null)
        .on("target_system.connector_type", "=", POSTGRES_CONNECTOR_TYPE)
        .on("access_grant.status", "=", "active"),
    )
    .select((eb) => [
      "access_grant.id",
      "access_grant.person_id",
      "access_grant.request_item_id",
      "access_grant.origin",
      "access_grant.status",
      "access_grant.level",
      "access_grant.valid_from",
      "access_grant.expires_at",
      "access_grant.revoked_at",
      "access_grant.revoke_reason",
      eb.ref("person.login").as("holder_login"),
      eb.ref("person.full_name").as("holder_full_name"),
      eb.ref("person.kind").as("holder_kind"),
      eb.ref("person.status").as("holder_status"),
      eb.ref("person.merged_into").as("holder_merged_into"),
      eb.ref("person.title").as("holder_title"),
      eb.ref("person.team").as("holder_team"),
      eb.ref("entitlement.id").as("entitlement_id"),
      eb.ref("entitlement.code").as("entitlement_code"),
      eb.ref("entitlement.name").as("entitlement_name"),
      "entitlement.approval_class",
      "entitlement.term_policy",
      "entitlement.default_term_days",
      "entitlement.max_term_days",
      "entitlement.retired_at",
      "entitlement.external_ref",
      "entitlement.system_id",
      "entitlement.link_mode",
      "entitlement.link",
      "external_object.attrs",
      "target_system.connector_type",
      eb.ref("external_account.external_id").as("kubernetes_username"),
      eb.ref("database_account.external_id").as("database_login"),
      eb.ref("database_account.id").as("database_account_id"),
      eb.ref("target_system.code").as("system_code"),
      eb.ref("target_system.name").as("system_name"),
      eb.ref("target_system.mark").as("system_mark"),
      eb.ref("target_system.icon_at").as("system_icon_at"),
    ])
    .where((eb) =>
      eb.or([
        eb("access_grant.person_id", "=", String(principal.personId)),
        eb("person.owner_id", "=", String(principal.personId)),
      ]),
    );

  if (isHistory) {
    builder = builder.where("access_grant.status", "=", "revoked");
    if (cursor && cursor.mode === "history") {
      builder = builder.where(
        sql<boolean>`(${sql.ref("access_grant.revoked_at")}, ${sql.ref("access_grant.id")}) < (${cursor.revokedAt}::timestamptz, ${cursor.id}::bigint)`,
      );
    }
    builder = builder.orderBy("access_grant.revoked_at", "desc").orderBy("access_grant.id", "desc");
  } else {
    builder = builder.where("access_grant.status", "in", ["pending", "active", "revoking"]);
    const expiresSortExpr = sql`COALESCE(${sql.ref("access_grant.expires_at")}, 'infinity'::timestamptz)`;
    if (cursor && cursor.mode === "active") {
      const cursorExpiry = cursor.expiresAt ?? "infinity";
      builder = builder.where(
        sql<boolean>`(${expiresSortExpr}, ${sql.ref("access_grant.id")}) > (${cursorExpiry}::timestamptz, ${cursor.id}::bigint)`,
      );
    }
    builder = builder.orderBy(expiresSortExpr, "asc").orderBy("access_grant.id", "asc");
  }

  const rows = await builder.limit(limit + 1).execute();
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const passwordAccounts =
    principal.kind === "user"
      ? page
          .filter((row) => {
            if (row.person_id !== String(principal.personId) || !isEffectiveGrant(row, now))
              return false;
            const connection = postgresConnectionSchema.safeParse(
              findSystemConnection(options.systems, row.system_code, row.connector_type),
            );
            return (
              connection.success &&
              connection.data.auth?.provider === "yandex_mdb" &&
              connection.data.auth.method === "password"
            );
          })
          .map((row) => row.database_account_id)
          .filter((id): id is string => id !== null)
      : [];
  const [passwordStates, mailboxes] = await Promise.all([
    passwordAccounts.length === 0
      ? Promise.resolve([])
      : db
          .selectFrom("yandex_mdb_password_state as state")
          .select([
            "state.external_account_id",
            "state.role_oid",
            sql<Date | null>`(SELECT max(delivered_at) FROM database_password_order WHERE external_account_id = state.external_account_id)`.as(
              "last_delivered_at",
            ),
            sql<boolean>`EXISTS (SELECT 1 FROM database_password_order WHERE external_account_id = state.external_account_id AND access_period = state.access_period AND delivered_at IS NOT NULL)`.as(
              "delivered_in_period",
            ),
            sql<boolean>`EXISTS (SELECT 1 FROM database_password_order AS orders JOIN outbox_task AS task ON task.id = orders.task_id LEFT JOIN database_password_pickup AS pickup ON pickup.order_id = orders.id WHERE orders.external_account_id = state.external_account_id AND orders.closed_at IS NULL AND orders.delivered_at IS NULL AND task.status <> 'failed' AND (orders.issued_at IS NULL OR pickup.expires_at > ${now}))`.as(
              "pending",
            ),
          ])
          .where("state.external_account_id", "in", passwordAccounts)
          .execute(),
    passwordAccounts.length > 0 && options.emailEnabled === true
      ? resolveNotificationMailboxes(db, [String(principal.personId)])
      : Promise.resolve(new Map()),
  ]);
  const passwordByAccount = new Map(
    passwordStates.map((state) => [state.external_account_id, state]),
  );
  const revokeErrors = await lastRevokeErrors(
    db,
    page.filter((row) => row.status === "revoking").map((row) => row.id),
  );

  const itemIds = page.map((row) => row.request_item_id).filter((id): id is string => id !== null);
  const activeGrantIds = isHistory
    ? []
    : page.filter((row) => row.status === "active").map((row) => row.id);
  const activeTargets = page
    .filter((row) => isEffectiveGrant(row, now))
    .map((row) => ({
      person_id: row.person_id,
      id: row.entitlement_id,
      system_id: row.system_id,
    }));

  const [settings, approvalRows, changeRows, coverageGraph, sourcesByGrant] = await Promise.all([
    getSettings(db),
    itemIds.length === 0
      ? Promise.resolve([])
      : db
          .selectFrom("approval")
          .innerJoin("person", "person.id", "approval.approver_id")
          .select([
            "approval.request_item_id",
            "person.id",
            "person.login",
            "person.full_name",
            "person.kind",
            "person.status",
            "person.title",
            "person.team",
          ])
          .where("approval.request_item_id", "in", itemIds)
          .where("approval.decision", "=", "approved")
          .orderBy("approval.step", "asc")
          .execute(),
    activeGrantIds.length === 0
      ? Promise.resolve([])
      : db
          .selectFrom("request_item")
          .select(["id", "request_id", "grant_id", "kind"])
          .where("grant_id", "in", activeGrantIds)
          .where("status", "in", ["pending", "approved"])
          .orderBy("id", "asc")
          .execute(),
    activeTargets.length > 0
      ? loadCoverageGraph(db, [...new Set(activeTargets.map(({ system_id }) => system_id))])
      : undefined,
    liveGrantSources(
      db,
      page.map((row) => row.id),
    ),
  ]);
  const coverageByHolder = new Map<string, Awaited<ReturnType<typeof loadCoveringGrants>>>();
  if (coverageGraph) {
    const targetsByHolder = new Map<string, Array<{ id: string; system_id: string }>>();
    for (const target of activeTargets) {
      const list = targetsByHolder.get(target.person_id) ?? [];
      list.push({ id: target.id, system_id: target.system_id });
      targetsByHolder.set(target.person_id, list);
    }
    await Promise.all(
      [...targetsByHolder.entries()].map(async ([holderId, holderTargets]) => {
        const result = await loadCoveringGrants(
          db,
          coverageGraph,
          holderTargets,
          holderId,
          now,
          settings,
          { personId: Number(holderId), isAdmin: false },
        );
        coverageByHolder.set(holderId, result);
      }),
    );
  }

  const approversByItem = new Map<string, PersonSummary[]>();
  for (const row of approvalRows) {
    const list = approversByItem.get(row.request_item_id) ?? [];
    list.push({
      id: Number(row.id),
      login: row.login,
      fullName: row.full_name,
      kind: row.kind as PersonKind,
      status: row.status as PersonStatus,
      ...(row.title !== null ? { title: row.title } : {}),
      ...(row.team !== null ? { team: row.team } : {}),
    });
    approversByItem.set(row.request_item_id, list);
  }

  const openChangeByGrant = new Map(changeRows.map((row) => [row.grant_id, row]));
  const items: MyGrant[] = page.map((row) => {
    const isOwnGrant = row.person_id === String(principal.personId);
    const connection = findSystemConnection(options.systems, row.system_code, row.connector_type);
    const postgres =
      principal.kind === "user" &&
      isOwnGrant &&
      row.connector_type === POSTGRES_CONNECTOR_TYPE &&
      isEffectiveGrant(row, now)
        ? postgresConnectionSchema.safeParse(connection)
        : undefined;
    const databaseAuth = postgres?.data?.auth;
    const role = databaseAuth?.provider === "yandex_mdb" ? externalObject(row.external_ref) : null;
    const passwordState = row.database_account_id
      ? passwordByAccount.get(row.database_account_id)
      : undefined;
    const passwordRefusal =
      databaseAuth?.provider === "yandex_mdb" && databaseAuth.method === "password"
        ? databasePasswordRefusal({
            account: row.database_account_id,
            state: passwordState,
            holderActive: row.holder_status === "active" && row.holder_merged_into === null,
            onceOnly: databaseAuth.reissue === "once",
            emailEnabled: options.emailEnabled === true,
            mailboxes: mailboxes.size,
          })
        : undefined;
    const databaseConnection: MyGrant["databaseConnection"] =
      databaseAuth?.provider === "yandex_mdb" && role
        ? {
            provider: databaseAuth.provider,
            clusterId: databaseAuth.clusterId,
            host: yandexMdbPrimaryHost(databaseAuth.clusterId),
            port: YANDEX_MDB_CLIENT_PORT,
            directTls: { mode: "verify-full", caUrl: YANDEX_MDB_CA_URL },
            ...(databaseAuth.databases !== undefined ? { databases: databaseAuth.databases } : {}),
            role,
            auth:
              databaseAuth.method === "password"
                ? {
                    method: "password",
                    ...(row.database_login ? { login: row.database_login } : {}),
                    ...(passwordState?.last_delivered_at
                      ? { lastDeliveredAt: passwordState.last_delivered_at.toISOString() }
                      : {}),
                    ...(passwordRefusal === undefined
                      ? { canOrder: true }
                      : { canOrder: false, cannotOrderReason: passwordRefusal }),
                  }
                : {
                    method: "iam",
                    ...(row.database_login ? { login: row.database_login } : {}),
                    ...(databaseAuth.federationId !== undefined
                      ? { federationId: databaseAuth.federationId }
                      : {}),
                  },
          }
        : undefined;
    const holder: PersonSummary | undefined = isOwnGrant
      ? undefined
      : {
          id: Number(row.person_id),
          login: row.holder_login,
          fullName: row.holder_full_name,
          kind: row.holder_kind as PersonKind,
          status: row.holder_status as PersonStatus,
          ...(row.holder_title !== null ? { title: row.holder_title } : {}),
          ...(row.holder_team !== null ? { team: row.holder_team } : {}),
        };
    const openChange = openChangeByGrant.get(row.id);
    const sources = sourcesByGrant.get(row.id) ?? [];
    const bundleManaged = sources.some((source) => source.kind === "bundle");
    const pendingExt = openChange?.kind === "extension" ? openChange : undefined;
    const pendingLevel = openChange?.kind === "level" ? openChange : undefined;
    const canChangeLevel =
      isOwnGrant &&
      row.status === "active" &&
      row.retired_at === null &&
      (row.expires_at === null || row.expires_at > now) &&
      openChange === undefined &&
      !bundleManaged &&
      (catalogAccessLevels(row.connector_type, row.external_ref, connection)?.levels.some(
        (level) => level !== row.level,
      ) ??
        false);
    const withinWindow =
      row.expires_at !== null &&
      row.expires_at.getTime() > now.getTime() &&
      row.expires_at.getTime() - now.getTime() <= settings.extensionWindowDays * DAY_MS;
    const canExtend =
      isOwnGrant &&
      row.status === "active" &&
      row.retired_at === null &&
      openChange === undefined &&
      !bundleManaged &&
      withinWindow;

    const link = resolveLink(row, row.attrs);
    const coverage = coverageByHolder.get(row.person_id);
    const covered =
      coverageGraph &&
      bestCoverage(
        coverage?.visible
          .get(row.entitlement_id)
          ?.filter(
            (candidate) =>
              coversTerm(candidate, row.expires_at) &&
              (coversLevel(candidate, row.level) ||
                isBelowInherited(coverageGraph, row.entitlement_id, row.level, [candidate])),
          ),
      );
    return {
      id: Number(row.id),
      ...(holder !== undefined ? { holder } : {}),
      entitlement: {
        id: Number(row.entitlement_id),
        code: row.entitlement_code,
        name: row.entitlement_name,
        approvalClass: asApprovalClass(row.approval_class),
        term: toTerm(row, settings),
      },
      system: {
        code: row.system_code,
        name: row.system_name,
        mark: row.system_mark,
        connectorType: row.connector_type,
        ...(row.system_icon_at !== null ? { iconAt: row.system_icon_at.toISOString() } : {}),
      },
      ...(link ? { link } : {}),
      status: row.status as GrantStatus,
      ...(row.level !== null ? { level: row.level } : {}),
      ...(covered ? { covered } : {}),
      ...(row.kubernetes_username ? { kubernetesUsername: row.kubernetes_username } : {}),
      ...(databaseConnection ? { databaseConnection } : {}),
      ...(revokeErrors.has(row.id) ? { lastRevokeError: revokeErrors.get(row.id) } : {}),
      validFrom: row.valid_from.toISOString(),
      ...(row.expires_at !== null ? { expiresAt: row.expires_at.toISOString() } : {}),
      approvedBy:
        row.request_item_id !== null ? (approversByItem.get(row.request_item_id) ?? []) : [],
      origin: row.origin as GrantOrigin,
      ...(row.revoke_reason !== null ? { revokeReason: row.revoke_reason as RevokeReason } : {}),
      ...(row.revoked_at !== null ? { revokedAt: row.revoked_at.toISOString() } : {}),
      sources,
      bundleManaged,
      ...(pendingExt
        ? {
            pendingExtensionItemId: Number(pendingExt.id),
            pendingExtensionRequestId: Number(pendingExt.request_id),
          }
        : {}),
      ...(pendingLevel
        ? {
            pendingLevelItemId: Number(pendingLevel.id),
            pendingLevelRequestId: Number(pendingLevel.request_id),
          }
        : {}),
      canExtend,
      canChangeLevel,
    };
  });

  const last = page[page.length - 1];
  let nextCursor: string | null = null;
  if (hasMore && last) {
    if (isHistory && last.revoked_at !== null) {
      nextCursor = encodeCursor({
        mode: "history",
        revokedAt: last.revoked_at.toISOString(),
        id: last.id,
      });
    } else if (!isHistory) {
      nextCursor = encodeCursor({
        mode: "active",
        expiresAt: last.expires_at !== null ? last.expires_at.toISOString() : null,
        id: last.id,
      });
    }
  }

  return {
    items,
    nextCursor,
    serverTime: now.toISOString(),
  };
}
