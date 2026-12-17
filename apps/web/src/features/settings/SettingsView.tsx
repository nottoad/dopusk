import type {
  AccessVisibility,
  AdminSettings,
  AdminSettingsResponse,
  JustificationPolicy,
  Locale,
  ReconcileMode,
  RequestForOthersPolicy,
  RequestVisibility,
  StandardApproverMode,
} from "@dopusk/contract";
import { formatDate, formatTime, formatUnitDays } from "@dopusk/i18n";
import {
  Banner,
  Button,
  Checkbox,
  ConfirmDialog,
  InlineSelect,
  PageHead,
  Panel,
  PanelBody,
  PanelFooter,
  PanelHeader,
  PillGroup,
  SettingRow,
  SkeletonRows,
  SystemMark,
  TextField,
  useToast,
} from "@dopusk/ui";
import { useForm, useStore } from "@tanstack/react-form";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useBlocker } from "@tanstack/react-router";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { ApiError, getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  adminSettingsQueryOptions,
  meQueryOptions,
  settingsKeys,
  updateAdminSettingsMutationOptions,
} from "../../services";
import { GovernanceApprovals } from "../governance/GovernanceApprovals";
import { linkInText, PersonLink } from "../links";
import { SetupStatusPanel } from "../setup/SetupStatusPanel";
import { BlockErrorState, LostConnectionBanner, NoAccessState } from "../shell/StateScreens";
import { RoleLevelsPanel } from "./RoleLevelsPanel";
import {
  type ServerDomainError,
  SignInGroup,
  useDomainDraft,
  useSettingsWarningText,
  useSignInLabels,
} from "./SignInGroup";
import {
  adminSettingsToFormValues,
  buildUpdateSettingsBody,
  DEFAULT_ADMIN_SETTINGS,
  getModifiedFieldSet,
  getTighteningWarnings,
  parseNonNegativeInt,
  parsePositiveInt,
  parseReminderDays,
  rebaseFormValues,
  type SettingsDiffEntry,
  type SettingsFieldId,
  type SettingsFormValues,
  type SettingsValidationErrors,
  validateSettingsForm,
} from "./settingsModel";
import { telemetryChoiceKey, UsageStatisticsPanel } from "./UsageStatisticsPanel";

interface ConflictBannerState {
  person?: string;
  at?: string;
}

export function SettingsView() {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const baseId = useId();

  const meQuery = useQuery(meQueryOptions());
  const isAdmin = meQuery.data?.role === "admin";

  const settingsQuery = useQuery({
    ...adminSettingsQueryOptions(),
    enabled: isAdmin,
  });

  const updateMutation = useMutation(updateAdminSettingsMutationOptions());

  const [confirmOpen, setConfirmOpen] = useState(false);
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const [roleLevelsDirty, setRoleLevelsDirty] = useState(false);
  const [dialogError, setDialogError] = useState<string | undefined>(undefined);
  const [conflictState, setConflictState] = useState<ConflictBannerState | null>(null);
  const [showServerComparison, setShowServerComparison] = useState(false);
  const [previousServerSettings, setPreviousServerSettings] = useState<AdminSettings | null>(null);
  const domainDraft = useDomainDraft();
  const [serverDomainError, setServerDomainError] = useState<ServerDomainError | undefined>(
    undefined,
  );

  const allowNextNavigationRef = useRef(false);

  const serverData = settingsQuery.data;
  // Settings the form is based on. They stay behind serverData while a background refetch brings a
  // new revision and the form holds edits, so the edits are diffed against what they started from.
  const [syncedData, setSyncedData] = useState<AdminSettingsResponse | null>(null);
  const baselineData = syncedData ?? serverData;
  const serverSettings = baselineData?.settings ?? DEFAULT_ADMIN_SETTINGS;

  const form = useForm({
    defaultValues: adminSettingsToFormValues(serverSettings),
  });

  const values = useStore(form.store, (state) => state.values);

  const body = useMemo(
    () =>
      baselineData && buildUpdateSettingsBody(baselineData.settings, values, baselineData.revision),
    [baselineData, values],
  );
  const modifiedFields = useMemo(
    () =>
      baselineData
        ? getModifiedFieldSet(baselineData.settings, values)
        : new Set<SettingsFieldId>(),
    [baselineData, values],
  );

  const hasDraft = modifiedFields.size > 0;
  const savePending = updateMutation.isPending;

  // A form without edits follows the server. With edits, a newer revision is a conflict. While the
  // own save is in flight the newer revision may be that very save, so its response decides.
  useEffect(() => {
    if (!serverData || savePending || syncedData?.revision === serverData.revision) return;
    if (syncedData && hasDraft) {
      setConflictState((current) => current ?? {});
      return;
    }
    setSyncedData(serverData);
    form.reset(adminSettingsToFormValues(serverData.settings));
    setSubmitAttempted(false);
    setConflictState(null);
    setShowServerComparison(false);
    setPreviousServerSettings(null);
  }, [form, serverData, syncedData, hasDraft, savePending]);

  const validationErrors: SettingsValidationErrors = useMemo(
    () => validateSettingsForm(values),
    [values],
  );

  const accessScopeLabel = (value: AccessVisibility): string => {
    switch (value) {
      case "all":
        return t("settings.scope.all");
      case "owners_admins":
        return t("settings.scope.ownersAdmins");
      case "admins":
        return t("settings.scope.admins");
    }
  };

  const requestScopeLabel = (value: RequestVisibility): string => {
    switch (value) {
      case "all":
        return t("settings.scope.all");
      case "participants":
        return t("settings.scope.participants");
    }
  };

  const standardModeLabel = (value: StandardApproverMode): string => {
    switch (value) {
      case "owner_or_admin":
        return t("settings.approvals.mode.ownerOrAdmin");
      case "owner_only":
        return t("settings.approvals.mode.ownerOnly");
      case "owner_then_admin":
        return t("settings.approvals.mode.ownerThenAdmin");
    }
  };

  const justificationLabel = (value: JustificationPolicy): string => {
    return value === "always"
      ? t("settings.justification.always")
      : t("settings.justification.privileged");
  };

  const privilegedCountLabel = (count: 1 | 2): string => {
    return count === 2 ? t("settings.approvals.two") : t("settings.approvals.one");
  };

  const ownerAutoApprovalLabel = (enabled: boolean): string =>
    enabled
      ? t("settings.approvals.ownerAutoApproval.on")
      : t("settings.approvals.ownerAutoApproval.off");

  const leadsManagementLabel = (enabled: boolean): string =>
    t(enabled ? "settings.leadsManagement.on" : "settings.leadsManagement.off");

  const agentsLabel = (enabled: boolean): string =>
    t(enabled ? "settings.agents.on" : "settings.agents.off");

  const serviceIdentitiesLabel = (enabled: boolean): string =>
    t(enabled ? "settings.serviceIdentities.on" : "settings.serviceIdentities.off");

  const offboardingApprovalLabel = (enabled: boolean): string =>
    t(enabled ? "settings.offboardingApproval.on" : "settings.offboardingApproval.off");

  const recertificationLabel = (enabled: boolean): string =>
    t(enabled ? "settings.recertification.on" : "settings.recertification.off");

  const memberImportLabel = (value: AdminSettings["memberImportApproval"]): string =>
    value === "off"
      ? t("governance.import.off")
      : value === "own_account"
        ? t("governance.import.own")
        : t("governance.import.all");

  const peopleImportAutoLabel = (enabled: boolean): string =>
    t(enabled ? "settings.peopleImportAuto.on" : "settings.peopleImportAuto.off");

  const requestForOthersLabel = (value: RequestForOthersPolicy): string => {
    switch (value) {
      case "all":
        return t("settings.scope.all");
      case "owners_admins":
        return t("settings.scope.ownersAdmins");
      case "admins":
        return t("settings.scope.admins");
    }
  };

  const { formatDomains, languageLabel, languageOptions, registrationModeLabel } =
    useSignInLabels();

  const modeLabel = (mode: ReconcileMode): string => {
    switch (mode) {
      case "off":
        return t("systems.mode.off");
      case "observe":
        return t("systems.mode.observe");
      case "enforce":
        return t("systems.mode.enforce");
    }
  };

  const formatDaysValue = (days: number | undefined): string => {
    if (days === undefined) return t("common.noExpiry");
    return formatUnitDays(days, locale);
  };

  const formatAutoCancelValue = (days: number): string => {
    if (days === 0) return t("settings.autoCancel.off");
    return formatUnitDays(days, locale);
  };

  const validationMessage = (
    code: SettingsValidationErrors[keyof SettingsValidationErrors],
  ): string | undefined => {
    if (!code) return undefined;
    switch (code) {
      case "positiveInt":
        return t("settings.error.positiveInt");
      case "nonNegativeInt":
        return t("settings.error.nonNegativeInt");
      case "domainRequired":
        return t("settings.error.domainRequired");
      case "windowRange":
        return t("settings.error.windowRange");
      case "recertificationPeriodRange":
        return t("settings.error.recertificationPeriodRange");
      case "recertificationDueRange":
        return t("settings.error.recertificationDueRange");
      case "defaultExceedsMax":
        return t("settings.error.defaultExceedsMax");
      case "remindersInvalid":
        return t("settings.error.remindersInvalid");
    }
  };

  const diffEntries: SettingsDiffEntry[] = useMemo(() => {
    if (!baselineData) return [];
    const entries: SettingsDiffEntry[] = [];

    if (modifiedFields.has("accessVisibility")) {
      entries.push({
        field: "accessVisibility",
        was: accessScopeLabel(serverSettings.accessVisibility),
        willBe: accessScopeLabel(values.accessVisibility),
      });
    }
    if (modifiedFields.has("requestVisibility")) {
      entries.push({
        field: "requestVisibility",
        was: requestScopeLabel(serverSettings.requestVisibility),
        willBe: requestScopeLabel(values.requestVisibility),
      });
    }
    if (modifiedFields.has("privilegedRequired")) {
      entries.push({
        field: "privilegedRequired",
        was: privilegedCountLabel(serverSettings.approvals.privilegedRequired),
        willBe: privilegedCountLabel(values.privilegedRequired === "2" ? 2 : 1),
      });
    }
    if (modifiedFields.has("standardMode")) {
      entries.push({
        field: "standardMode",
        was: standardModeLabel(serverSettings.approvals.standardMode),
        willBe: standardModeLabel(values.standardMode),
      });
    }
    if (modifiedFields.has("autoApproveOwnerRequests")) {
      entries.push({
        field: "autoApproveOwnerRequests",
        was: ownerAutoApprovalLabel(serverSettings.approvals.autoApproveOwnerRequests),
        willBe: ownerAutoApprovalLabel(values.autoApproveOwnerRequests),
      });
    }
    if (modifiedFields.has("justification")) {
      entries.push({
        field: "justification",
        was: justificationLabel(serverSettings.justification),
        willBe: justificationLabel(values.justification),
      });
    }

    const pushTermDiffs = (
      baseTerm: AdminSettings["terms"]["standard"],
      formTerm: SettingsFormValues["standardTerm"],
      prefix: "standardTerm" | "privilegedTerm",
    ) => {
      if (modifiedFields.has(`${prefix}.perpetualDefault`)) {
        entries.push({
          field: `${prefix}.perpetualDefault`,
          was: baseTerm.perpetualDefault
            ? t("common.noExpiry")
            : formatDaysValue(baseTerm.defaultDays),
          willBe: formTerm.perpetualDefault
            ? t("common.noExpiry")
            : formatDaysValue(parsePositiveInt(formTerm.defaultDays) ?? undefined),
        });
      } else if (modifiedFields.has(`${prefix}.defaultDays`)) {
        entries.push({
          field: `${prefix}.defaultDays`,
          was: formatDaysValue(baseTerm.defaultDays),
          willBe: formatDaysValue(parsePositiveInt(formTerm.defaultDays) ?? undefined),
        });
      }
      if (modifiedFields.has(`${prefix}.maxDays`)) {
        entries.push({
          field: `${prefix}.maxDays`,
          was: formatDaysValue(baseTerm.maxDays),
          willBe: formatDaysValue(parsePositiveInt(formTerm.maxDays) ?? undefined),
        });
      }
      if (modifiedFields.has(`${prefix}.reminderDays`)) {
        const parsed = parseReminderDays(formTerm.reminderDays);
        entries.push({
          field: `${prefix}.reminderDays`,
          was: baseTerm.reminderDays.join(", ") || t("settings.autoCancel.off"),
          willBe: parsed && parsed.length > 0 ? parsed.join(", ") : t("settings.autoCancel.off"),
        });
      }
    };

    pushTermDiffs(serverSettings.terms.standard, values.standardTerm, "standardTerm");
    pushTermDiffs(serverSettings.terms.privileged, values.privilegedTerm, "privilegedTerm");

    if (modifiedFields.has("requestForOthers")) {
      entries.push({
        field: "requestForOthers",
        was: requestForOthersLabel(serverSettings.requestForOthers),
        willBe: requestForOthersLabel(values.requestForOthers),
      });
    }
    if (modifiedFields.has("leadsManagementEnabled")) {
      entries.push({
        field: "leadsManagementEnabled",
        was: leadsManagementLabel(serverSettings.leadsManagementEnabled),
        willBe: leadsManagementLabel(values.leadsManagementEnabled),
      });
    }
    if (modifiedFields.has("agentsEnabled")) {
      entries.push({
        field: "agentsEnabled",
        was: agentsLabel(serverSettings.agentsEnabled),
        willBe: agentsLabel(values.agentsEnabled),
      });
    }
    if (modifiedFields.has("serviceIdentitiesEnabled")) {
      entries.push({
        field: "serviceIdentitiesEnabled",
        was: serviceIdentitiesLabel(serverSettings.serviceIdentitiesEnabled),
        willBe: serviceIdentitiesLabel(values.serviceIdentitiesEnabled),
      });
    }
    if (modifiedFields.has("offboardingRequiresApproval")) {
      entries.push({
        field: "offboardingRequiresApproval",
        was: offboardingApprovalLabel(serverSettings.offboardingRequiresApproval),
        willBe: offboardingApprovalLabel(values.offboardingRequiresApproval),
      });
    }
    if (modifiedFields.has("reconcileModeRequiresApproval")) {
      entries.push({
        field: "reconcileModeRequiresApproval",
        was: offboardingApprovalLabel(serverSettings.reconcileModeRequiresApproval),
        willBe: offboardingApprovalLabel(values.reconcileModeRequiresApproval),
      });
    }
    if (modifiedFields.has("memberImportApproval")) {
      entries.push({
        field: "memberImportApproval",
        was: memberImportLabel(serverSettings.memberImportApproval),
        willBe: memberImportLabel(values.memberImportApproval),
      });
    }
    if (modifiedFields.has("peopleImportAuto")) {
      entries.push({
        field: "peopleImportAuto",
        was: peopleImportAutoLabel(serverSettings.peopleImportAuto),
        willBe: peopleImportAutoLabel(values.peopleImportAuto),
      });
    }
    if (modifiedFields.has("autoCancelDays")) {
      const parsed = parseNonNegativeInt(values.autoCancelDays);
      entries.push({
        field: "autoCancelDays",
        was: formatAutoCancelValue(serverSettings.autoCancelDays),
        willBe: parsed !== null ? formatAutoCancelValue(parsed) : values.autoCancelDays,
      });
    }
    if (modifiedFields.has("registrationMode")) {
      entries.push({
        field: "registrationMode",
        was: registrationModeLabel(serverSettings.registration.mode),
        willBe: registrationModeLabel(values.registrationMode),
      });
    }
    if (modifiedFields.has("allowedDomains")) {
      entries.push({
        field: "allowedDomains",
        was: formatDomains(serverSettings.registration.allowedDomains),
        willBe: formatDomains(values.allowedDomains),
      });
    }
    if (modifiedFields.has("extensionWindowDays")) {
      const parsed = parsePositiveInt(values.extensionWindowDays);
      entries.push({
        field: "extensionWindowDays",
        was: formatUnitDays(serverSettings.extensionWindowDays, locale),
        willBe: parsed !== null ? formatUnitDays(parsed, locale) : values.extensionWindowDays,
      });
    }
    if (modifiedFields.has("defaultLanguage")) {
      entries.push({
        field: "defaultLanguage",
        was: languageLabel(serverSettings.defaultLanguage),
        willBe: languageLabel(values.defaultLanguage),
      });
    }
    if (modifiedFields.has("telemetryEnabled")) {
      entries.push({
        field: "telemetryEnabled",
        was: t(telemetryChoiceKey(serverSettings.telemetry.enabled)),
        willBe: t(telemetryChoiceKey(values.telemetryEnabled)),
      });
    }
    if (modifiedFields.has("recertificationEnabled")) {
      entries.push({
        field: "recertificationEnabled",
        was: recertificationLabel(serverSettings.recertificationEnabled),
        willBe: recertificationLabel(values.recertificationEnabled),
      });
    }
    if (modifiedFields.has("recertificationPeriodDays")) {
      const parsed = parsePositiveInt(values.recertificationPeriodDays);
      entries.push({
        field: "recertificationPeriodDays",
        was: formatUnitDays(serverSettings.recertificationPeriodDays, locale),
        willBe: parsed !== null ? formatUnitDays(parsed, locale) : values.recertificationPeriodDays,
      });
    }
    if (modifiedFields.has("recertificationDueDays")) {
      const parsed = parsePositiveInt(values.recertificationDueDays);
      entries.push({
        field: "recertificationDueDays",
        was: formatUnitDays(serverSettings.recertificationDueDays, locale),
        willBe: parsed !== null ? formatUnitDays(parsed, locale) : values.recertificationDueDays,
      });
    }

    return entries;
  }, [modifiedFields, baselineData, serverSettings, values, locale, t]);

  const dirtyCount = diffEntries.length;
  const unsavedCount = dirtyCount + Number(roleLevelsDirty);
  const hasUnsavedChanges = unsavedCount > 0 && !allowNextNavigationRef.current;

  const blocker = useBlocker({
    shouldBlockFn: () => hasUnsavedChanges,
    enableBeforeUnload: () => hasUnsavedChanges,
    withResolver: true,
  });

  const diffRuleLabel = (field: SettingsFieldId): string => {
    switch (field) {
      case "accessVisibility":
        return t("settings.accessVisibility.label");
      case "requestVisibility":
        return t("settings.requestVisibility.label");
      case "privilegedRequired":
        return t("settings.approvals.privilegedCount.label");
      case "standardMode":
        return t("settings.approvals.standardMode.label");
      case "autoApproveOwnerRequests":
        return t("settings.approvals.ownerAutoApproval.label");
      case "justification":
        return t("settings.justification.label");
      case "standardTerm.perpetualDefault":
      case "standardTerm.defaultDays":
        return `${t("common.standard")} · ${t("settings.terms.colDefault")}`;
      case "standardTerm.maxDays":
        return `${t("common.standard")} · ${t("settings.terms.colMax")}`;
      case "standardTerm.reminderDays":
        return `${t("common.standard")} · ${t("settings.terms.colReminders")}`;
      case "privilegedTerm.perpetualDefault":
      case "privilegedTerm.defaultDays":
        return `${t("common.privileged")} · ${t("settings.terms.colDefault")}`;
      case "privilegedTerm.maxDays":
        return `${t("common.privileged")} · ${t("settings.terms.colMax")}`;
      case "privilegedTerm.reminderDays":
        return `${t("common.privileged")} · ${t("settings.terms.colReminders")}`;
      case "requestForOthers":
        return t("settings.requestForOthers.label");
      case "leadsManagementEnabled":
        return t("settings.leadsManagement.label");
      case "agentsEnabled":
        return t("settings.agents.label");
      case "serviceIdentitiesEnabled":
        return t("settings.serviceIdentities.label");
      case "offboardingRequiresApproval":
        return t("settings.offboardingApproval.label");
      case "reconcileModeRequiresApproval":
        return t("governance.mode.label");
      case "memberImportApproval":
        return t("governance.import.label");
      case "peopleImportAuto":
        return t("settings.peopleImportAuto.label");
      case "autoCancelDays":
        return t("settings.autoCancel.label");
      case "registrationMode":
        return t("settings.registration.mode.label");
      case "allowedDomains":
        return t("settings.registration.domains.label");
      case "extensionWindowDays":
        return t("settings.extensionWindow.label");
      case "defaultLanguage":
        return t("settings.language.label");
      case "telemetryEnabled":
        return t("settings.telemetry.title");
      case "recertificationEnabled":
        return t("settings.recertification.label");
      case "recertificationPeriodDays":
        return t("settings.recertification.period.label");
      case "recertificationDueDays":
        return t("settings.recertification.due.label");
    }
  };

  const tighteningWarnings = useMemo(
    () => (baselineData ? getTighteningWarnings(serverSettings, values) : []),
    [baselineData, serverSettings, values],
  );

  const warningText = useSettingsWarningText();

  const fieldElementId = (path: keyof SettingsValidationErrors): string => {
    return `${baseId}-${path.replaceAll(".", "-")}`;
  };

  const handleOpenSaveDialog = () => {
    setSubmitAttempted(true);
    setDialogError(undefined);
    const errorKeys = Object.keys(validationErrors) as Array<keyof SettingsValidationErrors>;
    if (errorKeys.length > 0) {
      const firstKey = errorKeys[0];
      if (firstKey) {
        document.getElementById(fieldElementId(firstKey))?.focus();
      }
      return;
    }
    if (dirtyCount > 0) setConfirmOpen(true);
  };

  const handleReset = () => {
    if (serverData) setSyncedData(serverData);
    form.reset(adminSettingsToFormValues(serverData?.settings ?? serverSettings));
    domainDraft.reset();
    setServerDomainError(undefined);
    setSubmitAttempted(false);
    setDialogError(undefined);
    setConflictState(null);
    setShowServerComparison(false);
    setPreviousServerSettings(null);
  };

  const handleReloadAfterConflict = async () => {
    const prevSnapshot = serverSettings;
    const result = await settingsQuery.refetch();
    if (result.isSuccess && result.data) {
      const rebased = rebaseFormValues(prevSnapshot, result.data.settings, form.state.values);
      setSyncedData(result.data);
      // Not form.reset: an untouched form would be overwritten by defaultValues on the next render.
      for (const key of Object.keys(rebased) as (keyof SettingsFormValues)[]) {
        form.setFieldValue(key, rebased[key]);
      }
      setPreviousServerSettings(prevSnapshot);
      setConflictState(null);
      setShowServerComparison(true);
    }
  };

  const handleConfirmSave = () => {
    if (!body || dirtyCount === 0) return;
    setDialogError(undefined);
    const savedCount = diffEntries.length;

    updateMutation.mutate(body, {
      onSuccess: (updated) => {
        setConfirmOpen(false);
        setConflictState(null);
        setShowServerComparison(false);
        setPreviousServerSettings(null);
        setSubmitAttempted(false);
        const current = queryClient.getQueryData<AdminSettingsResponse>(settingsKeys.admin);
        if (current) {
          const saved: AdminSettingsResponse = {
            ...current,
            settings: updated.settings,
            revision: updated.revision,
            updatedAt: updated.updatedAt ?? current.updatedAt,
            updatedBy: updated.updatedBy ?? current.updatedBy,
          };
          setSyncedData(saved);
          // A read already past this save comes from another administrator: keep it for the form.
          if (current.revision <= saved.revision) {
            queryClient.setQueryData<AdminSettingsResponse>(settingsKeys.admin, saved);
          }
        }
        void queryClient.invalidateQueries({ queryKey: settingsKeys.effective });
        if (body.settings.telemetry) {
          void queryClient.invalidateQueries({ queryKey: settingsKeys.admin });
        }
        form.reset(adminSettingsToFormValues(updated.settings));
        setServerDomainError(undefined);
        toast.showSuccess(t("settings.toastSaved", { count: savedCount }));
      },
      onError: (err) => {
        if (err instanceof ApiError && err.is("validation")) {
          const issue = err.issues.find((item) =>
            item.path.startsWith("settings.registration.allowedDomains"),
          );
          if (issue) {
            setConfirmOpen(false);
            setServerDomainError(
              issue.path === "settings.registration.allowedDomains"
                ? "domainRequired"
                : "domainInvalid",
            );
            document.getElementById(fieldElementId("allowedDomains"))?.focus();
            return;
          }
        }
        if (err instanceof ApiError && err.reason === "stale_revision") {
          setConfirmOpen(false);
          const person =
            typeof err.details?.person === "string" && err.details.person.length > 0
              ? err.details.person
              : undefined;
          const rawAt = err.details?.at;
          const at =
            rawAt instanceof Date
              ? rawAt.toISOString()
              : typeof rawAt === "string" && rawAt.length > 0
                ? rawAt
                : undefined;
          setConflictState({ person, at });
          return;
        }
        setDialogError(getErrorDisplay(err, locale).description);
      },
    });
  };

  const renderFieldMeta = (
    field: SettingsFieldId,
    serverLabel: string,
    prevServerLabel?: string,
  ) => {
    const isModified = modifiedFields.has(field);
    const serverChanged =
      showServerComparison && prevServerLabel !== undefined && prevServerLabel !== serverLabel;

    if (serverChanged) {
      return <span>{t("settings.serverValue", { value: serverLabel })}</span>;
    }
    if (isModified) {
      return <span>{t("settings.currentValue", { value: serverLabel })}</span>;
    }
    return undefined;
  };

  if (meQuery.data && !isAdmin) {
    return <NoAccessState requiredAccess="admin" />;
  }

  if (settingsQuery.error instanceof ApiError && settingsQuery.error.is("forbidden")) {
    return (
      <NoAccessState
        requiredAccess="admin"
        description={getErrorDisplay(settingsQuery.error, locale).description}
      />
    );
  }

  const renderHeader = () => (
    <PageHead
      title={t("settings.title")}
      lead={dirtyCount > 0 ? t("settings.leadUnsaved", { count: dirtyCount }) : t("settings.lead")}
      who={
        serverData?.updatedAt && serverData.updatedBy ? (
          <span className="sm mu">
            {linkInText(
              t("settings.changedBy", { date: formatDate(serverData.updatedAt, locale, "short") }),
              "person",
              <PersonLink
                person={serverData.updatedBy}
                viewer={{ me: meQuery.data }}
                variant="inline"
              />,
            )}
          </span>
        ) : undefined
      }
      actions={
        <Link to={"/audit" as "/"} search={{ objectType: "setting" } as never} className="btn t">
          {t("settings.historyLink")}
        </Link>
      }
    />
  );

  if (settingsQuery.isLoading) {
    return (
      <div className="stack">
        {renderHeader()}
        <div className="cols">
          <div className="stack">
            <Panel>
              <PanelHeader title={t("settings.section.visibility")} />
              <PanelBody pad>
                <SkeletonRows rows={3} />
              </PanelBody>
            </Panel>
          </div>
          <aside className="stack">
            <GovernanceApprovals personId={meQuery.data?.person.id} enabled={isAdmin} />
            <Panel>
              <PanelHeader title={t("settings.config.title")} />
              <PanelBody pad>
                <SkeletonRows rows={3} />
              </PanelBody>
            </Panel>
          </aside>
        </div>
      </div>
    );
  }

  if (settingsQuery.isError && !serverData) {
    return (
      <div className="stack">
        {renderHeader()}
        <Panel>
          <PanelBody pad>
            <BlockErrorState
              description={getErrorDisplay(settingsQuery.error, locale).description}
              onRetry={() => void settingsQuery.refetch()}
            />
          </PanelBody>
        </Panel>
      </div>
    );
  }

  const config = serverData?.config;
  const identitySystemName =
    config?.systems.find((sys) => sys.code === config.identitySystem)?.name ??
    config?.identitySystem ??
    "";
  const showPeopleImportAutoWarning = !serverSettings.peopleImportAuto && values.peopleImportAuto;
  const overrideSummary = (() => {
    if (!config?.reconcileCeiling) return t("settings.config.overrideNone");
    return config.reconcileCeiling === "observe"
      ? t("settings.config.overrideObserve")
      : t("settings.config.overrideOff");
  })();

  const employeeSeesAccess =
    values.accessVisibility === "all" ? t("settings.visibility.yes") : t("settings.visibility.no");
  const employeeSeesRequests =
    values.requestVisibility === "all" ? t("settings.visibility.yes") : t("settings.visibility.no");

  const renderTermGroup = (
    prefix: "standardTerm" | "privilegedTerm",
    baseTerm: AdminSettings["terms"]["standard"],
    prevTerm: AdminSettings["terms"]["standard"] | undefined,
    title: string,
    defaultSummary: string,
  ) => {
    const formTerm = values[prefix];
    const defaultErr = submitAttempted
      ? validationMessage(validationErrors[`${prefix}.defaultDays`])
      : undefined;
    const maxErr = submitAttempted
      ? validationMessage(validationErrors[`${prefix}.maxDays`])
      : undefined;
    const remErr = submitAttempted
      ? validationMessage(validationErrors[`${prefix}.reminderDays`])
      : undefined;
    const defaultId = fieldElementId(`${prefix}.defaultDays`);
    const maxId = fieldElementId(`${prefix}.maxDays`);
    const remId = fieldElementId(`${prefix}.reminderDays`);

    const formatReminders = (days: readonly number[]) =>
      [...new Set(days)].sort((a, b) => b - a).join(", ") || t("settings.autoCancel.off");

    const defaultLabel = baseTerm.perpetualDefault
      ? t("common.noExpiry")
      : formatDaysValue(baseTerm.defaultDays);
    const prevDefaultLabel = prevTerm
      ? prevTerm.perpetualDefault
        ? t("common.noExpiry")
        : formatDaysValue(prevTerm.defaultDays)
      : undefined;
    const defaultModified =
      modifiedFields.has(`${prefix}.perpetualDefault`) ||
      modifiedFields.has(`${prefix}.defaultDays`);
    const defaultServerChanged =
      showServerComparison && prevDefaultLabel !== undefined && prevDefaultLabel !== defaultLabel;

    const defaultMeta = defaultServerChanged ? (
      <span className="sm mu">
        {t("settings.terms.colDefault")}: {t("settings.serverValue", { value: defaultLabel })}
      </span>
    ) : defaultModified ? (
      <span className="sm mu">
        {t("settings.terms.colDefault")}: {t("settings.currentValue", { value: defaultLabel })}
      </span>
    ) : null;

    const maxMetaContent = renderFieldMeta(
      `${prefix}.maxDays`,
      formatDaysValue(baseTerm.maxDays),
      prevTerm ? formatDaysValue(prevTerm.maxDays) : undefined,
    );
    const maxMeta = maxMetaContent ? (
      <span className="sm mu">
        {t("settings.terms.colMax")}: {maxMetaContent}
      </span>
    ) : null;

    const reminderMetaContent = renderFieldMeta(
      `${prefix}.reminderDays`,
      formatReminders(baseTerm.reminderDays),
      prevTerm ? formatReminders(prevTerm.reminderDays) : undefined,
    );
    const reminderMeta = reminderMetaContent ? (
      <span className="sm mu">
        {t("settings.terms.colReminders")}: {reminderMetaContent}
      </span>
    ) : null;

    return (
      <div className="li flex-wrap items-start justify-between">
        <div className="col gap-ui-8 setting-option-label">
          <div className="row gap-ui-8">
            {modifiedFields.has(`${prefix}.perpetualDefault`) ||
            modifiedFields.has(`${prefix}.defaultDays`) ||
            modifiedFields.has(`${prefix}.maxDays`) ||
            modifiedFields.has(`${prefix}.reminderDays`) ? (
              <span className="sdot now" aria-hidden="true" />
            ) : null}
            <span className="b">{title}</span>
          </div>
          <span className="sm mu">
            {t("settings.terms.defaultHint", { value: defaultSummary })}
          </span>
          {defaultMeta}
          {maxMeta}
          {reminderMeta}
        </div>

        <div className="col setting-ctl gap-ui-12">
          <form.Field name={`${prefix}.perpetualDefault`}>
            {(field) => (
              <Checkbox
                id={`${baseId}-${prefix}-perpetual`}
                label={t("settings.terms.perpetualDefault")}
                checked={field.state.value}
                onCheckedChange={(checked) => field.handleChange(checked)}
              />
            )}
          </form.Field>

          <form.Field name={`${prefix}.defaultDays`}>
            {(field) => (
              <TextField
                id={defaultId}
                compact
                inputMode="numeric"
                label={t("settings.terms.defaultDays")}
                value={field.state.value}
                readOnly={formTerm.perpetualDefault}
                disabled={formTerm.perpetualDefault}
                error={defaultErr}
                onChange={(e) => field.handleChange(e.target.value)}
              />
            )}
          </form.Field>

          <form.Field name={`${prefix}.maxDays`}>
            {(field) => (
              <TextField
                id={maxId}
                compact
                inputMode="numeric"
                label={t("settings.terms.maxDays")}
                value={field.state.value}
                placeholder={t("common.noExpiry")}
                error={maxErr}
                onChange={(e) => field.handleChange(e.target.value)}
              />
            )}
          </form.Field>

          <form.Field name={`${prefix}.reminderDays`}>
            {(field) => (
              <TextField
                id={remId}
                compact
                label={t("settings.terms.reminders")}
                hint={t("settings.terms.remindersHint")}
                value={field.state.value}
                error={remErr}
                onChange={(e) => field.handleChange(e.target.value)}
              />
            )}
          </form.Field>
        </div>
      </div>
    );
  };

  return (
    <div className="stack">
      {renderHeader()}

      {settingsQuery.isError && serverData ? (
        <LostConnectionBanner
          lastDataAt={settingsQuery.dataUpdatedAt}
          onRetry={() => void settingsQuery.refetch()}
        />
      ) : null}

      {conflictState ? (
        <Banner
          tone="err"
          action={
            <Button
              variant="tertiary"
              size="sm"
              busy={settingsQuery.isFetching}
              busyLabel={t("common.sending")}
              onClick={() => void handleReloadAfterConflict()}
            >
              {t("settings.reload")}
            </Button>
          }
        >
          {conflictState.person && conflictState.at
            ? t("settings.conflictBanner", {
                person: conflictState.person,
                time: formatTime(conflictState.at, locale),
              })
            : t("settings.conflictBannerGeneric")}
        </Banner>
      ) : null}

      <div className="cols">
        <form
          className="stack"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            handleOpenSaveDialog();
          }}
        >
          <SignInGroup
            modeId={`${baseId}-reg-mode`}
            domainInputId={fieldElementId("allowedDomains")}
            mode={values.registrationMode}
            domains={values.allowedDomains}
            onModeChange={(next) => form.setFieldValue("registrationMode", next)}
            onDomainsChange={(next) => form.setFieldValue("allowedDomains", next)}
            modeModified={modifiedFields.has("registrationMode")}
            domainsModified={modifiedFields.has("allowedDomains")}
            modeMeta={renderFieldMeta(
              "registrationMode",
              registrationModeLabel(serverSettings.registration.mode),
              previousServerSettings
                ? registrationModeLabel(previousServerSettings.registration.mode)
                : undefined,
            )}
            domainsMeta={renderFieldMeta(
              "allowedDomains",
              formatDomains(serverSettings.registration.allowedDomains),
              previousServerSettings
                ? formatDomains(previousServerSettings.registration.allowedDomains)
                : undefined,
            )}
            domainValidationError={
              submitAttempted ? validationMessage(validationErrors.allowedDomains) : undefined
            }
            serverDomainError={serverDomainError}
            onServerDomainErrorClear={() => setServerDomainError(undefined)}
            draft={domainDraft}
          />

          <Panel>
            <PanelHeader title={t("settings.section.peopleImport")} />
            <PanelBody pad>
              <form.Field name="peopleImportAuto">
                {(field) => (
                  <SettingRow
                    label={t("settings.peopleImportAuto.label")}
                    description={t("settings.peopleImportAuto.desc", {
                      system: identitySystemName,
                    })}
                    modified={modifiedFields.has("peopleImportAuto")}
                    meta={renderFieldMeta(
                      "peopleImportAuto",
                      peopleImportAutoLabel(serverSettings.peopleImportAuto),
                      previousServerSettings
                        ? peopleImportAutoLabel(previousServerSettings.peopleImportAuto)
                        : undefined,
                    )}
                  >
                    <Checkbox
                      label={t("settings.peopleImportAuto.enable")}
                      checked={field.state.value}
                      onCheckedChange={(checked) => field.handleChange(checked)}
                    />
                  </SettingRow>
                )}
              </form.Field>
            </PanelBody>
          </Panel>

          <Panel>
            <PanelHeader title={t("settings.section.visibility")} />
            <PanelBody pad>
              <form.Field name="accessVisibility">
                {(field) => (
                  <SettingRow
                    label={t("settings.accessVisibility.label")}
                    htmlFor={`${baseId}-access-vis`}
                    description={t("settings.accessVisibility.desc")}
                    modified={modifiedFields.has("accessVisibility")}
                    controlClassName="setting-ctl"
                    meta={renderFieldMeta(
                      "accessVisibility",
                      accessScopeLabel(serverSettings.accessVisibility),
                      previousServerSettings
                        ? accessScopeLabel(previousServerSettings.accessVisibility)
                        : undefined,
                    )}
                  >
                    <InlineSelect<AccessVisibility>
                      id={`${baseId}-access-vis`}
                      ariaLabel={t("settings.accessVisibility.label")}
                      className="w-full"
                      value={field.state.value}
                      onValueChange={(next) => field.handleChange(next)}
                      options={[
                        { value: "all", label: t("settings.scope.all") },
                        { value: "owners_admins", label: t("settings.scope.ownersAdmins") },
                        { value: "admins", label: t("settings.scope.admins") },
                      ]}
                    />
                  </SettingRow>
                )}
              </form.Field>

              <form.Field name="requestVisibility">
                {(field) => (
                  <SettingRow
                    label={t("settings.requestVisibility.label")}
                    htmlFor={`${baseId}-request-vis`}
                    description={t("settings.requestVisibility.desc")}
                    modified={modifiedFields.has("requestVisibility")}
                    controlClassName="setting-ctl"
                    meta={renderFieldMeta(
                      "requestVisibility",
                      requestScopeLabel(serverSettings.requestVisibility),
                      previousServerSettings
                        ? requestScopeLabel(previousServerSettings.requestVisibility)
                        : undefined,
                    )}
                  >
                    <InlineSelect<RequestVisibility>
                      id={`${baseId}-request-vis`}
                      ariaLabel={t("settings.requestVisibility.label")}
                      className="w-full"
                      value={field.state.value}
                      onValueChange={(next) => field.handleChange(next)}
                      options={[
                        { value: "all", label: t("settings.scope.all") },
                        { value: "participants", label: t("settings.scope.participants") },
                      ]}
                    />
                  </SettingRow>
                )}
              </form.Field>
            </PanelBody>
            <PanelFooter
              note={t("settings.visibility.preview", {
                access: employeeSeesAccess,
                requests: employeeSeesRequests,
              })}
            />
          </Panel>

          <Panel>
            <PanelHeader title={t("settings.section.approval")} />
            <PanelBody pad>
              <SettingRow
                label={t("settings.approvals.standardCount.label")}
                description={t("settings.approvals.standardCount.desc")}
              >
                <span className="sm mu">{t("settings.approvals.standardCount.value")}</span>
              </SettingRow>

              <form.Field name="privilegedRequired">
                {(field) => (
                  <SettingRow
                    label={t("settings.approvals.privilegedCount.label")}
                    description={t("settings.approvals.privilegedCount.desc")}
                    modified={modifiedFields.has("privilegedRequired")}
                    meta={renderFieldMeta(
                      "privilegedRequired",
                      privilegedCountLabel(serverSettings.approvals.privilegedRequired),
                      previousServerSettings
                        ? privilegedCountLabel(previousServerSettings.approvals.privilegedRequired)
                        : undefined,
                    )}
                  >
                    <PillGroup<"1" | "2">
                      label={t("settings.approvals.privilegedCount.label")}
                      value={field.state.value}
                      onValueChange={(next) => field.handleChange(next)}
                      options={[
                        { value: "1", label: t("settings.approvals.one") },
                        { value: "2", label: t("settings.approvals.two") },
                      ]}
                    />
                  </SettingRow>
                )}
              </form.Field>

              <form.Field name="standardMode">
                {(field) => (
                  <SettingRow
                    label={t("settings.approvals.standardMode.label")}
                    htmlFor={`${baseId}-standard-mode`}
                    description={t("settings.approvals.standardMode.desc")}
                    modified={modifiedFields.has("standardMode")}
                    controlClassName="setting-ctl"
                    meta={renderFieldMeta(
                      "standardMode",
                      standardModeLabel(serverSettings.approvals.standardMode),
                      previousServerSettings
                        ? standardModeLabel(previousServerSettings.approvals.standardMode)
                        : undefined,
                    )}
                  >
                    <InlineSelect<StandardApproverMode>
                      id={`${baseId}-standard-mode`}
                      ariaLabel={t("settings.approvals.standardMode.label")}
                      className="w-full"
                      value={field.state.value}
                      onValueChange={(next) => field.handleChange(next)}
                      options={[
                        {
                          value: "owner_or_admin",
                          label: t("settings.approvals.mode.ownerOrAdmin"),
                        },
                        { value: "owner_only", label: t("settings.approvals.mode.ownerOnly") },
                        {
                          value: "owner_then_admin",
                          label: t("settings.approvals.mode.ownerThenAdmin"),
                        },
                      ]}
                    />
                  </SettingRow>
                )}
              </form.Field>

              <form.Field name="autoApproveOwnerRequests">
                {(field) => (
                  <SettingRow
                    label={t("settings.approvals.ownerAutoApproval.label")}
                    description={t("settings.approvals.ownerAutoApproval.desc")}
                    modified={modifiedFields.has("autoApproveOwnerRequests")}
                    meta={renderFieldMeta(
                      "autoApproveOwnerRequests",
                      ownerAutoApprovalLabel(serverSettings.approvals.autoApproveOwnerRequests),
                      previousServerSettings
                        ? ownerAutoApprovalLabel(
                            previousServerSettings.approvals.autoApproveOwnerRequests,
                          )
                        : undefined,
                    )}
                  >
                    <Checkbox
                      label={t("settings.approvals.ownerAutoApproval.enable")}
                      checked={field.state.value}
                      onCheckedChange={(checked) => field.handleChange(checked)}
                    />
                  </SettingRow>
                )}
              </form.Field>

              <form.Field name="justification">
                {(field) => (
                  <SettingRow
                    label={t("settings.justification.label")}
                    description={t("settings.justification.desc")}
                    modified={modifiedFields.has("justification")}
                    meta={renderFieldMeta(
                      "justification",
                      justificationLabel(serverSettings.justification),
                      previousServerSettings
                        ? justificationLabel(previousServerSettings.justification)
                        : undefined,
                    )}
                  >
                    <PillGroup<JustificationPolicy>
                      label={t("settings.justification.label")}
                      value={field.state.value}
                      onValueChange={(next) => field.handleChange(next)}
                      options={[
                        { value: "always", label: t("settings.justification.always") },
                        { value: "privileged", label: t("settings.justification.privileged") },
                      ]}
                    />
                  </SettingRow>
                )}
              </form.Field>
            </PanelBody>
          </Panel>

          <Panel>
            <PanelHeader title={t("settings.section.terms")} />
            <PanelBody pad>
              {renderTermGroup(
                "standardTerm",
                serverSettings.terms.standard,
                previousServerSettings?.terms.standard,
                t("common.standard"),
                t("common.noExpiry"),
              )}
              {renderTermGroup(
                "privilegedTerm",
                serverSettings.terms.privileged,
                previousServerSettings?.terms.privileged,
                t("common.privileged"),
                formatUnitDays(30, locale),
              )}
              <form.Field name="extensionWindowDays">
                {(field) => {
                  const parsedWindow = parsePositiveInt(field.state.value);
                  const windowErr = submitAttempted
                    ? validationMessage(validationErrors.extensionWindowDays)
                    : undefined;
                  const windowHint =
                    parsedWindow !== null && !windowErr
                      ? t("settings.extensionWindow.hint", {
                          days: formatUnitDays(parsedWindow, locale),
                        })
                      : undefined;
                  return (
                    <SettingRow
                      label={t("settings.extensionWindow.label")}
                      htmlFor={fieldElementId("extensionWindowDays")}
                      description={t("settings.extensionWindow.desc")}
                      modified={modifiedFields.has("extensionWindowDays")}
                      error={windowErr}
                      controlClassName="setting-ctl"
                      meta={renderFieldMeta(
                        "extensionWindowDays",
                        formatUnitDays(serverSettings.extensionWindowDays, locale),
                        previousServerSettings
                          ? formatUnitDays(previousServerSettings.extensionWindowDays, locale)
                          : undefined,
                      )}
                    >
                      <div className="col w-full setting-stack-tight">
                        <div className={windowErr ? "fld c bad" : "fld c"}>
                          <input
                            id={fieldElementId("extensionWindowDays")}
                            inputMode="numeric"
                            aria-label={t("settings.extensionWindow.label")}
                            value={field.state.value}
                            onChange={(e) => field.handleChange(e.target.value)}
                          />
                        </div>
                        {windowHint ? <span className="hint">{windowHint}</span> : null}
                      </div>
                    </SettingRow>
                  );
                }}
              </form.Field>
            </PanelBody>
            <PanelFooter note={t("settings.terms.note")} />
          </Panel>

          <Panel>
            <PanelHeader title={t("settings.section.requests")} />
            <PanelBody pad>
              <form.Field name="requestForOthers">
                {(field) => (
                  <SettingRow
                    label={t("settings.requestForOthers.label")}
                    htmlFor={`${baseId}-request-others`}
                    description={t("settings.requestForOthers.desc")}
                    modified={modifiedFields.has("requestForOthers")}
                    controlClassName="setting-ctl"
                    meta={renderFieldMeta(
                      "requestForOthers",
                      requestForOthersLabel(serverSettings.requestForOthers),
                      previousServerSettings
                        ? requestForOthersLabel(previousServerSettings.requestForOthers)
                        : undefined,
                    )}
                  >
                    <InlineSelect<RequestForOthersPolicy>
                      id={`${baseId}-request-others`}
                      ariaLabel={t("settings.requestForOthers.label")}
                      className="w-full"
                      value={field.state.value}
                      onValueChange={(next) => field.handleChange(next)}
                      options={[
                        { value: "all", label: t("settings.scope.all") },
                        { value: "owners_admins", label: t("settings.scope.ownersAdmins") },
                        { value: "admins", label: t("settings.scope.admins") },
                      ]}
                    />
                  </SettingRow>
                )}
              </form.Field>

              <form.Field name="autoCancelDays">
                {(field) => {
                  const parsedAuto = parseNonNegativeInt(field.state.value);
                  const autoHint =
                    parsedAuto === 0
                      ? t("settings.autoCancel.off")
                      : parsedAuto !== null
                        ? t("settings.autoCancel.afterDays", {
                            days: formatUnitDays(parsedAuto, locale),
                          })
                        : undefined;
                  const autoErr = submitAttempted
                    ? validationMessage(validationErrors.autoCancelDays)
                    : undefined;
                  return (
                    <SettingRow
                      label={t("settings.autoCancel.label")}
                      htmlFor={fieldElementId("autoCancelDays")}
                      description={t("settings.autoCancel.desc")}
                      modified={modifiedFields.has("autoCancelDays")}
                      error={autoErr}
                      controlClassName="setting-ctl"
                      meta={renderFieldMeta(
                        "autoCancelDays",
                        formatAutoCancelValue(serverSettings.autoCancelDays),
                        previousServerSettings
                          ? formatAutoCancelValue(previousServerSettings.autoCancelDays)
                          : undefined,
                      )}
                    >
                      <div className="col w-full gap-ui-4">
                        <div className={autoErr ? "fld c bad" : "fld c"}>
                          <input
                            id={fieldElementId("autoCancelDays")}
                            inputMode="numeric"
                            aria-label={t("settings.autoCancel.label")}
                            value={field.state.value}
                            onChange={(e) => field.handleChange(e.target.value)}
                          />
                        </div>
                        {autoHint ? <span className="hint">{autoHint}</span> : null}
                      </div>
                    </SettingRow>
                  );
                }}
              </form.Field>
            </PanelBody>
          </Panel>

          <Panel>
            <PanelHeader title={t("settings.section.catalog")} />
            <PanelBody pad>
              <form.Field name="leadsManagementEnabled">
                {(field) => (
                  <SettingRow
                    label={t("settings.leadsManagement.label")}
                    description={t("settings.leadsManagement.desc")}
                    modified={modifiedFields.has("leadsManagementEnabled")}
                    meta={renderFieldMeta(
                      "leadsManagementEnabled",
                      leadsManagementLabel(serverSettings.leadsManagementEnabled),
                      previousServerSettings
                        ? leadsManagementLabel(previousServerSettings.leadsManagementEnabled)
                        : undefined,
                    )}
                  >
                    <Checkbox
                      label={t("settings.leadsManagement.enable")}
                      checked={field.state.value}
                      onCheckedChange={(checked) => field.handleChange(checked)}
                    />
                  </SettingRow>
                )}
              </form.Field>
            </PanelBody>
          </Panel>

          <Panel>
            <PanelHeader title={t("governance.settings.title")} />
            <PanelBody pad>
              {meQuery.data?.adminCount !== undefined && meQuery.data.adminCount < 2 ? (
                <Banner tone="warn">{t("governance.settings.needAdmins")}</Banner>
              ) : null}
              <form.Field name="reconcileModeRequiresApproval">
                {(field) => (
                  <SettingRow
                    label={t("governance.mode.label")}
                    description={t("governance.mode.desc")}
                    modified={modifiedFields.has("reconcileModeRequiresApproval")}
                  >
                    <Checkbox
                      label={t("governance.mode.enable")}
                      checked={field.state.value}
                      onCheckedChange={(checked) => field.handleChange(checked)}
                    />
                  </SettingRow>
                )}
              </form.Field>
              <form.Field name="memberImportApproval">
                {(field) => (
                  <SettingRow
                    label={t("governance.import.label")}
                    description={t("governance.import.desc")}
                    modified={modifiedFields.has("memberImportApproval")}
                  >
                    <InlineSelect<AdminSettings["memberImportApproval"]>
                      ariaLabel={t("governance.import.label")}
                      value={field.state.value}
                      onValueChange={(next) => field.handleChange(next)}
                      options={[
                        { value: "off", label: t("governance.import.off") },
                        { value: "own_account", label: t("governance.import.own") },
                        { value: "all", label: t("governance.import.all") },
                      ]}
                    />
                  </SettingRow>
                )}
              </form.Field>
            </PanelBody>
          </Panel>

          <Panel>
            <PanelHeader title={t("settings.section.offboarding")} />
            <PanelBody pad>
              <form.Field name="offboardingRequiresApproval">
                {(field) => (
                  <SettingRow
                    label={t("settings.offboardingApproval.label")}
                    description={t("settings.offboardingApproval.desc")}
                    modified={modifiedFields.has("offboardingRequiresApproval")}
                    meta={renderFieldMeta(
                      "offboardingRequiresApproval",
                      offboardingApprovalLabel(serverSettings.offboardingRequiresApproval),
                      previousServerSettings
                        ? offboardingApprovalLabel(
                            previousServerSettings.offboardingRequiresApproval,
                          )
                        : undefined,
                    )}
                  >
                    <Checkbox
                      label={t("settings.offboardingApproval.enable")}
                      checked={field.state.value}
                      onCheckedChange={(checked) => field.handleChange(checked)}
                    />
                  </SettingRow>
                )}
              </form.Field>
            </PanelBody>
          </Panel>

          <Panel>
            <PanelHeader title={t("settings.section.serviceIdentities")} />
            <PanelBody pad>
              <form.Field name="serviceIdentitiesEnabled">
                {(field) => (
                  <SettingRow
                    label={t("settings.serviceIdentities.label")}
                    description={t("settings.serviceIdentities.desc")}
                    modified={modifiedFields.has("serviceIdentitiesEnabled")}
                    meta={renderFieldMeta(
                      "serviceIdentitiesEnabled",
                      serviceIdentitiesLabel(serverSettings.serviceIdentitiesEnabled),
                      previousServerSettings
                        ? serviceIdentitiesLabel(previousServerSettings.serviceIdentitiesEnabled)
                        : undefined,
                    )}
                  >
                    <Checkbox
                      label={t("settings.serviceIdentities.enable")}
                      checked={field.state.value}
                      onCheckedChange={(checked) => field.handleChange(checked)}
                    />
                  </SettingRow>
                )}
              </form.Field>
            </PanelBody>
          </Panel>

          <Panel>
            <PanelHeader title={t("settings.section.agents")} />
            <PanelBody pad>
              <form.Field name="agentsEnabled">
                {(field) => (
                  <SettingRow
                    label={t("settings.agents.label")}
                    description={t("settings.agents.desc")}
                    modified={modifiedFields.has("agentsEnabled")}
                    meta={renderFieldMeta(
                      "agentsEnabled",
                      agentsLabel(serverSettings.agentsEnabled),
                      previousServerSettings
                        ? agentsLabel(previousServerSettings.agentsEnabled)
                        : undefined,
                    )}
                  >
                    <Checkbox
                      label={t("settings.agents.enable")}
                      checked={field.state.value}
                      onCheckedChange={(checked) => field.handleChange(checked)}
                    />
                  </SettingRow>
                )}
              </form.Field>
            </PanelBody>
          </Panel>

          <Panel>
            <PanelHeader title={t("settings.section.recertification")} />
            <PanelBody pad>
              <form.Field name="recertificationEnabled">
                {(field) => (
                  <SettingRow
                    label={t("settings.recertification.label")}
                    description={t("settings.recertification.desc")}
                    modified={modifiedFields.has("recertificationEnabled")}
                    meta={renderFieldMeta(
                      "recertificationEnabled",
                      recertificationLabel(serverSettings.recertificationEnabled),
                      previousServerSettings
                        ? recertificationLabel(previousServerSettings.recertificationEnabled)
                        : undefined,
                    )}
                  >
                    <Checkbox
                      label={t("settings.recertification.enable")}
                      checked={field.state.value}
                      onCheckedChange={(checked) => field.handleChange(checked)}
                    />
                  </SettingRow>
                )}
              </form.Field>

              <form.Field name="recertificationPeriodDays">
                {(field) => {
                  const parsedPeriod = parsePositiveInt(field.state.value);
                  const periodErr = submitAttempted
                    ? validationMessage(validationErrors.recertificationPeriodDays)
                    : undefined;
                  const periodHint =
                    parsedPeriod !== null && !periodErr
                      ? t("settings.recertification.period.hint", {
                          days: formatUnitDays(parsedPeriod, locale),
                        })
                      : undefined;
                  return (
                    <SettingRow
                      label={t("settings.recertification.period.label")}
                      htmlFor={fieldElementId("recertificationPeriodDays")}
                      description={t("settings.recertification.period.desc")}
                      modified={modifiedFields.has("recertificationPeriodDays")}
                      error={periodErr}
                      controlClassName="setting-ctl"
                      meta={renderFieldMeta(
                        "recertificationPeriodDays",
                        formatUnitDays(serverSettings.recertificationPeriodDays, locale),
                        previousServerSettings
                          ? formatUnitDays(previousServerSettings.recertificationPeriodDays, locale)
                          : undefined,
                      )}
                    >
                      <div className="col w-full gap-ui-4">
                        <div className={periodErr ? "fld c bad" : "fld c"}>
                          <input
                            id={fieldElementId("recertificationPeriodDays")}
                            inputMode="numeric"
                            aria-label={t("settings.recertification.period.label")}
                            value={field.state.value}
                            onChange={(e) => field.handleChange(e.target.value)}
                          />
                        </div>
                        {periodHint ? <span className="hint">{periodHint}</span> : null}
                      </div>
                    </SettingRow>
                  );
                }}
              </form.Field>

              <form.Field name="recertificationDueDays">
                {(field) => {
                  const parsedDue = parsePositiveInt(field.state.value);
                  const dueErr = submitAttempted
                    ? validationMessage(validationErrors.recertificationDueDays)
                    : undefined;
                  const dueHint =
                    parsedDue !== null && !dueErr
                      ? t("settings.recertification.due.hint", {
                          days: formatUnitDays(parsedDue, locale),
                        })
                      : undefined;
                  return (
                    <SettingRow
                      label={t("settings.recertification.due.label")}
                      htmlFor={fieldElementId("recertificationDueDays")}
                      description={t("settings.recertification.due.desc")}
                      modified={modifiedFields.has("recertificationDueDays")}
                      error={dueErr}
                      controlClassName="setting-ctl"
                      meta={renderFieldMeta(
                        "recertificationDueDays",
                        formatUnitDays(serverSettings.recertificationDueDays, locale),
                        previousServerSettings
                          ? formatUnitDays(previousServerSettings.recertificationDueDays, locale)
                          : undefined,
                      )}
                    >
                      <div className="col w-full gap-ui-4">
                        <div className={dueErr ? "fld c bad" : "fld c"}>
                          <input
                            id={fieldElementId("recertificationDueDays")}
                            inputMode="numeric"
                            aria-label={t("settings.recertification.due.label")}
                            value={field.state.value}
                            onChange={(e) => field.handleChange(e.target.value)}
                          />
                        </div>
                        {dueHint ? <span className="hint">{dueHint}</span> : null}
                      </div>
                    </SettingRow>
                  );
                }}
              </form.Field>
            </PanelBody>
          </Panel>

          <Panel>
            <PanelHeader title={t("settings.section.language")} />
            <PanelBody pad>
              <form.Field name="defaultLanguage">
                {(field) => (
                  <SettingRow
                    label={t("settings.language.label")}
                    htmlFor={`${baseId}-language`}
                    description={t("settings.language.desc")}
                    modified={modifiedFields.has("defaultLanguage")}
                    controlClassName="setting-ctl"
                    meta={renderFieldMeta(
                      "defaultLanguage",
                      languageLabel(serverSettings.defaultLanguage),
                      previousServerSettings
                        ? languageLabel(previousServerSettings.defaultLanguage)
                        : undefined,
                    )}
                  >
                    <InlineSelect<Locale>
                      id={`${baseId}-language`}
                      ariaLabel={t("settings.language.label")}
                      className="w-full"
                      value={field.state.value}
                      onValueChange={(next) => field.handleChange(next)}
                      options={languageOptions}
                    />
                  </SettingRow>
                )}
              </form.Field>
            </PanelBody>
          </Panel>

          {serverData?.telemetry ? (
            <UsageStatisticsPanel
              telemetry={serverData.telemetry}
              enabled={values.telemetryEnabled}
              modified={modifiedFields.has("telemetryEnabled")}
              onChange={(enabled) => form.setFieldValue("telemetryEnabled", enabled)}
            />
          ) : null}

          {dirtyCount > 0 ? (
            <section
              className="over bar"
              aria-label={t("settings.unsavedCount", { count: dirtyCount })}
            >
              <span className="b flex-1 min-w-0">
                {conflictState
                  ? t("settings.conflictReloadPrompt")
                  : t("settings.unsavedCount", { count: dirtyCount })}
              </span>
              <div className="acts">
                <Button type="button" variant="tertiary" size="sm" onClick={handleReset}>
                  {t("common.reset")}
                </Button>
                {conflictState ? (
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    busy={settingsQuery.isFetching}
                    busyLabel={t("common.sending")}
                    onClick={() => void handleReloadAfterConflict()}
                  >
                    {t("settings.reload")}
                  </Button>
                ) : (
                  <Button type="submit" variant="primary" size="sm">
                    {t("common.save")}
                  </Button>
                )}
              </div>
            </section>
          ) : null}
        </form>

        <aside className="stack">
          <GovernanceApprovals personId={meQuery.data?.person.id} enabled={isAdmin} />
          <Panel>
            <PanelHeader title={t("settings.config.title")} />
            <PanelBody pad>
              <dl className="dl">
                <div>
                  <dt>{t("settings.config.override")}</dt>
                  <dd>{overrideSummary}</dd>
                </div>

                <div>
                  <dt>{t("settings.config.channels")}</dt>
                  <dd>
                    {config && config.notifyChannels.length > 0 ? (
                      <div className="col gap-ui-4">
                        {config.notifyChannels.map((ch) => (
                          <span key={ch.name}>
                            {ch.name} <span className="sm mu mono">({ch.adapter})</span>
                          </span>
                        ))}
                      </div>
                    ) : (
                      <span className="mu">{t("settings.config.noChannels")}</span>
                    )}
                  </dd>
                </div>

                <div>
                  <dt>{t("settings.config.systems")}</dt>
                  <dd>
                    {config && config.systems.length > 0 ? (
                      <ul className="col gap-ui-8 list-none">
                        {config.systems.map((sys) => (
                          <li key={sys.code} className="row gap-ui-8">
                            <SystemMark
                              name={sys.name}
                              code={sys.code}
                              mark={sys.mark}
                              iconAt={sys.iconAt}
                              size={24}
                            />
                            <span className="col flex-1 min-w-0">
                              <Link
                                to="/systems/$code"
                                params={{ code: sys.code }}
                                className="b cut"
                                title={sys.name}
                              >
                                {sys.name}
                              </Link>
                              <span className="sm mu">
                                {t("settings.config.systemCeiling", {
                                  mode: modeLabel(sys.reconcileCeiling),
                                })}
                                {sys.effectiveCeiling !== sys.reconcileCeiling
                                  ? ` · ${t("systems.effectiveCeiling", {
                                      mode: modeLabel(sys.effectiveCeiling),
                                    })}`
                                  : ""}
                              </span>
                            </span>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <span className="mu">{t("settings.config.noSystems")}</span>
                    )}
                  </dd>
                </div>
              </dl>
            </PanelBody>
            <PanelFooter note={t("settings.config.footerNote")} />
          </Panel>
          <SetupStatusPanel />
        </aside>
        {isAdmin ? (
          <RoleLevelsPanel
            systemNames={new Map(config?.systems.map(({ code, name }) => [code, name]))}
            onDirtyChange={setRoleLevelsDirty}
          />
        ) : null}
      </div>

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        size="wide"
        title={t("settings.saveChangesTitle", { count: diffEntries.length })}
        description={t("settings.saveChangesBody")}
        confirmLabel={t("settings.saveChangesConfirm")}
        cancelLabel={t("common.back")}
        busy={updateMutation.isPending}
        busyLabel={t("common.sending")}
        error={dialogError}
        onConfirm={handleConfirmSave}
      >
        <div className="col dialog-stack">
          {tighteningWarnings.length > 0 || showPeopleImportAutoWarning ? (
            <Banner tone="warn">
              <div className="col dialog-stack-tight">
                {tighteningWarnings.map((warning) => (
                  <span key={warning.key}>{warningText(warning)}</span>
                ))}
                {showPeopleImportAutoWarning ? (
                  <span>{t("settings.warn.peopleImportAuto", { system: identitySystemName })}</span>
                ) : null}
              </div>
            </Banner>
          ) : null}

          <table className="tbl">
            <thead>
              <tr>
                <th>{t("settings.diff.colRule")}</th>
                <th>{t("settings.diff.colWas")}</th>
                <th>{t("settings.diff.colWillBe")}</th>
              </tr>
            </thead>
            <tbody>
              {diffEntries.map((entry) => (
                <tr key={entry.field}>
                  <td className="b">{diffRuleLabel(entry.field)}</td>
                  <td className="mu">{entry.was}</td>
                  <td>{entry.willBe}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </ConfirmDialog>

      <ConfirmDialog
        open={blocker.status === "blocked"}
        onOpenChange={(open) => {
          if (!open && blocker.status === "blocked") {
            blocker.reset();
          }
        }}
        title={t("settings.leaveTitle")}
        description={t("settings.leaveBody", { count: unsavedCount })}
        confirmLabel={t("settings.leaveConfirm")}
        cancelLabel={t("common.back")}
        onConfirm={() => {
          allowNextNavigationRef.current = true;
          if (blocker.status === "blocked") {
            blocker.proceed();
          }
        }}
      />
    </div>
  );
}
