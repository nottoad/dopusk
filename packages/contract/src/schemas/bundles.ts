import { z } from "zod";
import {
  accessLevelSchema,
  grantStatusSchema,
  isoDatetimeSchema,
  optionalQueryBoolean,
  optionalQueryPositiveId,
  optionalQueryString,
  paramIdSchema,
  positiveIdSchema,
  revokeReasonSchema,
  systemSummaryRefSchema,
} from "../common";
import { catalogTermSchema, descriptionInputSchema, detailsInputSchema } from "./catalog";

export const bundleParamsSchema = z.object({ id: paramIdSchema });

export const bundleRefSchema = z.object({
  id: positiveIdSchema,
  code: z.string().min(1),
  name: z.string().min(1),
});
export type BundleRef = z.infer<typeof bundleRefSchema>;

export const bundleComponentSchema = z.object({
  entitlement: z.object({
    id: positiveIdSchema,
    code: z.string().min(1),
    name: z.string().min(1),
    system: systemSummaryRefSchema,
    retired: z.literal(true).optional(),
  }),
  level: accessLevelSchema.optional(),
});
export type BundleComponent = z.infer<typeof bundleComponentSchema>;

export const catalogBundlesQuerySchema = z.object({
  q: optionalQueryString,
  for: optionalQueryPositiveId,
});
export type CatalogBundlesQuery = z.infer<typeof catalogBundlesQuerySchema>;

export const catalogBundleSchema = z.object({
  id: positiveIdSchema,
  code: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  components: z.array(bundleComponentSchema).min(1),
  term: catalogTermSchema,
  heldBundleGrantId: positiveIdSchema.optional(),
  pendingRequestId: positiveIdSchema.optional(),
  componentsHeld: z.number().int().nonnegative(),
});
export type CatalogBundle = z.infer<typeof catalogBundleSchema>;

export const catalogBundlesResponseSchema = z.object({ items: z.array(catalogBundleSchema) });
export type CatalogBundlesResponse = z.infer<typeof catalogBundlesResponseSchema>;

export const catalogBundleDetailSchema = catalogBundleSchema.extend({
  details: z.string().optional(),
});
export type CatalogBundleDetail = z.infer<typeof catalogBundleDetailSchema>;

export const adminBundlesQuerySchema = z.object({
  q: optionalQueryString,
  retired: optionalQueryBoolean,
});
export type AdminBundlesQuery = z.infer<typeof adminBundlesQuerySchema>;

export const adminBundleSchema = z.object({
  id: positiveIdSchema,
  code: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  details: z.string().optional(),
  isRequestable: z.boolean(),
  requestable: z.boolean(),
  revision: z.number().int().positive(),
  retired: z.boolean(),
  retiredAt: isoDatetimeSchema.optional(),
  createdAt: isoDatetimeSchema,
  components: z.array(bundleComponentSchema),
  term: catalogTermSchema,
  activeGrantsCount: z.number().int().nonnegative(),
  pendingRequestsCount: z.number().int().nonnegative(),
});
export type AdminBundle = z.infer<typeof adminBundleSchema>;

export const adminBundlesResponseSchema = z.object({ items: z.array(adminBundleSchema) });
export type AdminBundlesResponse = z.infer<typeof adminBundlesResponseSchema>;

const bundleItemInputSchema = z.object({
  entitlementId: positiveIdSchema,
  level: accessLevelSchema.optional(),
});

export const createBundleBodySchema = z.object({
  code: z.string().min(1),
  name: z.string().min(1),
  description: descriptionInputSchema.optional(),
  details: detailsInputSchema.optional(),
  isRequestable: z.boolean(),
  items: z.array(bundleItemInputSchema).min(1),
});
export type CreateBundleBody = z.infer<typeof createBundleBodySchema>;

export const updateBundleBodySchema = z.object({
  code: z.string().min(1).optional(),
  name: z.string().min(1).optional(),
  description: descriptionInputSchema.nullable().optional(),
  details: detailsInputSchema.nullable().optional(),
  isRequestable: z.boolean().optional(),
  items: z.array(bundleItemInputSchema).min(1).optional(),
  revision: z.number().int().positive(),
});
export type UpdateBundleBody = z.infer<typeof updateBundleBodySchema>;

export const retireBundleResponseSchema = adminBundleSchema.extend({
  cancelledItems: z.number().int().nonnegative(),
});
export type RetireBundleResponse = z.infer<typeof retireBundleResponseSchema>;

export const deleteBundleResponseSchema = z.object({
  deleted: z.literal(true),
  id: positiveIdSchema,
});
export type DeleteBundleResponse = z.infer<typeof deleteBundleResponseSchema>;

export const bundleGrantStatusSchema = z.enum(["active", "revoked"]);
export type BundleGrantStatus = z.infer<typeof bundleGrantStatusSchema>;

export const revokeBundleGrantBodySchema = z.object({
  comment: z.string().optional(),
  giveUp: z.boolean().optional(),
});
export type RevokeBundleGrantBody = z.infer<typeof revokeBundleGrantBodySchema>;

export const bundleGrantSummarySchema = z.object({
  id: positiveIdSchema,
  bundle: bundleRefSchema,
  personId: positiveIdSchema,
  status: bundleGrantStatusSchema,
  validFrom: isoDatetimeSchema,
  expiresAt: isoDatetimeSchema.optional(),
  revokedAt: isoDatetimeSchema.optional(),
  revokeReason: revokeReasonSchema.optional(),
});
export type BundleGrantSummary = z.infer<typeof bundleGrantSummarySchema>;

export const createBundleRequestBodySchema = z.object({
  bundleId: positiveIdSchema,
  beneficiaryId: positiveIdSchema.optional(),
  justification: z.string().optional(),
  requestedUntil: isoDatetimeSchema.optional(),
  perpetual: z.boolean().optional(),
});
export type CreateBundleRequestBody = z.infer<typeof createBundleRequestBodySchema>;

export const extendBundleGrantBodySchema = z.object({
  requestedUntil: isoDatetimeSchema.optional(),
  perpetual: z.boolean().optional(),
  justification: z.string().optional(),
});
export type ExtendBundleGrantBody = z.infer<typeof extendBundleGrantBodySchema>;

export const bundleComponentStateSchema = z.enum(["pending", "applied", "failed", "removed"]);
export type BundleComponentState = z.infer<typeof bundleComponentStateSchema>;

export const bundleGrantStateSchema = z.enum([
  "revoked",
  "failed",
  "partial_failed",
  "provisioning",
  "active",
]);
export type BundleGrantState = z.infer<typeof bundleGrantStateSchema>;

export const bundleGrantComponentSchema = z.object({
  entitlement: z.object({
    id: positiveIdSchema,
    code: z.string().min(1),
    name: z.string().min(1),
    system: systemSummaryRefSchema,
  }),
  grantId: positiveIdSchema,
  grantStatus: grantStatusSchema,
  level: accessLevelSchema.optional(),
  state: bundleComponentStateSchema,
});
export type BundleGrantComponent = z.infer<typeof bundleGrantComponentSchema>;

export const bundleGrantSchema = bundleGrantSummarySchema.extend({
  state: bundleGrantStateSchema,
  components: z.array(bundleGrantComponentSchema),
  canExtend: z.boolean(),
  pendingExtensionRequestId: positiveIdSchema.optional(),
});
export type BundleGrant = z.infer<typeof bundleGrantSchema>;

export const bundleGrantsMineQuerySchema = z.object({ history: optionalQueryBoolean });
export type BundleGrantsMineQuery = z.infer<typeof bundleGrantsMineQuerySchema>;

export const bundleGrantsMineResponseSchema = z.object({ items: z.array(bundleGrantSchema) });
export type BundleGrantsMineResponse = z.infer<typeof bundleGrantsMineResponseSchema>;
