import { z } from "zod";
import { isoDatetimeSchema } from "../common";

const rangeSchema = z.enum(["0", "1-10", "11-50", "51-200", "201-1000", "1001-5000", "5001+"]);
export type UsageRange = z.infer<typeof rangeSchema>;

export const usageConnectorSchema = z.enum([
  "github",
  "gitlab",
  "google-workspace",
  "keycloak",
  "kubernetes",
  "postgres",
  "other",
]);

export const usageReportSchema = z.strictObject({
  schema: z.literal(1),
  installationId: z.uuidv4(),
  version: z
    .string()
    .regex(/^\d{4}\.\d{1,2}\.\d{1,3}$/)
    .nullable(),
  deployment: z.enum(["helm", "compose", "other"]),
  size: z.strictObject({
    people: rangeSchema,
    systems: rangeSchema,
    catalogItems: rangeSchema,
    activeGrants: rangeSchema,
  }),
  connectors: z.partialRecord(usageConnectorSchema, rangeSchema),
  reconcile: z.strictObject({
    off: rangeSchema,
    observe: rangeSchema,
    enforce: rangeSchema,
  }),
});
export type UsageReport = z.infer<typeof usageReportSchema>;

export const telemetryOutcomeSchema = z.enum(["sent", "unreachable", "rejected"]);
export type TelemetryOutcome = z.infer<typeof telemetryOutcomeSchema>;

export const telemetryStatusSchema = z.object({
  status: z.enum(["on", "notice", "off"]),
  reason: z.enum(["stand", "config", "unanswered", "admin"]).optional(),
  firstSendOn: isoDatetimeSchema.optional(),
  lastAttemptOn: isoDatetimeSchema.optional(),
  lastOutcome: telemetryOutcomeSchema.optional(),
  lastPayload: z.string().max(4096).optional(),
  receiver: z.url(),
  preview: usageReportSchema,
  previewUsesSampleId: z.boolean(),
});
export type TelemetryStatus = z.infer<typeof telemetryStatusSchema>;
