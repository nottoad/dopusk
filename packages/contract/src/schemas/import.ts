import { z } from "zod";
import { isoDatetimeSchema, positiveIdSchema } from "../common";

export const importGroupsPreviewQuerySchema = z.object({
  system: z.string().min(1),
});
export type ImportGroupsPreviewQuery = z.infer<typeof importGroupsPreviewQuerySchema>;

const importGroupSkipReasonSchema = z.enum(["forbidden_role"]);
export type ImportGroupSkipReason = z.infer<typeof importGroupSkipReasonSchema>;

const importGroupSuggestionReasonSchema = z.enum(["owner_only"]);
export type ImportGroupSuggestionReason = z.infer<typeof importGroupSuggestionReasonSchema>;

export const gitlabImportAccessLevelSchema = z.enum([
  "guest",
  "reporter",
  "developer",
  "maintainer",
  "owner",
]);
export type GitLabImportAccessLevel = z.infer<typeof gitlabImportAccessLevelSchema>;

const importAccessLevelSchema = z.string().min(1);

const importGroupPreviewItemSchema = z.object({
  path: z.string().min(1),
  name: z.string().min(1),
  state: z.enum(["new", "exists", "excluded"]),
  roles: z.array(z.string()),
  members: z.number().int().nonnegative(),
  warnings: z.array(z.enum(["nested_groups", "external_members"])).optional(),
  suggestedAccessLevel: importAccessLevelSchema.nullable().optional(),
  accessLevels: z.array(importAccessLevelSchema).optional(),
  suggestedMaxLevel: z.literal([...gitlabImportAccessLevelSchema.options, null]).optional(),
  parentPath: z.string().nullable().optional(),
  covered: z.number().int().nonnegative().optional(),
  elevated: z.number().int().nonnegative().optional(),
  onlyHere: z.number().int().nonnegative().optional(),
  recommended: z.boolean().optional(),
  // Set when apply skips the group although its state is new.
  skipReason: importGroupSkipReasonSchema.optional(),
  // Set when uncovered members exist but no access level is suggested automatically.
  suggestionReason: importGroupSuggestionReasonSchema.optional(),
});
export type ImportGroupPreviewItem = z.infer<typeof importGroupPreviewItemSchema>;

export const importGroupsPreviewResponseSchema = z.object({
  system: z.string().min(1),
  snapshotAt: isoDatetimeSchema.nullable(),
  snapshotMissing: z.boolean(),
  groups: z.array(importGroupPreviewItemSchema),
});
export type ImportGroupsPreviewResponse = z.infer<typeof importGroupsPreviewResponseSchema>;

export const importGroupsApplyBodySchema = z.object({
  system: z.string().min(1),
  paths: z.array(z.string().min(1)).min(1),
  accessLevels: z.record(z.string().min(1), importAccessLevelSchema).optional(),
  maxAccessLevels: z.record(z.string().min(1), importAccessLevelSchema).optional(),
});
export type ImportGroupsApplyBody = z.infer<typeof importGroupsApplyBodySchema>;

export const importGroupsApplyResponseSchema = z.object({
  created: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  disappeared: z.array(z.string()),
});
export type ImportGroupsApplyResponse = z.infer<typeof importGroupsApplyResponseSchema>;

export const importMembersPreviewQuerySchema = z.object({
  entitlement: z.union([
    z.coerce.number().int().positive(),
    z.array(z.coerce.number().int().positive()).min(1),
  ]),
});
export type ImportMembersPreviewQuery = z.infer<typeof importMembersPreviewQuerySchema>;

const importMemberCandidateSchema = z.object({
  // Absent in a preview when the owner of the login is a person this import would create.
  id: positiveIdSchema.optional(),
  login: z.string().min(1),
  fullName: z.string().min(1),
});
export type ImportMemberCandidate = z.infer<typeof importMemberCandidateSchema>;

const importMemberOrphanSchema = z.object({
  entitlementId: positiveIdSchema,
  externalId: z.string().min(1),
  login: z.string().optional(),
  reason: z.enum([
    "disabled",
    "no_email",
    "unlinked_account",
    "level_not_allowed",
    "external_member",
    "possible_duplicate",
    "idp_account_missing",
    "idp_account_disabled",
    "idp_account_ambiguous",
    "idp_account_linked",
  ]),
  // The person who already has the login or, for a derived account, the confirmed email or the
  // login in another letter case. Set for `possible_duplicate`.
  candidate: importMemberCandidateSchema.optional(),
});
export type ImportMemberOrphan = z.infer<typeof importMemberOrphanSchema>;

export const importMembersPreviewResponseSchema = z.object({
  snapshotAt: isoDatetimeSchema.nullable(),
  snapshotMissing: z.boolean(),
  grants: z.array(
    z.object({
      entitlementId: positiveIdSchema,
      entitlementName: z.string(),
      count: z.number().int().nonnegative(),
      covered: z.number().int().positive().optional(),
      // Grants added to `count` when separate people are confirmed for possible duplicates.
      possibleDuplicates: z.number().int().positive().optional(),
      perpetual: z.boolean(),
      defaultDays: z.number().int().positive().optional(),
    }),
  ),
  orphans: z.array(importMemberOrphanSchema),
  newPeople: z.number().int().positive().optional(),
  termRange: z.object({
    perpetualCount: z.number().int().nonnegative(),
    minDays: z.number().int().positive().optional(),
    maxDays: z.number().int().positive().optional(),
  }),
});
export type ImportMembersPreviewResponse = z.infer<typeof importMembersPreviewResponseSchema>;

export const importMembersApplyQuerySchema = z.object({
  format: z.enum(["json", "csv"]).optional(),
});

export const importMembersApplyBodySchema = z.object({
  entitlementIds: z.array(positiveIdSchema).min(1),
  createPossibleDuplicates: z.boolean().optional(),
});
export type ImportMembersApplyBody = z.infer<typeof importMembersApplyBodySchema>;

export const importMembersApplyResponseSchema = z.object({
  created: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  byEntitlement: z.array(
    z.object({
      entitlementId: positiveIdSchema,
      created: z.number().int().nonnegative(),
      skipped: z.number().int().nonnegative(),
      covered: z.number().int().positive().optional(),
    }),
  ),
  orphans: z.array(importMemberOrphanSchema),
  emptyEntitlements: z.array(positiveIdSchema),
});
export type ImportMembersApplyResponse = z.infer<typeof importMembersApplyResponseSchema>;
