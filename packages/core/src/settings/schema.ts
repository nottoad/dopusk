import {
  type AdminSettings,
  adminSettingsSchema,
  type ClassTermPatch,
  type ClassTermSetting,
  type UpdateAdminSettingsBody,
  updateAdminSettingsBodySchema,
} from "@dopusk/contract";
import { AppError, type ValidationIssue } from "../errors";

export const SETTING_KEYS = [
  "accessVisibility",
  "requestVisibility",
  "approvals",
  "justification",
  "terms",
  "requestForOthers",
  "leadsManagementEnabled",
  "agentsEnabled",
  "serviceIdentitiesEnabled",
  "autoCancelDays",
  "registration",
  "extensionWindowDays",
  "defaultLanguage",
  "telemetry",
  "recertificationEnabled",
  "recertificationPeriodDays",
  "recertificationDueDays",
  "offboardingRequiresApproval",
  "reconcileModeRequiresApproval",
  "memberImportApproval",
  "peopleImportAuto",
] as const;

export type SettingKey = (typeof SETTING_KEYS)[number];

export const DEFAULT_ADMIN_SETTINGS: AdminSettings = {
  accessVisibility: "all",
  requestVisibility: "all",
  approvals: {
    standardMode: "owner_or_admin",
    privilegedRequired: 1,
    autoApproveOwnerRequests: false,
  },
  justification: "always",
  terms: {
    standard: {
      perpetualDefault: true,
      reminderDays: [14, 7, 1],
    },
    privileged: {
      perpetualDefault: false,
      defaultDays: 30,
      maxDays: 90,
      reminderDays: [14, 7, 1],
    },
  },
  requestForOthers: "all",
  leadsManagementEnabled: false,
  agentsEnabled: false,
  serviceIdentitiesEnabled: false,
  autoCancelDays: 14,
  registration: {
    mode: "closed",
    allowedDomains: [],
  },
  extensionWindowDays: 14,
  defaultLanguage: "en",
  telemetry: { enabled: true },
  recertificationEnabled: false,
  recertificationPeriodDays: 90,
  recertificationDueDays: 14,
  offboardingRequiresApproval: false,
  reconcileModeRequiresApproval: false,
  memberImportApproval: "off",
  peopleImportAuto: false,
};

function formatZodPath(prefix: string, path: readonly PropertyKey[]): string {
  const suffix = path.map((segment) => String(segment)).join(".");
  if (!prefix) return suffix || "root";
  return suffix ? `${prefix}.${suffix}` : prefix;
}

function mergeClassTerm(current: ClassTermSetting, patch?: ClassTermPatch): ClassTermSetting {
  if (!patch) {
    return {
      ...current,
      reminderDays: [...current.reminderDays],
    };
  }
  // `null` in the patch means "no limit": the key is dropped from the stored term.
  const maxDays = patch.maxDays === undefined ? current.maxDays : (patch.maxDays ?? undefined);
  return {
    perpetualDefault: patch.perpetualDefault ?? current.perpetualDefault,
    ...(patch.defaultDays !== undefined || current.defaultDays !== undefined
      ? { defaultDays: patch.defaultDays ?? current.defaultDays }
      : {}),
    ...(maxDays !== undefined ? { maxDays } : {}),
    reminderDays:
      patch.reminderDays !== undefined ? [...patch.reminderDays] : [...current.reminderDays],
  };
}

function hasClassTermPatch(patch?: ClassTermPatch): boolean {
  if (!patch) return false;
  return (
    patch.perpetualDefault !== undefined ||
    patch.defaultDays !== undefined ||
    patch.maxDays !== undefined ||
    patch.reminderDays !== undefined
  );
}

export function collectPatchedSettingKeys(
  patch: UpdateAdminSettingsBody["settings"],
): SettingKey[] {
  const keys: SettingKey[] = [];
  if (patch.accessVisibility !== undefined) keys.push("accessVisibility");
  if (patch.requestVisibility !== undefined) keys.push("requestVisibility");
  if (
    patch.approvals !== undefined &&
    (patch.approvals.standardMode !== undefined ||
      patch.approvals.privilegedRequired !== undefined ||
      patch.approvals.autoApproveOwnerRequests !== undefined)
  ) {
    keys.push("approvals");
  }
  if (patch.justification !== undefined) keys.push("justification");
  if (
    patch.terms !== undefined &&
    (hasClassTermPatch(patch.terms.standard) || hasClassTermPatch(patch.terms.privileged))
  ) {
    keys.push("terms");
  }
  if (patch.requestForOthers !== undefined) keys.push("requestForOthers");
  if (patch.leadsManagementEnabled !== undefined) keys.push("leadsManagementEnabled");
  if (patch.agentsEnabled !== undefined) keys.push("agentsEnabled");
  if (patch.serviceIdentitiesEnabled !== undefined) keys.push("serviceIdentitiesEnabled");
  if (patch.autoCancelDays !== undefined) keys.push("autoCancelDays");
  if (
    patch.registration !== undefined &&
    (patch.registration.mode !== undefined || patch.registration.allowedDomains !== undefined)
  ) {
    keys.push("registration");
  }
  if (patch.extensionWindowDays !== undefined) keys.push("extensionWindowDays");
  if (patch.defaultLanguage !== undefined) keys.push("defaultLanguage");
  if (patch.telemetry !== undefined) keys.push("telemetry");
  if (patch.recertificationEnabled !== undefined) keys.push("recertificationEnabled");
  if (patch.recertificationPeriodDays !== undefined) keys.push("recertificationPeriodDays");
  if (patch.recertificationDueDays !== undefined) keys.push("recertificationDueDays");
  if (patch.offboardingRequiresApproval !== undefined) keys.push("offboardingRequiresApproval");
  if (patch.reconcileModeRequiresApproval !== undefined) keys.push("reconcileModeRequiresApproval");
  if (patch.memberImportApproval !== undefined) keys.push("memberImportApproval");
  if (patch.peopleImportAuto !== undefined) keys.push("peopleImportAuto");
  return keys;
}

export function mergeAdminSettings(
  current: AdminSettings,
  patch: UpdateAdminSettingsBody["settings"],
): AdminSettings {
  return {
    accessVisibility: patch.accessVisibility ?? current.accessVisibility,
    requestVisibility: patch.requestVisibility ?? current.requestVisibility,
    approvals: {
      standardMode: patch.approvals?.standardMode ?? current.approvals.standardMode,
      privilegedRequired:
        patch.approvals?.privilegedRequired ?? current.approvals.privilegedRequired,
      autoApproveOwnerRequests:
        patch.approvals?.autoApproveOwnerRequests ?? current.approvals.autoApproveOwnerRequests,
    },
    justification: patch.justification ?? current.justification,
    terms: {
      standard: mergeClassTerm(current.terms.standard, patch.terms?.standard),
      privileged: mergeClassTerm(current.terms.privileged, patch.terms?.privileged),
    },
    requestForOthers: patch.requestForOthers ?? current.requestForOthers,
    leadsManagementEnabled: patch.leadsManagementEnabled ?? current.leadsManagementEnabled,
    agentsEnabled: patch.agentsEnabled ?? current.agentsEnabled,
    serviceIdentitiesEnabled: patch.serviceIdentitiesEnabled ?? current.serviceIdentitiesEnabled,
    autoCancelDays: patch.autoCancelDays ?? current.autoCancelDays,
    registration: {
      mode: patch.registration?.mode ?? current.registration.mode,
      allowedDomains: [
        ...(patch.registration?.allowedDomains ?? current.registration.allowedDomains),
      ],
    },
    extensionWindowDays: patch.extensionWindowDays ?? current.extensionWindowDays,
    defaultLanguage: patch.defaultLanguage ?? current.defaultLanguage,
    telemetry: { enabled: patch.telemetry?.enabled ?? current.telemetry.enabled },
    recertificationEnabled: patch.recertificationEnabled ?? current.recertificationEnabled,
    recertificationPeriodDays: patch.recertificationPeriodDays ?? current.recertificationPeriodDays,
    recertificationDueDays: patch.recertificationDueDays ?? current.recertificationDueDays,
    offboardingRequiresApproval:
      patch.offboardingRequiresApproval ?? current.offboardingRequiresApproval,
    reconcileModeRequiresApproval:
      patch.reconcileModeRequiresApproval ?? current.reconcileModeRequiresApproval,
    memberImportApproval: patch.memberImportApproval ?? current.memberImportApproval,
    peopleImportAuto: patch.peopleImportAuto ?? current.peopleImportAuto,
  };
}

export function validateUpdateAdminSettingsInput(input: unknown): UpdateAdminSettingsBody {
  const parsed = updateAdminSettingsBodySchema.safeParse(input);
  if (!parsed.success) {
    const issues: ValidationIssue[] = parsed.error.issues.map((issue) => ({
      path: formatZodPath("", issue.path),
      message: issue.message,
    }));
    throw new AppError("validation", "Invalid settings update", { issues });
  }
  return parsed.data;
}

export function validateAdminSettings(
  value: unknown,
  pathPrefix = "settings",
  patch?: UpdateAdminSettingsBody["settings"],
): AdminSettings {
  const parsed = adminSettingsSchema.safeParse(value);
  if (!parsed.success) {
    const issues: ValidationIssue[] = parsed.error.issues.map((issue) => ({
      path: formatZodPath(pathPrefix, issue.path),
      message: issue.message,
    }));
    throw new AppError("validation", "Invalid admin settings", { issues });
  }

  const issues: ValidationIssue[] = [];
  for (const cls of ["standard", "privileged"] as const) {
    const term = parsed.data.terms[cls];
    if (!term.perpetualDefault && term.defaultDays === undefined) {
      issues.push({
        path: `${pathPrefix}.terms.${cls}.defaultDays`,
        message: "Default duration is required when perpetual is disabled",
      });
    }
    if (
      term.defaultDays !== undefined &&
      term.maxDays !== undefined &&
      term.maxDays < term.defaultDays
    ) {
      const updatedDefaultOnly =
        patch?.terms?.[cls]?.defaultDays !== undefined &&
        patch?.terms?.[cls]?.maxDays === undefined;
      issues.push({
        path: updatedDefaultOnly
          ? `${pathPrefix}.terms.${cls}.defaultDays`
          : `${pathPrefix}.terms.${cls}.maxDays`,
        message: "Maximum duration cannot be smaller than default duration",
      });
    }
  }

  if (issues.length > 0) {
    throw new AppError("validation", "Invalid admin settings", { issues });
  }

  return parsed.data;
}
