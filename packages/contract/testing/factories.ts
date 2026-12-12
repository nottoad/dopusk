import type {
  AdminAgentCredential,
  AdminCatalogItem,
  AdminEntitlementDetail,
  AdminSettings,
  AdminSettingsResponse,
  AdminSystemSummary,
  AdminUser,
  AgentCredential,
  ApplicationDetail,
  ApplicationSummary,
  ApprovalQueueItem,
  ApprovalsListResponse,
  AuditEvent,
  AuthProvidersResponse,
  CatalogDetail,
  CatalogItem,
  CatalogTerm,
  CompleteSetupResponse,
  ConnectSignInMethodResponse,
  CreateAgentCredentialResponse,
  CurrentApprovers,
  DecidedApprovalItem,
  DeleteEntitlementResponse,
  DriftAcceptResponse,
  DriftItem,
  EffectiveSettingsResponse,
  EntitlementHolder,
  EntitlementOwnersResponse,
  ErrorCode,
  ErrorEnvelope,
  ExternalAccount,
  GrantsMineResponse,
  ImportGroupPreviewItem,
  ImportGroupsApplyResponse,
  ImportGroupsPreviewResponse,
  ImportMemberOrphan,
  ImportMembersApplyResponse,
  ImportMembersPreviewResponse,
  ItemDecisionEntry,
  ItemDecisionResponse,
  MeResponse,
  MetricsReportResponse,
  MyGrant,
  OffboardingPlan,
  OffboardingProgress,
  OffboardRetryResponse,
  OnboardingCheckResponse,
  OwnerPerson,
  PanelSystem,
  PeopleDuplicatesResponse,
  PersonCard,
  PersonDirectoryItem,
  PersonDuplicateSuggestion,
  PersonGrant,
  PersonHistoryEntry,
  PersonMergeBlocker,
  PersonMergeMoves,
  PersonMergePreviewResponse,
  PersonSummary,
  ReadonlyConfigSummary,
  RecertificationCampaign,
  RecertificationItem,
  ReconcileRun,
  ReconcileSummaryResponse,
  RejectionReason,
  RequestDetail,
  RequestItemDetail,
  RequestListItem,
  RetireEntitlementResponse,
  RevokeAgentCredentialResponse,
  RevokeGrantResponse,
  RevokeSessionsResponse,
  ServiceIdentity,
  SetupStateResponse,
  SignInMethod,
  SignInMethodsResponse,
  SignInMethodUnlinkResponse,
  SnapshotObject,
  SystemObjectsResponse,
  SystemOwnersResponse,
  SystemSummaryRef,
  TaskAccepted,
  TaskResponse,
  TimelineStep,
  UpdateAdminSettingsResponse,
  UserSession,
} from "../src/index";

export const MOCK_NOW = "2026-11-27T12:40:00Z";
export const MOCK_EXPIRES_AT = "2027-02-25T00:00:00Z";
const MOCK_CORRELATION_ID = "00000000-0000-4000-8000-000000000001";
export const MOCK_APPLICATION_ID = "00000000-0000-4000-8000-000000000081";

export function createSystemSummaryRef(
  overrides: Partial<SystemSummaryRef> = {},
): SystemSummaryRef {
  return {
    code: "keycloak",
    name: "Keycloak",
    mark: 0,
    iconAt: "2026-11-27T12:00:00Z",
    ...overrides,
  };
}

export function createGitLabSystemRef(overrides: Partial<SystemSummaryRef> = {}): SystemSummaryRef {
  return {
    code: "gitlab",
    name: "GitLab",
    mark: 1,
    iconAt: "2026-11-27T12:00:00Z",
    ...overrides,
  };
}

export function createPersonSummary(overrides: Partial<PersonSummary> = {}): PersonSummary {
  return {
    id: 1,
    login: "elena.sokolova",
    fullName: "Elena Sokolova",
    kind: "employee",
    status: "active",
    title: "Staff Engineer",
    team: "Platform",
    ...overrides,
  };
}

export function createSecondPersonSummary(overrides: Partial<PersonSummary> = {}): PersonSummary {
  return {
    id: 2,
    login: "oleg.kuznetsov",
    fullName: "Oleg Kuznetsov",
    kind: "employee",
    status: "active",
    title: "Engineering Manager",
    team: "Platform",
    ...overrides,
  };
}

export function createOwnerPerson(overrides: Partial<OwnerPerson> = {}): OwnerPerson {
  return {
    id: 2,
    login: "oleg.kuznetsov",
    fullName: "Oleg Kuznetsov",
    inherited: false,
    ...overrides,
  };
}

export function createPersonDirectoryItem(
  overrides: Partial<PersonDirectoryItem> = {},
): PersonDirectoryItem {
  return {
    ...createPersonSummary(),
    email: "elena.sokolova@example.com",
    ...overrides,
  };
}

export function createPersonDuplicateSuggestion(
  overrides: Partial<PersonDuplicateSuggestion> = {},
): PersonDuplicateSuggestion {
  return {
    leftPerson: createPersonDirectoryItem({
      id: 2,
      login: "oleg.kuznetsov",
      fullName: "Oleg Kuznetsov",
      email: "oleg.kuznetsov@example.com",
    }),
    rightPerson: createPersonDirectoryItem({
      id: 9,
      login: "oleg.kuznetsov.ext",
      fullName: "Oleg Kuznetsov",
      kind: "legacy",
      email: "oleg.kuznetsov@example.com",
    }),
    reasons: ["shared_email", "same_full_name"],
    matchedEmails: ["oleg.kuznetsov@example.com"],
    ...overrides,
  };
}

export function createPeopleDuplicatesResponse(
  overrides: Partial<PeopleDuplicatesResponse> = {},
): PeopleDuplicatesResponse {
  return {
    items: [createPersonDuplicateSuggestion()],
    ...overrides,
  };
}

function createCatalogTerm(overrides: Partial<CatalogTerm> = {}): CatalogTerm {
  return {
    perpetual: false,
    defaultDays: 90,
    maxDays: 180,
    ...overrides,
  };
}

export function createApplicationSummary(
  overrides: Partial<ApplicationSummary> = {},
): ApplicationSummary {
  return {
    id: MOCK_APPLICATION_ID,
    slug: "grafana",
    name: "Grafana",
    mark: null,
    ...overrides,
  };
}

export function createApplicationDetail(
  overrides: Partial<ApplicationDetail> = {},
): ApplicationDetail {
  return {
    ...createApplicationSummary(),
    description: "Observability dashboards",
    entitlementsCount: 2,
    createdAt: MOCK_NOW,
    updatedAt: MOCK_NOW,
    ...overrides,
  };
}

export function createCatalogItem(overrides: Partial<CatalogItem> = {}): CatalogItem {
  return {
    id: 10,
    system: createSystemSummaryRef(),
    code: "grafana-editor",
    name: "Grafana Editor",
    description: "Editor role in Grafana via Keycloak group",
    tags: [],
    owners: [createOwnerPerson()],
    term: createCatalogTerm(),
    managedBy: "dopusk",
    approvalClass: "standard",
    approvalsRequired: 1,
    holdersCount: 14,
    ...overrides,
  };
}

export function createCatalogDetail(overrides: Partial<CatalogDetail> = {}): CatalogDetail {
  return {
    ...createCatalogItem(),
    isRequestable: true,
    holdersCount: 14,
    holdersVisible: true,
    reconcileMode: "observe",
    effectiveMode: "observe",
    ceiling: "enforce",
    applyState: "applied",
    retired: false,
    revision: 1,
    draft: false,
    ...overrides,
  };
}

export function createAdminCatalogItem(
  overrides: Partial<AdminCatalogItem> = {},
): AdminCatalogItem {
  return {
    id: 10,
    system: createSystemSummaryRef(),
    code: "grafana-editor",
    name: "Grafana Editor",
    description: "Editor role in Grafana via Keycloak group",
    tags: [],
    externalObject: "/grafana/editor",
    owners: [createOwnerPerson()],
    term: createCatalogTerm(),
    termPolicy: "class",
    approvalClass: "standard",
    approvalsRequired: 1,
    isRequestable: true,
    draft: false,
    reconcileMode: "observe",
    managedBy: "dopusk",
    effectiveMode: "observe",
    ceiling: "enforce",
    applyState: "applied",
    revision: 1,
    retired: false,
    ...overrides,
  };
}

export function createAdminEntitlementDetail(
  overrides: Partial<AdminEntitlementDetail> = {},
): AdminEntitlementDetail {
  return {
    ...createAdminCatalogItem(),
    covers: { includes: [], includedIn: [], removed: [] },
    externalRef: { object: "/grafana/editor" },
    linkMode: "auto",
    defaultTermDays: 90,
    maxTermDays: 180,
    configuredApprovalsRequired: 1,
    ...overrides,
  };
}

export function createRetireEntitlementResponse(
  overrides: Partial<RetireEntitlementResponse> = {},
): RetireEntitlementResponse {
  return {
    ...createAdminEntitlementDetail({ retired: true, retiredAt: MOCK_NOW }),
    cancelledItems: 2,
    ...overrides,
  };
}

export function createDeleteEntitlementResponse(
  overrides: Partial<DeleteEntitlementResponse> = {},
): DeleteEntitlementResponse {
  return {
    deleted: true,
    id: 10,
    ...overrides,
  };
}

export function createEntitlementHolder(
  overrides: Partial<EntitlementHolder> = {},
): EntitlementHolder {
  return {
    person: createPersonSummary(),
    grantId: 101,
    origin: "request",
    validFrom: "2026-11-01T10:00:00Z",
    expiresAt: MOCK_EXPIRES_AT,
    status: "active",
    ...overrides,
  };
}

export function createEntitlementOwnersResponse(
  overrides: Partial<EntitlementOwnersResponse> = {},
): EntitlementOwnersResponse {
  return {
    entitlementId: 10,
    owners: [createOwnerPerson()],
    ...overrides,
  };
}

export function createSystemOwnersResponse(
  overrides: Partial<SystemOwnersResponse> = {},
): SystemOwnersResponse {
  return {
    systemCode: "keycloak",
    owners: [createOwnerPerson()],
    ...overrides,
  };
}

function createCurrentApprovers(overrides: Partial<CurrentApprovers> = {}): CurrentApprovers {
  return {
    kind: "owners",
    people: [createSecondPersonSummary()],
    noApprover: false,
    ...overrides,
  };
}

function createItemDecisionEntry(overrides: Partial<ItemDecisionEntry> = {}): ItemDecisionEntry {
  return {
    step: 1,
    approver: createSecondPersonSummary(),
    decision: "approved",
    comment: "Approved for sprint work",
    decidedAt: MOCK_NOW,
    ...overrides,
  };
}

function createTimelineStep(): TimelineStep {
  return {
    stage: "submitted",
    at: "2026-11-27T12:30:00Z",
    actor: createPersonSummary(),
  };
}

export function createRequestItemDetail(
  overrides: Partial<RequestItemDetail> = {},
): RequestItemDetail {
  return {
    id: 501,
    entitlement: {
      id: 10,
      code: "grafana-editor",
      name: "Grafana Editor",
      system: createSystemSummaryRef(),
      approvalClass: "standard",
      approvalsRequired: 1,
    },
    kind: "grant",
    requestedUntil: MOCK_EXPIRES_AT,
    status: "pending",
    currentStep: 1,
    stepsTotal: 1,
    currentApprovers: createCurrentApprovers(),
    canCancel: true,
    canDecide: true,
    decisions: [],
    timeline: [
      createTimelineStep(),
      {
        stage: "awaiting_approval",
        step: 1,
        stepsTotal: 1,
        approvers: createCurrentApprovers(),
      },
    ],
    ...overrides,
  };
}

export function createRequestListItem(overrides: Partial<RequestListItem> = {}): RequestListItem {
  return {
    id: 214,
    kind: "access",
    hasExtensions: false,
    author: createPersonSummary(),
    beneficiary: createPersonSummary(),
    itemsCount: 1,
    grantedCount: 0,
    status: "pending",
    createdAt: "2026-11-27T12:30:00Z",
    ...overrides,
  };
}

export function createRequestDetail(overrides: Partial<RequestDetail> = {}): RequestDetail {
  return {
    id: 214,
    kind: "access",
    author: createPersonSummary(),
    beneficiary: createPersonSummary(),
    justification: "Need dashboard access for observability review",
    status: "pending",
    createdAt: "2026-11-27T12:30:00Z",
    canCancel: true,
    canArchive: false,
    items: [createRequestItemDetail()],
    ...overrides,
  };
}

export function createApprovalQueueItem(
  overrides: Partial<ApprovalQueueItem> = {},
): ApprovalQueueItem {
  return {
    itemId: 501,
    requestId: 214,
    requestKind: "access",
    requestCreatedAt: "2026-11-27T12:30:00Z",
    justification: "Need dashboard access for observability review",
    author: createPersonSummary(),
    beneficiary: createPersonSummary(),
    entitlement: {
      id: 10,
      code: "grafana-editor",
      name: "Grafana Editor",
      system: createSystemSummaryRef(),
      approvalClass: "standard",
    },
    kind: "grant",
    requestedUntil: MOCK_EXPIRES_AT,
    step: 1,
    stepsTotal: 1,
    isOwn: false,
    ...overrides,
  };
}

export function createApprovalsListResponse(
  overrides: Partial<ApprovalsListResponse> = {},
): ApprovalsListResponse {
  return {
    items: [createApprovalQueueItem()],
    nextCursor: null,
    noApprover: [],
    ...overrides,
  };
}

export function createDecidedApprovalItem(
  overrides: Partial<DecidedApprovalItem> = {},
): DecidedApprovalItem {
  return {
    item: createApprovalQueueItem(),
    decision: "approved",
    comment: "Approved for sprint work",
    decidedAt: MOCK_NOW,
    ...overrides,
  };
}

export function createItemDecisionResponse(
  overrides: Partial<ItemDecisionResponse> = {},
): ItemDecisionResponse {
  return {
    item: createRequestItemDetail({
      status: "approved",
      canCancel: false,
      canDecide: false,
      decisions: [createItemDecisionEntry()],
      timeline: [
        createTimelineStep(),
        {
          stage: "approved",
          step: 1,
          at: MOCK_NOW,
          actor: createSecondPersonSummary(),
          comment: "Approved for sprint work",
        },
        {
          stage: "provisioning",
          at: MOCK_NOW,
        },
      ],
    }),
    step: 1,
    ...overrides,
  };
}

export function createMyGrant(overrides: Partial<MyGrant> = {}): MyGrant {
  return {
    id: 101,
    entitlement: {
      id: 10,
      code: "grafana-editor",
      name: "Grafana Editor",
      approvalClass: "standard",
      term: createCatalogTerm(),
    },
    system: createSystemSummaryRef(),
    status: "active",
    validFrom: "2026-11-01T10:00:00Z",
    expiresAt: MOCK_EXPIRES_AT,
    approvedBy: [createSecondPersonSummary()],
    origin: "request",
    sources: [{ kind: "direct", expiresAt: MOCK_EXPIRES_AT }],
    bundleManaged: false,
    canExtend: true,
    canChangeLevel: false,
    ...overrides,
  };
}

export function createGrantsMineResponse(
  overrides: Partial<GrantsMineResponse> = {},
): GrantsMineResponse {
  return {
    items: [createMyGrant()],
    nextCursor: null,
    serverTime: MOCK_NOW,
    ...overrides,
  };
}

export function createRevokeGrantResponse(
  overrides: Partial<RevokeGrantResponse> = {},
): RevokeGrantResponse {
  return {
    id: 101,
    status: "revoking",
    revokeReason: "manual",
    ...overrides,
  };
}

export function createExternalAccount(overrides: Partial<ExternalAccount> = {}): ExternalAccount {
  return {
    id: 301,
    system: createSystemSummaryRef(),
    externalId: "kc-user-elena",
    login: "elena.sokolova",
    email: "elena.sokolova@example.com",
    personId: 1,
    createdByDopusk: true,
    createdAt: "2026-10-01T09:00:00Z",
    ...overrides,
  };
}

export function createPersonGrant(overrides: Partial<PersonGrant> = {}): PersonGrant {
  return {
    id: 101,
    entitlement: {
      id: 10,
      code: "grafana-editor",
      name: "Grafana Editor",
      system: createSystemSummaryRef(),
    },
    status: "active",
    origin: "request",
    validFrom: "2026-11-01T10:00:00Z",
    expiresAt: MOCK_EXPIRES_AT,
    approvedBy: [createSecondPersonSummary()],
    sources: [{ kind: "direct", expiresAt: MOCK_EXPIRES_AT }],
    bundleManaged: false,
    ...overrides,
  };
}

export function createPersonHistoryEntry(
  overrides: Partial<PersonHistoryEntry> = {},
): PersonHistoryEntry {
  return {
    id: 701,
    kind: "grant",
    at: "2026-11-01T10:05:00Z",
    requestId: 214,
    requestKind: "access",
    entitlement: {
      id: 10,
      code: "grafana-editor",
      name: "Grafana Editor",
      system: createSystemSummaryRef(),
    },
    actor: createPersonSummary(),
    approvedBy: [createSecondPersonSummary()],
    status: "active",
    ...overrides,
  };
}

export function createOffboardingProgress(
  overrides: Partial<OffboardingProgress> = {},
): OffboardingProgress {
  return {
    requestId: 299,
    status: "in_progress",
    startedAt: MOCK_NOW,
    accounts: [
      {
        accountId: 301,
        system: createSystemSummaryRef(),
        login: "elena.sokolova",
        status: "queued",
      },
    ],
    grants: [
      {
        grantId: 101,
        entitlementName: "Grafana Editor",
        system: createSystemSummaryRef(),
        status: "revoking",
      },
    ],
    ...overrides,
  };
}

export function createPersonCard(overrides: Partial<PersonCard> = {}): PersonCard {
  return {
    person: {
      ...createPersonDirectoryItem(),
      createdAt: "2026-09-15T08:00:00Z",
    },
    owns: [
      {
        id: 11,
        code: "gitlab-core",
        name: "Core Repository",
        system: createGitLabSystemRef(),
        inherited: false,
      },
    ],
    accessVisible: true,
    grants: [createPersonGrant()],
    bundleGrants: [],
    historyVisible: true,
    history: [createPersonHistoryEntry()],
    authUser: {
      id: "user-1",
      role: "user",
      banned: false,
    },
    accounts: [createExternalAccount()],
    ...overrides,
  };
}

export function createPersonMergePreviewResponse(
  overrides: {
    canMerge?: boolean;
    blockers?: PersonMergeBlocker[];
    moves?: Partial<PersonMergeMoves>;
  } = {},
): PersonMergePreviewResponse {
  const blockers = overrides.blockers ?? [];
  return {
    canMerge: overrides.canMerge ?? blockers.length === 0,
    blockers,
    moves: {
      accounts: 1,
      grants: 2,
      bundleGrants: 0,
      requests: 0,
      approvals: 1,
      owners: 0,
      ...overrides.moves,
    },
  };
}

export function createOnboardingCheckResponse(
  overrides: Partial<OnboardingCheckResponse> = {},
): OnboardingCheckResponse {
  return {
    takenInDopusk: false,
    takenInSnapshot: false,
    snapshotAt: MOCK_NOW,
    snapshotMissing: false,
    ...overrides,
  };
}

export function createOffboardingPlan(overrides: Partial<OffboardingPlan> = {}): OffboardingPlan {
  return {
    id: 71,
    personId: 5,
    status: "pending_approval",
    justification: "Contract ended",
    initiatedBy: { id: 1, login: "ada.admin", fullName: "Ada Admin" },
    createdAt: "2026-12-01T09:00:00.000Z",
    ...overrides,
  };
}

export function createOffboardRetryResponse(
  overrides: Partial<OffboardRetryResponse> = {},
): OffboardRetryResponse {
  return {
    tasks: [901, 902],
    ...overrides,
  };
}

export function createAdminUser(overrides: Partial<AdminUser> = {}): AdminUser {
  return {
    id: "user-1",
    name: "Elena Sokolova",
    email: "elena.sokolova@example.com",
    person: createPersonSummary(),
    role: "admin",
    banned: false,
    lastSignInAt: MOCK_NOW,
    ...overrides,
  };
}

export function createUserSession(overrides: Partial<UserSession> = {}): UserSession {
  return {
    id: "sess-1",
    createdAt: "2026-11-27T08:00:00Z",
    expiresAt: "2026-11-27T20:00:00Z",
    ipAddress: "192.0.2.10",
    userAgent: "Mozilla/5.0",
    ...overrides,
  };
}

export function createAgentCredential(overrides: Partial<AgentCredential> = {}): AgentCredential {
  return {
    id: "6f1b6f5e-3c43-4a7e-9a40-2b1f6a7c0d11",
    scopes: ["mcp:read"],
    createdAt: "2026-11-27T08:00:00Z",
    expiresAt: "2026-12-27T08:00:00Z",
    ...overrides,
  };
}

export function createAdminAgentCredential(
  overrides: Partial<AdminAgentCredential> = {},
): AdminAgentCredential {
  return { ...createAgentCredential(), person: createPersonSummary(), ...overrides };
}

export function createCreateAgentCredentialResponse(
  overrides: Partial<CreateAgentCredentialResponse> = {},
): CreateAgentCredentialResponse {
  return {
    credential: createAgentCredential(),
    token: "dpsk_ag_MOCKMOCKMOCKMOCKMOCKMOCKMOCKMOCKMOCKMOCKMOC",
    ...overrides,
  };
}

export function createRevokeAgentCredentialResponse(): RevokeAgentCredentialResponse {
  return { revoked: true };
}

export function createRevokeSessionsResponse(
  overrides: Partial<RevokeSessionsResponse> = {},
): RevokeSessionsResponse {
  return {
    revoked: 1,
    ...overrides,
  };
}

export function createAuthProvidersResponse(
  overrides: Partial<AuthProvidersResponse> = {},
): AuthProvidersResponse {
  return {
    providers: [{ id: "mock-oidc", name: "Demo", type: "oidc" }],
    ...overrides,
  };
}

export function createSignInMethod(overrides: Partial<SignInMethod> = {}): SignInMethod {
  return {
    id: "account-1",
    providerId: "mock-oidc",
    providerName: "Demo",
    type: "oidc",
    linkedAt: "2026-11-20T08:00:00Z",
    canUnlink: true,
    ...overrides,
  };
}

export function createSignInMethodsResponse(
  overrides: Partial<SignInMethodsResponse> = {},
): SignInMethodsResponse {
  return {
    items: [
      createSignInMethod(),
      createSignInMethod({
        id: "account-2",
        providerId: "mock-github",
        providerName: "GitHub",
        type: "github",
        linkedAt: "2026-11-25T08:00:00Z",
      }),
    ],
    ...overrides,
  };
}

export function createSignInMethodUnlinkResponse(
  overrides: Partial<SignInMethodUnlinkResponse> = {},
): SignInMethodUnlinkResponse {
  return {
    id: "account-1",
    unlinked: true,
    ...overrides,
  };
}

export function createConnectSignInMethodResponse(
  overrides: Partial<ConnectSignInMethodResponse> = {},
): ConnectSignInMethodResponse {
  return {
    url: "https://idp.example.test/authorize?state=mock-state",
    ...overrides,
  };
}

export function createMeResponse(overrides: Partial<MeResponse> = {}): MeResponse {
  return {
    email: "elena.sokolova@example.com",
    person: createPersonSummary(),
    role: "admin",
    locale: "en",
    theme: "system",
    owns: [10, 11],
    adminCount: 2,
    ...overrides,
  };
}

export function createTaskAccepted(overrides: Partial<TaskAccepted> = {}): TaskAccepted {
  return {
    taskId: 901,
    ...overrides,
  };
}

export function createTaskResponse(overrides: Partial<TaskResponse> = {}): TaskResponse {
  const status = overrides.status ?? "done";
  const operation = overrides.operation ?? "refresh_snapshot";
  const finishedAt = "2026-11-27T12:40:10Z";
  const result =
    operation === "check_connection"
      ? { ok: true, checkedAt: finishedAt, reachable: true, missingPermissions: [], warnings: [] }
      : { synced: 1 };
  return {
    id: 901,
    operation,
    status,
    attempts: status === "queued" ? 0 : 1,
    createdAt: MOCK_NOW,
    ...(status === "done"
      ? { result, finishedAt }
      : status === "failed"
        ? { error: "system_unavailable", finishedAt }
        : {}),
    ...overrides,
  };
}

export function createAdminSystemSummary(
  overrides: Partial<AdminSystemSummary> = {},
): AdminSystemSummary {
  return {
    code: "keycloak",
    name: "Keycloak",
    type: "keycloak",
    connection: { baseUrl: "https://idp.example.com", realm: "main" },
    reconcileCeiling: "enforce",
    effectiveCeiling: "observe",
    snapshotAt: MOCK_NOW,
    snapshotMissing: false,
    lastCheck: {
      ok: true,
      checkedAt: MOCK_NOW,
      warnings: [],
    },
    mark: 0,
    iconAt: "2026-11-27T12:00:00Z",
    owners: [createOwnerPerson()],
    ...overrides,
  };
}

export function createPanelSystem(overrides: Partial<PanelSystem> = {}): PanelSystem {
  return {
    id: 41,
    code: "gitlab-panel",
    name: "GitLab panel",
    type: "gitlab",
    status: "enabled",
    reconcileCeiling: "observe",
    connection: { baseUrl: "https://gitlab.example.com" },
    scope: { groups: ["platform"] },
    credentialRefs: { tokenEnv: "gitlab-panel.token" },
    lastCheckedAt: MOCK_NOW,
    lastCheckOk: true,
    secretStatus: { tokenEnv: "found" },
    revision: 1,
    ...overrides,
  };
}

export function createSnapshotObject(overrides: Partial<SnapshotObject> = {}): SnapshotObject {
  return {
    externalId: "kc-group-grafana-editor",
    kind: "group",
    name: "Grafana Editor",
    attrs: { path: "/grafana/editor", roles: ["editor"] },
    forbidden: false,
    seenAt: MOCK_NOW,
    ...overrides,
  };
}

export function createSystemObjectsResponse(
  overrides: Partial<SystemObjectsResponse> = {},
): SystemObjectsResponse {
  return {
    items: [createSnapshotObject()],
    nextCursor: null,
    snapshotAt: MOCK_NOW,
    snapshotMissing: false,
    ...overrides,
  };
}

export function createImportGroupPreviewItem(
  overrides: Partial<ImportGroupPreviewItem> = {},
): ImportGroupPreviewItem {
  return {
    path: "/grafana/viewer",
    name: "Grafana Viewer",
    state: "new",
    roles: ["viewer"],
    members: 6,
    ...overrides,
  };
}

export function createImportGroupsPreviewResponse(
  overrides: Partial<ImportGroupsPreviewResponse> = {},
): ImportGroupsPreviewResponse {
  return {
    system: "keycloak",
    snapshotAt: MOCK_NOW,
    snapshotMissing: false,
    groups: [createImportGroupPreviewItem()],
    ...overrides,
  };
}

export function createImportGroupsApplyResponse(
  overrides: Partial<ImportGroupsApplyResponse> = {},
): ImportGroupsApplyResponse {
  return {
    created: 1,
    skipped: 0,
    disappeared: [],
    ...overrides,
  };
}

function createImportMemberOrphan(overrides: Partial<ImportMemberOrphan> = {}): ImportMemberOrphan {
  return {
    entitlementId: 10,
    externalId: "kc-orphan-1",
    login: "alex.miller",
    reason: "no_email",
    ...overrides,
  };
}

export function createImportMembersPreviewResponse(
  overrides: Partial<ImportMembersPreviewResponse> = {},
): ImportMembersPreviewResponse {
  return {
    snapshotAt: MOCK_NOW,
    snapshotMissing: false,
    grants: [
      {
        entitlementId: 10,
        entitlementName: "Grafana Editor",
        count: 5,
        perpetual: false,
        defaultDays: 90,
      },
    ],
    orphans: [createImportMemberOrphan()],
    termRange: {
      perpetualCount: 0,
      minDays: 90,
      maxDays: 90,
    },
    ...overrides,
  };
}

export function createImportMembersApplyResponse(
  overrides: Partial<ImportMembersApplyResponse> = {},
): ImportMembersApplyResponse {
  return {
    created: 5,
    skipped: 0,
    byEntitlement: [{ entitlementId: 10, created: 5, skipped: 0 }],
    orphans: [createImportMemberOrphan()],
    emptyEntitlements: [],
    ...overrides,
  };
}

export function createDriftItem(overrides: Partial<DriftItem> = {}): DriftItem {
  const system = overrides.system ?? overrides.entitlement?.system ?? createSystemSummaryRef();
  const entitlement =
    "entitlement" in overrides
      ? overrides.entitlement
      : {
          id: 10,
          code: "grafana-editor",
          name: "Grafana Editor",
          system,
        };
  return {
    id: 401,
    kind: "extra",
    system,
    ...(entitlement !== undefined ? { entitlement } : {}),
    effectiveMode: "observe",
    managedBy: "dopusk",
    account: {
      id: 301,
      externalId: "kc-user-alex",
      login: "alex.miller",
      email: "alex.miller@example.com",
      personId: 3,
    },
    person: createPersonSummary({
      id: 3,
      login: "alex.miller",
      fullName: "Alex Miller",
    }),
    runId: 801,
    detectedAt: MOCK_NOW,
    isOwnAccount: false,
    ...overrides,
  };
}

export function createReconcileRun(overrides: Partial<ReconcileRun> = {}): ReconcileRun {
  return {
    id: 801,
    system: createSystemSummaryRef(),
    startedAt: "2026-11-27T12:35:00Z",
    finishedAt: MOCK_NOW,
    status: "done",
    ceiling: "observe",
    entitlementsChecked: 8,
    extraFound: 1,
    missingFound: 0,
    objectFound: 0,
    accountFound: 0,
    directRoleFound: 0,
    enforced: 0,
    ...overrides,
  };
}

export function createReconcileSummaryResponse(
  overrides: Partial<ReconcileSummaryResponse> = {},
): ReconcileSummaryResponse {
  return {
    systems: [
      {
        system: createSystemSummaryRef(),
        ceiling: "observe",
        lastRun: createReconcileRun(),
        snapshotAt: MOCK_NOW,
        snapshotMissing: false,
        openDriftCount: 1,
      },
    ],
    ...overrides,
  };
}

export function createDriftAcceptResponse(
  overrides: Partial<DriftAcceptResponse> = {},
): DriftAcceptResponse {
  return {
    drift: createDriftItem({
      resolvedAt: MOCK_NOW,
      resolution: "accepted",
      grantId: 109,
    }),
    grantId: 109,
    ...overrides,
  };
}

export function createEffectiveSettings(
  overrides: Partial<EffectiveSettingsResponse> = {},
): EffectiveSettingsResponse {
  return {
    requestForOthers: true,
    justificationRequired: {
      standard: false,
      privileged: true,
    },
    terms: {
      standard: {
        perpetualDefault: true,
        defaultDays: 90,
        maxDays: 180,
      },
      privileged: {
        perpetualDefault: false,
        defaultDays: 30,
        maxDays: 90,
      },
    },
    accessVisibility: "all",
    requestVisibility: "all",
    serviceIdentitiesEnabled: false,
    agentsEnabled: false,
    ...overrides,
  };
}

export function createAdminSettings(overrides: Partial<AdminSettings> = {}): AdminSettings {
  return {
    accessVisibility: "all",
    requestVisibility: "all",
    approvals: {
      standardMode: "owner_or_admin",
      privilegedRequired: 1,
      autoApproveOwnerRequests: false,
    },
    justification: "privileged",
    terms: {
      standard: {
        perpetualDefault: true,
        defaultDays: 90,
        maxDays: 180,
        reminderDays: [14, 3],
      },
      privileged: {
        perpetualDefault: false,
        defaultDays: 30,
        maxDays: 90,
        reminderDays: [7, 1],
      },
    },
    requestForOthers: "all",
    leadsManagementEnabled: false,
    agentsEnabled: false,
    serviceIdentitiesEnabled: false,
    autoCancelDays: 14,
    registration: { mode: "domain", allowedDomains: ["example.com"] },
    extensionWindowDays: 14,
    defaultLanguage: "en",
    telemetry: { enabled: true },
    recertificationEnabled: false,
    recertificationPeriodDays: 90,
    recertificationDueDays: 14,
    offboardingRequiresApproval: false,
    reconcileModeRequiresApproval: false,
    memberImportApproval: "off",
    peopleImportAuto: false,
    ...overrides,
  };
}

function createReadonlyConfigSummary(
  overrides: Partial<ReadonlyConfigSummary> = {},
): ReadonlyConfigSummary {
  return {
    systems: [
      {
        code: "keycloak",
        name: "Keycloak",
        type: "keycloak",
        reconcileCeiling: "enforce",
        effectiveCeiling: "observe",
        mark: 0,
        iconAt: "2026-11-27T12:00:00Z",
      },
      {
        code: "gitlab",
        name: "GitLab",
        type: "gitlab",
        reconcileCeiling: "observe",
        effectiveCeiling: "observe",
        mark: 1,
        iconAt: "2026-11-27T12:00:00Z",
      },
    ],
    notifyChannels: [{ name: "access-ops", adapter: "pachka" }],
    identitySystem: "keycloak",
    ...overrides,
  };
}

export function createAdminSettingsResponse(
  overrides: Partial<AdminSettingsResponse> = {},
): AdminSettingsResponse {
  return {
    settings: createAdminSettings(),
    revision: 1,
    config: createReadonlyConfigSummary(),
    telemetry: {
      status: "off",
      reason: "stand",
      receiver: "https://telemetry.dopusk.dev/v1/report",
      previewUsesSampleId: true,
      preview: {
        schema: 1,
        installationId: "00000000-0000-4000-8000-000000000000",
        version: null,
        deployment: "other",
        size: { people: "0", systems: "0", catalogItems: "0", activeGrants: "0" },
        connectors: {},
        reconcile: { off: "0", observe: "0", enforce: "0" },
      },
    },
    updatedAt: MOCK_NOW,
    updatedBy: {
      id: 2,
      login: "oleg.kuznetsov",
      fullName: "Oleg Kuznetsov",
    },
    ...overrides,
  };
}

export function createUpdateAdminSettingsResponse(
  overrides: Partial<UpdateAdminSettingsResponse> = {},
): UpdateAdminSettingsResponse {
  return {
    settings: createAdminSettings(),
    revision: 2,
    updatedAt: MOCK_NOW,
    updatedBy: {
      id: 1,
      login: "elena.sokolova",
      fullName: "Elena Sokolova",
    },
    ...overrides,
  };
}

export function createSetupState(overrides: Partial<SetupStateResponse> = {}): SetupStateResponse {
  return {
    openSteps: 2,
    systems: { total: 2, ready: 1 },
    catalog: {
      entitlements: 15,
      notRequestable: 12,
      withoutOwners: 4,
      bySystem: [{ system: "keycloak", entitlements: 15 }],
    },
    admins: 1,
    ...overrides,
  };
}

export function createSetupCompletion(
  overrides: Partial<CompleteSetupResponse> = {},
): CompleteSetupResponse {
  return {
    completedAt: MOCK_NOW,
    completedBy: {
      id: 1,
      login: "elena.sokolova",
      fullName: "Elena Sokolova",
    },
    ...overrides,
  };
}

export function createAuditEvent(overrides: Partial<AuditEvent> = {}): AuditEvent {
  return {
    id: 1001,
    occurredAt: MOCK_NOW,
    actorKind: "user",
    actorId: 1,
    actorLogin: "elena.sokolova",
    action: "grant.revoked",
    objectType: "access_grant",
    objectId: 101,
    correlationId: MOCK_CORRELATION_ID,
    details: {
      reason: "manual",
      entitlementCode: "grafana-editor",
    },
    ...overrides,
  };
}

export function createMetricsReport(
  overrides: Partial<MetricsReportResponse> = {},
): MetricsReportResponse {
  return {
    period: {
      from: "2026-11-01T00:00:00Z",
      to: MOCK_NOW,
    },
    requestToGrantDuration: {
      medianMs: 45_000,
      p90Ms: 120_000,
      maxMs: 240_000,
    },
    approvalToGrantDuration: {
      medianMs: 15_000,
      p90Ms: 40_000,
      maxMs: 90_000,
    },
    activeGrants: {
      total: 42,
      withExpiry: 14,
      perpetual: 28,
    },
    approverCoverage: {
      requestTotal: 30,
      requestWithApprover: 30,
      importedTotal: 12,
    },
    revocationDuration: {
      expiryMedianMs: 12_000,
      offboardingMedianMs: 25_000,
    },
    driftByWeek: [
      {
        weekStart: "2026-11-23",
        extra: 2,
        missing: 1,
        object: 0,
      },
    ],
    catalogChangesCount: 4,
    importCounts: {
      orphans: 1,
      extra: 2,
    },
    manualStepsPerRequest: 0,
    ...overrides,
  };
}

export function createErrorEnvelope(
  code: ErrorCode,
  overrides: Partial<ErrorEnvelope> = {},
  reason?: RejectionReason,
): ErrorEnvelope {
  return {
    code,
    message: code === "internal" ? "Internal server error" : `Mock ${code} error`,
    ...(reason ? { details: { reason } } : {}),
    ...overrides,
  };
}

export function createRecertificationCampaign(
  overrides: Partial<RecertificationCampaign> = {},
): RecertificationCampaign {
  return {
    id: 71,
    title: "Quarterly access review",
    scope: { kind: "all" },
    status: "open",
    dueAt: "2026-12-11T12:40:00Z",
    createdBy: { id: 2, login: "oleg.kuznetsov", fullName: "Oleg Kuznetsov" },
    createdAt: MOCK_NOW,
    counts: { total: 12, pending: 9, confirmed: 2, revoked: 1, skipped: 0 },
    ...overrides,
  };
}

export function createRecertificationItem(
  overrides: Partial<RecertificationItem> = {},
): RecertificationItem {
  return {
    id: 801,
    campaignId: 71,
    campaignTitle: "Quarterly access review",
    campaignDueAt: "2026-12-11T12:40:00Z",
    status: "pending",
    grant: {
      id: 101,
      status: "active",
      level: "developer",
      validFrom: "2026-09-01T09:00:00Z",
    },
    person: createPersonSummary(),
    entitlement: { id: 10, code: "grafana-editor", name: "Grafana Editor" },
    system: { id: 1, ...createSystemSummaryRef() },
    createdAt: MOCK_NOW,
    ...overrides,
  };
}

export function createServiceIdentity(overrides: Partial<ServiceIdentity> = {}): ServiceIdentity {
  return {
    id: 41,
    login: "ci-deploy",
    fullName: "CI Deploy Bot",
    status: "active",
    owner: createPersonSummary(),
    purpose: "Automated deployment pipeline",
    createdAt: MOCK_NOW,
    ...overrides,
  };
}
