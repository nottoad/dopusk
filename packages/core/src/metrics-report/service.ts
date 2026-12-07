import { systemClock } from "@dopusk/config";
import type { DurationStats, MetricsReportQuery, MetricsReportResponse } from "@dopusk/contract";
import type { DopuskDatabase, JsonValue } from "@dopusk/db";
import { type RawBuilder, sql } from "kysely";
import type { Actor } from "../actor";
import { AUDIT_ACTION, AUDIT_OBJECT_TYPE } from "../audit";
import { requireAdmin } from "../auth";
import type { Clock } from "../clock";
import { AppError } from "../errors";

const MS_PER_DAY = 86_400_000;
const DEFAULT_PERIOD_DAYS = 30;
const ISO_DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const BASELINE_PREFIX = "baseline.";
const BASELINE_KEY_RE = /^[a-zA-Z0-9._-]+$/;

const CATALOG_CHANGE_ACTIONS = [
  AUDIT_ACTION.CATALOG_CHANGED,
  AUDIT_ACTION.GROUP_CREATED,
  AUDIT_ACTION.GROUP_ROLES_CHANGED,
] as const;

export interface MetricsReportInput extends MetricsReportQuery {
  baseline?: Record<string, number>;
}

export interface MetricsReportOptions {
  clock?: Clock;
}

interface ToRange {
  exclusive: boolean;
  bound: Date;
  display: Date;
}

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function parseFromDate(raw: string): Date {
  const date = ISO_DATE_ONLY_RE.test(raw) ? new Date(`${raw}T00:00:00.000Z`) : new Date(raw);
  if (Number.isNaN(date.getTime())) {
    throw new AppError("validation", "Invalid from date filter", {
      issues: [{ path: "from", message: "Invalid date or datetime" }],
    });
  }
  return date;
}

function parseToRange(raw: string): ToRange {
  if (ISO_DATE_ONLY_RE.test(raw)) {
    const start = new Date(`${raw}T00:00:00.000Z`);
    if (Number.isNaN(start.getTime())) {
      throw new AppError("validation", "Invalid to date filter", {
        issues: [{ path: "to", message: "Invalid date or datetime" }],
      });
    }
    const exclusiveEnd = new Date(start.getTime() + MS_PER_DAY);
    return {
      exclusive: true,
      bound: exclusiveEnd,
      display: new Date(exclusiveEnd.getTime() - 1),
    };
  }
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) {
    throw new AppError("validation", "Invalid to date filter", {
      issues: [{ path: "to", message: "Invalid date or datetime" }],
    });
  }
  return { exclusive: false, bound: date, display: date };
}

function resolvePeriod(
  fromRaw: string | undefined,
  toRaw: string | undefined,
  now: Date,
): { from: Date; to: ToRange } {
  const to: ToRange =
    toRaw !== undefined ? parseToRange(toRaw) : { exclusive: false, bound: now, display: now };
  const from =
    fromRaw !== undefined
      ? parseFromDate(fromRaw)
      : new Date(to.bound.getTime() - DEFAULT_PERIOD_DAYS * MS_PER_DAY);
  return { from, to };
}

function inPeriod(col: RawBuilder<unknown>, from: Date, to: ToRange): RawBuilder<boolean> {
  return to.exclusive
    ? sql<boolean>`${col} >= ${from} and ${col} < ${to.bound}`
    : sql<boolean>`${col} >= ${from} and ${col} <= ${to.bound}`;
}

function roundMs(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function percentileSorted(sorted: readonly number[], p: number): number {
  const index = p * (sorted.length - 1);
  const lo = Math.floor(index);
  const hi = Math.ceil(index);
  const loVal = sorted[lo] ?? 0;
  const hiVal = sorted[hi] ?? loVal;
  return roundMs(loVal + (hiVal - loVal) * (index - lo));
}

function computeDurationStats(values: readonly number[]): DurationStats {
  if (values.length === 0) {
    return { medianMs: null, p90Ms: null, maxMs: null };
  }
  const sorted = [...values].sort((a, b) => a - b);
  return {
    medianMs: percentileSorted(sorted, 0.5),
    p90Ms: percentileSorted(sorted, 0.9),
    maxMs: roundMs(sorted[sorted.length - 1] ?? 0),
  };
}

function computeMedian(values: readonly number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  return percentileSorted(sorted, 0.5);
}

function isPlainRecord(value: JsonValue): value is Record<string, JsonValue> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readNonNegativeInt(value: JsonValue | undefined): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.trunc(value);
  }
  return 0;
}

function validateBaselineRecord(
  raw: Record<string, number> | undefined,
): Record<string, number> | undefined {
  if (!raw) {
    return undefined;
  }
  const normalized: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!key || !BASELINE_KEY_RE.test(key)) {
      throw new AppError("validation", "Invalid baseline metric name", {
        issues: [{ path: `${BASELINE_PREFIX}${key}`, message: "Invalid baseline metric key" }],
      });
    }
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new AppError("validation", "Invalid baseline metric value", {
        issues: [
          { path: `${BASELINE_PREFIX}${key}`, message: "Expected a non-negative finite number" },
        ],
      });
    }
    normalized[key] = value;
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

export function parseBaselineSearchParams(
  searchParams: URLSearchParams,
): Record<string, number> | undefined {
  const baseline: Record<string, number> = {};
  for (const [rawKey, rawValue] of searchParams.entries()) {
    if (!rawKey.startsWith(BASELINE_PREFIX)) {
      continue;
    }
    const metricKey = rawKey.slice(BASELINE_PREFIX.length);
    if (!metricKey || !BASELINE_KEY_RE.test(metricKey)) {
      throw new AppError("validation", "Invalid baseline metric name", {
        issues: [{ path: rawKey, message: "Invalid baseline metric key" }],
      });
    }
    const trimmed = rawValue.trim();
    if (trimmed === "") {
      continue;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0) {
      throw new AppError("validation", "Invalid baseline metric value", {
        issues: [{ path: rawKey, message: "Expected a non-negative finite number" }],
      });
    }
    baseline[metricKey] = parsed;
  }
  return Object.keys(baseline).length > 0 ? baseline : undefined;
}

export async function getMetricsReport(
  db: DopuskDatabase,
  actor: Actor | null,
  query: MetricsReportInput = {},
  options: MetricsReportOptions = {},
): Promise<MetricsReportResponse> {
  requireAdmin(actor);

  const clock = options.clock ?? systemClock;
  const { from, to } = resolvePeriod(query.from, query.to, clock.now());
  const baseline = validateBaselineRecord(query.baseline);

  const grantActivatedExpr = sql<Date | null>`(
    select min(ae.occurred_at)
    from audit_event ae
    where ae.object_type = ${AUDIT_OBJECT_TYPE.ACCESS_GRANT}
      and ae.object_id = access_grant.id
      and ae.action = ${AUDIT_ACTION.GRANT_ACTIVATED}
      and coalesce(ae.details ->> 'verification', 'false') <> 'true'
  )`;
  const grantedAtExpr = sql<Date>`coalesce(${grantActivatedExpr}, access_grant.valid_from)`;
  const approvedAtExpr = sql<Date | null>`(
    select max(ap.decided_at)
    from approval ap
    where ap.request_item_id = access_grant.request_item_id
      and ap.decision = 'approved'
  )`;
  const weekStartExpr = sql<string>`to_char(date_trunc('week', detected_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD')`;

  const [
    durationRows,
    activeRow,
    coverageRow,
    expiredRevokeRows,
    offboardingRows,
    driftRows,
    catalogChangesRow,
    importAuditRows,
  ] = await Promise.all([
    db
      .selectFrom("access_grant")
      .innerJoin("request_item", "request_item.id", "access_grant.request_item_id")
      .innerJoin("request", "request.id", "request_item.request_id")
      .select([
        sql<Date>`request.created_at`.as("requested_at"),
        approvedAtExpr.as("approved_at"),
        grantedAtExpr.as("granted_at"),
      ])
      .where("access_grant.origin", "=", "request")
      .where("access_grant.status", "in", ["active", "revoking", "revoked"])
      .where(inPeriod(grantedAtExpr, from, to))
      .execute(),
    db
      .selectFrom("access_grant")
      .select([
        sql<string>`count(*)`.as("total"),
        sql<string>`count(*) filter (where expires_at is not null)`.as("with_expiry"),
        sql<string>`count(*) filter (where expires_at is null)`.as("perpetual"),
      ])
      .where("status", "=", "active")
      .where(inPeriod(sql.ref("valid_from"), from, to))
      .executeTakeFirstOrThrow(),
    db
      .selectFrom("access_grant")
      .select([
        sql<string>`count(*) filter (where access_grant.origin = 'request')`.as("request_total"),
        sql<string>`count(*) filter (
          where access_grant.origin = 'request'
            and exists (
              select 1
              from approval ap
              where ap.request_item_id = access_grant.request_item_id
                and ap.decision = 'approved'
            )
        )`.as("request_with_approver"),
        sql<string>`count(*) filter (where access_grant.origin = 'import')`.as("imported_total"),
      ])
      .where("status", "in", ["active", "revoking", "revoked"])
      .where(inPeriod(sql.ref("valid_from"), from, to))
      .executeTakeFirstOrThrow(),
    db
      .selectFrom("access_grant")
      .select(["expires_at", "revoked_at"])
      .where("status", "=", "revoked")
      .where("revoke_reason", "=", "expired")
      .where("expires_at", "is not", null)
      .where("revoked_at", "is not", null)
      .where(inPeriod(sql.ref("revoked_at"), from, to))
      .execute(),
    db
      .selectFrom("request")
      .select(["created_at", "closed_at"])
      .where("kind", "=", "offboarding")
      .where("status", "=", "completed")
      .where("closed_at", "is not", null)
      .where(inPeriod(sql.ref("closed_at"), from, to))
      .execute(),
    db
      .selectFrom("drift_event")
      .select([
        weekStartExpr.as("week_start"),
        sql<string>`count(*) filter (where kind = 'extra')`.as("extra"),
        sql<string>`count(*) filter (where kind = 'missing')`.as("missing"),
        sql<string>`count(*) filter (where kind = 'object')`.as("object"),
      ])
      .where(inPeriod(sql.ref("detected_at"), from, to))
      .groupBy(weekStartExpr)
      .orderBy(weekStartExpr, "asc")
      .execute(),
    db
      .selectFrom("audit_event")
      .select((eb) => eb.fn.count<string>("id").as("cnt"))
      .where("action", "in", [...CATALOG_CHANGE_ACTIONS])
      .where(inPeriod(sql.ref("occurred_at"), from, to))
      .executeTakeFirstOrThrow(),
    db
      .selectFrom("audit_event")
      .select(["details"])
      .where("action", "=", AUDIT_ACTION.IMPORT_APPLIED)
      .where("object_type", "=", AUDIT_OBJECT_TYPE.TARGET_SYSTEM)
      .where(inPeriod(sql.ref("occurred_at"), from, to))
      .execute(),
  ]);

  const requestDurations: number[] = [];
  const approvalDurations: number[] = [];
  for (const row of durationRows) {
    const grantedAt = toDate(row.granted_at);
    const requestedAt = toDate(row.requested_at);
    requestDurations.push(Math.max(0, grantedAt.getTime() - requestedAt.getTime()));
    if (row.approved_at !== null) {
      const approvedAt = toDate(row.approved_at);
      approvalDurations.push(Math.max(0, grantedAt.getTime() - approvedAt.getTime()));
    }
  }

  const expiryRevokeDurations: number[] = [];
  for (const row of expiredRevokeRows) {
    if (row.expires_at !== null && row.revoked_at !== null) {
      expiryRevokeDurations.push(
        Math.max(0, toDate(row.revoked_at).getTime() - toDate(row.expires_at).getTime()),
      );
    }
  }

  const offboardingDurations: number[] = [];
  for (const row of offboardingRows) {
    if (row.closed_at !== null) {
      offboardingDurations.push(
        Math.max(0, toDate(row.closed_at).getTime() - toDate(row.created_at).getTime()),
      );
    }
  }

  let importOrphans = 0;
  let importExtra = 0;
  for (const row of importAuditRows) {
    if (!isPlainRecord(row.details)) {
      continue;
    }
    if (Array.isArray(row.details.orphans)) {
      importOrphans += row.details.orphans.length;
    } else {
      importOrphans += readNonNegativeInt(row.details.orphans);
    }
    importExtra += readNonNegativeInt(row.details.extra);
  }

  return {
    period: {
      from: from.toISOString(),
      to: to.display.toISOString(),
    },
    requestToGrantDuration: computeDurationStats(requestDurations),
    approvalToGrantDuration: computeDurationStats(approvalDurations),
    activeGrants: {
      total: Number(activeRow.total),
      withExpiry: Number(activeRow.with_expiry),
      perpetual: Number(activeRow.perpetual),
    },
    approverCoverage: {
      requestTotal: Number(coverageRow.request_total),
      requestWithApprover: Number(coverageRow.request_with_approver),
      importedTotal: Number(coverageRow.imported_total),
    },
    revocationDuration: {
      expiryMedianMs: computeMedian(expiryRevokeDurations),
      offboardingMedianMs: computeMedian(offboardingDurations),
    },
    driftByWeek: driftRows.map((row) => ({
      weekStart: row.week_start,
      extra: Number(row.extra),
      missing: Number(row.missing),
      object: Number(row.object),
    })),
    catalogChangesCount: Number(catalogChangesRow.cnt),
    importCounts: {
      orphans: importOrphans,
      extra: importExtra,
    },
    manualStepsPerRequest: 0,
    ...(baseline ? { baseline } : {}),
  };
}
