import {
  type AdminCatalogItem,
  type AdminEntitlementDetail,
  type AdminSystemSummary,
  type ApplicationSummary,
  type ApprovalClass,
  catalogTagsInputSchema,
  type ImportGroupPreviewItem,
  type ImportMemberOrphan,
  type OwnerPerson,
  type PersonDirectoryItem,
  parseResourceLink,
  type ReconcileMode,
  type SnapshotObject,
  updateEntitlementBodySchema,
} from "@dopusk/contract";
import {
  createAdminEntitlementDetail,
  createAdminSystemSummary,
  createErrorEnvelope,
  createGitLabSystemRef,
  createMeResponse,
  createOwnerPerson,
  createPersonDirectoryItem,
  createSystemSummaryRef,
  createTaskAccepted,
  createTaskResponse,
  MOCK_NOW,
} from "@dopusk/contract/testing";
import { getResponse, type HttpHandler, HttpResponse, http } from "msw";
import { canonicalCatalogTags } from "../features/catalog/catalogTags";
import { getDevAdminSettings } from "./adminHandlers";
import { applicationSummary, GRAFANA_APPLICATION, PLATFORM_APPLICATION } from "./applicationData";
import { gitLabImportSnapshotGroups, type SnapshotImportGroupDef } from "./catalogImportHandlers";
import { readTagFilter, tagCounts, tagValidationError } from "./catalogTags";
import { getMockScenario } from "./controller";
import {
  coverageEditorNameParts,
  coverageViewerPosition,
  createCoverageMock,
} from "./coverageHandlers";
import { demoPersonId } from "./demoPeople";
import { githubMockEntitlement, githubMockRefError, githubMockSystem } from "./githubHandlers";
import {
  kubernetesMockEntitlement,
  kubernetesMockRefError,
  kubernetesMockSystem,
} from "./kubernetes";
import { getMockPersonById } from "./people";
import { getMockActor } from "./sessionHandlers";
import { vpnMockSystem } from "./vpn";

function computeEffectiveMode(mode: ReconcileMode, ceiling: ReconcileMode): ReconcileMode {
  const rank: Record<ReconcileMode, number> = { off: 0, observe: 1, enforce: 2 };
  return rank[mode] <= rank[ceiling] ? mode : ceiling;
}

const MOCK_PEOPLE: readonly PersonDirectoryItem[] = [
  createPersonDirectoryItem({
    id: 1,
    login: "elena.sokolova",
    fullName: "Elena Sokolova",
    email: "elena.sokolova@example.com",
    title: "Staff Engineer",
    team: "Platform",
  }),
  createPersonDirectoryItem({
    id: 2,
    login: "oleg.kuznetsov",
    fullName: "Oleg Kuznetsov",
    email: "oleg.kuznetsov@example.com",
    title: "Engineering Manager",
    team: "Platform",
  }),
  createPersonDirectoryItem({
    id: 3,
    login: "anna.smirnova",
    fullName: "Anna Smirnova",
    email: "anna.smirnova@example.com",
    title: "Security Lead",
    team: "Security",
  }),
  createPersonDirectoryItem({
    id: 4,
    login: "dmitry.volkov",
    fullName: "Dmitry Volkov",
    email: "dmitry.volkov@example.com",
    title: "Backend Developer",
    team: "Core",
  }),
  createPersonDirectoryItem({
    id: 5,
    login: "kirill.morozov",
    fullName: "Kirill Morozov",
    email: "kirill.morozov@example.com",
    title: "SRE Engineer",
    team: "Infrastructure",
  }),
  createPersonDirectoryItem({
    id: 6,
    login: "maria.orlova",
    fullName: "Maria Orlova",
    email: "maria.orlova@example.com",
    title: "Frontend Developer",
    team: "Product",
  }),
];

const SYSTEM_INHERITED_OWNERS: Record<string, readonly OwnerPerson[]> = {
  keycloak: [
    createOwnerPerson({
      id: 2,
      login: "oleg.kuznetsov",
      fullName: "Oleg Kuznetsov",
      inherited: true,
    }),
  ],
  gitlab: [
    createOwnerPerson({
      id: 3,
      login: "anna.smirnova",
      fullName: "Anna Smirnova",
      inherited: true,
    }),
  ],
};

function createInitialSystems(): AdminSystemSummary[] {
  return [
    createAdminSystemSummary({
      id: 1,
      code: "keycloak",
      name: "Keycloak",
      type: "keycloak",
      connection: { baseUrl: "https://idp.example.com", realm: "main" },
      reconcileCeiling: "enforce",
      effectiveCeiling: "enforce",
      snapshotAt: MOCK_NOW,
      snapshotMissing: false,
      mark: 0,
      lastCheck: { ok: true, checkedAt: MOCK_NOW, warnings: [] },
    }),
    createAdminSystemSummary({
      id: 2,
      code: "gitlab",
      name: "GitLab",
      type: "gitlab",
      connection: { baseUrl: "https://git.example.com", group: "engineering" },
      reconcileCeiling: "observe",
      effectiveCeiling: "observe",
      snapshotAt: MOCK_NOW,
      snapshotMissing: false,
      mark: 1,
      lastCheck: { ok: true, checkedAt: MOCK_NOW, warnings: [] },
    }),
    { ...githubMockSystem, id: 3 },
    createAdminSystemSummary({
      id: 4,
      code: "ssh-prod",
      name: "Production servers",
      type: "ssh-ca",
      connection: {
        caPublicKey:
          "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPCI25r3XjfjtDMwJgfpf5+SGKy9wl7rlXezLKaJfmsc",
        additionalTrustedKeys: [
          "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDAAetrKi0dKOGpNbIWGGSaD7HR5u/avXvzKOuZDfR7j",
        ],
        certTtl: "8h",
        hostGroups: { "web-prod": ["deploy", "audit"] },
      },
      reconcileCeiling: "off",
      effectiveCeiling: "off",
      snapshotAt: MOCK_NOW,
      snapshotMissing: false,
      mark: 2,
      lastCheck: { ok: true, checkedAt: MOCK_NOW, warnings: [] },
    }),
    { ...kubernetesMockSystem, id: 5 },
    { ...vpnMockSystem, id: 6 },
  ];
}

function createInitialEntitlements(): AdminEntitlementDetail[] {
  return [
    kubernetesMockEntitlement,
    createAdminEntitlementDetail({
      id: 10,
      nameParts: coverageEditorNameParts,
      system: createSystemSummaryRef(),
      application: GRAFANA_APPLICATION,
      code: "grafana-editor",
      name: "Grafana Editor",
      description: "Editor role in Grafana via Keycloak group",
      tags: ["monitoring", "ops", "prod", "shared"],
      details: [
        "For engineers who maintain **team dashboards**.",
        "",
        "- Create and edit dashboards.",
        "- Read metrics from configured data sources.",
        "- Follow the [dashboard guide](https://example.com/guides/dashboards).",
        "",
        "Data source and user permissions stay with system administrators.",
      ].join("\n"),
      externalObject: "/grafana/editor",
      autoLink: {
        url: "https://grafana.example.com/",
        source: "snapshot",
        from: { client: "grafana", field: "home" },
      },
      externalRef: {
        object: "/grafana/editor",
        realmRoles: ["grafana-editor"],
        clientRoles: { grafana: ["editor"] },
      },
      owners: [
        ...(SYSTEM_INHERITED_OWNERS.keycloak ?? []),
        createOwnerPerson({
          id: 1,
          login: "elena.sokolova",
          fullName: "Elena Sokolova",
          inherited: false,
        }),
      ],
      term: { perpetual: false, defaultDays: 90, maxDays: 180 },
      termPolicy: "class",
      approvalClass: "standard",
      approvalsRequired: 1,
      isRequestable: true,
      draft: false,
      reconcileMode: "observe",
      effectiveMode: "observe",
      ceiling: "enforce",
      applyState: "imported",
      revision: 1,
      retired: false,
      activeGrantsCount: 3,
      pendingItemsCount: 1,
    }),
    createAdminEntitlementDetail({
      ...coverageViewerPosition,
      system: createSystemSummaryRef(),
      application: GRAFANA_APPLICATION,
      description: undefined,
      externalObject: "/grafana/observer",
      externalRef: { object: "/grafana/observer" },
    }),
    createAdminEntitlementDetail({
      id: 11,
      system: createGitLabSystemRef(),
      application: PLATFORM_APPLICATION,
      code: "gitlab-core",
      name: "Core Repository",
      description: "Maintainer access to core engineering group",
      tags: ["prod", "source"],
      externalObject: "group:engineering/core",
      autoLink: { url: "https://git.example.com/engineering/core", source: "snapshot" },
      externalRef: {
        object: "group:engineering/core",
        level: "maintainer",
        maxLevel: "maintainer",
      },
      owners: [
        ...(SYSTEM_INHERITED_OWNERS.gitlab ?? []),
        createOwnerPerson({ id: 7, login: "maria.orlova", fullName: "Maria Orlova" }),
      ],
      term: { perpetual: false, defaultDays: 30, maxDays: 90 },
      termPolicy: "fixed",
      defaultTermDays: 30,
      maxTermDays: 90,
      approvalClass: "privileged",
      approvalsRequired: 2,
      configuredApprovalsRequired: 2,
      isRequestable: true,
      draft: false,
      reconcileMode: "enforce",
      effectiveMode: "observe",
      ceiling: "observe",
      applyState: "not_needed",
      revision: 2,
      retired: false,
      activeGrantsCount: 4,
      pendingItemsCount: 0,
    }),
    createAdminEntitlementDetail({
      id: 12,
      system: createSystemSummaryRef(),
      code: "k8s-readonly",
      name: "Kubernetes Read-Only",
      description: "Cluster viewer access via Keycloak group",
      externalObject: "/k8s/readonly",
      autoLinkMissing: "no_client",
      externalRef: {
        object: "/k8s/readonly",
        realmRoles: ["k8s-viewer"],
        clientRoles: {},
      },
      owners: [],
      term: { perpetual: true },
      termPolicy: "perpetual",
      approvalClass: "standard",
      approvalsRequired: 1,
      configuredApprovalsRequired: 1,
      isRequestable: true,
      draft: false,
      reconcileMode: "enforce",
      effectiveMode: "enforce",
      ceiling: "enforce",
      applyState: "failed",
      lastApplyError: "group_missing",
      revision: 1,
      retired: false,
      activeGrantsCount: 0,
      pendingItemsCount: 0,
    }),
    createAdminEntitlementDetail({
      id: 13,
      system: createSystemSummaryRef(),
      code: "vpn-ops",
      name: "VPN Operations",
      description: undefined,
      tags: ["network", "review"],
      externalObject: "/vpn/ops",
      autoLinkMissing: "ambiguous",
      linkCandidates: [
        { client: "vpn", url: "https://vpn.example.com/" },
        { client: "network-console", url: "https://network.example.com/" },
      ],
      externalRef: {
        object: "/vpn/ops",
        realmRoles: ["vpn-user"],
        clientRoles: { vpn: ["user"], "network-console": ["operator"] },
      },
      owners: [],
      term: { perpetual: false, defaultDays: 30, maxDays: 90 },
      termPolicy: "class",
      approvalClass: "privileged",
      approvalsRequired: 1,
      isRequestable: false,
      draft: true,
      reconcileMode: "off",
      effectiveMode: "off",
      ceiling: "enforce",
      applyState: "imported",
      revision: 1,
      retired: false,
      activeGrantsCount: 0,
      pendingItemsCount: 0,
    }),
    createAdminEntitlementDetail({
      id: 14,
      system: createSystemSummaryRef(),
      code: "legacy-wiki",
      name: "Legacy Wiki",
      description: "Deprecated internal wiki readers group",
      externalObject: "/wiki/readers",
      linkMode: "manual",
      link: "https://wiki.example.com/archive",
      autoLink: {
        url: "https://wiki.example.com/",
        source: "snapshot",
        from: { client: "wiki", field: "root" },
      },
      externalRef: {
        object: "/wiki/readers",
        realmRoles: [],
        clientRoles: {},
      },
      owners: [...(SYSTEM_INHERITED_OWNERS.keycloak ?? [])],
      term: { perpetual: true },
      termPolicy: "perpetual",
      approvalClass: "standard",
      approvalsRequired: 1,
      isRequestable: false,
      draft: false,
      reconcileMode: "off",
      effectiveMode: "off",
      ceiling: "enforce",
      applyState: "applied",
      revision: 3,
      retired: true,
      retiredAt: "2026-11-20T10:00:00Z",
      activeGrantsCount: 2,
      pendingItemsCount: 0,
    }),
    createAdminEntitlementDetail({
      id: 19,
      system: createSystemSummaryRef({ code: "ssh-prod", name: "Production servers", mark: 2 }),
      code: "web-deploy",
      name: "Web deployment shell",
      description: "Deploy applications on the web servers.",
      externalObject: "web-prod.deploy",
      autoLinkMissing: "no_url",
      externalRef: { object: "web-prod.deploy" },
      owners: [],
      reconcileMode: "off",
      effectiveMode: "off",
      ceiling: "off",
      applyState: "not_needed",
      activeGrantsCount: 0,
      pendingItemsCount: 0,
    }),
    githubMockEntitlement,
    ...Array.from({ length: 50 }, (_, index) => {
      const id = index + 101;
      const isGitLab = index % 2 === 1;
      return createAdminEntitlementDetail({
        id,
        system: isGitLab ? createGitLabSystemRef() : createSystemSummaryRef(),
        code: `catalog-item-${id}`,
        name: `Catalog Item ${id}`,
        description: `Generated access item ${id}`,
        externalObject: isGitLab ? `group:engineering/item-${id}` : `/groups/item-${id}`,
        externalRef: isGitLab
          ? { object: `group:engineering/item-${id}`, level: "developer" }
          : { object: `/groups/item-${id}`, realmRoles: [`role-${id}`], clientRoles: {} },
        ...(index === 0
          ? {
              autoLink: {
                url: "https://tools.example.com/",
                source: "snapshot",
                from: { client: "tools", field: "redirect" },
              },
            }
          : { autoLinkMissing: "no_snapshot" }),
        owners: [...(SYSTEM_INHERITED_OWNERS[isGitLab ? "gitlab" : "keycloak"] ?? [])],
        term: { perpetual: false, defaultDays: 90, maxDays: 180 },
        termPolicy: "class",
        approvalClass: "standard",
        approvalsRequired: 1,
        isRequestable: true,
        draft: false,
        reconcileMode: "observe",
        effectiveMode: "observe",
        ceiling: isGitLab ? "observe" : "enforce",
        applyState: index === 0 ? "retrying" : isGitLab ? "not_needed" : "applied",
        lastApplyError: index === 0 ? "system_unavailable" : undefined,
        revision: 1,
        retired: false,
        activeGrantsCount: 0,
        pendingItemsCount: 0,
      });
    }),
  ];
}

const KEYCLOAK_OBJECTS: readonly SnapshotObject[] = [
  {
    externalId: "kc-grp-grafana-editor",
    kind: "group",
    name: "Grafana Editor",
    attrs: { path: "/grafana/editor", membersCount: 3 },
    seenAt: MOCK_NOW,
  },
  {
    externalId: "kc-grp-vpn-ops",
    kind: "group",
    name: "VPN Operations",
    attrs: { path: "/vpn/ops", membersCount: 5 },
    seenAt: MOCK_NOW,
  },
  {
    externalId: "kc-grp-billing",
    kind: "group",
    name: "Billing Viewers",
    attrs: { path: "/billing/viewers", membersCount: 2 },
    seenAt: MOCK_NOW,
  },
  {
    externalId: "kc-role-realm-grafana-editor",
    kind: "role",
    name: "grafana-editor",
    attrs: { scope: "realm", description: "Edit Grafana dashboards" },
    forbidden: false,
    seenAt: MOCK_NOW,
  },
  {
    externalId: "kc-role-realm-k8s-viewer",
    kind: "role",
    name: "k8s-viewer",
    attrs: { scope: "realm", description: "Read-only Kubernetes role" },
    forbidden: false,
    seenAt: MOCK_NOW,
  },
  {
    externalId: "kc-role-realm-vpn-user",
    kind: "role",
    name: "vpn-user",
    attrs: { scope: "realm", description: "Connect to corporate VPN" },
    forbidden: false,
    seenAt: MOCK_NOW,
  },
  {
    externalId: "kc-role-realm-admin",
    kind: "role",
    name: "realm-admin",
    attrs: {
      scope: "realm",
      description: "Full realm administration",
      forbiddenReason: "Administrative realm role",
    },
    forbidden: true,
    seenAt: MOCK_NOW,
  },
  {
    externalId: "kc-role-client-grafana-editor",
    kind: "role",
    name: "editor",
    parentExternalId: "grafana",
    attrs: { scope: "client", clientId: "grafana", description: "Grafana editor client role" },
    forbidden: false,
    seenAt: MOCK_NOW,
  },
  {
    externalId: "kc-role-client-grafana-viewer",
    kind: "role",
    name: "viewer",
    parentExternalId: "grafana",
    attrs: { scope: "client", clientId: "grafana", description: "Grafana viewer client role" },
    forbidden: false,
    seenAt: MOCK_NOW,
  },
  {
    externalId: "kc-role-client-app-read",
    kind: "role",
    name: "read",
    parentExternalId: "app-api",
    attrs: { scope: "client", clientId: "app-api", description: "Read API access" },
    forbidden: false,
    seenAt: MOCK_NOW,
  },
  {
    externalId: "kc-role-client-realm-mgmt",
    kind: "role",
    name: "manage-users",
    parentExternalId: "realm-management",
    attrs: {
      scope: "client",
      clientId: "realm-management",
      description: "Manage realm users",
      forbiddenReason: "Client realm-management role",
    },
    forbidden: true,
    seenAt: MOCK_NOW,
  },
];

const GITLAB_OBJECTS: readonly SnapshotObject[] = [
  {
    externalId: "gl-grp-core",
    kind: "group",
    name: "engineering/core",
    attrs: { path: "group:engineering/core", membersCount: 4 },
    seenAt: MOCK_NOW,
  },
  {
    externalId: "gl-grp-frontend",
    kind: "group",
    name: "engineering/frontend",
    attrs: { path: "group:engineering/frontend", membersCount: 6 },
    seenAt: MOCK_NOW,
  },
  {
    externalId: "gl-prj-infra",
    kind: "group",
    name: "platform/infra",
    attrs: { path: "project:platform/infra", membersCount: 2 },
    seenAt: MOCK_NOW,
  },
];

function toCatalogListItem(detail: AdminEntitlementDetail): AdminCatalogItem {
  const {
    externalRef: _ref,
    defaultTermDays: _def,
    maxTermDays: _max,
    configuredApprovalsRequired: _cfg,
    activeGrantsCount: _ag,
    pendingItemsCount: _pi,
    linkMode: _linkMode,
    link: _link,
    autoLink: _autoLink,
    autoLinkMissing: _autoLinkMissing,
    linkCandidates: _linkCandidates,
    ...rest
  } = detail;
  return rest;
}

const linkUpdateSchema = updateEntitlementBodySchema.pick({ linkMode: true, link: true });

function readLinkUpdate(body: unknown, current?: AdminEntitlementDetail) {
  const parsed = linkUpdateSchema.safeParse(body);
  if (!parsed.success) {
    return HttpResponse.json(
      {
        code: "validation",
        message: "Invalid resource link settings",
        details: {
          issues: parsed.error.issues.map(({ path, message }) => ({
            path: path.join("."),
            message,
          })),
        },
      },
      { status: 422 },
    );
  }
  const linkMode = parsed.data.linkMode ?? current?.linkMode ?? "auto";
  if (linkMode !== "manual") return { linkMode, link: undefined };
  const value = parsed.data.link === undefined ? current?.link : parsed.data.link;
  const link = value ? parseResourceLink(value)?.href : undefined;
  if (link) return { linkMode, link };
  return HttpResponse.json(
    {
      code: "validation",
      message: "A manual resource link is required",
      details: { issues: [{ path: "link", message: "link_required" }] },
    },
    { status: 422 },
  );
}

function countRolesInRef(ref: Record<string, unknown>): number {
  const realm = Array.isArray(ref.realmRoles) ? ref.realmRoles.length : 0;
  const clientObj =
    typeof ref.clientRoles === "object" && ref.clientRoles !== null
      ? (ref.clientRoles as Record<string, unknown>)
      : {};
  let clientCount = 0;
  for (const val of Object.values(clientObj)) {
    if (Array.isArray(val)) clientCount += val.length;
  }
  return realm + clientCount;
}

function hasRemovedRoles(
  prevRef: Record<string, unknown>,
  nextRef: Record<string, unknown>,
): boolean {
  const prevRealm = new Set(Array.isArray(prevRef.realmRoles) ? prevRef.realmRoles : []);
  const nextRealm = new Set(Array.isArray(nextRef.realmRoles) ? nextRef.realmRoles : []);
  for (const r of prevRealm) {
    if (!nextRealm.has(r)) return true;
  }
  const prevClient =
    typeof prevRef.clientRoles === "object" && prevRef.clientRoles !== null
      ? (prevRef.clientRoles as Record<string, unknown>)
      : {};
  const nextClient =
    typeof nextRef.clientRoles === "object" && nextRef.clientRoles !== null
      ? (nextRef.clientRoles as Record<string, unknown>)
      : {};
  for (const [clientId, roles] of Object.entries(prevClient)) {
    if (!Array.isArray(roles)) continue;
    const nextRoles = new Set(Array.isArray(nextClient[clientId]) ? nextClient[clientId] : []);
    for (const r of roles) {
      if (!nextRoles.has(r)) return true;
    }
  }
  return false;
}

export interface CatalogAdminMockController {
  handlers: HttpHandler[];
  coverageHandlers: HttpHandler[];
  getEntitlement: (id: number) => AdminEntitlementDetail | undefined;
  getLeadsItemCount: () => number;
  listEntitlements: () => readonly AdminEntitlementDetail[];
  linkApplication: (entitlementIds: readonly number[], applicationId: string | null) => number;
  replaceApplication: (application: ApplicationSummary) => void;
  changeVersion: (system: string) => string;
  recordMutation: (request: Request, response: Response) => Promise<void>;
}

export function createCatalogAdminMock(): CatalogAdminMockController {
  const systems = createInitialSystems();
  let entitlements = createInitialEntitlements();
  let globalVersion = 0;
  const versions = new Map<string, number>();
  const recordMutation = async (request: Request, response: Response) => {
    if (!response.ok || ["GET", "HEAD", "OPTIONS"].includes(request.method)) return;
    const result = (await response
      .clone()
      .json()
      .catch(() => null)) as { status?: string } | null;
    if (result?.status === "pending") return;
    const body = (await request
      .clone()
      .json()
      .catch(() => null)) as { entitlementIds?: number[]; system?: string } | null;
    const match = new URL(request.url).pathname.match(/\/entitlements\/(\d+)/);
    const ids = [...(body?.entitlementIds ?? []), ...(match ? [Number(match[1])] : [])];
    const codes = new Set(
      ids
        .map((id) => entitlements.find((item) => item.id === id)?.system.code)
        .filter((code): code is string => code !== undefined),
    );
    if (typeof body?.system === "string") codes.add(body.system);
    if (codes.size === 0) globalVersion += 1;
    for (const code of codes) versions.set(code, (versions.get(code) ?? 0) + 1);
  };
  const coverage = createCoverageMock(() => entitlements);
  let nextEntitlementId = 21;
  let nextTaskId = 1200;
  const tasks = new Map<
    number,
    {
      operation: "apply_entitlement" | "refresh_snapshot";
      entitlementId?: number;
      systemCode?: string;
      polls: number;
    }
  >();
  const pendingApplyPolls = new Map<number, { count: number; lastAt: number }>();

  const advancePendingApply = (targetId?: number) => {
    const now = Date.now();
    const idsToCheck = targetId !== undefined ? [targetId] : Array.from(pendingApplyPolls.keys());
    for (const id of idsToCheck) {
      const entry = pendingApplyPolls.get(id);
      if (!entry) continue;
      if (now - entry.lastAt < 800) continue;
      const nextCount = entry.count + 1;
      if (nextCount >= 1) {
        pendingApplyPolls.delete(id);
        entitlements = entitlements.map((item) =>
          item.id === id && item.applyState === "pending"
            ? { ...item, applyState: "applied", lastApplyError: undefined }
            : item,
        );
      } else {
        pendingApplyPolls.set(id, { count: nextCount, lastAt: now });
      }
    }
  };

  const allocateTask = (
    operation: "apply_entitlement" | "refresh_snapshot",
    meta: { entitlementId?: number; systemCode?: string },
  ): number => {
    const id = nextTaskId;
    nextTaskId += 1;
    tasks.set(id, { operation, ...meta, polls: 0 });
    return id;
  };

  // A link change gives the access item a new revision, like the server does.
  const linkApplication = (entitlementIds: readonly number[], applicationId: string | null) => {
    const ids = new Set(entitlementIds);
    let changed = 0;
    entitlements = entitlements.map((item) => {
      if (!ids.has(item.id) || (item.application?.id ?? null) === applicationId) return item;
      changed += 1;
      const { application: _previous, ...rest } = item;
      const application = applicationId === null ? undefined : applicationSummary(applicationId);
      return { ...rest, ...(application ? { application } : {}), revision: item.revision + 1 };
    });
    return changed;
  };
  const replaceApplication = (application: ApplicationSummary) => {
    entitlements = entitlements.map((item) =>
      item.application?.id === application.id ? { ...item, application } : item,
    );
  };

  const handlers: HttpHandler[] = [
    http.get("*/api/admin/systems", () => {
      if (getMockScenario() !== "default") return undefined;
      return HttpResponse.json({ items: systems });
    }),

    http.post("*/api/admin/systems/:code/refresh", ({ params }) => {
      if (getMockScenario() !== "default") return undefined;
      const code = String(params.code);
      const taskId = allocateTask("refresh_snapshot", { systemCode: code });
      return HttpResponse.json(createTaskAccepted({ taskId }), { status: 202 });
    }),

    http.get("*/api/admin/systems/:code/objects", ({ params, request }) => {
      if (getMockScenario() !== "default") return undefined;
      const code = String(params.code);
      const sys = systems.find((s) => s.code === code);
      if (sys?.snapshotMissing) {
        return HttpResponse.json({
          items: [],
          nextCursor: null,
          snapshotAt: null,
          snapshotMissing: true,
        });
      }
      const url = new URL(request.url);
      const kind = url.searchParams.get("kind");
      const q = url.searchParams.get("q")?.trim().toLowerCase() ?? "";
      const source =
        code === "ssh-prod" ? SSH_OBJECTS : code === "gitlab" ? GITLAB_OBJECTS : KEYCLOAK_OBJECTS;
      const filtered = source.filter((obj) => {
        if (kind && obj.kind !== kind) return false;
        if (q) {
          const nameMatch = obj.name?.toLowerCase().includes(q) ?? false;
          const pathMatch =
            typeof obj.attrs.path === "string" && obj.attrs.path.toLowerCase().includes(q);
          if (!nameMatch && !pathMatch) return false;
        }
        return true;
      });
      return HttpResponse.json({
        items: filtered,
        nextCursor: null,
        snapshotAt: sys?.snapshotAt ?? MOCK_NOW,
        snapshotMissing: false,
      });
    }),

    http.get("*/api/tasks/:id", ({ params }) => {
      if (getMockScenario() !== "default") return undefined;
      const id = Number(params.id);
      const entry = tasks.get(id);
      if (!entry) return undefined;
      entry.polls += 1;
      const status = entry.polls >= 2 ? "done" : "queued";
      if (status === "done") {
        if (entry.operation === "apply_entitlement" && entry.entitlementId) {
          entitlements = entitlements.map((item) =>
            item.id === entry.entitlementId
              ? { ...item, applyState: "applied", lastApplyError: undefined }
              : item,
          );
        } else if (entry.operation === "refresh_snapshot" && entry.systemCode) {
          const target = systems.find((s) => s.code === entry.systemCode);
          if (target) {
            target.snapshotAt = new Date().toISOString();
            target.snapshotMissing = false;
          }
        }
      }
      return HttpResponse.json(
        createTaskResponse({
          id,
          operation: entry.operation,
          status,
        }),
      );
    }),

    http.get("*/api/people", ({ request }) => {
      if (import.meta.env.MODE === "demo") return undefined;
      if (getMockScenario() !== "default") return undefined;
      const url = new URL(request.url);
      const q = url.searchParams.get("q")?.trim().toLowerCase() ?? "";
      const status = url.searchParams.get("status");
      const items = MOCK_PEOPLE.filter((p) => {
        if (status && p.status !== status) return false;
        if (q) {
          return p.fullName.toLowerCase().includes(q) || p.login.toLowerCase().includes(q);
        }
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

    http.get("*/api/admin/catalog/tags", ({ request }) => {
      if (getMockScenario() !== "default") return undefined;
      if (getMockActor().role !== "admin") {
        return HttpResponse.json({ code: "forbidden", message: "Admin required" }, { status: 403 });
      }
      const search = new URL(request.url).searchParams;
      const system = search.get("system");
      const retired = search.get("retired");
      const items = entitlements.filter(
        (item) =>
          (!system || item.system.code === system) &&
          (retired === null || item.retired === (retired === "true")),
      );
      return HttpResponse.json(tagCounts(items));
    }),

    http.get("*/api/admin/catalog", ({ request }) => {
      if (getMockScenario() !== "default") return undefined;
      advancePendingApply();
      const url = new URL(request.url);
      const q = url.searchParams.get("q")?.trim().toLowerCase() ?? "";
      const system = url.searchParams.get("system");
      const draft = url.searchParams.get("draft");
      const requestable = url.searchParams.get("requestable");
      const noOwners = url.searchParams.get("noOwners");
      const noDescription = url.searchParams.get("noDescription");
      const notApplied = url.searchParams.get("notApplied");
      const retired = url.searchParams.get("retired");
      const noTags = url.searchParams.get("noTags");
      const applicationId = url.searchParams.get("applicationId");
      const tags = readTagFilter(url.searchParams);
      const validatedTags = catalogTagsInputSchema.safeParse(tags);
      if (!validatedTags.success) return tagValidationError(validatedTags.error, "tag");

      const me = createMeResponse();
      const items = entitlements
        .filter((item) => {
          if (me.role !== "admin" && !me.owns.includes(item.id)) return false;
          if (system && item.system.code !== system) return false;
          if (applicationId && item.application?.id !== applicationId) return false;
          if (draft === "true" && !item.draft) return false;
          if (requestable !== null && item.isRequestable !== (requestable === "true")) return false;
          if (noOwners === "true" && item.owners.length > 0) return false;
          const missingDescription = !item.description?.trim();
          if (noDescription !== null && missingDescription !== (noDescription === "true"))
            return false;
          if (notApplied === "true" && item.applyState !== "failed") return false;
          if (retired === "false" && item.retired) return false;
          if (retired === "true" && !item.retired) return false;
          if (noTags !== null && (item.tags.length === 0) !== (noTags === "true")) return false;
          if (!tags.every((tag) => item.tags.includes(tag))) return false;
          if (q) {
            return (
              item.name.toLowerCase().includes(q) ||
              item.code.toLowerCase().includes(q) ||
              item.externalObject.toLowerCase().includes(q) ||
              item.tags.some((tag) => tag.includes(q)) ||
              item.description?.toLowerCase().includes(q) === true
            );
          }
          return true;
        })
        .map(toCatalogListItem);

      const limitRaw = Number(url.searchParams.get("limit") ?? "50");
      const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(100, limitRaw) : 50;
      const cursorRaw = Number(url.searchParams.get("cursor") ?? "0");
      const offset = Number.isInteger(cursorRaw) && cursorRaw >= 0 ? cursorRaw : 0;
      const slice = items.slice(offset, offset + limit);
      const nextCursor =
        offset + slice.length < items.length ? String(offset + slice.length) : null;

      return HttpResponse.json({ items: slice, nextCursor });
    }),

    http.get("*/api/admin/entitlements/:id", ({ params }) => {
      if (getMockScenario() !== "default") return undefined;
      const id = Number(params.id);
      advancePendingApply(id);
      const found = entitlements.find((e) => e.id === id);
      if (!found) {
        return HttpResponse.json(
          { code: "not_found", message: "Entitlement not found" },
          { status: 404 },
        );
      }
      return HttpResponse.json({ ...found, covers: coverage.coversFor(id) });
    }),

    http.post("*/api/admin/entitlements", async ({ request }) => {
      if (getMockScenario() !== "default") return undefined;
      if (getMockActor().role !== "admin") {
        return HttpResponse.json({ code: "forbidden", message: "Admin required" }, { status: 403 });
      }
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      if (body.managedBy === "leads" && !getDevAdminSettings().settings.leadsManagementEnabled) {
        return HttpResponse.json(createErrorEnvelope("conflict", {}, "leads_management_disabled"), {
          status: 409,
        });
      }
      const tags = catalogTagsInputSchema.optional().safeParse(body.tags);
      if (!tags.success) return tagValidationError(tags.error, "tags");
      const linkUpdate = readLinkUpdate(body);
      if (linkUpdate instanceof HttpResponse) return linkUpdate;
      const systemCode = typeof body.system === "string" ? body.system : "keycloak";
      const code = typeof body.code === "string" ? body.code : "";
      const name = typeof body.name === "string" ? body.name : "";
      const externalRef =
        typeof body.externalRef === "object" && body.externalRef !== null
          ? (body.externalRef as AdminEntitlementDetail["externalRef"])
          : { object: "" };
      const sys = systems.find((s) => s.code === systemCode) ?? systems[0];
      const refError =
        githubMockRefError(sys, body.externalRef) ?? kubernetesMockRefError(sys, body.externalRef);
      if (refError) return refError;

      if (entitlements.some((e) => e.system.code === systemCode && e.code === code)) {
        return HttpResponse.json(
          {
            code: "validation",
            message: "Duplicate code",
            details: { issues: [{ path: "code", message: "Code already exists" }] },
          },
          { status: 422 },
        );
      }

      if (
        entitlements.some(
          (e) => e.system.code === systemCode && e.externalObject === externalRef.object,
        )
      ) {
        return HttpResponse.json(
          {
            code: "conflict",
            message: "Duplicate external object",
            details: { field: "externalRef.object", reason: "external_object_taken" },
          },
          { status: 409 },
        );
      }

      if (!sys) {
        return HttpResponse.json(
          { code: "not_found", message: "System not found" },
          { status: 404 },
        );
      }
      const approvalClass = body.approvalClass === "privileged" ? "privileged" : "standard";
      const termPolicy =
        body.termPolicy === "fixed" || body.termPolicy === "perpetual" ? body.termPolicy : "class";
      const defaultTermDays =
        typeof body.defaultTermDays === "number" ? body.defaultTermDays : undefined;
      const maxTermDays = typeof body.maxTermDays === "number" ? body.maxTermDays : undefined;
      const reconcileMode: ReconcileMode =
        body.reconcileMode === "off" || body.reconcileMode === "enforce"
          ? body.reconcileMode
          : "observe";
      const managedBy = body.managedBy === "leads" ? "leads" : "dopusk";
      if (managedBy === "leads" && reconcileMode === "enforce") {
        return HttpResponse.json(
          {
            code: "conflict",
            message: "Invalid reconciliation mode",
            details: { reason: "managed_by_leads" },
          },
          { status: 409 },
        );
      }
      const ceiling = sys?.effectiveCeiling ?? "observe";
      const approvalsRequired =
        body.approvalsRequired === 2 ||
        (body.approvalsRequired === undefined && approvalClass === "privileged")
          ? 2
          : 1;

      const created = createAdminEntitlementDetail({
        id: nextEntitlementId++,
        system: { code: sys.code, name: sys.name, mark: sys.mark, iconAt: sys.iconAt },
        code,
        name,
        description: typeof body.description === "string" ? body.description : undefined,
        details: typeof body.details === "string" ? body.details : undefined,
        tags: canonicalCatalogTags(tags.data ?? []),
        externalObject: externalRef.object,
        externalRef,
        ...linkUpdate,
        autoLinkMissing: "no_snapshot",
        owners: [...(SYSTEM_INHERITED_OWNERS[sys.code] ?? [])],
        approvalClass,
        approvalsRequired,
        configuredApprovalsRequired:
          body.approvalsRequired === 1 || body.approvalsRequired === 2
            ? body.approvalsRequired
            : undefined,
        termPolicy,
        defaultTermDays,
        maxTermDays,
        term:
          termPolicy === "perpetual"
            ? { perpetual: true }
            : termPolicy === "fixed"
              ? { perpetual: false, defaultDays: defaultTermDays, maxDays: maxTermDays }
              : approvalClass === "privileged"
                ? { perpetual: false, defaultDays: 30, maxDays: 90 }
                : { perpetual: true, defaultDays: 90, maxDays: 180 },
        isRequestable: body.isRequestable !== false,
        draft: false,
        managedBy,
        reconcileMode,
        effectiveMode: computeEffectiveMode(reconcileMode, ceiling),
        ceiling,
        applyState: sys.type === "keycloak" ? "pending" : "not_needed",
        revision: 1,
        retired: false,
        activeGrantsCount: 0,
        pendingItemsCount: 0,
      });

      entitlements = [created, ...entitlements];
      if (created.applyState === "pending") {
        pendingApplyPolls.set(created.id, { count: 0, lastAt: Date.now() });
      }
      return HttpResponse.json(created, { status: 201 });
    }),

    http.patch("*/api/admin/entitlements/:id", async ({ params, request }) => {
      if (getMockScenario() !== "default") return undefined;
      if (getMockActor().role !== "admin") {
        return HttpResponse.json({ code: "forbidden", message: "Admin required" }, { status: 403 });
      }
      const id = Number(params.id);
      const current = entitlements.find((e) => e.id === id);
      if (!current) {
        return HttpResponse.json({ code: "not_found", message: "Not found" }, { status: 404 });
      }
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      const tags = catalogTagsInputSchema.optional().safeParse(body.tags);
      if (!tags.success) return tagValidationError(tags.error, "tags");
      if (body.revision !== current.revision) {
        return HttpResponse.json(
          {
            code: "conflict",
            message: "Stale revision",
            details: { reason: "stale_revision" },
          },
          { status: 409 },
        );
      }

      if (body.managedBy === "leads" && !getDevAdminSettings().settings.leadsManagementEnabled) {
        return HttpResponse.json(createErrorEnvelope("conflict", {}, "leads_management_disabled"), {
          status: 409,
        });
      }
      const linkUpdate = readLinkUpdate(body, current);
      if (linkUpdate instanceof HttpResponse) return linkUpdate;

      const nextRef =
        typeof body.externalRef === "object" && body.externalRef !== null
          ? (body.externalRef as AdminEntitlementDetail["externalRef"])
          : current.externalRef;

      const currentSys = systems.find((s) => s.code === current.system.code);
      const ref = body.externalRef === undefined ? current.externalRef : body.externalRef;
      const refError =
        githubMockRefError(currentSys, ref) ?? kubernetesMockRefError(currentSys, ref);
      if (refError) return refError;
      const isKeycloak = currentSys?.type === "keycloak" || current.system.code === "keycloak";
      const activeCount = current.activeGrantsCount ?? 0;
      if (
        isKeycloak &&
        activeCount > 0 &&
        !body.confirm &&
        countRolesInRef(nextRef) < countRolesInRef(current.externalRef) &&
        hasRemovedRoles(current.externalRef, nextRef)
      ) {
        return HttpResponse.json(
          {
            code: "conflict",
            message: "Confirm role removal",
            details: { affected: activeCount, reason: "confirmation_required" },
          },
          { status: 409 },
        );
      }

      const reconcileMode: ReconcileMode =
        body.reconcileMode === "off" ||
        body.reconcileMode === "observe" ||
        body.reconcileMode === "enforce"
          ? body.reconcileMode
          : current.reconcileMode;
      const managedBy =
        body.managedBy === "leads" || body.managedBy === "dopusk"
          ? body.managedBy
          : current.managedBy;
      if (managedBy === "leads" && reconcileMode === "enforce") {
        return HttpResponse.json(
          {
            code: "conflict",
            message: "Invalid reconciliation mode",
            details: { reason: "managed_by_leads" },
          },
          { status: 409 },
        );
      }
      const approvalClass =
        body.approvalClass === "privileged" || body.approvalClass === "standard"
          ? body.approvalClass
          : current.approvalClass;
      const termPolicy =
        body.termPolicy === "class" ||
        body.termPolicy === "fixed" ||
        body.termPolicy === "perpetual"
          ? body.termPolicy
          : current.termPolicy;
      const defaultTermDays =
        body.defaultTermDays === null
          ? undefined
          : typeof body.defaultTermDays === "number"
            ? body.defaultTermDays
            : current.defaultTermDays;
      const maxTermDays =
        body.maxTermDays === null
          ? undefined
          : typeof body.maxTermDays === "number"
            ? body.maxTermDays
            : current.maxTermDays;
      const configuredApprovalsRequired =
        body.approvalsRequired === null
          ? undefined
          : body.approvalsRequired === 1 || body.approvalsRequired === 2
            ? body.approvalsRequired
            : current.configuredApprovalsRequired;

      const refChanged = JSON.stringify(nextRef) !== JSON.stringify(current.externalRef);

      const updated: AdminEntitlementDetail = {
        ...current,
        ...linkUpdate,
        ...(nextRef.object !== current.externalObject && {
          autoLink: undefined,
          autoLinkMissing: "no_snapshot",
          linkCandidates: undefined,
        }),
        name: typeof body.name === "string" ? body.name : current.name,
        tags: tags.data ? canonicalCatalogTags(tags.data) : current.tags,
        description:
          body.description === null
            ? undefined
            : typeof body.description === "string"
              ? body.description
              : current.description,
        details:
          body.details === null
            ? undefined
            : typeof body.details === "string"
              ? body.details
              : current.details,
        externalObject: nextRef.object,
        externalRef: nextRef,
        approvalClass,
        configuredApprovalsRequired,
        approvalsRequired: configuredApprovalsRequired ?? (approvalClass === "privileged" ? 2 : 1),
        termPolicy,
        defaultTermDays,
        maxTermDays,
        term:
          termPolicy === "perpetual"
            ? { perpetual: true }
            : termPolicy === "fixed"
              ? { perpetual: false, defaultDays: defaultTermDays, maxDays: maxTermDays }
              : approvalClass === "privileged"
                ? { perpetual: false, defaultDays: 30, maxDays: 90 }
                : { perpetual: true, defaultDays: 90, maxDays: 180 },
        isRequestable:
          typeof body.isRequestable === "boolean" ? body.isRequestable : current.isRequestable,
        draft: false,
        managedBy,
        reconcileMode,
        effectiveMode: computeEffectiveMode(reconcileMode, current.ceiling),
        applyState: refChanged && isKeycloak ? "pending" : current.applyState,
        lastApplyError: refChanged && isKeycloak ? undefined : current.lastApplyError,
        revision: current.revision + 1,
      };

      if (updated.applyState === "pending") {
        pendingApplyPolls.set(id, { count: 0, lastAt: Date.now() });
      }
      entitlements = entitlements.map((e) => (e.id === id ? updated : e));
      return HttpResponse.json(updated);
    }),

    http.post("*/api/admin/entitlements/:id/retire", async ({ params, request }) => {
      if (getMockScenario() !== "default") return undefined;
      const id = Number(params.id);
      const current = entitlements.find((e) => e.id === id);
      if (!current) {
        return HttpResponse.json({ code: "not_found", message: "Not found" }, { status: 404 });
      }
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      if (body.revision !== current.revision) {
        return HttpResponse.json(
          { code: "conflict", message: "Stale revision", details: { reason: "stale_revision" } },
          { status: 409 },
        );
      }
      const cancelledItems = current.pendingItemsCount ?? 0;
      const updated: AdminEntitlementDetail = {
        ...current,
        retired: true,
        retiredAt: new Date().toISOString(),
        isRequestable: false,
        pendingItemsCount: 0,
        revision: current.revision + 1,
      };
      entitlements = entitlements.map((e) => (e.id === id ? updated : e));
      return HttpResponse.json({ ...updated, cancelledItems });
    }),

    http.post("*/api/admin/entitlements/:id/restore", async ({ params, request }) => {
      if (getMockScenario() !== "default") return undefined;
      const id = Number(params.id);
      const current = entitlements.find((e) => e.id === id);
      if (!current) {
        return HttpResponse.json({ code: "not_found", message: "Not found" }, { status: 404 });
      }
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      if (body.revision !== current.revision) {
        return HttpResponse.json(
          { code: "conflict", message: "Stale revision", details: { reason: "stale_revision" } },
          { status: 409 },
        );
      }
      const updated: AdminEntitlementDetail = {
        ...current,
        retired: false,
        retiredAt: undefined,
        revision: current.revision + 1,
      };
      entitlements = entitlements.map((e) => (e.id === id ? updated : e));
      return HttpResponse.json(updated);
    }),

    http.delete("*/api/admin/entitlements/:id", ({ params }) => {
      if (getMockScenario() !== "default") return undefined;
      const id = Number(params.id);
      const current = entitlements.find((e) => e.id === id);
      if (!current) {
        return HttpResponse.json({ code: "not_found", message: "Not found" }, { status: 404 });
      }
      if ((current.activeGrantsCount ?? 0) > 0 || (current.pendingItemsCount ?? 0) > 0) {
        return HttpResponse.json(
          {
            code: "conflict",
            message: "Resource has active grants or requests",
            details: { reason: "has_history" },
          },
          { status: 409 },
        );
      }
      entitlements = entitlements.filter((e) => e.id !== id);
      return HttpResponse.json({ deleted: true as const, id });
    }),

    http.post("*/api/admin/entitlements/:id/apply", ({ params }) => {
      if (getMockScenario() !== "default") return undefined;
      const id = Number(params.id);
      entitlements = entitlements.map((e) =>
        e.id === id ? { ...e, applyState: "pending", lastApplyError: undefined } : e,
      );
      const taskId = allocateTask("apply_entitlement", { entitlementId: id });
      return HttpResponse.json(createTaskAccepted({ taskId }), { status: 202 });
    }),

    http.put("*/api/admin/entitlements/:id/owners", async ({ params, request }) => {
      if (getMockScenario() !== "default") return undefined;
      const id = Number(params.id);
      const current = entitlements.find((e) => e.id === id);
      if (!current) {
        return HttpResponse.json({ code: "not_found", message: "Not found" }, { status: 404 });
      }
      const body = (await request.json().catch(() => ({}))) as { personIds?: number[] };
      const ids = Array.isArray(body.personIds) ? body.personIds : [];
      const idSet = new Set(ids);
      const inherited = current.owners.filter((o) => o.inherited);
      const inheritedMatchIds = new Set(
        inherited.flatMap((owner) => [owner.id, demoPersonId(owner.login, owner.id)]),
      );
      const inheritedOwners: OwnerPerson[] = inherited.map((owner) => {
        const pid = demoPersonId(owner.login, owner.id);
        return {
          id: owner.id,
          login: owner.login,
          fullName: owner.fullName,
          inherited: true,
          ...(idSet.has(pid) || idSet.has(owner.id) ? { direct: true } : {}),
        };
      });
      const custom: OwnerPerson[] = ids
        .filter((pid) => !inheritedMatchIds.has(pid))
        .map((pid) => {
          const person =
            import.meta.env.MODE === "demo"
              ? getMockPersonById(pid)
              : MOCK_PEOPLE.find((p) => p.id === pid);
          return {
            id: pid,
            login: person?.login ?? `person.${pid}`,
            fullName: person?.fullName ?? `Person ${pid}`,
            inherited: false,
          };
        });
      const owners = [...inheritedOwners, ...custom];
      entitlements = entitlements.map((e) => (e.id === id ? { ...e, owners } : e));
      return HttpResponse.json({ entitlementId: id, owners });
    }),

    ...createCatalogImportHandlers({
      getSystems: () => systems,
      getEntitlements: () => entitlements,
      setEntitlements: (next) => {
        entitlements = next;
      },
      allocateEntitlementId: () => {
        const id = nextEntitlementId;
        nextEntitlementId += 1;
        return id;
      },
    }),
  ];

  return {
    handlers: [
      http.all("*/api/*", async ({ request }) => {
        if (["GET", "HEAD", "OPTIONS"].includes(request.method)) return undefined;
        const response = await getResponse(handlers, request.clone());
        if (!response) return undefined;
        await recordMutation(request, response);
        return response;
      }),
      ...handlers,
    ],
    coverageHandlers: coverage.handlers,
    changeVersion: (system) => `${globalVersion}:${versions.get(system) ?? 0}`,
    recordMutation,
    getLeadsItemCount: () => entitlements.filter((item) => item.managedBy === "leads").length,
    getEntitlement(id: number) {
      advancePendingApply(id);
      const found = entitlements.find((e) => e.id === id);
      return found ? { ...found, covers: coverage.coversFor(id) } : undefined;
    },
    listEntitlements: () => entitlements,
    linkApplication,
    replaceApplication,
  };
}

const SSH_OBJECTS: readonly SnapshotObject[] = ["web-prod.deploy", "web-prod.audit"].map(
  (principal) => ({
    kind: "group",
    externalId: principal,
    name: principal,
    attrs: {},
    seenAt: MOCK_NOW,
  }),
);

const IMPORT_SNAPSHOT_GROUPS: Record<string, readonly SnapshotImportGroupDef[]> = {
  "ssh-prod": SSH_OBJECTS.map(({ externalId }) => ({
    path: externalId,
    name: externalId,
    roles: [],
    members: 0,
  })),
  keycloak: [
    {
      path: "/grafana/editor",
      name: "Grafana Editor",
      roles: ["grafana-editor", "grafana:editor"],
      members: 3,
      approvalClass: "standard",
      perpetual: false,
      defaultDays: 90,
    },
    {
      path: "/vpn/ops",
      name: "VPN Operations",
      roles: ["vpn-user"],
      members: 5,
      approvalClass: "privileged",
      perpetual: false,
      defaultDays: 30,
    },
    {
      path: "/billing/viewers",
      name: "Billing Viewers",
      roles: ["billing-viewer"],
      members: 4,
      approvalClass: "standard",
      perpetual: true,
    },
    {
      path: "/analytics/readers",
      name: "Analytics Readers",
      roles: ["analytics-read", "superset:viewer"],
      members: 7,
      approvalClass: "standard",
      perpetual: true,
    },
    {
      path: "/ci/deployers",
      name: "CI Deployers",
      roles: ["ci-deploy"],
      members: 3,
      approvalClass: "privileged",
      perpetual: false,
      defaultDays: 30,
    },
    {
      path: "/docs/editors",
      name: "Docs Editors",
      roles: ["docs-edit"],
      members: 6,
      approvalClass: "standard",
      perpetual: true,
    },
    {
      path: "/platform/owners",
      name: "Platform Owners",
      roles: ["platform-owner", "realm-admin"],
      members: 2,
      skipReason: "forbidden_role",
    },
    {
      path: "/realm/admins",
      name: "Realm Administrators",
      roles: ["realm-admin"],
      members: 2,
      excluded: true,
    },
  ],
  gitlab: gitLabImportSnapshotGroups,
  github: [
    {
      path: "org:engineering",
      name: "Engineering organization",
      roles: [],
      members: 9,
      accessLevels: ["member"],
      suggestedAccessLevel: "member",
      approvalClass: "standard",
      perpetual: true,
    },
    {
      path: "team:engineering/platform",
      name: "Platform team",
      roles: [],
      members: 5,
      accessLevels: ["member", "maintainer"],
      suggestedAccessLevel: "member",
      approvalClass: "standard",
      perpetual: false,
      defaultDays: 90,
    },
    {
      path: "team:engineering/docs",
      name: "Documentation team",
      roles: [],
      members: 0,
      accessLevels: ["member", "maintainer"],
      suggestedAccessLevel: null,
      approvalClass: "standard",
      perpetual: true,
    },
  ],
};

function slugFromGroupPath(path: string): string {
  return path
    .replace(/^(group|project|org|team):/, "")
    .replaceAll(/[^a-zA-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
}

function createCatalogImportHandlers(ctx: {
  getSystems: () => AdminSystemSummary[];
  getEntitlements: () => AdminEntitlementDetail[];
  setEntitlements: (next: AdminEntitlementDetail[]) => void;
  allocateEntitlementId: () => number;
}): HttpHandler[] {
  const importedEntitlementIds = new Set<number>();

  const getGroupMembersCount = (systemCode: string, externalObject: string): number => {
    const defs = IMPORT_SNAPSHOT_GROUPS[systemCode] ?? [];
    const found = defs.find((d) => d.path === externalObject);
    return found?.members ?? 4;
  };

  const buildOrphans = (entitlementIds: number[]): ImportMemberOrphan[] => {
    const list: ImportMemberOrphan[] = [];
    const current = ctx.getEntitlements();
    for (let idx = 0; idx < entitlementIds.length; idx += 1) {
      const ent = current.find((e) => e.id === entitlementIds[idx]);
      if (!ent || ent.system.code === "ssh-prod") continue;
      if (idx === 0) {
        list.push({
          entitlementId: ent.id,
          externalId: `ext-orphan-${ent.id}-1`,
          login: "dmitry.contractor",
          reason: "no_email",
        });
        if (ent.system.code === "gitlab") {
          list.push({
            entitlementId: ent.id,
            externalId: `ext-orphan-${ent.id}-3`,
            login: "maria.owner",
            reason: "level_not_allowed",
          });
        }
      } else if (idx === 1) {
        list.push({
          entitlementId: ent.id,
          externalId: `ext-orphan-${ent.id}-2`,
          login: "legacy.bot",
          reason: "disabled",
        });
      }
    }
    return list;
  };

  return [
    http.get("*/api/admin/catalog/import/preview", ({ request }) => {
      if (getMockScenario() !== "default") return undefined;
      const url = new URL(request.url);
      const systemCode = url.searchParams.get("system") ?? "keycloak";
      const sys = ctx.getSystems().find((s) => s.code === systemCode);
      if (sys?.snapshotMissing) {
        return HttpResponse.json({
          system: systemCode,
          snapshotAt: null,
          snapshotMissing: true,
          groups: [],
        });
      }
      const defs = IMPORT_SNAPSHOT_GROUPS[systemCode] ?? [];
      const current = ctx.getEntitlements();
      const groups: ImportGroupPreviewItem[] = defs.map((def) => {
        const exists = current.some(
          (e) => !e.retired && e.system.code === systemCode && e.externalObject === def.path,
        );
        const {
          excluded,
          approvalClass: _approvalClass,
          perpetual: _perpetual,
          defaultDays: _defaultDays,
          ...preview
        } = def;
        const state = excluded ? "excluded" : exists ? "exists" : "new";
        return {
          ...preview,
          state,
          ...(preview.recommended === undefined
            ? {}
            : { recommended: state === "new" && preview.recommended }),
        };
      });
      return HttpResponse.json({
        system: systemCode,
        snapshotAt: sys?.snapshotAt ?? MOCK_NOW,
        snapshotMissing: false,
        groups,
      });
    }),

    http.post("*/api/admin/catalog/import/apply", async ({ request }) => {
      if (getMockScenario() !== "default") return undefined;
      const body = (await request.json().catch(() => ({}))) as {
        system?: unknown;
        paths?: unknown;
        accessLevels?: unknown;
        maxAccessLevels?: unknown;
      };
      const systemCode = typeof body.system === "string" ? body.system : "keycloak";
      const paths = Array.isArray(body.paths)
        ? body.paths.filter((p): p is string => typeof p === "string")
        : [];
      const accessLevels =
        typeof body.accessLevels === "object" && body.accessLevels !== null
          ? (body.accessLevels as Record<string, unknown>)
          : {};
      const maxAccessLevels =
        typeof body.maxAccessLevels === "object" && body.maxAccessLevels !== null
          ? (body.maxAccessLevels as Record<string, unknown>)
          : {};
      const sys = ctx.getSystems().find((s) => s.code === systemCode) ?? ctx.getSystems()[0];
      const defs = IMPORT_SNAPSHOT_GROUPS[systemCode] ?? [];

      let current = ctx.getEntitlements();
      let created = 0;
      let skipped = 0;
      const disappeared: string[] = [];

      for (const path of paths) {
        const def = defs.find((d) => d.path === path);
        if (!def) {
          disappeared.push(path);
          continue;
        }
        const alreadyExists = current.some(
          (e) => !e.retired && e.system.code === systemCode && e.externalObject === path,
        );
        if (def.excluded || def.skipReason || alreadyExists) {
          skipped += 1;
          continue;
        }
        const baseSlug = slugFromGroupPath(path);
        let code = baseSlug;
        let suffix = 2;
        while (current.some((e) => e.system.code === systemCode && e.code === code)) {
          code = `${baseSlug}-${suffix}`;
          suffix += 1;
        }
        const approvalClass: ApprovalClass = def.approvalClass ?? "standard";
        const isPerpetual = def.perpetual ?? approvalClass === "standard";
        const defaultDays = isPerpetual ? undefined : (def.defaultDays ?? 30);
        const chosenLevel =
          typeof accessLevels[path] === "string"
            ? accessLevels[path]
            : (def.suggestedAccessLevel ?? undefined);
        const chosenMaxLevel =
          typeof maxAccessLevels[path] === "string" ? maxAccessLevels[path] : undefined;
        const isLevelSystem =
          sys?.type === "github" || sys?.type === "gitlab" || sys?.type === "kubernetes";
        const newDraft = createAdminEntitlementDetail({
          id: ctx.allocateEntitlementId(),
          system: sys
            ? { code: sys.code, name: sys.name, mark: sys.mark, iconAt: sys.iconAt }
            : createSystemSummaryRef(),
          code,
          name: def.name,
          description: `Imported group ${def.path}`,
          externalObject: def.path,
          externalRef:
            sys?.type === "ssh-ca"
              ? { object: def.path }
              : isLevelSystem
                ? {
                    object: def.path,
                    ...(chosenLevel ? { level: chosenLevel } : {}),
                    ...(chosenMaxLevel ? { maxLevel: chosenMaxLevel } : {}),
                  }
                : { object: def.path, realmRoles: def.roles, clientRoles: {} },
          owners: [],
          termPolicy: isPerpetual ? "perpetual" : "class",
          term: isPerpetual ? { perpetual: true } : { perpetual: false, defaultDays, maxDays: 90 },
          approvalClass,
          approvalsRequired: approvalClass === "privileged" ? 2 : 1,
          isRequestable: false,
          draft: true,
          reconcileMode: "off",
          effectiveMode: "off",
          ceiling: sys?.effectiveCeiling ?? "observe",
          applyState: "imported",
          revision: 1,
          retired: false,
          activeGrantsCount: 0,
          pendingItemsCount: 0,
        });
        current = [newDraft, ...current];
        created += 1;
      }

      ctx.setEntitlements(current);
      return HttpResponse.json({ created, skipped, disappeared });
    }),

    http.get("*/api/admin/catalog/import/members/preview", ({ request }) => {
      if (getMockScenario() !== "default") return undefined;
      const url = new URL(request.url);
      const rawIds = url.searchParams
        .getAll("entitlement")
        .flatMap((v) => v.split(","))
        .map((v) => Number(v.trim()))
        .filter((n) => Number.isInteger(n) && n > 0);
      const uniqueIds = [...new Set(rawIds)];
      const current = ctx.getEntitlements();
      const matched = uniqueIds
        .map((id) => current.find((e) => e.id === id))
        .filter((e): e is AdminEntitlementDetail => Boolean(e));

      const sysCode = matched[0]?.system.code ?? "keycloak";
      const sys = ctx.getSystems().find((s) => s.code === sysCode);
      if (sys?.snapshotMissing) {
        return HttpResponse.json({
          snapshotAt: null,
          snapshotMissing: true,
          grants: [],
          orphans: [],
          termRange: { perpetualCount: 0 },
        });
      }

      let perpetualCount = 0;
      let minDays: number | undefined;
      let maxDays: number | undefined;

      const grants = matched.map((ent) => {
        const baseCount = getGroupMembersCount(ent.system.code, ent.externalObject);
        const count = importedEntitlementIds.has(ent.id) ? 0 : baseCount;
        const perpetual = ent.term.perpetual;
        const defaultDays = perpetual ? undefined : (ent.term.defaultDays ?? 30);
        if (perpetual) {
          perpetualCount += 1;
        } else if (defaultDays !== undefined) {
          minDays = minDays === undefined ? defaultDays : Math.min(minDays, defaultDays);
          maxDays = maxDays === undefined ? defaultDays : Math.max(maxDays, defaultDays);
        }
        return {
          entitlementId: ent.id,
          entitlementName: ent.name,
          count,
          perpetual,
          ...(defaultDays !== undefined ? { defaultDays } : {}),
        };
      });

      const orphans = buildOrphans(matched.map((e) => e.id));
      const newPeople = grants.reduce((total, grant) => total + grant.count, 0);

      return HttpResponse.json({
        snapshotAt: sys?.snapshotAt ?? MOCK_NOW,
        snapshotMissing: false,
        grants,
        orphans,
        ...(newPeople > 0 ? { newPeople } : {}),
        termRange: {
          perpetualCount,
          ...(minDays !== undefined ? { minDays } : {}),
          ...(maxDays !== undefined ? { maxDays } : {}),
        },
      });
    }),

    http.post("*/api/admin/catalog/import/members/apply", async ({ request }) => {
      if (getMockScenario() !== "default") return undefined;
      const body = (await request.json().catch(() => ({}))) as { entitlementIds?: unknown };
      const entitlementIds = Array.isArray(body.entitlementIds)
        ? body.entitlementIds.filter((n): n is number => typeof n === "number" && n > 0)
        : [];
      let current = ctx.getEntitlements();
      let totalCreated = 0;
      let totalSkipped = 0;
      const emptyEntitlements: number[] = [];

      const byEntitlement = entitlementIds.map((id) => {
        const ent = current.find((e) => e.id === id);
        if (!ent) {
          emptyEntitlements.push(id);
          return { entitlementId: id, created: 0, skipped: 0 };
        }
        const baseCount = getGroupMembersCount(ent.system.code, ent.externalObject);
        const alreadyImported = importedEntitlementIds.has(id);
        const created = alreadyImported ? 0 : baseCount;
        const skipped = alreadyImported ? baseCount : 0;
        if (baseCount === 0) {
          emptyEntitlements.push(id);
        }
        importedEntitlementIds.add(id);
        totalCreated += created;
        totalSkipped += skipped;
        current = current.map((item) =>
          item.id === id
            ? {
                ...item,
                reconcileMode: item.reconcileMode === "off" ? "observe" : item.reconcileMode,
                effectiveMode:
                  item.reconcileMode === "off"
                    ? computeEffectiveMode("observe", item.ceiling)
                    : item.effectiveMode,
                activeGrantsCount: (item.activeGrantsCount ?? 0) + created,
              }
            : item,
        );
        return { entitlementId: id, created, skipped };
      });

      ctx.setEntitlements(current);
      const orphans = buildOrphans(entitlementIds);

      if (new URL(request.url).searchParams.get("format") === "csv") {
        const rows = [
          "entitlementId,created,skipped",
          ...byEntitlement.map((r) => `${r.entitlementId},${r.created},${r.skipped}`),
        ];
        return new HttpResponse(`${rows.join("\n")}\n`, {
          status: 200,
          headers: { "content-type": "text/csv; charset=utf-8" },
        });
      }

      return HttpResponse.json({
        created: totalCreated,
        skipped: totalSkipped,
        byEntitlement,
        orphans,
        emptyEntitlements,
      });
    }),
  ];
}

export function createCatalogAdminDevHandlers(): HttpHandler[] {
  return createCatalogAdminMock().handlers;
}
