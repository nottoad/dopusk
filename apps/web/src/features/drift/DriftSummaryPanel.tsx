import type { ConnectorErrorReason, ReconcileSummaryResponse } from "@dopusk/contract";
import { formatDateTime, selectPlural } from "@dopusk/i18n";
import {
  Banner,
  Panel,
  PanelBody,
  PanelHeader,
  SkeletonRows,
  StatusBadge,
  SystemMark,
  Tag,
} from "@dopusk/ui";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import { BlockErrorState } from "../shell/StateScreens";
import { SnapshotData } from "../snapshot/SnapshotData";
import { getEffectiveSystemCeiling, toIsoStringOrNull } from "./driftHelpers";

export interface DriftSummaryPanelProps {
  summary: ReconcileSummaryResponse | undefined;
  isLoading: boolean;
  isError: boolean;
  error: unknown;
  onRetry: () => void;
  refreshTaskIds: Readonly<Record<string, number>>;
  refreshErrors: Readonly<Record<string, ConnectorErrorReason | null>>;
  onRefreshSnapshot: (systemCode: string) => void;
}

export function DriftSummaryPanel({
  summary,
  isLoading,
  isError,
  error,
  onRetry,
  refreshTaskIds,
  refreshErrors,
  onRefreshSnapshot,
}: DriftSummaryPanelProps) {
  const { t, locale } = useI18n();
  const globalCeiling = summary?.globalCeiling;
  const systems = summary?.systems ?? [];
  const defaultRoleWarnings = systems.filter(
    (sys) => sys.defaultRoleCatalogRoles && sys.defaultRoleCatalogRoles.length > 0,
  );

  return (
    <div>
      {defaultRoleWarnings.map((sys) => (
        <Banner key={sys.system.code} tone="warn">
          {t("drift.systems.defaultRoleCatalogWarning", {
            system: sys.system.name,
            roles: (sys.defaultRoleCatalogRoles ?? []).join(", "),
          })}
        </Banner>
      ))}
      <Panel>
        <PanelHeader title={t("drift.systems.title")} subtitle={t("drift.systems.subtitle")} />
        <PanelBody>
          {isLoading ? (
            <SkeletonRows rows={2} />
          ) : isError && !summary ? (
            <BlockErrorState
              title={t("drift.systems.errorTitle")}
              description={getErrorDisplay(error, locale).description}
              onRetry={onRetry}
            />
          ) : systems.length === 0 ? (
            <div className="panel-b pad">
              <p className="sm mu">{t("drift.systems.empty")}</p>
            </div>
          ) : (
            systems.map((sys) => {
              const effectiveCeiling = getEffectiveSystemCeiling(sys.ceiling, globalCeiling);
              const openText =
                sys.openDriftCount === 0
                  ? t("drift.systems.noDrift")
                  : selectPlural(sys.openDriftCount, locale, {
                      one: t("drift.systems.openOne", { count: sys.openDriftCount }),
                      few: t("drift.systems.openFew", { count: sys.openDriftCount }),
                      other: t("drift.systems.openOther", { count: sys.openDriftCount }),
                    });

              const ceilingLine =
                effectiveCeiling === "off"
                  ? t("drift.systems.ceilingOff")
                  : sys.ceiling === "observe"
                    ? t("drift.systems.ceilingObserve", { system: sys.system.name })
                    : effectiveCeiling === "observe"
                      ? t("drift.systems.modeObserve")
                      : t("drift.systems.modeEnforce");

              const lastRunTime = sys.lastRun
                ? formatDateTime(sys.lastRun.finishedAt ?? sys.lastRun.startedAt, locale)
                : null;

              return (
                <div key={sys.system.code} className="li justify-between flex-wrap gap-ui-12">
                  <div className="row gap-ui-12 min-w-0 flex-auto">
                    <SystemMark
                      name={sys.system.name}
                      code={sys.system.code}
                      mark={sys.system.mark}
                      iconAt={sys.system.iconAt}
                      size={32}
                    />
                    <div className="col min-w-0 gap-ui-4">
                      <div className="row gap-ui-8 flex-wrap">
                        <span className="b">{sys.system.name}</span>
                        {sys.openDriftCount > 0 ? (
                          <Tag tone="warn">{openText}</Tag>
                        ) : (
                          <span className="sm mu">{openText}</span>
                        )}
                        {sys.lastRun?.status === "failed" ? (
                          <StatusBadge
                            tone="err"
                            shape="cross"
                            label={t("drift.systems.runFailed")}
                          />
                        ) : sys.lastRun?.status === "running" ? (
                          <StatusBadge
                            tone="now"
                            shape="progress"
                            label={t("drift.systems.runRunning")}
                          />
                        ) : null}
                      </div>
                      <span className="sm mu">{ceilingLine}</span>
                      {sys.ceiling === "observe" && effectiveCeiling === "observe" ? (
                        <span className="sm mu">{t("drift.systems.modeObserve")}</span>
                      ) : null}
                      {lastRunTime ? (
                        <span className="sm mu">
                          {t("drift.systems.lastRun", { time: lastRunTime })}
                        </span>
                      ) : (
                        <span className="sm mu">{t("drift.systems.noRuns")}</span>
                      )}
                    </div>
                  </div>

                  <SnapshotData
                    snapshotAt={toIsoStringOrNull(sys.snapshotAt)}
                    snapshotMissing={sys.snapshotMissing}
                    isRefreshing={Boolean(refreshTaskIds[sys.system.code])}
                    errorCode={refreshErrors[sys.system.code] ?? null}
                    onRefresh={() => onRefreshSnapshot(sys.system.code)}
                  />
                </div>
              );
            })
          )}
        </PanelBody>
      </Panel>
    </div>
  );
}
