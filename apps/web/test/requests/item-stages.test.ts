import {
  createPersonSummary,
  createRequestDetail,
  createRequestItemDetail,
  createSecondPersonSummary,
} from "@dopusk/contract/testing";
import { createTranslator, getReasonText } from "@dopusk/i18n";
import { describe, expect, it } from "vitest";
import { buildItemStages } from "../../src/features/requests/itemStages";

const t = createTranslator("en");
const approver = createSecondPersonSummary();
const requester = createPersonSummary();
const submittedAt = "2026-11-27T12:30:00Z";
const approvedAt = "2026-11-27T12:40:00Z";
const finishedAt = "2026-11-27T12:41:00Z";
const request = createRequestDetail({ author: requester, beneficiary: requester });

describe("request item stages", () => {
  it("uses timeline actors and times for a decision and the following waiting step", () => {
    const item = createRequestItemDetail({
      stepsTotal: 2,
      decisions: [],
      timeline: [
        { stage: "submitted", actor: approver, at: submittedAt },
        { stage: "approved", step: 1, actor: requester, at: approvedAt },
        {
          stage: "awaiting_approval",
          step: 2,
          stepsTotal: 2,
          approvers: { kind: "admins", people: [approver] },
        },
      ],
    });

    const result = buildItemStages(item, request, "en", t, "myAccess");

    expect(result.stages).toMatchObject([
      { id: "submitted", at: submittedAt, detail: `${approver.fullName} → ${requester.fullName}` },
      {
        id: "approval",
        state: "waiting",
        steps: [
          { label: t("requests.stageStep", { step: 1 }), at: approvedAt },
          {
            label: t("requests.stageStep", { step: 2 }),
            detail: `${t("requests.waitingForAdmins")} · ${approver.fullName}`,
            at: approvedAt,
          },
        ],
      },
      { id: "granting", state: "upcoming" },
      { id: "active", state: "upcoming" },
    ]);
    expect(result.stages[1]?.steps?.[0]?.detail).toContain(requester.fullName);
  });

  it("keeps a failed grant and a cancelled approval distinct", () => {
    const failed = createRequestItemDetail({
      status: "failed",
      timeline: [
        { stage: "approved", step: 1, actor: approver, at: approvedAt },
        { stage: "provisioning", at: approvedAt },
        { stage: "failed", reason: "group_missing", at: finishedAt },
      ],
    });
    const cancelled = createRequestItemDetail({
      status: "cancelled",
      timeline: [
        {
          stage: "cancelled",
          at: finishedAt,
          reason: "author_cancelled",
          comment: "No longer needed",
        },
      ],
    });

    const failedStages = buildItemStages(failed, request, "en", t, "myAccess").stages;
    expect(failedStages.find(({ id }) => id === "granting")).toMatchObject({
      state: "failed",
      at: finishedAt,
      detail: expect.stringContaining(getReasonText("en", "connector", "group_missing")),
      steps: [{ at: approvedAt }],
    });
    expect(buildItemStages(cancelled, request, "en", t, "myAccess").stages).toMatchObject([
      { id: "submitted" },
      {
        id: "approval",
        state: "closed",
        at: finishedAt,
        detail: expect.stringContaining("No longer needed"),
      },
    ]);
  });

  it("shows a granted item as active and names the location of the access", () => {
    const item = createRequestItemDetail({
      status: "provisioned",
      requestedUntil: undefined,
      timeline: [{ stage: "provisioned", at: finishedAt }],
    });
    const result = buildItemStages(item, request, "en", t, "person");

    expect(result.stages.find(({ id }) => id === "granting")).toMatchObject({
      state: "done",
      at: finishedAt,
    });
    expect(result.stages.find(({ id }) => id === "active")).toMatchObject({
      state: "done",
      detail: t("common.noExpiry"),
    });
    expect(result.summary).toContain(t("requests.inPerson"));
  });

  it("renders approver role on approved and rejected steps and omits it when absent", () => {
    const ruT = createTranslator("ru");
    const approvedItem = createRequestItemDetail({
      status: "provisioned",
      stepsTotal: 2,
      timeline: [
        { stage: "submitted", actor: requester, at: submittedAt },
        { stage: "approved", step: 1, actor: requester, at: approvedAt, role: "owner" },
        { stage: "approved", step: 2, actor: approver, at: finishedAt, role: "systemOwner" },
        { stage: "provisioned", at: finishedAt },
      ],
    });
    const rejectedItem = createRequestItemDetail({
      status: "rejected",
      timeline: [
        { stage: "submitted", actor: requester, at: submittedAt },
        {
          stage: "rejected",
          step: 1,
          actor: approver,
          at: approvedAt,
          role: "admin",
          comment: "Wrong environment",
        },
      ],
    });
    const withoutRole = createRequestItemDetail({
      status: "provisioned",
      timeline: [
        { stage: "submitted", actor: requester, at: submittedAt },
        { stage: "approved", step: 1, actor: approver, at: approvedAt },
        { stage: "provisioned", at: finishedAt },
      ],
    });

    const approvedSteps = buildItemStages(approvedItem, request, "en", t, "myAccess").stages[1]
      ?.steps;
    expect(approvedSteps?.[0]?.detail).toContain("access owner");
    expect(approvedSteps?.[1]?.detail).toContain("system owner");

    const approvedStepsRu = buildItemStages(approvedItem, request, "ru", ruT, "myAccess").stages[1]
      ?.steps;
    expect(approvedStepsRu?.[0]?.detail).toContain("владелец доступа");
    expect(approvedStepsRu?.[1]?.detail).toContain("владелец системы");

    const rejectedApproval = buildItemStages(rejectedItem, request, "en", t, "myAccess").stages[1];
    expect(rejectedApproval?.detail).toContain("admin");
    expect(rejectedApproval?.detail).toContain("Wrong environment");

    const plainApproval = buildItemStages(withoutRole, request, "en", t, "myAccess").stages[1];
    expect(plainApproval?.detail).toBe(approver.fullName);
  });

  it("renders grant outcome (changed / already) and omits it when absent", () => {
    const ruT = createTranslator("ru");
    const changedItem = createRequestItemDetail({
      status: "provisioned",
      timeline: [{ stage: "provisioned", at: finishedAt, outcome: "changed" }],
    });
    const alreadyItem = createRequestItemDetail({
      status: "provisioned",
      timeline: [{ stage: "provisioned", at: finishedAt, outcome: "already" }],
    });
    const plainItem = createRequestItemDetail({
      status: "provisioned",
      timeline: [{ stage: "provisioned", at: finishedAt }],
    });

    expect(
      buildItemStages(changedItem, request, "en", t, "myAccess").stages.find(
        ({ id }) => id === "granting",
      )?.detail,
    ).toBe("Keycloak · added");
    expect(
      buildItemStages(changedItem, request, "ru", ruT, "myAccess").stages.find(
        ({ id }) => id === "granting",
      )?.detail,
    ).toBe("Keycloak · добавлен");

    expect(
      buildItemStages(alreadyItem, request, "en", t, "myAccess").stages.find(
        ({ id }) => id === "granting",
      )?.detail,
    ).toBe("Keycloak · already present");
    expect(
      buildItemStages(alreadyItem, request, "ru", ruT, "myAccess").stages.find(
        ({ id }) => id === "granting",
      )?.detail,
    ).toBe("Keycloak · уже был");

    expect(
      buildItemStages(plainItem, request, "en", t, "myAccess").stages.find(
        ({ id }) => id === "granting",
      )?.detail,
    ).toBe("Keycloak");
  });

  it("renders retry attempts and coded reason during provisioning and failure, and omits when absent", () => {
    const ruT = createTranslator("ru");
    const retrying = createRequestItemDetail({
      status: "approved",
      timeline: [
        { stage: "approved", step: 1, actor: approver, at: approvedAt },
        { stage: "provisioning", at: approvedAt, attempts: 2, reason: "account_missing" },
      ],
    });
    const queuedZero = createRequestItemDetail({
      status: "approved",
      timeline: [
        { stage: "approved", step: 1, actor: approver, at: approvedAt },
        { stage: "provisioning", at: approvedAt, attempts: 0 },
      ],
    });
    const failedWithAttempts = createRequestItemDetail({
      status: "failed",
      timeline: [
        { stage: "approved", step: 1, actor: approver, at: approvedAt },
        { stage: "provisioning", at: approvedAt, attempts: 2 },
        { stage: "failed", at: finishedAt, attempts: 2, reason: "group_missing" },
      ],
    });
    const failedWithoutAttempts = createRequestItemDetail({
      status: "failed",
      timeline: [
        { stage: "approved", step: 1, actor: approver, at: approvedAt },
        { stage: "failed", at: finishedAt, reason: "group_missing" },
      ],
    });

    const retryingRes = buildItemStages(retrying, request, "en", t, "myAccess");
    const retryingGrant = retryingRes.stages.find(({ id }) => id === "granting");
    expect(retryingGrant?.detail).toContain("attempt 2");
    expect(retryingGrant?.detail).toContain(getReasonText("en", "connector", "account_missing"));
    expect(retryingGrant?.detail).not.toContain("account_missing");
    expect(retryingRes.summary).toContain("attempt 2");
    expect(retryingRes.summary).toContain(getReasonText("en", "connector", "account_missing"));

    const retryingRu = buildItemStages(retrying, request, "ru", ruT, "myAccess");
    expect(retryingRu.stages.find(({ id }) => id === "granting")?.detail).toContain("попытка 2");
    expect(retryingRu.stages.find(({ id }) => id === "granting")?.detail).toContain(
      getReasonText("ru", "connector", "account_missing"),
    );

    const queuedRes = buildItemStages(queuedZero, request, "en", t, "myAccess");
    expect(queuedRes.stages.find(({ id }) => id === "granting")?.detail).toBe("Keycloak");
    expect(queuedRes.summary).not.toContain("attempt");

    const failedRes = buildItemStages(failedWithAttempts, request, "en", t, "myAccess");
    expect(failedRes.stages.find(({ id }) => id === "granting")?.detail).toContain("2 attempts");
    expect(failedRes.summary).toContain("2 attempts");

    const failedRu = buildItemStages(failedWithAttempts, request, "ru", ruT, "myAccess");
    expect(failedRu.stages.find(({ id }) => id === "granting")?.detail).toContain("2\u00a0попытки");

    const plainFailed = buildItemStages(failedWithoutAttempts, request, "en", t, "myAccess");
    expect(plainFailed.stages.find(({ id }) => id === "granting")?.detail).not.toContain("attempt");
    expect(plainFailed.summary).not.toContain("attempt");
  });

  it("renders escalation for pending and decided steps and omits it when absent", () => {
    const ruT = createTranslator("ru");
    const escalatedPending = createRequestItemDetail({
      status: "pending",
      currentApprovers: {
        kind: "admins",
        people: [approver],
        escalation: "no_other_owner",
      },
      timeline: [
        { stage: "submitted", actor: requester, at: submittedAt },
        {
          stage: "awaiting_approval",
          step: 1,
          stepsTotal: 1,
          approvers: { kind: "admins", people: [approver], escalation: "no_other_owner" },
        },
      ],
    });
    const escalatedApproved = createRequestItemDetail({
      status: "provisioned",
      timeline: [
        { stage: "submitted", actor: requester, at: submittedAt },
        {
          stage: "approved",
          step: 1,
          actor: approver,
          at: approvedAt,
          role: "admin",
          escalation: "no_other_owner",
        },
        { stage: "provisioned", at: finishedAt },
      ],
    });
    const plainPending = createRequestItemDetail({
      status: "pending",
      currentApprovers: { kind: "admins", people: [approver] },
      timeline: [
        { stage: "submitted", actor: requester, at: submittedAt },
        {
          stage: "awaiting_approval",
          step: 1,
          stepsTotal: 1,
          approvers: { kind: "admins", people: [approver] },
        },
      ],
    });

    const pendingRes = buildItemStages(escalatedPending, request, "en", t, "myAccess");
    expect(pendingRes.summary).toContain("escalated");
    expect(pendingRes.stages[1]?.steps).toContainEqual({
      label: "Escalated",
      detail: t("reason.approval.no_other_owner"),
    });

    const pendingRu = buildItemStages(escalatedPending, request, "ru", ruT, "myAccess");
    expect(pendingRu.summary).toContain("эскалация");
    expect(pendingRu.stages[1]?.steps).toContainEqual({
      label: "Передано выше",
      detail: ruT("reason.approval.no_other_owner"),
    });

    const approvedRes = buildItemStages(escalatedApproved, request, "en", t, "myAccess");
    expect(approvedRes.stages[1]?.steps).toContainEqual({
      label: "Escalated",
      detail: t("reason.approval.no_other_owner"),
    });

    const plainRes = buildItemStages(plainPending, request, "en", t, "myAccess");
    expect(plainRes.summary).not.toContain("escalated");
    expect(plainRes.stages[1]?.steps).toHaveLength(1);
  });

  it("labels escalated owners pool as system owners in EN and RU while keeping non-escalated owners as access owners", () => {
    const ruT = createTranslator("ru");
    const escalatedSystemOwners = createRequestItemDetail({
      status: "pending",
      currentApprovers: {
        kind: "owners",
        people: [approver],
        escalation: "no_other_owner",
      },
      timeline: [
        { stage: "submitted", actor: requester, at: submittedAt },
        {
          stage: "awaiting_approval",
          step: 1,
          stepsTotal: 1,
          approvers: { kind: "owners", people: [approver], escalation: "no_other_owner" },
        },
      ],
    });
    const plainOwners = createRequestItemDetail({
      status: "pending",
      currentApprovers: { kind: "owners", people: [approver] },
      timeline: [
        { stage: "submitted", actor: requester, at: submittedAt },
        {
          stage: "awaiting_approval",
          step: 1,
          stepsTotal: 1,
          approvers: { kind: "owners", people: [approver] },
        },
      ],
    });

    const sysEn = buildItemStages(escalatedSystemOwners, request, "en", t, "myAccess");
    expect(sysEn.summary).toContain("Waiting for system owners");
    expect(sysEn.summary).toContain("escalated");
    expect(sysEn.stages[1]?.steps?.[0]?.detail).toBe(
      `Waiting for system owners · ${approver.fullName}`,
    );
    expect(sysEn.stages[1]?.steps?.[1]).toEqual({
      label: "Escalated",
      detail: t("reason.approval.no_other_owner"),
    });

    const sysRu = buildItemStages(escalatedSystemOwners, request, "ru", ruT, "myAccess");
    expect(sysRu.summary).toContain("Ждёт владельцев системы");
    expect(sysRu.summary).toContain("эскалация");
    expect(sysRu.stages[1]?.steps?.[0]?.detail).toBe(
      `Ждёт владельцев системы · ${approver.fullName}`,
    );

    const plainEn = buildItemStages(plainOwners, request, "en", t, "myAccess");
    expect(plainEn.summary).toContain("Waiting for access owners");
    expect(plainEn.stages[1]?.steps?.[0]?.detail).toBe(
      `Waiting for access owners · ${approver.fullName}`,
    );
  });

  it("shows the awaiting_bundle stage when approved and waiting for the rest of the package", () => {
    const waitingBundle = createRequestItemDetail({
      status: "pending",
      decisions: [],
      timeline: [
        { stage: "submitted", actor: requester, at: submittedAt },
        { stage: "approved", step: 1, actor: approver, at: approvedAt },
        { stage: "awaiting_bundle" },
      ],
    });

    const enResult = buildItemStages(waitingBundle, request, "en", t, "myAccess");
    expect(enResult.stages).toMatchObject([
      { id: "submitted", state: "done" },
      { id: "approval", state: "done" },
      {
        id: "awaiting_bundle",
        state: "waiting",
        label: t("requests.stageAwaitingBundle"),
        at: approvedAt,
      },
      { id: "granting", state: "upcoming" },
      { id: "active", state: "upcoming" },
    ]);
    expect(enResult.summary).toContain(t("requests.stageAwaitingBundle"));
  });
});
