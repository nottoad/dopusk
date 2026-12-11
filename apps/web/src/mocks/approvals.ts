import type { ApprovalQueueItem, DecidedApprovalItem, PersonSummary } from "@dopusk/contract";
import {
  createApprovalQueueItem,
  createDecidedApprovalItem,
  createGitLabSystemRef,
  createItemDecisionResponse,
  createPersonSummary,
  createSecondPersonSummary,
  createSystemSummaryRef,
} from "@dopusk/contract/testing";
import { HttpResponse, http } from "msw";
import { getMockScenario } from "./controller";
import { mockLevelApprovals } from "./requestsHandlers";

const HOURS_MS = 3_600_000;
const DAYS_MS = 24 * HOURS_MS;

function hoursAgoIso(hours: number): string {
  return new Date(Date.now() - hours * HOURS_MS).toISOString();
}

function daysFromNowIso(days: number): string {
  return new Date(Date.now() + days * DAYS_MS).toISOString();
}

const dmitryPerson: PersonSummary = {
  id: 3,
  login: "dmitry.volkov",
  fullName: "Dmitry Volkov",
  kind: "employee",
  status: "active",
  title: "SRE Lead",
  team: "Infrastructure",
};

const annaPerson: PersonSummary = {
  id: 4,
  login: "anna.smirnova",
  fullName: "Anna Smirnova",
  kind: "employee",
  status: "active",
  title: "Backend Engineer",
  team: "Core",
};

const olegPerson = createSecondPersonSummary();
const elenaPerson = createPersonSummary();
const pavelPerson: PersonSummary = {
  id: 11,
  login: "pavel.morozov",
  fullName: "Pavel Morozov",
  kind: "guest",
  status: "pending",
  title: "Security Auditor",
  team: "External",
};

const grafanaSystem = {
  code: "grafana",
  name: "Grafana",
  mark: 3,
};

const sonarqubeSystem = {
  code: "sonarqube",
  name: "SonarQube",
  mark: 2,
};

const vaultSystem = {
  code: "vault",
  name: "Vault",
  mark: 4,
};

function createInitialQueue(): ApprovalQueueItem[] {
  const twoDaysAgo = hoursAgoIso(50);
  const fiveHoursAgo = hoursAgoIso(5);
  const oneHourAgo = hoursAgoIso(1);

  return [
    createApprovalQueueItem({
      itemId: 501,
      requestId: 214,
      requestCreatedAt: twoDaysAgo,
      justification: "Need Grafana and GitLab access for Q4 observability rollout",
      author: elenaPerson,
      beneficiary: elenaPerson,
      entitlement: {
        id: 10,
        code: "grafana-editor",
        name: "Grafana Editor",
        system: grafanaSystem,
        approvalClass: "standard",
      },
      kind: "grant",
      requestedUntil: daysFromNowIso(90),
      step: 1,
      stepsTotal: 1,
      isOwn: true,
    }),
    createApprovalQueueItem({
      itemId: 502,
      level: "maintainer",
      requestId: 214,
      requestCreatedAt: twoDaysAgo,
      justification: "Need Grafana and GitLab access for Q4 observability rollout",
      author: elenaPerson,
      beneficiary: elenaPerson,
      entitlement: {
        id: 11,
        code: "gitlab-core",
        name: "Core Repository",
        system: createGitLabSystemRef(),
        approvalClass: "privileged",
      },
      kind: "grant",
      requestedUntil: undefined,
      step: 2,
      stepsTotal: 2,
      isOwn: true,
    }),
    createApprovalQueueItem({
      itemId: 505,
      requestId: 216,
      requestCreatedAt: fiveHoursAgo,
      justification: "Adding Elena as code quality reviewer for SonarQube",
      author: dmitryPerson,
      beneficiary: elenaPerson,
      entitlement: {
        id: 13,
        code: "sonar-analysts",
        name: "Quality Analyst",
        system: sonarqubeSystem,
        approvalClass: "standard",
      },
      kind: "grant",
      requestedUntil: undefined,
      step: 1,
      stepsTotal: 1,
      isOwn: true,
    }),
    createApprovalQueueItem({
      itemId: 509,
      requestId: 218,
      requestCreatedAt: fiveHoursAgo,
      justification: "Dashboard editor and core repo access for sprint",
      author: elenaPerson,
      beneficiary: dmitryPerson,
      entitlement: {
        id: 13,
        code: "sonar-analysts",
        name: "Quality Analyst",
        system: sonarqubeSystem,
        approvalClass: "standard",
      },
      kind: "grant",
      requestedUntil: undefined,
      step: 1,
      stepsTotal: 1,
      isOwn: true,
    }),
    createApprovalQueueItem({
      itemId: 516,
      requestId: 224,
      requestKind: "onboarding",
      requestCreatedAt: oneHourAgo,
      justification: "External security audit for Q4 compliance",
      author: olegPerson,
      beneficiary: pavelPerson,
      entitlement: {
        id: 12,
        code: "prod-k8s",
        name: "Production K8s Admin",
        system: createSystemSummaryRef(),
        approvalClass: "privileged",
      },
      kind: "grant",
      requestedUntil: undefined,
      step: 2,
      stepsTotal: 2,
      isOwn: false,
    }),
    createApprovalQueueItem({
      itemId: 517,
      requestId: 224,
      requestKind: "onboarding",
      requestCreatedAt: oneHourAgo,
      justification: "External security audit for Q4 compliance",
      author: olegPerson,
      beneficiary: pavelPerson,
      entitlement: {
        id: 13,
        code: "sonar-analysts",
        name: "Quality Analyst",
        system: sonarqubeSystem,
        approvalClass: "standard",
      },
      kind: "grant",
      requestedUntil: undefined,
      step: 1,
      stepsTotal: 1,
      isOwn: false,
    }),
    ...Array.from({ length: 50 }, (_, index) => {
      const itemId = 1001 + index;
      const requestId = 1001 + index;
      return createApprovalQueueItem({
        itemId,
        requestId,
        requestCreatedAt: oneHourAgo,
        justification: `Access request ${requestId}`,
        author: olegPerson,
        beneficiary: olegPerson,
        entitlement: {
          id: 50 + index,
          code: `queue-role-${itemId}`,
          name: `Queue Access ${itemId}`,
          system: grafanaSystem,
          approvalClass: "standard",
        },
        kind: "grant",
        requestedUntil: daysFromNowIso(30),
        step: 1,
        stepsTotal: 1,
        isOwn: false,
      });
    }),
  ];
}

function createInitialNoApprover(): ApprovalQueueItem[] {
  return [
    createApprovalQueueItem({
      itemId: 506,
      requestId: 225,
      requestCreatedAt: hoursAgoIso(26),
      justification: "Emergency production audit",
      author: olegPerson,
      beneficiary: olegPerson,
      entitlement: {
        id: 15,
        code: "vault-prod-read",
        name: "Vault Production Read",
        system: vaultSystem,
        approvalClass: "privileged",
      },
      kind: "grant",
      requestedUntil: daysFromNowIso(14),
      step: 2,
      stepsTotal: 2,
      isOwn: false,
    }),
  ];
}

function createInitialDecided(): DecidedApprovalItem[] {
  return [
    createDecidedApprovalItem({
      item: createApprovalQueueItem({
        itemId: 491,
        level: "developer",
        requestId: 209,
        requestCreatedAt: hoursAgoIso(8),
        justification: "Release hotfix verification",
        author: dmitryPerson,
        beneficiary: dmitryPerson,
        entitlement: {
          id: 11,
          code: "gitlab-core",
          name: "Core Repository",
          system: createGitLabSystemRef(),
          approvalClass: "privileged",
        },
        kind: "grant",
        requestedUntil: undefined,
        step: 1,
        stepsTotal: 2,
      }),
      decision: "approved",
      comment: undefined,
      decidedAt: hoursAgoIso(3),
    }),
    createDecidedApprovalItem({
      item: createApprovalQueueItem({
        itemId: 492,
        requestId: 205,
        requestCreatedAt: hoursAgoIso(30),
        justification: "Need admin access to adjust CI variables",
        author: annaPerson,
        beneficiary: annaPerson,
        entitlement: {
          id: 16,
          code: "gitlab-admin",
          name: "GitLab Group Admin",
          system: createGitLabSystemRef(),
          approvalClass: "privileged",
        },
        kind: "grant",
        requestedUntil: daysFromNowIso(30),
        step: 1,
        stepsTotal: 1,
      }),
      decision: "rejected",
      comment: "Use Maintainer role for CI variables instead of Group Admin.",
      decidedAt: hoursAgoIso(24),
    }),
    ...Array.from({ length: 53 }, (_, index) => {
      const itemId = 2001 + index;
      return createDecidedApprovalItem({
        item: createApprovalQueueItem({
          itemId,
          requestId: itemId,
          requestCreatedAt: hoursAgoIso(48),
          justification: `Historical decision ${itemId}`,
          author: dmitryPerson,
          beneficiary: dmitryPerson,
          entitlement: {
            id: 200 + index,
            code: `decided-role-${itemId}`,
            name: `Decided Access ${itemId}`,
            system: createGitLabSystemRef(),
            approvalClass: "standard",
          },
          kind: "grant",
          requestedUntil: undefined,
          step: 1,
          stepsTotal: 1,
        }),
        decision: "approved",
        comment: undefined,
        decidedAt: hoursAgoIso(36),
      });
    }),
  ];
}

let queueItems = createInitialQueue();
const noApproverItems = createInitialNoApprover();
let decidedItems = createInitialDecided();

export const approvalsDevHandlers = [
  http.get("*/api/approvals", ({ request }) => {
    if (getMockScenario() !== "default") return undefined;
    const sp = new URL(request.url).searchParams;
    const limitRaw = Number(sp.get("limit") ?? "50");
    const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(100, limitRaw) : 50;
    const cursorRaw = Number(sp.get("cursor") ?? "0");
    const offset = Number.isInteger(cursorRaw) && cursorRaw >= 0 ? cursorRaw : 0;
    const items = [...mockLevelApprovals(), ...queueItems];
    const slice = items.slice(offset, offset + limit);
    const nextCursor = offset + slice.length < items.length ? String(offset + slice.length) : null;
    return HttpResponse.json({
      items: slice,
      nextCursor,
      noApprover: offset === 0 ? noApproverItems : undefined,
    });
  }),

  http.get("*/api/approvals/decided", ({ request }) => {
    if (getMockScenario() !== "default") return undefined;
    const sp = new URL(request.url).searchParams;
    const limitRaw = Number(sp.get("limit") ?? "50");
    const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(100, limitRaw) : 50;
    const cursorRaw = Number(sp.get("cursor") ?? "0");
    const offset = Number.isInteger(cursorRaw) && cursorRaw >= 0 ? cursorRaw : 0;
    const slice = decidedItems.slice(offset, offset + limit);
    const nextCursor =
      offset + slice.length < decidedItems.length ? String(offset + slice.length) : null;
    return HttpResponse.json({
      items: slice,
      nextCursor,
    });
  }),

  http.post("*/api/request-items/:id/decision", async ({ params, request }) => {
    if (getMockScenario() !== "default") return undefined;
    const itemId = Number(params.id);
    const target = queueItems.find((item) => item.itemId === itemId);

    if (!target) {
      if (mockLevelApprovals().some((item) => item.itemId === itemId)) return undefined;
      return HttpResponse.json(
        {
          code: "conflict",
          message: "Item already decided",
          details: { reason: "already_decided", person: olegPerson.fullName },
        },
        { status: 409 },
      );
    }

    if (target.isOwn) {
      return HttpResponse.json(
        {
          code: "forbidden",
          message: "Cannot decide own request",
          details: { reason: "own_request" },
        },
        { status: 403 },
      );
    }

    const body = (await request.json().catch(() => ({}))) as {
      decision?: unknown;
      comment?: unknown;
    };
    const decision = body.decision === "rejected" ? "rejected" : "approved";
    const comment = typeof body.comment === "string" ? body.comment.trim() : undefined;

    if (decision === "rejected" && (!comment || comment.length < 10)) {
      return HttpResponse.json(
        {
          code: "validation",
          message: "Comment must be at least 10 characters",
          details: {
            issues: [{ path: "comment", message: "Comment must be at least 10 characters" }],
          },
        },
        { status: 422 },
      );
    }

    queueItems = queueItems.filter((item) => item.itemId !== itemId);
    decidedItems = [
      {
        item: target,
        decision,
        comment: comment && comment.length > 0 ? comment : undefined,
        decidedAt: new Date().toISOString(),
      },
      ...decidedItems,
    ];

    const response = createItemDecisionResponse();
    return HttpResponse.json({
      ...response,
      step: target.step,
      item: {
        ...response.item,
        id: target.itemId,
        entitlement: {
          ...target.entitlement,
          approvalsRequired: target.stepsTotal,
        },
        kind: target.kind,
        grantId: target.grantId,
        requestedUntil: target.requestedUntil,
        status: decision,
        stepsTotal: target.stepsTotal,
      },
    });
  }),
];
