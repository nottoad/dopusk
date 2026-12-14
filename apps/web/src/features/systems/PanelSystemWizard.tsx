import {
  PANEL_SYSTEM_TYPES,
  type PanelSecretStatus,
  type PanelSecretStatuses,
  type PanelSystem,
  type PanelSystemCeiling,
  type PanelSystemType,
  panelSecretStatusesSchema,
  type TaskResponse,
} from "@dopusk/contract";
import type { TranslationKey } from "@dopusk/i18n";
import {
  Banner,
  Button,
  ConfirmDialog,
  PageHead,
  Panel,
  PanelBody,
  PanelFooter,
  PanelHeader,
  PillGroup,
  ProgressSteps,
  type SelectOption,
  SkeletonRows,
  StatusBadge,
  TextAreaField,
  TextField,
  useToast,
} from "@dopusk/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { systemDocsUrl } from "../../lib/docs";
import { ApiError, getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  checkPanelSystemMutationOptions,
  createPanelSystemMutationOptions,
  disablePanelSystemMutationOptions,
  enablePanelSystemMutationOptions,
  panelSystemKeys,
  panelSystemsQueryOptions,
  updatePanelSystemMutationOptions,
} from "../../services";
import { governanceErrorDisplay } from "../governance/errors";
import { ModeChangeControl } from "../governance/ModeChangeControl";
import { refreshModeViews } from "../governance/modeViews";
import { BlockErrorState } from "../shell/StateScreens";
import { connectionCheckPollFailure } from "../snapshot/ConnectionCheckStatus";
import { type JobFailure, useJobFailureText } from "../tasks/jobFailure";
import { useJobPoll } from "../tasks/useJobPoll";
import {
  PANEL_SYSTEM_FORMS,
  type PanelFormValues,
  panelConnectionPayload,
  panelFormValues,
  panelScopePayload,
  panelSecretRefsPayload,
} from "./panelSystemForm";

type Step = "type" | "connection" | "scope" | "check" | "enable";

const STEP_ORDER: readonly Step[] = ["type", "connection", "scope", "check", "enable"];
const STEP_LABELS: Record<Step, TranslationKey> = {
  type: "panelSystems.step.type",
  connection: "panelSystems.step.connection",
  scope: "panelSystems.step.scope",
  check: "panelSystems.step.check",
  enable: "panelSystems.step.enable",
};
const TYPE_LABELS: Record<PanelSystemType, TranslationKey> = {
  gitlab: "panelSystems.type.gitlab",
  github: "panelSystems.type.github",
  "google-workspace": "panelSystems.type.google-workspace",
  tailscale: "panelSystems.type.tailscale",
  headscale: "panelSystems.type.headscale",
};
const CEILINGS: readonly PanelSystemCeiling[] = ["observe", "off"];

export type PanelCheckOutcome =
  | { kind: "running" }
  | { kind: "ok"; secrets: PanelSecretStatuses }
  | { kind: "failed"; secrets: PanelSecretStatuses; failure?: JobFailure }
  | { kind: "stale" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The result carries the status of each credential file and never its contents.
export function readPanelCheckResult(
  result: TaskResponse["result"] | undefined,
): PanelCheckOutcome {
  if (!isRecord(result)) {
    return { kind: "failed", secrets: {} };
  }
  if (result.stale === true) {
    return { kind: "stale" };
  }
  const secrets = panelSecretStatusesSchema.safeParse(result.secrets);
  const status = secrets.success ? secrets.data : {};
  return result.ok === true ? { kind: "ok", secrets: status } : { kind: "failed", secrets: status };
}

function sortedJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(sortedJson).join(",")}]`;
  }
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${sortedJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function sameJson(left: unknown, right: unknown): boolean {
  return sortedJson(left) === sortedJson(right);
}

function SecretStatus({ status }: { status: PanelSecretStatus | undefined }) {
  const { t } = useI18n();
  if (status === undefined) {
    return <StatusBadge label={t("panelSystems.check.notChecked")} tone="muted" />;
  }
  return status === "found" ? (
    <StatusBadge label={t("panelSystems.secret.found")} tone="default" shape="check" />
  ) : (
    <StatusBadge label={t("panelSystems.secret.missing")} tone="err" shape="cross" />
  );
}

function PanelCheckStatus({
  outcome,
  failureText,
}: {
  outcome: PanelCheckOutcome | null;
  failureText: (failure: JobFailure) => string;
}) {
  const { t } = useI18n();
  switch (outcome?.kind) {
    case "running":
      return <StatusBadge label={t("panelSystems.check.running")} tone="now" shape="progress" />;
    case "ok":
      return <StatusBadge label={t("panelSystems.check.ok")} tone="default" shape="check" />;
    case "stale":
      return (
        <div className="col gap-ui-4">
          <StatusBadge label={t("panelSystems.check.failed")} tone="err" shape="cross" />
          <span className="sm mu">{t("panelSystems.check.stale")}</span>
        </div>
      );
    case "failed":
      return (
        <StatusBadge
          label={t("panelSystems.check.failed")}
          tone="err"
          shape="cross"
          reason={outcome.failure ? failureText(outcome.failure) : undefined}
        />
      );
    default:
      return <StatusBadge label={t("panelSystems.check.notChecked")} tone="muted" />;
  }
}

export interface PanelSystemWizardProps {
  // Absent while connecting a new system; present while editing or checking an existing one.
  system?: PanelSystem;
  onClose: () => void;
}

export function PanelSystemWizard({ system, onClose }: PanelSystemWizardProps) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [step, setStep] = useState<Step>(system ? "connection" : "type");
  const [initialSystem, setInitialSystem] = useState(system);
  const [systemId, setSystemId] = useState(system?.id);
  const [refreshing, setRefreshing] = useState(false);
  const [generation, setGeneration] = useState(0);
  const panels = useQuery({ ...panelSystemsQueryOptions(), enabled: systemId !== undefined });
  const current = panels.data?.items.find((item) => item.id === systemId);
  useEffect(() => {
    if (
      refreshing &&
      current &&
      queryClient.getQueryState(panelSystemKeys.list)?.status === "success" &&
      queryClient
        .getQueryData<{ items: PanelSystem[] }>(panelSystemKeys.list)
        ?.items.find((item) => item.id === systemId) === current
    ) {
      setInitialSystem(current);
      setGeneration((n) => n + 1);
      setRefreshing(false);
    }
  }, [refreshing, current, queryClient, systemId]);

  if (refreshing) {
    return (
      <Panel>
        {panels.isLoading ? (
          <SkeletonRows rows={6} />
        ) : panels.isError || !current ? (
          <BlockErrorState
            description={t("state.loadErrorBody")}
            onRetry={() => void panels.refetch()}
          />
        ) : (
          <SkeletonRows rows={6} />
        )}
      </Panel>
    );
  }
  return (
    <PanelSystemWizardForm
      key={generation}
      system={initialSystem}
      onClose={onClose}
      initialStep={step}
      onStepChange={setStep}
      onSystemSaved={setSystemId}
      onModeChanged={() => setRefreshing(true)}
    />
  );
}

function PanelSystemWizardForm({
  system,
  onClose,
  initialStep,
  onStepChange,
  onSystemSaved,
  onModeChanged,
}: PanelSystemWizardProps & {
  initialStep: Step;
  onStepChange: (step: Step) => void;
  onSystemSaved: (id: number) => void;
  onModeChanged: () => void;
}) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const failureText = useJobFailureText();
  const editing = system !== undefined;

  const [type, setType] = useState<PanelSystemType>(system?.type ?? "gitlab");
  const form = PANEL_SYSTEM_FORMS[type];
  const [values, setValues] = useState<PanelFormValues>(() =>
    panelFormValues(PANEL_SYSTEM_FORMS[system?.type ?? "gitlab"], system),
  );
  const [step, setLocalStep] = useState<Step>(initialStep);
  const setStep = (next: Step) => {
    setLocalStep(next);
    onStepChange(next);
  };
  const [draft, setDraft] = useState<PanelSystem | undefined>(system);
  const [outcome, setOutcome] = useState<PanelCheckOutcome | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [reloading, setReloading] = useState(false);
  const [checking, setChecking] = useState(false);
  const [confirmDisable, setConfirmDisable] = useState(false);
  const base = draft ?? system;
  const panelsQuery = useQuery({ ...panelSystemsQueryOptions(), enabled: base !== undefined });
  const currentPanel = panelsQuery.data?.items.find((item) => item.id === base?.id) ?? base;
  const editBody = base
    ? {
        ...(values.name.trim() !== base.name ? { name: values.name.trim() } : {}),
        ...(sameJson(panelConnectionPayload(form, values, base.connection), base.connection)
          ? {}
          : { connection: panelConnectionPayload(form, values, base.connection) }),
        ...(sameJson(panelScopePayload(form, values, base.scope), base.scope)
          ? {}
          : { scope: panelScopePayload(form, values, base.scope) }),
        ...(sameJson(panelSecretRefsPayload(form, values), base.credentialRefs)
          ? {}
          : { secretRefs: panelSecretRefsPayload(form, values) }),
      }
    : {};
  const otherFieldsDirty = Object.keys(editBody).length > 0;
  const createMutation = useMutation(createPanelSystemMutationOptions());
  const updateMutation = useMutation(updatePanelSystemMutationOptions());
  const checkMutation = useMutation(checkPanelSystemMutationOptions());
  const enableMutation = useMutation(enablePanelSystemMutationOptions());
  const disableMutation = useMutation(disablePanelSystemMutationOptions());
  const refreshList = () => void queryClient.invalidateQueries({ queryKey: panelSystemKeys.list });

  const poll = useJobPoll({
    invalidateQueryKeys: [panelSystemKeys.list],
    onSuccess: (task) => setOutcome(readPanelCheckResult(task.result)),
    onError: (task, _error, info) => {
      const failed = connectionCheckPollFailure(task, info);
      setOutcome({
        kind: "failed",
        secrets: {},
        ...(failed.kind === "failed" ? { failure: failed.failure } : {}),
      });
    },
  });

  const patch = (changes: Partial<PanelFormValues>) =>
    setValues((current) => ({ ...current, ...changes }));
  const setField = (group: "connection" | "scope" | "secretRefs", key: string, value: string) =>
    setValues((current) => ({ ...current, [group]: { ...current[group], [key]: value } }));
  const fieldError = (path: string) => getErrorDisplay(error, locale).fieldErrors[path];
  const scopeError = (key: string) =>
    Object.entries(getErrorDisplay(error, locale).fieldErrors).find(([path]) =>
      path.startsWith(`scope.${key}`),
    )?.[1];
  const busy =
    checking ||
    createMutation.isPending ||
    updateMutation.isPending ||
    checkMutation.isPending ||
    enableMutation.isPending ||
    reloading;
  const checkBusy = busy || poll.isPolling;

  const isStaleRevision = (refusal: unknown): boolean =>
    refusal instanceof ApiError && refusal.reason === "stale_revision";

  const selectType = (next: PanelSystemType) => {
    setType(next);
    setValues(panelFormValues(PANEL_SYSTEM_FORMS[next]));
    setError(null);
  };

  const goTo = (next: Step) => {
    if (!isStaleRevision(error)) {
      setError(null);
    }
    setStep(next);
  };

  const reload = async () => {
    if (!base) return;
    setReloading(true);
    try {
      const res = await panelsQuery.refetch();
      const fresh = res.data?.items.find((item) => item.id === base.id);
      if (fresh) {
        setDraft(fresh);
        setValues(panelFormValues(form, fresh));
        setOutcome(null);
        setError(null);
      } else if (res.isError) {
        setError(res.error);
      }
    } finally {
      setReloading(false);
    }
  };

  // A refusal names its fields; the administrator returns to the step that holds them.
  const stepOfError = (refusal: unknown): Step => {
    const paths = Object.keys(getErrorDisplay(refusal, locale).fieldErrors);
    if (paths.some((path) => path.startsWith("scope"))) return "scope";
    if (!editing && paths.every((path) => path === "type")) return "type";
    return "connection";
  };

  // Saves the draft, then queues the connection check and follows its task.
  const runCheck = async () => {
    const base = draft ?? system;
    setError(null);
    setChecking(true);
    try {
      const connection = panelConnectionPayload(form, values, base?.connection ?? {});
      const scope = panelScopePayload(form, values, base?.scope ?? null);
      const secretRefs = panelSecretRefsPayload(form, values);
      let saved: PanelSystem;
      if (!base) {
        saved = await createMutation.mutateAsync({
          code: values.code.trim(),
          name: values.name.trim(),
          type,
          connection,
          ...(scope === null ? {} : { scope }),
          secretRefs,
          reconcileCeiling: values.ceiling,
        });
        toast.showSuccess(t("panelSystems.toast.saved", { system: saved.name }));
      } else {
        const body = editBody;
        const result =
          Object.keys(body).length === 0
            ? base
            : await updateMutation.mutateAsync({
                id: base.id,
                body: { ...body, revision: base.revision },
              });
        if ("requestId" in result) return;
        saved = result;
      }
      setDraft(saved);
      onSystemSaved(saved.id);
      refreshList();
      const check = checkMutation.mutateAsync(saved.id);
      setStep("check");
      setOutcome({ kind: "running" });
      const { taskId } = await check;
      poll.start(taskId);
    } catch (e) {
      setError(e);
      setOutcome(null);
      if (!isStaleRevision(e)) {
        setStep(stepOfError(e));
      }
    } finally {
      setChecking(false);
    }
  };

  const changeCeiling = async (mode: import("@dopusk/contract").ReconcileMode) => {
    if (!base || mode === "enforce") return;
    await queryClient.cancelQueries({ queryKey: panelSystemKeys.list, exact: true });
    try {
      const result = await updateMutation.mutateAsync({
        id: base.id,
        body: { revision: base.revision, reconcileCeiling: mode },
      });
      if ("requestId" in result) toast.showSuccess(t("governance.pending.submitted"));
      else toast.showSuccess(t("panelSystems.toast.saved", { system: base.name }));
      void queryClient.invalidateQueries({ queryKey: ["governance"] });
      refreshModeViews(queryClient, "system", [base.id]);
      onModeChanged();
    } catch (e) {
      if (isStaleRevision(e)) {
        setError(e);
        return;
      }
      throw e;
    }
  };

  const enable = async () => {
    if (!draft) return;
    setError(null);
    try {
      const enabled = await enableMutation.mutateAsync(draft.id);
      toast.showSuccess(t("panelSystems.toast.enabled", { system: enabled.name }));
      refreshList();
      onClose();
    } catch (e) {
      setError(e);
      // A refused enable names the missing check; the administrator returns to it.
      if (getErrorDisplay(e, locale).code === "conflict") setStep("check");
    }
  };

  const disable = async () => {
    if (!draft) return;
    setError(null);
    try {
      const disabled = await disableMutation.mutateAsync(draft.id);
      toast.showSuccess(t("panelSystems.toast.disabled", { system: disabled.name }));
      refreshList();
      onClose();
    } catch (e) {
      setError(e);
    }
  };

  const current = (editing ? STEP_ORDER.slice(1) : STEP_ORDER).indexOf(step);
  const steps = (editing ? STEP_ORDER.slice(1) : STEP_ORDER).map((id, index) => ({
    id,
    label: t(STEP_LABELS[id]),
    state:
      index < current
        ? ("done" as const)
        : index === current
          ? ("current" as const)
          : ("upcoming" as const),
  }));
  const modeLabel = t(
    (currentPanel?.reconcileCeiling ?? values.ceiling) === "off"
      ? "systems.mode.off"
      : "systems.mode.observe",
  );
  const errorText = error === null ? undefined : governanceErrorDisplay(error, locale).description;
  // Only a finished check names the status of the file written above; a status kept from an earlier
  // check may belong to another name.
  const secrets =
    outcome?.kind === "ok" || outcome?.kind === "failed" ? outcome.secrets : undefined;
  const missing = Object.values(secrets ?? {}).some((status) => status === "missing");
  const fileLabel = t("panelSystems.field.credential", { credential: t(form.credential.label) });
  const typeOptions: readonly SelectOption<PanelSystemType>[] = PANEL_SYSTEM_TYPES.map((value) => ({
    value,
    label: t(TYPE_LABELS[value]),
  }));

  return (
    <div className="stack">
      <PageHead
        title={t(editing ? "panelSystems.wizard.editTitle" : "panelSystems.wizard.title")}
        lead={t("panelSystems.wizard.lead")}
        actions={
          <Button variant="secondary" onClick={onClose} disabled={checkBusy}>
            {t(editing ? "panelSystems.btn.close" : "panelSystems.btn.cancel")}
          </Button>
        }
      />
      <ProgressSteps steps={steps} ariaLabel={t("panelSystems.steps.aria")} />
      {errorText !== undefined ? (
        <Banner
          tone="err"
          action={
            isStaleRevision(error) && base ? (
              <Button variant="tertiary" size="sm" busy={reloading} onClick={() => void reload()}>
                {t("settings.reload")}
              </Button>
            ) : undefined
          }
        >
          {errorText}
        </Banner>
      ) : null}

      {step === "type" ? (
        <Panel>
          <PanelHeader title={t("panelSystems.step.type")} />
          <PanelBody pad>
            <div className="form-stack">
              <PillGroup
                label={t("panelSystems.type.label")}
                options={typeOptions}
                value={type}
                onValueChange={selectType}
              />
              <p className="sm mu">
                {t("panelSystems.type.configOnly")}{" "}
                <a href={systemDocsUrl(locale)} target="_blank" rel="noopener noreferrer">
                  {t("panelSystems.type.configGuide")}
                </a>
              </p>
            </div>
          </PanelBody>
          <PanelFooter
            actions={
              <Button variant="primary" onClick={() => goTo("connection")}>
                {t("panelSystems.btn.next")}
              </Button>
            }
          />
        </Panel>
      ) : null}

      {step === "connection" ? (
        <Panel>
          <PanelHeader title={t("panelSystems.step.connection")} />
          <PanelBody pad>
            <fieldset className="form-stack border-0 m-0 p-0">
              {editing ? null : (
                <TextField
                  id="panel-system-code"
                  label={t("panelSystems.field.code")}
                  hint={t("panelSystems.field.codeHint")}
                  value={values.code}
                  onChange={(e) => patch({ code: e.target.value })}
                  error={fieldError("code")}
                />
              )}
              <TextField
                id="panel-system-name"
                label={t("panelSystems.field.name")}
                value={values.name}
                onChange={(e) => patch({ name: e.target.value })}
                error={fieldError("name")}
              />
              {form.connection.map((field) => (
                <TextField
                  key={field.key}
                  id={`panel-system-${field.key}`}
                  label={t(field.label)}
                  type={field.kind === "number" ? "number" : field.kind === "url" ? "url" : "text"}
                  value={values.connection[field.key] ?? ""}
                  onChange={(e) => setField("connection", field.key, e.target.value)}
                  error={fieldError(`connection.${field.key}`)}
                />
              ))}
              <TextField
                id="panel-system-credential"
                label={fileLabel}
                hint={t("panelSystems.field.credentialHint")}
                value={values.secretRefs[form.credential.slot] ?? ""}
                onChange={(e) => setField("secretRefs", form.credential.slot, e.target.value)}
                error={fieldError(`secretRefs.${form.credential.slot}`)}
                autoComplete="off"
                spellCheck={false}
              />
            </fieldset>
          </PanelBody>
          <PanelFooter
            actions={
              <>
                {editing ? null : (
                  <Button variant="secondary" onClick={() => goTo("type")}>
                    {t("panelSystems.btn.back")}
                  </Button>
                )}
                <Button variant="primary" onClick={() => goTo("scope")}>
                  {t("panelSystems.btn.next")}
                </Button>
              </>
            }
          />
        </Panel>
      ) : null}

      {step === "scope" ? (
        <Panel>
          <PanelHeader title={t("panelSystems.step.scope")} />
          <PanelBody pad>
            <div className="form-stack">
              <fieldset className="form-stack border-0 m-0 p-0">
                {form.scope.map((field) => (
                  <TextAreaField
                    key={field.key}
                    id={`panel-system-scope-${field.key}`}
                    label={t(field.label)}
                    hint={t("panelSystems.field.scopeHint")}
                    rows={4}
                    value={values.scope[field.key] ?? ""}
                    onChange={(e) => setField("scope", field.key, e.target.value)}
                    error={scopeError(field.key)}
                    textareaClassName="mono"
                  />
                ))}
              </fieldset>
              {base ? (
                <ModeChangeControl
                  value={currentPanel?.reconcileCeiling ?? base.reconcileCeiling}
                  modes={CEILINGS}
                  label={t("panelSystems.field.ceiling")}
                  disabled={otherFieldsDirty || busy}
                  onSave={changeCeiling}
                />
              ) : (
                <PillGroup<PanelSystemCeiling>
                  label={t("panelSystems.field.ceiling")}
                  options={CEILINGS.map((value) => ({
                    value,
                    label: t(value === "off" ? "systems.mode.off" : "systems.mode.observe"),
                  }))}
                  value={values.ceiling}
                  onValueChange={(ceiling) => patch({ ceiling })}
                />
              )}
              <span className="hint">{t("panelSystems.ceilingHint")}</span>
            </div>
          </PanelBody>
          <PanelFooter
            actions={
              <>
                <Button variant="secondary" disabled={busy} onClick={() => goTo("connection")}>
                  {t("panelSystems.btn.back")}
                </Button>
                <Button variant="primary" busy={busy} onClick={() => void runCheck()}>
                  {t("panelSystems.btn.check")}
                </Button>
              </>
            }
          />
        </Panel>
      ) : null}

      {step === "check" ? (
        <Panel>
          <PanelHeader title={t("panelSystems.step.check")} />
          <PanelBody pad>
            <div className="col gap-ui-12">
              <div className="row gap-ui-8 flex-wrap">
                <span>{fileLabel}</span>
                <code className="mono cut">{values.secretRefs[form.credential.slot]}</code>
                <SecretStatus status={secrets?.[form.credential.slot]} />
              </div>
              <PanelCheckStatus outcome={outcome} failureText={failureText} />
              {missing && outcome?.kind !== "running" ? (
                <span className="sm mu">{t("panelSystems.check.noCredential")}</span>
              ) : null}
            </div>
          </PanelBody>
          <PanelFooter
            actions={
              <>
                <Button variant="secondary" onClick={() => goTo("scope")} disabled={checkBusy}>
                  {t("panelSystems.btn.back")}
                </Button>
                <Button variant="secondary" busy={checkBusy} onClick={() => void runCheck()}>
                  {t("panelSystems.btn.checkAgain")}
                </Button>
                <Button
                  variant="primary"
                  disabled={checkBusy || outcome?.kind !== "ok" || missing}
                  onClick={() => goTo("enable")}
                >
                  {t("panelSystems.btn.next")}
                </Button>
              </>
            }
          />
        </Panel>
      ) : null}

      {step === "enable" ? (
        <Panel>
          <PanelHeader title={t("panelSystems.step.enable")} />
          <PanelBody pad>
            <div className="col gap-ui-8">
              <PanelCheckStatus outcome={outcome} failureText={failureText} />
              <span>
                {t("panelSystems.field.ceiling")}: {modeLabel}
              </span>
              <span className="sm mu">{t("panelSystems.ceilingHint")}</span>
              {outcome?.kind !== "ok" ? (
                <span className="sm mu">{t("panelSystems.enableBlocked")}</span>
              ) : null}
            </div>
          </PanelBody>
          <PanelFooter
            actions={
              draft?.status === "enabled" ? (
                <>
                  <Button variant="secondary" onClick={() => goTo("check")}>
                    {t("panelSystems.btn.back")}
                  </Button>
                  <Button variant="secondary" onClick={() => setConfirmDisable(true)}>
                    {t("panelSystems.btn.disable")}
                  </Button>
                  <Button variant="primary" onClick={onClose}>
                    {t("panelSystems.btn.close")}
                  </Button>
                </>
              ) : (
                <>
                  <Button variant="secondary" onClick={() => goTo("check")}>
                    {t("panelSystems.btn.back")}
                  </Button>
                  <Button
                    variant="primary"
                    busy={enableMutation.isPending}
                    disabled={outcome?.kind !== "ok" || missing}
                    onClick={() => void enable()}
                  >
                    {t("panelSystems.btn.enable")}
                  </Button>
                </>
              )
            }
          />
        </Panel>
      ) : null}

      <ConfirmDialog
        open={confirmDisable}
        onOpenChange={setConfirmDisable}
        title={t("panelSystems.disableConfirm.title")}
        description={t("panelSystems.disableConfirm.body")}
        confirmLabel={t("panelSystems.btn.disable")}
        cancelLabel={t("panelSystems.btn.cancel")}
        intent="destructive"
        busy={disableMutation.isPending}
        error={errorText}
        onConfirm={() => void disable()}
      />
    </div>
  );
}
