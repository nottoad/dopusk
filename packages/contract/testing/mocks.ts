import { type HttpHandler, HttpResponse, http } from "msw";
import type {
  AdminBundle,
  BundleComponent,
  BundleGrant,
  CatalogBundle,
  CurrentApprovers,
  HierarchyResponse,
  Locale,
  OutboxStatus,
  PanelSystem,
  RejectionReason,
  RouteKey,
  SshCertificateResult,
  TimelineStep,
} from "../src/index";
import {
  DEFAULT_ROLE_LEVELS,
  localeSchema,
  NAMING_PATTERN_PRESETS,
  panelSystemTypeSchema,
  ROUTES,
  updateHierarchyBodySchema,
  updatePanelSystemBodySchema,
} from "../src/index";
import {
  createAdminAgentCredential,
  createAdminCatalogItem,
  createAdminEntitlementDetail,
  createAdminSettings,
  createAdminSettingsResponse,
  createAdminSystemSummary,
  createAdminUser,
  createAgentCredential,
  createApplicationDetail,
  createApplicationSummary,
  createApprovalsListResponse,
  createAuditEvent,
  createAuthProvidersResponse,
  createCatalogDetail,
  createCatalogItem,
  createConnectSignInMethodResponse,
  createCreateAgentCredentialResponse,
  createDecidedApprovalItem,
  createDeleteEntitlementResponse,
  createDriftAcceptResponse,
  createDriftItem,
  createEffectiveSettings,
  createEntitlementHolder,
  createEntitlementOwnersResponse,
  createErrorEnvelope,
  createExternalAccount,
  createGitLabSystemRef,
  createGrantsMineResponse,
  createImportGroupsApplyResponse,
  createImportGroupsPreviewResponse,
  createImportMembersApplyResponse,
  createImportMembersPreviewResponse,
  createItemDecisionResponse,
  createMeResponse,
  createMetricsReport,
  createOffboardingPlan,
  createOffboardRetryResponse,
  createOnboardingCheckResponse,
  createPanelSystem,
  createPeopleDuplicatesResponse,
  createPersonCard,
  createPersonDirectoryItem,
  createRecertificationCampaign,
  createRecertificationItem,
  createReconcileRun,
  createReconcileSummaryResponse,
  createRequestDetail,
  createRequestItemDetail,
  createRequestListItem,
  createRetireEntitlementResponse,
  createRevokeAgentCredentialResponse,
  createRevokeGrantResponse,
  createRevokeSessionsResponse,
  createSecondPersonSummary,
  createServiceIdentity,
  createSetupCompletion,
  createSetupState,
  createSignInMethod,
  createSignInMethodsResponse,
  createSignInMethodUnlinkResponse,
  createSnapshotObject,
  createSystemObjectsResponse,
  createSystemOwnersResponse,
  createSystemSummaryRef,
  createTaskAccepted,
  createTaskResponse,
  createUpdateAdminSettingsResponse,
  createUserSession,
  MOCK_APPLICATION_ID,
  MOCK_EXPIRES_AT,
  MOCK_NOW,
} from "./factories";

export type MockScenario =
  | "default"
  | "empty"
  | "error"
  | "forbidden"
  | "conflict"
  | "snapshotMissing";

export interface ContractMockOptions {
  baseUrl?: string;
  scenario?: MockScenario | (() => MockScenario);
  taskPollSequence?: readonly OutboxStatus[];
}

export interface ContractMockController {
  handlerMap: Record<RouteKey, HttpHandler>;
  handlers: HttpHandler[];
  getScenario: () => MockScenario;
  setScenario: (scenario: MockScenario) => void;
  resetTaskPolls: () => void;
}

const DEFAULT_TASK_POLL_SEQUENCE: readonly OutboxStatus[] = ["queued", "done"];
const SECOND_APPLICATION_ID = "00000000-0000-4000-8000-000000000082";
const CREATED_APPLICATION_ID = "00000000-0000-4000-8000-000000000083";
const SSH_CA_PUBLIC_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICPvTsncn4W5IrbtklgZR25SzHG5mOFy7Ldr9ahTNEp1";

// 1x1 transparent PNG bytes for systems.icon mock responses.
const PNG_1X1 = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

function joinBaseUrl(baseUrl: string | undefined, path: string): string {
  if (!baseUrl) return `*${path}`;
  const trimmed = baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl;
  return `${trimmed}${path}`;
}

function parsePositiveParam(raw: string | readonly string[] | undefined, fallback: number): number {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string") return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function parseStringParam(raw: string | readonly string[] | undefined, fallback: string): string {
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === "string" && value.length > 0 ? value : fallback;
}

function pickPanelFields(body: Record<string, unknown>): Partial<PanelSystem> {
  const record = (value: unknown): Record<string, unknown> | undefined =>
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  const refs = record(body.secretRefs);
  const credentialRefs: Record<string, string> = {};
  for (const [slot, name] of Object.entries(refs ?? {})) {
    if (typeof name === "string") credentialRefs[slot] = name;
  }
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const ceiling = body.reconcileCeiling;
  return {
    ...(typeof body.code === "string" ? { code: body.code } : {}),
    ...(name.length > 0 ? { name } : {}),
    ...(record(body.connection) ? { connection: record(body.connection) } : {}),
    ...(body.scope === null ? { scope: null } : {}),
    ...(record(body.scope) ? { scope: record(body.scope) } : {}),
    ...(Object.keys(credentialRefs).length > 0 ? { credentialRefs } : {}),
    ...(ceiling === "off" || ceiling === "observe" ? { reconcileCeiling: ceiling } : {}),
    ...(panelSystemTypeSchema.safeParse(body.type).success
      ? { type: panelSystemTypeSchema.parse(body.type) }
      : {}),
  };
}

async function readJsonRecord(request: Request): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = await request.json();
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore empty or non-JSON bodies in mock handlers.
  }
  return {};
}

const MOCK_BUNDLE_ID = 30;

function mockBundleComponents(): BundleComponent[] {
  return [
    {
      entitlement: {
        id: 10,
        code: "grafana-editor",
        name: "Grafana Editor",
        system: createSystemSummaryRef(),
      },
    },
    {
      entitlement: {
        id: 11,
        code: "platform-developers",
        name: "Platform developers",
        system: createGitLabSystemRef(),
      },
      level: "developer",
    },
  ];
}

function mockCatalogBundle(id = MOCK_BUNDLE_ID): CatalogBundle {
  return {
    id,
    code: "developer-onboarding",
    name: "Developer onboarding",
    description: "Access a new developer needs on the first day",
    components: mockBundleComponents(),
    term: { perpetual: false, defaultDays: 30, maxDays: 90 },
    componentsHeld: 1,
  };
}

function mockAdminBundle(id = MOCK_BUNDLE_ID): AdminBundle {
  const { componentsHeld: _held, ...bundle } = mockCatalogBundle(id);
  return {
    ...bundle,
    isRequestable: true,
    requestable: true,
    revision: 1,
    retired: false,
    createdAt: MOCK_NOW,
    activeGrantsCount: 3,
    pendingRequestsCount: 1,
  };
}

const MOCK_BUNDLE_REF = {
  id: MOCK_BUNDLE_ID,
  code: "developer-onboarding",
  name: "Developer onboarding",
};

function mockBundleGrant(id = 40): BundleGrant {
  return {
    id,
    bundle: MOCK_BUNDLE_REF,
    personId: 1,
    status: "active",
    validFrom: MOCK_NOW,
    expiresAt: MOCK_EXPIRES_AT,
    state: "active",
    components: mockBundleComponents().map((component, index) => ({
      ...component,
      grantId: 101 + index,
      grantStatus: "active" as const,
      state: "applied" as const,
    })),
    canExtend: true,
  };
}

function forbiddenReasonFor(routeKey: RouteKey): RejectionReason {
  switch (routeKey) {
    case "requestItems.decision":
      return "own_request";
    case "recertificationItems.decide":
      return "recertification_own_access";
    case "requests.cancel":
    case "requestItems.cancel":
      return "author_only";
    case "adminUsers.grantAdmin":
    case "adminUsers.revokeAdmin":
    case "adminUsers.ban":
    case "adminUsers.unban":
      return "own_role";
    case "drift.accept":
    case "drift.enforce":
    case "drift.enforceAccount":
    case "drift.removeAccountAccess":
    case "externalAccounts.link":
      return "own_account";
    case "adminPanelSystems.create":
    case "adminPanelSystems.update":
    case "adminPanelSystems.enable":
      return "panel_systems_disabled";
    case "me.createServiceIdentity":
      return "service_identities_disabled";
    default:
      return "visibility";
  }
}

function conflictReasonFor(routeKey: RouteKey): RejectionReason {
  switch (routeKey) {
    case "requestItems.decision":
      return "already_decided";
    case "recertificationItems.decide":
      return "item_not_pending";
    case "recertificationCampaigns.create":
      return "recertification_disabled";
    case "recertificationCampaigns.cancel":
      return "recertification_campaign_not_open";
    case "adminUsers.revokeAdmin":
    case "adminUsers.ban":
    case "people.offboard":
      return "last_admin";
    case "me.connectSignInMethod":
      return "sign_in_method_in_use";
    case "me.unlinkSignInMethod":
    case "people.unlinkSignInMethod":
      return "last_sign_in_method";
    case "adminPanelSystems.create":
      return "system_code_taken";
    case "adminPanelSystems.enable":
      return "panel_system_unchecked";
    case "adminServiceIdentities.setOwner":
      return "service_identity_has_sign_in";
    default:
      return "stale_revision";
  }
}

export function createContractMocks(options: ContractMockOptions = {}): ContractMockController {
  const baseUrl = options.baseUrl;
  let currentScenario: MockScenario =
    typeof options.scenario === "function" ? options.scenario() : (options.scenario ?? "default");
  const getScenario = (): MockScenario =>
    typeof options.scenario === "function" ? options.scenario() : currentScenario;

  const sequence =
    options.taskPollSequence && options.taskPollSequence.length > 0
      ? options.taskPollSequence
      : DEFAULT_TASK_POLL_SEQUENCE;

  const taskPolls = new Map<number, number>();
  const checkTaskIds = new Set<number>();
  const panelSystems = new Map<number, PanelSystem>([[41, createPanelSystem()]]);
  const panelCheckTasks = new Map<number, PanelSystem>();
  let nextPanelSystemId = 42;
  const sshTaskIds = new Set<number>();
  const vpnProfileTaskIds = new Set<number>();
  let nextTaskId = 901;
  let profileLocale: Locale = "en";
  let profileTheme: "light" | "dark" | "system" = "system";
  let hierarchy: HierarchyResponse = {
    levels: DEFAULT_ROLE_LEVELS.map((words) => [...words]),
    systems: createAdminSettingsResponse().config.systems.map(({ code, type }) => ({
      code,
      patterns: [],
      supportsNaming: ["keycloak", "google-workspace", "postgres"].includes(type),
    })),
    presets: [...NAMING_PATTERN_PRESETS],
    revision: 1,
  };

  const allocateTaskId = (): number => {
    const id = nextTaskId;
    nextTaskId += 1;
    taskPolls.set(id, 0);
    return id;
  };

  const resetTaskPolls = (): void => {
    taskPolls.clear();
    checkTaskIds.clear();
    panelCheckTasks.clear();
    sshTaskIds.clear();
    vpnProfileTaskIds.clear();
    nextTaskId = 901;
  };

  const maybeScenarioError = (routeKey: RouteKey): Response | null => {
    const scenario = getScenario();
    if (scenario === "error") {
      return HttpResponse.json(createErrorEnvelope("internal"), { status: 500 });
    }
    if (scenario === "forbidden") {
      return HttpResponse.json(createErrorEnvelope("forbidden", {}, forbiddenReasonFor(routeKey)), {
        status: 403,
      });
    }
    if (scenario === "conflict") {
      return HttpResponse.json(createErrorEnvelope("conflict", {}, conflictReasonFor(routeKey)), {
        status: 409,
      });
    }
    return null;
  };

  const url = (key: RouteKey): string => joinBaseUrl(baseUrl, ROUTES[key].path);

  const handlerMap = {
    "probes.healthz": http.get(url("probes.healthz"), () => {
      return HttpResponse.json({ status: "ok" as const });
    }),

    "probes.readyz": http.get(url("probes.readyz"), () => {
      if (getScenario() === "error") {
        return HttpResponse.json({ status: "not_ready" as const }, { status: 503 });
      }
      return HttpResponse.json({ status: "ready" as const });
    }),

    "auth.providers": http.get(url("auth.providers"), () => {
      const err = maybeScenarioError("auth.providers");
      return err ?? HttpResponse.json(createAuthProvidersResponse());
    }),

    "auth.redeemLoginLink": http.post(url("auth.redeemLoginLink"), () => {
      const err = maybeScenarioError("auth.redeemLoginLink");
      return err ?? HttpResponse.json({ ok: true as const });
    }),

    "auth.handler": http.all(url("auth.handler"), () => {
      const err = maybeScenarioError("auth.handler");
      if (err) return err;
      return HttpResponse.json({ ok: true });
    }),

    "me.get": http.get(url("me.get"), () => {
      const err = maybeScenarioError("me.get");
      if (err) return err;
      return HttpResponse.json(createMeResponse({ locale: profileLocale, theme: profileTheme }));
    }),

    "me.update": http.patch(url("me.update"), async ({ request }) => {
      const err = maybeScenarioError("me.update");
      if (err) return err;
      const body = await readJsonRecord(request);
      const locale = localeSchema.safeParse(body.locale);
      if (locale.success) profileLocale = locale.data;
      if (body.theme === "light" || body.theme === "dark" || body.theme === "system")
        profileTheme = body.theme;
      return HttpResponse.json(createMeResponse({ locale: profileLocale, theme: profileTheme }));
    }),

    "me.sessions": http.get(url("me.sessions"), () => {
      const err = maybeScenarioError("me.sessions");
      if (err) return err;
      return HttpResponse.json({
        items: getScenario() === "empty" ? [] : [{ ...createUserSession(), current: true }],
      });
    }),
    "me.revokeSession": http.post(url("me.revokeSession"), () => {
      const err = maybeScenarioError("me.revokeSession");
      return err ?? HttpResponse.json(createRevokeSessionsResponse());
    }),
    "me.revokeOtherSessions": http.post(url("me.revokeOtherSessions"), () => {
      const err = maybeScenarioError("me.revokeOtherSessions");
      return err ?? HttpResponse.json(createRevokeSessionsResponse());
    }),
    "me.signInMethods": http.get(url("me.signInMethods"), () => {
      const err = maybeScenarioError("me.signInMethods");
      if (err) return err;
      return HttpResponse.json(
        createSignInMethodsResponse(getScenario() === "empty" ? { items: [] } : {}),
      );
    }),
    "me.connectSignInMethod": http.post(url("me.connectSignInMethod"), () => {
      const err = maybeScenarioError("me.connectSignInMethod");
      return err ?? HttpResponse.json(createConnectSignInMethodResponse());
    }),
    "me.unlinkSignInMethod": http.delete(url("me.unlinkSignInMethod"), ({ params }) => {
      const err = maybeScenarioError("me.unlinkSignInMethod");
      if (err) return err;
      return HttpResponse.json(
        createSignInMethodUnlinkResponse({ id: parseStringParam(params.id, "account-1") }),
      );
    }),
    "me.agentCredentials": http.get(url("me.agentCredentials"), () => {
      const err = maybeScenarioError("me.agentCredentials");
      if (err) return err;
      return HttpResponse.json({
        items: getScenario() === "empty" ? [] : [createAgentCredential()],
      });
    }),
    "me.createAgentCredential": http.post(url("me.createAgentCredential"), () => {
      const err = maybeScenarioError("me.createAgentCredential");
      return err ?? HttpResponse.json(createCreateAgentCredentialResponse(), { status: 201 });
    }),
    "me.revokeAgentCredential": http.delete(url("me.revokeAgentCredential"), () => {
      const err = maybeScenarioError("me.revokeAgentCredential");
      return err ?? HttpResponse.json(createRevokeAgentCredentialResponse());
    }),
    "me.serviceIdentities": http.get(url("me.serviceIdentities"), () => {
      const err = maybeScenarioError("me.serviceIdentities");
      if (err) return err;
      return HttpResponse.json({
        items: getScenario() === "empty" ? [] : [createServiceIdentity()],
      });
    }),
    "me.createServiceIdentity": http.post(url("me.createServiceIdentity"), async ({ request }) => {
      const err = maybeScenarioError("me.createServiceIdentity");
      if (err) return err;
      const body = await readJsonRecord(request);
      return HttpResponse.json(
        createServiceIdentity({
          ...(typeof body.login === "string" ? { login: body.login } : {}),
          ...(typeof body.fullName === "string" ? { fullName: body.fullName } : {}),
          ...(typeof body.purpose === "string" ? { purpose: body.purpose } : {}),
        }),
        { status: 201 },
      );
    }),
    "me.retireServiceIdentity": http.post(url("me.retireServiceIdentity"), () => {
      const err = maybeScenarioError("me.retireServiceIdentity");
      if (err) return err;
      return HttpResponse.json(
        createRequestDetail({ kind: "offboarding", status: "in_progress", items: [] }),
        { status: 201 },
      );
    }),

    "tasks.get": http.get(url("tasks.get"), ({ params }) => {
      const err = maybeScenarioError("tasks.get");
      if (err) return err;
      const id = parsePositiveParam(params.id, 901);
      const pollIndex = taskPolls.get(id) ?? 0;
      const status = sequence[Math.min(pollIndex, sequence.length - 1)] ?? "done";
      taskPolls.set(id, pollIndex + 1);
      if (sshTaskIds.has(id)) {
        const result = {
          serial: String(id),
          certificate: "Mock SSH certificate",
          validAfter: MOCK_NOW,
          validBefore: "2026-11-27T20:40:00Z",
          principals: ["lab.deploy"],
        } satisfies SshCertificateResult;
        return HttpResponse.json(
          createTaskResponse({
            id,
            status,
            operation: "issue_ssh_certificate",
            ...(status === "done" ? { result } : {}),
          }),
        );
      }
      return HttpResponse.json(
        createTaskResponse({
          id,
          status,
          ...(checkTaskIds.has(id) ? { operation: "check_connection" } : {}),
          ...(panelCheckTasks.has(id)
            ? {
                operation: "check_connection",
                ...(status === "done"
                  ? {
                      result: {
                        ok: true,
                        reachable: true,
                        missingPermissions: [],
                        warnings: [],
                        checkedAt: MOCK_NOW,
                        secrets: Object.fromEntries(
                          Object.keys(panelCheckTasks.get(id)?.credentialRefs ?? {}).map((slot) => [
                            slot,
                            "found",
                          ]),
                        ),
                      },
                    }
                  : {}),
              }
            : {}),
          ...(vpnProfileTaskIds.has(id)
            ? {
                operation: "issue_vpn_profile",
                ...(status === "done" ? { result: { deviceId: String(id) } } : {}),
              }
            : {}),
        }),
      );
    }),

    "ssh.create": http.post(url("ssh.create"), () => {
      const err = maybeScenarioError("ssh.create");
      if (err) return err;
      const taskId = allocateTaskId();
      sshTaskIds.add(taskId);
      return HttpResponse.json(createTaskAccepted({ taskId }), { status: 202 });
    }),

    "ssh.list": http.get(url("ssh.list"), () => {
      const err = maybeScenarioError("ssh.list");
      return err ?? HttpResponse.json({ items: [], nextCursor: null });
    }),

    "catalog.list": http.get(url("catalog.list"), ({ request }) => {
      const err = maybeScenarioError("catalog.list");
      if (err) return err;
      if (getScenario() === "empty") {
        return HttpResponse.json({ items: [], nextCursor: null });
      }
      const search = new URL(request.url).searchParams;
      const systemFilter = search.get("system");
      const queryFilter = search.get("q")?.toLowerCase();
      const items = [
        createCatalogItem(),
        createCatalogItem({
          id: 11,
          system: createGitLabSystemRef(),
          code: "gitlab-core",
          name: "Core Repository",
          description: "Maintainer access to core repository",
          approvalClass: "privileged",
          approvalsRequired: 2,
          holdersCount: 4,
        }),
      ].filter((item) => {
        if (systemFilter && item.system.code !== systemFilter) return false;
        if (
          queryFilter &&
          !item.name.toLowerCase().includes(queryFilter) &&
          !item.code.toLowerCase().includes(queryFilter)
        ) {
          return false;
        }
        return true;
      });
      return HttpResponse.json({ items, nextCursor: null });
    }),

    "catalog.tags": http.get(
      url("catalog.tags"),
      () => maybeScenarioError("catalog.tags") ?? HttpResponse.json({ items: [] }),
    ),

    "catalog.applications": http.get(url("catalog.applications"), () => {
      const err = maybeScenarioError("catalog.applications");
      if (err) return err;
      return HttpResponse.json({
        items:
          getScenario() === "empty"
            ? []
            : [{ ...createApplicationSummary(), systemCodes: ["keycloak"] }],
      });
    }),

    "catalogBundles.list": http.get(url("catalogBundles.list"), () => {
      const err = maybeScenarioError("catalogBundles.list");
      if (err) return err;
      return HttpResponse.json({ items: getScenario() === "empty" ? [] : [mockCatalogBundle()] });
    }),

    "catalogBundles.get": http.get(url("catalogBundles.get"), ({ params }) => {
      const err = maybeScenarioError("catalogBundles.get");
      if (err) return err;
      return HttpResponse.json({
        ...mockCatalogBundle(parsePositiveParam(params.id, MOCK_BUNDLE_ID)),
        details: "Request it when a developer joins the platform team.",
      });
    }),

    "catalog.get": http.get(url("catalog.get"), ({ params }) => {
      const err = maybeScenarioError("catalog.get");
      if (err) return err;
      const id = parsePositiveParam(params.id, 10);
      return HttpResponse.json(createCatalogDetail({ id }));
    }),

    "entitlements.holders": http.get(url("entitlements.holders"), () => {
      const err = maybeScenarioError("entitlements.holders");
      if (err) return err;
      if (getScenario() === "empty") {
        return HttpResponse.json({ items: [], nextCursor: null });
      }
      return HttpResponse.json({
        items: [createEntitlementHolder()],
        nextCursor: null,
      });
    }),

    "adminCatalog.list": http.get(url("adminCatalog.list"), () => {
      const err = maybeScenarioError("adminCatalog.list");
      if (err) return err;
      if (getScenario() === "empty") {
        return HttpResponse.json({ items: [], nextCursor: null });
      }
      return HttpResponse.json({
        items: [createAdminCatalogItem()],
        nextCursor: null,
      });
    }),

    "adminCatalog.tags": http.get(
      url("adminCatalog.tags"),
      () => maybeScenarioError("adminCatalog.tags") ?? HttpResponse.json({ items: [] }),
    ),

    "adminEntitlements.get": http.get(url("adminEntitlements.get"), ({ params }) => {
      const err = maybeScenarioError("adminEntitlements.get");
      if (err) return err;
      const id = parsePositiveParam(params.id, 10);
      return HttpResponse.json(createAdminEntitlementDetail({ id }));
    }),

    "adminEntitlements.create": http.post(url("adminEntitlements.create"), async ({ request }) => {
      const err = maybeScenarioError("adminEntitlements.create");
      if (err) return err;
      const body = await readJsonRecord(request);
      const code = typeof body.code === "string" && body.code.length > 0 ? body.code : "dev-group";
      const name = typeof body.name === "string" && body.name.length > 0 ? body.name : "Dev Group";
      return HttpResponse.json(createAdminEntitlementDetail({ code, name }), { status: 201 });
    }),

    "adminEntitlements.update": http.patch(
      url("adminEntitlements.update"),
      async ({ params, request }) => {
        const err = maybeScenarioError("adminEntitlements.update");
        if (err) return err;
        const id = parsePositiveParam(params.id, 10);
        const body = await readJsonRecord(request);
        const revision =
          typeof body.revision === "number" && Number.isInteger(body.revision)
            ? body.revision + 1
            : 2;
        const name = typeof body.name === "string" ? body.name : undefined;
        return HttpResponse.json(
          createAdminEntitlementDetail({
            id,
            revision,
            ...(name ? { name } : {}),
          }),
        );
      },
    ),

    "adminEntitlements.retire": http.post(url("adminEntitlements.retire"), ({ params }) => {
      const err = maybeScenarioError("adminEntitlements.retire");
      if (err) return err;
      const id = parsePositiveParam(params.id, 10);
      return HttpResponse.json(createRetireEntitlementResponse({ id }));
    }),

    "adminEntitlements.restore": http.post(url("adminEntitlements.restore"), ({ params }) => {
      const err = maybeScenarioError("adminEntitlements.restore");
      if (err) return err;
      const id = parsePositiveParam(params.id, 10);
      return HttpResponse.json(
        createAdminEntitlementDetail({ id, retired: false, retiredAt: undefined }),
      );
    }),

    "adminEntitlements.delete": http.delete(url("adminEntitlements.delete"), ({ params }) => {
      const err = maybeScenarioError("adminEntitlements.delete");
      if (err) return err;
      const id = parsePositiveParam(params.id, 10);
      return HttpResponse.json(createDeleteEntitlementResponse({ id }));
    }),

    "adminEntitlements.apply": http.post(url("adminEntitlements.apply"), () => {
      const err = maybeScenarioError("adminEntitlements.apply");
      if (err) return err;
      return HttpResponse.json(createTaskAccepted({ taskId: allocateTaskId() }), { status: 202 });
    }),

    "adminEntitlements.setOwners": http.put(url("adminEntitlements.setOwners"), ({ params }) => {
      const err = maybeScenarioError("adminEntitlements.setOwners");
      if (err) return err;
      const entitlementId = parsePositiveParam(params.id, 10);
      return HttpResponse.json(createEntitlementOwnersResponse({ entitlementId }));
    }),

    "adminEntitlements.setCovers": http.put(url("adminEntitlements.setCovers"), ({ params }) => {
      const err = maybeScenarioError("adminEntitlements.setCovers");
      if (err) return err;
      const entitlementId = parsePositiveParam(params.id, 10);
      return HttpResponse.json({
        entitlementId,
        covers: { includes: [], includedIn: [], removed: [] },
      });
    }),

    "applications.list": http.get(url("applications.list"), ({ request }) => {
      const err = maybeScenarioError("applications.list");
      if (err) return err;
      if (getScenario() === "empty") {
        return HttpResponse.json({ items: [], nextCursor: null });
      }
      const queryFilter = new URL(request.url).searchParams.get("q")?.toLowerCase();
      const items = [
        createApplicationDetail(),
        createApplicationDetail({
          id: SECOND_APPLICATION_ID,
          slug: "billing",
          name: "Billing",
          description: undefined,
          entitlementsCount: 0,
        }),
      ].filter(
        (item) =>
          !queryFilter ||
          [item.name, item.slug, item.description ?? ""].some((field) =>
            field.toLowerCase().includes(queryFilter),
          ),
      );
      return HttpResponse.json({ items, nextCursor: null });
    }),

    "applications.match": http.get(url("applications.match"), ({ request }) => {
      const err = maybeScenarioError("applications.match");
      if (err) return err;
      const params = new URL(request.url).searchParams;
      const known = [params.get("name") ?? "", params.get("path") ?? ""].some((value) =>
        value.toLowerCase().includes("grafana"),
      );
      return HttpResponse.json({
        application: known && getScenario() !== "empty" ? createApplicationSummary() : null,
      });
    }),

    "applications.create": http.post(url("applications.create"), async ({ request }) => {
      const err = maybeScenarioError("applications.create");
      if (err) return err;
      const body = await readJsonRecord(request);
      const name = typeof body.name === "string" && body.name.length > 0 ? body.name : "Grafana";
      return HttpResponse.json(
        createApplicationDetail({
          id: CREATED_APPLICATION_ID,
          slug: typeof body.slug === "string" && body.slug.length > 0 ? body.slug : "grafana",
          name,
          mark: typeof body.mark === "string" ? body.mark : null,
          description: typeof body.description === "string" ? body.description : undefined,
          entitlementsCount: 0,
        }),
        { status: 201 },
      );
    }),

    "applications.get": http.get(url("applications.get"), ({ params }) => {
      const err = maybeScenarioError("applications.get");
      if (err) return err;
      const id = parseStringParam(params.id, MOCK_APPLICATION_ID);
      if (id !== MOCK_APPLICATION_ID && id !== SECOND_APPLICATION_ID) {
        return HttpResponse.json(createErrorEnvelope("not_found"), { status: 404 });
      }
      return HttpResponse.json(
        id === SECOND_APPLICATION_ID
          ? createApplicationDetail({
              id,
              slug: "billing",
              name: "Billing",
              description: undefined,
              entitlementsCount: 0,
            })
          : createApplicationDetail(),
      );
    }),

    "applications.update": http.patch(url("applications.update"), async ({ params, request }) => {
      const err = maybeScenarioError("applications.update");
      if (err) return err;
      const id = parseStringParam(params.id, MOCK_APPLICATION_ID);
      if (id !== MOCK_APPLICATION_ID && id !== SECOND_APPLICATION_ID) {
        return HttpResponse.json(createErrorEnvelope("not_found"), { status: 404 });
      }
      const body = await readJsonRecord(request);
      return HttpResponse.json(
        createApplicationDetail({
          id,
          ...(typeof body.slug === "string" ? { slug: body.slug } : {}),
          ...(typeof body.name === "string" ? { name: body.name } : {}),
          ...(typeof body.mark === "string"
            ? { mark: body.mark }
            : body.mark === null
              ? { mark: null }
              : {}),
          ...(typeof body.description === "string"
            ? { description: body.description }
            : body.description === null
              ? { description: undefined }
              : {}),
        }),
      );
    }),

    "applications.assign": http.post(url("applications.assign"), async ({ request }) => {
      const err = maybeScenarioError("applications.assign");
      if (err) return err;
      const body = await readJsonRecord(request);
      const entitlementIds = Array.isArray(body.entitlementIds)
        ? body.entitlementIds.filter((id): id is number => typeof id === "number")
        : [];
      return HttpResponse.json({
        entitlementIds,
        applicationId: typeof body.applicationId === "string" ? body.applicationId : null,
        changed: entitlementIds.length,
      });
    }),

    "adminEntitlements.setApplication": http.put(
      url("adminEntitlements.setApplication"),
      async ({ params, request }) => {
        const err = maybeScenarioError("adminEntitlements.setApplication");
        if (err) return err;
        const entitlementId = parsePositiveParam(params.id, 10);
        const body = await readJsonRecord(request);
        return HttpResponse.json({
          entitlementIds: [entitlementId],
          applicationId: typeof body.applicationId === "string" ? body.applicationId : null,
          changed: 1,
        });
      },
    ),

    "applications.delete": http.delete(url("applications.delete"), ({ params }) => {
      const err = maybeScenarioError("applications.delete");
      if (err) return err;
      const id = parseStringParam(params.id, SECOND_APPLICATION_ID);
      return HttpResponse.json({
        deleted: true as const,
        id,
        detachedEntitlements: id === MOCK_APPLICATION_ID ? 2 : 0,
      });
    }),

    "adminBundles.list": http.get(url("adminBundles.list"), () => {
      const err = maybeScenarioError("adminBundles.list");
      if (err) return err;
      return HttpResponse.json({ items: getScenario() === "empty" ? [] : [mockAdminBundle()] });
    }),

    "adminBundles.get": http.get(url("adminBundles.get"), ({ params }) => {
      const err = maybeScenarioError("adminBundles.get");
      if (err) return err;
      return HttpResponse.json(mockAdminBundle(parsePositiveParam(params.id, MOCK_BUNDLE_ID)));
    }),

    "adminBundles.create": http.post(url("adminBundles.create"), async ({ request }) => {
      const err = maybeScenarioError("adminBundles.create");
      if (err) return err;
      const body = await readJsonRecord(request);
      return HttpResponse.json(
        {
          ...mockAdminBundle(MOCK_BUNDLE_ID + 1),
          ...(typeof body.code === "string" ? { code: body.code } : {}),
          ...(typeof body.name === "string" ? { name: body.name } : {}),
          activeGrantsCount: 0,
          pendingRequestsCount: 0,
        },
        { status: 201 },
      );
    }),

    "adminBundles.update": http.patch(url("adminBundles.update"), async ({ params, request }) => {
      const err = maybeScenarioError("adminBundles.update");
      if (err) return err;
      const body = await readJsonRecord(request);
      return HttpResponse.json({
        ...mockAdminBundle(parsePositiveParam(params.id, MOCK_BUNDLE_ID)),
        ...(typeof body.name === "string" ? { name: body.name } : {}),
        revision: 2,
      });
    }),

    "adminBundles.retire": http.post(url("adminBundles.retire"), ({ params }) => {
      const err = maybeScenarioError("adminBundles.retire");
      if (err) return err;
      return HttpResponse.json({
        ...mockAdminBundle(parsePositiveParam(params.id, MOCK_BUNDLE_ID)),
        requestable: false,
        retired: true,
        retiredAt: MOCK_NOW,
        revision: 2,
        pendingRequestsCount: 0,
        cancelledItems: 2,
      });
    }),

    "adminBundles.restore": http.post(url("adminBundles.restore"), ({ params }) => {
      const err = maybeScenarioError("adminBundles.restore");
      if (err) return err;
      return HttpResponse.json({
        ...mockAdminBundle(parsePositiveParam(params.id, MOCK_BUNDLE_ID)),
        revision: 3,
      });
    }),

    "adminBundles.delete": http.delete(url("adminBundles.delete"), ({ params }) => {
      const err = maybeScenarioError("adminBundles.delete");
      if (err) return err;
      return HttpResponse.json({
        deleted: true as const,
        id: parsePositiveParam(params.id, MOCK_BUNDLE_ID),
      });
    }),

    "adminSystems.setOwners": http.put(url("adminSystems.setOwners"), ({ params }) => {
      const err = maybeScenarioError("adminSystems.setOwners");
      if (err) return err;
      const systemCode = parseStringParam(params.code, "keycloak");
      return HttpResponse.json(createSystemOwnersResponse({ systemCode }));
    }),

    "systems.list": http.get(url("systems.list"), () => {
      const err = maybeScenarioError("systems.list");
      if (err) return err;
      if (getScenario() === "empty") {
        return HttpResponse.json({ items: [] });
      }
      return HttpResponse.json({
        items: [
          { ...createSystemSummaryRef(), type: "keycloak" },
          { ...createGitLabSystemRef(), type: "gitlab" },
        ],
      });
    }),

    "systems.icon": http.get(url("systems.icon"), () => {
      const err = maybeScenarioError("systems.icon");
      if (err) return err;
      return new HttpResponse(PNG_1X1, {
        status: 200,
        headers: {
          "content-type": "image/png",
          "x-content-type-options": "nosniff",
          "cache-control": "private, max-age=86400",
          etag: '"2026-11-27T12:00:00Z"',
        },
      });
    }),

    "systems.sshCa": http.get(url("systems.sshCa"), ({ params }) => {
      const err = maybeScenarioError("systems.sshCa");
      if (err) return err;
      if (params.code !== "ssh-lab") {
        return HttpResponse.json(createErrorEnvelope("not_found"), { status: 404 });
      }
      return HttpResponse.json({ caPublicKey: SSH_CA_PUBLIC_KEY, additionalTrustedKeys: [] });
    }),

    "requests.create": http.post(url("requests.create"), async ({ request }) => {
      const err = maybeScenarioError("requests.create");
      if (err) return err;
      const body = await readJsonRecord(request);
      const justification =
        typeof body.justification === "string"
          ? body.justification
          : "Need access for project delivery";
      return HttpResponse.json(createRequestDetail({ justification }), { status: 201 });
    }),

    "bundleRequests.create": http.post(url("bundleRequests.create"), async ({ request }) => {
      const err = maybeScenarioError("bundleRequests.create");
      if (err) return err;
      const body = await readJsonRecord(request);
      return HttpResponse.json(
        createRequestDetail({
          bundle: MOCK_BUNDLE_REF,
          ...(typeof body.justification === "string" ? { justification: body.justification } : {}),
        }),
        { status: 201 },
      );
    }),

    "requests.list": http.get(url("requests.list"), () => {
      const err = maybeScenarioError("requests.list");
      if (err) return err;
      if (getScenario() === "empty") {
        return HttpResponse.json({ items: [], nextCursor: null });
      }
      return HttpResponse.json({
        items: [
          createRequestListItem({
            status: "in_progress",
            itemsCount: 4,
            grantedCount: 1,
            systems: [createSystemSummaryRef(), createGitLabSystemRef()],
            systemsCount: 2,
          }),
        ],
        nextCursor: null,
      });
    }),

    "requests.get": http.get(url("requests.get"), ({ params }) => {
      const err = maybeScenarioError("requests.get");
      if (err) return err;
      const id = parsePositiveParam(params.id, 214);
      const request = createRequestDetail({ id, status: "in_progress", canCancel: false });
      const actor = createSecondPersonSummary();
      const escalation = "no_other_owner";
      const approvers: CurrentApprovers = {
        kind: "admins",
        people: [actor],
        escalationReason: escalation,
        escalation,
      };
      const submitted: TimelineStep = {
        stage: "submitted",
        at: request.createdAt,
        actor: request.author,
      };
      const approval = {
        step: 1 as const,
        approver: actor,
        decidedAt: MOCK_NOW,
        decision: "approved" as const,
      };
      const approved: TimelineStep = {
        stage: "approved",
        step: approval.step,
        at: approval.decidedAt,
        actor: approval.approver,
        role: "admin",
        escalation,
      };
      const pending = createRequestItemDetail({
        currentApprovers: approvers,
        canCancel: false,
        timeline: [submitted, { stage: "awaiting_approval", step: 1, stepsTotal: 1, approvers }],
      });
      const decided = createRequestItemDetail({
        currentStep: undefined,
        currentApprovers: undefined,
        canCancel: false,
        canDecide: false,
        decisions: [approval],
      });
      const gitLabItem = { ...decided.entitlement, system: createGitLabSystemRef() };
      return HttpResponse.json({
        ...request,
        items: [
          pending,
          {
            ...decided,
            id: 502,
            entitlement: { ...gitLabItem, id: 11, code: "reader", name: "Reader" },
            status: "provisioned",
            timeline: [
              submitted,
              approved,
              { stage: "provisioning", at: MOCK_NOW, attempts: 1 },
              { stage: "provisioned", at: MOCK_NOW, outcome: "already" },
            ],
          },
          {
            ...decided,
            id: 503,
            entitlement: { ...gitLabItem, id: 12, code: "editor", name: "Editor" },
            status: "failed",
            timeline: [
              submitted,
              approved,
              { stage: "provisioning", at: MOCK_NOW, attempts: 2 },
              { stage: "failed", at: MOCK_NOW, attempts: 2, reason: "group_missing" },
            ],
          },
          {
            ...decided,
            id: 504,
            entitlement: { ...gitLabItem, id: 13, code: "reporter", name: "Reporter" },
            status: "approved",
            timeline: [
              submitted,
              approved,
              { stage: "provisioning", at: MOCK_NOW, attempts: 2, reason: "account_missing" },
            ],
          },
        ],
      });
    }),

    "requests.offboardingRetry": http.post(url("requests.offboardingRetry"), () => {
      const err = maybeScenarioError("requests.offboardingRetry");
      if (err) return err;
      return HttpResponse.json(createOffboardRetryResponse({ tasks: [allocateTaskId()] }), {
        status: 202,
      });
    }),

    "requests.archive": http.post(url("requests.archive"), ({ params }) => {
      const err = maybeScenarioError("requests.archive");
      if (err) return err;
      return HttpResponse.json(
        createRequestDetail({
          id: parsePositiveParam(params.id, 214),
          status: "failed",
          canCancel: false,
          canArchive: false,
          archivedAt: "2026-11-27T12:30:00Z",
        }),
      );
    }),

    "requests.cancel": http.post(url("requests.cancel"), ({ params }) => {
      const err = maybeScenarioError("requests.cancel");
      if (err) return err;
      const id = parsePositiveParam(params.id, 214);
      return HttpResponse.json(
        createRequestDetail({
          id,
          status: "cancelled",
          canCancel: false,
          items: [
            createRequestItemDetail({
              status: "cancelled",
              cancelReason: "author_cancelled",
              canCancel: false,
              canDecide: false,
            }),
          ],
        }),
      );
    }),

    "requestItems.cancel": http.post(url("requestItems.cancel"), ({ params }) => {
      const err = maybeScenarioError("requestItems.cancel");
      if (err) return err;
      const id = parsePositiveParam(params.id, 501);
      return HttpResponse.json(
        createRequestItemDetail({
          id,
          status: "cancelled",
          cancelReason: "author_cancelled",
          canCancel: false,
          canDecide: false,
        }),
      );
    }),

    "approvals.list": http.get(url("approvals.list"), () => {
      const err = maybeScenarioError("approvals.list");
      if (err) return err;
      if (getScenario() === "empty") {
        return HttpResponse.json({ items: [], nextCursor: null, noApprover: [] });
      }
      return HttpResponse.json(createApprovalsListResponse());
    }),

    "approvals.decided": http.get(url("approvals.decided"), () => {
      const err = maybeScenarioError("approvals.decided");
      if (err) return err;
      if (getScenario() === "empty") {
        return HttpResponse.json({ items: [], nextCursor: null });
      }
      return HttpResponse.json({
        items: [createDecidedApprovalItem()],
        nextCursor: null,
      });
    }),

    "requestItems.decision": http.post(
      url("requestItems.decision"),
      async ({ params, request }) => {
        const err = maybeScenarioError("requestItems.decision");
        if (err) return err;
        const id = parsePositiveParam(params.id, 501);
        const body = await readJsonRecord(request);
        const decision = body.decision === "rejected" ? "rejected" : "approved";
        const response = createItemDecisionResponse();
        return HttpResponse.json({
          ...response,
          item: {
            ...response.item,
            id,
            status: decision,
          },
        });
      },
    ),

    "recertificationTasks.list": http.get(url("recertificationTasks.list"), () => {
      const err = maybeScenarioError("recertificationTasks.list");
      if (err) return err;
      if (getScenario() === "empty") {
        return HttpResponse.json({ items: [], nextCursor: null });
      }
      return HttpResponse.json({
        items: [
          createRecertificationItem(),
          createRecertificationItem({
            id: 802,
            status: "confirmed",
            person: createSecondPersonSummary(),
            decidedBy: { id: 2, login: "oleg.kuznetsov", fullName: "Oleg Kuznetsov" },
            decidedAt: MOCK_NOW,
          }),
        ],
        nextCursor: null,
      });
    }),

    "recertificationItems.decide": http.post(
      url("recertificationItems.decide"),
      async ({ params, request }) => {
        const err = maybeScenarioError("recertificationItems.decide");
        if (err) return err;
        const id = parsePositiveParam(params.id, 801);
        const body = await readJsonRecord(request);
        const revoked = body.action === "revoke";
        const base = createRecertificationItem();
        return HttpResponse.json({
          item: {
            ...base,
            id,
            status: revoked ? "revoked" : "confirmed",
            grant: { ...base.grant, status: revoked ? "revoking" : "active" },
            decidedBy: { id: 2, login: "oleg.kuznetsov", fullName: "Oleg Kuznetsov" },
            decidedAt: MOCK_NOW,
            ...(typeof body.note === "string" ? { decisionNote: body.note } : {}),
          },
        });
      },
    ),

    "recertificationCampaigns.list": http.get(url("recertificationCampaigns.list"), () => {
      const err = maybeScenarioError("recertificationCampaigns.list");
      if (err) return err;
      if (getScenario() === "empty") {
        return HttpResponse.json({ items: [], nextCursor: null });
      }
      return HttpResponse.json({
        items: [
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
        ],
        nextCursor: null,
      });
    }),

    "recertificationCampaigns.create": http.post(
      url("recertificationCampaigns.create"),
      async ({ request }) => {
        const err = maybeScenarioError("recertificationCampaigns.create");
        if (err) return err;
        const body = await readJsonRecord(request);
        return HttpResponse.json(
          createRecertificationCampaign({
            id: 72,
            title: typeof body.title === "string" ? body.title : "Quarterly access review",
            counts: { total: 0, pending: 0, confirmed: 0, revoked: 0, skipped: 0 },
          }),
          { status: 201 },
        );
      },
    ),

    "recertificationCampaigns.cancel": http.post(
      url("recertificationCampaigns.cancel"),
      ({ params }) => {
        const err = maybeScenarioError("recertificationCampaigns.cancel");
        if (err) return err;
        return HttpResponse.json(
          createRecertificationCampaign({
            id: parsePositiveParam(params.id, 71),
            status: "cancelled",
            cancelledAt: MOCK_NOW,
            counts: { total: 12, pending: 0, confirmed: 2, revoked: 1, skipped: 9 },
          }),
        );
      },
    ),

    "grants.mine": http.get(url("grants.mine"), () => {
      const err = maybeScenarioError("grants.mine");
      if (err) return err;
      if (getScenario() === "empty") {
        return HttpResponse.json(createGrantsMineResponse({ items: [] }));
      }
      return HttpResponse.json(createGrantsMineResponse());
    }),

    "grants.revoke": http.post(url("grants.revoke"), async ({ params, request }) => {
      const err = maybeScenarioError("grants.revoke");
      if (err) return err;
      const id = parsePositiveParam(params.id, 101);
      const body = await readJsonRecord(request);
      const revokeReason = body.giveUp === true ? "given_up" : "manual";
      return HttpResponse.json(createRevokeGrantResponse({ id, revokeReason }));
    }),

    "bundleGrants.mine": http.get(url("bundleGrants.mine"), () => {
      const err = maybeScenarioError("bundleGrants.mine");
      if (err) return err;
      return HttpResponse.json({ items: getScenario() === "empty" ? [] : [mockBundleGrant()] });
    }),

    "bundleGrants.get": http.get(url("bundleGrants.get"), ({ params }) => {
      const err = maybeScenarioError("bundleGrants.get");
      if (err) return err;
      return HttpResponse.json(mockBundleGrant(parsePositiveParam(params.id, 40)));
    }),

    "bundleGrants.extend": http.post(url("bundleGrants.extend"), () => {
      const err = maybeScenarioError("bundleGrants.extend");
      if (err) return err;
      return HttpResponse.json(
        createRequestDetail({
          id: 216,
          bundle: MOCK_BUNDLE_REF,
          items: [createRequestItemDetail({ kind: "extension", grantId: 101 })],
        }),
        { status: 201 },
      );
    }),

    "bundleGrants.revoke": http.post(url("bundleGrants.revoke"), async ({ params, request }) => {
      const err = maybeScenarioError("bundleGrants.revoke");
      if (err) return err;
      const body = await readJsonRecord(request);
      return HttpResponse.json({
        id: parsePositiveParam(params.id, 40),
        bundle: { id: MOCK_BUNDLE_ID, code: "developer-onboarding", name: "Developer onboarding" },
        personId: 1,
        status: "revoked" as const,
        validFrom: MOCK_NOW,
        revokedAt: MOCK_NOW,
        revokeReason: body.giveUp === true ? ("given_up" as const) : ("manual" as const),
      });
    }),

    "grants.changeLevel": http.post(url("grants.changeLevel"), () => {
      const err = maybeScenarioError("grants.changeLevel");
      if (err) return err;
      return HttpResponse.json(
        createRequestDetail({
          id: 215,
          items: [createRequestItemDetail({ kind: "level", grantId: 101, level: "maintainer" })],
        }),
        { status: 201 },
      );
    }),

    "grants.extend": http.post(url("grants.extend"), () => {
      const err = maybeScenarioError("grants.extend");
      if (err) return err;
      return HttpResponse.json(
        createRequestDetail({
          id: 215,
          items: [createRequestItemDetail({ kind: "extension", grantId: 101 })],
        }),
        { status: 201 },
      );
    }),

    "grants.retry": http.post(url("grants.retry"), () => {
      const err = maybeScenarioError("grants.retry");
      if (err) return err;
      return HttpResponse.json(createTaskAccepted({ taskId: allocateTaskId() }), { status: 202 });
    }),

    "grants.close": http.post(url("grants.close"), () => {
      const err = maybeScenarioError("grants.close");
      if (err) return err;
      return HttpResponse.json(createTaskAccepted({ taskId: allocateTaskId() }), { status: 202 });
    }),

    "vpn.sendProfile": http.post(url("vpn.sendProfile"), () => {
      const err = maybeScenarioError("vpn.sendProfile");
      if (err) return err;
      const taskId = allocateTaskId();
      vpnProfileTaskIds.add(taskId);
      return HttpResponse.json(createTaskAccepted({ taskId }), { status: 202 });
    }),

    "vpn.pickupProfile": http.post(
      url("vpn.pickupProfile"),
      () =>
        maybeScenarioError("vpn.pickupProfile") ??
        HttpResponse.json(
          { sealed: "AgAA".repeat(384) },
          { headers: { "cache-control": "no-store" } },
        ),
    ),

    "vpn.grantDevices": http.get(
      url("vpn.grantDevices"),
      () => maybeScenarioError("vpn.grantDevices") ?? HttpResponse.json({ items: [] }),
    ),

    "vpn.personDevices": http.get(
      url("vpn.personDevices"),
      () => maybeScenarioError("vpn.personDevices") ?? HttpResponse.json({ items: [] }),
    ),

    "vpn.revokeDevice": http.delete(
      url("vpn.revokeDevice"),
      () =>
        maybeScenarioError("vpn.revokeDevice") ??
        HttpResponse.json(createTaskAccepted({ taskId: allocateTaskId() }), { status: 202 }),
    ),

    "databasePassword.order": http.post(url("databasePassword.order"), () => {
      const err = maybeScenarioError("databasePassword.order");
      if (err) return err;
      return HttpResponse.json(createTaskAccepted({ taskId: allocateTaskId() }), { status: 202 });
    }),

    "databasePassword.pickup": http.post(
      url("databasePassword.pickup"),
      () =>
        maybeScenarioError("databasePassword.pickup") ??
        HttpResponse.json(
          { sealed: "AgAA".repeat(384) },
          { headers: { "cache-control": "no-store" } },
        ),
    ),

    "serviceCredentials.issue": http.post(url("serviceCredentials.issue"), () => {
      const err = maybeScenarioError("serviceCredentials.issue");
      if (err) return err;
      return HttpResponse.json(createTaskAccepted({ taskId: allocateTaskId() }), { status: 202 });
    }),

    "serviceCredentials.pickup": http.post(
      url("serviceCredentials.pickup"),
      () =>
        maybeScenarioError("serviceCredentials.pickup") ??
        HttpResponse.json(
          { sealed: "AgAA".repeat(384) },
          { headers: { "cache-control": "no-store" } },
        ),
    ),

    "serviceCredentials.list": http.get(
      url("serviceCredentials.list"),
      () => maybeScenarioError("serviceCredentials.list") ?? HttpResponse.json({ items: [] }),
    ),

    "people.list": http.get(url("people.list"), () => {
      const err = maybeScenarioError("people.list");
      if (err) return err;
      if (getScenario() === "empty") {
        return HttpResponse.json({ items: [], nextCursor: null });
      }
      return HttpResponse.json({
        items: [createPersonDirectoryItem()],
        nextCursor: null,
      });
    }),

    "people.duplicates": http.get(url("people.duplicates"), () => {
      const err = maybeScenarioError("people.duplicates");
      if (err) return err;
      if (getScenario() === "empty") {
        return HttpResponse.json({ items: [] });
      }
      return HttpResponse.json(createPeopleDuplicatesResponse());
    }),

    "adminPeople.update": http.patch(url("adminPeople.update"), async ({ params, request }) => {
      const err = maybeScenarioError("adminPeople.update");
      if (err) return err;
      const id = parsePositiveParam(params.id, 1);
      const body = await readJsonRecord(request);
      return HttpResponse.json(
        createPersonDirectoryItem({
          id,
          ...(typeof body.fullName === "string" ? { fullName: body.fullName } : {}),
          ...(typeof body.title === "string" ? { title: body.title } : {}),
          ...(typeof body.team === "string" ? { team: body.team } : {}),
        }),
      );
    }),

    "people.signInMethods": http.get(url("people.signInMethods"), () => {
      const err = maybeScenarioError("people.signInMethods");
      if (err) return err;
      return HttpResponse.json(
        createSignInMethodsResponse({ items: [createSignInMethod({ canUnlink: false })] }),
      );
    }),
    "people.unlinkSignInMethod": http.delete(url("people.unlinkSignInMethod"), ({ params }) => {
      const err = maybeScenarioError("people.unlinkSignInMethod");
      if (err) return err;
      return HttpResponse.json(
        createSignInMethodUnlinkResponse({
          id: parseStringParam(params.accountId, "account-1"),
        }),
      );
    }),
    "people.get": http.get(url("people.get"), ({ params }) => {
      const err = maybeScenarioError("people.get");
      if (err) return err;
      const id = parsePositiveParam(params.id, 1);
      if (getScenario() === "empty") {
        return HttpResponse.json(
          createPersonCard({
            person: {
              ...createPersonDirectoryItem({ id }),
              createdAt: "2026-09-15T08:00:00Z",
            },
            owns: [],
            grants: [],
            history: [],
            accounts: [],
          }),
        );
      }
      return HttpResponse.json(
        createPersonCard({
          person: {
            ...createPersonDirectoryItem({ id }),
            createdAt: "2026-09-15T08:00:00Z",
          },
        }),
      );
    }),

    "onboarding.create": http.post(url("onboarding.create"), () => {
      const err = maybeScenarioError("onboarding.create");
      if (err) return err;
      return HttpResponse.json(
        createRequestDetail({
          id: 220,
          kind: "onboarding",
          accountStep: {
            status: "creating",
            taskId: allocateTaskId(),
          },
        }),
        { status: 201 },
      );
    }),

    "onboarding.check": http.get(url("onboarding.check"), () => {
      const err = maybeScenarioError("onboarding.check");
      if (err) return err;
      if (getScenario() === "snapshotMissing") {
        return HttpResponse.json(
          createOnboardingCheckResponse({
            snapshotAt: null,
            snapshotMissing: true,
          }),
        );
      }
      return HttpResponse.json(createOnboardingCheckResponse());
    }),

    "onboarding.retryAccount": http.post(url("onboarding.retryAccount"), () => {
      const err = maybeScenarioError("onboarding.retryAccount");
      if (err) return err;
      return HttpResponse.json(createTaskAccepted({ taskId: allocateTaskId() }), { status: 202 });
    }),

    "people.reactivate": http.post(url("people.reactivate"), ({ params }) => {
      const err = maybeScenarioError("people.reactivate");
      return (
        err ??
        HttpResponse.json({
          personId: parsePositiveParam(params.id, 1),
          login: "alex.miller",
          previousStatus: "disabled",
          userUnblocked: true,
          accountsReenabled: 0,
        })
      );
    }),
    "people.mergePreview": http.get(url("people.mergePreview"), () => {
      const err = maybeScenarioError("people.mergePreview");
      return (
        err ??
        HttpResponse.json({
          canMerge: true,
          blockers: [],
          moves: { accounts: 1, grants: 2, bundleGrants: 0, requests: 0, approvals: 1, owners: 0 },
        })
      );
    }),
    "people.merge": http.post(url("people.merge"), () => {
      const err = maybeScenarioError("people.merge");
      return (
        err ??
        HttpResponse.json({
          canMerge: true,
          blockers: [],
          moves: { accounts: 1, grants: 2, bundleGrants: 0, requests: 0, approvals: 1, owners: 0 },
        })
      );
    }),
    "people.resendInvite": http.post(url("people.resendInvite"), () => {
      const err = maybeScenarioError("people.resendInvite");
      if (err) return err;
      return HttpResponse.json(createTaskAccepted({ taskId: allocateTaskId() }), { status: 202 });
    }),

    "people.offboard": http.post(url("people.offboard"), async ({ request }) => {
      const err = maybeScenarioError("people.offboard");
      if (err) return err;
      const { effectiveAt } = await readJsonRecord(request);
      if (typeof effectiveAt === "string" && Date.parse(effectiveAt) > Date.now()) {
        return HttpResponse.json(createOffboardingPlan({ status: "scheduled", effectiveAt }), {
          status: 202,
        });
      }
      return HttpResponse.json(
        createRequestDetail({
          id: 299,
          kind: "offboarding",
          status: "in_progress",
        }),
        { status: 201 },
      );
    }),

    "people.offboardApprove": http.post(url("people.offboardApprove"), () => {
      const err = maybeScenarioError("people.offboardApprove");
      if (err) return err;
      return HttpResponse.json(
        createOffboardingPlan({
          status: "scheduled",
          effectiveAt: "2027-01-15T09:00:00.000Z",
          approvedBy: { id: 2, login: "bob.admin", fullName: "Bob Admin" },
          approvedAt: "2026-12-02T09:00:00.000Z",
        }),
      );
    }),

    "people.offboardReject": http.post(url("people.offboardReject"), () => {
      const err = maybeScenarioError("people.offboardReject");
      if (err) return err;
      return HttpResponse.json(createOffboardingPlan({ status: "rejected" }));
    }),

    "people.offboardCancel": http.post(url("people.offboardCancel"), () => {
      const err = maybeScenarioError("people.offboardCancel");
      if (err) return err;
      return HttpResponse.json(createOffboardingPlan({ status: "cancelled" }));
    }),

    "people.offboardReschedule": http.post(
      url("people.offboardReschedule"),
      async ({ request }) => {
        const err = maybeScenarioError("people.offboardReschedule");
        if (err) return err;
        const { effectiveAt } = await readJsonRecord(request);
        return HttpResponse.json(
          createOffboardingPlan({
            status: "scheduled",
            ...(typeof effectiveAt === "string" ? { effectiveAt } : {}),
          }),
        );
      },
    ),

    "people.offboardRetry": http.post(url("people.offboardRetry"), () => {
      const err = maybeScenarioError("people.offboardRetry");
      if (err) return err;
      return HttpResponse.json(
        createOffboardRetryResponse({ tasks: [allocateTaskId(), allocateTaskId()] }),
        { status: 202 },
      );
    }),

    "adminAgentCredentials.list": http.get(url("adminAgentCredentials.list"), () => {
      const err = maybeScenarioError("adminAgentCredentials.list");
      if (err) return err;
      return HttpResponse.json({
        items: getScenario() === "empty" ? [] : [createAdminAgentCredential()],
        nextCursor: null,
      });
    }),
    "adminAgentCredentials.revoke": http.delete(url("adminAgentCredentials.revoke"), () => {
      const err = maybeScenarioError("adminAgentCredentials.revoke");
      return err ?? HttpResponse.json(createRevokeAgentCredentialResponse());
    }),
    "adminServiceIdentities.list": http.get(url("adminServiceIdentities.list"), () => {
      const err = maybeScenarioError("adminServiceIdentities.list");
      if (err) return err;
      return HttpResponse.json({
        items: getScenario() === "empty" ? [] : [createServiceIdentity()],
        nextCursor: null,
      });
    }),
    "adminServiceIdentities.setOwner": http.put(
      url("adminServiceIdentities.setOwner"),
      ({ params }) => {
        const err = maybeScenarioError("adminServiceIdentities.setOwner");
        if (err) return err;
        return HttpResponse.json(
          createServiceIdentity({
            id: parsePositiveParam(params.id, 41),
            owner: createSecondPersonSummary(),
          }),
        );
      },
    ),
    "adminServiceIdentities.retire": http.post(url("adminServiceIdentities.retire"), () => {
      const err = maybeScenarioError("adminServiceIdentities.retire");
      if (err) return err;
      return HttpResponse.json(
        createRequestDetail({ kind: "offboarding", status: "in_progress", items: [] }),
        { status: 201 },
      );
    }),

    "adminUsers.list": http.get(url("adminUsers.list"), () => {
      const err = maybeScenarioError("adminUsers.list");
      if (err) return err;
      if (getScenario() === "empty") {
        return HttpResponse.json({ items: [], nextCursor: null });
      }
      return HttpResponse.json({
        items: [createAdminUser()],
        nextCursor: null,
      });
    }),

    "adminUsers.sessions": http.get(url("adminUsers.sessions"), () => {
      const err = maybeScenarioError("adminUsers.sessions");
      if (err) return err;
      if (getScenario() === "empty") {
        return HttpResponse.json({ items: [] });
      }
      return HttpResponse.json({
        items: [createUserSession()],
      });
    }),

    "adminUsers.grantAdmin": http.post(url("adminUsers.grantAdmin"), ({ params }) => {
      const err = maybeScenarioError("adminUsers.grantAdmin");
      if (err) return err;
      const id = parseStringParam(params.id, "user-1");
      return HttpResponse.json(createAdminUser({ id, role: "admin" }));
    }),

    "adminUsers.revokeAdmin": http.post(url("adminUsers.revokeAdmin"), ({ params }) => {
      const err = maybeScenarioError("adminUsers.revokeAdmin");
      if (err) return err;
      const id = parseStringParam(params.id, "user-1");
      return HttpResponse.json(createAdminUser({ id, role: "user" }));
    }),

    "adminUsers.ban": http.post(url("adminUsers.ban"), async ({ params, request }) => {
      const err = maybeScenarioError("adminUsers.ban");
      if (err) return err;
      const id = parseStringParam(params.id, "user-1");
      const body = await readJsonRecord(request);
      const banReason =
        typeof body.reason === "string" && body.reason.length > 0 ? body.reason : "Offboarded";
      return HttpResponse.json(createAdminUser({ id, banned: true, banReason }));
    }),

    "adminUsers.unban": http.post(url("adminUsers.unban"), ({ params }) => {
      const err = maybeScenarioError("adminUsers.unban");
      if (err) return err;
      const id = parseStringParam(params.id, "user-1");
      return HttpResponse.json(createAdminUser({ id, banned: false, banReason: undefined }));
    }),

    "adminUsers.revokeSessions": http.post(url("adminUsers.revokeSessions"), () => {
      const err = maybeScenarioError("adminUsers.revokeSessions");
      if (err) return err;
      return HttpResponse.json(createRevokeSessionsResponse());
    }),

    "adminSystems.list": http.get(url("adminSystems.list"), () => {
      const err = maybeScenarioError("adminSystems.list");
      if (err) return err;
      const scenario = getScenario();
      if (scenario === "empty") {
        return HttpResponse.json({ items: [] });
      }
      if (scenario === "snapshotMissing") {
        return HttpResponse.json({
          items: [
            createAdminSystemSummary({
              snapshotAt: null,
              snapshotMissing: true,
            }),
          ],
        });
      }
      return HttpResponse.json({
        items: [createAdminSystemSummary()],
      });
    }),

    "adminSystems.refresh": http.post(url("adminSystems.refresh"), () => {
      const err = maybeScenarioError("adminSystems.refresh");
      if (err) return err;
      return HttpResponse.json(createTaskAccepted({ taskId: allocateTaskId() }), { status: 202 });
    }),

    "adminSystems.check": http.post(url("adminSystems.check"), () => {
      const err = maybeScenarioError("adminSystems.check");
      if (err) return err;
      const taskId = allocateTaskId();
      checkTaskIds.add(taskId);
      return HttpResponse.json(createTaskAccepted({ taskId }), { status: 202 });
    }),

    "governance.list": http.get(url("governance.list"), () => HttpResponse.json({ requests: [] })),
    "governance.approve": http.post(url("governance.approve"), () =>
      HttpResponse.json({
        id: 1,
        kind: "reconcile_mode",
        status: "approved",
        entitlementId: 1,
        systemId: null,
        previousMode: "observe",
        targetMode: "off",
        summary: {},
        containsOwnAccount: false,
        initiatedBy: 1,
        initiatorName: "Elena Sokolova",
        decidedBy: 2,
        decidedAt: "2026-01-01T00:00:00.000Z",
        decisionNote: null,
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    ),
    "governance.reject": http.post(url("governance.reject"), () =>
      HttpResponse.json({
        id: 1,
        kind: "reconcile_mode",
        status: "rejected",
        entitlementId: 1,
        systemId: null,
        previousMode: "observe",
        targetMode: "off",
        summary: {},
        containsOwnAccount: false,
        initiatedBy: 1,
        initiatorName: "Elena Sokolova",
        decidedBy: 2,
        decidedAt: "2026-01-01T00:00:00.000Z",
        decisionNote: null,
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    ),
    "governance.cancel": http.post(url("governance.cancel"), () =>
      HttpResponse.json({
        id: 1,
        kind: "reconcile_mode",
        status: "cancelled",
        entitlementId: 1,
        systemId: null,
        previousMode: "observe",
        targetMode: "off",
        summary: {},
        containsOwnAccount: false,
        initiatedBy: 1,
        initiatorName: "Elena Sokolova",
        decidedBy: 1,
        decidedAt: "2026-01-01T00:00:00.000Z",
        decisionNote: null,
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    ),

    "adminPanelSystems.list": http.get(url("adminPanelSystems.list"), () => {
      const err = maybeScenarioError("adminPanelSystems.list");
      if (err) return err;
      return HttpResponse.json({
        items: getScenario() === "empty" ? [] : [...panelSystems.values()],
      });
    }),

    "adminPanelSystems.create": http.post(url("adminPanelSystems.create"), async ({ request }) => {
      const err = maybeScenarioError("adminPanelSystems.create");
      if (err) return err;
      const body = await readJsonRecord(request);
      const created = createPanelSystem({
        id: nextPanelSystemId,
        status: "draft",
        lastCheckedAt: null,
        lastCheckOk: null,
        secretStatus: {},
        revision: 1,
        ...pickPanelFields(body),
      });
      nextPanelSystemId += 1;
      panelSystems.set(created.id, created);
      return HttpResponse.json(created, { status: 201 });
    }),

    "adminPanelSystems.get": http.get(url("adminPanelSystems.get"), ({ params }) => {
      const err = maybeScenarioError("adminPanelSystems.get");
      if (err) return err;
      const system = panelSystems.get(parsePositiveParam(params.id, 0));
      return system
        ? HttpResponse.json(system)
        : HttpResponse.json(createErrorEnvelope("not_found"), { status: 404 });
    }),

    "adminPanelSystems.update": http.patch(
      url("adminPanelSystems.update"),
      async ({ params, request }) => {
        const err = maybeScenarioError("adminPanelSystems.update");
        if (err) return err;
        const current = panelSystems.get(parsePositiveParam(params.id, 0));
        if (!current) {
          return HttpResponse.json(createErrorEnvelope("not_found"), { status: 404 });
        }
        const parsed = updatePanelSystemBodySchema.safeParse(await readJsonRecord(request));
        if (!parsed.success) {
          return HttpResponse.json(createErrorEnvelope("validation"), { status: 422 });
        }
        if (parsed.data.revision !== current.revision) {
          return HttpResponse.json(createErrorEnvelope("conflict", {}, "stale_revision"), {
            status: 409,
          });
        }
        const fields = pickPanelFields(parsed.data);
        const updated: PanelSystem = {
          ...current,
          ...fields,
          revision: current.revision + 1,
          // A changed connection returns the system to an unchecked draft.
          ...("connection" in fields || "scope" in fields || "secretRefs" in fields
            ? { status: "draft", lastCheckedAt: null, lastCheckOk: null, secretStatus: {} }
            : {}),
        };
        panelSystems.set(updated.id, updated);
        return HttpResponse.json(updated);
      },
    ),

    "adminPanelSystems.check": http.post(url("adminPanelSystems.check"), ({ params }) => {
      const err = maybeScenarioError("adminPanelSystems.check");
      if (err) return err;
      const current = panelSystems.get(parsePositiveParam(params.id, 0));
      if (!current) {
        return HttpResponse.json(createErrorEnvelope("not_found"), { status: 404 });
      }
      const taskId = allocateTaskId();
      checkTaskIds.add(taskId);
      const checked: PanelSystem = {
        ...current,
        lastCheckedAt: MOCK_NOW,
        lastCheckOk: true,
        secretStatus: Object.fromEntries(
          Object.keys(current.credentialRefs).map((slot) => [slot, "found"]),
        ),
      };
      panelSystems.set(checked.id, checked);
      panelCheckTasks.set(taskId, checked);
      return HttpResponse.json(createTaskAccepted({ taskId }), { status: 202 });
    }),

    "adminPanelSystems.enable": http.post(url("adminPanelSystems.enable"), ({ params }) => {
      const err = maybeScenarioError("adminPanelSystems.enable");
      if (err) return err;
      const current = panelSystems.get(parsePositiveParam(params.id, 0));
      if (!current) {
        return HttpResponse.json(createErrorEnvelope("not_found"), { status: 404 });
      }
      if (current.lastCheckOk !== true) {
        return HttpResponse.json(createErrorEnvelope("conflict", {}, "panel_system_unchecked"), {
          status: 409,
        });
      }
      const enabled = { ...current, status: "enabled" as const };
      panelSystems.set(enabled.id, enabled);
      return HttpResponse.json(enabled);
    }),

    "adminPanelSystems.disable": http.post(url("adminPanelSystems.disable"), ({ params }) => {
      const err = maybeScenarioError("adminPanelSystems.disable");
      if (err) return err;
      const current = panelSystems.get(parsePositiveParam(params.id, 0));
      if (!current) {
        return HttpResponse.json(createErrorEnvelope("not_found"), { status: 404 });
      }
      const disabled = { ...current, status: "disabled" as const };
      panelSystems.set(disabled.id, disabled);
      return HttpResponse.json(disabled);
    }),

    "adminSystems.objects": http.get(url("adminSystems.objects"), () => {
      const err = maybeScenarioError("adminSystems.objects");
      if (err) return err;
      const scenario = getScenario();
      if (scenario === "snapshotMissing") {
        return HttpResponse.json(
          createSystemObjectsResponse({
            items: [],
            snapshotAt: null,
            snapshotMissing: true,
          }),
        );
      }
      if (scenario === "empty") {
        return HttpResponse.json(createSystemObjectsResponse({ items: [] }));
      }
      return HttpResponse.json(
        createSystemObjectsResponse({
          items: [createSnapshotObject()],
        }),
      );
    }),

    "peopleImport.preview": http.get(url("peopleImport.preview"), ({ request }) =>
      HttpResponse.json({
        system: new URL(request.url).searchParams.get("system") ?? "keycloak",
        snapshotAt: null,
        snapshotMissing: true,
        candidates: [],
        skipped: [],
      }),
    ),

    "peopleImport.apply": http.post(url("peopleImport.apply"), () =>
      HttpResponse.json({ created: 0, linked: 0, skipped: [] }),
    ),

    "import.groupsPreview": http.get(url("import.groupsPreview"), ({ request }) => {
      const err = maybeScenarioError("import.groupsPreview");
      if (err) return err;
      const system = new URL(request.url).searchParams.get("system") ?? "keycloak";
      const scenario = getScenario();
      if (scenario === "snapshotMissing") {
        return HttpResponse.json(
          createImportGroupsPreviewResponse({
            system,
            snapshotAt: null,
            snapshotMissing: true,
            groups: [],
          }),
        );
      }
      if (scenario === "empty") {
        return HttpResponse.json(createImportGroupsPreviewResponse({ system, groups: [] }));
      }
      return HttpResponse.json(createImportGroupsPreviewResponse({ system }));
    }),

    "import.groupsApply": http.post(url("import.groupsApply"), () => {
      const err = maybeScenarioError("import.groupsApply");
      if (err) return err;
      return HttpResponse.json(createImportGroupsApplyResponse());
    }),

    "import.membersPreview": http.get(url("import.membersPreview"), () => {
      const err = maybeScenarioError("import.membersPreview");
      if (err) return err;
      const scenario = getScenario();
      if (scenario === "snapshotMissing") {
        return HttpResponse.json(
          createImportMembersPreviewResponse({
            snapshotAt: null,
            snapshotMissing: true,
            grants: [],
            orphans: [],
            termRange: { perpetualCount: 0 },
          }),
        );
      }
      if (scenario === "empty") {
        return HttpResponse.json(
          createImportMembersPreviewResponse({
            grants: [],
            orphans: [],
            termRange: { perpetualCount: 0 },
          }),
        );
      }
      return HttpResponse.json(createImportMembersPreviewResponse());
    }),

    "import.membersApply": http.post(url("import.membersApply"), ({ request }) => {
      const err = maybeScenarioError("import.membersApply");
      if (err) return err;
      if (new URL(request.url).searchParams.get("format") === "csv") {
        return new HttpResponse("entitlementId,created,skipped\n10,5,0\n", {
          status: 200,
          headers: { "content-type": "text/csv; charset=utf-8" },
        });
      }
      return HttpResponse.json(createImportMembersApplyResponse());
    }),

    "drift.list": http.get(url("drift.list"), () => {
      const err = maybeScenarioError("drift.list");
      if (err) return err;
      if (getScenario() === "empty") {
        return HttpResponse.json({ items: [], nextCursor: null });
      }
      return HttpResponse.json({
        items: [createDriftItem()],
        nextCursor: null,
      });
    }),

    "reconcile.runs": http.get(url("reconcile.runs"), () => {
      const err = maybeScenarioError("reconcile.runs");
      if (err) return err;
      if (getScenario() === "empty") {
        return HttpResponse.json({ items: [], nextCursor: null });
      }
      return HttpResponse.json({
        items: [createReconcileRun()],
        nextCursor: null,
      });
    }),

    "reconcile.summary": http.get(url("reconcile.summary"), () => {
      const err = maybeScenarioError("reconcile.summary");
      if (err) return err;
      const scenario = getScenario();
      if (scenario === "empty") {
        return HttpResponse.json(createReconcileSummaryResponse({ systems: [] }));
      }
      if (scenario === "snapshotMissing") {
        return HttpResponse.json(
          createReconcileSummaryResponse({
            systems: [
              {
                system: createSystemSummaryRef(),
                ceiling: "observe",
                snapshotAt: null,
                snapshotMissing: true,
                openDriftCount: 0,
              },
            ],
          }),
        );
      }
      return HttpResponse.json(createReconcileSummaryResponse());
    }),

    "drift.accept": http.post(url("drift.accept"), ({ params }) => {
      const err = maybeScenarioError("drift.accept");
      if (err) return err;
      const id = parsePositiveParam(params.id, 401);
      return HttpResponse.json(
        createDriftAcceptResponse({
          drift: createDriftItem({
            id,
            resolvedAt: "2026-11-27T12:40:00Z",
            resolution: "accepted",
            grantId: 109,
          }),
        }),
      );
    }),

    "drift.enforce": http.post(url("drift.enforce"), () => {
      const err = maybeScenarioError("drift.enforce");
      if (err) return err;
      return HttpResponse.json(createTaskAccepted({ taskId: allocateTaskId() }), { status: 202 });
    }),

    "drift.enforceAccount": http.post(url("drift.enforceAccount"), () => {
      const err = maybeScenarioError("drift.enforceAccount");
      if (err) return err;
      return HttpResponse.json(
        { tasks: [{ driftId: 401, taskId: allocateTaskId() }] },
        { status: 202 },
      );
    }),

    "drift.removeAccountAccess": http.post(url("drift.removeAccountAccess"), () => {
      const err = maybeScenarioError("drift.removeAccountAccess");
      if (err) return err;
      return HttpResponse.json(createTaskAccepted({ taskId: allocateTaskId() }), { status: 202 });
    }),

    "externalAccounts.link": http.post(
      url("externalAccounts.link"),
      async ({ params, request }) => {
        const err = maybeScenarioError("externalAccounts.link");
        if (err) return err;
        const id = parsePositiveParam(params.id, 301);
        const body = await readJsonRecord(request);
        const personId =
          typeof body.personId === "number" && Number.isInteger(body.personId) ? body.personId : 1;
        return HttpResponse.json(createExternalAccount({ id, personId }));
      },
    ),

    "adminExternalAccounts.lookup": http.get(url("adminExternalAccounts.lookup"), () => {
      const err = maybeScenarioError("adminExternalAccounts.lookup");
      if (err) return err;
      return HttpResponse.json({ account: null });
    }),

    "adminExternalAccounts.link": http.post(url("adminExternalAccounts.link"), ({ params }) => {
      const err = maybeScenarioError("adminExternalAccounts.link");
      if (err) return err;
      return HttpResponse.json({ id: parsePositiveParam(params.id, 301) });
    }),

    "adminExternalAccounts.unlink": http.delete(
      url("adminExternalAccounts.unlink"),
      ({ params }) => {
        const err = maybeScenarioError("adminExternalAccounts.unlink");
        if (err) return err;
        return HttpResponse.json({ id: parsePositiveParam(params.id, 301) });
      },
    ),

    "settings.effective": http.get(url("settings.effective"), () => {
      const err = maybeScenarioError("settings.effective");
      if (err) return err;
      return HttpResponse.json(createEffectiveSettings());
    }),

    "adminSettings.get": http.get(url("adminSettings.get"), () => {
      const err = maybeScenarioError("adminSettings.get");
      if (err) return err;
      return HttpResponse.json(createAdminSettingsResponse());
    }),

    "adminSettings.update": http.put(url("adminSettings.update"), async ({ request }) => {
      const err = maybeScenarioError("adminSettings.update");
      if (err) return err;
      const body = await readJsonRecord(request);
      const revision =
        typeof body.revision === "number" && Number.isInteger(body.revision)
          ? body.revision + 1
          : 2;
      const base = createAdminSettings();
      const rawSettings =
        typeof body.settings === "object" && body.settings !== null
          ? (body.settings as Record<string, unknown>)
          : {};
      const rawTerms =
        typeof rawSettings.terms === "object" && rawSettings.terms !== null
          ? (rawSettings.terms as Record<string, unknown>)
          : {};
      const mergeTerm = (
        termBase: typeof base.terms.standard,
        termPatch: unknown,
      ): typeof base.terms.standard => {
        if (typeof termPatch !== "object" || termPatch === null) return termBase;
        const patchObj = termPatch as Record<string, unknown>;
        const next: Record<string, unknown> = {
          ...termBase,
          ...patchObj,
        };
        if (patchObj.maxDays === null) {
          delete next.maxDays;
        }
        return next as typeof base.terms.standard;
      };
      const merged = {
        ...base,
        ...rawSettings,
        approvals: {
          ...base.approvals,
          ...(typeof rawSettings.approvals === "object" && rawSettings.approvals !== null
            ? (rawSettings.approvals as Record<string, unknown>)
            : {}),
        },
        terms: {
          standard: mergeTerm(base.terms.standard, rawTerms.standard),
          privileged: mergeTerm(base.terms.privileged, rawTerms.privileged),
        },
        registration: {
          ...base.registration,
          ...(typeof rawSettings.registration === "object" && rawSettings.registration !== null
            ? (rawSettings.registration as Record<string, unknown>)
            : {}),
        },
      };
      return HttpResponse.json(
        createUpdateAdminSettingsResponse({
          settings: createAdminSettings(merged),
          revision,
        }),
      );
    }),

    "hierarchy.get": http.get(url("hierarchy.get"), () => {
      return maybeScenarioError("hierarchy.get") ?? HttpResponse.json(hierarchy);
    }),

    "hierarchy.update": http.put(url("hierarchy.update"), async ({ request }) => {
      const error = maybeScenarioError("hierarchy.update");
      if (error) return error;
      const patch = updateHierarchyBodySchema.safeParse(await readJsonRecord(request));
      if (!patch.success)
        return HttpResponse.json(createErrorEnvelope("validation"), { status: 422 });
      if (patch.data.revision !== hierarchy.revision) {
        return HttpResponse.json(createErrorEnvelope("conflict", {}, "stale_revision"), {
          status: 409,
        });
      }
      const { levels, systems } = patch.data;
      hierarchy = {
        ...hierarchy,
        levels: levels ?? hierarchy.levels,
        systems: hierarchy.systems.map((system) => ({
          ...system,
          patterns: systems?.[system.code]?.patterns ?? system.patterns,
        })),
        revision: hierarchy.revision + 1,
      };
      return HttpResponse.json(hierarchy);
    }),

    "hierarchy.preview": http.post(url("hierarchy.preview"), () => {
      return maybeScenarioError("hierarchy.preview") ?? HttpResponse.json({ systems: [] });
    }),

    "setup.get": http.get(url("setup.get"), () => {
      const err = maybeScenarioError("setup.get");
      if (err) return err;
      return HttpResponse.json({
        ...createSetupState({ openSteps: 0 }),
        ...createSetupCompletion(),
      });
    }),

    "setup.complete": http.post(url("setup.complete"), () => {
      const err = maybeScenarioError("setup.complete");
      if (err) return err;
      return HttpResponse.json(createSetupCompletion());
    }),

    "audit.list": http.get(url("audit.list"), () => {
      const err = maybeScenarioError("audit.list");
      if (err) return err;
      if (getScenario() === "empty") {
        return HttpResponse.json({ items: [], nextCursor: null });
      }
      return HttpResponse.json({
        items: [createAuditEvent()],
        nextCursor: null,
      });
    }),

    "metrics.report": http.get(url("metrics.report"), ({ request }) => {
      const err = maybeScenarioError("metrics.report");
      if (err) return err;
      if (new URL(request.url).searchParams.get("format") === "csv") {
        return new HttpResponse("metric,value\nactiveGrants,42\n", {
          status: 200,
          headers: { "content-type": "text/csv; charset=utf-8" },
        });
      }
      if (getScenario() === "empty") {
        return HttpResponse.json(
          createMetricsReport({
            activeGrants: { total: 0, withExpiry: 0, perpetual: 0 },
            approverCoverage: { requestTotal: 0, requestWithApprover: 0, importedTotal: 0 },
            driftByWeek: [],
            catalogChangesCount: 0,
            importCounts: { orphans: 0, extra: 0 },
          }),
        );
      }
      return HttpResponse.json(createMetricsReport());
    }),
  } satisfies Record<RouteKey, HttpHandler>;

  return {
    handlerMap,
    handlers: Object.values(handlerMap),
    getScenario,
    setScenario: (scenario: MockScenario) => {
      currentScenario = scenario;
    },
    resetTaskPolls,
  };
}

function createContractHandlerMap(
  options: ContractMockOptions = {},
): Record<RouteKey, HttpHandler> {
  return createContractMocks(options).handlerMap;
}

export const contractHandlerMap: Record<RouteKey, HttpHandler> = createContractHandlerMap();
export const contractHandlers: HttpHandler[] = Object.values(contractHandlerMap);
