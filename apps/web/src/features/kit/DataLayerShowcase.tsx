import type { ConnectorErrorReason, RejectionReason } from "@dopusk/contract";
import { formatTime } from "@dopusk/i18n";
import { getReasonText } from "@dopusk/i18n/client";
import {
  Button,
  EmptyState,
  Panel,
  PanelBody,
  PanelHeader,
  SelectField,
  SkeletonRows,
  TextField,
  useToast,
} from "@dopusk/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, useSyncExternalStore } from "react";
import { buildSignInUrl } from "../../lib/authRedirect";
import { ApiError, getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  getMockScenario,
  MOCK_SCENARIOS,
  type MockScenario,
  setMockScenario,
  subscribeMockScenario,
} from "../../mocks/controller";
import {
  adminSystemsQueryOptions,
  checkSystemConnectionMutationOptions,
  refreshSystemSnapshotMutationOptions,
  systemKeys,
  useEffectiveSettings,
} from "../../services";
import { SnapshotData } from "../snapshot/SnapshotData";
import { JobStatus } from "../tasks/JobStatus";
import { useJobPoll } from "../tasks/useJobPoll";

const FRESH_SNAPSHOT_NOW = new Date("2026-11-27T12:45:00Z");
const FRESH_SNAPSHOT_AT = "2026-11-27T12:40:00Z";
const STALE_SNAPSHOT_AT = "2026-11-27T09:15:00Z";

const ERROR_TOAST_CODES: readonly RejectionReason[] = [
  "already_decided",
  "stale_revision",
  "last_admin",
];

const CONNECTOR_ERROR_CODES: readonly ConnectorErrorReason[] = [
  "system_unavailable",
  "group_missing",
];

export function DataLayerShowcase() {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();

  const scenario = useSyncExternalStore(
    subscribeMockScenario,
    getMockScenario,
    () => "default" as MockScenario,
  );

  const [lastSignInRedirect, setLastSignInRedirect] = useState<string | null>(null);
  const [validationDemoError, setValidationDemoError] = useState<string | undefined>(undefined);

  const systemsQuery = useQuery(adminSystemsQueryOptions());
  const effectiveSettingsQuery = useEffectiveSettings();

  const refreshMutation = useMutation(refreshSystemSnapshotMutationOptions());
  const checkMutation = useMutation(checkSystemConnectionMutationOptions());

  const snapshotPoll = useJobPoll({
    invalidateQueryKeys: [systemKeys.adminList],
    onSuccess: () => {
      toast.showSuccess(t("status.granted"));
    },
  });

  const jobPoll = useJobPoll({
    onSuccess: () => {
      toast.showSuccess(t("status.granted"));
    },
  });

  const scenarioLabel = (value: MockScenario): string => {
    switch (value) {
      case "default":
        return t("status.active");
      case "empty":
        return t("kit.state.emptyTitle");
      case "error":
        return t("status.notGranted");
      case "forbidden":
        return t("kit.state.forbiddenTitle");
      case "conflict":
        return t("kit.toast.alreadyDecided");
      case "snapshotMissing":
        return t("common.noDataYet");
    }
  };

  const handleScenarioChange = (next: MockScenario) => {
    setMockScenario(next);
    void queryClient.invalidateQueries();
  };

  const handleTriggerRefresh = () => {
    const systemCode = systemsQuery.data?.items[0]?.code ?? "keycloak";
    refreshMutation.mutate(systemCode, {
      onSuccess: (accepted) => {
        snapshotPoll.start(accepted.taskId);
      },
    });
  };

  const handleTriggerCheck = () => {
    const systemCode = systemsQuery.data?.items[0]?.code ?? "keycloak";
    checkMutation.mutate(systemCode, {
      onSuccess: (accepted) => {
        jobPoll.start(accepted.taskId);
      },
    });
  };

  const handleTriggerValidationDemo = () => {
    const err = new ApiError({
      status: 422,
      code: "validation",
      message: "Validation failed",
      details: {
        issues: [{ path: "justification", message: t("kit.field.justificationError") }],
      },
    });
    const display = getErrorDisplay(err, locale);
    setValidationDemoError(display.fieldErrors.justification);
  };

  const handleTriggerUnauthenticatedDemo = () => {
    setLastSignInRedirect(buildSignInUrl("/__kit?tab=all&tableMode=rows"));
  };

  const firstSystem = systemsQuery.data?.items[0];
  const systemsErrorDisplay = systemsQuery.error
    ? getErrorDisplay(systemsQuery.error, locale)
    : null;

  return (
    <>
      <Panel>
        <PanelHeader
          title={t("kit.cardBody.title")}
          subtitle={t("common.dataAsOf", {
            time: firstSystem?.snapshotAt
              ? formatTime(firstSystem.snapshotAt, locale)
              : formatTime(FRESH_SNAPSHOT_AT, locale),
          })}
          actions={
            <SnapshotData
              snapshotAt={firstSystem?.snapshotAt}
              snapshotMissing={firstSystem?.snapshotMissing ?? scenario === "snapshotMissing"}
              isRefreshing={refreshMutation.isPending || snapshotPoll.isPolling}
              errorCode={snapshotPoll.errorCode}
              onRefresh={handleTriggerRefresh}
            />
          }
        />
        <PanelBody pad>
          <div className="col gap-ui-16">
            <SnapshotData
              snapshotAt={FRESH_SNAPSHOT_AT}
              now={FRESH_SNAPSHOT_NOW}
              onRefresh={handleTriggerRefresh}
            />
            <SnapshotData
              snapshotAt={STALE_SNAPSHOT_AT}
              now={FRESH_SNAPSHOT_NOW}
              onRefresh={handleTriggerRefresh}
            />
            <SnapshotData snapshotAt={null} snapshotMissing onRefresh={handleTriggerRefresh} />
          </div>
        </PanelBody>
      </Panel>

      <Panel>
        <PanelHeader
          title={t("common.requestProgress")}
          subtitle={t("status.granting")}
          actions={
            <Button
              variant="secondary"
              size="sm"
              busy={checkMutation.isPending || jobPoll.isPolling}
              busyLabel={t("common.sending")}
              onClick={handleTriggerCheck}
            >
              {t("common.refresh")}
            </Button>
          }
        />
        <PanelBody pad>
          <div className="col gap-ui-12">
            <JobStatus status="queued" />
            <JobStatus status="done" finishedAt={FRESH_SNAPSHOT_AT} />
            <JobStatus
              status="failed"
              errorCode="system_unavailable"
              onRetry={handleTriggerCheck}
              retrying={checkMutation.isPending || jobPoll.isPolling}
            />
            {jobPoll.status ? (
              <JobStatus
                status={jobPoll.status}
                finishedAt={jobPoll.task?.finishedAt}
                errorCode={jobPoll.errorCode}
                onRetry={handleTriggerCheck}
                retrying={checkMutation.isPending || jobPoll.isPolling}
              />
            ) : null}
          </div>
        </PanelBody>
      </Panel>

      <Panel>
        <PanelHeader title={t("kit.section.systems")} subtitle={t("common.reconciliation")} />
        <PanelBody pad>
          <div className="col gap-ui-16">
            <SelectField
              id="kit-mock-scenario"
              label={t("kit.tabs.aria")}
              value={scenario}
              onValueChange={handleScenarioChange}
              options={MOCK_SCENARIOS.map((item) => ({
                value: item,
                label: scenarioLabel(item),
              }))}
            />

            {systemsQuery.isLoading ? (
              <SkeletonRows rows={2} />
            ) : systemsErrorDisplay ? (
              <EmptyState
                variant="inline"
                title={systemsErrorDisplay.title}
                description={systemsErrorDisplay.description}
                action={
                  <Button variant="secondary" size="sm" onClick={() => void systemsQuery.refetch()}>
                    {t("common.retry")}
                  </Button>
                }
              />
            ) : !systemsQuery.data || systemsQuery.data.items.length === 0 ? (
              <EmptyState
                variant="inline"
                title={t("kit.state.emptyTitle")}
                description={t("kit.state.emptyBody")}
              />
            ) : (
              <div className="col gap-ui-8">
                {systemsQuery.data.items.map((sys) => (
                  <div key={sys.code} className="row justify-between gap-ui-12 flex-wrap">
                    <span className="b">{sys.name}</span>
                    <SnapshotData
                      snapshotAt={sys.snapshotAt}
                      snapshotMissing={sys.snapshotMissing}
                      onRefresh={handleTriggerRefresh}
                      isRefreshing={refreshMutation.isPending || snapshotPoll.isPolling}
                    />
                  </div>
                ))}
                {effectiveSettingsQuery.data ? (
                  <span className="sm mu">
                    {effectiveSettingsQuery.data.requestForOthers
                      ? t("common.forSomeoneElse")
                      : t("common.forMe")}
                  </span>
                ) : null}
              </div>
            )}
          </div>
        </PanelBody>
      </Panel>

      <Panel>
        <PanelHeader title={t("kit.section.overlays")} subtitle={t("kit.state.forbiddenTitle")} />
        <PanelBody pad>
          <div className="col gap-ui-16">
            {ERROR_TOAST_CODES.map((code) => {
              const message = getReasonText(locale, "auth", code, {
                person: t("kit.mono.sampleApprover"),
              });
              return (
                <div key={code} className="row justify-between gap-ui-12 flex-wrap">
                  <div className="col gap-ui-4 min-w-0">
                    <span className="sm mono">{code}</span>
                    <span className="sm mu">{message}</span>
                  </div>
                  <Button variant="secondary" size="sm" onClick={() => toast.showConflict(message)}>
                    {t("kit.btn.showConflictToast")}
                  </Button>
                </div>
              );
            })}

            {CONNECTOR_ERROR_CODES.map((code) => {
              const message = getReasonText(locale, "connector", code);
              return (
                <div key={code} className="row justify-between gap-ui-12 flex-wrap">
                  <div className="col gap-ui-4 min-w-0">
                    <span className="sm mono">{code}</span>
                    <span className="sm mu">{message}</span>
                  </div>
                  <Button variant="secondary" size="sm" onClick={() => toast.showConflict(message)}>
                    {t("kit.btn.showConflictToast")}
                  </Button>
                </div>
              );
            })}

            <div className="acts">
              <Button variant="secondary" size="sm" onClick={handleTriggerValidationDemo}>
                {t("common.retry")}
              </Button>
              <Button variant="secondary" size="sm" onClick={handleTriggerUnauthenticatedDemo}>
                {t("app.running.kitLink")}
              </Button>
            </div>

            <TextField
              id="kit-validation-demo"
              label={t("kit.field.justification")}
              value={t("kit.mono.sampleResource")}
              readOnly
              error={validationDemoError}
            />

            {lastSignInRedirect ? (
              <span className="sm font-mono break-all">{lastSignInRedirect}</span>
            ) : null}
          </div>
        </PanelBody>
      </Panel>
    </>
  );
}
