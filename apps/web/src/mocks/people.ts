import type {
  LinkExternalAccountBody,
  OffboardingPlan,
  OffboardingProgress,
  OffboardOwnershipTransfer,
  PersonCard,
  PersonDirectoryItem,
} from "@dopusk/contract";
import {
  createErrorEnvelope,
  createExternalAccount,
  createGitLabSystemRef,
  createOffboardingPlan,
  createOffboardingProgress,
  createPersonCard,
  createPersonDirectoryItem,
  createPersonGrant,
  createPersonHistoryEntry,
  createPersonSummary,
  createRequestDetail,
  createSecondPersonSummary,
  createSystemSummaryRef,
} from "@dopusk/contract/testing";
import { HttpResponse, http } from "msw";
import { getDevAdminSettings } from "./adminHandlers";
import { getMockScenario } from "./controller";
import { getDemoPersonById, matchesMockPersonSearch, withDemoDirectory } from "./demoPeople";
import { githubMockSystem } from "./githubHandlers";
import { getMockGrantLevelChange } from "./requestsHandlers";

const grafanaSystem = createSystemSummaryRef({
  code: "grafana",
  name: "Grafana",
  mark: 2,
  iconAt: undefined,
});

const keycloakSystem = createSystemSummaryRef();
const gitlabSystem = createGitLabSystemRef();

const PERSON_1 = createPersonDirectoryItem({
  id: 1,
  login: "elena.sokolova",
  fullName: "Elena Sokolova",
  kind: "employee",
  status: "active",
  title: "Staff Engineer",
  team: "Platform",
  email: "elena.sokolova@example.com",
});

const PERSON_2 = createPersonDirectoryItem({
  id: 2,
  login: "oleg.kuznetsov",
  fullName: "Oleg Kuznetsov",
  kind: "employee",
  status: "active",
  title: "Engineering Manager",
  team: "Platform",
  email: "oleg.kuznetsov@example.com",
});

const PERSON_3 = createPersonDirectoryItem({
  id: 3,
  login: "alex.contractor",
  fullName: "Alex Miller",
  kind: "guest",
  status: "active",
  title: "Security Consultant",
  team: "External",
  email: "alex.miller@example.com",
});

const PERSON_4 = createPersonDirectoryItem({
  id: 4,
  login: "roman.grigoryev",
  fullName: "Roman Grigoryev",
  kind: "employee",
  status: "pending",
  title: "Backend Developer",
  team: "Core",
  email: "roman.grigoryev@example.com",
});

const PERSON_5 = createPersonDirectoryItem({
  id: 5,
  login: "svc-gitlab-runner",
  fullName: "GitLab CI Runner",
  kind: "service",
  status: "active",
  team: "Infrastructure",
  email: "svc-runner@example.com",
});

const PERSON_6 = createPersonDirectoryItem({
  id: 6,
  login: "timur.akhmetov",
  fullName: "Timur Akhmetov",
  kind: "employee",
  status: "disabled",
  title: "QA Engineer",
  team: "Quality",
  email: "timur.akhmetov@example.com",
});

const PERSON_7 = createPersonDirectoryItem({
  id: 7,
  login: "maria.orlova",
  fullName: "Maria Orlova",
  kind: "employee",
  status: "active",
  title: "SRE Lead",
  team: "Infrastructure",
  email: "maria.orlova@example.com",
});

const PERSON_8 = createPersonDirectoryItem({
  id: 8,
  login: "dmitry.volkov",
  fullName: "Dmitry Volkov",
  kind: "employee",
  status: "active",
  title: "Product Engineer",
  team: "Core",
  email: "dmitry.volkov@example.com",
});

const PERSON_9 = createPersonDirectoryItem({
  id: 9,
  login: "svetlana.lebedeva",
  fullName: "Svetlana Lebedeva",
  kind: "legacy",
  status: "active",
  title: "Data Analyst",
  team: "Analytics",
  email: "svetlana.lebedeva@example.com",
});

const PERSON_16 = createPersonDirectoryItem({
  id: 16,
  login: "oleg.kuznetsov.old",
  fullName: "Oleg Kuznetsov (legacy)",
  kind: "legacy",
  status: "disabled",
  title: "Engineering Manager",
  team: "Platform",
  email: undefined,
  mergedInto: createSecondPersonSummary(),
});

const MOCK_PEOPLE_DIRECTORY: readonly PersonDirectoryItem[] = [
  PERSON_1,
  PERSON_2,
  PERSON_3,
  PERSON_4,
  PERSON_5,
  PERSON_6,
  PERSON_7,
  PERSON_8,
  PERSON_9,
  PERSON_16,
];

export function getMockPeopleDirectory(): readonly PersonDirectoryItem[] {
  return withDemoDirectory(MOCK_PEOPLE_DIRECTORY);
}

export function getMockPersonById(id: number): PersonDirectoryItem | undefined {
  return MOCK_PEOPLE_DIRECTORY.find((item) => item.id === id) ?? getDemoPersonById(id);
}

function buildMockPersonCard(item: PersonDirectoryItem): PersonCard {
  const approver = createPersonSummary({
    id: PERSON_2.id,
    login: PERSON_2.login,
    fullName: PERSON_2.fullName,
    kind: PERSON_2.kind,
    status: PERSON_2.status,
    title: PERSON_2.title,
    team: PERSON_2.team,
  });

  if (item.id === 1) {
    return createPersonCard({
      person: {
        ...item,
        createdAt: "2026-09-15T08:00:00Z",
      },
      owns: [
        {
          id: 11,
          code: "gitlab-core",
          name: "Core Repository",
          system: gitlabSystem,
          inherited: false,
        },
      ],
      ownedSystems: [],
      grants: [
        createPersonGrant({
          id: 101,
          entitlement: {
            id: 10,
            code: "grafana-editor",
            name: "Grafana Editor",
            system: grafanaSystem,
          },
          status: "active",
          origin: "request",
          validFrom: "2026-10-01T10:00:00Z",
          expiresAt: "2026-12-08T00:00:00Z",
          approvedBy: [approver],
        }),
        createPersonGrant({
          id: 102,
          entitlement: {
            id: 12,
            code: "backend-developers",
            name: "Backend Developer",
            system: gitlabSystem,
          },
          status: "active",
          origin: "import",
          validFrom: "2026-09-15T08:00:00Z",
          expiresAt: undefined,
          approvedBy: [],
        }),
      ],
      history: [
        createPersonHistoryEntry({
          id: 703,
          kind: "extension",
          at: "2026-11-24T11:20:00Z",
          requestId: 215,
          requestKind: "access",
          entitlement: {
            id: 10,
            code: "grafana-editor",
            name: "Grafana Editor",
            system: grafanaSystem,
          },
          actor: item,
          approvedBy: [approver],
          status: "provisioned",
        }),
        createPersonHistoryEntry({
          id: 702,
          kind: "grant",
          at: "2026-10-01T10:05:00Z",
          requestId: 214,
          requestKind: "access",
          entitlement: {
            id: 10,
            code: "grafana-editor",
            name: "Grafana Editor",
            system: grafanaSystem,
          },
          actor: item,
          approvedBy: [approver],
          status: "active",
        }),
        createPersonHistoryEntry({
          id: 701,
          kind: "request",
          at: "2026-10-01T09:50:00Z",
          requestId: 214,
          requestKind: "access",
          entitlement: {
            id: 10,
            code: "grafana-editor",
            name: "Grafana Editor",
            system: grafanaSystem,
          },
          actor: item,
          status: "pending",
        }),
      ],
      authUser: {
        id: "user-1",
        role: "admin",
        banned: false,
      },
      accounts: [
        createExternalAccount({
          id: 301,
          system: keycloakSystem,
          externalId: "kc-elena-sokolova",
          login: item.login,
          email: item.email,
          personId: item.id,
          identitySystem: true,
          directRoles: [
            { role: "client:grafana:editor", inCatalog: true },
            { role: "realm:portal-legacy", inCatalog: false },
          ],
        }),
        createExternalAccount({
          id: 302,
          system: gitlabSystem,
          externalId: "gl-101",
          login: item.login,
          email: item.email,
          personId: item.id,
          createdByDopusk: false,
        }),
      ],
    });
  }

  if (item.mergedInto) {
    return createPersonCard({
      person: {
        ...item,
        createdAt: "2026-07-01T09:00:00Z",
        disabledAt: "2026-11-10T12:00:00Z",
      },
      owns: [],
      grants: [],
      history: [],
      authUser: undefined,
      accounts: [],
      offboarding: undefined,
    });
  }

  if (item.id === 6) {
    return createPersonCard({
      person: {
        ...item,
        createdAt: "2026-08-10T09:00:00Z",
        disabledAt: "2026-11-20T15:30:00Z",
      },
      owns: [],
      grants: [],
      history: [
        createPersonHistoryEntry({
          id: 760,
          kind: "revocation",
          at: "2026-11-20T15:31:00Z",
          requestId: 299,
          requestKind: "offboarding",
          entitlement: {
            id: 10,
            code: "grafana-editor",
            name: "Grafana Editor",
            system: grafanaSystem,
          },
          actor: createSecondPersonSummary(),
          revokeReason: "offboarding",
          status: "revoked",
        }),
      ],
      authUser: {
        id: "user-6",
        role: "user",
        banned: true,
        banReason: "Offboarded",
      },
      accounts: [
        createExternalAccount({
          id: 361,
          system: keycloakSystem,
          externalId: "kc-timur-akhmetov",
          login: item.login,
          email: item.email,
          personId: item.id,
          identitySystem: true,
          disabledAt: "2026-11-20T15:31:00Z",
        }),
      ],
      offboarding: createOffboardingProgress({
        requestId: 299,
        status: "completed",
        startedAt: "2026-11-20T15:30:00Z",
        closedAt: "2026-11-20T15:31:00Z",
        accounts: [
          {
            accountId: 361,
            system: keycloakSystem,
            login: item.login,
            status: "done",
          },
        ],
        grants: [
          {
            grantId: 199,
            entitlementId: 10,
            entitlementName: "Grafana Editor",
            system: grafanaSystem,
            status: "revoked",
          },
        ],
      }),
    });
  }

  const baseGrants =
    item.status === "pending"
      ? []
      : [
          createPersonGrant({
            id: item.id === PERSON_7.id ? 204 : 110 + item.id,
            entitlement: {
              id: 11,
              code: "gitlab-core",
              name: "Core Repository",
              system: gitlabSystem,
            },
            status: "active",
            level: item.id === PERSON_7.id ? "maintainer" : "developer",
            origin: item.kind === "service" ? "bootstrap" : "request",
            validFrom: "2026-10-15T10:00:00Z",
            expiresAt: item.kind === "guest" ? "2026-12-10T00:00:00Z" : undefined,
            approvedBy: item.kind === "service" ? [] : [approver],
          }),
          ...(item.id === 2 || item.id === 3
            ? [
                createPersonGrant({
                  id: 120 + item.id,
                  entitlement: {
                    id: 10,
                    code: "grafana-editor",
                    name: "Grafana Editor",
                    system: grafanaSystem,
                  },
                  status: "active",
                  origin: "request",
                  validFrom: "2026-10-20T10:00:00Z",
                  expiresAt: "2026-12-15T00:00:00Z",
                  approvedBy: [approver],
                }),
              ]
            : []),
        ];

  const baseAccounts =
    item.status === "pending"
      ? []
      : [
          createExternalAccount({
            id: 310 + item.id,
            system: keycloakSystem,
            externalId: `kc-${item.login}`,
            login: item.login,
            email: item.email,
            personId: item.id,
            identitySystem: true,
            ...(item.id === 2
              ? {
                  directRoles: [
                    { role: "realm:dashboard-editor", inCatalog: true },
                    { role: "realm:legacy-support", inCatalog: false },
                    { role: "realm:ops-bundle", inCatalog: false },
                  ],
                }
              : {}),
          }),
          ...(item.id === 2 || item.id === 3
            ? [
                createExternalAccount({
                  id: 320 + item.id,
                  system: gitlabSystem,
                  externalId: `gl-${item.id}`,
                  login: item.login,
                  email: item.email,
                  personId: item.id,
                  createdByDopusk: false,
                  ...(item.id === 3 ? { missingInSnapshot: true as const } : {}),
                }),
              ]
            : []),
        ];

  return createPersonCard({
    person: {
      ...item,
      createdAt: "2026-10-02T09:00:00Z",
    },
    owns:
      item.id === 2
        ? [
            {
              id: 10,
              code: "grafana-editor",
              name: "Grafana Editor",
              system: grafanaSystem,
              inherited: false,
            },
            {
              id: 11,
              code: "gitlab-core",
              name: "Core Repository",
              system: gitlabSystem,
              inherited: true,
            },
          ]
        : [],
    ownedSystems: item.id === 2 ? [gitlabSystem] : [],
    grants: baseGrants,
    history: [
      createPersonHistoryEntry({
        id: 720 + item.id,
        kind: item.status === "pending" ? "request" : "grant",
        at: "2026-11-18T14:15:00Z",
        requestId: 210 + item.id,
        requestKind: item.status === "pending" ? "onboarding" : "access",
        entitlement: {
          id: 11,
          code: "gitlab-core",
          name: "Core Repository",
          system: gitlabSystem,
        },
        actor: item,
        approvedBy: item.status === "pending" ? undefined : [approver],
        status: item.status === "pending" ? "pending" : "active",
      }),
    ],
    authUser:
      item.kind === "service" || item.status === "pending"
        ? undefined
        : {
            id: `user-${item.id}`,
            role: item.id === 7 ? "admin" : "user",
            banned: false,
          },
    accounts: baseAccounts,
  });
}

const statefulCards = new Map<number, PersonCard>();

export function getLoadedPersonGrant(id: number) {
  for (const card of statefulCards.values()) {
    const grant = card.grants.find((item) => item.id === id);
    if (grant) return { grant, person: card.person };
  }
}
const offboardPollStep = new Map<number, number>();
const offboardingPlans = new Map<number, OffboardingPlan>();
let nextOffboardingPlanId = 71;
const revokingGrantPolls = new Map<number, number>();
let nextOffboardRequestId = 310;
let nextHistoryEntryId = 850;
let nextTaskId = 950;

export function getMockPersonEdits(
  id: number,
): Partial<Pick<PersonDirectoryItem, "fullName" | "title" | "team">> | undefined {
  const person = statefulCards.get(id)?.person;
  const fixture = person && getMockPersonById(id);
  if (!person || !fixture) return undefined;
  return {
    ...(person.fullName !== fixture.fullName ? { fullName: person.fullName } : {}),
    ...(person.title !== fixture.title ? { title: person.title } : {}),
    ...(person.team !== fixture.team ? { team: person.team } : {}),
  };
}

export function resetPeopleMockState(): void {
  statefulCards.clear();
  offboardPollStep.clear();
  offboardingPlans.clear();
  nextOffboardingPlanId = 71;
  revokingGrantPolls.clear();
  nextOffboardRequestId = 310;
  nextHistoryEntryId = 850;
  nextTaskId = 950;
}

function getOrCreateCard(id: number): PersonCard | undefined {
  const existing = statefulCards.get(id);
  if (existing) return existing;
  const match = getMockPersonById(id);
  if (!match) return undefined;
  const built = buildMockPersonCard(match);
  statefulCards.set(id, built);
  return built;
}

function advanceStatefulCard(id: number, card: PersonCard): PersonCard {
  let nextCard = card;

  // Advance individual manual revocations
  let grantUpdated = false;
  const nextGrants = nextCard.grants.map((grant) => {
    if (grant.status !== "revoking" || !revokingGrantPolls.has(grant.id)) return grant;
    const count = (revokingGrantPolls.get(grant.id) ?? 0) + 1;
    revokingGrantPolls.set(grant.id, count);
    // First GET after POST keeps "revoking" visible; second poll completes revocation
    if (count >= 2) {
      grantUpdated = true;
      revokingGrantPolls.delete(grant.id);
      return { ...grant, status: "revoked" as const };
    }
    return grant;
  });
  if (grantUpdated) {
    const newlyRevoked = nextGrants.filter(
      (g, i) => g.status === "revoked" && nextCard.grants[i]?.status === "revoking",
    );
    nextCard = {
      ...nextCard,
      grants: nextGrants,
      history: [
        ...newlyRevoked.map((g) =>
          createPersonHistoryEntry({
            id: nextHistoryEntryId++,
            kind: "revocation",
            at: new Date().toISOString(),
            entitlement: g.entitlement,
            actor: createPersonSummary(),
            revokeReason: "manual",
            status: "revoked",
          }),
        ),
        ...nextCard.history,
      ],
    };
  }

  // Advance offboarding progress across polls (first GET after POST/retry keeps queued/revoking visible)
  if (nextCard.offboarding && nextCard.offboarding.status === "in_progress") {
    const step = (offboardPollStep.get(id) ?? 0) + 1;
    offboardPollStep.set(id, step);

    let offboarding: OffboardingProgress = nextCard.offboarding;
    if (step === 2) {
      // Accounts finish first (simulate partial failure for person 3 on first pass)
      const simulateFailure = id === 3;
      offboarding = {
        ...offboarding,
        accounts: offboarding.accounts.map((acc, idx) =>
          acc.status === "queued"
            ? simulateFailure && idx === offboarding.accounts.length - 1
              ? { ...acc, status: "failed", error: "system_unavailable" }
              : { ...acc, status: "done" }
            : acc,
        ),
      };
    } else if (step >= 3 && step !== 11) {
      // Remaining accounts & grants complete
      const hasFailedAccount = offboarding.accounts.some((acc) => acc.status === "failed");
      offboarding = {
        ...offboarding,
        accounts: offboarding.accounts.map((acc) =>
          acc.status === "queued" ? { ...acc, status: "done" } : acc,
        ),
        grants: offboarding.grants.map((g) =>
          g.status === "revoking" || g.status === "pending" ? { ...g, status: "revoked" } : g,
        ),
        status: hasFailedAccount ? "failed" : "completed",
        ...(hasFailedAccount ? {} : { closedAt: new Date().toISOString() }),
      };
    }

    const doneAccountIds = new Set(
      offboarding.accounts.filter((a) => a.status === "done").map((a) => a.accountId),
    );
    const revokedGrantIds = new Set(
      offboarding.grants.filter((g) => g.status === "revoked").map((g) => g.grantId),
    );
    const nowIso = new Date().toISOString();

    nextCard = {
      ...nextCard,
      offboarding,
      accounts: nextCard.accounts?.map((a) =>
        doneAccountIds.has(a.id) && !a.disabledAt ? { ...a, disabledAt: nowIso } : a,
      ),
      grants: nextCard.grants.map((g) =>
        revokedGrantIds.has(g.id) ? { ...g, status: "revoked" } : g,
      ),
    };
  }

  statefulCards.set(id, nextCard);
  return nextCard;
}

function isMockAdmin(): boolean {
  try {
    return window.sessionStorage.getItem("dopusk.mockRole") !== "user";
  } catch {
    return true;
  }
}

function stripEmail(item: PersonDirectoryItem): PersonDirectoryItem {
  const { email: _email, ...rest } = item;
  return rest;
}

const mockAccount = createExternalAccount({
  id: 9810,
  system: {
    code: githubMockSystem.code,
    name: githubMockSystem.name,
    mark: githubMockSystem.mark,
  },
  login: "casey-dev",
  externalId: "8121",
  personId: undefined,
  email: undefined,
  createdByDopusk: false,
});
let mockAccountPersonId: number | undefined;

function executeMockOffboarding(id: number, card: PersonCard, justification: string) {
  const nowIso = new Date().toISOString();
  const requestId = nextOffboardRequestId++;
  const accounts = (card.accounts ?? []).map((acc) => ({
    accountId: acc.id,
    system: acc.system,
    login: acc.login,
    status: acc.disabledAt ? ("done" as const) : ("queued" as const),
  }));
  const activeOrPendingGrants = card.grants.filter((g) => g.status !== "revoked");
  const grants = activeOrPendingGrants.map((g) => ({
    grantId: g.id,
    entitlementId: g.entitlement.id,
    entitlementName: g.entitlement.name,
    system: g.entitlement.system,
    status: "revoking" as const,
  }));

  const offboarding: OffboardingProgress = {
    requestId,
    status: accounts.length === 0 && grants.length === 0 ? "completed" : "in_progress",
    startedAt: nowIso,
    ...(accounts.length === 0 && grants.length === 0 ? { closedAt: nowIso } : {}),
    accounts,
    grants,
  };

  offboardPollStep.set(id, 0);
  statefulCards.set(id, {
    ...card,
    owns: [],
    ownedSystems: [],
    person: {
      ...card.person,
      status: "disabled",
      disabledAt: nowIso,
    },
    authUser: card.authUser
      ? {
          ...card.authUser,
          banned: true,
          banReason: "Offboarded",
        }
      : undefined,
    grants: card.grants.map((g) => (g.status === "revoked" ? g : { ...g, status: "revoking" })),
    offboarding,
  });

  return createRequestDetail({
    id: requestId,
    kind: "offboarding",
    beneficiary: card.person,
    justification,
    status: offboarding.status,
    createdAt: nowIso,
  });
}

function openPlanFor(id: number): OffboardingPlan | Response {
  if (!isMockAdmin()) {
    return HttpResponse.json(
      createErrorEnvelope("forbidden", { details: { reason: "visibility" } }),
      { status: 403 },
    );
  }
  if (id === 1) {
    return HttpResponse.json(
      createErrorEnvelope("forbidden", { details: { reason: "own_account" } }),
      { status: 403 },
    );
  }
  return (
    offboardingPlans.get(id) ??
    HttpResponse.json(createErrorEnvelope("conflict", {}, "offboarding_not_open"), { status: 409 })
  );
}

function completeMockPlan(plan: OffboardingPlan): OffboardingPlan {
  const card = getOrCreateCard(plan.personId);
  offboardingPlans.delete(plan.personId);
  const request = card
    ? executeMockOffboarding(plan.personId, card, plan.justification)
    : undefined;
  return { ...plan, status: "completed", ...(request ? { requestId: request.id } : {}) };
}

export const devPeopleHandlers = [
  http.get("*/api/admin/external-accounts", ({ request }) => {
    if (!isMockAdmin()) {
      return HttpResponse.json(
        createErrorEnvelope("forbidden", { details: { reason: "admin_required" } }),
        { status: 403 },
      );
    }
    const query = new URL(request.url).searchParams;
    const { id, externalId, login, system } = mockAccount;
    const matched =
      mockAccountPersonId === undefined &&
      query.get("system") === system.code &&
      query.get("login")?.trim().toLowerCase() === login;
    return HttpResponse.json({ account: matched ? { id, login, externalId } : null });
  }),

  http.post("*/api/admin/external-accounts/:id/link", async ({ params, request }) => {
    if (Number(params.id) !== mockAccount.id) return undefined;
    const { personId } = (await request.json()) as LinkExternalAccountBody;
    const card = getOrCreateCard(personId);
    if (!card) return HttpResponse.json(createErrorEnvelope("not_found"), { status: 404 });
    mockAccountPersonId = personId;
    statefulCards.set(personId, {
      ...card,
      accounts: [...(card.accounts ?? []), { ...mockAccount, personId, manualLink: true }],
    });
    return HttpResponse.json({ id: mockAccount.id });
  }),

  http.delete("*/api/admin/external-accounts/:id/link", ({ params, request }) => {
    const accountId = Number(params.id);
    if (accountId === mockAccount.id && mockAccountPersonId !== undefined) {
      const card = getOrCreateCard(mockAccountPersonId);
      if (card) {
        statefulCards.set(mockAccountPersonId, {
          ...card,
          accounts: card.accounts?.filter(({ id }) => id !== mockAccount.id),
        });
      }
      mockAccountPersonId = undefined;
      return HttpResponse.json({ id: mockAccount.id });
    }
    const personIdParam = new URL(request.url).searchParams.get("personId");
    const targetPersonId = personIdParam ? Number(personIdParam) : Number.NaN;
    if (!Number.isFinite(targetPersonId)) return undefined;
    const card = getOrCreateCard(targetPersonId);
    const account = card?.accounts?.find(({ id }) => id === accountId);
    if (!card) return undefined;
    if (targetPersonId === PERSON_1.id && !account) {
      return HttpResponse.json(
        createErrorEnvelope("forbidden", { details: { reason: "own_account" } }),
        { status: 403 },
      );
    }
    if (!account) return undefined;
    if (account.identitySystem) {
      return HttpResponse.json(
        createErrorEnvelope("forbidden", { details: { reason: "identity_system_manual_link" } }),
        { status: 403 },
      );
    }
    if (targetPersonId === PERSON_1.id) {
      if (!account.canSelfUnlink) {
        return HttpResponse.json(
          createErrorEnvelope("forbidden", { details: { reason: "own_account" } }),
          { status: 403 },
        );
      }
    } else if (!account.manualLink && !account.missingInSnapshot) {
      return HttpResponse.json(
        createErrorEnvelope("conflict", { details: { reason: "account_link_not_manual" } }),
        { status: 409 },
      );
    }
    statefulCards.set(targetPersonId, {
      ...card,
      accounts: card.accounts?.filter(({ id }) => id !== accountId),
    });
    return HttpResponse.json({ id: accountId });
  }),

  http.get("*/api/people", ({ request }) => {
    if (getMockScenario() !== "default") return undefined;

    const admin = isMockAdmin();
    const search = new URL(request.url).searchParams;
    const q = search.get("q")?.trim().toLowerCase() ?? "";
    const status = search.get("status");
    const kind = search.get("kind");
    const includeMerged = search.get("includeMerged") === "true";

    const items = getMockPeopleDirectory().map((base) => {
      const card = statefulCards.get(base.id);
      return card
        ? {
            ...base,
            fullName: card.person.fullName,
            title: card.person.title,
            team: card.person.team,
            status: card.person.status,
            ...(card.person.mergedInto ? { mergedInto: card.person.mergedInto } : {}),
          }
        : base;
    });

    const filtered = items
      .filter((item) => {
        if (!includeMerged && item.mergedInto) return false;
        if (status && item.status !== status) return false;
        if (kind && item.kind !== kind) return false;
        return (
          !q ||
          matchesMockPersonSearch(q, {
            fullName: item.fullName,
            login: item.login,
            email: admin ? item.email : undefined,
          })
        );
      })
      .map((item) => (admin ? item : stripEmail(item)));

    const limit = Number(search.get("limit") ?? "50");
    const itemsPerPage = Number.isInteger(limit) && limit > 0 ? Math.min(100, limit) : 50;
    const cursor = Number(search.get("cursor") ?? "0");
    const offset = Number.isInteger(cursor) && cursor >= 0 ? cursor : 0;
    const next = offset + itemsPerPage;
    return HttpResponse.json({
      items: filtered.slice(offset, next),
      nextCursor: next < filtered.length ? String(next) : null,
    });
  }),

  http.get("*/api/people/duplicates", () => {
    if (getMockScenario() !== "default") return undefined;
    if (!isMockAdmin()) {
      return HttpResponse.json(
        createErrorEnvelope("forbidden", { details: { reason: "admin_required" } }),
        { status: 403 },
      );
    }

    const leftCard = statefulCards.get(PERSON_2.id);
    const rightCard = statefulCards.get(PERSON_9.id);
    if (leftCard?.person.mergedInto || rightCard?.person.mergedInto) {
      return HttpResponse.json({ items: [] });
    }

    return HttpResponse.json({
      items: [
        {
          leftPerson: leftCard
            ? {
                ...PERSON_2,
                fullName: leftCard.person.fullName,
                title: leftCard.person.title,
                team: leftCard.person.team,
                status: leftCard.person.status,
              }
            : PERSON_2,
          rightPerson: rightCard
            ? {
                ...PERSON_9,
                fullName: rightCard.person.fullName,
                title: rightCard.person.title,
                team: rightCard.person.team,
                status: rightCard.person.status,
              }
            : PERSON_9,
          reasons: ["shared_email"],
          matchedEmails: PERSON_2.email ? [PERSON_2.email] : [],
        },
      ],
    });
  }),

  http.get("*/api/people/:id", ({ params }) => {
    if (getMockScenario() !== "default") return undefined;

    const id = Number(params.id);
    const card = getOrCreateCard(id);
    if (!card) {
      return HttpResponse.json(createErrorEnvelope("not_found"), { status: 404 });
    }

    const state = advanceStatefulCard(id, card);
    const plan = offboardingPlans.get(id);
    const updated = {
      ...state,
      ...(plan ? { offboardingPlan: plan } : {}),
      grants: state.grants.map((grant) => ({
        ...grant,
        level: getMockGrantLevelChange(grant.id).level ?? grant.level,
      })),
    };
    const admin = isMockAdmin();
    if (admin) {
      return HttpResponse.json(updated);
    }

    const { email: _email, ...personWithoutEmail } = updated.person;
    return HttpResponse.json({
      ...updated,
      person: personWithoutEmail,
      authUser: undefined,
      accounts: undefined,
      offboarding: undefined,
      offboardingPlan: undefined,
    });
  }),

  http.post("*/api/people/:id/offboard", async ({ params, request }) => {
    if (getMockScenario() !== "default") return undefined;
    if (!isMockAdmin()) {
      return HttpResponse.json(
        createErrorEnvelope("forbidden", { details: { reason: "visibility" } }),
        {
          status: 403,
        },
      );
    }

    const id = Number(params.id);
    if (id === 1) {
      return HttpResponse.json(
        createErrorEnvelope("forbidden", { details: { reason: "own_account" } }),
        {
          status: 403,
        },
      );
    }

    const card = getOrCreateCard(id);
    if (!card) {
      return HttpResponse.json(createErrorEnvelope("not_found"), { status: 404 });
    }

    const body = (await request.json().catch(() => ({}))) as {
      justification?: string;
      ownershipTransfer?: OffboardOwnershipTransfer;
      effectiveAt?: string;
    };
    const justification = body.justification?.trim() ?? "";
    if (!justification) {
      return HttpResponse.json(
        createErrorEnvelope("validation", {
          details: { issues: [{ path: "justification", message: "Justification is required" }] },
        }),
        { status: 400 },
      );
    }

    const transfer = body.ownershipTransfer;
    if (transfer) {
      const recipientIds = new Set<number>();
      if (transfer.defaultToPersonId !== undefined) recipientIds.add(transfer.defaultToPersonId);
      for (const entry of transfer.systems ?? []) recipientIds.add(entry.toPersonId);
      for (const entry of transfer.entitlements ?? []) recipientIds.add(entry.toPersonId);

      for (const recipientId of recipientIds) {
        if (recipientId === id) {
          return HttpResponse.json(
            createErrorEnvelope("validation", {
              details: {
                issues: [
                  {
                    path: "ownershipTransfer",
                    message: "Recipient must differ from the offboarded person",
                  },
                ],
              },
            }),
            { status: 422 },
          );
        }
        const recipientCard = getOrCreateCard(recipientId);
        if (!recipientCard) {
          return HttpResponse.json(
            createErrorEnvelope("validation", {
              details: {
                issues: [{ path: "ownershipTransfer", message: `Person ${recipientId} not found` }],
              },
            }),
            { status: 422 },
          );
        }
        if (recipientCard.person.mergedInto) {
          return HttpResponse.json(
            createErrorEnvelope("conflict", {
              details: { reason: "person_merged", personId: recipientId },
            }),
            { status: 409 },
          );
        }
        if (recipientCard.person.status === "disabled") {
          return HttpResponse.json(
            createErrorEnvelope("conflict", {
              details: { reason: "person_disabled", personId: recipientId },
            }),
            { status: 409 },
          );
        }
        if (recipientCard.person.status !== "active") {
          return HttpResponse.json(
            createErrorEnvelope("validation", {
              details: {
                issues: [
                  {
                    path: "ownershipTransfer",
                    message: `Person ${recipientCard.person.login} is not active`,
                  },
                ],
              },
            }),
            { status: 422 },
          );
        }
      }

      const systemMap = new Map(
        (transfer.systems ?? []).map((entry) => [entry.systemCode, entry.toPersonId]),
      );
      const entMap = new Map(
        (transfer.entitlements ?? []).map((entry) => [entry.entitlementId, entry.toPersonId]),
      );

      for (const ownedSys of card.ownedSystems ?? []) {
        const toPersonId = systemMap.get(ownedSys.code) ?? transfer.defaultToPersonId;
        if (toPersonId === undefined) continue;
        const recipientCard = getOrCreateCard(toPersonId);
        if (!recipientCard) continue;
        const existingSystems = recipientCard.ownedSystems ?? [];
        const nextOwnedSystems = existingSystems.some((s) => s.code === ownedSys.code)
          ? existingSystems
          : [...existingSystems, ownedSys];
        statefulCards.set(toPersonId, {
          ...recipientCard,
          ownedSystems: nextOwnedSystems,
        });
      }

      for (const ownedEnt of card.owns.filter((entry) => !entry.inherited)) {
        const toPersonId = entMap.get(ownedEnt.id) ?? transfer.defaultToPersonId;
        if (toPersonId === undefined) continue;
        const recipientCard = getOrCreateCard(toPersonId);
        if (!recipientCard) continue;
        const nextOwns = recipientCard.owns.some((o) => o.id === ownedEnt.id)
          ? recipientCard.owns
          : [...recipientCard.owns, { ...ownedEnt, inherited: false }];
        statefulCards.set(toPersonId, {
          ...recipientCard,
          owns: nextOwns,
        });
      }
    }

    const effectiveAt = body.effectiveAt ? new Date(body.effectiveAt) : undefined;
    const deferred = effectiveAt !== undefined && effectiveAt.getTime() > Date.now();
    const requiresApproval = getDevAdminSettings().settings.offboardingRequiresApproval;
    if (requiresApproval || deferred) {
      if (offboardingPlans.has(id)) {
        return HttpResponse.json(createErrorEnvelope("conflict", {}, "offboarding_already_open"), {
          status: 409,
        });
      }
      // The mock plays the requesting admin as a second person so the signed-in admin can approve.
      const second = createSecondPersonSummary();
      const plan = createOffboardingPlan({
        id: nextOffboardingPlanId++,
        personId: id,
        status: requiresApproval ? "pending_approval" : "scheduled",
        justification,
        initiatedBy: { id: second.id, login: second.login, fullName: second.fullName },
        createdAt: new Date().toISOString(),
        ...(effectiveAt ? { effectiveAt: effectiveAt.toISOString() } : {}),
        ...(transfer ? { ownershipTransfer: transfer } : {}),
      });
      offboardingPlans.set(id, plan);
      return HttpResponse.json(plan, { status: 202 });
    }

    return HttpResponse.json(executeMockOffboarding(id, card, justification), { status: 201 });
  }),

  http.post("*/api/people/:id/offboard/approve", async ({ params, request }) => {
    if (getMockScenario() !== "default") return undefined;
    const open = openPlanFor(Number(params.id));
    if (open instanceof Response) return open;
    if (open.status !== "pending_approval") {
      return HttpResponse.json(createErrorEnvelope("conflict", {}, "offboarding_not_pending"), {
        status: 409,
      });
    }
    const body = (await request.json()) as {
      planId: number;
      effectiveAt: string | null;
      ownershipTransfer: OffboardOwnershipTransfer | null;
    };
    if (
      body.planId !== open.id ||
      body.effectiveAt !== (open.effectiveAt ?? null) ||
      JSON.stringify(body.ownershipTransfer) !== JSON.stringify(open.ownershipTransfer ?? null)
    ) {
      return HttpResponse.json(createErrorEnvelope("conflict", {}, "stale_revision"), {
        status: 409,
      });
    }
    const me = createPersonSummary();
    const approved: OffboardingPlan = {
      ...open,
      approvedBy: { id: me.id, login: me.login, fullName: me.fullName },
      approvedAt: new Date().toISOString(),
    };
    const effectiveAt = approved.effectiveAt ? new Date(approved.effectiveAt) : undefined;
    if (effectiveAt && effectiveAt.getTime() > Date.now()) {
      const scheduled: OffboardingPlan = { ...approved, status: "scheduled" };
      offboardingPlans.set(open.personId, scheduled);
      return HttpResponse.json(scheduled, { status: 200 });
    }
    return HttpResponse.json(completeMockPlan(approved), { status: 200 });
  }),

  http.post("*/api/people/:id/offboard/reject", ({ params }) => {
    if (getMockScenario() !== "default") return undefined;
    const open = openPlanFor(Number(params.id));
    if (open instanceof Response) return open;
    if (open.status !== "pending_approval") {
      return HttpResponse.json(createErrorEnvelope("conflict", {}, "offboarding_not_pending"), {
        status: 409,
      });
    }
    offboardingPlans.delete(open.personId);
    return HttpResponse.json({ ...open, status: "rejected" }, { status: 200 });
  }),

  http.post("*/api/people/:id/offboard/cancel", ({ params }) => {
    if (getMockScenario() !== "default") return undefined;
    const open = openPlanFor(Number(params.id));
    if (open instanceof Response) return open;
    offboardingPlans.delete(open.personId);
    return HttpResponse.json({ ...open, status: "cancelled" }, { status: 200 });
  }),

  http.post("*/api/people/:id/offboard/reschedule", async ({ params, request }) => {
    if (getMockScenario() !== "default") return undefined;
    const open = openPlanFor(Number(params.id));
    if (open instanceof Response) return open;
    if (open.status !== "scheduled") {
      return HttpResponse.json(createErrorEnvelope("conflict", {}, "offboarding_not_scheduled"), {
        status: 409,
      });
    }
    const body = (await request.json().catch(() => ({}))) as {
      effectiveAt?: string;
      ownershipTransfer?: OffboardOwnershipTransfer;
    };
    const {
      blockedReason: _reason,
      blockedPerson: _person,
      approvedBy,
      approvedAt,
      ...rest
    } = open;
    const pending = getDevAdminSettings().settings.offboardingRequiresApproval;
    const rescheduled: OffboardingPlan = {
      ...rest,
      status: pending ? "pending_approval" : "scheduled",
      ...(!pending && approvedBy ? { approvedBy } : {}),
      ...(!pending && approvedAt ? { approvedAt } : {}),
      ...(body.effectiveAt ? { effectiveAt: body.effectiveAt } : {}),
      ...(body.ownershipTransfer ? { ownershipTransfer: body.ownershipTransfer } : {}),
    };
    if (
      !pending &&
      rescheduled.effectiveAt &&
      new Date(rescheduled.effectiveAt).getTime() <= Date.now()
    ) {
      return HttpResponse.json(completeMockPlan(rescheduled), { status: 200 });
    }
    offboardingPlans.set(open.personId, rescheduled);
    return HttpResponse.json(rescheduled, { status: 200 });
  }),

  http.post("*/api/people/:id/offboard/retry", ({ params }) => {
    if (getMockScenario() !== "default") return undefined;
    if (!isMockAdmin()) {
      return HttpResponse.json(
        createErrorEnvelope("forbidden", { details: { reason: "visibility" } }),
        {
          status: 403,
        },
      );
    }

    const id = Number(params.id);
    const card = getOrCreateCard(id);
    if (!card?.offboarding) {
      return HttpResponse.json(createErrorEnvelope("not_found"), { status: 404 });
    }

    const tasks: number[] = [];
    const nextAccounts = card.offboarding.accounts.map((acc) => {
      if (acc.status === "failed") {
        tasks.push(nextTaskId++);
        return { ...acc, status: "queued" as const, error: undefined };
      }
      return acc;
    });
    const nextGrants = card.offboarding.grants.map((g) => {
      if (g.status === "failed") {
        tasks.push(nextTaskId++);
        return { ...g, status: "revoking" as const, error: undefined };
      }
      return g;
    });

    // Hold queued state for the immediate GET after retry (step 11), then resolve cleanly on step 12
    offboardPollStep.set(id, 10);
    statefulCards.set(id, {
      ...card,
      offboarding: {
        ...card.offboarding,
        status: "in_progress",
        accounts: nextAccounts,
        grants: nextGrants,
      },
    });

    return HttpResponse.json({ tasks }, { status: 202 });
  }),

  http.patch("*/api/admin/people/:id", async ({ params, request }) => {
    if (getMockScenario() !== "default") return undefined;
    if (!isMockAdmin()) {
      return HttpResponse.json(
        createErrorEnvelope("forbidden", { details: { reason: "admin_required" } }),
        { status: 403 },
      );
    }

    const id = Number(params.id);
    const card = getOrCreateCard(id);
    if (!card) {
      return HttpResponse.json(createErrorEnvelope("not_found"), { status: 404 });
    }

    const body = (await request.json().catch(() => ({}))) as {
      fullName?: unknown;
      title?: unknown;
      team?: unknown;
    };

    if (
      body.fullName !== undefined &&
      (typeof body.fullName !== "string" || body.fullName.trim().length === 0)
    ) {
      return HttpResponse.json(
        createErrorEnvelope("validation", {
          details: { issues: [{ path: "fullName", message: "Full name must not be empty" }] },
        }),
        { status: 422 },
      );
    }

    const nextFullName =
      typeof body.fullName === "string" ? body.fullName.trim() : card.person.fullName;
    const nextTitle =
      body.title === undefined
        ? card.person.title
        : typeof body.title === "string" && body.title.trim().length > 0
          ? body.title.trim()
          : undefined;
    const nextTeam =
      body.team === undefined
        ? card.person.team
        : typeof body.team === "string" && body.team.trim().length > 0
          ? body.team.trim()
          : undefined;

    const updatedPerson = {
      ...card.person,
      fullName: nextFullName,
      title: nextTitle,
      team: nextTeam,
    };

    statefulCards.set(id, {
      ...card,
      person: updatedPerson,
    });

    const { createdAt: _createdAt, disabledAt: _disabledAt, ...directoryItem } = updatedPerson;
    return HttpResponse.json(directoryItem);
  }),

  http.post("*/api/people/:id/reactivate", ({ params }) => {
    if (getMockScenario() !== "default") return undefined;
    if (!isMockAdmin()) {
      return HttpResponse.json(
        createErrorEnvelope("forbidden", { details: { reason: "admin_required" } }),
        { status: 403 },
      );
    }

    const id = Number(params.id);
    if (id === 1) {
      return HttpResponse.json(
        createErrorEnvelope("forbidden", { details: { reason: "own_account" } }),
        { status: 403 },
      );
    }

    const card = getOrCreateCard(id);
    if (!card) {
      return HttpResponse.json(createErrorEnvelope("not_found"), { status: 404 });
    }

    if (card.person.status !== "disabled") {
      return HttpResponse.json(createErrorEnvelope("conflict"), { status: 409 });
    }

    const previousStatus = card.person.status;
    const userUnblocked = Boolean(card.authUser?.banned);
    const disabledAccounts = (card.accounts ?? []).filter((a) => Boolean(a.disabledAt));
    const accountsReenabled = disabledAccounts.length;

    statefulCards.set(id, {
      ...card,
      person: {
        ...card.person,
        status: "active",
        disabledAt: undefined,
      },
      offboarding: undefined,
      authUser: card.authUser
        ? {
            ...card.authUser,
            banned: false,
            banReason: undefined,
          }
        : undefined,
      accounts: card.accounts?.map((a) => (a.disabledAt ? { ...a, disabledAt: undefined } : a)),
    });

    return HttpResponse.json({
      personId: id,
      login: card.person.login,
      previousStatus,
      userUnblocked,
      accountsReenabled,
    });
  }),

  http.post("*/api/grants/:id/revoke", async ({ params, request }) => {
    if (getMockScenario() !== "default") return undefined;
    const body = (await request.json().catch(() => ({}))) as {
      giveUp?: boolean;
      comment?: string;
    };
    if (body.giveUp === true) {
      return undefined;
    }

    const grantId = Number(params.id);
    for (const personItem of MOCK_PEOPLE_DIRECTORY) {
      const card = getOrCreateCard(personItem.id);
      if (!card) continue;
      const target = card.grants.find((g) => g.id === grantId);
      if (!target) continue;

      revokingGrantPolls.set(grantId, 0);
      statefulCards.set(personItem.id, {
        ...card,
        grants: card.grants.map((g) =>
          g.id === grantId ? { ...g, status: "revoking" as const } : g,
        ),
      });

      return HttpResponse.json({
        id: grantId,
        status: "revoking" as const,
        revokeReason: "manual" as const,
      });
    }

    return undefined;
  }),
];
