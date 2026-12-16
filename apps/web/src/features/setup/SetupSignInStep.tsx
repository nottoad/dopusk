import type { AdminSettings, AdminSettingsResponse, Locale } from "@dopusk/contract";
import { formatTime } from "@dopusk/i18n";
import {
  Banner,
  Button,
  ConfirmDialog,
  Panel,
  PanelBody,
  PanelHeader,
  PillGroup,
  SettingRow,
  SkeletonRows,
  useToast,
} from "@dopusk/ui";
import { useForm, useStore } from "@tanstack/react-form";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useBlocker } from "@tanstack/react-router";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { ApiError, getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  adminSettingsQueryOptions,
  settingsKeys,
  updateAdminSettingsMutationOptions,
} from "../../services";
import {
  type ServerDomainError,
  SignInGroup,
  useDomainDraft,
  useSettingsWarningText,
  useSignInLabels,
} from "../settings/SignInGroup";
import {
  adminSettingsToFormValues,
  buildUpdateSettingsBody,
  DEFAULT_ADMIN_SETTINGS,
  getModifiedFieldSet,
  getTighteningWarnings,
  rebaseFormValues,
  type SettingsFormValues,
  validateSettingsForm,
} from "../settings/settingsModel";
import {
  isTelemetryLocked,
  telemetryChoiceKey,
  UsageStatisticsPanel,
} from "../settings/UsageStatisticsPanel";
import { BlockErrorState } from "../shell/StateScreens";
import { HelpPanel, StepActions, StepFrame } from "./SetupLayout";

interface SignInStepValues {
  registrationMode: SettingsFormValues["registrationMode"];
  allowedDomains: string[];
  defaultLanguage: Locale;
  telemetryEnabled: boolean | null;
}

interface ConflictState {
  person?: string;
  at?: string;
}

function toStepValues(settings: AdminSettings): SignInStepValues {
  const full = adminSettingsToFormValues(settings);
  return {
    registrationMode: full.registrationMode,
    allowedDomains: full.allowedDomains,
    defaultLanguage: full.defaultLanguage,
    telemetryEnabled: full.telemetryEnabled,
  };
}

export interface SetupSignInStepProps {
  onNext: () => void;
  onConfirm: () => void;
  open?: boolean;
}

export function SetupSignInStep({ onNext, onConfirm, open = false }: SetupSignInStepProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const baseId = useId();
  const labels = useSignInLabels();
  const warningText = useSettingsWarningText();
  const domainDraft = useDomainDraft();

  const settingsQuery = useQuery(adminSettingsQueryOptions());
  const updateMutation = useMutation(updateAdminSettingsMutationOptions());

  const [confirmOpen, setConfirmOpen] = useState(false);
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const [dialogError, setDialogError] = useState<string | undefined>(undefined);
  const [conflict, setConflict] = useState<ConflictState | null>(null);
  const [serverDomainError, setServerDomainError] = useState<ServerDomainError | undefined>(
    undefined,
  );

  const syncedRevisionRef = useRef<number | null>(null);
  const preserveEditsOnReloadRef = useRef(false);
  const allowNextNavigationRef = useRef(false);

  const serverData = settingsQuery.data;
  const serverSettings = serverData?.settings ?? DEFAULT_ADMIN_SETTINGS;
  const serverRevision = serverData?.revision ?? 1;

  const form = useForm({ defaultValues: toStepValues(serverSettings) });
  const values = useStore(form.store, (state) => state.values);

  useEffect(() => {
    if (!serverData) return;
    if (preserveEditsOnReloadRef.current) {
      preserveEditsOnReloadRef.current = false;
      syncedRevisionRef.current = serverData.revision;
      return;
    }
    if (syncedRevisionRef.current !== serverData.revision) {
      syncedRevisionRef.current = serverData.revision;
      form.reset(toStepValues(serverData.settings));
      setSubmitAttempted(false);
    }
  }, [form, serverData]);

  const fullValues: SettingsFormValues = useMemo(
    () => ({ ...adminSettingsToFormValues(serverSettings), ...values }),
    [serverSettings, values],
  );
  const modified = useMemo(
    () => (serverData ? getModifiedFieldSet(serverSettings, fullValues) : new Set<string>()),
    [serverData, serverSettings, fullValues],
  );
  const domainsInvalid = validateSettingsForm(fullValues).allowedDomains;
  const telemetryUnanswered =
    serverData?.telemetry !== undefined &&
    !isTelemetryLocked(serverData.telemetry) &&
    values.telemetryEnabled === null;
  const warnings = useMemo(
    () => (serverData ? getTighteningWarnings(serverSettings, fullValues) : []),
    [serverData, serverSettings, fullValues],
  );

  const diff = [
    modified.has("registrationMode")
      ? {
          field: "registrationMode",
          rule: t("settings.registration.mode.label"),
          was: labels.registrationModeLabel(serverSettings.registration.mode),
          willBe: labels.registrationModeLabel(values.registrationMode),
        }
      : null,
    modified.has("allowedDomains")
      ? {
          field: "allowedDomains",
          rule: t("settings.registration.domains.label"),
          was: labels.formatDomains(serverSettings.registration.allowedDomains),
          willBe: labels.formatDomains(values.allowedDomains),
        }
      : null,
    modified.has("defaultLanguage")
      ? {
          field: "defaultLanguage",
          rule: t("settings.language.label"),
          was: labels.languageLabel(serverSettings.defaultLanguage),
          willBe: labels.languageLabel(values.defaultLanguage),
        }
      : null,
    modified.has("telemetryEnabled")
      ? {
          field: "telemetryEnabled",
          rule: t("settings.telemetry.title"),
          was: t(telemetryChoiceKey(serverSettings.telemetry.enabled)),
          willBe: t(telemetryChoiceKey(values.telemetryEnabled)),
        }
      : null,
  ].filter((entry) => entry !== null);
  const dirtyCount = diff.length;

  const blocker = useBlocker({
    shouldBlockFn: () => dirtyCount > 0 && !allowNextNavigationRef.current,
    enableBeforeUnload: () => dirtyCount > 0,
    withResolver: true,
  });

  const currentMeta = (field: string, serverLabel: string) =>
    modified.has(field) ? (
      <span>{t("settings.currentValue", { value: serverLabel })}</span>
    ) : undefined;

  const discard = () => {
    form.reset(toStepValues(serverSettings));
    domainDraft.reset();
    setServerDomainError(undefined);
    setSubmitAttempted(false);
    setConflict(null);
  };

  const reload = async () => {
    preserveEditsOnReloadRef.current = true;
    const result = await settingsQuery.refetch();
    if (result.isSuccess && result.data) {
      const rebased = rebaseFormValues(serverSettings, result.data.settings, {
        ...adminSettingsToFormValues(serverSettings),
        ...form.state.values,
      });
      for (const key of Object.keys(form.state.values) as (keyof SignInStepValues)[]) {
        form.setFieldValue(key, rebased[key]);
      }
      setConflict(null);
      return;
    }
    preserveEditsOnReloadRef.current = false;
  };

  const focusTelemetry = () => {
    document
      .getElementById(`${baseId}-telemetry`)
      ?.querySelector<HTMLElement>('[role="radio"]')
      ?.focus();
  };

  const confirmAndNext = () => {
    if (telemetryUnanswered) {
      setSubmitAttempted(true);
      focusTelemetry();
      return;
    }
    onConfirm();
    onNext();
  };

  const openSaveDialog = () => {
    setSubmitAttempted(true);
    setDialogError(undefined);
    if (domainsInvalid) {
      document.getElementById(`${baseId}-domains`)?.focus();
      return;
    }
    if (telemetryUnanswered) {
      focusTelemetry();
      return;
    }
    setConfirmOpen(true);
  };

  const confirmSave = () => {
    if (!serverData) return;
    setDialogError(undefined);
    const body = buildUpdateSettingsBody(serverSettings, fullValues, serverRevision);
    updateMutation.mutate(body, {
      onSuccess: (updated) => {
        setConfirmOpen(false);
        setConflict(null);
        syncedRevisionRef.current = updated.revision;
        queryClient.setQueryData<AdminSettingsResponse>(settingsKeys.admin, (prev) =>
          prev
            ? {
                ...prev,
                settings: updated.settings,
                revision: updated.revision,
                updatedAt: updated.updatedAt ?? prev.updatedAt,
                updatedBy: updated.updatedBy ?? prev.updatedBy,
              }
            : prev,
        );
        void queryClient.invalidateQueries({ queryKey: settingsKeys.effective });
        if (body.settings.telemetry) {
          void queryClient.invalidateQueries({ queryKey: settingsKeys.admin });
        }
        form.reset(toStepValues(updated.settings));
        toast.showSuccess(t("settings.toastSaved", { count: dirtyCount }));
        onConfirm();
        allowNextNavigationRef.current = true;
        onNext();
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
            document.getElementById(`${baseId}-domains`)?.focus();
            return;
          }
        }
        if (err instanceof ApiError && err.is("conflict")) {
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
          setConflict({ person, at });
          return;
        }
        setDialogError(getErrorDisplay(err, locale).description);
      },
    });
  };

  const help = (
    <HelpPanel title={t("setup.signIn.helpTitle")}>
      <p>{t("setup.signIn.helpFirstSignIn")}</p>
      <p>{t("setup.signIn.helpFirstAdmin")}</p>
    </HelpPanel>
  );

  if (settingsQuery.isLoading) {
    return (
      <StepFrame help={help} actions={<StepActions />}>
        <Panel>
          <PanelHeader title={t("settings.section.signIn")} />
          <PanelBody>
            <SkeletonRows rows={3} />
          </PanelBody>
        </Panel>
      </StepFrame>
    );
  }

  if (settingsQuery.isError && !serverData) {
    return (
      <StepFrame help={help} actions={<StepActions />}>
        <Panel>
          <BlockErrorState
            description={getErrorDisplay(settingsQuery.error, locale).description}
            onRetry={() => void settingsQuery.refetch()}
          />
        </Panel>
      </StepFrame>
    );
  }

  return (
    <>
      {conflict ? (
        <Banner
          tone="err"
          action={
            <Button
              variant="tertiary"
              size="sm"
              busy={settingsQuery.isFetching}
              busyLabel={t("common.sending")}
              onClick={() => void reload()}
            >
              {t("settings.reload")}
            </Button>
          }
        >
          {conflict.person && conflict.at
            ? t("settings.conflictBanner", {
                person: conflict.person,
                time: formatTime(conflict.at, locale),
              })
            : t("settings.conflictBannerGeneric")}
        </Banner>
      ) : null}

      <StepFrame
        help={help}
        actions={
          <StepActions
            primary={
              conflict
                ? {
                    label: t("settings.reload"),
                    busy: settingsQuery.isFetching,
                    busyLabel: t("common.sending"),
                    onClick: () => void reload(),
                  }
                : dirtyCount > 0
                  ? { label: t("setup.saveContinue"), onClick: openSaveDialog }
                  : { label: t("setup.continue"), onClick: confirmAndNext }
            }
            hint={open ? t("setup.notDoneHint") : undefined}
            extra={
              dirtyCount > 0 ? (
                <Button variant="tertiary" size="md" onClick={discard}>
                  {t("setup.discard")}
                </Button>
              ) : undefined
            }
          />
        }
      >
        <SignInGroup
          modeId={`${baseId}-reg-mode`}
          domainInputId={`${baseId}-domains`}
          mode={values.registrationMode}
          domains={values.allowedDomains}
          onModeChange={(next) => form.setFieldValue("registrationMode", next)}
          onDomainsChange={(next) => form.setFieldValue("allowedDomains", next)}
          modeModified={modified.has("registrationMode")}
          domainsModified={modified.has("allowedDomains")}
          modeMeta={currentMeta(
            "registrationMode",
            labels.registrationModeLabel(serverSettings.registration.mode),
          )}
          domainsMeta={currentMeta(
            "allowedDomains",
            labels.formatDomains(serverSettings.registration.allowedDomains),
          )}
          domainValidationError={
            submitAttempted && domainsInvalid ? t("settings.error.domainRequired") : undefined
          }
          serverDomainError={serverDomainError}
          onServerDomainErrorClear={() => setServerDomainError(undefined)}
          draft={domainDraft}
        />

        <Panel>
          <PanelHeader title={t("setup.signIn.languageTitle")} />
          <PanelBody>
            <SettingRow
              label={t("settings.language.label")}
              description={t("setup.signIn.languageHint")}
              modified={modified.has("defaultLanguage")}
              meta={currentMeta(
                "defaultLanguage",
                labels.languageLabel(serverSettings.defaultLanguage),
              )}
            >
              <PillGroup<Locale>
                label={t("settings.language.label")}
                value={values.defaultLanguage}
                onValueChange={(next) => form.setFieldValue("defaultLanguage", next)}
                options={labels.languageOptions}
              />
            </SettingRow>
          </PanelBody>
        </Panel>
        {serverData?.telemetry ? (
          <UsageStatisticsPanel
            telemetry={serverData.telemetry}
            enabled={values.telemetryEnabled}
            modified={modified.has("telemetryEnabled")}
            onChange={(enabled) => form.setFieldValue("telemetryEnabled", enabled)}
            controlId={`${baseId}-telemetry`}
            error={
              submitAttempted && telemetryUnanswered ? t("settings.telemetry.required") : undefined
            }
          />
        ) : null}
      </StepFrame>

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        size="wide"
        title={t("settings.saveChangesTitle", { count: dirtyCount })}
        description={t("settings.saveChangesBody")}
        confirmLabel={t("settings.saveChangesConfirm")}
        cancelLabel={t("common.back")}
        busy={updateMutation.isPending}
        busyLabel={t("common.sending")}
        error={dialogError}
        onConfirm={confirmSave}
      >
        <div className="col gap-ui-12">
          {warnings.length > 0 ? (
            <Banner tone="warn">
              <div className="col gap-ui-4">
                {warnings.map((warning) => (
                  <span key={warning.key}>{warningText(warning)}</span>
                ))}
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
              {diff.map((entry) => (
                <tr key={entry.field}>
                  <td className="b">{entry.rule}</td>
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
        description={t("settings.leaveBody", { count: dirtyCount })}
        confirmLabel={t("settings.leaveConfirm")}
        cancelLabel={t("common.back")}
        onConfirm={() => {
          allowNextNavigationRef.current = true;
          if (blocker.status === "blocked") {
            blocker.proceed();
          }
        }}
      />
    </>
  );
}
