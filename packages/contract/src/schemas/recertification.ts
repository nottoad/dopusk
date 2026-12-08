import { z } from "zod";
import {
  accessLevelSchema,
  createListQuerySchema,
  createListResponseSchema,
  grantStatusSchema,
  isoDatetimeSchema,
  optionalQueryPositiveId,
  paramIdSchema,
  personSummarySchema,
  positiveIdSchema,
  systemSummaryRefSchema,
} from "../common";

// Admin settings `recertificationEnabled`, `recertificationPeriodDays`, `recertificationDueDays`.
export const MAX_RECERTIFICATION_PERIOD_DAYS = 3650;
export const MAX_RECERTIFICATION_DUE_DAYS = 365;
export const MAX_RECERTIFICATION_TITLE_LENGTH = 200;
export const MAX_RECERTIFICATION_NOTE_LENGTH = 1000;

export const recertificationEnabledSchema = z.boolean();
export const recertificationPeriodDaysSchema = z
  .number()
  .int()
  .min(1)
  .max(MAX_RECERTIFICATION_PERIOD_DAYS);
export const recertificationDueDaysSchema = z
  .number()
  .int()
  .min(1)
  .max(MAX_RECERTIFICATION_DUE_DAYS);

export const recertificationScopeKindSchema = z.enum(["all", "system", "entitlement"]);
export type RecertificationScopeKind = z.infer<typeof recertificationScopeKindSchema>;

export const recertificationCampaignStatusSchema = z.enum(["open", "completed", "cancelled"]);
export type RecertificationCampaignStatus = z.infer<typeof recertificationCampaignStatusSchema>;

export const recertificationItemStatusSchema = z.enum([
  "pending",
  "confirmed",
  "revoked",
  "skipped",
]);
export type RecertificationItemStatus = z.infer<typeof recertificationItemStatusSchema>;

export const recertificationDecisionSchema = z.enum(["confirm", "revoke"]);
export type RecertificationDecision = z.infer<typeof recertificationDecisionSchema>;

const countSchema = z.number().int().nonnegative();
const personRefSchema = personSummarySchema.pick({ id: true, login: true, fullName: true });
const nameRefSchema = z.object({
  id: positiveIdSchema,
  code: z.string().min(1),
  name: z.string().min(1),
});

export const recertificationCampaignScopeSubjectSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("all") }),
  z.object({ kind: z.literal("system"), systemId: positiveIdSchema }),
  z.object({ kind: z.literal("entitlement"), entitlementId: positiveIdSchema }),
]);
export type RecertificationCampaignScopeSubject = z.infer<
  typeof recertificationCampaignScopeSubjectSchema
>;

export const recertificationCampaignScopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("all") }),
  z.object({
    kind: z.literal("system"),
    systemId: positiveIdSchema,
    systemCode: z.string().min(1),
    systemName: z.string().min(1),
  }),
  z.object({
    kind: z.literal("entitlement"),
    entitlementId: positiveIdSchema,
    entitlementCode: z.string().min(1),
    entitlementName: z.string().min(1),
    systemId: positiveIdSchema,
    systemCode: z.string().min(1),
    systemName: z.string().min(1),
  }),
]);
export type RecertificationCampaignScope = z.infer<typeof recertificationCampaignScopeSchema>;

export const recertificationCampaignSchema = z.object({
  id: positiveIdSchema,
  title: z.string().min(1),
  scope: recertificationCampaignScopeSchema,
  status: recertificationCampaignStatusSchema,
  dueAt: isoDatetimeSchema,
  createdBy: personRefSchema.optional(),
  createdAt: isoDatetimeSchema,
  completedAt: isoDatetimeSchema.optional(),
  cancelledAt: isoDatetimeSchema.optional(),
  counts: z.object({
    total: countSchema,
    pending: countSchema,
    confirmed: countSchema,
    revoked: countSchema,
    skipped: countSchema,
  }),
});
export type RecertificationCampaign = z.infer<typeof recertificationCampaignSchema>;

export const recertificationItemSchema = z.object({
  id: positiveIdSchema,
  campaignId: positiveIdSchema,
  campaignTitle: z.string().min(1),
  campaignDueAt: isoDatetimeSchema,
  status: recertificationItemStatusSchema,
  grant: z.object({
    id: positiveIdSchema,
    status: grantStatusSchema,
    level: accessLevelSchema.optional(),
    validFrom: isoDatetimeSchema,
    expiresAt: isoDatetimeSchema.optional(),
  }),
  person: personSummarySchema,
  entitlement: nameRefSchema,
  system: systemSummaryRefSchema.extend({ id: positiveIdSchema }),
  decidedBy: personRefSchema.optional(),
  decidedAt: isoDatetimeSchema.optional(),
  decisionNote: z.string().min(1).optional(),
  createdAt: isoDatetimeSchema,
});
export type RecertificationItem = z.infer<typeof recertificationItemSchema>;

export const createRecertificationCampaignBodySchema = z.object({
  title: z.string().trim().min(1).max(MAX_RECERTIFICATION_TITLE_LENGTH),
  scope: recertificationCampaignScopeSubjectSchema,
  dueAt: isoDatetimeSchema.optional(),
});
export type CreateRecertificationCampaignBody = z.infer<
  typeof createRecertificationCampaignBodySchema
>;

export const decideRecertificationItemBodySchema = z.object({
  action: recertificationDecisionSchema,
  note: z.string().trim().min(1).max(MAX_RECERTIFICATION_NOTE_LENGTH).optional(),
});
export type DecideRecertificationItemBody = z.infer<typeof decideRecertificationItemBodySchema>;

export const recertificationCampaignIdParamsSchema = z.object({ id: paramIdSchema });
export const recertificationItemIdParamsSchema = z.object({ id: paramIdSchema });

export const recertificationCampaignsQuerySchema = createListQuerySchema({
  filters: {
    status: recertificationCampaignStatusSchema.optional(),
    scopeKind: recertificationScopeKindSchema.optional(),
    systemId: optionalQueryPositiveId,
    entitlementId: optionalQueryPositiveId,
  },
});
export type RecertificationCampaignsQuery = z.infer<typeof recertificationCampaignsQuerySchema>;

export const recertificationCampaignsResponseSchema = createListResponseSchema(
  recertificationCampaignSchema,
);
export type RecertificationCampaignsResponse = z.infer<
  typeof recertificationCampaignsResponseSchema
>;

export const recertificationTasksQuerySchema = createListQuerySchema({
  filters: {
    status: recertificationItemStatusSchema.optional(),
    campaignId: optionalQueryPositiveId,
  },
});
export type RecertificationTasksQuery = z.infer<typeof recertificationTasksQuerySchema>;

export const recertificationTasksResponseSchema =
  createListResponseSchema(recertificationItemSchema);
export type RecertificationTasksResponse = z.infer<typeof recertificationTasksResponseSchema>;

export const decideRecertificationItemResponseSchema = z.object({
  item: recertificationItemSchema,
});
export type DecideRecertificationItemResponse = z.infer<
  typeof decideRecertificationItemResponseSchema
>;
