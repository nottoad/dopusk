import type { GovernanceRequest, ReconcileMode } from "@dopusk/contract";
import {
  type ContractMockController,
  createErrorEnvelope,
  MOCK_NOW,
} from "@dopusk/contract/testing";
import { getResponse, HttpResponse, http } from "msw";
import { getDevAdminSettings } from "./adminHandlers";
import type { CatalogAdminMockController } from "./catalogAdmin";
import { getMockScenario } from "./controller";
import { getMockActor } from "./sessionHandlers";

type MockActor = ReturnType<typeof getMockActor>;
type Pending = {
  request: GovernanceRequest;
  apply: () => Promise<Response | undefined>;
  busy: boolean;
  fingerprint?: string;
};

function failure(
  code: "conflict" | "forbidden" | "not_found",
  reason?: Parameters<typeof createErrorEnvelope>[2],
) {
  return HttpResponse.json(createErrorEnvelope(code, {}, reason), {
    status: code === "conflict" ? 409 : code === "forbidden" ? 403 : 404,
  });
}

function jsonRequest(url: string, method: string, body?: unknown) {
  return new Request(url, {
    method,
    ...(body === undefined
      ? {}
      : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
}

function normalizedJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(normalizedJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const record = Object.fromEntries(Object.entries(value));
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${normalizedJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function targetBinding(record: { connection: unknown; scope: unknown }) {
  const keys = [
    "baseUrl",
    "org",
    "installationId",
    "domain",
    "customerId",
    "tailnet",
    "oauthClientId",
  ];
  const connection =
    typeof record.connection === "object" && record.connection !== null ? record.connection : {};
  return {
    connection: Object.fromEntries(
      Object.entries(connection).filter(([key]) => keys.includes(key)),
    ),
    scope: record.scope,
  };
}

export function createGovernanceMockHandlers(
  catalog: CatalogAdminMockController,
  fallback: ContractMockController["handlerMap"],
  actor: () => MockActor = getMockActor,
) {
  const requests = new Map<number, Pending>();
  let nextId = 1;
  let decisions = Promise.resolve();
  const currentActor = () => actor();
  const denied = () =>
    currentActor().role !== "admin" ? failure("forbidden", "admin_required") : undefined;
  const add = (
    request: Omit<
      GovernanceRequest,
      | "id"
      | "status"
      | "initiatedBy"
      | "initiatorName"
      | "decidedBy"
      | "decidedAt"
      | "decisionNote"
      | "createdAt"
    >,
    apply: Pending["apply"],
    fingerprint?: string,
  ) => {
    const id = nextId++;
    requests.set(id, {
      request: {
        ...request,
        id,
        status: "pending",
        initiatedBy: currentActor().person.id,
        initiatorName: currentActor().person.fullName,
        decidedBy: null,
        decidedAt: null,
        decisionNote: null,
        createdAt: MOCK_NOW,
      },
      apply,
      busy: false,
      fingerprint,
    });
    return id;
  };
  const existing = (kind: GovernanceRequest["kind"], id: number | null) =>
    [...requests.values()].some(
      ({ request }) =>
        request.status === "pending" &&
        request.kind === kind &&
        (request.entitlementId === id || request.systemId === id),
    );
  const panelRead = async (id: number) => {
    const response = await getResponse(
      [fallback["adminPanelSystems.get"]],
      jsonRequest(`http://localhost/api/admin/panel-systems/${id}`, "GET"),
    );
    if (!response?.ok) return undefined;
    return (await response.json()) as {
      id: number;
      code: string;
      name: string;
      reconcileCeiling: ReconcileMode;
      connection: unknown;
      scope: unknown;
      credentialRefs: unknown;
      status: string;
      revision: number;
    };
  };
  return [
    http.get(
      "*/api/admin/governance",
      () =>
        denied() ??
        HttpResponse.json({
          requests: [...requests.values()]
            .map(({ request }) => request)
            .filter((request) => request.status === "pending"),
        }),
    ),
    http.post("*/api/admin/governance/:id/:action", async ({ params, request }) => {
      const forbidden = denied();
      if (forbidden) return forbidden;
      const previousDecision = decisions;
      let releaseDecision = () => {};
      decisions = new Promise<void>((resolve) => {
        releaseDecision = resolve;
      });
      await previousDecision;
      try {
        const entry = requests.get(Number(params.id));
        if (!entry) return failure("not_found");
        if (entry.request.status !== "pending" || entry.busy)
          return failure("conflict", "already_decided");
        const action = String(params.action);
        if (action !== "approve" && action !== "reject" && action !== "cancel")
          return failure("not_found");
        if (action !== "cancel" && entry.request.initiatedBy === currentActor().person.id)
          return failure("forbidden", "own_account");
        entry.busy = true;
        const mutationRequest = request.clone();
        try {
          if (action === "approve") {
            const response = await entry.apply();
            if (!response?.ok) return response ?? failure("conflict", "stale_revision");
          }
          const body = (await request.json().catch(() => ({}))) as { note?: string };
          entry.request = {
            ...entry.request,
            status:
              action === "approve" ? "approved" : action === "reject" ? "rejected" : "cancelled",
            decidedBy: currentActor().person.id,
            decidedAt: MOCK_NOW,
            decisionNote: body.note ?? null,
          };
          const response = HttpResponse.json(entry.request);
          await catalog.recordMutation(mutationRequest, response);
          return response;
        } finally {
          entry.busy = false;
        }
      } finally {
        releaseDecision();
      }
    }),
    http.patch("*/api/admin/entitlements/:id", async ({ params, request }) => {
      if (
        getMockScenario() !== "default" ||
        !getDevAdminSettings().settings.reconcileModeRequiresApproval
      )
        return undefined;
      const forbidden = denied();
      if (forbidden) return forbidden;
      const id = Number(params.id);
      const current = catalog.getEntitlement(id);
      if (!current) return undefined;
      const body = (await request
        .clone()
        .json()
        .catch(() => ({}))) as Record<string, unknown>;
      const mode = body.reconcileMode;
      if (
        (mode !== "off" && mode !== "observe" && mode !== "enforce") ||
        mode === current.reconcileMode
      )
        return undefined;
      if (body.revision !== current.revision) return failure("conflict", "stale_revision");
      if (existing("reconcile_mode", id)) return failure("conflict", "already_requested");
      const currentValues: Record<string, unknown> = {
        name: current.name,
        description: current.description ?? null,
        details: current.details ?? null,
        tags: current.tags,
        linkMode: current.linkMode,
        link: current.link ?? null,
        externalRef: current.externalRef,
        approvalClass: current.approvalClass,
        termPolicy: current.termPolicy,
        defaultTermDays: current.defaultTermDays ?? null,
        maxTermDays: current.maxTermDays ?? null,
        approvalsRequired: current.configuredApprovalsRequired ?? null,
        isRequestable: current.isRequestable,
        managedBy: current.managedBy,
      };
      if (
        Object.entries(body).some(
          ([key, value]) =>
            key !== "revision" &&
            key !== "confirm" &&
            key !== "reconcileMode" &&
            normalizedJson(value) !== normalizedJson(currentValues[key]),
        )
      )
        return failure("conflict", "governance_separate_change");
      const requestId = add(
        {
          kind: "reconcile_mode",
          entitlementId: id,
          systemId: null,
          previousMode: current.reconcileMode,
          targetMode: mode,
          summary: {
            name: current.name,
            code: current.code,
            system: current.system.code,
            externalRef: current.externalRef,
          },
          containsOwnAccount: false,
        },
        async () => {
          const latest = catalog.getEntitlement(id);
          if (
            !latest ||
            latest.reconcileMode !== current.reconcileMode ||
            latest.system.code !== current.system.code ||
            normalizedJson(latest.externalRef) !== normalizedJson(current.externalRef)
          )
            return failure("conflict", "stale_revision");
          return getResponse(
            catalog.handlers,
            jsonRequest(request.url, "PATCH", { revision: latest.revision, reconcileMode: mode }),
          );
        },
      );
      return HttpResponse.json({ status: "pending", requestId });
    }),
    http.patch("*/api/admin/panel-systems/:id", async ({ params, request }) => {
      if (
        getMockScenario() !== "default" ||
        !getDevAdminSettings().settings.reconcileModeRequiresApproval
      )
        return undefined;
      const forbidden = denied();
      if (forbidden) return forbidden;
      const id = Number(params.id);
      const current = await panelRead(id);
      if (!current) return undefined;
      const body = (await request
        .clone()
        .json()
        .catch(() => ({}))) as Record<string, unknown>;
      const mode = body.reconcileCeiling;
      if ((mode !== "off" && mode !== "observe") || mode === current.reconcileCeiling)
        return undefined;
      if (body.revision !== current.revision) return failure("conflict", "stale_revision");
      if (existing("system_ceiling", id)) return failure("conflict", "already_requested");
      const { reconcileCeiling: _mode, ...rest } = body;
      const changed =
        (typeof rest.name === "string" && rest.name.trim() !== current.name) ||
        (rest.connection !== undefined &&
          normalizedJson(rest.connection) !== normalizedJson(current.connection)) ||
        (rest.scope !== undefined &&
          normalizedJson(rest.scope) !== normalizedJson(current.scope)) ||
        (rest.secretRefs !== undefined &&
          normalizedJson(rest.secretRefs) !== normalizedJson(current.credentialRefs));
      if (changed) return failure("conflict", "governance_separate_change");
      const requestId = add(
        {
          kind: "system_ceiling",
          entitlementId: null,
          systemId: id,
          previousMode: current.reconcileCeiling,
          targetMode: mode,
          summary: { code: current.code, name: current.name },
          containsOwnAccount: false,
        },
        async () => {
          const latest = await panelRead(id);
          if (
            !latest ||
            latest.reconcileCeiling !== current.reconcileCeiling ||
            normalizedJson(targetBinding(latest)) !== normalizedJson(targetBinding(current))
          )
            return failure("conflict", "stale_revision");
          return getResponse(
            [fallback["adminPanelSystems.update"]],
            jsonRequest(request.url, "PATCH", {
              revision: latest.revision,
              reconcileCeiling: mode,
            }),
          );
        },
      );
      return HttpResponse.json({ status: "pending", requestId });
    }),
    http.delete("*/api/admin/entitlements/:id", ({ params }) => {
      const id = Number(params.id);
      if (
        [...requests.values()].some(
          ({ request }) =>
            request.status === "pending" &&
            (request.entitlementId === id ||
              (request.kind === "member_import" &&
                Array.isArray(request.summary.entitlementIds) &&
                request.summary.entitlementIds.includes(id))),
        )
      )
        return failure("conflict", "governance_pending");
      return undefined;
    }),
    http.post("*/api/admin/catalog/import/members/apply", async ({ request }) => {
      if (getMockScenario() !== "default") return undefined;
      const forbidden = denied();
      if (forbidden) return forbidden;
      const settings = getDevAdminSettings().settings;
      const body = (await request
        .clone()
        .json()
        .catch(() => ({}))) as { entitlementIds?: number[]; createPossibleDuplicates?: boolean };
      const ids = body.entitlementIds ?? [];
      const entries = ids
        .map((id) => catalog.getEntitlement(id))
        .filter((item) => item !== undefined);
      // The demo membership fixture for access 10 includes the signed-in person.
      const containsOwnAccount = ids.includes(10) && currentActor().person.id === 1;
      if (
        !(
          settings.memberImportApproval === "all" ||
          (settings.memberImportApproval === "own_account" && containsOwnAccount) ||
          (settings.reconcileModeRequiresApproval &&
            entries.some((item) => item.reconcileMode === "off"))
        )
      )
        return undefined;
      const url = new URL("/api/admin/catalog/import/members/preview", request.url);
      for (const id of ids) url.searchParams.append("entitlement", String(id));
      const preview = await getResponse(catalog.handlers, jsonRequest(url.toString(), "GET"));
      if (!preview?.ok) return preview;
      const report = (await preview.json()) as {
        grants: { count: number; possibleDuplicates?: number }[];
      };
      const fingerprint = JSON.stringify({
        ids: [...ids].sort((a, b) => a - b),
        createPossibleDuplicates: body.createPossibleDuplicates === true,
      });
      if (
        [...requests.values()].some(
          ({ request: item, fingerprint: prior }) =>
            item.kind === "member_import" && item.status === "pending" && prior === fingerprint,
        )
      )
        return failure("conflict", "already_requested");
      const systemCode = entries[0]?.system.code ?? "";
      const version = catalog.changeVersion(systemCode);
      const requestId = add(
        {
          kind: "member_import",
          entitlementId: null,
          systemId: null,
          previousMode: null,
          targetMode: null,
          summary: {
            system: entries[0]?.system.code ?? "",
            systemName: entries[0]?.system.name ?? "",
            entitlementIds: ids,
            entitlements: entries.map((item) => ({
              id: item.id,
              name: item.name,
              code: item.code,
            })),
            memberCount: report.grants.reduce(
              (sum, grant) =>
                sum +
                grant.count +
                (body.createPossibleDuplicates ? (grant.possibleDuplicates ?? 0) : 0),
              0,
            ),
          },
          containsOwnAccount,
        },
        async () => {
          if (catalog.changeVersion(systemCode) !== version)
            return failure("conflict", "stale_revision");
          return getResponse(catalog.handlers, jsonRequest(request.url, "POST", body));
        },
        fingerprint,
      );
      return HttpResponse.json({
        status: "pending",
        requestId,
        created: 0,
        skipped: 0,
        byEntitlement: [],
        orphans: [],
        emptyEntitlements: [],
      });
    }),
  ];
}
