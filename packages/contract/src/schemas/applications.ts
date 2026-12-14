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

export const applicationIdSchema = z.uuid({ error: "invalid_application_id" });
export type ApplicationId = z.infer<typeof applicationIdSchema>;

function token(maxLength: number, error: string) {
  return z
    .string({ error })
    .refine((value) => value.length <= maxLength && TOKEN.test(value), { error });
}

export const applicationSlugSchema = token(64, "invalid_application_slug");
export const applicationMarkSchema = token(32, "invalid_application_mark");

const applicationNameSchema = z
  .string({ error: "invalid_application_name" })
  .trim()
  .min(1, { error: "invalid_application_name", abort: true })
  .max(120, { error: "invalid_application_name", abort: true })
  .refine((value) => validText(value), { error: "invalid_application_name" });
const applicationDescriptionSchema = z
  .string({ error: "invalid_application_description" })
  .max(1000, { error: "invalid_application_description", abort: true })
  .refine((value) => validText(value, true), { error: "invalid_application_description" });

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

export const catalogApplicationItemSchema = applicationSummarySchema.extend({
  systemCodes: z.array(z.string().min(1)),
});
export type CatalogApplicationItem = z.infer<typeof catalogApplicationItemSchema>;

// Every signed-in caller reads the summaries to filter the catalog; counts and descriptions
// stay in the administrator's directory.
export const catalogApplicationsResponseSchema = z.object({
  items: z.array(catalogApplicationItemSchema),
});
export type CatalogApplicationsResponse = z.infer<typeof catalogApplicationsResponseSchema>;

export const optionalQueryApplicationId = z.preprocess(
  (value: unknown) => (value === "" ? undefined : value),
  applicationIdSchema.optional(),
);

export const applicationMatchQuerySchema = z.object({
  name: z.string(),
  path: z.string(),
});
export type ApplicationMatchQuery = z.infer<typeof applicationMatchQuerySchema>;

export const applicationMatchResponseSchema = z.object({
  application: applicationSummarySchema.nullable(),
});
export type ApplicationMatchResponse = z.infer<typeof applicationMatchResponseSchema>;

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
  .refine((body) => Object.values(body).some((value) => value !== undefined), {
    error: "application_update_empty",
  });
export type UpdateApplicationBody = z.infer<typeof updateApplicationBodySchema>;

export const bulkAssignApplicationBodySchema = z.object({
  entitlementIds: z.array(positiveIdSchema).min(1, "entitlements_required"),
  applicationId: applicationIdSchema.nullable(),
});
export type BulkAssignApplicationBody = z.infer<typeof bulkAssignApplicationBodySchema>;

export const setEntitlementApplicationBodySchema = z.object({
  applicationId: applicationIdSchema.nullable(),
});
export type SetEntitlementApplicationBody = z.infer<typeof setEntitlementApplicationBodySchema>;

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
