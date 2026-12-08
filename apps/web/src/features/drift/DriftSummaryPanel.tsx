import type { ConnectorErrorReason, ReconcileSummaryResponse } from "@dopusk/contract";
import { formatDateTime, selectPlural } from "@dopusk/i18n";
import {
  Banner,
  Panel,
  PanelBody,
  PanelFooter,
  PanelHeader,
  SkeletonRows,
  StatusBadge,
  SystemMark,
  Tag,
} from "@dopusk/ui";
import type { CSSProperties } from "react";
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
            <div className="drift-sys-grid">
              {systems.map((sys) => {
                const effectiveCeiling = getEffectiveSystemCeiling(sys.ceiling, globalCeiling);
                const openText =
                  sys.openDriftCount === 0
                    ? t("drift.systems.noDrift")
                    : selectPlural(sys.openDriftCount, locale, {
                        one: t("drift.systems.openOne", { count: sys.openDriftCount }),
                        few: t("drift.systems.openFew", { count: sys.openDriftCount }),
                        other: t("drift.systems.openOther", { count: sys.openDriftCount }),
                      });

                const modeBadge =
                  effectiveCeiling === "off"
                    ? { label: t("drift.systems.badgeOff"), tone: "default" as const }
                    : effectiveCeiling === "observe"
                      ? { label: t("drift.systems.badgeObserve"), tone: "warn" as const }
                      : { label: t("drift.systems.badgeEnforce"), tone: "now" as const };

                const lastRunTime = sys.lastRun
                  ? formatDateTime(sys.lastRun.finishedAt ?? sys.lastRun.startedAt, locale)
                  : null;

                let barWidthPct = 0;
                let barTone = "";
                if (sys.lastRun?.status === "failed") {
                  barWidthPct = 100;
                  barTone = "err";
                } else if (sys.lastRun?.status === "running") {
                  barWidthPct = 60;
                  barTone = "now";
                } else if (effectiveCeiling !== "off" && sys.lastRun) {
                  if (sys.openDriftCount > 0) {
                    const total = Math.max(sys.lastRun.entitlementsChecked, sys.openDriftCount);
                    barWidthPct = Math.min(
                      100,
                      Math.max(20, Math.round((sys.openDriftCount / total) * 100)),
                    );
                    barTone = "warn";
                  } else {
                    barWidthPct = 100;
                  }
                }

                return (
                  <article key={sys.system.code} className="drift-sys-card">
                    <div className="drift-sys-head">
                      <SystemMark
                        name={sys.system.name}
                        code={sys.system.code}
                        mark={sys.system.mark}
                        iconAt={sys.system.iconAt}
                        size={32}
                      />
                      <span className="b cut drift-sys-title" title={sys.system.name}>
                        {sys.system.name}
                      </span>
                      <Tag tone={modeBadge.tone}>{modeBadge.label}</Tag>
                    </div>

                    <div className="drift-sys-badges">
                      <Tag tone={sys.openDriftCount > 0 ? "warn" : "default"}>{openText}</Tag>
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

                    <div className="drift-sys-run">
                      <div className="drift-sys-bar" aria-hidden="true">
                        <span
                          className={
                            barTone ? `drift-sys-bar-fill ${barTone}` : "drift-sys-bar-fill"
                          }
                          style={{ "--drift-bar-width": `${barWidthPct}%` } as CSSProperties}
                        />
                      </div>
                      <span className="sm mu">
                        {lastRunTime
                          ? t("drift.systems.lastRun", { time: lastRunTime })
                          : t("drift.systems.noRuns")}
                      </span>
                    </div>

                    <SnapshotData
                      snapshotAt={toIsoStringOrNull(sys.snapshotAt)}
                      snapshotMissing={sys.snapshotMissing}
                      isRefreshing={Boolean(refreshTaskIds[sys.system.code])}
                      errorCode={refreshErrors[sys.system.code] ?? null}
                      onRefresh={() => onRefreshSnapshot(sys.system.code)}
                    />
                  </article>
                );
              })}
            </div>
          )}
        </PanelBody>
        {systems.length > 0 ? <PanelFooter note={t("drift.systems.footerNote")} /> : null}
      </Panel>
    </div>
  );
}
