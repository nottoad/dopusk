import type { AdminSystemSummary, PanelSystem, ReconcileMode } from "@dopusk/contract";
import { formatDateTime } from "@dopusk/i18n";
import {
  Button,
  EmptyState,
  ExternalLinkIcon,
  PageHead,
  Panel,
  PanelBody,
  PanelFooter,
  PanelHeader,
  SearchIcon,
  SkeletonRows,
  StatusBadge,
  SystemMark,
  Tag,
  useToast,
} from "@dopusk/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { createColumnHelper, tableFeatures, useTable } from "@tanstack/react-table";
import { useMemo, useState } from "react";
import { systemDocsUrl } from "../../lib/docs";
import { ApiError, getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  adminSystemsQueryOptions,
  checkSystemConnectionMutationOptions,
  meQueryOptions,
  panelSystemsQueryOptions,
  refreshSystemSnapshotMutationOptions,
  systemKeys,
} from "../../services";
import { TableMeta } from "../lists/TableMeta";
import {
  type ConnectionCheckOutcome,
  ConnectionCheckStatus,
  connectionCheckPollFailure,
  readConnectionCheckResult,
} from "../snapshot/ConnectionCheckStatus";
import { SnapshotData } from "../snapshot/SnapshotData";
import { getConnectorError } from "../systems/connectionCheck";
import { PanelSystemWizard } from "../systems/PanelSystemWizard";
import { type JobFailure, toJobFailure, useJobFailureText } from "../tasks/jobFailure";
import { useJobPoll } from "../tasks/useJobPoll";
import { BlockErrorState, LostConnectionBanner, NoAccessState } from "./StateScreens";

const SECRET_KEY_RE = /secret|token|password|credential|private|apikey|api_key/i;

// A configuration system comes from the installation configuration, a panel system from the
// panel; the list shows both, each with its own actions.
type SystemRow =
  | {
      source: "config";
      key: string;
      code: string;
      name: string;
      type: string;
      system: AdminSystemSummary;
    }
  | {
      source: "panel";
      key: string;
      code: string;
      name: string;
      type: string;
      system: PanelSystem;
    };

function formatSafeConnection(connection: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(connection)) {
    if (SECRET_KEY_RE.test(key)) continue;
    if (
      typeof value !== "string" ||
      [...value].some((char) => char.charCodeAt(0) < 32 || char === "\u2028" || char === "\u2029")
    )
      continue;
    const text = value.trim();
    if (!text || text.length > 80 || /-----BEGIN |-----END /i.test(text)) continue;
    if (/^[a-z][a-z\d+.-]*:\/\//i.test(text)) {
      try {
        const url = new URL(text);
        if (url.username || url.password || url.search || url.hash) continue;
      } catch {
        continue;
      }
    } else if (!/^[\p{L}\p{N} ._:-]+$/u.test(text) || /[A-Za-z0-9]{24}/.test(text)) {
      continue;
    }
    parts.push(text);
  }
  return parts.join(" · ");
}

function SystemTaskPollers({
  system,
  checkTaskId,
  refreshTaskId,
  onCheckDone,
  onRefreshDone,
  onRefreshFailed,
}: {
  system: AdminSystemSummary;
  checkTaskId?: number;
  refreshTaskId?: number;
  onCheckDone: (outcome: ConnectionCheckOutcome) => void;
  onRefreshDone: (code: string) => void;
  onRefreshFailed: (code: string, failure: JobFailure) => void;
}) {
  useJobPoll({
    taskId: checkTaskId ?? null,
    onSuccess: (task) => onCheckDone(readConnectionCheckResult(task.result)),
    onError: (task, _error, info) => onCheckDone(connectionCheckPollFailure(task, info)),
  });

  useJobPoll({
    taskId: refreshTaskId ?? null,
    invalidateQueryKeys: [systemKeys.adminList],
    onSuccess: () => onRefreshDone(system.code),
    onError: (task, _error, info) => onRefreshFailed(system.code, toJobFailure(task?.error, info)),
  });

  return null;
}

function PanelSystemCheck({ system }: { system: PanelSystem }) {
  const { t, locale } = useI18n();
  if (system.lastCheckOk === null) {
    return <StatusBadge label={t("panelSystems.check.notChecked")} tone="muted" />;
  }
  const checkedAt = formatDateTime(system.lastCheckedAt ?? "", locale);
  return (
    <div className="col gap-1 max-w-52">
      <div className="row flex-wrap gap-2">
        <StatusBadge
          label={t(system.lastCheckOk ? "panelSystems.check.ok" : "panelSystems.check.failed")}
          tone={system.lastCheckOk ? "default" : "err"}
          shape={system.lastCheckOk ? "check" : "cross"}
        />
        {system.lastCheckOk ? <span className="sm mu mono">{checkedAt}</span> : null}
      </div>
    </div>
  );
}

const systemsTableFeatures = tableFeatures({});
const columnHelper = createColumnHelper<typeof systemsTableFeatures, SystemRow>();

export interface SystemsViewProps {
  queryText?: string;
  onQueryChange?: (nextQuery: string | undefined) => void;
}

export function SystemsView({ queryText = "", onQueryChange }: SystemsViewProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();

  const meQuery = useQuery(meQueryOptions());
  const isAdmin = meQuery.data?.role === "admin";

  const systemsQuery = useQuery({
    ...adminSystemsQueryOptions(),
    enabled: isAdmin,
  });
  const panelSystemsQuery = useQuery({
    ...panelSystemsQueryOptions(),
    enabled: isAdmin,
  });
  // null closes the wizard; a system without an id opens it for a new connection.
  const [wizard, setWizard] = useState<{ system?: PanelSystem } | null>(null);

  const checkMutation = useMutation(checkSystemConnectionMutationOptions());
  const refreshMutation = useMutation(refreshSystemSnapshotMutationOptions());

  const [checkTaskIds, setCheckTaskIds] = useState<Record<string, number>>({});
  const [refreshTaskIds, setRefreshTaskIds] = useState<Record<string, number>>({});
  const [checkRequests, setCheckRequests] = useState<Record<string, boolean>>({});
  const [refreshRequests, setRefreshRequests] = useState<Record<string, boolean>>({});
  const [checkResults, setCheckResults] = useState<Record<string, ConnectionCheckOutcome>>({});
  const [refreshErrors, setRefreshErrors] = useState<Record<string, JobFailure | null>>({});
  const failureText = useJobFailureText();

  // One mutation serves every row, so the request in flight is tracked per system.
  const isChecking = (code: string) => Boolean(checkRequests[code]) || Boolean(checkTaskIds[code]);
  const isRefreshing = (code: string) =>
    Boolean(refreshRequests[code]) || Boolean(refreshTaskIds[code]);

  const configSystems = systemsQuery.data?.items ?? [];
  const normalizedFilter = queryText.trim().toLowerCase();
  // Configuration systems keep the order of the configuration; panel systems follow by code.
  const rows = useMemo<SystemRow[]>(
    () => [
      ...(systemsQuery.data?.items ?? []).map(
        (system): SystemRow => ({
          source: "config",
          key: `config:${system.code}`,
          code: system.code,
          name: system.name,
          type: system.type,
          system,
        }),
      ),
      ...(panelSystemsQuery.data?.items ?? []).map(
        (system): SystemRow => ({
          source: "panel",
          key: `panel:${system.id}`,
          code: system.code,
          name: system.name,
          type: system.type,
          system,
        }),
      ),
    ],
    [systemsQuery.data, panelSystemsQuery.data],
  );
  const filteredSystems = useMemo(() => {
    if (!normalizedFilter) return rows;
    return rows.filter(
      (row) =>
        row.name.toLowerCase().includes(normalizedFilter) ||
        row.code.toLowerCase().includes(normalizedFilter) ||
        row.type.toLowerCase().includes(normalizedFilter),
    );
  }, [rows, normalizedFilter]);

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

  const handleTestConnection = async (sys: AdminSystemSummary) => {
    setCheckResults((prev) => {
      const next = { ...prev };
      delete next[sys.code];
      return next;
    });
    setCheckRequests((prev) => ({ ...prev, [sys.code]: true }));
    try {
      const { taskId } = await checkMutation.mutateAsync(sys.code);
      setCheckTaskIds((prev) => ({ ...prev, [sys.code]: taskId }));
    } catch (error) {
      const code = getConnectorError(error);
      setCheckResults((prev) => ({
        ...prev,
        [sys.code]: { kind: "failed", failure: { code } },
      }));
    } finally {
      setCheckRequests((prev) => ({ ...prev, [sys.code]: false }));
    }
  };

  const handleRefreshSnapshot = async (sys: AdminSystemSummary) => {
    setRefreshErrors((prev) => ({ ...prev, [sys.code]: null }));
    setRefreshRequests((prev) => ({ ...prev, [sys.code]: true }));
    try {
      const { taskId } = await refreshMutation.mutateAsync(sys.code);
      setRefreshTaskIds((prev) => ({ ...prev, [sys.code]: taskId }));
    } catch {
      setRefreshErrors((prev) => ({ ...prev, [sys.code]: { code: "unknown" } }));
    } finally {
      setRefreshRequests((prev) => ({ ...prev, [sys.code]: false }));
    }
  };

  const columns = [
    columnHelper.display({
      id: "system",
      header: () => t("systems.colSystem"),
      cell: ({ row }) => {
        const { source, code, name, type } = row.original;
        const panel = source === "panel" ? row.original.system : undefined;
        const conn = formatSafeConnection(row.original.system.connection);
        const summary = (
          <>
            <span className="b cut systems-summary-name" title={name}>
              {name}
            </span>
            <Tag>
              {t(source === "panel" ? "panelSystems.source.panel" : "panelSystems.source.config")}
            </Tag>
            <span className="sm mu mono cut flex-1 systems-summary-connection" title={conn || type}>
              {conn || type}
            </span>
          </>
        );
        const nameLink =
          source === "panel" ? (
            <button
              type="button"
              className="flex flex-1 min-w-0 items-baseline gap-ui-8 row-link systems-summary"
              aria-label={name}
              onClick={() => setWizard({ system: panel })}
            >
              {summary}
            </button>
          ) : (
            <Link
              to="/systems/$code"
              params={{ code }}
              className="flex flex-1 min-w-0 items-baseline gap-ui-8 row-link systems-summary"
              aria-label={name}
            >
              {summary}
            </Link>
          );
        return (
          <div className="cell-cut">
            <div className="row gap-ui-12 min-w-0">
              {source === "panel" ? (
                <SystemMark name={name} code={code} size={32} />
              ) : (
                <SystemMark
                  name={name}
                  code={code}
                  mark={row.original.system.mark}
                  iconAt={row.original.system.iconAt}
                  size={32}
                />
              )}
              {nameLink}
            </div>
          </div>
        );
      },
    }),
    columnHelper.display({
      id: "ceiling",
      header: () => t("systems.colCeiling"),
      cell: ({ row }) => {
        if (row.original.source === "panel") {
          const panel = row.original.system;
          return (
            <div className="col">
              <span>{modeLabel(panel.reconcileCeiling)}</span>
              <span className="sm mu">
                {t(
                  panel.status === "draft"
                    ? "panelSystems.status.draft"
                    : panel.status === "enabled"
                      ? "panelSystems.status.enabled"
                      : "panelSystems.status.disabled",
                )}
              </span>
            </div>
          );
        }
        const sys = row.original.system;
        return (
          <div className="col">
            <span>{modeLabel(sys.reconcileCeiling)}</span>
            {sys.effectiveCeiling !== sys.reconcileCeiling ? (
              <span className="sm mu">
                {t("systems.effectiveCeiling", { mode: modeLabel(sys.effectiveCeiling) })}
              </span>
            ) : null}
          </div>
        );
      },
    }),
    columnHelper.display({
      id: "snapshot",
      header: () => t("systems.colSnapshot"),
      cell: ({ row }) => {
        // A panel system has no snapshot until its catalog is connected.
        if (row.original.source === "panel") {
          return <span className="mu">—</span>;
        }
        const sys = row.original.system;
        const refreshFailure = refreshErrors[sys.code];
        return (
          <SnapshotData
            snapshotAt={sys.snapshotAt}
            snapshotMissing={sys.snapshotMissing}
            isRefreshing={isRefreshing(sys.code)}
            errorText={refreshFailure ? failureText(refreshFailure) : undefined}
            refreshAriaLabel={`${t("systems.refreshSnapshot")}: ${sys.name}`}
            onRefresh={() => void handleRefreshSnapshot(sys)}
          />
        );
      },
    }),
    columnHelper.display({
      id: "check",
      header: () => t("systems.colCheck"),
      cell: ({ row }) => {
        if (row.original.source === "panel") {
          return <PanelSystemCheck system={row.original.system} />;
        }
        const sys = row.original.system;
        if (isChecking(sys.code)) {
          return <StatusBadge label={t("systems.checking")} tone="now" shape="progress" />;
        }

        return <ConnectionCheckStatus lastCheck={sys.lastCheck} outcome={checkResults[sys.code]} />;
      },
    }),
    columnHelper.display({
      id: "actions",
      header: () => t("systems.colActions"),
      cell: ({ row }) => {
        const panel = row.original.source === "panel" ? row.original.system : undefined;
        if (row.original.source === "panel") {
          return (
            <Button variant="secondary" size="sm" onClick={() => setWizard({ system: panel })}>
              {t("panelSystems.btn.edit")}
            </Button>
          );
        }
        const sys = row.original.system;
        return (
          <span>
            <Button
              variant="secondary"
              size="sm"
              busy={isChecking(sys.code) || isRefreshing(sys.code)}
              onClick={() => void handleTestConnection(sys)}
            >
              {t("systems.testConnection")}
            </Button>
            <a
              href={systemDocsUrl(locale, sys.type)}
              target="_blank"
              rel="noopener noreferrer"
              className="btn t"
              aria-label={t("systems.guideLinkAria", { system: sys.name })}
            >
              <span>{t("systems.guideLink")}</span>
              <ExternalLinkIcon size={14} />
            </a>
          </span>
        );
      },
    }),
  ];

  const table = useTable({
    features: systemsTableFeatures,
    columns,
    data: filteredSystems,
    getRowId: (row) => row.key,
  });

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

  if (wizard !== null) {
    return (
      <PanelSystemWizard
        key={wizard.system?.id ?? "new"}
        system={wizard.system}
        onClose={() => setWizard(null)}
      />
    );
  }

  const pageHead = (
    <PageHead
      title={t("systems.title")}
      lead={t("systems.lead")}
      actions={
        <>
          <Button variant="primary" onClick={() => setWizard({})}>
            {t("panelSystems.connect")}
          </Button>
          <a
            href={systemDocsUrl(locale)}
            target="_blank"
            rel="noopener noreferrer"
            className="btn t"
          >
            <span>{t("systems.docsLink")}</span>
            <ExternalLinkIcon size={14} />
          </a>
        </>
      }
    />
  );

  return (
    <div className="stack">
      {pageHead}

      {systemsQuery.isError && systemsQuery.data ? (
        <LostConnectionBanner
          lastDataAt={systemsQuery.dataUpdatedAt}
          onRetry={() => void systemsQuery.refetch()}
        />
      ) : null}

      {configSystems.map((sys) => (
        <SystemTaskPollers
          key={sys.code}
          system={sys}
          checkTaskId={checkTaskIds[sys.code]}
          refreshTaskId={refreshTaskIds[sys.code]}
          onCheckDone={(outcome) => {
            setCheckTaskIds((prev) => {
              const next = { ...prev };
              delete next[sys.code];
              return next;
            });
            setCheckResults((prev) => ({
              ...prev,
              [sys.code]: outcome,
            }));
            void queryClient.invalidateQueries({ queryKey: systemKeys.adminList });
            if (outcome.kind === "result" && outcome.result.ok) {
              toast.showSuccess(t("systems.toastConnected", { system: sys.name }));
            }
          }}
          onRefreshDone={(code) => {
            setRefreshTaskIds((prev) => {
              const next = { ...prev };
              delete next[code];
              return next;
            });
            toast.showSuccess(t("systems.toastRefreshed", { system: sys.name }));
          }}
          onRefreshFailed={(code, failure) => {
            setRefreshTaskIds((prev) => {
              const next = { ...prev };
              delete next[code];
              return next;
            });
            setRefreshErrors((prev) => ({ ...prev, [code]: failure }));
          }}
        />
      ))}

      <Panel>
        <PanelHeader tools>
          <div className="fld c fld-filter">
            <SearchIcon />
            <input
              type="search"
              value={queryText}
              aria-label={t("systems.searchAria")}
              placeholder={t("systems.searchPlaceholder")}
              onChange={(e) => onQueryChange?.(e.target.value || undefined)}
            />
          </div>
          <span className="sp" />
        </PanelHeader>

        <PanelBody>
          {systemsQuery.isLoading ? (
            <SkeletonRows rows={3} />
          ) : systemsQuery.isError && !systemsQuery.data ? (
            <BlockErrorState
              description={getErrorDisplay(systemsQuery.error, locale).description}
              onRetry={() => void systemsQuery.refetch()}
            />
          ) : // Configuration systems stay usable when the panel systems cannot be read.
          panelSystemsQuery.isError && !panelSystemsQuery.data && configSystems.length === 0 ? (
            <BlockErrorState
              description={getErrorDisplay(panelSystemsQuery.error, locale).description}
              onRetry={() => void panelSystemsQuery.refetch()}
            />
          ) : rows.length === 0 ? (
            <EmptyState
              art="empty"
              title={t("systems.emptyTitle")}
              description={t("systems.emptyBody")}
            />
          ) : filteredSystems.length === 0 ? (
            <EmptyState
              art="search"
              title={t("kit.state.searchTitle")}
              description={t("kit.state.searchBody")}
              action={
                <Button variant="secondary" size="sm" onClick={() => onQueryChange?.(undefined)}>
                  {t("common.resetFilters")}
                </Button>
              }
            />
          ) : (
            <div className="tbl-scroll">
              <table className="tbl systems-table">
                <thead>
                  {table.getHeaderGroups().map((headerGroup) => (
                    <tr key={headerGroup.id}>
                      {headerGroup.headers.map((header) => (
                        <th
                          key={header.id}
                          className={
                            header.column.id === "actions"
                              ? "act col-fit"
                              : header.column.id === "ceiling"
                                ? "col-p-med"
                                : undefined
                          }
                        >
                          {header.isPlaceholder ? null : <table.FlexRender header={header} />}
                        </th>
                      ))}
                    </tr>
                  ))}
                </thead>
                <tbody>
                  {table.getCoreRowModel().rows.map((row) => (
                    <tr key={row.id}>
                      {row.getAllCells().map((cell) => {
                        const colId = cell.column.id;
                        const cls =
                          colId === "system"
                            ? "col-main"
                            : colId === "actions"
                              ? "act col-fit"
                              : colId === "ceiling"
                                ? "col-p-med"
                                : undefined;
                        const label =
                          colId === "ceiling"
                            ? t("systems.colCeiling")
                            : colId === "snapshot"
                              ? t("systems.colSnapshot")
                              : colId === "check"
                                ? t("systems.colCheck")
                                : undefined;
                        return (
                          <td key={cell.id} className={cls} data-label={label}>
                            <table.FlexRender cell={cell} />
                            {colId === "system" ? (
                              <TableMeta
                                med={[
                                  t("common.reconciliationMode", {
                                    mode: modeLabel(row.original.system.reconcileCeiling),
                                  }),
                                ]}
                              />
                            ) : null}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </PanelBody>

        {rows.length > 0 ? (
          <PanelFooter
            count={t("systems.footerCount", { count: filteredSystems.length })}
            note={t("systems.footerNote")}
          />
        ) : null}
      </Panel>
    </div>
  );
}
