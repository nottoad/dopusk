import type {
  AdminCatalogItem,
  AdminSettings,
  AdminSystemSummary,
  ClassTermPatch,
  ClassTermSetting,
  OwnerPerson,
  PersonDirectoryItem,
  UpdateAdminSettingsBody,
} from "@dopusk/contract";
import {
  createAdminCatalogItem,
  createAdminSettings,
  createAdminSettingsResponse,
  createAdminSystemSummary,
  createErrorEnvelope,
  createGitLabSystemRef,
  createOwnerPerson,
  createPersonDirectoryItem,
  createSecondPersonSummary,
  createSystemSummaryRef,
} from "@dopusk/contract/testing";
import { HttpResponse, http } from "msw";
import { getMockScenario } from "./controller";
import { getMockPersonById } from "./people";
import { getMockActiveAdminCount } from "./users";

const MOCK_PEOPLE: readonly PersonDirectoryItem[] = [
  createPersonDirectoryItem(),
  {
    ...createSecondPersonSummary(),
    email: "oleg.kuznetsov@example.com",
  },
  createPersonDirectoryItem({
    id: 3,
    login: "anna.smirnova",
    fullName: "Anna Smirnova",
    title: "Security Lead",
    team: "Security",
    email: "anna.smirnova@example.com",
  }),
  createPersonDirectoryItem({
    id: 4,
    login: "dmitry.volkov",
    fullName: "Dmitry Volkov",
    title: "Backend Engineer",
    team: "Core",
    email: "dmitry.volkov@example.com",
  }),
  createPersonDirectoryItem({
    id: 5,
    login: "maria.orlova",
    fullName: "Maria Orlova",
    title: "SRE Lead",
    team: "Infrastructure",
    email: "maria.orlova@example.com",
  }),
];

let devSettingsState = createAdminSettingsResponse({
  settings: createAdminSettings({ agentsEnabled: true, serviceIdentitiesEnabled: true }),
});

export function getDevAdminSettings() {
  return devSettingsState;
}

const devSystemOwners = new Map<string, OwnerPerson[]>([
  [
    "keycloak",
    [
      createOwnerPerson(),
      createOwnerPerson({
        id: 3,
        login: "anna.smirnova",
        fullName: "Anna Smirnova",
        inherited: false,
      }),
    ],
  ],
  [
    "gitlab",
    [
      createOwnerPerson({
        id: 5,
        login: "maria.orlova",
        fullName: "Maria Orlova",
        inherited: false,
      }),
    ],
  ],
]);

function getDevSystems(): AdminSystemSummary[] {
  return [
    createAdminSystemSummary({
      id: 1,
      owners: devSystemOwners.get("keycloak") ?? [],
    }),
    createAdminSystemSummary({
      id: 2,
      code: "gitlab",
      name: "GitLab",
      type: "gitlab",
      connection: { baseUrl: "https://git.example.com", group: "engineering" },
      reconcileCeiling: "observe",
      effectiveCeiling: "observe",
      mark: 1,
      lastCheck: {
        ok: true,
        checkedAt: "2026-11-27T12:40:00Z",
        warnings: [],
      },
      owners: devSystemOwners.get("gitlab") ?? [],
    }),
  ];
}

function getDevCatalogItems(): AdminCatalogItem[] {
  const kcOwners = (devSystemOwners.get("keycloak") ?? []).map((o) => ({ ...o, inherited: true }));
  const glOwners = (devSystemOwners.get("gitlab") ?? []).map((o) => ({ ...o, inherited: true }));
  return [
    createAdminCatalogItem({
      id: 10,
      system: createSystemSummaryRef(),
      code: "grafana-editor",
      name: "Grafana Editor",
      externalObject: "/grafana/editor",
      owners: kcOwners,
    }),
    createAdminCatalogItem({
      id: 12,
      system: createSystemSummaryRef(),
      code: "grafana-admin",
      name: "Grafana Admin",
      externalObject: "/grafana/admin",
      approvalClass: "privileged",
      approvalsRequired: 2,
      owners: [
        ...kcOwners,
        createOwnerPerson({
          id: 4,
          login: "dmitry.volkov",
          fullName: "Dmitry Volkov",
          inherited: false,
        }),
      ],
    }),
    createAdminCatalogItem({
      id: 11,
      system: createGitLabSystemRef(),
      code: "gitlab-core",
      name: "Core Repository",
      externalObject: "engineering/core",
      approvalClass: "privileged",
      approvalsRequired: 2,
      owners: glOwners,
    }),
  ];
}

function mergeTermSetting(base: ClassTermSetting, patch?: ClassTermPatch): ClassTermSetting {
  if (!patch) return base;
  const merged: ClassTermSetting = {
    ...base,
    ...(patch.perpetualDefault !== undefined ? { perpetualDefault: patch.perpetualDefault } : {}),
    ...(patch.defaultDays !== undefined ? { defaultDays: patch.defaultDays } : {}),
    ...(patch.reminderDays !== undefined ? { reminderDays: patch.reminderDays } : {}),
  };
  if (patch.maxDays === null) {
    delete merged.maxDays;
  } else if (patch.maxDays !== undefined) {
    merged.maxDays = patch.maxDays;
  }
  return merged;
}

function mergeSettings(
  base: AdminSettings,
  patch: UpdateAdminSettingsBody["settings"],
): AdminSettings {
  return {
    ...base,
    ...patch,
    approvals: {
      ...base.approvals,
      ...patch.approvals,
    },
    terms: {
      standard: mergeTermSetting(base.terms.standard, patch.terms?.standard),
      privileged: mergeTermSetting(base.terms.privileged, patch.terms?.privileged),
    },
    registration: {
      mode: patch.registration?.mode ?? base.registration.mode,
      allowedDomains: patch.registration?.allowedDomains ?? base.registration.allowedDomains,
    },
  };
}

export const adminDevHandlers = [
  http.get("*/api/admin/systems", () => {
    if (getMockScenario() !== "default") return undefined;
    return HttpResponse.json({
      items: getDevSystems(),
    });
  }),

  http.put("*/api/admin/systems/:code/owners", async ({ params, request }) => {
    if (getMockScenario() !== "default") return undefined;
    const code = typeof params.code === "string" ? params.code : "keycloak";
    const body = (await request.json().catch(() => ({}))) as { personIds?: number[] };
    const ids = Array.isArray(body.personIds) ? body.personIds : [];
    const owners: OwnerPerson[] = ids
      .map((id) =>
        import.meta.env.MODE === "demo"
          ? getMockPersonById(id)
          : MOCK_PEOPLE.find((p) => p.id === id),
      )
      .filter((p): p is PersonDirectoryItem => Boolean(p))
      .map((p) => ({
        id: p.id,
        login: p.login,
        fullName: p.fullName,
        inherited: false,
      }));
    devSystemOwners.set(code, owners);
    return HttpResponse.json({ systemCode: code, owners });
  }),

  http.get("*/api/people", ({ request }) => {
    if (import.meta.env.MODE === "demo") return undefined;
    if (getMockScenario() !== "default") return undefined;
    const search = new URL(request.url).searchParams;
    const q = (search.get("q") ?? "").trim().toLowerCase();
    const status = search.get("status");
    const items = MOCK_PEOPLE.filter((p) => {
      if (status && p.status !== status) return false;
      if (q && !p.fullName.toLowerCase().includes(q) && !p.login.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
    return HttpResponse.json({ items, nextCursor: null });
  }),

  http.get("*/api/admin/catalog", ({ request }) => {
    if (getMockScenario() !== "default") return undefined;
    const system = new URL(request.url).searchParams.get("system");
    const items = getDevCatalogItems().filter((item) => !system || item.system.code === system);
    return HttpResponse.json({ items, nextCursor: null });
  }),
];

export const createAdminSettingsDevHandlers = (getLeadsItemCount: () => number) => [
  http.get("*/api/admin/settings", () => {
    if (getMockScenario() !== "default") return undefined;
    return HttpResponse.json(devSettingsState);
  }),

  http.put("*/api/admin/settings", async ({ request }) => {
    if (getMockScenario() !== "default") return undefined;
    const body = (await request.json().catch(() => ({}))) as Partial<UpdateAdminSettingsBody>;
    if (typeof body.revision === "number" && body.revision !== devSettingsState.revision) {
      return HttpResponse.json(
        {
          code: "conflict",
          message: "Stale revision",
          details: {
            reason: "stale_revision",
            person: devSettingsState.updatedBy?.fullName,
            at: devSettingsState.updatedAt,
          },
        },
        { status: 409 },
      );
    }
    if (body.settings?.leadsManagementEnabled === false) {
      const count = getLeadsItemCount();
      if (count > 0) {
        return HttpResponse.json(
          createErrorEnvelope("conflict", {
            details: { reason: "leads_management_in_use", count },
          }),
          { status: 409 },
        );
      }
    }
    const rank = { off: 0, own_account: 1, all: 2 } as const;
    const modeEnabled =
      body.settings?.reconcileModeRequiresApproval === true &&
      !devSettingsState.settings.reconcileModeRequiresApproval;
    const policy = body.settings?.memberImportApproval;
    const tightened =
      policy !== undefined && rank[policy] > rank[devSettingsState.settings.memberImportApproval];
    if ((modeEnabled || tightened) && getMockActiveAdminCount() < 2) {
      return HttpResponse.json(createErrorEnvelope("conflict", {}, "last_admin"), { status: 409 });
    }
    const nextSettings = mergeSettings(devSettingsState.settings, body.settings ?? {});
    const nextRevision = devSettingsState.revision + 1;
    const updatedAt = new Date().toISOString();
    const updatedBy = { id: 1, login: "elena.sokolova", fullName: "Elena Sokolova" };
    devSettingsState = {
      ...devSettingsState,
      settings: nextSettings,
      revision: nextRevision,
      updatedAt,
      updatedBy,
    };
    return HttpResponse.json({
      settings: nextSettings,
      revision: nextRevision,
      updatedAt,
      updatedBy,
    });
  }),
];
