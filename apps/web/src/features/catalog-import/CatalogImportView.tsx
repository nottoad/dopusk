import type { ConnectorErrorReason } from "@dopusk/contract";
import {
  EmptyState,
  PageHead,
  Panel,
  PanelBody,
  type ProgressStep,
  ProgressSteps,
  SkeletonRows,
  useToast,
} from "@dopusk/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { ApiError, getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  adminKeys,
  adminSystemsQueryOptions,
  catalogKeys,
  meQueryOptions,
  refreshSystemSnapshotMutationOptions,
  systemKeys,
} from "../../services";
import { BlockErrorState, NoAccessState } from "../shell/StateScreens";
import { useJobPoll } from "../tasks/useJobPoll";
import { CatalogImportGroupsStep } from "./CatalogImportGroupsStep";
import { CatalogImportMembersStep } from "./CatalogImportMembersStep";
import type { ImportSearchParams, ImportStep, WizardReportState } from "./CatalogImportShared";
import { CatalogImportSummaryStep } from "./CatalogImportSummaryStep";

export interface CatalogImportViewProps {
  search: ImportSearchParams;
  onSearchChange: (next: Partial<ImportSearchParams>, replace?: boolean) => void;
}

export function CatalogImportView({ search, onSearchChange }: CatalogImportViewProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const headerRef = useRef<HTMLDivElement | null>(null);
  const prevStepRef = useRef<ImportStep>(search.step);

  const meQuery = useQuery(meQueryOptions());
  const isAdmin = meQuery.data?.role === "admin";

  const systemsQuery = useQuery({
    ...adminSystemsQueryOptions(),
    enabled: isAdmin,
  });

  const systems = systemsQuery.data?.items ?? [];
  const selectedSystemCode =
    systems.length > 0
      ? search.system && systems.some((s) => s.code === search.system)
        ? search.system
        : (systems[0]?.code ?? "")
      : (search.system ?? "");
  const selectedSystem = systems.find((s) => s.code === selectedSystemCode) ?? systems[0];
  const isKubernetes = selectedSystem?.type === "kubernetes";

  const [report, setReport] = useState<WizardReportState | null>(null);
  const [refreshMutationError, setRefreshMutationError] = useState<ConnectorErrorReason | null>(
    null,
  );

  const refreshMutation = useMutation(refreshSystemSnapshotMutationOptions());
  const refreshPoll = useJobPoll({
    invalidateQueryKeys: [
      systemKeys.adminList,
      adminKeys.importGroupsPreview({ system: selectedSystemCode }),
      ["admin", "importMembersPreview"],
    ],
    onSuccess: () => {
      setRefreshMutationError(null);
      toast.showSuccess(
        t("catalogAdmin.toast.snapshotRefreshed", {
          system: selectedSystem?.name ?? selectedSystemCode,
        }),
      );
    },
  });

  const resetRefreshPoll = refreshPoll.reset;
  const prevSystemCodeRef = useRef(selectedSystemCode);
  useEffect(() => {
    if (prevSystemCodeRef.current !== selectedSystemCode) {
      prevSystemCodeRef.current = selectedSystemCode;
      resetRefreshPoll();
      setRefreshMutationError(null);
    }
  }, [resetRefreshPoll, selectedSystemCode]);

  const handleRefreshSnapshot = () => {
    if (!selectedSystemCode) return;
    setRefreshMutationError(null);
    refreshMutation.mutate(selectedSystemCode, {
      onSuccess: (accepted) => {
        refreshPoll.start(accepted.taskId);
      },
      onError: (err) => {
        const code =
          err instanceof ApiError && err.reason ? (err.reason as ConnectorErrorReason) : "unknown";
        setRefreshMutationError(code);
      },
    });
  };

  useEffect(() => {
    if (prevStepRef.current !== search.step) {
      prevStepRef.current = search.step;
      const heading = headerRef.current?.querySelector("h1");
      if (heading instanceof HTMLElement) {
        heading.tabIndex = -1;
        heading.focus();
      }
    }
  }, [search.step]);

  const groupsLabel = t(
    isKubernetes ? "catalogImport.step.namespaces" : "catalogImport.step.groups",
  );
  const progressSteps: ProgressStep[] = useMemo(
    () => [
      {
        id: "groups",
        label: groupsLabel,
        caption: t(
          isKubernetes
            ? "catalogImport.step.namespacesCaption"
            : "catalogImport.step.groupsCaption",
        ),
        state: search.step === "groups" ? "current" : "done",
      },
      {
        id: "members",
        label: t("catalogImport.step.members"),
        caption: t("catalogImport.step.membersCaption"),
        state:
          search.step === "groups" ? "upcoming" : search.step === "members" ? "current" : "done",
      },
      {
        id: "summary",
        label: t("catalogImport.step.summary"),
        caption: t("catalogImport.step.summaryCaption"),
        state: search.step === "summary" ? "current" : "upcoming",
      },
    ],
    [groupsLabel, isKubernetes, search.step, t],
  );

  const stepIndex = search.step === "groups" ? 1 : search.step === "members" ? 2 : 3;
  const activeStepLabel =
    search.step === "groups"
      ? groupsLabel
      : search.step === "members"
        ? t("catalogImport.step.members")
        : t("catalogImport.step.summary");

  if (meQuery.data && !isAdmin) {
    return <NoAccessState requiredAccess="admin" />;
  }

  if (systemsQuery.error instanceof ApiError && systemsQuery.error.is("forbidden")) {
    return (
      <NoAccessState
        requiredAccess="admin"
        description={getErrorDisplay(systemsQuery.error, locale).description}
      />
    );
  }

  const isRefreshingSnapshot = refreshMutation.isPending || refreshPoll.isPolling;
  const refreshErrorCode = refreshMutationError ?? refreshPoll.errorCode;
  const refreshJobStatus = refreshMutationError ? "failed" : refreshPoll.status;

  return (
    <>
      <div className="sr-only" aria-live="polite">
        {t("catalogImport.stepAnnounce", { step: stepIndex, label: activeStepLabel })}
      </div>

      <div ref={headerRef} className="stack">
        <PageHead
          crumbs={
            <>
              <Link to="/catalog" search={{ tab: "manage" }}>
                {t("catalogAdmin.title")}
              </Link>
              <span aria-hidden="true">/</span>
              <span>{t("catalogImport.crumbsCurrent")}</span>
            </>
          }
          title={t(isKubernetes ? "catalogImport.kubernetesTitle" : "catalogImport.title")}
          lead={t("catalogImport.lead")}
          who={
            <div className="grow shrink basis-full text-ink">
              <ProgressSteps steps={progressSteps} ariaLabel={t("catalogImport.stepsAria")} />
            </div>
          }
        />

        {meQuery.isLoading || systemsQuery.isLoading ? (
          <Panel>
            <PanelBody>
              <SkeletonRows rows={4} />
            </PanelBody>
          </Panel>
        ) : meQuery.isError && !meQuery.data ? (
          <Panel>
            <PanelBody>
              <BlockErrorState
                description={getErrorDisplay(meQuery.error, locale).description}
                onRetry={() => void meQuery.refetch()}
              />
            </PanelBody>
          </Panel>
        ) : systemsQuery.isError && !systemsQuery.data ? (
          <Panel>
            <PanelBody>
              <BlockErrorState
                description={getErrorDisplay(systemsQuery.error, locale).description}
                onRetry={() => void systemsQuery.refetch()}
              />
            </PanelBody>
          </Panel>
        ) : systems.length === 0 ? (
          <Panel>
            <EmptyState
              art="empty"
              title={t("systems.emptyTitle")}
              description={t("systems.emptyBody")}
            />
          </Panel>
        ) : search.step === "groups" ? (
          <CatalogImportGroupsStep
            key={selectedSystemCode}
            systems={systems}
            selectedSystemCode={selectedSystemCode}
            search={search}
            onSearchChange={onSearchChange}
            isRefreshingSnapshot={isRefreshingSnapshot}
            refreshErrorCode={refreshErrorCode}
            refreshJobStatus={refreshJobStatus}
            onRefreshSnapshot={handleRefreshSnapshot}
            onGroupsImported={({
              systemCode,
              systemName,
              report: groupsReport,
              entitlementIds,
              entitlementNames,
            }) => {
              setReport({
                systemCode,
                systemName,
                groupsReport,
                entitlementNames,
              });
              if (entitlementIds.length > 0) {
                onSearchChange({
                  step: "members",
                  system: systemCode,
                  entitlement: entitlementIds,
                });
              } else {
                onSearchChange({
                  step: "summary",
                  system: systemCode,
                  entitlement: undefined,
                });
              }
            }}
          />
        ) : search.step === "members" ? (
          <CatalogImportMembersStep
            entitlementIds={search.entitlement ?? []}
            systemName={selectedSystem?.name ?? selectedSystemCode}
            isKubernetes={isKubernetes}
            hasGroupsReport={Boolean(report?.groupsReport)}
            isRefreshingSnapshot={isRefreshingSnapshot}
            refreshErrorCode={refreshErrorCode}
            refreshJobStatus={refreshJobStatus}
            onRefreshSnapshot={handleRefreshSnapshot}
            onBackToGroups={() =>
              onSearchChange({
                step: "groups",
                entitlement: undefined,
              })
            }
            onSkipMembers={() =>
              onSearchChange({
                step: "summary",
              })
            }
            onMembersImported={({ report: membersReport, entitlementNames }) => {
              setReport((prev) => ({
                systemCode: prev?.systemCode ?? selectedSystemCode,
                systemName: prev?.systemName ?? selectedSystem?.name ?? selectedSystemCode,
                groupsReport: prev?.groupsReport,
                membersReport,
                entitlementNames: { ...(prev?.entitlementNames ?? {}), ...entitlementNames },
              }));
              void queryClient.invalidateQueries({ queryKey: catalogKeys.all });
              onSearchChange({
                step: "summary",
              });
            }}
          />
        ) : (
          <CatalogImportSummaryStep
            report={report}
            returnToSetup={search.returnTo === "setup"}
            onStartOver={() => {
              setReport(null);
              onSearchChange({
                step: "groups",
                q: undefined,
                state: "all",
                entitlement: undefined,
              });
            }}
          />
        )}
      </div>
    </>
  );
}
