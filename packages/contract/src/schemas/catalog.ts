import { z } from "zod";
import {
  accessLevelSchema,
  applyStateSchema,
  approvalClassSchema,
  connectorErrorReasonSchema,
  coverageSchema,
  coverLinkSchema,
  createListQuerySchema,
  createListResponseSchema,
  externalRefSchema,
  grantOriginSchema,
  grantStatusSchema,
  isoDatetimeSchema,
  listQuerySchema,
  optionalQueryBoolean,
  optionalQueryPositiveId,
  optionalQueryString,
  ownerPersonSchema,
  paramCodeSchema,
  paramIdSchema,
  personSummarySchema,
  positiveIdSchema,
  reconcileModeSchema,
  resourceLinkSchema,
  resourceLinkUrlSchema,
  systemSummaryRefSchema,
  termPolicySchema,
} from "../common";
import { applicationSummarySchema, optionalQueryApplicationId } from "./applications";

export const catalogTermSchema = z.object({
  perpetual: z.boolean(),
  defaultDays: z.number().int().positive().optional(),
  maxDays: z.number().int().positive().optional(),
});
export type CatalogTerm = z.infer<typeof catalogTermSchema>;

export const managedBySchema = z.enum(["dopusk", "leads"]);
export type ManagedBy = z.infer<typeof managedBySchema>;

export function normalizeCatalogTag(value: string): string {
  return value.normalize("NFC").trim().toLowerCase();
}

const MAX_CATALOG_TAGS = 10;

const catalogTagInputSchema = z
  .string({ error: "invalid_catalog_tag" })
  .refine((value) => /^[\p{L}\p{N}][\p{L}\p{N}_-]{0,31}$/u.test(normalizeCatalogTag(value)), {
    error: "invalid_catalog_tag",
  });

export const catalogTagsInputSchema = z
  .array(catalogTagInputSchema, { error: "invalid_catalog_tag" })
  .max(MAX_CATALOG_TAGS, { error: "too_many_catalog_tags" });

const optionalTagFilter = z
  .union([catalogTagInputSchema, catalogTagsInputSchema], {
    error: ({ input }) =>
      Array.isArray(input) && input.length > MAX_CATALOG_TAGS
        ? "too_many_catalog_tags"
        : "invalid_catalog_tag",
  })
  .optional();

export const catalogTagsQuerySchema = z.object({ system: optionalQueryString });
export type CatalogTagsQuery = z.infer<typeof catalogTagsQuerySchema>;

export const adminCatalogTagsQuerySchema = catalogTagsQuerySchema.extend({
  retired: optionalQueryBoolean,
});
export type AdminCatalogTagsQuery = z.infer<typeof adminCatalogTagsQuerySchema>;

export const catalogTagsResponseSchema = z.object({
  items: z.array(z.object({ tag: z.string(), count: z.number().int().positive() })),
});
export type CatalogTagsResponse = z.infer<typeof catalogTagsResponseSchema>;

export const catalogListQuerySchema = createListQuerySchema({
  filters: {
    q: optionalQueryString,
    system: optionalQueryString,
    tag: optionalTagFilter,
    applicationId: optionalQueryApplicationId,
    for: optionalQueryPositiveId,
  },
});
export type CatalogListQuery = z.infer<typeof catalogListQuerySchema>;

function validText(value: string, multiline: boolean): boolean {
  return [...value].every((character) => {
    const code = character.codePointAt(0) ?? 0;
    if (multiline && (code === 9 || code === 10)) return true;
    return code >= 32 && (code < 127 || code > 159);
  });
}
export const descriptionInputSchema = z
  .string()
  .max(200)
  .refine((value) => validText(value, false));
export const detailsInputSchema = z
  .string()
  .max(4000)
  .refine((value) => validText(value, true));

const catalogNamePartsSchema = z.object({
  app: z.string().min(1),
  role: z.string().min(1),
  rank: z.number().int().positive(),
  env: z.string().min(1).optional(),
  team: z.string().min(1).optional(),
});
export type CatalogNameParts = z.infer<typeof catalogNamePartsSchema>;

export const catalogLocationKindSchema = z.enum([
  "group",
  "project",
  "team",
  "repo",
  "role",
  "database",
  "other",
]);
export type CatalogLocationKind = z.infer<typeof catalogLocationKindSchema>;

export const catalogLocationSchema = z.object({
  kind: catalogLocationKindSchema.optional(),
  path: z.string().min(1),
});
export type CatalogLocation = z.infer<typeof catalogLocationSchema>;

const catalogItemSchema = z.object({
  id: positiveIdSchema,
  system: systemSummaryRefSchema,
  application: applicationSummarySchema.optional(),
  code: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  details: z.string().optional(),
  tags: z.array(z.string()),
  owners: z.array(ownerPersonSchema),
  term: catalogTermSchema,
  managedBy: managedBySchema,
  levels: z.array(accessLevelSchema).min(1).optional(),
  defaultLevel: accessLevelSchema.optional(),
  approvalClass: approvalClassSchema,
  approvalsRequired: z.union([z.literal(1), z.literal(2)]),
  holdersCount: z.number().int().nonnegative().optional(),
  mine: z
    .object({
      grantId: positiveIdSchema,
      expiresAt: isoDatetimeSchema.optional(),
    })
    .optional(),
  pendingItemId: positiveIdSchema.optional(),
  pendingRequestId: positiveIdSchema.optional(),
  covered: coverageSchema.optional(),
  nameParts: catalogNamePartsSchema.optional(),
  location: catalogLocationSchema.optional(),
});
export type CatalogItem = z.infer<typeof catalogItemSchema>;

export const catalogListResponseSchema = createListResponseSchema(catalogItemSchema);
export type CatalogListResponse = z.infer<typeof catalogListResponseSchema>;

export const catalogGetParamsSchema = z.object({
  id: paramIdSchema,
});

export const catalogDetailSchema = catalogItemSchema.extend({
  link: resourceLinkSchema.optional(),
  isRequestable: z.boolean(),
  holdersCount: z.number().int().nonnegative(),
  holdersVisible: z.boolean(),
  reconcileMode: reconcileModeSchema.optional(),
  effectiveMode: reconcileModeSchema.optional(),
  ceiling: reconcileModeSchema.optional(),
  applyState: applyStateSchema.optional(),
  lastApplyError: connectorErrorReasonSchema.optional(),
  retired: z.boolean().optional(),
  retiredAt: isoDatetimeSchema.optional(),
  revision: z.number().int().positive().optional(),
  draft: z.boolean().optional(),
});
export type CatalogDetail = z.infer<typeof catalogDetailSchema>;

export const entitlementHoldersParamsSchema = z.object({
  id: paramIdSchema,
});

export const entitlementHoldersQuerySchema = listQuerySchema;

const entitlementHolderSchema = z.object({
  person: personSummarySchema,
  grantId: positiveIdSchema,
  level: accessLevelSchema.optional(),
  origin: grantOriginSchema,
  validFrom: isoDatetimeSchema,
  expiresAt: isoDatetimeSchema.optional(),
  status: grantStatusSchema,
  lastRevokeError: connectorErrorReasonSchema.optional(),
});
export type EntitlementHolder = z.infer<typeof entitlementHolderSchema>;

export const entitlementHoldersResponseSchema = createListResponseSchema(entitlementHolderSchema);
export type EntitlementHoldersResponse = z.infer<typeof entitlementHoldersResponseSchema>;

export const adminCatalogListQuerySchema = createListQuerySchema({
  filters: {
    q: optionalQueryString,
    system: optionalQueryString,
    tag: optionalTagFilter,
    noTags: optionalQueryBoolean,
    draft: optionalQueryBoolean,
    requestable: optionalQueryBoolean,
    noOwners: optionalQueryBoolean,
    noDescription: optionalQueryBoolean,
    notApplied: optionalQueryBoolean,
    retired: optionalQueryBoolean,
    applicationId: optionalQueryApplicationId,
  },
});
export type AdminCatalogListQuery = z.infer<typeof adminCatalogListQuerySchema>;

const adminCatalogItemSchema = z.object({
  id: positiveIdSchema,
  system: systemSummaryRefSchema,
  application: applicationSummarySchema.optional(),
  code: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  details: z.string().optional(),
  tags: z.array(z.string()),
  externalObject: z.string().min(1),
  owners: z.array(ownerPersonSchema),
  term: catalogTermSchema,
  termPolicy: termPolicySchema,
  approvalClass: approvalClassSchema,
  approvalsRequired: z.union([z.literal(1), z.literal(2)]),
  isRequestable: z.boolean(),
  draft: z.boolean(),
  managedBy: managedBySchema,
  reconcileMode: reconcileModeSchema,
  effectiveMode: reconcileModeSchema,
  ceiling: reconcileModeSchema,
  applyState: applyStateSchema,
  lastApplyError: connectorErrorReasonSchema.optional(),
  revision: z.number().int().positive(),
  retired: z.boolean(),
  retiredAt: isoDatetimeSchema.optional(),
  nameParts: catalogNamePartsSchema.optional(),
  location: catalogLocationSchema.optional(),
  covered: coverageSchema.optional(),
});
export type AdminCatalogItem = z.infer<typeof adminCatalogItemSchema>;

export const adminCatalogListResponseSchema = createListResponseSchema(adminCatalogItemSchema);
export type AdminCatalogListResponse = z.infer<typeof adminCatalogListResponseSchema>;

export const adminEntitlementParamsSchema = z.object({
  id: paramIdSchema,
});

const entitlementCoversSchema = z.object({
  includes: z.array(coverLinkSchema),
  includedIn: z.array(coverLinkSchema),
  removed: z.array(coverLinkSchema),
});
export type EntitlementCovers = z.infer<typeof entitlementCoversSchema>;

export const setEntitlementCoversBodySchema = z.object({
  entitlementIds: z.array(positiveIdSchema),
});
export type SetEntitlementCoversBody = z.infer<typeof setEntitlementCoversBodySchema>;

export const setEntitlementCoversResponseSchema = z.object({
  entitlementId: positiveIdSchema,
  covers: entitlementCoversSchema,
});
export type SetEntitlementCoversResponse = z.infer<typeof setEntitlementCoversResponseSchema>;

export const linkModeSchema = z.enum(["auto", "manual", "none"]);
export type LinkMode = z.infer<typeof linkModeSchema>;

export const autoLinkFromSchema = z.object({
  client: z.string().min(1),
  field: z.enum(["home", "root", "redirect"]),
});

export const autoLinkMissingSchema = z.enum(["no_snapshot", "no_client", "no_url", "ambiguous"]);

const linkCandidateSchema = z.object({
  url: resourceLinkUrlSchema,
  client: z.string().min(1),
});

export const adminEntitlementDetailSchema = adminCatalogItemSchema.extend({
  covers: entitlementCoversSchema,
  externalRef: externalRefSchema,
  linkMode: linkModeSchema,
  link: resourceLinkUrlSchema.optional(),
  autoLink: z
    .object({
      url: resourceLinkUrlSchema,
      source: z.literal("snapshot"),
      from: autoLinkFromSchema.optional(),
    })
    .optional(),
  autoLinkMissing: autoLinkMissingSchema.optional(),
  linkCandidates: z.array(linkCandidateSchema).max(5).optional(),
  defaultTermDays: z.number().int().positive().optional(),
  maxTermDays: z.number().int().positive().optional(),
  configuredApprovalsRequired: z.union([z.literal(1), z.literal(2)]).optional(),
  activeGrantsCount: z.number().int().nonnegative().optional(),
  pendingItemsCount: z.number().int().nonnegative().optional(),
});
export type AdminEntitlementDetail = z.infer<typeof adminEntitlementDetailSchema>;

export const createEntitlementBodySchema = z
  .object({
    system: z.string().min(1),
    code: z.string().min(1),
    name: z.string().min(1),
    description: descriptionInputSchema.optional(),
    details: detailsInputSchema.optional(),
    tags: catalogTagsInputSchema.optional(),
    linkMode: linkModeSchema.optional(),
    link: resourceLinkUrlSchema.nullable().optional(),
    externalRef: externalRefSchema,
    approvalClass: approvalClassSchema,
    termPolicy: termPolicySchema,
    defaultTermDays: z.number().int().positive().optional(),
    maxTermDays: z.number().int().positive().optional(),
    approvalsRequired: z.union([z.literal(1), z.literal(2)]).optional(),
    isRequestable: z.boolean(),
    managedBy: managedBySchema.optional(),
    reconcileMode: reconcileModeSchema,
  })
  .refine(({ linkMode, link }) => linkMode !== "manual" || link != null, {
    path: ["link"],
    error: "link_required",
  });
export type CreateEntitlementBody = z.infer<typeof createEntitlementBodySchema>;

export const updateEntitlementBodySchema = z.object({
  name: z.string().min(1).optional(),
  description: descriptionInputSchema.nullable().optional(),
  details: detailsInputSchema.nullable().optional(),
  tags: catalogTagsInputSchema.optional(),
  linkMode: linkModeSchema.optional(),
  link: resourceLinkUrlSchema.nullable().optional(),
  externalRef: externalRefSchema.optional(),
  approvalClass: approvalClassSchema.optional(),
  termPolicy: termPolicySchema.optional(),
  defaultTermDays: z.number().int().positive().nullable().optional(),
  maxTermDays: z.number().int().positive().nullable().optional(),
  approvalsRequired: z
    .union([z.literal(1), z.literal(2)])
    .nullable()
    .optional(),
  isRequestable: z.boolean().optional(),
  managedBy: managedBySchema.optional(),
  reconcileMode: reconcileModeSchema.optional(),
  revision: z.number().int().positive(),
  confirm: z.boolean().optional(),
});
export type UpdateEntitlementBody = z.infer<typeof updateEntitlementBodySchema>;

export const revisionBodySchema = z.object({
  revision: z.number().int().positive(),
});
export type RevisionBody = z.infer<typeof revisionBodySchema>;

export const retireEntitlementResponseSchema = adminEntitlementDetailSchema.extend({
  cancelledItems: z.number().int().nonnegative(),
});
export type RetireEntitlementResponse = z.infer<typeof retireEntitlementResponseSchema>;

export const deleteEntitlementResponseSchema = z.object({
  deleted: z.literal(true),
  id: positiveIdSchema,
});
export type DeleteEntitlementResponse = z.infer<typeof deleteEntitlementResponseSchema>;

export const setOwnersBodySchema = z.object({
  personIds: z.array(positiveIdSchema),
});
export type SetOwnersBody = z.infer<typeof setOwnersBodySchema>;

export const entitlementOwnersResponseSchema = z.object({
  entitlementId: positiveIdSchema,
  owners: z.array(ownerPersonSchema),
});
export type EntitlementOwnersResponse = z.infer<typeof entitlementOwnersResponseSchema>;

export const systemCodeParamsSchema = z.object({
  code: paramCodeSchema,
});

export const systemOwnersResponseSchema = z.object({
  systemCode: z.string().min(1),
  owners: z.array(ownerPersonSchema),
});
export type SystemOwnersResponse = z.infer<typeof systemOwnersResponseSchema>;

export const systemListItemSchema = systemSummaryRefSchema.extend({
  type: z.string().min(1),
});
export type SystemListItem = z.infer<typeof systemListItemSchema>;

export const systemsListResponseSchema = z.object({
  items: z.array(systemListItemSchema),
});
export type SystemsListResponse = z.infer<typeof systemsListResponseSchema>;
