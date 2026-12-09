import { z } from "zod";
import {
  connectorErrorReasonSchema,
  isoDatetimeSchema,
  localeSchema,
  outboxOperationSchema,
  outboxStatusSchema,
  paramIdSchema,
  personSummarySchema,
  positiveIdSchema,
  userRoleSchema,
} from "../common";

export const themeSchema = z.enum(["light", "dark", "system"]);
export type Theme = z.infer<typeof themeSchema>;

export const signInProviderTypeSchema = z.enum(["oidc", "github"]);
export type SignInProviderType = z.infer<typeof signInProviderTypeSchema>;

export const authProvidersResponseSchema = z.object({
  providers: z.array(
    z.object({
      id: z.string().min(1),
      name: z.string().min(1),
      type: signInProviderTypeSchema,
    }),
  ),
});
export type AuthProvidersResponse = z.infer<typeof authProvidersResponseSchema>;

export const signInMethodSchema = z.object({
  id: z.string().min(1),
  providerId: z.string().min(1),
  providerName: z.string().min(1),
  type: signInProviderTypeSchema.optional(),
  linkedAt: isoDatetimeSchema,
  canUnlink: z.boolean(),
});
export type SignInMethod = z.infer<typeof signInMethodSchema>;

export const signInMethodsResponseSchema = z.object({
  items: z.array(signInMethodSchema),
});
export type SignInMethodsResponse = z.infer<typeof signInMethodsResponseSchema>;

export const signInMethodProviderParamsSchema = z.object({
  providerId: z.string().min(1),
});

export const signInMethodIdParamsSchema = z.object({
  id: z.string().min(1),
});

export const personSignInMethodParamsSchema = z.object({
  id: paramIdSchema,
  accountId: z.string().min(1),
});

export const signInMethodUnlinkResponseSchema = z.object({
  id: z.string().min(1),
  unlinked: z.literal(true),
});
export type SignInMethodUnlinkResponse = z.infer<typeof signInMethodUnlinkResponseSchema>;

export const connectSignInMethodResponseSchema = z.object({
  url: z.string().min(1),
});
export type ConnectSignInMethodResponse = z.infer<typeof connectSignInMethodResponseSchema>;

export const redeemLoginLinkBodySchema = z.object({
  token: z.string().min(1).max(256),
});
export type RedeemLoginLinkBody = z.infer<typeof redeemLoginLinkBodySchema>;

export const redeemLoginLinkResponseSchema = z.object({
  ok: z.literal(true),
});
export type RedeemLoginLinkResponse = z.infer<typeof redeemLoginLinkResponseSchema>;

export const meResponseSchema = z.object({
  email: z.string().min(1),
  person: personSummarySchema,
  role: userRoleSchema,
  locale: localeSchema,
  theme: themeSchema,
  owns: z.array(positiveIdSchema),
  adminCount: z.number().int().nonnegative().optional(),
});
export type MeResponse = z.infer<typeof meResponseSchema>;

export const updateMeBodySchema = z.union([
  z.object({
    locale: localeSchema,
    theme: themeSchema.optional(),
    expectedPersonId: positiveIdSchema.optional(),
  }),
  z.object({
    locale: localeSchema.optional(),
    theme: themeSchema,
    expectedPersonId: positiveIdSchema.optional(),
  }),
]);
export type UpdateMeBody = z.infer<typeof updateMeBodySchema>;

export const taskParamsSchema = z.object({
  id: paramIdSchema,
});

export const taskResponseSchema = z.object({
  id: positiveIdSchema,
  operation: outboxOperationSchema,
  status: outboxStatusSchema,
  attempts: z.number().int().nonnegative(),
  result: z.record(z.string(), z.unknown()).optional(),
  error: connectorErrorReasonSchema.optional(),
  createdAt: isoDatetimeSchema,
  finishedAt: isoDatetimeSchema.optional(),
});
export type TaskResponse = z.infer<typeof taskResponseSchema>;
