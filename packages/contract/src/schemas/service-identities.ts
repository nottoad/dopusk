import { z } from "zod";
import {
  createListQuerySchema,
  createListResponseSchema,
  isoDatetimeSchema,
  optionalQueryPositiveId,
  paramIdSchema,
  personStatusSchema,
  personSummarySchema,
  pgTextSchema,
  positiveIdSchema,
} from "../common";

export const MAX_SERVICE_IDENTITY_LOGIN_LENGTH = 128;
export const MAX_SERVICE_IDENTITY_NAME_LENGTH = 200;
export const MAX_SERVICE_IDENTITY_PURPOSE_LENGTH = 500;

const CONTROL_CHARACTER = /\p{Cc}/u;
const LOGIN_PATTERN = /^[a-zA-Z0-9._-]+$/;

export const serviceIdentityLoginSchema = pgTextSchema
  .trim()
  .min(1)
  .max(MAX_SERVICE_IDENTITY_LOGIN_LENGTH)
  .refine(
    (value) => LOGIN_PATTERN.test(value),
    "Login may contain only letters, digits, dots, underscores, and hyphens",
  );

export const serviceIdentityFullNameSchema = pgTextSchema
  .trim()
  .min(1)
  .max(MAX_SERVICE_IDENTITY_NAME_LENGTH)
  .refine((value) => !CONTROL_CHARACTER.test(value), "Must not contain control characters");

export const serviceIdentityPurposeSchema = pgTextSchema
  .trim()
  .min(1)
  .max(MAX_SERVICE_IDENTITY_PURPOSE_LENGTH)
  .refine(
    (value) => [...value].every((ch) => !CONTROL_CHARACTER.test(ch) || ch === "\t" || ch === "\n"),
    "Must not contain control characters",
  );

export const serviceIdentitySchema = z.object({
  id: positiveIdSchema,
  login: z.string().min(1),
  fullName: z.string().min(1),
  status: personStatusSchema,
  owner: personSummarySchema.optional(),
  purpose: z.string().min(1).optional(),
  createdAt: isoDatetimeSchema,
  disabledAt: isoDatetimeSchema.optional(),
});
export type ServiceIdentity = z.infer<typeof serviceIdentitySchema>;

export const myServiceIdentitiesResponseSchema = z.object({
  items: z.array(serviceIdentitySchema),
});
export type MyServiceIdentitiesResponse = z.infer<typeof myServiceIdentitiesResponseSchema>;

export const createServiceIdentityBodySchema = z.object({
  login: serviceIdentityLoginSchema,
  fullName: serviceIdentityFullNameSchema,
  purpose: serviceIdentityPurposeSchema,
});
export type CreateServiceIdentityBody = z.infer<typeof createServiceIdentityBodySchema>;

export const serviceIdentityParamsSchema = z.object({
  id: paramIdSchema,
});

export const retireServiceIdentityBodySchema = z.object({
  justification: pgTextSchema.trim().min(1).max(1000).optional(),
});
export type RetireServiceIdentityBody = z.infer<typeof retireServiceIdentityBodySchema>;

export const adminServiceIdentitiesListQuerySchema = createListQuerySchema({
  filters: {
    ownerId: optionalQueryPositiveId,
  },
});
export type AdminServiceIdentitiesListQuery = z.infer<typeof adminServiceIdentitiesListQuerySchema>;

export const adminServiceIdentitiesListResponseSchema =
  createListResponseSchema(serviceIdentitySchema);
export type AdminServiceIdentitiesListResponse = z.infer<
  typeof adminServiceIdentitiesListResponseSchema
>;

export const setServiceIdentityOwnerBodySchema = z.object({
  ownerId: positiveIdSchema,
});
export type SetServiceIdentityOwnerBody = z.infer<typeof setServiceIdentityOwnerBodySchema>;

export const issueServiceCredentialBodySchema = z.strictObject({
  recipientKey: z.base64url().length(1622),
});
export type IssueServiceCredentialBody = z.output<typeof issueServiceCredentialBodySchema>;

export const serviceCredentialPickupResponseSchema = z.strictObject({
  sealed: z.base64url(),
});
export type ServiceCredentialPickupResponse = z.output<
  typeof serviceCredentialPickupResponseSchema
>;

export const serviceCredentialParamsSchema = z.object({
  id: paramIdSchema,
});

export const serviceCredentialSchema = z.object({
  id: positiveIdSchema,
  grantId: positiveIdSchema,
  externalId: z.string().min(1),
  issuedAt: isoDatetimeSchema,
  expiresAt: isoDatetimeSchema,
  deliveredAt: isoDatetimeSchema.optional(),
  revokedAt: isoDatetimeSchema.optional(),
  issuedBy: personSummarySchema.optional(),
});
export type ServiceCredential = z.infer<typeof serviceCredentialSchema>;

export const grantServiceCredentialsResponseSchema = z.object({
  items: z.array(serviceCredentialSchema),
});
export type GrantServiceCredentialsResponse = z.infer<typeof grantServiceCredentialsResponseSchema>;
