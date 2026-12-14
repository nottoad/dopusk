import { z } from "zod";
import {
  accessVisibilitySchema,
  isoDatetimeSchema,
  justificationPolicySchema,
  localeSchema,
  positiveIdSchema,
  reconcileCeilingOverrideSchema,
  reconcileModeSchema,
  registrationModeSchema,
  requestForOthersPolicySchema,
  requestVisibilitySchema,
  standardApproverModeSchema,
  systemMarkSchema,
} from "../common";
import {
  recertificationDueDaysSchema,
  recertificationEnabledSchema,
  recertificationPeriodDaysSchema,
} from "./recertification";
import { telemetryStatusSchema } from "./telemetry";

export const telemetrySettingSchema = z.strictObject({ enabled: z.boolean().nullable() });

const effectiveTermConfigSchema = z.object({
  perpetualDefault: z.boolean(),
  defaultDays: z.number().int().positive().optional(),
  maxDays: z.number().int().positive().optional(),
});
export type EffectiveTermConfig = z.infer<typeof effectiveTermConfigSchema>;

export const effectiveSettingsResponseSchema = z.object({
  requestForOthers: z.boolean(),
  justificationRequired: z.object({
    standard: z.boolean(),
    privileged: z.boolean(),
  }),
  terms: z.object({
    standard: effectiveTermConfigSchema,
    privileged: effectiveTermConfigSchema,
  }),
  accessVisibility: accessVisibilitySchema,
  requestVisibility: requestVisibilitySchema,
  serviceIdentitiesEnabled: z.boolean(),
  agentsEnabled: z.boolean(),
});
export type EffectiveSettingsResponse = z.infer<typeof effectiveSettingsResponseSchema>;

const classTermSettingSchema = effectiveTermConfigSchema.extend({
  reminderDays: z.array(z.number().int().positive()),
});
export type ClassTermSetting = z.infer<typeof classTermSettingSchema>;

const DOMAIN_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export const MAX_ALLOWED_DOMAINS = 50;

export const emailDomainSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .refine(
    (value) => {
      const labels = value.split(".");
      return labels.length >= 2 && labels.every((label) => DOMAIN_LABEL.test(label));
    },
    { message: "Expected a domain name such as example.com" },
  );

const allowedDomainsSchema = z
  .array(emailDomainSchema)
  .max(MAX_ALLOWED_DOMAINS)
  .superRefine((domains, ctx) => {
    const seen = new Set<string>();
    domains.forEach((domain, index) => {
      if (seen.has(domain)) {
        ctx.addIssue({ code: "custom", path: [index], message: "Domain is listed twice" });
      }
      seen.add(domain);
    });
  });

export const registrationSettingSchema = z
  .object({
    mode: registrationModeSchema,
    allowedDomains: allowedDomainsSchema,
  })
  .superRefine((value, ctx) => {
    if (value.mode === "domain" && value.allowedDomains.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["allowedDomains"],
        message: "At least one domain is required when the mode is domain",
      });
    }
  });

export const MAX_EXTENSION_WINDOW_DAYS = 365;
const extensionWindowDaysSchema = z.number().int().min(1).max(MAX_EXTENSION_WINDOW_DAYS);

export const adminSettingsSchema = z.object({
  accessVisibility: accessVisibilitySchema,
  requestVisibility: requestVisibilitySchema,
  approvals: z.object({
    standardMode: standardApproverModeSchema,
    privilegedRequired: z.union([z.literal(1), z.literal(2)]),
    autoApproveOwnerRequests: z.boolean().default(false),
  }),
  justification: justificationPolicySchema,
  terms: z.object({
    standard: classTermSettingSchema,
    privileged: classTermSettingSchema,
  }),
  requestForOthers: requestForOthersPolicySchema,
  leadsManagementEnabled: z.boolean(),
  agentsEnabled: z.boolean(),
  serviceIdentitiesEnabled: z.boolean(),
  autoCancelDays: z.number().int().nonnegative(),
  registration: registrationSettingSchema,
  extensionWindowDays: extensionWindowDaysSchema,
  defaultLanguage: localeSchema,
  telemetry: telemetrySettingSchema,
  recertificationEnabled: recertificationEnabledSchema,
  recertificationPeriodDays: recertificationPeriodDaysSchema,
  recertificationDueDays: recertificationDueDaysSchema,
  offboardingRequiresApproval: z.boolean(),
  reconcileModeRequiresApproval: z.boolean(),
  memberImportApproval: z.enum(["off", "own_account", "all"]),
  peopleImportAuto: z.boolean(),
});
export type AdminSettings = z.infer<typeof adminSettingsSchema>;

const readonlyConfigSummarySchema = z.object({
  systems: z.array(
    z.object({
      code: z.string().min(1),
      name: z.string().min(1),
      type: z.string().min(1),
      reconcileCeiling: reconcileModeSchema,
      effectiveCeiling: reconcileModeSchema,
      mark: systemMarkSchema,
      iconAt: isoDatetimeSchema.optional(),
    }),
  ),
  notifyChannels: z.array(
    z.object({
      name: z.string().min(1),
      adapter: z.string().min(1),
    }),
  ),
  identitySystem: z.string().min(1),
  reconcileCeiling: reconcileCeilingOverrideSchema.optional(),
});
export type ReadonlyConfigSummary = z.infer<typeof readonlyConfigSummarySchema>;

export const settingsUpdatedBySchema = z.object({
  id: positiveIdSchema,
  login: z.string().min(1),
  fullName: z.string().min(1),
});

export const adminSettingsResponseSchema = z.object({
  settings: adminSettingsSchema,
  revision: z.number().int().positive(),
  config: readonlyConfigSummarySchema,
  telemetry: telemetryStatusSchema,
  updatedAt: isoDatetimeSchema.optional(),
  updatedBy: settingsUpdatedBySchema.optional(),
});
export type AdminSettingsResponse = z.infer<typeof adminSettingsResponseSchema>;

const classTermPatchSchema = z.object({
  perpetualDefault: z.boolean().optional(),
  defaultDays: z.number().int().positive().optional(),
  maxDays: z.number().int().positive().nullable().optional(),
  reminderDays: z.array(z.number().int().positive()).optional(),
});
export type ClassTermPatch = z.infer<typeof classTermPatchSchema>;

export const updateAdminSettingsBodySchema = z.object({
  settings: z.object({
    accessVisibility: accessVisibilitySchema.optional(),
    requestVisibility: requestVisibilitySchema.optional(),
    approvals: z
      .object({
        standardMode: standardApproverModeSchema.optional(),
        privilegedRequired: z.union([z.literal(1), z.literal(2)]).optional(),
        autoApproveOwnerRequests: z.boolean().optional(),
      })
      .optional(),
    justification: justificationPolicySchema.optional(),
    terms: z
      .object({
        standard: classTermPatchSchema.optional(),
        privileged: classTermPatchSchema.optional(),
      })
      .optional(),
    requestForOthers: requestForOthersPolicySchema.optional(),
    leadsManagementEnabled: z.boolean().optional(),
    agentsEnabled: z.boolean().optional(),
    serviceIdentitiesEnabled: z.boolean().optional(),
    autoCancelDays: z.number().int().nonnegative().optional(),
    registration: z
      .object({
        mode: registrationModeSchema.optional(),
        allowedDomains: allowedDomainsSchema.optional(),
      })
      .optional(),
    extensionWindowDays: extensionWindowDaysSchema.optional(),
    defaultLanguage: localeSchema.optional(),
    telemetry: z.strictObject({ enabled: z.boolean() }).optional(),
    recertificationEnabled: recertificationEnabledSchema.optional(),
    recertificationPeriodDays: recertificationPeriodDaysSchema.optional(),
    recertificationDueDays: recertificationDueDaysSchema.optional(),
    offboardingRequiresApproval: z.boolean().optional(),
    reconcileModeRequiresApproval: z.boolean().optional(),
    memberImportApproval: z.enum(["off", "own_account", "all"]).optional(),
    peopleImportAuto: z.boolean().optional(),
  }),
  revision: z.number().int().positive(),
});
export type UpdateAdminSettingsBody = z.infer<typeof updateAdminSettingsBodySchema>;

export const updateAdminSettingsResponseSchema = z.object({
  settings: adminSettingsSchema,
  revision: z.number().int().positive(),
  updatedAt: isoDatetimeSchema.optional(),
  updatedBy: settingsUpdatedBySchema.optional(),
});
export type UpdateAdminSettingsResponse = z.infer<typeof updateAdminSettingsResponseSchema>;
