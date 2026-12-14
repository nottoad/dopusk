import type {
  ApprovalQueueItem,
  OnboardingCreateBody,
  PersonSummary,
  RequestDetail,
  RequestItemDetail,
  RequestListItem,
  TaskResponse,
} from "@dopusk/contract";
import { archiveRequestBodySchema } from "@dopusk/contract";
import {
  createErrorEnvelope,
  createGitLabSystemRef,
  createPersonSummary,
  createRequestDetail,
  createRequestItemDetail,
  createSecondPersonSummary,
  createSystemSummaryRef,
  createTaskAccepted,
  createTaskResponse,
  MOCK_NOW,
} from "@dopusk/contract/testing";
import { HttpResponse, http } from "msw";
import { DEMO_ARCHIVE_ID_BASE, recordArchivedRequest } from "./auditHandlers";
import { BASE_CATALOG_ITEMS } from "./catalogHandlers";
import { getMockScenario } from "./controller";
import { matchesMockPersonSearch, mockPersonEmail, mockPersonLogin } from "./demoPeople";
import { getMockPeopleDirectory } from "./people";
import { getMockActor } from "./sessionHandlers";

const FINAL_ITEM_STATUSES = new Set(["failed", "cancelled", "rejected", "provisioned"]);

function evaluateMockArchivability(detail: RequestDetail): {
  archivable: boolean;
  commentRequired: boolean;
} {
  if (detail.archivedAt) {
    return { archivable: false, commentRequired: false };
  }
  if (detail.kind === "offboarding") {
    return {
      archivable: detail.status === "completed" && Boolean(detail.closedAt),
      commentRequired: false,
    };
  }
  if (detail.kind !== "access" && detail.kind !== "onboarding") {
    return { archivable: false, commentRequired: false };
  }
  if (
    detail.items.length === 0 ||
    !detail.items.every((item) => FINAL_ITEM_STATUSES.has(item.status))
  ) {
    return { archivable: false, commentRequired: false };
  }
  if (detail.kind === "onboarding") {
    if (!detail.accountStep || detail.accountStep.status === "creating") {
      return { archivable: false, commentRequired: false };
    }
    if (
      detail.accountStep.status === "awaiting_approval" &&
      detail.items.some((item) => item.status === "provisioned")
    ) {
      return { archivable: false, commentRequired: false };
    }
  }
  const hasFailed =
    detail.items.some((item) => item.status === "failed") ||
    detail.accountStep?.status === "failed";
  return { archivable: true, commentRequired: hasFailed };
}

function mayMockArchiveRequest(detail: RequestDetail): boolean {
  const actor = getMockActor();
  return (
    actor.role === "admin" ||
    detail.author.id === actor.person.id ||
    detail.beneficiary.id === actor.person.id
  );
}

const ELENA = createPersonSummary();
const OLEG = createSecondPersonSummary();
const DMITRY: PersonSummary = createPersonSummary({
  id: 3,
  login: "dmitry.volkov",
  fullName: "Dmitry Volkov",
  title: "Backend Engineer",
  team: "Core",
});
const ANNA: PersonSummary = createPersonSummary({
  id: 4,
  login: "anna.smirnova",
  fullName: "Anna Smirnova",
  title: "Platform Lead",
  team: "Infrastructure",
});
const ROMAN: PersonSummary = createPersonSummary({
  id: 5,
  login: "roman.grigoriev",
  fullName: "Roman Grigoriev",
  kind: "employee",
  status: "active",
  title: "QA Engineer",
  team: "Quality",
});
const TIMUR: PersonSummary = createPersonSummary({
  id: 6,
  login: "timur.akhmetov",
  fullName: "Timur Akhmetov",
  kind: "employee",
  status: "disabled",
  title: "Product Designer",
  team: "Design",
});
const KIRA: PersonSummary = createPersonSummary({
  id: 10,
  login: "kira.novikova",
  fullName: "Kira Novikova",
  kind: "employee",
  status: "pending",
  title: "Frontend Engineer",
  team: "Web",
});
const PAVEL: PersonSummary = createPersonSummary({
  id: 11,
  login: "pavel.morozov",
  fullName: "Pavel Morozov",
  kind: "guest",
  status: "pending",
  title: "Security Auditor",
  team: "External",
});

const KEYCLOAK_SYS = createSystemSummaryRef();
const GITLAB_SYS = createGitLabSystemRef();
const SONAR_SYS = createSystemSummaryRef({
  code: "sonarqube",
  name: "SonarQube",
  mark: 7,
  iconAt: undefined,
});
const VPN_SYS = createSystemSummaryRef({
  code: "vpn",
  name: "Corporate VPN",
  mark: 4,
  iconAt: undefined,
});

function buildInitialRequests(): Map<number, RequestDetail> {
  const map = new Map<number, RequestDetail>();

  map.set(
    DEMO_ARCHIVE_ID_BASE,
    createRequestDetail({
      id: DEMO_ARCHIVE_ID_BASE,
      author: ELENA,
      beneficiary: ELENA,
      status: "failed",
      canCancel: false,
      justification: "Access for a completed project",
      createdAt: "2026-11-29T11:00:00Z",
      items: [
        createRequestItemDetail({
          id: DEMO_ARCHIVE_ID_BASE + 1,
          status: "failed",
          canCancel: false,
          canDecide: false,
          timeline: [{ stage: "failed", reason: "system_denied" }],
        }),
      ],
    }),
  );

  // #214: partially decided + granting failure (3 items)
  map.set(
    214,
    createRequestDetail({
      id: 214,
      kind: "access",
      author: ELENA,
      beneficiary: ELENA,
      justification: "Need Grafana and GitLab access for Q4 observability rollout",
      status: "failed",
      createdAt: "2026-11-27T09:00:00Z",
      canCancel: false,
      items: [
        createRequestItemDetail({
          id: 501,
          entitlement: {
            id: 10,
            code: "grafana-editor",
            name: "Grafana Editor",
            system: KEYCLOAK_SYS,
            approvalClass: "standard",
            approvalsRequired: 1,
          },
          status: "provisioned",
          canCancel: false,
          canDecide: false,
          decisions: [
            {
              step: 1,
              approver: OLEG,
              decision: "approved",
              decidedAt: "2026-11-27T09:15:00Z",
            },
          ],
          timeline: [
            { stage: "submitted", at: "2026-11-27T09:00:00Z", actor: ELENA },
            {
              stage: "approved",
              step: 1,
              at: "2026-11-27T09:15:00Z",
              actor: OLEG,
            },
            { stage: "provisioning", at: "2026-11-27T09:15:05Z" },
            { stage: "provisioned", at: "2026-11-27T09:16:00Z" },
          ],
        }),
        createRequestItemDetail({
          id: 502,
          level: "maintainer",
          entitlement: {
            id: 11,
            code: "gitlab-core",
            name: "Core Repository",
            system: GITLAB_SYS,
            approvalClass: "privileged",
            approvalsRequired: 2,
          },
          status: "pending",
          currentStep: 2,
          stepsTotal: 2,
          currentApprovers: { kind: "admins", people: [ANNA] },
          canCancel: false,
          canDecide: false,
          decisions: [
            {
              step: 1,
              approver: OLEG,
              decision: "approved",
              decidedAt: "2026-11-27T09:20:00Z",
            },
          ],
          timeline: [
            { stage: "submitted", at: "2026-11-27T09:00:00Z", actor: ELENA },
            {
              stage: "approved",
              step: 1,
              at: "2026-11-27T09:20:00Z",
              actor: OLEG,
            },
            {
              stage: "awaiting_approval",
              step: 2,
              stepsTotal: 2,
              approvers: { kind: "admins", people: [ANNA] },
            },
          ],
        }),
        createRequestItemDetail({
          id: 503,
          entitlement: {
            id: 12,
            code: "platform-maintainer",
            name: "Platform Maintainer",
            system: GITLAB_SYS,
            approvalClass: "privileged",
            approvalsRequired: 2,
          },
          grantId: 801,
          status: "failed",
          stepsTotal: 2,
          canCancel: false,
          canDecide: false,
          decisions: [
            {
              step: 1,
              approver: OLEG,
              decision: "approved",
              decidedAt: "2026-11-27T09:10:00Z",
            },
            {
              step: 2,
              approver: ANNA,
              decision: "approved",
              decidedAt: "2026-11-27T09:22:00Z",
            },
          ],
          timeline: [
            { stage: "submitted", at: "2026-11-27T09:00:00Z", actor: ELENA },
            {
              stage: "approved",
              step: 1,
              at: "2026-11-27T09:10:00Z",
              actor: OLEG,
            },
            {
              stage: "approved",
              step: 2,
              at: "2026-11-27T09:22:00Z",
              actor: ANNA,
            },
            { stage: "provisioning", at: "2026-11-27T09:23:00Z" },
            {
              stage: "failed",
              at: "2026-11-27T09:26:00Z",
              reason: "group_missing",
            },
          ],
        }),
      ],
    }),
  );

  // #215: Extension request, all pending, requester can cancel
  map.set(
    215,
    createRequestDetail({
      id: 215,
      kind: "access",
      author: ELENA,
      beneficiary: ELENA,
      justification: "Continuing incident support rotation next quarter",
      status: "pending",
      createdAt: "2026-11-28T10:15:00Z",
      canCancel: true,
      items: [
        createRequestItemDetail({
          id: 504,
          kind: "extension",
          grantId: 101,
          entitlement: {
            id: 10,
            code: "grafana-editor",
            name: "Grafana Editor",
            system: KEYCLOAK_SYS,
            approvalClass: "standard",
            approvalsRequired: 1,
          },
          status: "pending",
          canCancel: true,
          canDecide: false,
          currentApprovers: { kind: "owners", people: [OLEG] },
        }),
      ],
    }),
  );

  // #216: Sent FOR Elena by Dmitry ("For me" tab, cannot cancel)
  map.set(
    216,
    createRequestDetail({
      id: 216,
      kind: "access",
      author: DMITRY,
      beneficiary: ELENA,
      justification: "Adding Elena as code quality reviewer for SonarQube",
      status: "pending",
      createdAt: "2026-11-28T11:30:00Z",
      canCancel: false,
      items: [
        createRequestItemDetail({
          id: 505,
          entitlement: {
            id: 13,
            code: "sonar-analysts",
            name: "Quality Analyst",
            system: SONAR_SYS,
            approvalClass: "standard",
            approvalsRequired: 1,
          },
          status: "pending",
          canCancel: false,
          canDecide: false,
          currentApprovers: { kind: "owners", people: [OLEG] },
        }),
      ],
    }),
  );

  // #217: Sent by Oleg for Dmitry — awaiting Elena's decision ("Needs your decision")
  map.set(
    217,
    createRequestDetail({
      id: 217,
      kind: "access",
      author: OLEG,
      beneficiary: DMITRY,
      justification: "Dmitry is joining on-call backend rotation",
      status: "pending",
      createdAt: "2026-11-28T14:00:00Z",
      canCancel: false,
      items: [
        createRequestItemDetail({
          id: 506,
          entitlement: {
            id: 11,
            code: "gitlab-core",
            name: "Core Repository",
            system: GITLAB_SYS,
            approvalClass: "privileged",
            approvalsRequired: 2,
          },
          status: "pending",
          currentStep: 1,
          stepsTotal: 2,
          canCancel: false,
          canDecide: true,
          currentApprovers: { kind: "admins", people: [ELENA, ANNA] },
        }),
      ],
    }),
  );

  // #218: Partially decided with rejection + comment + pending item
  map.set(
    218,
    createRequestDetail({
      id: 218,
      kind: "access",
      author: ELENA,
      beneficiary: DMITRY,
      justification: "Dashboard editor and core repo access for sprint",
      status: "in_progress",
      createdAt: "2026-11-26T16:00:00Z",
      canCancel: false,
      items: [
        createRequestItemDetail({
          id: 507,
          entitlement: {
            id: 10,
            code: "grafana-editor",
            name: "Grafana Editor",
            system: KEYCLOAK_SYS,
            approvalClass: "standard",
            approvalsRequired: 1,
          },
          status: "provisioned",
          canCancel: false,
          canDecide: false,
          decisions: [
            {
              step: 1,
              approver: OLEG,
              decision: "approved",
              decidedAt: "2026-11-26T16:30:00Z",
            },
          ],
          timeline: [
            { stage: "submitted", at: "2026-11-26T16:00:00Z", actor: ELENA },
            { stage: "approved", step: 1, at: "2026-11-26T16:30:00Z", actor: OLEG },
            { stage: "provisioned", at: "2026-11-26T16:31:00Z" },
          ],
        }),
        createRequestItemDetail({
          id: 508,
          entitlement: {
            id: 12,
            code: "platform-maintainer",
            name: "Platform Maintainer",
            system: GITLAB_SYS,
            approvalClass: "privileged",
            approvalsRequired: 2,
          },
          status: "rejected",
          stepsTotal: 2,
          canCancel: false,
          canDecide: false,
          decisions: [
            {
              step: 1,
              approver: OLEG,
              decision: "rejected",
              comment: "The developer role is enough for this task; maintainer is not needed",
              decidedAt: "2026-11-26T16:35:00Z",
            },
          ],
          timeline: [
            { stage: "submitted", at: "2026-11-26T16:00:00Z", actor: ELENA },
            {
              stage: "rejected",
              step: 1,
              at: "2026-11-26T16:35:00Z",
              actor: OLEG,
              comment: "The developer role is enough for this task; maintainer is not needed",
            },
          ],
        }),
        createRequestItemDetail({
          id: 509,
          entitlement: {
            id: 13,
            code: "sonar-analysts",
            name: "Quality Analyst",
            system: SONAR_SYS,
            approvalClass: "standard",
            approvalsRequired: 1,
          },
          status: "pending",
          canCancel: true,
          canDecide: false,
          currentApprovers: { kind: "owners", people: [ANNA] },
        }),
      ],
    }),
  );

  // #219: Onboarding completed
  map.set(
    219,
    createRequestDetail({
      id: 219,
      kind: "onboarding",
      author: ELENA,
      beneficiary: ROMAN,
      justification: "New QA engineer onboarding",
      status: "completed",
      createdAt: "2026-11-24T08:30:00Z",
      closedAt: "2026-11-24T09:10:00Z",
      canCancel: false,
      accountStep: {
        status: "created",
        createdAt: "2026-11-24T09:00:00Z",
      },
      items: [
        createRequestItemDetail({
          id: 510,
          entitlement: {
            id: 13,
            code: "sonar-analysts",
            name: "Quality Analyst",
            system: SONAR_SYS,
            approvalClass: "standard",
            approvalsRequired: 1,
          },
          status: "provisioned",
          canCancel: false,
          canDecide: false,
          decisions: [
            { step: 1, approver: ANNA, decision: "approved", decidedAt: "2026-11-24T08:50:00Z" },
          ],
          timeline: [
            { stage: "submitted", at: "2026-11-24T08:30:00Z", actor: ELENA },
            { stage: "approved", step: 1, at: "2026-11-24T08:50:00Z", actor: ANNA },
            { stage: "provisioned", at: "2026-11-24T09:10:00Z" },
          ],
        }),
      ],
    }),
  );

  // #220: Offboarding with partial failure (VPN read-only refusal)
  map.set(
    220,
    createRequestDetail({
      id: 220,
      kind: "offboarding",
      author: ELENA,
      beneficiary: TIMUR,
      justification: "Contract ended",
      status: "failed",
      createdAt: "2026-11-29T07:00:00Z",
      canCancel: false,
      offboarding: {
        canRetry: true,
        accounts: [
          {
            accountId: 301,
            system: KEYCLOAK_SYS,
            login: TIMUR.login,
            status: "done",
            at: "2026-11-29T07:00:20Z",
            removedMemberships: ["/grafana/editor", "/eng/design"],
            removedDirectRoles: ["realm:design-viewer"],
          },
          {
            accountId: 302,
            system: GITLAB_SYS,
            login: TIMUR.login,
            status: "done",
            at: "2026-11-29T07:00:35Z",
            removedMemberships: ["group:design/assets"],
          },
        ],
        grants: [
          {
            grantId: 901,
            entitlementId: 10,
            entitlementName: "Grafana Editor",
            system: KEYCLOAK_SYS,
            status: "revoked",
            at: "2026-11-29T07:00:40Z",
          },
          {
            grantId: 902,
            entitlementId: 11,
            entitlementName: "Core Repository",
            system: GITLAB_SYS,
            status: "revoked",
            at: "2026-11-29T07:00:50Z",
          },
          {
            grantId: 903,
            entitlementId: 14,
            entitlementName: "Engineering VPN",
            system: VPN_SYS,
            status: "failed",
            error: "system_denied",
            at: "2026-11-29T07:01:05Z",
            failures: [{ at: "2026-11-29T07:01:05Z", error: "system_denied" }],
            errorDetail: { code: "vpn_endpoint_read_only", source: "attempt" },
          },
        ],
        retries: [],
      },
      items: [],
    }),
  );

  // #221: Cancelled with reason & comment
  map.set(
    221,
    createRequestDetail({
      id: 221,
      kind: "access",
      author: ELENA,
      beneficiary: ELENA,
      justification: "Temporary access for migration",
      status: "cancelled",
      createdAt: "2026-11-22T12:00:00Z",
      closedAt: "2026-11-22T12:10:00Z",
      canCancel: false,
      items: [
        createRequestItemDetail({
          id: 511,
          entitlement: {
            id: 10,
            code: "grafana-editor",
            name: "Grafana Editor",
            system: KEYCLOAK_SYS,
            approvalClass: "standard",
            approvalsRequired: 1,
          },
          status: "cancelled",
          cancelReason: "author_cancelled",
          canCancel: false,
          canDecide: false,
          timeline: [
            { stage: "submitted", at: "2026-11-22T12:00:00Z", actor: ELENA },
            {
              stage: "cancelled",
              at: "2026-11-22T12:10:00Z",
              reason: "author_cancelled",
              comment: "Used a different dashboard export",
            },
          ],
        }),
      ],
    }),
  );

  // #222: Pending request with 2 items, whole request cancellable
  map.set(
    222,
    createRequestDetail({
      id: 222,
      kind: "access",
      author: ELENA,
      beneficiary: DMITRY,
      justification: "Preparing sprint sandbox environments",
      status: "pending",
      createdAt: "2026-11-29T08:00:00Z",
      canCancel: true,
      items: [
        createRequestItemDetail({
          id: 512,
          entitlement: {
            id: 10,
            code: "grafana-editor",
            name: "Grafana Editor",
            system: KEYCLOAK_SYS,
            approvalClass: "standard",
            approvalsRequired: 1,
          },
          status: "pending",
          canCancel: true,
          canDecide: false,
        }),
        createRequestItemDetail({
          id: 513,
          entitlement: {
            id: 13,
            code: "sonar-analysts",
            name: "Quality Analyst",
            system: SONAR_SYS,
            approvalClass: "standard",
            approvalsRequired: 1,
          },
          status: "pending",
          canCancel: true,
          canDecide: false,
        }),
      ],
    }),
  );

  // #223: Onboarding with failed account creation
  map.set(
    223,
    createRequestDetail({
      id: 223,
      kind: "onboarding",
      author: ELENA,
      beneficiary: KIRA,
      justification: "New frontend developer joining web platform squad",
      status: "failed",
      createdAt: "2026-11-29T09:00:00Z",
      canCancel: false,
      accountStep: {
        status: "failed",
        error: "system_unavailable",
      },
      items: [
        createRequestItemDetail({
          id: 514,
          entitlement: {
            id: 10,
            code: "grafana-editor",
            name: "Grafana Editor",
            system: KEYCLOAK_SYS,
            approvalClass: "standard",
            approvalsRequired: 1,
          },
          status: "approved",
          canCancel: false,
          canDecide: false,
          decisions: [
            { step: 1, approver: ANNA, decision: "approved", decidedAt: "2026-11-29T09:15:00Z" },
          ],
          timeline: [
            { stage: "submitted", at: "2026-11-29T09:00:00Z", actor: ELENA },
            { stage: "approved", step: 1, at: "2026-11-29T09:15:00Z", actor: ANNA },
          ],
        }),
        createRequestItemDetail({
          id: 515,
          entitlement: {
            id: 13,
            code: "sonar-analysts",
            name: "Quality Analyst",
            system: SONAR_SYS,
            approvalClass: "standard",
            approvalsRequired: 1,
          },
          status: "pending",
          canCancel: true,
          canDecide: false,
        }),
      ],
    }),
  );

  // #224: Onboarding sent by Oleg — awaiting Elena's decision at step 2 of 2, before account creation
  map.set(
    224,
    createRequestDetail({
      id: 224,
      kind: "onboarding",
      author: OLEG,
      beneficiary: PAVEL,
      justification: "External security audit for Q4 compliance",
      status: "in_progress",
      createdAt: "2026-11-29T10:00:00Z",
      canCancel: false,
      accountStep: {
        status: "awaiting_approval",
      },
      items: [
        createRequestItemDetail({
          id: 516,
          entitlement: {
            id: 12,
            code: "prod-k8s",
            name: "Production K8s Admin",
            system: KEYCLOAK_SYS,
            approvalClass: "privileged",
            approvalsRequired: 2,
          },
          status: "pending",
          currentStep: 2,
          stepsTotal: 2,
          canCancel: true,
          canDecide: true,
          decisions: [
            { step: 1, approver: ANNA, decision: "approved", decidedAt: "2026-11-29T10:12:00Z" },
          ],
          timeline: [
            { stage: "submitted", at: "2026-11-29T10:00:00Z", actor: OLEG },
            { stage: "approved", step: 1, at: "2026-11-29T10:12:00Z", actor: ANNA },
          ],
        }),
        createRequestItemDetail({
          id: 517,
          entitlement: {
            id: 13,
            code: "sonar-analysts",
            name: "Quality Analyst",
            system: SONAR_SYS,
            approvalClass: "standard",
            approvalsRequired: 1,
          },
          status: "pending",
          currentStep: 1,
          stepsTotal: 1,
          canCancel: true,
          canDecide: true,
        }),
      ],
    }),
  );

  map.set(
    208,
    createRequestDetail({
      id: 208,
      author: OLEG,
      beneficiary: OLEG,
      justification: "Need to manage branch protection during the release.",
      items: [
        createRequestItemDetail({
          id: 519,
          entitlement: {
            id: 11,
            code: "gitlab-core",
            name: "Core Repository",
            system: GITLAB_SYS,
            approvalClass: "privileged",
            approvalsRequired: 2,
          },
          grantId: 112,
          kind: "level",
          currentLevel: "developer",
          level: "maintainer",
          canDecide: true,
        }),
      ],
    }),
  );
  return map;
}

const requestsStore = buildInitialRequests();
type DevTaskEntry =
  | { polls: number; targetGrantId: number; mode: "retry" | "close" }
  | { polls: number; targetRequestId: number; mode: "retry_account" }
  | { polls: number; targetPersonId: number; mode: "resend_invite" };

const devTaskStore = new Map<number, DevTaskEntry>();
const offboardingRetryPolls = new Map<number, number>();
const createdOnboardingPeople: { id: number; login: string; email: string }[] = [
  { id: KIRA.id, login: KIRA.login, email: "kira.novikova@example.com" },
  { id: PAVEL.id, login: PAVEL.login, email: "pavel.morozov@example.com" },
];
const SNAPSHOT_TAKEN_LOGINS = new Set(["ivan.petrov", "kc.existing"]);
let nextDevTaskId = 1901;
let nextRequestId = Math.max(0, ...requestsStore.keys()) + 1;
let nextPersonId = 20;
let nextItemId =
  Math.max(
    0,
    ...Array.from(requestsStore.values()).flatMap((detail) => detail.items.map((item) => item.id)),
  ) + 1;

function recomputeRequestStatus(detail: RequestDetail): RequestDetail {
  if (detail.items.length === 0) return detail;
  const statuses = detail.items.map((i) => i.status);
  const allCancelled = statuses.every((s) => s === "cancelled");
  const allRejected = statuses.every((s) => s === "rejected");
  const accountFailed = detail.kind === "onboarding" && detail.accountStep?.status === "failed";
  const anyFailed = accountFailed || statuses.some((s) => s === "failed");
  const anyPendingOrApproved = statuses.some((s) => s === "pending" || s === "approved");
  const anyDecision = detail.items.some((i) => i.decisions.length > 0);

  let status: RequestDetail["status"] = "completed";
  if (allCancelled) status = "cancelled";
  else if (allRejected) status = "rejected";
  else if (anyFailed) status = "failed";
  else if (anyPendingOrApproved) status = anyDecision ? "in_progress" : "pending";

  return {
    ...detail,
    status,
    canCancel: detail.items.some((i) => i.canCancel) && !anyDecision,
  };
}

function toListItem(detail: RequestDetail): RequestListItem {
  return {
    id: detail.id,
    kind: detail.kind,
    hasExtensions: detail.items.some((i) => i.kind === "extension"),
    author: detail.author,
    beneficiary: detail.beneficiary,
    itemsCount: detail.items.length,
    grantedCount: detail.items.filter((i) => i.status === "provisioned").length,
    status: detail.status,
    createdAt: detail.createdAt,
    closedAt: detail.closedAt,
    archivedAt: detail.archivedAt,
  };
}

export function saveCreatedRequest(detail: RequestDetail): RequestDetail {
  const saved = {
    ...detail,
    id: nextRequestId++,
    items: detail.items.map((item) => ({ ...item, id: nextItemId++ })),
  };
  requestsStore.set(saved.id, saved);
  return saved;
}

function completeMockLevelItem(item: RequestItemDetail, at: string): RequestItemDetail {
  return {
    ...item,
    status: "provisioned",
    currentLevel: undefined,
    timeline: [
      ...item.timeline,
      {
        stage: "provisioned",
        at,
        outcome: "changed",
        previousLevel: item.currentLevel,
        level: item.level,
      },
    ],
  };
}

function advanceMockLevelRequest(detail: RequestDetail): RequestDetail {
  if (!detail.items.some((item) => item.kind === "level" && item.status === "approved")) {
    return detail;
  }
  const updated = recomputeRequestStatus({
    ...detail,
    items: detail.items.map((item) =>
      item.kind === "level" && item.status === "approved"
        ? completeMockLevelItem(item, MOCK_NOW)
        : item,
    ),
  });
  requestsStore.set(updated.id, updated);
  return updated;
}

export function getMockGrantLevelChange(grantId: number) {
  let level: string | undefined;
  let pending: { itemId: number; requestId: number } | undefined;
  for (const request of requestsStore.values()) {
    if (!request.items.some((item) => item.kind === "level" && item.grantId === grantId)) continue;
    for (const item of advanceMockLevelRequest(request).items) {
      if (item.kind !== "level" || item.grantId !== grantId) continue;
      if (item.status === "provisioned") level = item.level;
      if (item.status === "pending") pending = { itemId: item.id, requestId: request.id };
    }
  }
  return { level, pending };
}

export function mockLevelApprovals(): ApprovalQueueItem[] {
  return Array.from(requestsStore.values()).flatMap((detail) =>
    detail.items.flatMap((item) =>
      item.kind === "level" && item.status === "pending" && item.canDecide
        ? [
            {
              itemId: item.id,
              requestId: detail.id,
              requestKind: detail.kind,
              requestCreatedAt: detail.createdAt,
              justification: detail.justification,
              author: detail.author,
              beneficiary: detail.beneficiary,
              kind: item.kind,
              entitlement: item.entitlement,
              grantId: item.grantId,
              currentLevel: item.currentLevel,
              level: item.level,
              step: item.currentStep ?? 1,
              stepsTotal: item.stepsTotal,
            },
          ]
        : [],
    ),
  );
}

export const requestsDevHandlers = [
  http.get("*/api/requests", ({ request }) => {
    if (getMockScenario() !== "default") return undefined;
    const url = new URL(request.url);
    const scope = url.searchParams.get("scope") ?? "mine";
    const kind = url.searchParams.get("kind");
    const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
    const cursorRaw = url.searchParams.get("cursor");
    const limitRaw = Number(url.searchParams.get("limit") ?? 50);
    const limit =
      Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(200, Math.floor(limitRaw)) : 50;

    let items = Array.from(requestsStore.values())
      .map(toListItem)
      .filter((item) =>
        url.searchParams.get("archive") === "archived"
          ? Boolean(item.archivedAt)
          : !item.archivedAt,
      );
    if (scope === "mine") {
      items = items.filter((r) => r.author.id === ELENA.id || r.beneficiary.id === ELENA.id);
    }
    if (kind === "access" || kind === "onboarding" || kind === "offboarding") {
      items = items.filter((r) => r.kind === kind);
    }
    if (q.length > 0) {
      items = items.filter((r) => {
        const padded = String(r.id).padStart(4, "0");
        return (
          padded.includes(q) ||
          String(r.id).includes(q) ||
          matchesMockPersonSearch(q, r.author) ||
          matchesMockPersonSearch(q, r.beneficiary)
        );
      });
    }
    items.sort((a, b) => b.id - a.id);

    const offset = cursorRaw ? Math.max(0, Number(cursorRaw) || 0) : 0;
    const pageItems = items.slice(offset, offset + limit);
    const nextCursor = offset + limit < items.length ? String(offset + limit) : null;

    return HttpResponse.json({
      items: pageItems,
      nextCursor,
    });
  }),

  http.get("*/api/requests/:id", ({ params }) => {
    if (getMockScenario() !== "default") return undefined;
    const id = Number(params.id);
    let detail = requestsStore.get(id);
    if (!detail) {
      return HttpResponse.json(
        { code: "not_found", message: "Request not found" },
        { status: 404 },
      );
    }
    if (detail.kind === "offboarding" && detail.offboarding && offboardingRetryPolls.has(id)) {
      const poll = (offboardingRetryPolls.get(id) ?? 0) + 1;
      if (poll >= 2) {
        const nowIso = new Date().toISOString();
        detail = {
          ...detail,
          status: "completed",
          closedAt: nowIso,
          offboarding: {
            ...detail.offboarding,
            canRetry: false,
            accounts: detail.offboarding.accounts.map((account) =>
              account.status === "queued"
                ? { ...account, status: "done" as const, at: nowIso }
                : account,
            ),
            grants: detail.offboarding.grants.map((grant) =>
              grant.status === "revoking"
                ? { ...grant, status: "revoked" as const, at: nowIso }
                : grant,
            ),
          },
        };
        requestsStore.set(id, detail);
        offboardingRetryPolls.delete(id);
      } else {
        offboardingRetryPolls.set(id, poll);
      }
    }
    const advanced = advanceMockLevelRequest(detail);
    const canArchive =
      mayMockArchiveRequest(advanced) && evaluateMockArchivability(advanced).archivable;
    if (advanced.kind === "offboarding" && getMockActor().role !== "admin") {
      const { offboarding: _offboarding, ...visible } = advanced;
      return HttpResponse.json({ ...visible, canArchive });
    }
    return HttpResponse.json({ ...advanced, canArchive });
  }),

  http.post("*/api/requests/:id/offboarding/retry", ({ params }) => {
    if (getMockScenario() !== "default") return undefined;
    const actor = getMockActor();
    if (actor.role !== "admin") {
      return HttpResponse.json(
        createErrorEnvelope("forbidden", { details: { reason: "admin_required" } }),
        { status: 403 },
      );
    }
    const id = Number(params.id);
    const detail = requestsStore.get(id);
    if (!detail) {
      return HttpResponse.json(
        { code: "not_found", message: "Request not found" },
        { status: 404 },
      );
    }
    if (detail.kind !== "offboarding" || !detail.offboarding?.canRetry) {
      return HttpResponse.json(
        createErrorEnvelope("conflict", { details: { reason: "not_retryable" } }),
        { status: 409 },
      );
    }
    const nowIso = new Date().toISOString();
    const tasks: number[] = [];
    const accounts = detail.offboarding.accounts.map((account) => {
      if (account.status !== "failed") return account;
      tasks.push(nextDevTaskId++);
      return {
        ...account,
        status: "queued" as const,
        error: undefined,
        at: undefined,
      };
    });
    const grants = detail.offboarding.grants.map((grant) => {
      if (grant.status !== "failed" && grant.status !== "revoking") return grant;
      tasks.push(nextDevTaskId++);
      return {
        ...grant,
        status: "revoking" as const,
        error: undefined,
        errorDetail: undefined,
        at: undefined,
      };
    });
    if (tasks.length === 0) {
      return HttpResponse.json(
        createErrorEnvelope("conflict", { details: { reason: "not_retryable" } }),
        { status: 409 },
      );
    }
    requestsStore.set(id, {
      ...detail,
      status: "in_progress",
      closedAt: undefined,
      offboarding: {
        ...detail.offboarding,
        canRetry: false,
        accounts,
        grants,
        retries: [...detail.offboarding.retries, { at: nowIso, actor: actor.person }],
      },
    });
    offboardingRetryPolls.set(id, 0);
    return HttpResponse.json({ tasks }, { status: 202 });
  }),

  http.post("*/api/requests/:id/archive", async ({ params, request }) => {
    if (getMockScenario() !== "default") return undefined;
    const id = Number(params.id);
    const detail = requestsStore.get(id);
    if (!detail)
      return HttpResponse.json({ code: "not_found", message: "Not found" }, { status: 404 });
    if (!mayMockArchiveRequest(detail)) {
      return HttpResponse.json(
        createErrorEnvelope("forbidden", { details: { reason: "archive_not_allowed" } }),
        { status: 403 },
      );
    }
    const rawBody = await request.json().catch(() => undefined);
    const body = archiveRequestBodySchema.safeParse(rawBody);
    if (!body.success)
      return HttpResponse.json({ code: "validation", message: "Invalid comment" }, { status: 422 });
    const archivability = evaluateMockArchivability(detail);
    if (!archivability.archivable) {
      return HttpResponse.json(
        {
          code: "conflict",
          message: "Request cannot be archived",
          details: { reason: "not_archivable" },
        },
        { status: 409 },
      );
    }
    const comment = body.data.comment?.trim() ?? "";
    if (archivability.commentRequired && !comment) {
      return HttpResponse.json(
        {
          code: "validation",
          message: "Comment is required",
          details: { issues: [{ path: "comment", message: "Comment is required" }] },
        },
        { status: 422 },
      );
    }
    const updated = { ...detail, archivedAt: new Date().toISOString(), canArchive: false };
    requestsStore.set(id, updated);
    recordArchivedRequest(id, comment, updated.archivedAt);
    return HttpResponse.json(updated);
  }),

  http.post("*/api/requests/:id/cancel", async ({ params, request }) => {
    if (getMockScenario() !== "default") return undefined;
    const id = Number(params.id);
    const detail = requestsStore.get(id);
    if (!detail) {
      return HttpResponse.json({ code: "not_found", message: "Not found" }, { status: 404 });
    }
    const body = (await request.json().catch(() => ({}))) as { comment?: string };
    const nowIso = new Date().toISOString();
    const updated: RequestDetail = recomputeRequestStatus({
      ...detail,
      closedAt: nowIso,
      items: detail.items.map((item) =>
        item.canCancel
          ? {
              ...item,
              status: "cancelled",
              cancelReason: "author_cancelled",
              canCancel: false,
              canDecide: false,
              timeline: [
                ...item.timeline,
                {
                  stage: "cancelled",
                  at: nowIso,
                  reason: "author_cancelled",
                  comment: body.comment,
                },
              ],
            }
          : item,
      ),
    });
    requestsStore.set(id, updated);
    return HttpResponse.json(updated);
  }),

  http.post("*/api/request-items/:id/cancel", async ({ params, request }) => {
    if (getMockScenario() !== "default") return undefined;
    const itemId = Number(params.id);
    const body = (await request.json().catch(() => ({}))) as { comment?: string };
    const nowIso = new Date().toISOString();

    for (const [reqId, detail] of requestsStore.entries()) {
      const target = detail.items.find((i) => i.id === itemId);
      if (!target) continue;
      const updatedItem: RequestItemDetail = {
        ...target,
        status: "cancelled",
        cancelReason: "author_cancelled",
        canCancel: false,
        canDecide: false,
        timeline: [
          ...target.timeline,
          {
            stage: "cancelled",
            at: nowIso,
            reason: "author_cancelled",
            comment: body.comment,
          },
        ],
      };
      const updatedDetail = recomputeRequestStatus({
        ...detail,
        items: detail.items.map((i) => (i.id === itemId ? updatedItem : i)),
      });
      requestsStore.set(reqId, updatedDetail);
      return HttpResponse.json(updatedItem);
    }

    return HttpResponse.json({ code: "not_found", message: "Not found" }, { status: 404 });
  }),

  http.post("*/api/request-items/:id/decision", async ({ params, request }) => {
    if (getMockScenario() !== "default") return undefined;
    const itemId = Number(params.id);
    const body = (await request.json().catch(() => ({}))) as {
      decision?: "approved" | "rejected";
      comment?: string;
    };
    const decision = body.decision === "rejected" ? "rejected" : "approved";
    const nowIso = new Date().toISOString();

    for (const [reqId, detail] of requestsStore.entries()) {
      const target = detail.items.find((i) => i.id === itemId);
      if (!target) continue;
      const step = target.currentStep ?? 1;
      const isFinalApproval = decision === "approved" && step >= target.stepsTotal;
      const decidedItem: RequestItemDetail = {
        ...target,
        status: decision === "rejected" ? "rejected" : isFinalApproval ? "provisioned" : "pending",
        currentStep: decision === "approved" && !isFinalApproval ? 2 : target.currentStep,
        canCancel: false,
        canDecide: false,
        decisions: [
          ...target.decisions,
          {
            step,
            approver: ELENA,
            decision,
            comment: body.comment,
            decidedAt: nowIso,
          },
        ],
        timeline: [
          ...target.timeline,
          decision === "rejected"
            ? {
                stage: "rejected",
                step,
                at: nowIso,
                actor: ELENA,
                comment: body.comment,
              }
            : {
                stage: "approved",
                step,
                at: nowIso,
                actor: ELENA,
                comment: body.comment,
              },
          ...(isFinalApproval && target.kind !== "level"
            ? [{ stage: "provisioned" as const, at: nowIso }]
            : []),
        ],
      };
      const updatedItem =
        isFinalApproval && target.kind === "level"
          ? completeMockLevelItem(decidedItem, nowIso)
          : decidedItem;
      const shouldCreateAccount =
        detail.kind === "onboarding" &&
        isFinalApproval &&
        detail.accountStep?.status === "awaiting_approval";
      const updatedDetail = recomputeRequestStatus({
        ...detail,
        ...(shouldCreateAccount
          ? {
              accountStep: { status: "created" as const, createdAt: nowIso },
              beneficiary: { ...detail.beneficiary, status: "active" as const },
            }
          : {}),
        items: detail.items.map((i) => (i.id === itemId ? updatedItem : i)),
      });
      requestsStore.set(reqId, updatedDetail);
      return HttpResponse.json({ item: updatedItem, step });
    }

    return HttpResponse.json({ code: "not_found", message: "Not found" }, { status: 404 });
  }),

  http.get("*/api/onboarding/check", ({ request }) => {
    if (getMockScenario() !== "default") return undefined;
    const url = new URL(request.url);
    const login = (url.searchParams.get("login") ?? "").trim().toLowerCase();
    const email = (url.searchParams.get("email") ?? "").trim().toLowerCase();

    const loginTakenInDopusk =
      login.length > 0 &&
      (getMockPeopleDirectory().some((p) => mockPersonLogin(p.login).toLowerCase() === login) ||
        createdOnboardingPeople.some((p) => mockPersonLogin(p.login).toLowerCase() === login));
    const emailTakenInDopusk =
      email.length > 0 &&
      (getMockPeopleDirectory().some((p) => mockPersonEmail(p.email)?.toLowerCase() === email) ||
        createdOnboardingPeople.some((p) => mockPersonEmail(p.email)?.toLowerCase() === email));
    const takenInSnapshot = [...SNAPSHOT_TAKEN_LOGINS].some(
      (value) => mockPersonLogin(value) === login,
    );

    return HttpResponse.json({
      takenInDopusk: loginTakenInDopusk || emailTakenInDopusk,
      takenInSnapshot,
      snapshotAt: "2026-11-27T12:40:00Z",
      snapshotMissing: false,
    });
  }),

  http.post("*/api/onboarding", async ({ request }) => {
    if (getMockScenario() !== "default") return undefined;
    const body = (await request.json().catch(() => null)) as OnboardingCreateBody | null;
    if (!body) {
      return HttpResponse.json({ code: "validation", message: "Invalid body" }, { status: 400 });
    }
    const login = body.login.trim().toLowerCase();
    const email = body.email.trim().toLowerCase();

    const loginTaken =
      getMockPeopleDirectory().some((p) => mockPersonLogin(p.login).toLowerCase() === login) ||
      createdOnboardingPeople.some((p) => mockPersonLogin(p.login).toLowerCase() === login) ||
      [...SNAPSHOT_TAKEN_LOGINS].some((value) => mockPersonLogin(value) === login);
    if (loginTaken) {
      return HttpResponse.json(
        {
          code: "conflict",
          message: "Login is already taken",
          details: { field: "login", reason: "login_taken" },
        },
        { status: 409 },
      );
    }

    const emailTaken =
      getMockPeopleDirectory().some((p) => mockPersonEmail(p.email)?.toLowerCase() === email) ||
      createdOnboardingPeople.some((p) => mockPersonEmail(p.email)?.toLowerCase() === email);
    if (emailTaken) {
      return HttpResponse.json(
        {
          code: "conflict",
          message: "Email is already taken",
          details: { field: "email", reason: "email_taken" },
        },
        { status: 409 },
      );
    }

    const nowIso = new Date().toISOString();
    const personId = nextPersonId;
    nextPersonId += 1;
    const reqId = nextRequestId;
    nextRequestId += 1;

    const beneficiary: PersonSummary = createPersonSummary({
      id: personId,
      login: body.login.trim(),
      fullName: body.fullName.trim(),
      kind: body.kind,
      status: "pending",
      title: undefined,
      team: undefined,
    });

    createdOnboardingPeople.push({
      id: personId,
      login: beneficiary.login,
      email: body.email.trim(),
    });

    const items: RequestItemDetail[] = body.items.map((item) => {
      const catalogItem = BASE_CATALOG_ITEMS.find((entry) => entry.id === item.entitlementId);
      const itemId = nextItemId;
      nextItemId += 1;
      const entitlement = catalogItem
        ? {
            id: catalogItem.id,
            code: catalogItem.code,
            name: catalogItem.name,
            system: catalogItem.system,
            approvalClass: catalogItem.approvalClass,
            approvalsRequired: catalogItem.approvalsRequired,
          }
        : {
            id: item.entitlementId,
            code: `entitlement-${item.entitlementId}`,
            name: `Access #${item.entitlementId}`,
            system: KEYCLOAK_SYS,
            approvalClass: "standard" as const,
            approvalsRequired: 1 as const,
          };

      return createRequestItemDetail({
        id: itemId,
        entitlement,
        status: "pending",
        requestedUntil: item.perpetual ? undefined : item.requestedUntil,
        currentStep: 1,
        stepsTotal: entitlement.approvalsRequired,
        canCancel: true,
        canDecide: false,
        timeline: [{ stage: "submitted", at: nowIso, actor: ELENA }],
      });
    });

    const detail = createRequestDetail({
      id: reqId,
      kind: "onboarding",
      author: ELENA,
      beneficiary,
      justification: body.justification.trim(),
      status: "pending",
      createdAt: nowIso,
      canCancel: true,
      accountStep: {
        status: "awaiting_approval",
      },
      items,
    });

    requestsStore.set(reqId, detail);
    return HttpResponse.json(detail, { status: 201 });
  }),

  http.post("*/api/onboarding/:requestId/retry-account", ({ params }) => {
    if (getMockScenario() !== "default") return undefined;
    const requestId = Number(params.requestId);
    const detail = requestsStore.get(requestId);
    if (detail?.kind !== "onboarding") {
      return HttpResponse.json({ code: "not_found", message: "Not found" }, { status: 404 });
    }
    const taskId = nextDevTaskId;
    nextDevTaskId += 1;
    devTaskStore.set(taskId, { polls: 0, targetRequestId: requestId, mode: "retry_account" });
    requestsStore.set(
      requestId,
      recomputeRequestStatus({
        ...detail,
        accountStep: { status: "creating", taskId },
      }),
    );
    return HttpResponse.json(createTaskAccepted({ taskId }), { status: 202 });
  }),

  http.post("*/api/people/:id/resend-invite", ({ params }) => {
    if (getMockScenario() !== "default") return undefined;
    const personId = Number(params.id);
    const taskId = nextDevTaskId;
    nextDevTaskId += 1;
    devTaskStore.set(taskId, { polls: 0, targetPersonId: personId, mode: "resend_invite" });
    return HttpResponse.json(createTaskAccepted({ taskId }), { status: 202 });
  }),

  http.post("*/api/grants/:id/retry", ({ params }) => {
    if (getMockScenario() !== "default") return undefined;
    const grantId = Number(params.id);
    const taskId = nextDevTaskId;
    nextDevTaskId += 1;
    devTaskStore.set(taskId, { polls: 0, targetGrantId: grantId, mode: "retry" });
    return HttpResponse.json(createTaskAccepted({ taskId }), { status: 202 });
  }),

  http.post("*/api/grants/:id/close", ({ params }) => {
    if (getMockScenario() !== "default") return undefined;
    const grantId = Number(params.id);
    const taskId = nextDevTaskId;
    nextDevTaskId += 1;
    devTaskStore.set(taskId, { polls: 0, targetGrantId: grantId, mode: "close" });
    return HttpResponse.json(createTaskAccepted({ taskId }), { status: 202 });
  }),

  http.get("*/api/tasks/:id", ({ params }) => {
    if (getMockScenario() !== "default") return undefined;
    const taskId = Number(params.id);
    const entry = devTaskStore.get(taskId);
    if (!entry) return undefined;

    entry.polls += 1;
    if (entry.polls < 2) {
      return HttpResponse.json(createTaskResponse({ id: taskId, status: "queued" }));
    }

    const nowIso = new Date().toISOString();
    if (entry.mode === "retry_account") {
      const detail = requestsStore.get(entry.targetRequestId);
      if (detail) {
        requestsStore.set(
          entry.targetRequestId,
          recomputeRequestStatus({
            ...detail,
            beneficiary: { ...detail.beneficiary, status: "active" },
            accountStep: { status: "created", createdAt: nowIso },
            items: detail.items.map((item) =>
              item.status === "approved"
                ? {
                    ...item,
                    status: "provisioned",
                    timeline: [...item.timeline, { stage: "provisioned", at: nowIso }],
                  }
                : item,
            ),
          }),
        );
      }
    } else if (entry.mode === "retry" || entry.mode === "close") {
      for (const [reqId, detail] of requestsStore.entries()) {
        const target = detail.items.find((i) => i.grantId === entry.targetGrantId);
        if (!target) continue;
        const updatedItem: RequestItemDetail =
          entry.mode === "close"
            ? {
                ...target,
                status: "cancelled",
                cancelReason: "retired",
                canCancel: false,
                canDecide: false,
                timeline: [
                  ...target.timeline,
                  { stage: "cancelled", at: nowIso, reason: "retired" },
                ],
              }
            : {
                ...target,
                status: "provisioned",
                canCancel: false,
                canDecide: false,
                timeline: [...target.timeline, { stage: "provisioned", at: nowIso }],
              };
        requestsStore.set(
          reqId,
          recomputeRequestStatus({
            ...detail,
            items: detail.items.map((i) => (i.id === target.id ? updatedItem : i)),
          }),
        );
        break;
      }
    }

    const task: TaskResponse = createTaskResponse({
      id: taskId,
      status: "done",
      finishedAt: nowIso,
    });
    return HttpResponse.json(task);
  }),
];
