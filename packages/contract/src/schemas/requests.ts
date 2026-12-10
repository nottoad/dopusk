import { z } from "zod";
import {
  accessLevelSchema,
  approvalClassSchema,
  approvalDecisionSchema,
  cancelReasonSchema,
  connectorErrorReasonSchema,
  coverageSchema,
  createListQuerySchema,
  createListResponseSchema,
  isoDatetimeSchema,
  listQuerySchema,
  optionalQueryPositiveId,
  optionalQueryString,
  paramIdSchema,
  personSummarySchema,
  positiveIdSchema,
  requestItemKindSchema,
  requestItemStatusSchema,
  requestKindSchema,
  requestStatusSchema,
  systemSummaryRefSchema,
} from "../common";

export const createRequestItemInputSchema = z.object({
  entitlementId: positiveIdSchema,
  level: accessLevelSchema.optional(),
  requestedUntil: isoDatetimeSchema.optional(),
  perpetual: z.boolean().optional(),
});
export type CreateRequestItemInput = z.infer<typeof createRequestItemInputSchema>;

export const createRequestBodySchema = z.object({
  beneficiaryId: positiveIdSchema.optional(),
  justification: z.string().optional(),
  items: z.array(createRequestItemInputSchema).min(1),
});
export type CreateRequestBody = z.infer<typeof createRequestBodySchema>;

export const requestsListQuerySchema = createListQuerySchema({
  filters: {
    scope: z.enum(["mine", "all"]).optional(),
    archive: z.enum(["active", "archived"]).optional(),
    person: optionalQueryPositiveId,
    entitlement: optionalQueryPositiveId,
    status: requestStatusSchema.optional(),
    kind: requestKindSchema.optional(),
    q: optionalQueryString,
  },
});
export type RequestsListQuery = z.infer<typeof requestsListQuerySchema>;

const requestListItemSchema = z.object({
  id: positiveIdSchema,
  kind: requestKindSchema,
  hasExtensions: z.boolean(),
  author: personSummarySchema,
  beneficiary: personSummarySchema,
  itemsCount: z.number().int().nonnegative(),
  grantedCount: z.number().int().nonnegative(),
  systems: z.array(systemSummaryRefSchema).max(2).optional(),
  systemsCount: z.number().int().nonnegative().optional(),
  status: requestStatusSchema,
  createdAt: isoDatetimeSchema,
  closedAt: isoDatetimeSchema.optional(),
  archivedAt: isoDatetimeSchema.optional(),
});
export type RequestListItem = z.infer<typeof requestListItemSchema>;

export const requestsListResponseSchema = createListResponseSchema(requestListItemSchema);
export type RequestsListResponse = z.infer<typeof requestsListResponseSchema>;

export const requestIdParamsSchema = z.object({
  id: paramIdSchema,
});

export const requestItemIdParamsSchema = z.object({
  id: paramIdSchema,
});

const itemDecisionEntrySchema = z.object({
  step: z.union([z.literal(1), z.literal(2)]),
  approver: personSummarySchema,
  decision: approvalDecisionSchema,
  comment: z.string().optional(),
  decidedAt: isoDatetimeSchema,
});
export type ItemDecisionEntry = z.infer<typeof itemDecisionEntrySchema>;

const approvalEscalationSchema = z.literal("no_other_owner");

const currentApproversSchema = z.object({
  kind: z.enum(["owners", "admins", "owners_or_admins"]),
  people: z.array(personSummarySchema).optional(),
  noApprover: z.boolean().optional(),
  escalationReason: approvalEscalationSchema.optional(),
  escalation: approvalEscalationSchema.optional(),
});
export type CurrentApprovers = z.infer<typeof currentApproversSchema>;

const decisionStageFields = {
  step: z.union([z.literal(1), z.literal(2)]),
  at: isoDatetimeSchema,
  actor: personSummarySchema,
  comment: z.string().optional(),
  role: z.enum(["owner", "systemOwner", "admin"]).optional(),
  escalation: approvalEscalationSchema.optional(),
};

const timelineStepSchema = z.discriminatedUnion("stage", [
  z.object({
    stage: z.literal("submitted"),
    at: isoDatetimeSchema,
    actor: personSummarySchema.optional(),
  }),
  z.object({
    stage: z.literal("awaiting_approval"),
    step: z.union([z.literal(1), z.literal(2)]),
    stepsTotal: z.union([z.literal(1), z.literal(2)]),
    approvers: currentApproversSchema,
  }),
  z.object({
    stage: z.literal("approved"),
    ...decisionStageFields,
  }),
  z.object({
    stage: z.literal("rejected"),
    ...decisionStageFields,
  }),
  z.object({
    stage: z.literal("provisioning"),
    at: isoDatetimeSchema.optional(),
    attempts: z.number().int().nonnegative().optional(),
    reason: connectorErrorReasonSchema.optional(),
  }),
  z.object({
    stage: z.literal("provisioned"),
    at: isoDatetimeSchema,
    outcome: z.enum(["changed", "already"]).optional(),
    previousLevel: accessLevelSchema.optional(),
    level: accessLevelSchema.optional(),
  }),
  z.object({
    stage: z.literal("failed"),
    at: isoDatetimeSchema.optional(),
    reason: connectorErrorReasonSchema,
    attempts: z.number().int().nonnegative().optional(),
  }),
  z.object({
    stage: z.literal("cancelled"),
    at: isoDatetimeSchema.optional(),
    reason: cancelReasonSchema,
    comment: z.string().optional(),
  }),
]);
export type TimelineStep = z.infer<typeof timelineStepSchema>;

export const requestItemDetailSchema = z.object({
  id: positiveIdSchema,
  entitlement: z.object({
    id: positiveIdSchema,
    code: z.string().min(1),
    name: z.string().min(1),
    system: systemSummaryRefSchema,
    approvalClass: approvalClassSchema,
    approvalsRequired: z.union([z.literal(1), z.literal(2)]),
  }),
  kind: requestItemKindSchema,
  grantId: positiveIdSchema.optional(),
  level: accessLevelSchema.optional(),
  currentLevel: accessLevelSchema.optional(),
  covered: coverageSchema.optional(),
  requestedUntil: isoDatetimeSchema.optional(),
  status: requestItemStatusSchema,
  cancelReason: cancelReasonSchema.optional(),
  currentStep: z.union([z.literal(1), z.literal(2)]).optional(),
  stepsTotal: z.union([z.literal(1), z.literal(2)]),
  currentApprovers: currentApproversSchema.optional(),
  canCancel: z.boolean(),
  canDecide: z.boolean(),
  decisions: z.array(itemDecisionEntrySchema),
  timeline: z.array(timelineStepSchema),
});
export type RequestItemDetail = z.infer<typeof requestItemDetailSchema>;

const onboardingAccountStepSchema = z.object({
  status: z.enum(["awaiting_approval", "creating", "created", "failed"]),
  taskId: positiveIdSchema.optional(),
  error: connectorErrorReasonSchema.optional(),
  createdAt: isoDatetimeSchema.optional(),
});
export type OnboardingAccountStep = z.infer<typeof onboardingAccountStepSchema>;

const requestPartySchema = personSummarySchema.extend({
  canOpenCard: z.boolean().optional(),
});

export const requestDetailSchema = z.object({
  id: positiveIdSchema,
  kind: requestKindSchema,
  author: requestPartySchema,
  beneficiary: requestPartySchema,
  justification: z.string(),
  status: requestStatusSchema,
  createdAt: isoDatetimeSchema,
  closedAt: isoDatetimeSchema.optional(),
  archivedAt: isoDatetimeSchema.optional(),
  canArchive: z.boolean(),
  canCancel: z.boolean(),
  accountStep: onboardingAccountStepSchema.optional(),
  items: z.array(requestItemDetailSchema),
});
export type RequestDetail = z.infer<typeof requestDetailSchema>;

export const cancelCommentBodySchema = z.object({
  comment: z.string().optional(),
});
export type CancelCommentBody = z.infer<typeof cancelCommentBodySchema>;

export const archiveRequestBodySchema = z.object({
  comment: z
    .string()
    .trim()
    .min(1)
    .refine((value) => !value.includes("\0"), "Must not contain NUL bytes"),
});
export type ArchiveRequestBody = z.infer<typeof archiveRequestBodySchema>;

const approvalQueueItemSchema = z.object({
  itemId: positiveIdSchema,
  requestId: positiveIdSchema,
  requestKind: requestKindSchema,
  requestCreatedAt: isoDatetimeSchema,
  justification: z.string(),
  author: requestPartySchema,
  beneficiary: requestPartySchema,
  entitlement: z.object({
    id: positiveIdSchema,
    code: z.string().min(1),
    name: z.string().min(1),
    system: systemSummaryRefSchema,
    approvalClass: approvalClassSchema,
  }),
  kind: requestItemKindSchema,
  grantId: positiveIdSchema.optional(),
  level: accessLevelSchema.optional(),
  currentLevel: accessLevelSchema.optional(),
  requestedUntil: isoDatetimeSchema.optional(),
  step: z.union([z.literal(1), z.literal(2)]),
  stepsTotal: z.union([z.literal(1), z.literal(2)]),
  isOwn: z.boolean().optional(),
});
export type ApprovalQueueItem = z.infer<typeof approvalQueueItemSchema>;

export const approvalsListQuerySchema = listQuerySchema;

export const approvalsListResponseSchema = z.object({
  items: z.array(approvalQueueItemSchema),
  nextCursor: z.string().nullable(),
  noApprover: z.array(approvalQueueItemSchema).optional(),
});
export type ApprovalsListResponse = z.infer<typeof approvalsListResponseSchema>;

const decidedApprovalItemSchema = z.object({
  item: approvalQueueItemSchema,
  decision: approvalDecisionSchema,
  comment: z.string().optional(),
  decidedAt: isoDatetimeSchema,
});
export type DecidedApprovalItem = z.infer<typeof decidedApprovalItemSchema>;

export const approvalsDecidedResponseSchema = createListResponseSchema(decidedApprovalItemSchema);
export type ApprovalsDecidedResponse = z.infer<typeof approvalsDecidedResponseSchema>;

export const itemDecisionBodySchema = z.object({
  decision: approvalDecisionSchema,
  comment: z.string().optional(),
});
export type ItemDecisionBody = z.infer<typeof itemDecisionBodySchema>;

export const itemDecisionResponseSchema = z.object({
  item: requestItemDetailSchema,
  step: z.union([z.literal(1), z.literal(2)]),
});
export type ItemDecisionResponse = z.infer<typeof itemDecisionResponseSchema>;
