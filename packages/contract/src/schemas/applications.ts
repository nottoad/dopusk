import { z } from "zod";
import {
  createListQuerySchema,
  createListResponseSchema,
  isoDatetimeSchema,
  optionalQueryString,
  positiveIdSchema,
} from "../common";

const CONTROL_CHARACTER = /\p{Cc}/u;
const TOKEN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

// A name holds one line; a description may also contain tabs and line feeds.
function validText(value: string, lineBreaks = false): boolean {
  return [...value].every(
    (character) =>
      !CONTROL_CHARACTER.test(character) ||
      (lineBreaks && (character === "\t" || character === "\n")),
  );
}

export const applicationIdSchema = z.uuid();
export type ApplicationId = z.infer<typeof applicationIdSchema>;

export const applicationSlugSchema = z.string().min(1).max(64).regex(TOKEN);
export const applicationMarkSchema = z.string().min(1).max(32).regex(TOKEN);

const applicationNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine((value) => validText(value));
const applicationDescriptionSchema = z
  .string()
  .max(1000)
  .refine((value) => validText(value, true));

export const applicationSummarySchema = z.object({
  id: applicationIdSchema,
  slug: applicationSlugSchema,
  name: z.string().min(1),
  mark: applicationMarkSchema.nullable(),
});
export type ApplicationSummary = z.infer<typeof applicationSummarySchema>;

export const applicationDetailSchema = applicationSummarySchema.extend({
  description: z.string().optional(),
  entitlementsCount: z.number().int().nonnegative(),
  createdAt: isoDatetimeSchema,
  updatedAt: isoDatetimeSchema,
});
export type ApplicationDetail = z.infer<typeof applicationDetailSchema>;

export const applicationListQuerySchema = createListQuerySchema({
  filters: { q: optionalQueryString },
});
export type ApplicationListQuery = z.infer<typeof applicationListQuerySchema>;

export const applicationListResponseSchema = createListResponseSchema(applicationDetailSchema);
export type ApplicationListResponse = z.infer<typeof applicationListResponseSchema>;

export const applicationParamsSchema = z.object({
  id: applicationIdSchema,
});

export const createApplicationBodySchema = z.object({
  slug: applicationSlugSchema,
  name: applicationNameSchema,
  mark: applicationMarkSchema.nullable().optional(),
  description: applicationDescriptionSchema.nullable().optional(),
});
export type CreateApplicationBody = z.infer<typeof createApplicationBodySchema>;

export const updateApplicationBodySchema = z
  .object({
    slug: applicationSlugSchema.optional(),
    name: applicationNameSchema.optional(),
    mark: applicationMarkSchema.nullable().optional(),
    description: applicationDescriptionSchema.nullable().optional(),
  })
  .refine((body) => Object.keys(body).length > 0);
export type UpdateApplicationBody = z.infer<typeof updateApplicationBodySchema>;

export const bulkAssignApplicationBodySchema = z.object({
  entitlementIds: z.array(positiveIdSchema).min(1),
  applicationId: applicationIdSchema.nullable(),
});
export type BulkAssignApplicationBody = z.infer<typeof bulkAssignApplicationBodySchema>;

export const bulkAssignApplicationResponseSchema = z.object({
  entitlementIds: z.array(positiveIdSchema),
  applicationId: applicationIdSchema.nullable(),
  changed: z.number().int().nonnegative(),
});
export type BulkAssignApplicationResponse = z.infer<typeof bulkAssignApplicationResponseSchema>;

export const deleteApplicationResponseSchema = z.object({
  deleted: z.literal(true),
  id: applicationIdSchema,
  detachedEntitlements: z.number().int().nonnegative(),
});
export type DeleteApplicationResponse = z.infer<typeof deleteApplicationResponseSchema>;
