import { z } from "zod";
import {
  accessLevelSchema,
  connectorErrorReasonSchema,
  createListQuerySchema,
  createListResponseSchema,
  driftKindSchema,
  driftResolutionSchema,
  isoDatetimeSchema,
  optionalQueryBoolean,
  optionalQueryPositiveId,
  optionalQueryString,
  paramIdSchema,
  personSummarySchema,
  positiveIdSchema,
  reconcileCeilingOverrideSchema,
  reconcileModeSchema,
  reconcileRunStatusSchema,
  systemSummaryRefSchema,
} from "../common";
import { managedBySchema } from "./catalog";
import { grantBundleHolderSchema } from "./grants";

export const driftListQuerySchema = createListQuerySchema({
  filters: {
    system: optionalQueryString,
    entitlement: optionalQueryPositiveId,
    kind: driftKindSchema.optional(),
    managedBy: managedBySchema.optional(),
    open: optionalQueryBoolean,
  },
});
export type DriftListQuery = z.infer<typeof driftListQuerySchema>;

export const driftAccountStateSchema = z.enum([
  "disabled_in_source",
  "disabled_by_dopusk",
  "not_in_system",
]);
export type DriftAccountState = z.infer<typeof driftAccountStateSchema>;

const driftItemSchema = z.object({
  id: positiveIdSchema,
  kind: driftKindSchema,
  system: systemSummaryRefSchema,
  entitlement: z
    .object({
      id: positiveIdSchema,
      code: z.string().min(1),
      name: z.string().min(1),
      system: systemSummaryRefSchema,
    })
    .optional(),
  effectiveMode: reconcileModeSchema,
  managedBy: managedBySchema,
  account: z
    .object({
      id: positiveIdSchema,
      externalId: z.string().min(1),
      login: z.string().optional(),
      email: z.string().optional(),
      personId: positiveIdSchema.optional(),
      sourceState: driftAccountStateSchema.optional(),
      openExtraCount: positiveIdSchema.optional(),
    })
    .optional(),
  person: personSummarySchema.optional(),
  grantId: positiveIdSchema.optional(),
  heldBy: z.array(grantBundleHolderSchema).optional(),
  actualLevel: accessLevelSchema.optional(),
  level: z
    .object({
      actual: z.string(),
      expected: z.string(),
    })
    .optional(),
  object: z
    .object({
      groupMissing: z.literal(true).optional(),
      missingRoles: z.array(z.string()).optional(),
      extraRoles: z.array(z.string()).optional(),
    })
    .optional(),
  accountState: z
    .object({
      actualEnabled: z.boolean(),
      expectedEnabled: z.boolean(),
      supported: z.boolean(),
    })
    .optional(),
  directRoles: z
    .object({
      roles: z.array(z.string()),
      catalogRoles: z.array(z.string()),
      viaComposite: z
        .array(
          z.object({
            directRole: z.string(),
            catalogRoles: z.array(z.string()),
          }),
        )
        .optional(),
    })
    .optional(),
  lastError: connectorErrorReasonSchema.optional(),
  runId: positiveIdSchema,
  detectedAt: isoDatetimeSchema,
  resolvedAt: isoDatetimeSchema.optional(),
  resolution: driftResolutionSchema.optional(),
  isOwnAccount: z.boolean(),
});
export type DriftItem = z.infer<typeof driftItemSchema>;

export const driftListResponseSchema = createListResponseSchema(driftItemSchema);
export type DriftListResponse = z.infer<typeof driftListResponseSchema>;

export const reconcileRunsQuerySchema = createListQuerySchema({
  filters: {
    system: optionalQueryString,
  },
});
export type ReconcileRunsQuery = z.infer<typeof reconcileRunsQuerySchema>;

const reconcileRunSchema = z.object({
  id: positiveIdSchema,
  system: systemSummaryRefSchema,
  startedAt: isoDatetimeSchema,
  finishedAt: isoDatetimeSchema.optional(),
  status: reconcileRunStatusSchema,
  ceiling: reconcileModeSchema,
  entitlementsChecked: z.number().int().nonnegative(),
  extraFound: z.number().int().nonnegative(),
  missingFound: z.number().int().nonnegative(),
  objectFound: z.number().int().nonnegative(),
  accountFound: z.number().int().nonnegative(),
  directRoleFound: z.number().int().nonnegative(),
  enforced: z.number().int().nonnegative(),
  error: z.string().optional(),
});
export type ReconcileRun = z.infer<typeof reconcileRunSchema>;

export const reconcileRunsResponseSchema = createListResponseSchema(reconcileRunSchema);
export type ReconcileRunsResponse = z.infer<typeof reconcileRunsResponseSchema>;

export const reconcileSummaryResponseSchema = z.object({
  systems: z.array(
    z.object({
      system: systemSummaryRefSchema,
      ceiling: reconcileModeSchema,
      lastRun: reconcileRunSchema.optional(),
      snapshotAt: isoDatetimeSchema.nullable(),
      snapshotMissing: z.boolean(),
      openDriftCount: z.number().int().nonnegative(),
      defaultRoleCatalogRoles: z.array(z.string().min(1)).optional(),
    }),
  ),
  globalCeiling: reconcileCeilingOverrideSchema.optional(),
});
export type ReconcileSummaryResponse = z.infer<typeof reconcileSummaryResponseSchema>;

export const driftIdParamsSchema = z.object({
  id: paramIdSchema,
});

export const driftAcceptResponseSchema = z.object({
  drift: driftItemSchema,
  grantId: positiveIdSchema,
});
export type DriftAcceptResponse = z.infer<typeof driftAcceptResponseSchema>;

export const driftEnforceAccountResponseSchema = z.object({
  tasks: z
    .array(
      z.object({
        driftId: positiveIdSchema,
        taskId: positiveIdSchema,
      }),
    )
    .min(1),
});
export type DriftEnforceAccountResponse = z.infer<typeof driftEnforceAccountResponseSchema>;

export const externalAccountIdParamsSchema = z.object({
  id: paramIdSchema,
});

export const linkExternalAccountBodySchema = z.object({
  personId: positiveIdSchema,
});
export type LinkExternalAccountBody = z.infer<typeof linkExternalAccountBodySchema>;
