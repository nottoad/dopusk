import { z } from "zod";
import {
  accessLevelSchema,
  approvalClassSchema,
  connectorErrorReasonSchema,
  coverageSchema,
  createListQuerySchema,
  grantOriginSchema,
  grantStatusSchema,
  isoDatetimeSchema,
  optionalQueryBoolean,
  paramIdSchema,
  personSummarySchema,
  positiveIdSchema,
  resourceLinkSchema,
  revokeReasonSchema,
  systemSummaryRefSchema,
} from "../common";
import { catalogTermSchema } from "./catalog";
import { databasePasswordRefusedReasonSchema } from "./database-password";

export const grantsMineQuerySchema = createListQuerySchema({
  filters: {
    history: optionalQueryBoolean,
  },
});
export type GrantsMineQuery = z.infer<typeof grantsMineQuerySchema>;

const passwordAuthShape = {
  method: z.literal("password"),
  login: z.string().min(1).optional(),
  lastDeliveredAt: isoDatetimeSchema.optional(),
};

export const grantSourceSchema = z.object({
  kind: z.enum(["direct", "bundle"]),
  bundleGrantId: positiveIdSchema.optional(),
  bundle: z.object({ id: positiveIdSchema, name: z.string() }).optional(),
  level: accessLevelSchema.optional(),
  expiresAt: isoDatetimeSchema.optional(),
});
export type GrantSource = z.infer<typeof grantSourceSchema>;

const myGrantSchema = z.object({
  id: positiveIdSchema,
  holder: personSummarySchema.optional(),
  entitlement: z.object({
    id: positiveIdSchema,
    code: z.string().min(1),
    name: z.string().min(1),
    approvalClass: approvalClassSchema,
    term: catalogTermSchema,
  }),
  system: systemSummaryRefSchema.extend({ connectorType: z.string().min(1).optional() }),
  link: resourceLinkSchema.optional(),
  status: grantStatusSchema,
  level: accessLevelSchema.optional(),
  covered: coverageSchema.optional(),
  kubernetesUsername: z.string().min(1).optional(),
  databaseConnection: z
    .strictObject({
      provider: z.literal("yandex_mdb"),
      clusterId: z.string().min(1),
      host: z.string().min(1),
      port: z.literal(6432),
      directTls: z.strictObject({
        mode: z.literal("verify-full"),
        caUrl: z.url(),
      }),
      databases: z.array(z.string().min(1)).min(1).optional(),
      role: z.string().min(1),
      auth: z.discriminatedUnion("method", [
        z.strictObject({
          method: z.literal("iam"),
          login: z.string().min(1).optional(),
          federationId: z.string().min(1).optional(),
        }),
        z.discriminatedUnion("canOrder", [
          z.strictObject({ ...passwordAuthShape, canOrder: z.literal(true) }),
          z.strictObject({
            ...passwordAuthShape,
            canOrder: z.literal(false),
            cannotOrderReason: databasePasswordRefusedReasonSchema,
          }),
        ]),
      ]),
    })
    .optional(),
  validFrom: isoDatetimeSchema,
  expiresAt: isoDatetimeSchema.optional(),
  approvedBy: z.array(personSummarySchema),
  origin: grantOriginSchema,
  revokeReason: revokeReasonSchema.optional(),
  lastRevokeError: connectorErrorReasonSchema.optional(),
  revokedAt: isoDatetimeSchema.optional(),
  sources: z.array(grantSourceSchema),
  bundleManaged: z.boolean(),
  pendingExtensionItemId: positiveIdSchema.optional(),
  pendingExtensionRequestId: positiveIdSchema.optional(),
  canExtend: z.boolean(),
  canChangeLevel: z.boolean(),
  pendingLevelItemId: positiveIdSchema.optional(),
  pendingLevelRequestId: positiveIdSchema.optional(),
});
export type MyGrant = z.infer<typeof myGrantSchema>;

export const grantsMineResponseSchema = z.object({
  items: z.array(myGrantSchema),
  nextCursor: z.string().nullable(),
  serverTime: isoDatetimeSchema.optional(),
});
export type GrantsMineResponse = z.infer<typeof grantsMineResponseSchema>;

export const grantIdParamsSchema = z.object({
  id: paramIdSchema,
});

export const revokeGrantBodySchema = z.object({
  comment: z.string().optional(),
  giveUp: z.boolean().optional(),
});
export type RevokeGrantBody = z.infer<typeof revokeGrantBodySchema>;

export const grantBundleHolderSchema = z.object({
  bundleGrantId: positiveIdSchema,
  bundle: z.object({ id: positiveIdSchema, name: z.string() }),
});
export type GrantBundleHolder = z.infer<typeof grantBundleHolderSchema>;

export const revokeGrantResponseSchema = z.object({
  id: positiveIdSchema,
  status: grantStatusSchema,
  revokeReason: revokeReasonSchema,
  requestId: positiveIdSchema.optional(),
  heldBy: z.array(grantBundleHolderSchema).optional(),
});
export type RevokeGrantResponse = z.infer<typeof revokeGrantResponseSchema>;

export const extendGrantBodySchema = z.object({
  requestedUntil: isoDatetimeSchema,
  justification: z.string().optional(),
});
export type ExtendGrantBody = z.infer<typeof extendGrantBodySchema>;

export const changeGrantLevelBodySchema = z.object({
  level: accessLevelSchema,
  justification: z.string().optional(),
});
export type ChangeGrantLevelBody = z.infer<typeof changeGrantLevelBodySchema>;
