import { z } from "zod";
import {
  isoDatetimeSchema,
  paramIdSchema,
  pgTextSchema,
  positiveIdSchema,
  reconcileModeSchema,
} from "../common";

export const governancePendingSchema = z.object({
  status: z.literal("pending"),
  requestId: positiveIdSchema,
});
export type GovernancePending = z.infer<typeof governancePendingSchema>;

export const governanceRequestSchema = z.object({
  id: positiveIdSchema,
  kind: z.enum(["reconcile_mode", "system_ceiling", "member_import"]),
  status: z.enum(["pending", "approved", "rejected", "cancelled"]),
  entitlementId: positiveIdSchema.nullable(),
  systemId: positiveIdSchema.nullable(),
  previousMode: reconcileModeSchema.nullable(),
  targetMode: reconcileModeSchema.nullable(),
  summary: z.record(z.string(), z.unknown()),
  containsOwnAccount: z.boolean(),
  initiatedBy: positiveIdSchema,
  initiatorName: z.string().min(1),
  decidedBy: positiveIdSchema.nullable(),
  decidedAt: isoDatetimeSchema.nullable(),
  decisionNote: z.string().nullable(),
  createdAt: isoDatetimeSchema,
});
export type GovernanceRequest = z.infer<typeof governanceRequestSchema>;
export const governanceListSchema = z.object({ requests: z.array(governanceRequestSchema) });
export type GovernanceList = z.infer<typeof governanceListSchema>;
export const governanceParamsSchema = z.object({ id: paramIdSchema });
export const governanceDecisionSchema = z.object({ note: pgTextSchema.max(2000).optional() });
export type GovernanceDecision = z.infer<typeof governanceDecisionSchema>;
