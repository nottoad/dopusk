import type {
  DriftItem,
  OutboxOperation,
  PersonDirectoryItem,
  ReconcileMode,
  ReconcileRun,
  SystemSummaryRef,
} from "@dopusk/contract";
import {
  createDriftAcceptResponse,
  createDriftItem,
  createExternalAccount,
  createGitLabSystemRef,
  createPersonDirectoryItem,
  createPersonSummary,
  createReconcileRun,
  createSystemSummaryRef,
  createTaskAccepted,
  createTaskResponse,
  MOCK_NOW,
} from "@dopusk/contract/testing";
import { type HttpHandler, HttpResponse, http } from "msw";
import { getMockScenario } from "./controller";
import { demoPersonId, mockPersonEmail } from "./demoPeople";

const KEYCLOAK_SYS: SystemSummaryRef = createSystemSummaryRef({
  code: "keycloak",
  name: "Keycloak",
  mark: 0,
  iconAt: undefined,
});

const GITLAB_SYS: SystemSummaryRef = createGitLabSystemRef({
  code: "gitlab",
  name: "GitLab",
  mark: 1,
  iconAt: undefined,
});

const GRAFANA_SYS: SystemSummaryRef = createSystemSummaryRef({
  code: "grafana",
  name: "Grafana",
  mark: 3,
  iconAt: undefined,
});

const LINKABLE_PEOPLE: readonly PersonDirectoryItem[] = [
  createPersonDirectoryItem({
    id: 1,
    login: "elena.sokolova",
    fullName: "Elena Sokolova",
    email: "elena.sokolova@example.com",
    title: "Staff Engineer",
    team: "Platform",
  }),
  createPersonDirectoryItem({
    id: 6,
    login: "svetlana.lebedeva",
    fullName: "Svetlana Lebedeva",
    email: "svetlana.lebedeva@example.com",
    title: "Backend Developer",
    team: "Core",
  }),
];

function createInitialDriftItems(): DriftItem[] {
  return [
    createDriftItem({
      id: 401,
      kind: "extra",
      entitlement: {
        id: 10,
        code: "grafana-editor",
        name: "Dashboard Editor",
        system: KEYCLOAK_SYS,
      },
      effectiveMode: "enforce",
      account: {
        id: 301,
        externalId: "kc-user-oleg",
        login: "oleg.kuznetsov",
        email: "oleg.kuznetsov@example.com",
        personId: 2,
      },
      person: createPersonSummary({
        id: 2,
        login: "oleg.kuznetsov",
        fullName: "Oleg Kuznetsov",
        title: "Engineering Manager",
        team: "Platform",
      }),
      runId: 801,
      detectedAt: "2026-11-27T09:15:00Z",
      isOwnAccount: false,
    }),
    createDriftItem({
      id: 402,
      kind: "extra",
      managedBy: "leads",
      actualLevel: "developer",
      entitlement: {
        id: 14,
        code: "backend-developers",
        name: "Backend Developer",
        system: GITLAB_SYS,
      },
      effectiveMode: "observe",
      account: {
        id: 302,
        externalId: "gl-user-svetlana",
        login: "s.lebedeva",
        email: "svetlana.lebedeva@example.com",
      },
      person: undefined,
      runId: 802,
      detectedAt: "2026-11-27T10:20:00Z",
      isOwnAccount: false,
    }),
    createDriftItem({
      id: 403,
      kind: "extra",
      entitlement: {
        id: 15,
        code: "sandbox-access",
        name: "Sandbox Access",
        system: KEYCLOAK_SYS,
      },
      effectiveMode: "observe",
      account: {
        id: 303,
        externalId: "kc-user-contractor",
        login: "ext.contractor",
        email: "contractor@example.org",
        sourceState: "disabled_in_source",
        openExtraCount: 1,
      },
      person: undefined,
      runId: 801,
      detectedAt: "2026-11-27T10:45:00Z",
      isOwnAccount: false,
    }),
    createDriftItem({
      id: 404,
      kind: "missing",
      entitlement: {
        id: 12,
        code: "platform-maintainers",
        name: "Platform Maintainer",
        system: GITLAB_SYS,
      },
      effectiveMode: "observe",
      account: {
        id: 304,
        externalId: "gl-user-kirill",
        login: "kirill.morozov",
        email: "kirill.morozov@example.com",
        personId: 5,
      },
      person: createPersonSummary({
        id: 5,
        login: "kirill.morozov",
        fullName: "Kirill Morozov",
        title: "SRE Engineer",
        team: "Infrastructure",
      }),
      grantId: 504,
      level: { actual: "Maintainer", expected: "Developer" },
      runId: 802,
      detectedAt: "2026-11-27T11:05:00Z",
      isOwnAccount: false,
    }),
    createDriftItem({
      id: 405,
      kind: "missing",
      entitlement: {
        id: 11,
        code: "grafana-admins",
        name: "Grafana Admin",
        system: GRAFANA_SYS,
      },
      effectiveMode: "enforce",
      account: {
        id: 305,
        externalId: "gf-user-dmitry",
        login: "dmitry.volkov",
        email: "dmitry.volkov@example.com",
        personId: 4,
      },
      person: createPersonSummary({
        id: 4,
        login: "dmitry.volkov",
        fullName: "Dmitry Volkov",
        title: "Backend Developer",
        team: "Core",
      }),
      grantId: 505,
      runId: 803,
      detectedAt: "2026-11-27T11:30:00Z",
      isOwnAccount: false,
    }),
    createDriftItem({
      id: 406,
      kind: "missing",
      entitlement: {
        id: 10,
        code: "grafana-editor",
        name: "Dashboard Editor",
        system: KEYCLOAK_SYS,
      },
      effectiveMode: "enforce",
      account: {
        id: 306,
        externalId: "kc-user-anna",
        login: "anna.smirnova",
        email: "anna.smirnova@example.com",
        personId: 3,
      },
      person: createPersonSummary({
        id: 3,
        login: "anna.smirnova",
        fullName: "Anna Smirnova",
        title: "Security Lead",
        team: "Security",
      }),
      grantId: 506,
      lastError: "group_missing",
      runId: 801,
      detectedAt: "2026-11-27T11:50:00Z",
      isOwnAccount: false,
    }),
    createDriftItem({
      id: 407,
      kind: "extra",
      entitlement: {
        id: 16,
        code: "release-approvers",
        name: "Release Approver",
        system: GITLAB_SYS,
      },
      effectiveMode: "observe",
      account: {
        id: 307,
        externalId: "gl-user-elena",
        login: "elena.sokolova",
        email: "elena.sokolova@example.com",
        personId: 1,
      },
      person: createPersonSummary({
        id: 1,
        login: "elena.sokolova",
        fullName: "Elena Sokolova",
        title: "Staff Engineer",
        team: "Platform",
      }),
      runId: 802,
      detectedAt: "2026-11-27T12:10:00Z",
      isOwnAccount: true,
    }),
    createDriftItem({
      id: 408,
      kind: "object",
      entitlement: {
        id: 10,
        code: "grafana-editor",
        name: "Dashboard Editor",
        system: KEYCLOAK_SYS,
      },
      effectiveMode: "enforce",
      account: undefined,
      person: undefined,
      object: {
        missingRoles: ["realm:dashboard-editor"],
        extraRoles: ["client:dashboards:writer"],
      },
      runId: 801,
      detectedAt: "2026-11-27T09:15:00Z",
    }),
    createDriftItem({
      id: 409,
      kind: "account",
      system: GITLAB_SYS,
      entitlement: undefined,
      effectiveMode: "observe",
      account: {
        id: 311,
        externalId: "gl-user-maria",
        login: "maria.orlova",
        email: "maria.orlova@example.com",
        personId: 6,
        sourceState: "disabled_in_source",
      },
      person: createPersonSummary({
        id: 6,
        login: "maria.orlova",
        fullName: "Maria Orlova",
        status: "active",
        title: "Frontend Developer",
        team: "Product",
      }),
      accountState: {
        actualEnabled: false,
        expectedEnabled: true,
        supported: true,
      },
      runId: 802,
      detectedAt: "2026-11-27T12:15:00Z",
      isOwnAccount: false,
    }),
    createDriftItem({
      id: 410,
      kind: "account",
      system: KEYCLOAK_SYS,
      entitlement: undefined,
      effectiveMode: "enforce",
      account: {
        id: 312,
        externalId: "kc-user-ivan",
        login: "ivan.petrov",
        email: "ivan.petrov@example.com",
        personId: 7,
      },
      person: createPersonSummary({
        id: 7,
        login: "ivan.petrov",
        fullName: "Ivan Petrov",
        status: "disabled",
        title: "QA Engineer",
        team: "Product",
      }),
      accountState: {
        actualEnabled: true,
        expectedEnabled: false,
        supported: true,
      },
      runId: 801,
      detectedAt: "2026-11-27T12:20:00Z",
      isOwnAccount: false,
    }),
    createDriftItem({
      id: 411,
      kind: "direct_role",
      system: KEYCLOAK_SYS,
      entitlement: undefined,
      effectiveMode: "enforce",
      account: {
        id: 315,
        externalId: "kc-user-oleg",
        login: "oleg.kuznetsov",
        email: "oleg.kuznetsov@example.com",
        personId: 2,
      },
      person: createPersonSummary({
        id: 2,
        login: "oleg.kuznetsov",
        fullName: "Oleg Kuznetsov",
        title: "Engineering Manager",
        team: "Platform",
      }),
      directRoles: {
        roles: ["realm:dashboard-editor", "realm:ops-bundle"],
        catalogRoles: ["client:dashboards:writer", "realm:dashboard-editor"],
        viaComposite: [
          {
            directRole: "realm:ops-bundle",
            catalogRoles: ["client:dashboards:writer"],
          },
        ],
      },
      runId: 801,
      detectedAt: "2026-11-27T12:25:00Z",
      isOwnAccount: false,
    }),
    createDriftItem({
      id: 391,
      kind: "extra",
      entitlement: {
        id: 17,
        code: "vpn-operators",
        name: "VPN Operator",
        system: KEYCLOAK_SYS,
      },
      effectiveMode: "observe",
      account: {
        id: 308,
        externalId: "kc-user-maria",
        login: "maria.orlova",
        email: "maria.orlova@example.com",
        personId: 6,
      },
      person: createPersonSummary({
        id: 6,
        login: "maria.orlova",
        fullName: "Maria Orlova",
        title: "Frontend Developer",
        team: "Product",
      }),
      grantId: 104,
      runId: 800,
      detectedAt: "2026-11-26T03:00:00Z",
      resolvedAt: "2026-11-26T11:15:00Z",
      resolution: "accepted",
      isOwnAccount: false,
    }),
    createDriftItem({
      id: 392,
      kind: "missing",
      entitlement: {
        id: 12,
        code: "platform-maintainers",
        name: "Platform Maintainer",
        system: GITLAB_SYS,
      },
      effectiveMode: "enforce",
      account: {
        id: 309,
        externalId: "gl-user-dmitry",
        login: "dmitry.volkov",
        email: "dmitry.volkov@example.com",
        personId: 4,
      },
      person: createPersonSummary({
        id: 4,
        login: "dmitry.volkov",
        fullName: "Dmitry Volkov",
        title: "Backend Developer",
        team: "Core",
      }),
      grantId: 502,
      level: { actual: "Developer", expected: "Maintainer" },
      runId: 800,
      detectedAt: "2026-11-26T03:00:00Z",
      resolvedAt: "2026-11-26T03:05:00Z",
      resolution: "enforced",
      isOwnAccount: false,
    }),
    createDriftItem({
      id: 393,
      kind: "extra",
      entitlement: {
        id: 11,
        code: "grafana-admins",
        name: "Grafana Admin",
        system: GRAFANA_SYS,
      },
      effectiveMode: "observe",
      account: {
        id: 310,
        externalId: "gf-user-oleg",
        login: "oleg.kuznetsov",
        email: "oleg.kuznetsov@example.com",
        personId: 2,
      },
      person: createPersonSummary({
        id: 2,
        login: "oleg.kuznetsov",
        fullName: "Oleg Kuznetsov",
        title: "Engineering Manager",
        team: "Platform",
      }),
      runId: 799,
      detectedAt: "2026-11-25T03:00:00Z",
      resolvedAt: "2026-11-26T03:00:00Z",
      resolution: "disappeared",
      isOwnAccount: false,
    }),
    createDriftItem({
      id: 394,
      kind: "account",
      system: KEYCLOAK_SYS,
      entitlement: undefined,
      effectiveMode: "observe",
      account: {
        id: 313,
        externalId: "kc-user-pavel",
        login: "pavel.smirnov",
        email: "pavel.smirnov@example.com",
        personId: 8,
      },
      person: createPersonSummary({
        id: 8,
        login: "pavel.smirnov",
        fullName: "Pavel Smirnov",
        status: "active",
        title: "Product Designer",
        team: "Product",
      }),
      accountState: {
        actualEnabled: false,
        expectedEnabled: true,
        supported: true,
      },
      runId: 800,
      detectedAt: "2026-11-26T03:00:00Z",
      resolvedAt: "2026-11-26T09:10:00Z",
      resolution: "enforced",
      isOwnAccount: false,
    }),
    createDriftItem({
      id: 395,
      kind: "account",
      system: GITLAB_SYS,
      entitlement: undefined,
      effectiveMode: "observe",
      account: {
        id: 314,
        externalId: "gl-user-nikita",
        login: "nikita.frolov",
        email: "nikita.frolov@example.com",
        personId: 9,
      },
      person: createPersonSummary({
        id: 9,
        login: "nikita.frolov",
        fullName: "Nikita Frolov",
        status: "disabled",
        title: "DevOps Engineer",
        team: "Infrastructure",
      }),
      accountState: {
        actualEnabled: true,
        expectedEnabled: false,
        supported: true,
      },
      runId: 799,
      detectedAt: "2026-11-25T03:00:00Z",
      resolvedAt: "2026-11-25T10:00:00Z",
      resolution: "disappeared",
      isOwnAccount: false,
    }),
    createDriftItem({
      id: 396,
      kind: "direct_role",
      system: KEYCLOAK_SYS,
      entitlement: undefined,
      effectiveMode: "enforce",
      account: {
        id: 316,
        externalId: "kc-user-anna",
        login: "anna.smirnova",
        email: "anna.smirnova@example.com",
        personId: 3,
      },
      person: createPersonSummary({
        id: 3,
        login: "anna.smirnova",
        fullName: "Anna Smirnova",
        title: "Security Lead",
        team: "Security",
      }),
      directRoles: {
        roles: ["realm:dashboard-editor"],
        catalogRoles: ["realm:dashboard-editor"],
      },
      runId: 800,
      detectedAt: "2026-11-26T03:00:00Z",
      resolvedAt: "2026-11-26T09:30:00Z",
      resolution: "enforced",
      isOwnAccount: false,
    }),
    ...Array.from({ length: 50 }, (_, index) => {
      const id = 501 + index;
      return createDriftItem({
        id,
        kind: index % 2 === 0 ? "extra" : "missing",
        entitlement: {
          id: 100 + index,
          code: `drift-role-${id}`,
          name: `Drift Role ${id}`,
          system: KEYCLOAK_SYS,
        },
        effectiveMode: "observe",
        account: {
          id: 500 + index,
          externalId: `kc-drift-${id}`,
          login: `user.${index + 10}`,
          email: `user.${index + 10}@example.com`,
          personId: 2,
        },
        person: createPersonSummary({
          id: 2,
          login: "oleg.kuznetsov",
          fullName: "Oleg Kuznetsov",
        }),
        runId: 801,
        detectedAt: "2026-11-27T08:00:00Z",
        isOwnAccount: false,
      });
    }),
    ...Array.from({ length: 52 }, (_, index) => {
      const id = 601 + index;
      return createDriftItem({
        id,
        kind: "extra",
        entitlement: {
          id: 200 + index,
          code: `closed-role-${id}`,
          name: `Closed Drift ${id}`,
          system: GITLAB_SYS,
        },
        effectiveMode: "observe",
        account: {
          id: 600 + index,
          externalId: `gl-closed-${id}`,
          login: `closed.${index + 10}`,
          email: `closed.${index + 10}@example.com`,
          personId: 4,
        },
        person: createPersonSummary({
          id: 4,
          login: "dmitry.volkov",
          fullName: "Dmitry Volkov",
        }),
        runId: 800,
        detectedAt: "2026-11-24T03:00:00Z",
        resolvedAt: "2026-11-25T03:00:00Z",
        resolution: "accepted",
        isOwnAccount: false,
      });
    }),
  ];
}

function createInitialRuns(): ReconcileRun[] {
  return [
    createReconcileRun({
      id: 801,
      system: KEYCLOAK_SYS,
      startedAt: "2026-11-27T12:30:00Z",
      finishedAt: "2026-11-27T12:31:10Z",
      status: "done",
      ceiling: "enforce",
      entitlementsChecked: 14,
      extraFound: 2,
      missingFound: 1,
      objectFound: 1,
      accountFound: 1,
      directRoleFound: 1,
      enforced: 2,
    }),
    createReconcileRun({
      id: 802,
      system: GITLAB_SYS,
      startedAt: "2026-11-27T12:32:00Z",
      finishedAt: "2026-11-27T12:33:05Z",
      status: "done",
      ceiling: "observe",
      entitlementsChecked: 8,
      extraFound: 2,
      missingFound: 1,
      objectFound: 0,
      accountFound: 1,
      directRoleFound: 0,
      enforced: 0,
    }),
    createReconcileRun({
      id: 803,
      system: GRAFANA_SYS,
      startedAt: "2026-11-27T10:15:00Z",
      finishedAt: "2026-11-27T10:16:00Z",
      status: "failed",
      ceiling: "enforce",
      entitlementsChecked: 3,
      extraFound: 0,
      missingFound: 1,
      objectFound: 0,
      accountFound: 0,
      directRoleFound: 0,
      enforced: 0,
      error: "Grafana API did not respond in time",
    }),
    ...Array.from({ length: 52 }, (_, index) => {
      const id = 901 + index;
      return createReconcileRun({
        id,
        system: index % 2 === 0 ? KEYCLOAK_SYS : GITLAB_SYS,
        startedAt: "2026-11-26T03:00:00Z",
        finishedAt: "2026-11-26T03:01:00Z",
        status: "done",
        ceiling: index % 2 === 0 ? "enforce" : "observe",
        entitlementsChecked: 10,
        extraFound: 1,
        missingFound: 0,
        objectFound: 0,
        accountFound: 0,
        directRoleFound: 0,
        enforced: 0,
      });
    }),
  ];
}

const SYSTEM_CEILINGS: Record<string, ReconcileMode> = {
  keycloak: "enforce",
  gitlab: "observe",
  grafana: "enforce",
};

export function createDriftDevHandlers(): HttpHandler[] {
  let driftItems = createInitialDriftItems();
  const runs = createInitialRuns();
  let nextTaskId = 3200;
  const tasks = new Map<
    number,
    { driftId?: number; accountId?: number; polls: number; operation: OutboxOperation }
  >();

  return [
    http.get("*/api/drift", ({ request }) => {
      if (getMockScenario() !== "default") return undefined;
      const url = new URL(request.url);
      const system = url.searchParams.get("system");
      const kind = url.searchParams.get("kind");
      const managedBy = url.searchParams.get("managedBy");
      const entitlement = url.searchParams.get("entitlement");
      const openParam = url.searchParams.get("open");

      const items = driftItems.filter((item) => {
        if (system && item.system.code !== system) return false;
        if (kind && item.kind !== kind) return false;
        if (managedBy && item.managedBy !== managedBy) return false;
        if (entitlement && String(item.entitlement?.id ?? "") !== entitlement) return false;
        if (openParam === "true" && item.resolution) return false;
        if (openParam === "false" && !item.resolution) return false;
        return true;
      });

      const limitRaw = Number(url.searchParams.get("limit") ?? "50");
      const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(100, limitRaw) : 50;
      const cursorRaw = Number(url.searchParams.get("cursor") ?? "0");
      const offset = Number.isInteger(cursorRaw) && cursorRaw >= 0 ? cursorRaw : 0;
      const slice = items.slice(offset, offset + limit);
      const nextCursor =
        offset + slice.length < items.length ? String(offset + slice.length) : null;

      return HttpResponse.json({ items: slice, nextCursor });
    }),

    http.get("*/api/reconcile/runs", ({ request }) => {
      if (getMockScenario() !== "default") return undefined;
      const url = new URL(request.url);
      const system = url.searchParams.get("system");
      const items = system ? runs.filter((r) => r.system.code === system) : runs;
      const limitRaw = Number(url.searchParams.get("limit") ?? "50");
      const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(100, limitRaw) : 50;
      const cursorRaw = Number(url.searchParams.get("cursor") ?? "0");
      const offset = Number.isInteger(cursorRaw) && cursorRaw >= 0 ? cursorRaw : 0;
      const slice = items.slice(offset, offset + limit);
      const nextCursor =
        offset + slice.length < items.length ? String(offset + slice.length) : null;

      return HttpResponse.json({ items: slice, nextCursor });
    }),

    http.get("*/api/reconcile/summary", () => {
      if (getMockScenario() !== "default") return undefined;
      const nowMs = Date.now();
      const freshSnapshot = new Date(nowMs - 15 * 60 * 1000).toISOString();
      const staleSnapshot = new Date(nowMs - 3 * 60 * 60 * 1000).toISOString();

      const systems = [KEYCLOAK_SYS, GITLAB_SYS, GRAFANA_SYS].map((sys) => {
        const lastRun = runs.find((r) => r.system.code === sys.code);
        const openDriftCount = driftItems.filter(
          (d) => !d.resolution && d.system.code === sys.code,
        ).length;
        return {
          system: sys,
          ceiling: SYSTEM_CEILINGS[sys.code] ?? "observe",
          lastRun,
          snapshotAt: sys.code === "grafana" ? staleSnapshot : freshSnapshot,
          snapshotMissing: false,
          openDriftCount,
          ...(sys.code === "keycloak"
            ? { defaultRoleCatalogRoles: ["realm:dashboard-editor"] }
            : {}),
        };
      });

      return HttpResponse.json({ systems });
    }),

    http.post("*/api/drift/:id/accept", ({ params }) => {
      if (getMockScenario() !== "default") return undefined;
      const id = Number(params.id);
      const current = driftItems.find((item) => item.id === id);
      if (!current) {
        return HttpResponse.json({ code: "not_found", message: "Not found" }, { status: 404 });
      }
      if (current.isOwnAccount) {
        return HttpResponse.json(
          { code: "forbidden", message: "Own account", details: { reason: "own_account" } },
          { status: 403 },
        );
      }
      const isLevelMismatch =
        current.kind === "missing" && current.level !== undefined && current.grantId !== undefined;
      if ((current.kind !== "extra" && !isLevelMismatch) || !current.person) {
        return HttpResponse.json(
          {
            code: "conflict",
            message: "Cannot accept this item",
            details: {
              reason:
                current.kind === "object"
                  ? "object_not_acceptable"
                  : current.kind === "account"
                    ? "account_not_acceptable"
                    : current.kind === "direct_role"
                      ? "direct_role_not_acceptable"
                      : "missing_not_acceptable",
            },
          },
          { status: 409 },
        );
      }
      const updated: DriftItem = {
        ...current,
        resolvedAt: new Date().toISOString(),
        resolution: "accepted",
        grantId: current.grantId ?? 900 + id,
        ...(current.level !== undefined ? { actualLevel: current.level.actual } : {}),
      };
      driftItems = driftItems.map((item) => (item.id === id ? updated : item));
      return HttpResponse.json(
        createDriftAcceptResponse({
          drift: updated,
          grantId: updated.grantId ?? 900 + id,
        }),
      );
    }),

    http.post("*/api/drift/:id/enforce", ({ params }) => {
      if (getMockScenario() !== "default") return undefined;
      const id = Number(params.id);
      const current = driftItems.find((item) => item.id === id);
      if (!current) {
        return HttpResponse.json({ code: "not_found", message: "Not found" }, { status: 404 });
      }
      if (current.isOwnAccount) {
        return HttpResponse.json(
          { code: "forbidden", message: "Own account", details: { reason: "own_account" } },
          { status: 403 },
        );
      }
      if (current.kind === "account" && current.accountState && !current.accountState.supported) {
        return HttpResponse.json(
          {
            code: "conflict",
            message: "The system does not support this account action",
            details: { reason: "account_action_not_supported" },
          },
          { status: 409 },
        );
      }
      const taskId = nextTaskId;
      nextTaskId += 1;
      const operation: OutboxOperation =
        current.kind === "object"
          ? "apply_entitlement"
          : current.kind === "missing"
            ? "sync_grant"
            : current.kind === "account"
              ? current.accountState?.expectedEnabled === false
                ? "disable_account"
                : "enable_account"
              : "resolve_drift";
      tasks.set(taskId, { driftId: id, polls: 0, operation });
      return HttpResponse.json(createTaskAccepted({ taskId }), { status: 202 });
    }),

    http.post("*/api/drift/accounts/:id/enforce", ({ params }) => {
      if (getMockScenario() !== "default") return undefined;
      const accountId = Number(params.id);
      const openExtra = driftItems.filter(
        (item) =>
          (item.kind === "extra" || item.kind === "direct_role") &&
          !item.resolution &&
          item.account?.id === accountId,
      );
      if (openExtra.some((item) => item.isOwnAccount)) {
        return HttpResponse.json(
          { code: "forbidden", message: "Own account", details: { reason: "own_account" } },
          { status: 403 },
        );
      }
      if (openExtra.length === 0) {
        return HttpResponse.json(
          {
            code: "conflict",
            message: "No open extra drift items for this account",
            details: { reason: "already_resolved" },
          },
          { status: 409 },
        );
      }
      const started: Array<{ driftId: number; taskId: number }> = [];
      for (const item of openExtra) {
        const taskId = nextTaskId;
        nextTaskId += 1;
        tasks.set(taskId, { driftId: item.id, polls: 0, operation: "resolve_drift" });
        started.push({ driftId: item.id, taskId });
      }
      return HttpResponse.json({ tasks: started }, { status: 202 });
    }),

    http.post("*/api/drift/accounts/:id/remove-all-access", ({ params }) => {
      if (getMockScenario() !== "default") return undefined;
      const accountId = Number(params.id);
      const accountItems = driftItems.filter((item) => item.account?.id === accountId);
      const sample = accountItems[0];
      if (!sample?.account) {
        return HttpResponse.json({ code: "not_found", message: "Not found" }, { status: 404 });
      }
      if (sample.isOwnAccount) {
        return HttpResponse.json(
          { code: "forbidden", message: "Own account", details: { reason: "own_account" } },
          { status: 403 },
        );
      }
      if (sample.person || sample.account.personId !== undefined) {
        return HttpResponse.json(
          {
            code: "conflict",
            message: "External account is already linked to a person",
            details: { reason: "account_linked" },
          },
          { status: 409 },
        );
      }
      if (
        sample.account.sourceState !== "disabled_in_source" &&
        sample.account.sourceState !== "disabled_by_dopusk"
      ) {
        return HttpResponse.json(
          {
            code: "conflict",
            message: "External account is not disabled",
            details: { reason: "account_not_disabled" },
          },
          { status: 409 },
        );
      }
      const taskId = nextTaskId;
      nextTaskId += 1;
      tasks.set(taskId, { accountId, polls: 0, operation: "remove_account_access" });
      return HttpResponse.json(createTaskAccepted({ taskId }), { status: 202 });
    }),

    http.get("*/api/tasks/:id", ({ params }) => {
      if (getMockScenario() !== "default") return undefined;
      const id = Number(params.id);
      const entry = tasks.get(id);
      if (!entry) return undefined;
      entry.polls += 1;
      const status = entry.polls >= 2 ? "done" : "queued";
      if (status === "done" && entry.operation !== "apply_entitlement") {
        driftItems = driftItems.map((item) => {
          const matchesDrift = entry.driftId !== undefined && item.id === entry.driftId;
          const matchesAccount =
            entry.operation === "remove_account_access" &&
            entry.accountId !== undefined &&
            (item.kind === "extra" || item.kind === "direct_role") &&
            !item.resolution &&
            item.account?.id === entry.accountId;
          if (!matchesDrift && !matchesAccount) {
            return item;
          }
          return {
            ...item,
            resolvedAt: new Date().toISOString(),
            resolution: "enforced",
            lastError: undefined,
            ...(entry.operation === "enable_account" && item.account
              ? { account: { ...item.account, sourceState: undefined } }
              : {}),
          };
        });
      }
      return HttpResponse.json(
        createTaskResponse({
          id,
          operation: entry.operation,
          status,
          finishedAt: status === "done" ? new Date().toISOString() : undefined,
        }),
      );
    }),

    http.get("*/api/people", ({ request }) => {
      if (getMockScenario() !== "default") return undefined;
      const url = new URL(request.url);
      const email = url.searchParams.get("email")?.trim().toLowerCase();
      if (!email) return undefined;
      const items = LINKABLE_PEOPLE.filter(
        (p) => mockPersonEmail(p.email)?.toLowerCase() === email,
      );
      return HttpResponse.json({ items, nextCursor: null });
    }),

    http.post("*/api/external-accounts/:id/link", async ({ params, request }) => {
      if (getMockScenario() !== "default") return undefined;
      const accountId = Number(params.id);
      const body = (await request.json().catch(() => ({}))) as { personId?: number };
      const person = LINKABLE_PEOPLE.find((p) => demoPersonId(p.login, p.id) === body.personId);
      if (!person) {
        return HttpResponse.json(
          { code: "not_found", message: "Person not found" },
          { status: 404 },
        );
      }
      if (person.id === 1) {
        return HttpResponse.json(
          { code: "forbidden", message: "Own account", details: { reason: "own_account" } },
          { status: 403 },
        );
      }
      driftItems = driftItems.map((item) => {
        if (item.account?.id !== accountId) return item;
        return {
          ...item,
          account: { ...item.account, personId: person.id },
          person: {
            id: person.id,
            login: person.login,
            fullName: person.fullName,
            kind: person.kind,
            status: person.status,
            title: person.title,
            team: person.team,
          },
        };
      });
      return HttpResponse.json(
        createExternalAccount({
          id: accountId,
          personId: person.id,
          email: person.email,
          createdAt: MOCK_NOW,
        }),
      );
    }),
  ];
}
