import { z } from "zod";

export const reactivatePersonResponseSchema = z.object({
  personId: z.number().int().positive(),
  login: z.string(),
  previousStatus: z.string(),
  userUnblocked: z.boolean(),
  accountsReenabled: z.number().int().nonnegative(),
});
export type ReactivatePersonResponse = z.infer<typeof reactivatePersonResponseSchema>;

import {
  accessLevelSchema,
  connectorErrorReasonSchema,
  createListQuerySchema,
  createListResponseSchema,
  grantOriginSchema,
  grantStatusSchema,
  isoDatetimeSchema,
  optionalQueryBoolean,
  optionalQueryString,
  outboxStatusSchema,
  paramIdSchema,
  personKindSchema,
  personStatusSchema,
  personSummarySchema,
  positiveIdSchema,
  requestKindSchema,
  requestStatusSchema,
  revokeReasonSchema,
  systemSummaryRefSchema,
  userRoleSchema,
} from "../common";
import { bundleGrantSchema } from "./bundles";
import { grantSourceSchema } from "./grants";
import {
  createRequestItemInputSchema,
  offboardingAccountResultShape,
  type RequestDetail,
} from "./requests";
import { serviceIdentitySchema } from "./service-identities";

export const peopleListQuerySchema = createListQuerySchema({
  filters: {
    q: optionalQueryString,
    status: personStatusSchema.optional(),
    kind: personKindSchema.optional(),
    email: optionalQueryString,
    includeMerged: optionalQueryBoolean,
  },
});
export type PeopleListQuery = z.infer<typeof peopleListQuerySchema>;

export const personDirectoryItemSchema = personSummarySchema.extend({
  email: z.string().optional(),
  mergedInto: personSummarySchema.optional(),
  owner: personSummarySchema.optional(),
});
export type PersonDirectoryItem = z.infer<typeof personDirectoryItemSchema>;

export const peopleListResponseSchema = createListResponseSchema(personDirectoryItemSchema);
export type PeopleListResponse = z.infer<typeof peopleListResponseSchema>;

export const personDuplicateReasonSchema = z.enum(["shared_email", "same_full_name"]);
export type PersonDuplicateReason = z.infer<typeof personDuplicateReasonSchema>;

export const personDuplicateSuggestionSchema = z.object({
  leftPerson: personDirectoryItemSchema,
  rightPerson: personDirectoryItemSchema,
  reasons: z.array(personDuplicateReasonSchema).min(1),
  matchedEmails: z.array(z.string().min(1)),
});
export type PersonDuplicateSuggestion = z.infer<typeof personDuplicateSuggestionSchema>;

export const peopleDuplicatesResponseSchema = z.object({
  items: z.array(personDuplicateSuggestionSchema),
});
export type PeopleDuplicatesResponse = z.infer<typeof peopleDuplicatesResponseSchema>;

export const personIdParamsSchema = z.object({
  id: paramIdSchema,
});

export const updatePersonBodySchema = z.object({
  title: z.string().nullable().optional(),
  team: z.string().nullable().optional(),
  fullName: z.string().min(1).optional(),
});
export type UpdatePersonBody = z.infer<typeof updatePersonBodySchema>;

export const externalAccountDirectRoleSchema = z.object({
  role: z.string().min(1),
  inCatalog: z.boolean(),
});
export type ExternalAccountDirectRole = z.infer<typeof externalAccountDirectRoleSchema>;

export const externalAccountSchema = z.object({
  id: positiveIdSchema,
  system: systemSummaryRefSchema,
  externalId: z.string().min(1),
  login: z.string().optional(),
  email: z.string().optional(),
  personId: positiveIdSchema.optional(),
  createdByDopusk: z.boolean(),
  manualLink: z.literal(true).optional(),
  missingInSnapshot: z.literal(true).optional(),
  identitySystem: z.literal(true).optional(),
  directRoles: z.array(externalAccountDirectRoleSchema).optional(),
  createdAt: isoDatetimeSchema,
  disabledAt: isoDatetimeSchema.optional(),
});
export type ExternalAccount = z.infer<typeof externalAccountSchema>;

const accountLookupTextSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .regex(/^[^\0]+$/);

export const externalAccountLookupQuerySchema = z.object({
  system: accountLookupTextSchema,
  login: accountLookupTextSchema,
});
export type ExternalAccountLookupQuery = z.infer<typeof externalAccountLookupQuerySchema>;

export const externalAccountLookupResponseSchema = z.object({
  account: externalAccountSchema
    .pick({ id: true, externalId: true })
    .extend({
      login: z.string().min(1),
    })
    .nullable(),
});
export type ExternalAccountLookupResponse = z.infer<typeof externalAccountLookupResponseSchema>;

export const unlinkExternalAccountQuerySchema = z.object({
  personId: paramIdSchema,
});
export type UnlinkExternalAccountQuery = z.infer<typeof unlinkExternalAccountQuerySchema>;

export const accountLinkResponseSchema = externalAccountSchema.pick({ id: true });
export type AccountLinkResponse = z.infer<typeof accountLinkResponseSchema>;

const personGrantSchema = z.object({
  id: positiveIdSchema,
  entitlement: z.object({
    id: positiveIdSchema,
    code: z.string().min(1),
    name: z.string().min(1),
    system: systemSummaryRefSchema,
  }),
  status: grantStatusSchema,
  level: accessLevelSchema.optional(),
  lastRevokeError: connectorErrorReasonSchema.optional(),
  origin: grantOriginSchema,
  validFrom: isoDatetimeSchema,
  expiresAt: isoDatetimeSchema.optional(),
  approvedBy: z.array(personSummarySchema),
  sources: z.array(grantSourceSchema),
  bundleManaged: z.boolean(),
});
export type PersonGrant = z.infer<typeof personGrantSchema>;

const personHistoryEntrySchema = z.object({
  id: positiveIdSchema,
  kind: z.enum(["request", "grant", "extension", "revocation"]),
  at: isoDatetimeSchema,
  requestId: positiveIdSchema.optional(),
  requestKind: requestKindSchema.optional(),
  entitlement: z
    .object({
      id: positiveIdSchema,
      code: z.string().min(1),
      name: z.string().min(1),
      system: systemSummaryRefSchema,
    })
    .optional(),
  actor: personSummarySchema.optional(),
  approvedBy: z.array(personSummarySchema).optional(),
  revokeReason: revokeReasonSchema.optional(),
  status: z.string().optional(),
});
export type PersonHistoryEntry = z.infer<typeof personHistoryEntrySchema>;

const offboardingProgressSchema = z.object({
  requestId: positiveIdSchema,
  status: requestStatusSchema,
  startedAt: isoDatetimeSchema,
  closedAt: isoDatetimeSchema.optional(),
  accounts: z.array(
    z.object({
      accountId: positiveIdSchema,
      system: systemSummaryRefSchema,
      login: z.string().optional(),
      status: outboxStatusSchema,
      error: connectorErrorReasonSchema.optional(),
      ...offboardingAccountResultShape,
    }),
  ),
  grants: z.array(
    z.object({
      grantId: positiveIdSchema,
      entitlementId: positiveIdSchema.optional(),
      entitlementName: z.string(),
      system: systemSummaryRefSchema,
      status: grantStatusSchema,
      error: connectorErrorReasonSchema.optional(),
    }),
  ),
});
export type OffboardingProgress = z.infer<typeof offboardingProgressSchema>;

export const offboardSystemTransferSchema = z.object({
  systemCode: z.string().min(1),
  toPersonId: positiveIdSchema,
});
export type OffboardSystemTransfer = z.infer<typeof offboardSystemTransferSchema>;

export const offboardEntitlementTransferSchema = z.object({
  entitlementId: positiveIdSchema,
  toPersonId: positiveIdSchema,
});
export type OffboardEntitlementTransfer = z.infer<typeof offboardEntitlementTransferSchema>;

export const offboardServiceIdentityTransferSchema = z.object({
  personId: positiveIdSchema,
  toPersonId: positiveIdSchema,
});
export type OffboardServiceIdentityTransfer = z.infer<typeof offboardServiceIdentityTransferSchema>;

export const offboardOwnershipTransferSchema = z
  .object({
    defaultToPersonId: positiveIdSchema.optional(),
    systems: z.array(offboardSystemTransferSchema).optional(),
    entitlements: z.array(offboardEntitlementTransferSchema).optional(),
    serviceIdentities: z.array(offboardServiceIdentityTransferSchema).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.systems) {
      const seenSystems = new Set<string>();
      for (let i = 0; i < value.systems.length; i += 1) {
        const entry = value.systems[i];
        if (!entry) continue;
        if (seenSystems.has(entry.systemCode)) {
          ctx.addIssue({
            code: "custom",
            path: ["systems", i, "systemCode"],
            message: "Duplicate systemCode in ownership transfer",
          });
        } else {
          seenSystems.add(entry.systemCode);
        }
      }
    }
    if (value.entitlements) {
      const seenEntitlements = new Set<number>();
      for (let i = 0; i < value.entitlements.length; i += 1) {
        const entry = value.entitlements[i];
        if (!entry) continue;
        if (seenEntitlements.has(entry.entitlementId)) {
          ctx.addIssue({
            code: "custom",
            path: ["entitlements", i, "entitlementId"],
            message: "Duplicate entitlementId in ownership transfer",
          });
        } else {
          seenEntitlements.add(entry.entitlementId);
        }
      }
    }
    if (value.serviceIdentities) {
      const seenServiceIdentities = new Set<number>();
      for (let i = 0; i < value.serviceIdentities.length; i += 1) {
        const entry = value.serviceIdentities[i];
        if (!entry) continue;
        if (seenServiceIdentities.has(entry.personId)) {
          ctx.addIssue({
            code: "custom",
            path: ["serviceIdentities", i, "personId"],
            message: "Duplicate personId in ownership transfer",
          });
        } else {
          seenServiceIdentities.add(entry.personId);
        }
      }
    }
  });
export type OffboardOwnershipTransfer = z.infer<typeof offboardOwnershipTransferSchema>;

export const offboardingPlanStatusSchema = z.enum([
  "pending_approval",
  "scheduled",
  "completed",
  "rejected",
  "cancelled",
]);
export type OffboardingPlanStatus = z.infer<typeof offboardingPlanStatusSchema>;

export const offboardingPlanBlockedReasonSchema = z.enum([
  "last_admin",
  "successor_disabled",
  "successor_merged",
  "transfer_invalid",
]);
export type OffboardingPlanBlockedReason = z.infer<typeof offboardingPlanBlockedReasonSchema>;

const offboardingPlanPersonRefSchema = personSummarySchema.pick({
  id: true,
  login: true,
  fullName: true,
});

// An offboarding that waits for a second admin or for its effective date; the person stays
// active and keeps access until it completes.
export const offboardingPlanSchema = z.object({
  id: positiveIdSchema,
  personId: positiveIdSchema,
  status: offboardingPlanStatusSchema,
  justification: z.string().min(1),
  effectiveAt: isoDatetimeSchema.optional(),
  ownershipTransfer: offboardOwnershipTransferSchema.optional(),
  initiatedBy: offboardingPlanPersonRefSchema,
  approvedBy: offboardingPlanPersonRefSchema.optional(),
  approvedAt: isoDatetimeSchema.optional(),
  createdAt: isoDatetimeSchema,
  blockedReason: offboardingPlanBlockedReasonSchema.optional(),
  blockedPerson: offboardingPlanPersonRefSchema.optional(),
  requestId: positiveIdSchema.optional(),
});
export type OffboardingPlan = z.infer<typeof offboardingPlanSchema>;

export const personCardSchema = z.object({
  person: personDirectoryItemSchema.extend({
    purpose: z.string().min(1).optional(),
    createdAt: isoDatetimeSchema,
    disabledAt: isoDatetimeSchema.optional(),
  }),
  owns: z.array(
    z.object({
      id: positiveIdSchema,
      code: z.string().min(1),
      name: z.string().min(1),
      system: systemSummaryRefSchema,
      inherited: z.boolean(),
    }),
  ),
  ownedSystems: z.array(systemSummaryRefSchema).optional(),
  serviceIdentities: z.array(serviceIdentitySchema).optional(),
  accessVisible: z.boolean(),
  grants: z.array(personGrantSchema),
  bundleGrants: z.array(bundleGrantSchema),
  historyVisible: z.boolean(),
  history: z.array(personHistoryEntrySchema),
  authUser: z
    .object({
      id: z.string().min(1),
      role: userRoleSchema,
      banned: z.boolean(),
      banReason: z.string().optional(),
    })
    .optional(),
  accounts: z.array(externalAccountSchema).optional(),
  offboarding: offboardingProgressSchema.optional(),
  offboardingPlan: offboardingPlanSchema.optional(),
});
export type PersonCard = z.infer<typeof personCardSchema>;

// One row per rule of a refused merge, pointing at what breaks it.
export const personMergeBlockerSchema = z.discriminatedUnion("reason", [
  z.object({ reason: z.literal("merge_same_system_account"), systemCode: z.string().min(1) }),
  z.object({ reason: z.literal("merge_open_grant_conflict"), entitlementId: positiveIdSchema }),
  z.object({ reason: z.literal("merge_open_bundle_conflict"), bundleId: positiveIdSchema }),
  z.object({ reason: z.literal("merge_source_has_sign_in") }),
  z.object({
    reason: z.literal("merge_in_progress"),
    grantId: positiveIdSchema.optional(),
    taskId: positiveIdSchema.optional(),
  }),
  z.object({ reason: z.literal("merge_open_request"), requestId: positiveIdSchema }),
  z.object({ reason: z.literal("merge_open_offboarding"), planId: positiveIdSchema }),
  z.object({ reason: z.literal("merge_same_item_decision"), requestItemId: positiveIdSchema }),
  z.object({ reason: z.literal("merge_derived_account_grant"), grantId: positiveIdSchema }),
  z.object({ reason: z.literal("merge_derived_account_row"), accountId: positiveIdSchema }),
  z.object({ reason: z.literal("merge_owner_request_conflict"), requestId: positiveIdSchema }),
  z.object({ reason: z.literal("merge_identity_link_untrusted"), accountId: positiveIdSchema }),
  z.object({ reason: z.literal("merge_person_disabled"), personId: positiveIdSchema }),
  z.object({ reason: z.literal("merge_service_identity"), personId: positiveIdSchema }),
  z.object({ reason: z.literal("own_account"), personId: positiveIdSchema }),
]);
export type PersonMergeBlocker = z.infer<typeof personMergeBlockerSchema>;

export const personMergeMovesSchema = z.object({
  accounts: z.number().int().nonnegative(),
  grants: z.number().int().nonnegative(),
  bundleGrants: z.number().int().nonnegative(),
  requests: z.number().int().nonnegative(),
  approvals: z.number().int().nonnegative(),
  owners: z.number().int().nonnegative(),
});
export type PersonMergeMoves = z.infer<typeof personMergeMovesSchema>;

export const personMergePreviewQuerySchema = z.object({
  sourceId: z.coerce.number().int().positive(),
});
export type PersonMergePreviewQuery = z.infer<typeof personMergePreviewQuerySchema>;

export const personMergeBodySchema = z.object({
  sourceId: positiveIdSchema,
});
export type PersonMergeBody = z.infer<typeof personMergeBodySchema>;

export const personMergePreviewResponseSchema = z.object({
  canMerge: z.boolean(),
  blockers: z.array(personMergeBlockerSchema),
  moves: personMergeMovesSchema,
});
export type PersonMergePreviewResponse = z.infer<typeof personMergePreviewResponseSchema>;

export const onboardingCreateBodySchema = z.object({
  login: z.string().min(1),
  fullName: z.string().min(1),
  email: z.email(),
  kind: z.enum(["employee", "guest"]),
  justification: z.string().min(1),
  items: z.array(createRequestItemInputSchema).min(1),
});
export type OnboardingCreateBody = z.infer<typeof onboardingCreateBodySchema>;

export const onboardingCheckQuerySchema = z.object({
  login: optionalQueryString,
  email: optionalQueryString,
});
export type OnboardingCheckQuery = z.infer<typeof onboardingCheckQuerySchema>;

export const onboardingCheckResponseSchema = z.object({
  takenInDopusk: z.boolean(),
  takenInSnapshot: z.boolean(),
  snapshotAt: isoDatetimeSchema.nullable(),
  snapshotMissing: z.boolean(),
});
export type OnboardingCheckResponse = z.infer<typeof onboardingCheckResponseSchema>;

export const onboardingRetryParamsSchema = z.object({
  requestId: paramIdSchema,
});

export const offboardBodySchema = z.object({
  justification: z.string().min(1),
  ownershipTransfer: offboardOwnershipTransferSchema.optional(),
  effectiveAt: isoDatetimeSchema.optional(),
});
export type OffboardBody = z.infer<typeof offboardBodySchema>;

// 201 with the offboarding request when it runs at once, 202 with the plan when it waits.
export type OffboardResponse = RequestDetail | OffboardingPlan;

export const offboardApproveBodySchema = z.strictObject({
  planId: positiveIdSchema,
  effectiveAt: isoDatetimeSchema.nullable(),
  ownershipTransfer: offboardOwnershipTransferSchema.nullable(),
});
export type OffboardApproveBody = z.infer<typeof offboardApproveBodySchema>;

export const offboardDecisionBodySchema = z.object({
  note: z.string().min(1).optional(),
});
export type OffboardDecisionBody = z.infer<typeof offboardDecisionBodySchema>;

export const offboardRescheduleBodySchema = z.object({
  effectiveAt: isoDatetimeSchema,
  ownershipTransfer: offboardOwnershipTransferSchema.optional(),
});
export type OffboardRescheduleBody = z.infer<typeof offboardRescheduleBodySchema>;

export const offboardRetryResponseSchema = z.object({
  tasks: z.array(positiveIdSchema),
});
export type OffboardRetryResponse = z.infer<typeof offboardRetryResponseSchema>;

export const offboardPreviewQuerySchema = z.object({
  personId: positiveIdSchema,
  ownershipTransfer: offboardOwnershipTransferSchema.optional(),
  effectiveAt: isoDatetimeSchema.optional(),
  allowRetireServiceIdentities: z.boolean().optional(),
});
export type OffboardPreviewQuery = z.infer<typeof offboardPreviewQuerySchema>;

// Every condition that refuses the offboarding through MCP; the panel decides the rest.
export const offboardPreviewBlockerSchema = z.enum([
  "own_account",
  "person_disabled",
  "last_admin",
  "admin_target",
  "service_identity_target",
  "protected_account",
  "offboarding_already_open",
  "confirmation_required",
]);
export type OffboardPreviewBlocker = z.infer<typeof offboardPreviewBlockerSchema>;

export const planDigestSchema = z.string().regex(/^[0-9a-f]{64}$/);

export const offboardOutcomeSchema = z.enum(["offboarded", "pending_approval", "scheduled"]);
export type OffboardOutcome = z.infer<typeof offboardOutcomeSchema>;

export const offboardPreviewSchema = z.object({
  person: personSummarySchema,
  planDigest: planDigestSchema,
  requiresApproval: z.boolean(),
  outcome: offboardOutcomeSchema,
  effectiveAt: isoDatetimeSchema.optional(),
  blockers: z.array(offboardPreviewBlockerSchema),
  accounts: z.array(
    z.object({
      accountId: positiveIdSchema,
      system: systemSummaryRefSchema,
      login: z.string().optional(),
      protected: z.boolean(),
    }),
  ),
  grants: z.array(
    z.object({
      grantId: positiveIdSchema,
      entitlementId: positiveIdSchema,
      entitlementName: z.string(),
      system: systemSummaryRefSchema,
      status: grantStatusSchema,
    }),
  ),
  bundles: z.array(
    z.object({
      bundleGrantId: positiveIdSchema,
      bundleId: positiveIdSchema,
      bundleCode: z.string(),
      bundleName: z.string(),
    }),
  ),
  pendingItems: z.array(
    z.object({
      itemId: positiveIdSchema,
      requestId: positiveIdSchema,
      entitlementName: z.string(),
    }),
  ),
  ownedSystems: z.array(
    z.object({
      system: systemSummaryRefSchema,
      toPersonId: positiveIdSchema.optional(),
    }),
  ),
  ownedEntitlements: z.array(
    z.object({
      entitlementId: positiveIdSchema,
      entitlementName: z.string(),
      system: systemSummaryRefSchema,
      toPersonId: positiveIdSchema.optional(),
    }),
  ),
  serviceIdentities: z.array(
    z.object({
      person: personSummarySchema,
      action: z.enum(["transfer", "retire"]),
      toPersonId: positiveIdSchema.optional(),
      protectedAccount: z.boolean(),
    }),
  ),
});
export type OffboardPreview = z.infer<typeof offboardPreviewSchema>;

export const idempotencyKeySchema = z.string().regex(/^[A-Za-z0-9._:-]{8,128}$/);

export const mcpOffboardBodySchema = offboardPreviewQuerySchema.extend({
  justification: z.string().min(1),
  planDigest: planDigestSchema,
  idempotencyKey: idempotencyKeySchema,
});
export type McpOffboardBody = z.infer<typeof mcpOffboardBodySchema>;

export const mcpOffboardResponseSchema = z.object({
  personId: positiveIdSchema,
  status: offboardOutcomeSchema,
  planDigest: planDigestSchema,
  requestId: positiveIdSchema.optional(),
  planId: positiveIdSchema.optional(),
  effectiveAt: isoDatetimeSchema.optional(),
});
export type McpOffboardResponse = z.infer<typeof mcpOffboardResponseSchema>;
