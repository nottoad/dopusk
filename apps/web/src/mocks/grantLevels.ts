import { createKubernetesConnectorSchema } from "@dopusk/connector-kubernetes/schema";
import {
  type AdminEntitlementDetail,
  changeGrantLevelBodySchema,
  type GrantStatus,
  gitlabImportAccessLevelSchema,
  type PersonSummary,
} from "@dopusk/contract";
import { createRequestDetail, createRequestItemDetail, MOCK_NOW } from "@dopusk/contract/testing";
import { HttpResponse } from "msw";
import { kubernetesMockSystem } from "./kubernetes";
import { getMockGrantLevelChange, saveCreatedRequest } from "./requestsHandlers";
import { getMockActor } from "./sessionHandlers";

const kubernetesSchema = createKubernetesConnectorSchema(kubernetesMockSystem.connection);

export function getMockAccessLevels(entitlement: AdminEntitlementDetail | undefined) {
  if (!entitlement) return undefined;
  const { object, level: defaultLevel, maxLevel } = entitlement.externalRef;
  const systemCode = entitlement.system.code;
  const ladder: readonly string[] | null | undefined =
    systemCode === kubernetesMockSystem.code
      ? kubernetesSchema.levels?.(object)
      : systemCode === "gitlab"
        ? gitlabImportAccessLevelSchema.options
        : undefined;
  if (!ladder || defaultLevel === undefined) return undefined;

  const defaultIndex = ladder.indexOf(defaultLevel);
  const maxIndex = maxLevel === undefined ? defaultIndex : ladder.indexOf(maxLevel);
  if (defaultIndex < 0 || maxIndex < defaultIndex) return undefined;

  return {
    ladder,
    defaultLevel,
    levels: maxLevel === undefined ? [defaultLevel] : ladder.slice(0, maxIndex + 1),
  };
}

export async function submitMockGrantLevel(
  request: Request,
  grant: { id: number; level?: string; status: GrantStatus; pendingExtensionItemId?: number },
  entitlement: AdminEntitlementDetail | undefined,
  holder: PersonSummary,
) {
  const parsed = changeGrantLevelBodySchema.safeParse(await request.json().catch(() => undefined));
  if (!parsed.success) {
    return HttpResponse.json(
      { code: "validation", message: "Invalid level change" },
      { status: 422 },
    );
  }
  const { level, justification = "" } = parsed.data;
  const { person: actor, role, owns } = getMockActor();
  const isOwner =
    entitlement !== undefined &&
    (owns.includes(entitlement.id) || entitlement.owners.some((owner) => owner.id === actor.id));
  if (holder.id !== actor.id && role !== "admin" && !isOwner) {
    return HttpResponse.json({ code: "forbidden", message: "Access denied" }, { status: 403 });
  }
  if (grant.status !== "active" || entitlement?.retired) {
    return HttpResponse.json(
      {
        code: "conflict",
        message: "Grant is inactive",
        details: { reason: "grant_not_active" },
      },
      { status: 409 },
    );
  }
  const { level: appliedLevel, pending } = getMockGrantLevelChange(grant.id);
  const currentLevel = appliedLevel ?? grant.level;
  const policy = getMockAccessLevels(entitlement);
  const allowed = policy?.levels.includes(level);
  if (!entitlement || !policy || !allowed || level === currentLevel) {
    const reason = allowed ? "level_unchanged" : "level_not_allowed";
    return HttpResponse.json(
      { code: "validation", message: "Invalid level", details: { reason } },
      { status: 422 },
    );
  }
  if (pending || grant.pendingExtensionItemId !== undefined) {
    return HttpResponse.json(
      {
        code: "conflict",
        message: "Grant already has an open change",
        details: {
          reason: pending ? "level_change_pending" : "extension_pending",
          pendingItemId: pending?.itemId ?? grant.pendingExtensionItemId,
        },
      },
      { status: 409 },
    );
  }
  if (entitlement.approvalClass === "privileged" && !justification.trim()) {
    return HttpResponse.json(
      { code: "validation", message: "Justification is required" },
      { status: 422 },
    );
  }
  const downgrade =
    currentLevel !== undefined &&
    policy.ladder.indexOf(level) < policy.ladder.indexOf(currentLevel);
  const peer =
    role !== "admin" &&
    isOwner &&
    holder.id !== actor.id &&
    entitlement.owners.some((owner) => owner.id === holder.id);
  const immediate = downgrade && (role === "admin" || (isOwner && !peer));
  const stepsTotal = downgrade && peer ? 1 : entitlement.approvalsRequired;
  const detail = saveCreatedRequest(
    createRequestDetail({
      author: actor,
      beneficiary: holder,
      justification: justification.trim(),
      createdAt: MOCK_NOW,
      status: immediate ? "in_progress" : "pending",
      canCancel: !immediate,
      items: [
        createRequestItemDetail({
          entitlement: {
            id: entitlement.id,
            code: entitlement.code,
            name: entitlement.name,
            system: entitlement.system,
            approvalClass: entitlement.approvalClass,
            approvalsRequired: stepsTotal,
          },
          grantId: grant.id,
          kind: "level",
          level,
          currentLevel,
          status: immediate ? "approved" : "pending",
          currentStep: immediate ? undefined : 1,
          stepsTotal,
          canCancel: !immediate,
          canDecide: false,
          timeline: [
            { stage: "submitted", at: MOCK_NOW, actor },
            ...(immediate ? [{ stage: "provisioning" as const, at: MOCK_NOW }] : []),
          ],
        }),
      ],
    }),
  );
  return HttpResponse.json(detail, { status: 201 });
}
