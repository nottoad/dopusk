import type {
  AccessVisibility,
  AdminSettings,
  ClassTermPatch,
  ClassTermSetting,
  JustificationPolicy,
  Locale,
  RegistrationMode,
  RequestForOthersPolicy,
  RequestVisibility,
  StandardApproverMode,
  UpdateAdminSettingsBody,
} from "@dopusk/contract";
import {
  emailDomainSchema,
  MAX_ALLOWED_DOMAINS,
  MAX_EXTENSION_WINDOW_DAYS,
  MAX_RECERTIFICATION_DUE_DAYS,
  MAX_RECERTIFICATION_PERIOD_DAYS,
} from "@dopusk/contract";
import { z } from "zod";

interface ClassTermFormValues {
  perpetualDefault: boolean;
  defaultDays: string;
  maxDays: string;
  reminderDays: string;
}

export interface SettingsFormValues {
  accessVisibility: AccessVisibility;
  requestVisibility: RequestVisibility;
  standardMode: StandardApproverMode;
  privilegedRequired: "1" | "2";
  autoApproveOwnerRequests: boolean;
  justification: JustificationPolicy;
  standardTerm: ClassTermFormValues;
  privilegedTerm: ClassTermFormValues;
  requestForOthers: RequestForOthersPolicy;
  leadsManagementEnabled: boolean;
  agentsEnabled: boolean;
  serviceIdentitiesEnabled: boolean;
  offboardingRequiresApproval: boolean;
  reconcileModeRequiresApproval: boolean;
  memberImportApproval: AdminSettings["memberImportApproval"];
  peopleImportAuto: boolean;
  autoCancelDays: string;
  registrationMode: RegistrationMode;
  allowedDomains: string[];
  extensionWindowDays: string;
  defaultLanguage: Locale;
  telemetryEnabled: boolean | null;
  recertificationEnabled: boolean;
  recertificationPeriodDays: string;
  recertificationDueDays: string;
}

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
  telemetry: { enabled: null },
  recertificationEnabled: false,
  recertificationPeriodDays: 90,
  recertificationDueDays: 14,
  offboardingRequiresApproval: false,
  reconcileModeRequiresApproval: false,
  memberImportApproval: "off",
  peopleImportAuto: false,
};

const positiveIntStringSchema = z
  .string()
  .trim()
  .regex(/^[1-9]\d*$/);

const nonNegativeIntStringSchema = z.string().trim().regex(/^\d+$/);

export function parsePositiveInt(raw: string): number | null {
  const parsed = positiveIntStringSchema.safeParse(raw);
  if (!parsed.success) return null;
  const num = Number(parsed.data);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

export function parseNonNegativeInt(raw: string): number | null {
  const parsed = nonNegativeIntStringSchema.safeParse(raw);
  if (!parsed.success) return null;
  const num = Number(parsed.data);
  return Number.isSafeInteger(num) && num >= 0 ? num : null;
}

export function parseReminderDays(raw: string): number[] | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return [];
  const parts = trimmed.split(",").map((part) => part.trim());
  const result: number[] = [];
  for (const part of parts) {
    const val = parsePositiveInt(part);
    if (val === null) return null;
    if (!result.includes(val)) {
      result.push(val);
    }
  }
  return result.sort((a, b) => b - a);
}

export interface SettingsValidationErrors {
  "standardTerm.defaultDays"?: "positiveInt" | "defaultExceedsMax";
  "standardTerm.maxDays"?: "positiveInt";
  "standardTerm.reminderDays"?: "remindersInvalid";
  "privilegedTerm.defaultDays"?: "positiveInt" | "defaultExceedsMax";
  "privilegedTerm.maxDays"?: "positiveInt";
  "privilegedTerm.reminderDays"?: "remindersInvalid";
  autoCancelDays?: "nonNegativeInt";
  allowedDomains?: "domainRequired";
  extensionWindowDays?: "windowRange";
  recertificationPeriodDays?: "recertificationPeriodRange";
  recertificationDueDays?: "recertificationDueRange";
}

function validateClassTerm(
  term: ClassTermFormValues,
  prefix: "standardTerm" | "privilegedTerm",
  errors: SettingsValidationErrors,
): void {
  let defaultNum: number | null = null;
  if (!term.perpetualDefault) {
    defaultNum = parsePositiveInt(term.defaultDays);
    if (defaultNum === null) {
      errors[`${prefix}.defaultDays`] = "positiveInt";
    }
  }

  let maxNum: number | null = null;
  if (term.maxDays.trim().length > 0) {
    maxNum = parsePositiveInt(term.maxDays);
    if (maxNum === null) {
      errors[`${prefix}.maxDays`] = "positiveInt";
    }
  }

  if (defaultNum !== null && maxNum !== null && defaultNum > maxNum) {
    errors[`${prefix}.defaultDays`] = "defaultExceedsMax";
  }

  if (parseReminderDays(term.reminderDays) === null) {
    errors[`${prefix}.reminderDays`] = "remindersInvalid";
  }
}

export function validateSettingsForm(values: SettingsFormValues): SettingsValidationErrors {
  const errors: SettingsValidationErrors = {};
  validateClassTerm(values.standardTerm, "standardTerm", errors);
  validateClassTerm(values.privilegedTerm, "privilegedTerm", errors);
  if (parseNonNegativeInt(values.autoCancelDays) === null) {
    errors.autoCancelDays = "nonNegativeInt";
  }
  if (values.registrationMode === "domain" && values.allowedDomains.length === 0) {
    errors.allowedDomains = "domainRequired";
  }
  const windowDays = parsePositiveInt(values.extensionWindowDays);
  if (windowDays === null || windowDays > MAX_EXTENSION_WINDOW_DAYS) {
    errors.extensionWindowDays = "windowRange";
  }
  const periodDays = parsePositiveInt(values.recertificationPeriodDays);
  if (periodDays === null || periodDays > MAX_RECERTIFICATION_PERIOD_DAYS) {
    errors.recertificationPeriodDays = "recertificationPeriodRange";
  }
  const dueDays = parsePositiveInt(values.recertificationDueDays);
  if (dueDays === null || dueDays > MAX_RECERTIFICATION_DUE_DAYS) {
    errors.recertificationDueDays = "recertificationDueRange";
  }
  return errors;
}

export type DomainDraftResult =
  | { ok: true; domain: string }
  | { ok: false; error: "domainInvalid" | "domainDuplicate" | "domainTooMany" };

export function parseDomainDraft(raw: string, current: readonly string[]): DomainDraftResult {
  const parsed = emailDomainSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, error: "domainInvalid" };
  if (current.includes(parsed.data)) return { ok: false, error: "domainDuplicate" };
  if (current.length >= MAX_ALLOWED_DOMAINS) return { ok: false, error: "domainTooMany" };
  return { ok: true, domain: parsed.data };
}

function classTermToFormValues(term: ClassTermSetting): ClassTermFormValues {
  return {
    perpetualDefault: term.perpetualDefault,
    defaultDays: term.defaultDays !== undefined ? String(term.defaultDays) : "30",
    maxDays: term.maxDays !== undefined ? String(term.maxDays) : "",
    reminderDays: term.reminderDays.join(", "),
  };
}

export function adminSettingsToFormValues(settings: AdminSettings): SettingsFormValues {
  return {
    accessVisibility: settings.accessVisibility,
    requestVisibility: settings.requestVisibility,
    standardMode: settings.approvals.standardMode,
    privilegedRequired: settings.approvals.privilegedRequired === 2 ? "2" : "1",
    autoApproveOwnerRequests: settings.approvals.autoApproveOwnerRequests,
    justification: settings.justification,
    standardTerm: classTermToFormValues(settings.terms.standard),
    privilegedTerm: classTermToFormValues(settings.terms.privileged),
    requestForOthers: settings.requestForOthers,
    leadsManagementEnabled: settings.leadsManagementEnabled,
    agentsEnabled: settings.agentsEnabled,
    serviceIdentitiesEnabled: settings.serviceIdentitiesEnabled,
    offboardingRequiresApproval: settings.offboardingRequiresApproval,
    reconcileModeRequiresApproval: settings.reconcileModeRequiresApproval,
    memberImportApproval: settings.memberImportApproval,
    peopleImportAuto: settings.peopleImportAuto,
    autoCancelDays: String(settings.autoCancelDays),
    registrationMode: settings.registration.mode,
    allowedDomains: [...settings.registration.allowedDomains],
    extensionWindowDays: String(settings.extensionWindowDays),
    defaultLanguage: settings.defaultLanguage,
    telemetryEnabled: settings.telemetry.enabled,
    recertificationEnabled: settings.recertificationEnabled,
    recertificationPeriodDays: String(settings.recertificationPeriodDays),
    recertificationDueDays: String(settings.recertificationDueDays),
  };
}

export type SettingsFieldId =
  | "accessVisibility"
  | "requestVisibility"
  | "privilegedRequired"
  | "standardMode"
  | "autoApproveOwnerRequests"
  | "justification"
  | "standardTerm.perpetualDefault"
  | "standardTerm.defaultDays"
  | "standardTerm.maxDays"
  | "standardTerm.reminderDays"
  | "privilegedTerm.perpetualDefault"
  | "privilegedTerm.defaultDays"
  | "privilegedTerm.maxDays"
  | "privilegedTerm.reminderDays"
  | "requestForOthers"
  | "leadsManagementEnabled"
  | "agentsEnabled"
  | "serviceIdentitiesEnabled"
  | "offboardingRequiresApproval"
  | "reconcileModeRequiresApproval"
  | "memberImportApproval"
  | "peopleImportAuto"
  | "autoCancelDays"
  | "registrationMode"
  | "allowedDomains"
  | "extensionWindowDays"
  | "defaultLanguage"
  | "telemetryEnabled"
  | "recertificationEnabled"
  | "recertificationPeriodDays"
  | "recertificationDueDays";

export interface SettingsDiffEntry {
  field: SettingsFieldId;
  was: string;
  willBe: string;
}

type SettingsWarningKey =
  | "accessVisibilityTightened"
  | "requestVisibilityTightened"
  | "twoApprovalsEnabled"
  | "registrationDomainsAdded"
  | "registrationOpen"
  | "registrationTightened";

export interface SettingsWarning {
  key: SettingsWarningKey;
  domains?: string;
}

const ACCESS_VISIBILITY_RANK: Record<AccessVisibility, number> = {
  all: 0,
  owners_admins: 1,
  admins: 2,
};

function arraysEqual(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((val, idx) => val === b[idx]);
}

function sameDomains(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const sortedB = [...b].sort();
  return [...a].sort().every((domain, idx) => domain === sortedB[idx]);
}

function normalizeReminders(days: readonly number[]): number[] {
  return [...new Set(days)].sort((a, b) => b - a);
}

export function getModifiedFieldSet(
  baseline: AdminSettings,
  values: SettingsFormValues,
): Set<SettingsFieldId> {
  const modified = new Set<SettingsFieldId>();

  if (values.accessVisibility !== baseline.accessVisibility) {
    modified.add("accessVisibility");
  }
  if (values.requestVisibility !== baseline.requestVisibility) {
    modified.add("requestVisibility");
  }
  if (Number(values.privilegedRequired) !== baseline.approvals.privilegedRequired) {
    modified.add("privilegedRequired");
  }
  if (values.standardMode !== baseline.approvals.standardMode) {
    modified.add("standardMode");
  }
  if (values.autoApproveOwnerRequests !== baseline.approvals.autoApproveOwnerRequests) {
    modified.add("autoApproveOwnerRequests");
  }
  if (values.justification !== baseline.justification) {
    modified.add("justification");
  }

  const checkClassTerm = (
    baseTerm: ClassTermSetting,
    formTerm: ClassTermFormValues,
    prefix: "standardTerm" | "privilegedTerm",
  ) => {
    if (formTerm.perpetualDefault !== baseTerm.perpetualDefault) {
      modified.add(`${prefix}.perpetualDefault`);
    }
    if (!formTerm.perpetualDefault) {
      const nextDefault = parsePositiveInt(formTerm.defaultDays);
      if (nextDefault !== (baseTerm.defaultDays ?? null)) {
        modified.add(`${prefix}.defaultDays`);
      }
    }
    const nextMax =
      formTerm.maxDays.trim().length === 0 ? null : parsePositiveInt(formTerm.maxDays);
    if (nextMax !== (baseTerm.maxDays ?? null)) {
      modified.add(`${prefix}.maxDays`);
    }
    const nextReminders = parseReminderDays(formTerm.reminderDays);
    if (
      nextReminders === null ||
      !arraysEqual(nextReminders, normalizeReminders(baseTerm.reminderDays))
    ) {
      modified.add(`${prefix}.reminderDays`);
    }
  };

  checkClassTerm(baseline.terms.standard, values.standardTerm, "standardTerm");
  checkClassTerm(baseline.terms.privileged, values.privilegedTerm, "privilegedTerm");

  if (values.requestForOthers !== baseline.requestForOthers) {
    modified.add("requestForOthers");
  }
  if (values.leadsManagementEnabled !== baseline.leadsManagementEnabled) {
    modified.add("leadsManagementEnabled");
  }
  if (values.agentsEnabled !== baseline.agentsEnabled) {
    modified.add("agentsEnabled");
  }
  if (values.serviceIdentitiesEnabled !== baseline.serviceIdentitiesEnabled) {
    modified.add("serviceIdentitiesEnabled");
  }
  if (values.offboardingRequiresApproval !== baseline.offboardingRequiresApproval) {
    modified.add("offboardingRequiresApproval");
  }

  if (values.reconcileModeRequiresApproval !== baseline.reconcileModeRequiresApproval) {
    modified.add("reconcileModeRequiresApproval");
  }
  if (values.memberImportApproval !== baseline.memberImportApproval) {
    modified.add("memberImportApproval");
  }
  if (values.peopleImportAuto !== baseline.peopleImportAuto) {
    modified.add("peopleImportAuto");
  }

  const nextAutoCancel = parseNonNegativeInt(values.autoCancelDays);
  if (nextAutoCancel !== baseline.autoCancelDays) {
    modified.add("autoCancelDays");
  }

  if (values.registrationMode !== baseline.registration.mode) {
    modified.add("registrationMode");
  }
  if (!sameDomains(values.allowedDomains, baseline.registration.allowedDomains)) {
    modified.add("allowedDomains");
  }
  if (parsePositiveInt(values.extensionWindowDays) !== baseline.extensionWindowDays) {
    modified.add("extensionWindowDays");
  }
  if (values.defaultLanguage !== baseline.defaultLanguage) {
    modified.add("defaultLanguage");
  }
  if (values.telemetryEnabled !== null && values.telemetryEnabled !== baseline.telemetry.enabled) {
    modified.add("telemetryEnabled");
  }
  if (values.recertificationEnabled !== baseline.recertificationEnabled) {
    modified.add("recertificationEnabled");
  }
  if (parsePositiveInt(values.recertificationPeriodDays) !== baseline.recertificationPeriodDays) {
    modified.add("recertificationPeriodDays");
  }
  if (parsePositiveInt(values.recertificationDueDays) !== baseline.recertificationDueDays) {
    modified.add("recertificationDueDays");
  }

  return modified;
}

export function getTighteningWarnings(
  baseline: AdminSettings,
  values: SettingsFormValues,
): SettingsWarning[] {
  const warnings: SettingsWarning[] = [];

  if (
    ACCESS_VISIBILITY_RANK[values.accessVisibility] >
    ACCESS_VISIBILITY_RANK[baseline.accessVisibility]
  ) {
    warnings.push({ key: "accessVisibilityTightened" });
  }
  if (baseline.requestVisibility === "all" && values.requestVisibility === "participants") {
    warnings.push({ key: "requestVisibilityTightened" });
  }
  if (baseline.approvals.privilegedRequired === 1 && values.privilegedRequired === "2") {
    warnings.push({ key: "twoApprovalsEnabled" });
  }

  const before = baseline.registration;
  const nextMode = values.registrationMode;
  if (nextMode === "open" && before.mode !== "open") {
    warnings.push({ key: "registrationOpen" });
  }
  if (nextMode === "domain" && before.mode !== "open") {
    const known = before.mode === "domain" ? before.allowedDomains : [];
    const added = values.allowedDomains.filter((domain) => !known.includes(domain));
    if (added.length > 0) {
      warnings.push({
        key: "registrationDomainsAdded",
        domains: added.map((domain) => `@${domain}`).join(", "),
      });
    }
  }
  const tightened =
    (before.mode === "open" && nextMode !== "open") ||
    (before.mode === "domain" && nextMode === "closed") ||
    (before.mode === "domain" &&
      nextMode === "domain" &&
      before.allowedDomains.some((domain) => !values.allowedDomains.includes(domain)));
  if (tightened) {
    warnings.push({ key: "registrationTightened" });
  }

  return warnings;
}

export function buildUpdateSettingsBody(
  baseline: AdminSettings,
  values: SettingsFormValues,
  revision: number,
): UpdateAdminSettingsBody {
  const modified = getModifiedFieldSet(baseline, values);
  const settings: UpdateAdminSettingsBody["settings"] = {};

  if (modified.has("accessVisibility")) {
    settings.accessVisibility = values.accessVisibility;
  }
  if (modified.has("requestVisibility")) {
    settings.requestVisibility = values.requestVisibility;
  }

  const approvalsPatch: NonNullable<UpdateAdminSettingsBody["settings"]["approvals"]> = {};
  if (modified.has("standardMode")) {
    approvalsPatch.standardMode = values.standardMode;
  }
  if (modified.has("privilegedRequired")) {
    approvalsPatch.privilegedRequired = values.privilegedRequired === "2" ? 2 : 1;
  }
  if (modified.has("autoApproveOwnerRequests")) {
    approvalsPatch.autoApproveOwnerRequests = values.autoApproveOwnerRequests;
  }
  if (Object.keys(approvalsPatch).length > 0) {
    settings.approvals = approvalsPatch;
  }

  if (modified.has("justification")) {
    settings.justification = values.justification;
  }

  const buildClassPatch = (
    formTerm: ClassTermFormValues,
    prefix: "standardTerm" | "privilegedTerm",
  ): ClassTermPatch | undefined => {
    const patch: ClassTermPatch = {};
    if (modified.has(`${prefix}.perpetualDefault`)) {
      patch.perpetualDefault = formTerm.perpetualDefault;
    }
    if (modified.has(`${prefix}.defaultDays`) && !formTerm.perpetualDefault) {
      const val = parsePositiveInt(formTerm.defaultDays);
      if (val !== null) patch.defaultDays = val;
    }
    if (modified.has(`${prefix}.maxDays`)) {
      if (formTerm.maxDays.trim().length === 0) {
        patch.maxDays = null;
      } else {
        const val = parsePositiveInt(formTerm.maxDays);
        if (val !== null) patch.maxDays = val;
      }
    }
    if (modified.has(`${prefix}.reminderDays`)) {
      const parsed = parseReminderDays(formTerm.reminderDays);
      if (parsed !== null) patch.reminderDays = parsed;
    }
    return Object.keys(patch).length > 0 ? patch : undefined;
  };

  const stdPatch = buildClassPatch(values.standardTerm, "standardTerm");
  const privPatch = buildClassPatch(values.privilegedTerm, "privilegedTerm");
  if (stdPatch || privPatch) {
    settings.terms = {
      ...(stdPatch ? { standard: stdPatch } : {}),
      ...(privPatch ? { privileged: privPatch } : {}),
    };
  }

  if (modified.has("requestForOthers")) {
    settings.requestForOthers = values.requestForOthers;
  }
  if (modified.has("leadsManagementEnabled")) {
    settings.leadsManagementEnabled = values.leadsManagementEnabled;
  }
  if (modified.has("agentsEnabled")) {
    settings.agentsEnabled = values.agentsEnabled;
  }
  if (modified.has("serviceIdentitiesEnabled")) {
    settings.serviceIdentitiesEnabled = values.serviceIdentitiesEnabled;
  }
  if (modified.has("offboardingRequiresApproval")) {
    settings.offboardingRequiresApproval = values.offboardingRequiresApproval;
  }
  if (modified.has("reconcileModeRequiresApproval")) {
    settings.reconcileModeRequiresApproval = values.reconcileModeRequiresApproval;
  }
  if (modified.has("memberImportApproval")) {
    settings.memberImportApproval = values.memberImportApproval;
  }
  if (modified.has("peopleImportAuto")) {
    settings.peopleImportAuto = values.peopleImportAuto;
  }
  if (modified.has("autoCancelDays")) {
    const val = parseNonNegativeInt(values.autoCancelDays);
    if (val !== null) {
      settings.autoCancelDays = val;
    }
  }

  const registrationPatch: NonNullable<UpdateAdminSettingsBody["settings"]["registration"]> = {};
  if (modified.has("registrationMode")) {
    registrationPatch.mode = values.registrationMode;
  }
  if (modified.has("allowedDomains")) {
    registrationPatch.allowedDomains = [...values.allowedDomains];
  }
  if (Object.keys(registrationPatch).length > 0) {
    settings.registration = registrationPatch;
  }
  if (modified.has("extensionWindowDays")) {
    const val = parsePositiveInt(values.extensionWindowDays);
    if (val !== null) {
      settings.extensionWindowDays = val;
    }
  }
  if (modified.has("defaultLanguage")) {
    settings.defaultLanguage = values.defaultLanguage;
  }
  if (modified.has("telemetryEnabled") && values.telemetryEnabled !== null) {
    settings.telemetry = { enabled: values.telemetryEnabled };
  }
  if (modified.has("recertificationEnabled")) {
    settings.recertificationEnabled = values.recertificationEnabled;
  }
  if (modified.has("recertificationPeriodDays")) {
    const val = parsePositiveInt(values.recertificationPeriodDays);
    if (val !== null) {
      settings.recertificationPeriodDays = val;
    }
  }
  if (modified.has("recertificationDueDays")) {
    const val = parsePositiveInt(values.recertificationDueDays);
    if (val !== null) {
      settings.recertificationDueDays = val;
    }
  }

  return {
    settings,
    revision,
  };
}

export function getPatchedSettingsFields({
  approvals,
  registration,
  terms,
  telemetry,
  ...flat
}: UpdateAdminSettingsBody["settings"]): Set<SettingsFieldId> {
  const fields = new Set<SettingsFieldId>(Object.keys(flat) as (keyof typeof flat)[]);
  if (approvals?.standardMode !== undefined) fields.add("standardMode");
  if (approvals?.privilegedRequired !== undefined) fields.add("privilegedRequired");
  if (approvals?.autoApproveOwnerRequests !== undefined) fields.add("autoApproveOwnerRequests");
  if (registration?.mode !== undefined) fields.add("registrationMode");
  if (registration?.allowedDomains !== undefined) fields.add("allowedDomains");
  if (telemetry?.enabled !== undefined) fields.add("telemetryEnabled");
  for (const key of Object.keys(terms?.standard ?? {}) as (keyof ClassTermPatch)[]) {
    fields.add(`standardTerm.${key}`);
  }
  for (const key of Object.keys(terms?.privileged ?? {}) as (keyof ClassTermPatch)[]) {
    fields.add(`privilegedTerm.${key}`);
  }
  return fields;
}

type FieldEquality<T> = { [K in keyof T]?: (before: T[K], draft: T[K]) => boolean };

// After a conflict, compare the draft with the previous form, one field at a time.
export function rebaseFormValues(
  previous: AdminSettings,
  next: AdminSettings,
  values: SettingsFormValues,
): SettingsFormValues {
  const merge = <T extends object>(
    baseline: T,
    draft: T,
    incoming: T,
    equal: FieldEquality<T>,
  ): T => {
    const merged = { ...incoming };
    for (const key of Object.keys(merged) as (keyof T)[]) {
      const compare = equal[key];
      const unchanged = compare ? compare(baseline[key], draft[key]) : baseline[key] === draft[key];
      if (!unchanged) merged[key] = draft[key];
    }
    return merged;
  };

  const samePositiveInt = (before: string, draft: string) =>
    parsePositiveInt(before) === parsePositiveInt(draft);
  // Keep the text of an unreadable maximum so it differs from an empty field.
  const normalizeMaximum = (raw: string) => parsePositiveInt(raw) ?? raw.trim();
  const termEquality: FieldEquality<ClassTermFormValues> = {
    defaultDays: samePositiveInt,
    maxDays: (before, draft) => normalizeMaximum(before) === normalizeMaximum(draft),
    reminderDays: (before, draft) => {
      const beforeDays = parseReminderDays(before);
      const draftDays = parseReminderDays(draft);
      return beforeDays !== null && draftDays !== null && arraysEqual(beforeDays, draftDays);
    },
  };
  const {
    standardTerm: beforeStandard,
    privilegedTerm: beforePrivileged,
    ...baseline
  } = adminSettingsToFormValues(previous);
  const { standardTerm: draftStandard, privilegedTerm: draftPrivileged, ...draft } = values;
  const {
    standardTerm: nextStandard,
    privilegedTerm: nextPrivileged,
    ...incoming
  } = adminSettingsToFormValues(next);

  return {
    ...merge(baseline, draft, incoming, {
      autoCancelDays: (before, draft) => parseNonNegativeInt(before) === parseNonNegativeInt(draft),
      allowedDomains: sameDomains,
      extensionWindowDays: samePositiveInt,
      recertificationPeriodDays: samePositiveInt,
      recertificationDueDays: samePositiveInt,
    }),
    standardTerm: merge(beforeStandard, draftStandard, nextStandard, termEquality),
    privilegedTerm: merge(beforePrivileged, draftPrivileged, nextPrivileged, termEquality),
  };
}
