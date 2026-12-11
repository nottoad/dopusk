import {
  type AdminCatalogItem,
  createRecertificationCampaignBodySchema,
  decideRecertificationItemBodySchema,
  type RecertificationCampaign,
  type RecertificationItem,
  type RecertificationItemStatus,
} from "@dopusk/contract";
import {
  createErrorEnvelope,
  createPersonSummary,
  createRecertificationCampaign,
  createRecertificationItem,
  createSecondPersonSummary,
  createSystemSummaryRef,
  MOCK_NOW,
} from "@dopusk/contract/testing";
import { getResponse, HttpResponse, http } from "msw";
import { adminDevHandlers, getDevAdminSettings } from "../adminHandlers";
import { getMockScenario } from "../controller";
import { getMockPersonById } from "../people";
import { getMockActor } from "../sessionHandlers";

const DEMO_SYSTEMS = new Map<number, { id: number; code: string; name: string; mark: number }>([
  [1, { id: 1, code: "keycloak", name: "Keycloak", mark: 0 }],
  [2, { id: 2, code: "gitlab", name: "GitLab", mark: 1 }],
]);

const SYSTEM_ID_BY_CODE = new Map<string, number>([
  ["keycloak", 1],
  ["gitlab", 2],
]);

function makeCampaigns(): RecertificationCampaign[] {
  return [
    createRecertificationCampaign(),
    createRecertificationCampaign({
      id: 70,
      title: "Grafana review",
      scope: {
        kind: "entitlement",
        entitlementId: 10,
        entitlementCode: "grafana-editor",
        entitlementName: "Grafana Editor",
        systemId: 1,
        systemCode: "keycloak",
        systemName: "Keycloak",
      },
      status: "completed",
      completedAt: MOCK_NOW,
      counts: { total: 3, pending: 0, confirmed: 3, revoked: 0, skipped: 0 },
    }),
  ];
}

function makeTasks(): RecertificationItem[] {
  const oleg = createSecondPersonSummary();
  const roman =
    getMockPersonById(4) ??
    createPersonSummary({ id: 4, login: "roman.grigoryev", fullName: "Roman Grigoryev" });
  const decider = { id: 1, login: "elena.sokolova", fullName: "Elena Sokolova" };
  return [
    createRecertificationItem({
      id: 801,
      campaignId: 71,
      status: "pending",
      person: oleg,
      grant: {
        id: 101,
        status: "active",
        validFrom: "2026-09-01T09:00:00Z",
        expiresAt: "2027-02-01T00:00:00Z",
      },
      entitlement: { id: 10, code: "grafana-editor", name: "Grafana Editor" },
      system: { id: 1, ...createSystemSummaryRef() },
    }),
    createRecertificationItem({
      id: 802,
      campaignId: 71,
      status: "pending",
      person: roman,
      grant: {
        id: 102,
        status: "active",
        validFrom: "2026-10-01T09:00:00Z",
      },
      entitlement: { id: 10, code: "grafana-editor", name: "Grafana Editor" },
      system: { id: 1, ...createSystemSummaryRef() },
    }),
    createRecertificationItem({
      id: 803,
      campaignId: 70,
      campaignTitle: "Grafana review",
      status: "confirmed",
      person: oleg,
      grant: {
        id: 103,
        status: "active",
        validFrom: "2026-08-15T09:00:00Z",
      },
      entitlement: { id: 10, code: "grafana-editor", name: "Grafana Editor" },
      system: { id: 1, ...createSystemSummaryRef() },
      decidedBy: decider,
      decidedAt: MOCK_NOW,
      decisionNote: "Needed for release support",
    }),
  ];
}

function forbiddenAdmin() {
  return HttpResponse.json(createErrorEnvelope("forbidden", {}, "admin_required"), {
    status: 403,
  });
}

function conflictError(reason: Parameters<typeof createErrorEnvelope>[2]) {
  return HttpResponse.json(createErrorEnvelope("conflict", {}, reason), { status: 409 });
}

export function createRecertificationMockHandlers(
  getEntitlement: (id: number) => AdminCatalogItem | undefined,
) {
  const campaigns: RecertificationCampaign[] = makeCampaigns();
  const tasks: RecertificationItem[] = makeTasks();
  let nextCampaignId = 72;
  let nextTaskId = 804;

  const syncCampaignCounts = (campaignId: number) => {
    const campaign = campaigns.find((entry) => entry.id === campaignId);
    if (!campaign) return;
    const related = tasks.filter((item) => item.campaignId === campaignId);
    if (related.length === 0) return;
    const counts = { total: related.length, pending: 0, confirmed: 0, revoked: 0, skipped: 0 };
    for (const item of related) {
      counts[item.status] += 1;
    }
    campaign.counts = counts;
    if (campaign.status === "open" && counts.pending === 0) {
      campaign.status = "completed";
      campaign.completedAt = new Date().toISOString();
    }
  };

  return [
    http.get("*/api/admin/systems", async ({ request }) => {
      if (getMockScenario() !== "default") return undefined;
      const response = await getResponse(adminDevHandlers, request.clone());
      if (!response?.ok) return response;
      const payload = (await response.json()) as {
        items?: Array<Record<string, unknown> & { code?: string; id?: number }>;
      };
      if (!Array.isArray(payload.items)) return HttpResponse.json(payload);
      return HttpResponse.json({
        ...payload,
        items: payload.items.map((item) => ({
          ...item,
          ...(item.id === undefined &&
          typeof item.code === "string" &&
          SYSTEM_ID_BY_CODE.has(item.code)
            ? { id: SYSTEM_ID_BY_CODE.get(item.code) }
            : {}),
        })),
      });
    }),

    http.get("*/api/recertification/campaigns", ({ request }) => {
      if (getMockScenario() !== "default") return undefined;
      if (getMockActor().role !== "admin") return forbiddenAdmin();
      const params = new URL(request.url).searchParams;
      const status = params.get("status");
      const scopeKind = params.get("scopeKind");
      const systemIdParam = params.get("systemId");
      const entitlementIdParam = params.get("entitlementId");

      const filtered = campaigns.filter((campaign) => {
        if (status && campaign.status !== status) return false;
        if (scopeKind && campaign.scope.kind !== scopeKind) return false;
        if (systemIdParam) {
          const sid = Number(systemIdParam);
          if (campaign.scope.kind === "all" || campaign.scope.systemId !== sid) return false;
        }
        if (entitlementIdParam) {
          const eid = Number(entitlementIdParam);
          if (campaign.scope.kind !== "entitlement" || campaign.scope.entitlementId !== eid) {
            return false;
          }
        }
        return true;
      });
      return HttpResponse.json({ items: filtered, nextCursor: null });
    }),

    http.post("*/api/recertification/campaigns", async ({ request }) => {
      if (getMockScenario() !== "default") return undefined;
      const actor = getMockActor();
      if (actor.role !== "admin") return forbiddenAdmin();

      const adminSettings = getDevAdminSettings().settings;
      if (!adminSettings.recertificationEnabled) {
        return conflictError("recertification_disabled");
      }

      const raw = await request.json().catch(() => ({}));
      const parsed = createRecertificationCampaignBodySchema.safeParse(raw);
      if (!parsed.success) {
        return HttpResponse.json(
          createErrorEnvelope("validation", {
            details: {
              issues: parsed.error.issues.map((issue) => ({
                path: issue.path.join("."),
                message: issue.message,
              })),
            },
          }),
          { status: 422 },
        );
      }

      const { title, scope: rawScope, dueAt } = parsed.data;
      const now = new Date();
      const resolvedDueAt =
        dueAt ??
        new Date(now.getTime() + adminSettings.recertificationDueDays * 86_400_000).toISOString();
      if (Date.parse(resolvedDueAt) <= now.getTime()) {
        return HttpResponse.json(
          createErrorEnvelope("validation", {
            details: {
              issues: [{ path: "dueAt", message: "Deadline must be in the future" }],
            },
          }),
          { status: 422 },
        );
      }

      let scope: RecertificationCampaign["scope"];
      if (rawScope.kind === "all") {
        scope = { kind: "all" };
      } else if (rawScope.kind === "system") {
        const system = DEMO_SYSTEMS.get(rawScope.systemId);
        if (!system) {
          return HttpResponse.json(createErrorEnvelope("not_found"), { status: 404 });
        }
        scope = {
          kind: "system",
          systemId: system.id,
          systemCode: system.code,
          systemName: system.name,
        };
      } else {
        const entitlement = getEntitlement(rawScope.entitlementId);
        if (!entitlement) {
          return HttpResponse.json(createErrorEnvelope("not_found"), { status: 404 });
        }
        scope = {
          kind: "entitlement",
          entitlementId: entitlement.id,
          entitlementCode: entitlement.code,
          entitlementName: entitlement.name,
          systemId: SYSTEM_ID_BY_CODE.get(entitlement.system.code) ?? 1,
          systemCode: entitlement.system.code,
          systemName: entitlement.system.name,
        };
      }

      const campaignId = nextCampaignId++;
      const holder = createSecondPersonSummary();
      const createdTask = createRecertificationItem({
        id: nextTaskId++,
        campaignId,
        campaignTitle: title,
        campaignDueAt: resolvedDueAt,
        status: "pending",
        person: holder,
        entitlement:
          scope.kind === "entitlement"
            ? { id: scope.entitlementId, code: scope.entitlementCode, name: scope.entitlementName }
            : { id: 10, code: "grafana-editor", name: "Grafana Editor" },
        system:
          scope.kind === "system" || scope.kind === "entitlement"
            ? {
                id: scope.systemId,
                code: scope.systemCode,
                name: scope.systemName,
                mark: DEMO_SYSTEMS.get(scope.systemId)?.mark ?? 0,
              }
            : { id: 1, ...createSystemSummaryRef() },
        createdAt: now.toISOString(),
      });
      tasks.unshift(createdTask);

      const campaign: RecertificationCampaign = {
        id: campaignId,
        title,
        scope,
        status: "open",
        dueAt: resolvedDueAt,
        createdBy: {
          id: actor.person.id,
          login: actor.person.login,
          fullName: actor.person.fullName,
        },
        createdAt: now.toISOString(),
        counts: { total: 1, pending: 1, confirmed: 0, revoked: 0, skipped: 0 },
      };
      campaigns.unshift(campaign);
      return HttpResponse.json(campaign, { status: 201 });
    }),

    http.post("*/api/recertification/campaigns/:id/cancel", ({ params }) => {
      if (getMockScenario() !== "default") return undefined;
      if (getMockActor().role !== "admin") return forbiddenAdmin();
      const id = Number(params.id);
      const campaign = campaigns.find((entry) => entry.id === id);
      if (!campaign) {
        return HttpResponse.json(createErrorEnvelope("not_found"), { status: 404 });
      }
      if (campaign.status !== "open") {
        return conflictError("recertification_campaign_not_open");
      }
      const nowIso = new Date().toISOString();
      campaign.status = "cancelled";
      campaign.cancelledAt = nowIso;
      let skippedNow = 0;
      for (const task of tasks) {
        if (task.campaignId === id && task.status === "pending") {
          task.status = "skipped";
          task.decidedAt = nowIso;
          skippedNow += 1;
        }
      }
      if (skippedNow > 0) {
        campaign.counts = {
          ...campaign.counts,
          pending: Math.max(0, campaign.counts.pending - skippedNow),
          skipped: campaign.counts.skipped + skippedNow,
        };
      } else {
        campaign.counts = {
          ...campaign.counts,
          skipped: campaign.counts.skipped + campaign.counts.pending,
          pending: 0,
        };
      }
      return HttpResponse.json({ ...campaign });
    }),

    http.get("*/api/recertification/tasks", ({ request }) => {
      if (getMockScenario() !== "default") return undefined;
      const actor = getMockActor();
      if (actor.role !== "admin" && actor.owns.length === 0) {
        return HttpResponse.json({ items: [], nextCursor: null });
      }
      const params = new URL(request.url).searchParams;
      const status = params.get("status") as RecertificationItemStatus | null;
      const campaignIdParam = params.get("campaignId");
      const campaignId = campaignIdParam ? Number(campaignIdParam) : undefined;

      const visible = tasks.filter((item) => {
        if (item.person.id === actor.person.id) return false;
        if (actor.role !== "admin" && !actor.owns.includes(item.entitlement.id)) return false;
        if (status && item.status !== status) return false;
        if (campaignId !== undefined && item.campaignId !== campaignId) return false;
        return true;
      });
      return HttpResponse.json({ items: visible, nextCursor: null });
    }),

    http.post("*/api/recertification/items/:id/decide", async ({ params, request }) => {
      if (getMockScenario() !== "default") return undefined;
      const actor = getMockActor();
      const id = Number(params.id);
      const task = tasks.find((entry) => entry.id === id);
      if (!task) {
        return HttpResponse.json(createErrorEnvelope("not_found"), { status: 404 });
      }
      if (task.person.id === actor.person.id) {
        return HttpResponse.json(
          createErrorEnvelope("forbidden", {}, "recertification_own_access"),
          {
            status: 403,
          },
        );
      }
      if (actor.role !== "admin" && !actor.owns.includes(task.entitlement.id)) {
        return HttpResponse.json(createErrorEnvelope("forbidden", {}, "owner_required"), {
          status: 403,
        });
      }
      const campaign = campaigns.find((entry) => entry.id === task.campaignId);
      if (campaign && campaign.status !== "open") {
        return conflictError("recertification_campaign_not_open");
      }
      if (task.status !== "pending") {
        return conflictError("item_not_pending");
      }

      const raw = await request.json().catch(() => ({}));
      const parsed = decideRecertificationItemBodySchema.safeParse(raw);
      if (!parsed.success) {
        return HttpResponse.json(createErrorEnvelope("validation"), { status: 422 });
      }

      const revoked = parsed.data.action === "revoke";
      task.status = revoked ? "revoked" : "confirmed";
      task.grant = { ...task.grant, status: revoked ? "revoking" : "active" };
      task.decidedBy = {
        id: actor.person.id,
        login: actor.person.login,
        fullName: actor.person.fullName,
      };
      task.decidedAt = new Date().toISOString();
      if (parsed.data.note) {
        task.decisionNote = parsed.data.note;
      }
      syncCampaignCounts(task.campaignId);
      return HttpResponse.json({ item: { ...task } });
    }),
  ];
}
