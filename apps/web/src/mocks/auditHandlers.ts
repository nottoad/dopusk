import { AUDIT_ACTION, AUDIT_OBJECT_TYPE, type AuditEvent } from "@dopusk/contract";
import { createAuditEvent } from "@dopusk/contract/testing";
import { HttpResponse, http } from "msw";
import { getMockScenario } from "./controller";
import { matchesMockPersonSearch } from "./demoPeople";

const CORR_CHAIN_ACCESS_214 = "00000000-0000-4000-8000-000000000214";
const CORR_CHAIN_FAIL_215 = "00000000-0000-4000-8000-000000000215";
const CORR_CHAIN_EXTEND_101 = "00000000-0000-4000-8000-000000000101";
const CORR_CHAIN_AGENT_301 = "00000000-0000-4000-8000-000000000301";

const FEATURED_AUDIT_EVENTS: readonly AuditEvent[] = [
  createAuditEvent({
    id: 2066,
    occurredAt: "2026-11-29T12:00:00Z",
    actorKind: "system",
    actorId: undefined,
    actorLogin: "sync_grant",
    action: AUDIT_ACTION.BUNDLE_GRANT_GRANTED,
    objectType: AUDIT_OBJECT_TYPE.BUNDLE_GRANT,
    objectId: 40,
    correlationId: CORR_CHAIN_ACCESS_214,
    details: {
      bundleId: 1,
      bundleCode: "developer-onboarding",
      bundleName: "Developer onboarding",
      personId: 1,
      personLogin: "elena.sokolova",
      personName: "Elena Sokolova",
      requestId: 214,
      expiresAt: "2026-12-20T23:59:59Z",
      components: [
        { grantId: 101, entitlementId: 10, entitlementName: "Grafana Editor" },
        { grantId: 102, entitlementId: 11, entitlementName: "Platform developers" },
      ],
    },
  }),
  createAuditEvent({
    id: 2065,
    occurredAt: "2026-11-29T11:45:12Z",
    actorKind: "user",
    actorId: 2,
    actorLogin: "oleg.kuznetsov",
    action: AUDIT_ACTION.GRANT_EXTENDED,
    objectType: AUDIT_OBJECT_TYPE.ACCESS_GRANT,
    objectId: 101,
    correlationId: CORR_CHAIN_EXTEND_101,
    details: {
      requestId: 216,
      entitlementId: 10,
      entitlementName: "Grafana Admin",
      entitlementCode: "grafana-admins",
      personId: 1,
      personLogin: "elena.sokolova",
      personName: "Elena Sokolova",
      approvedBy: "Oleg Kuznetsov",
      before: "2026-12-01T00:00:00Z",
      after: "2027-02-25T23:59:59Z",
    },
  }),
  createAuditEvent({
    id: 2064,
    occurredAt: "2026-11-29T10:32:05Z",
    actorKind: "system",
    actorId: undefined,
    actorLogin: "sync_grant",
    action: AUDIT_ACTION.GRANT_ACTIVATED,
    objectType: AUDIT_OBJECT_TYPE.ACCESS_GRANT,
    objectId: 102,
    correlationId: CORR_CHAIN_ACCESS_214,
    details: {
      requestId: 214,
      entitlementId: 11,
      entitlementName: "Platform On-call",
      entitlementCode: "platform-oncall",
      personId: 1,
      personLogin: "elena.sokolova",
      personName: "Elena Sokolova",
      approvedBy: "Oleg Kuznetsov",
    },
  }),
  createAuditEvent({
    id: 2063,
    occurredAt: "2026-11-29T10:30:44Z",
    actorKind: "user",
    actorId: 2,
    actorLogin: "oleg.kuznetsov",
    action: AUDIT_ACTION.DECISION_RECORDED,
    objectType: AUDIT_OBJECT_TYPE.REQUEST_ITEM,
    objectId: 501,
    correlationId: CORR_CHAIN_ACCESS_214,
    details: {
      requestId: 214,
      entitlementId: 11,
      entitlementName: "Platform On-call",
      entitlementCode: "platform-oncall",
      personId: 1,
      personLogin: "elena.sokolova",
      personName: "Elena Sokolova",
      decision: "approved",
    },
  }),
  createAuditEvent({
    id: 2062,
    occurredAt: "2026-11-29T10:15:09Z",
    actorKind: "user",
    actorId: 1,
    actorLogin: "elena.sokolova",
    action: AUDIT_ACTION.REQUEST_SENT,
    objectType: AUDIT_OBJECT_TYPE.REQUEST,
    objectId: 214,
    correlationId: CORR_CHAIN_ACCESS_214,
    details: {
      requestId: 214,
      itemsCount: 2,
      personId: 1,
      personLogin: "elena.sokolova",
      personName: "Elena Sokolova",
      comment: "Need on-call alerts access for release duty",
    },
  }),
  createAuditEvent({
    id: 2061,
    occurredAt: "2026-11-29T08:12:30Z",
    actorKind: "agent",
    actorId: undefined,
    actorLogin: "ci-agent",
    action: AUDIT_ACTION.REQUEST_SENT,
    objectType: AUDIT_OBJECT_TYPE.REQUEST,
    objectId: 215,
    correlationId: CORR_CHAIN_AGENT_301,
    details: {
      requestId: 215,
      entitlementId: 12,
      entitlementName: "Platform Maintainer",
      personLogin: "dmitry.volkov",
      personName: "Dmitry Volkov",
    },
  }),
  createAuditEvent({
    id: 2060,
    occurredAt: "2026-11-28T16:40:18Z",
    actorKind: "system",
    actorId: undefined,
    actorLogin: "sync_grant",
    action: AUDIT_ACTION.GRANT_FAILED,
    objectType: AUDIT_OBJECT_TYPE.ACCESS_GRANT,
    objectId: 103,
    correlationId: CORR_CHAIN_FAIL_215,
    details: {
      requestId: 215,
      entitlementId: 12,
      entitlementName: "Platform Maintainer",
      entitlementCode: "platform-maintainers",
      personId: 4,
      personLogin: "dmitry.volkov",
      personName: "Dmitry Volkov",
      reason: "group_missing",
    },
  }),
  createAuditEvent({
    id: 2059,
    occurredAt: "2026-11-28T14:20:00Z",
    actorKind: "user",
    actorId: 3,
    actorLogin: "anna.smirnova",
    action: AUDIT_ACTION.GRANT_REVOKED,
    objectType: AUDIT_OBJECT_TYPE.ACCESS_GRANT,
    objectId: 104,
    correlationId: "00000000-0000-4000-8000-000000000259",
    details: {
      entitlementId: 13,
      entitlementName: "Dashboard Editor",
      entitlementCode: "grafana-editor",
      personId: 5,
      personLogin: "ivan.petrov",
      personName: "Ivan Petrov",
      reason: "manual",
      comment: "Moved to another project",
    },
  }),
  createAuditEvent({
    id: 2058,
    occurredAt: "2026-11-27T12:40:05Z",
    actorKind: "system",
    actorId: undefined,
    actorLogin: "reconciler",
    action: AUDIT_ACTION.REQUEST_ITEM_CANCELLED,
    objectType: AUDIT_OBJECT_TYPE.REQUEST_ITEM,
    objectId: 502,
    correlationId: "00000000-0000-4000-8000-000000000258",
    details: {
      requestId: 213,
      entitlementId: 13,
      entitlementName: "Dashboard Editor",
      reason: "retired",
    },
  }),
  createAuditEvent({
    id: 2057,
    occurredAt: "2026-11-26T09:15:33Z",
    actorKind: "user",
    actorId: 3,
    actorLogin: "anna.smirnova",
    action: AUDIT_ACTION.SETTINGS_CHANGED,
    objectType: AUDIT_OBJECT_TYPE.SETTING,
    objectId: 1,
    correlationId: "00000000-0000-4000-8000-000000000257",
    details: {
      setting: "approvals.privileged",
      before: "1",
      after: "2",
    },
  }),
  createAuditEvent({
    id: 2056,
    occurredAt: "2026-11-25T17:05:49Z",
    actorKind: "user",
    actorId: 3,
    actorLogin: "anna.smirnova",
    action: AUDIT_ACTION.CATALOG_CHANGED,
    objectType: AUDIT_OBJECT_TYPE.ENTITLEMENT,
    objectId: 10,
    correlationId: "00000000-0000-4000-8000-000000000256",
    details: {
      entitlementId: 10,
      entitlementName: "Grafana Admin",
      before: "observe",
      after: "enforce",
    },
  }),
  createAuditEvent({
    id: 2055,
    occurredAt: "2026-11-24T11:22:10Z",
    actorKind: "system",
    actorId: undefined,
    actorLogin: "reconciler",
    action: AUDIT_ACTION.DRIFT_RESOLVED,
    objectType: AUDIT_OBJECT_TYPE.DRIFT_EVENT,
    objectId: 42,
    correlationId: "00000000-0000-4000-8000-000000000255",
    details: {
      entitlementId: 10,
      entitlementName: "Grafana Admin",
      personId: 6,
      personLogin: "pavel.zaitsev",
      personName: "Pavel Zaitsev",
      reason: "reconcile_enforced",
    },
  }),
  createAuditEvent({
    id: 2054,
    occurredAt: "2026-11-23T15:10:02Z",
    actorKind: "user",
    actorId: 3,
    actorLogin: "anna.smirnova",
    action: AUDIT_ACTION.ROLE_GRANTED,
    objectType: AUDIT_OBJECT_TYPE.AUTH_USER,
    objectId: 2,
    correlationId: "00000000-0000-4000-8000-000000000254",
    details: {
      targetLogin: "oleg.kuznetsov",
      before: "user",
      after: "admin",
    },
  }),
];

function buildGeneratedEvents(): AuditEvent[] {
  const generated: AuditEvent[] = [];
  const actors = [
    { kind: "user" as const, id: 1, login: "elena.sokolova" },
    { kind: "user" as const, id: 2, login: "oleg.kuznetsov" },
    { kind: "user" as const, id: 3, login: "anna.smirnova" },
    { kind: "system" as const, id: undefined, login: "expiry_worker" },
    { kind: "system" as const, id: undefined, login: "sync_grant" },
  ];
  const templates = [
    {
      action: AUDIT_ACTION.GRANT_ACTIVATED,
      objectType: AUDIT_OBJECT_TYPE.ACCESS_GRANT,
      details: {
        entitlementId: 14,
        entitlementName: "Backend Developer",
        personId: 1,
        personLogin: "elena.sokolova",
        personName: "Elena Sokolova",
      },
    },
    {
      action: AUDIT_ACTION.GRANT_REVOKED,
      objectType: AUDIT_OBJECT_TYPE.ACCESS_GRANT,
      details: {
        entitlementId: 15,
        entitlementName: "Quality Analyst",
        personId: 5,
        personLogin: "ivan.petrov",
        personName: "Ivan Petrov",
        reason: "expired",
      },
    },
    {
      action: AUDIT_ACTION.REQUEST_SENT,
      objectType: AUDIT_OBJECT_TYPE.REQUEST,
      details: {
        itemsCount: 1,
        personLogin: "dmitry.volkov",
        personName: "Dmitry Volkov",
      },
    },
    {
      action: AUDIT_ACTION.DECISION_RECORDED,
      objectType: AUDIT_OBJECT_TYPE.REQUEST_ITEM,
      details: {
        requestId: 210,
        entitlementId: 11,
        entitlementName: "Platform On-call",
        decision: "approved",
      },
    },
  ] as const;

  // Generate 56 additional events (ids 2053 down to 1998) reaching about a month back
  const baseMs = Date.parse("2026-11-23T12:00:00Z");
  for (let i = 0; i < 56; i += 1) {
    const id = 2053 - i;
    const stepHours = i < 20 ? i * 2 : 40 + (i - 20) * 18;
    const occurredAt = new Date(baseMs - stepHours * 3_600_000).toISOString();
    const actor = actors[i % actors.length];
    const tmpl = templates[i % templates.length];
    if (!actor || !tmpl) continue;
    const objectId = tmpl.objectType === "request" ? 210 - (i % 15) : 100 + (i % 30);

    generated.push(
      createAuditEvent({
        id,
        occurredAt,
        actorKind: actor.kind,
        actorId: actor.id,
        actorLogin: actor.login,
        action: tmpl.action,
        objectType: tmpl.objectType,
        objectId,
        correlationId: `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`,
        details: {
          ...tmpl.details,
          ...(tmpl.objectType === "request" ? { requestId: objectId } : {}),
        },
      }),
    );
  }

  return generated;
}

// Event times above are written as of this instant and moved to the current hour, so the page's
// relative periods do not age out of the fixtures.
const AUTHORED_AT_MS = Date.parse("2026-11-29T12:00:00Z");

function moveToCurrentHour(events: readonly AuditEvent[]): AuditEvent[] {
  const shiftMs = Math.floor(Date.now() / 3_600_000) * 3_600_000 - AUTHORED_AT_MS;
  return events.map((event) => ({
    ...event,
    occurredAt: new Date(Date.parse(event.occurredAt) + shiftMs).toISOString(),
  }));
}

export const MOCK_AUDIT_EVENTS: readonly AuditEvent[] = moveToCurrentHour([
  ...FEATURED_AUDIT_EVENTS,
  ...buildGeneratedEvents(),
]);

// Archive fixtures use a separate range to avoid IDs referenced by other demo data.
export const DEMO_ARCHIVE_ID_BASE = 1_000_000;
const archivedRequestEvents: AuditEvent[] = [];
let nextAuditEventId =
  Math.max(DEMO_ARCHIVE_ID_BASE + 1, ...MOCK_AUDIT_EVENTS.map((event) => event.id)) + 1;

export function recordArchivedRequest(requestId: number, comment: string, occurredAt: string) {
  archivedRequestEvents.push(
    createAuditEvent({
      id: nextAuditEventId++,
      occurredAt,
      action: AUDIT_ACTION.REQUEST_ARCHIVED,
      objectType: AUDIT_OBJECT_TYPE.REQUEST,
      objectId: requestId,
      details: { comment },
    }),
  );
}

function parseFromBoundary(raw: string): number | null {
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const ms = Date.parse(`${raw}T00:00:00.000Z`);
    return Number.isFinite(ms) ? ms : null;
  }
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function parseToBoundary(raw: string): number | null {
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const ms = Date.parse(`${raw}T23:59:59.999Z`);
    return Number.isFinite(ms) ? ms : null;
  }
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function encodeCursor(event: AuditEvent): string {
  return `${event.occurredAt}|${event.id}`;
}

function decodeCursor(cursor: string): { occurredAtMs: number; id: number } | null {
  const sep = cursor.lastIndexOf("|");
  if (sep <= 0) return null;
  const ts = Date.parse(cursor.slice(0, sep));
  const id = Number(cursor.slice(sep + 1));
  if (!Number.isFinite(ts) || !Number.isInteger(id) || id <= 0) return null;
  return { occurredAtMs: ts, id };
}

export function createAuditMockHandlers(events: readonly AuditEvent[] = MOCK_AUDIT_EVENTS) {
  return [
    http.get("*/api/audit", ({ request }) => {
      if (getMockScenario() !== "default") return undefined;

      const sp = new URL(request.url).searchParams;
      const fromParam = sp.get("from");
      const toParam = sp.get("to");
      const actorParam = sp.get("actor")?.trim().toLowerCase() ?? "";
      const actorKindParam = sp.get("actorKind");
      const actionParam = sp.get("action");
      const objectTypeParam = sp.get("objectType");
      const objectIdParam = sp.get("objectId");
      const correlationIdParam = sp.get("correlationId");
      const cursorParam = sp.get("cursor");
      const rawLimit = Number(sp.get("limit") ?? "50");
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(100, rawLimit) : 50;

      const fromMs = fromParam ? parseFromBoundary(fromParam) : null;
      const toMs = toParam ? parseToBoundary(toParam) : null;
      const objectIdNum = objectIdParam ? Number(objectIdParam) : null;

      let filtered = [...archivedRequestEvents, ...events].filter((event) => {
        const ts = Date.parse(event.occurredAt);
        if (fromMs !== null && ts < fromMs) return false;
        if (toMs !== null && ts > toMs) return false;
        if (actorParam) {
          const actorName =
            typeof event.details.actorName === "string" ? event.details.actorName : undefined;
          if (!matchesMockPersonSearch(actorParam, { actorLogin: event.actorLogin, actorName })) {
            return false;
          }
        }
        if (actorKindParam && event.actorKind !== actorKindParam) return false;
        if (actionParam && event.action !== actionParam) return false;
        if (objectTypeParam && event.objectType !== objectTypeParam) return false;
        if (
          objectIdNum !== null &&
          Number.isFinite(objectIdNum) &&
          event.objectId !== objectIdNum
        ) {
          return false;
        }
        if (correlationIdParam && event.correlationId !== correlationIdParam) return false;
        return true;
      });

      filtered.sort((a, b) => {
        const diff = Date.parse(b.occurredAt) - Date.parse(a.occurredAt);
        return diff !== 0 ? diff : b.id - a.id;
      });

      if (cursorParam) {
        const parsedCursor = decodeCursor(cursorParam);
        if (parsedCursor) {
          filtered = filtered.filter((event) => {
            const ts = Date.parse(event.occurredAt);
            if (ts < parsedCursor.occurredAtMs) return true;
            if (ts > parsedCursor.occurredAtMs) return false;
            return event.id < parsedCursor.id;
          });
        }
      }

      const items = filtered.slice(0, limit);
      const hasMore = filtered.length > limit;
      const lastItem = items[items.length - 1];
      const nextCursor = hasMore && lastItem ? encodeCursor(lastItem) : null;

      return HttpResponse.json({
        items,
        nextCursor,
      });
    }),
  ];
}
