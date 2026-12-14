import {
  type TelemetryStatus,
  type UsageRange,
  type UsageReport,
  usageConnectorSchema,
  usageReportSchema,
} from "@dopusk/contract";
import { formatDateTime, formatNumber, type Locale } from "@dopusk/i18n";
import {
  Button,
  Panel,
  PanelBody,
  PanelHeader,
  RadioGroup,
  SettingRow,
  SidePanel,
} from "@dopusk/ui";
import { useState } from "react";
import { useI18n } from "../../lib/i18n";

interface UsageStatisticsPanelProps {
  telemetry: TelemetryStatus;
  enabled: boolean | null;
  modified: boolean;
  onChange: (enabled: boolean) => void;
  controlId?: string;
  error?: string;
}

type TelemetryChoice = "send" | "dontSend" | "unanswered";

export function telemetryChoiceKey(enabled: boolean | null) {
  if (enabled === null) return "settings.telemetry.unanswered";
  return enabled ? "settings.telemetry.on" : "settings.telemetry.off";
}

export function isTelemetryLocked(telemetry: TelemetryStatus): boolean {
  return telemetry.reason === "stand" || telemetry.reason === "config";
}

interface UsageReportDrawerProps {
  open: boolean;
  onClose: () => void;
  payload: UsageReport | string;
  date?: string;
  last?: boolean;
  sampleId?: boolean;
}

function parsePayload(payload: string): unknown {
  try {
    return JSON.parse(payload);
  } catch {
    return undefined;
  }
}

function formatRange(range: UsageRange, locale: Locale): string {
  if (range === "5001+") return `${formatNumber(5001, locale)}+`;
  return range
    .split("-")
    .map((bound) => formatNumber(Number(bound), locale))
    .join("–");
}

export function UsageReportDrawer({
  open,
  onClose,
  payload,
  date,
  last,
  sampleId,
}: UsageReportDrawerProps) {
  const { t, locale } = useI18n();
  const raw = typeof payload === "string" ? parsePayload(payload) : payload;
  const parsed = usageReportSchema.safeParse(raw);
  const report = parsed.data;
  const json = raw === undefined ? String(payload) : JSON.stringify(raw, null, 2);
  const connectors = usageConnectorSchema.options.flatMap((connector) => {
    const range = report?.connectors[connector];
    return range === undefined
      ? []
      : [[t(`settings.telemetry.report.connector.${connector}`), formatRange(range, locale)]];
  });
  const rows = report
    ? [
        [t("settings.telemetry.report.schema"), formatNumber(report.schema, locale)],
        [t("settings.telemetry.report.installationId"), report.installationId],
        [
          t("settings.telemetry.report.version"),
          report.version ?? t("settings.telemetry.report.unknownVersion"),
        ],
        [
          t("settings.telemetry.report.deployment"),
          t(`settings.telemetry.report.deployment.${report.deployment}`),
        ],
        [t("settings.telemetry.report.people"), formatRange(report.size.people, locale)],
        [t("settings.telemetry.report.systems"), formatRange(report.size.systems, locale)],
        [
          t("settings.telemetry.report.catalogItems"),
          formatRange(report.size.catalogItems, locale),
        ],
        [
          t("settings.telemetry.report.activeGrants"),
          formatRange(report.size.activeGrants, locale),
        ],
        ...(connectors.length > 0
          ? connectors
          : [
              [
                t("settings.telemetry.report.connectors"),
                t("settings.telemetry.report.noConnectors"),
              ],
            ]),
        [t("settings.telemetry.report.off"), formatRange(report.reconcile.off, locale)],
        [t("settings.telemetry.report.observe"), formatRange(report.reconcile.observe, locale)],
        [t("settings.telemetry.report.enforce"), formatRange(report.reconcile.enforce, locale)],
      ]
    : [];
  if (date) {
    rows.push([
      t(last ? "settings.telemetry.report.lastDate" : "settings.telemetry.report.firstDate"),
      formatDateTime(date, locale),
    ]);
  }

  return (
    <SidePanel
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={t(last ? "settings.telemetry.lastReport" : "settings.telemetry.preview")}
      closeLabel={t("common.close")}
    >
      <div className="col gap-ui-16 min-w-0">
        {sampleId ? <p className="sm mu m-0">{t("settings.telemetry.sampleId")}</p> : null}
        {rows.length > 0 ? (
          <dl className="dl wrap-anywhere">
            {rows.map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
        ) : null}
        <section className="col gap-ui-8">
          <h3 className="h3">{t("settings.telemetry.report.json")}</h3>
          <pre className="sunk mono13 m-0 p-ui-12 whitespace-pre-wrap wrap-anywhere">{json}</pre>
        </section>
      </div>
    </SidePanel>
  );
}

export function UsageStatisticsPanel({
  telemetry,
  enabled,
  modified,
  onChange,
  controlId,
  error,
}: UsageStatisticsPanelProps) {
  const { t, locale } = useI18n();
  const [report, setReport] = useState<"preview" | "last" | null>(null);
  const locked = isTelemetryLocked(telemetry);
  const choice: TelemetryChoice = enabled === null ? "unanswered" : enabled ? "send" : "dontSend";
  const title = t("settings.telemetry.title");
  const lastOutcome = telemetry.lastOutcome;
  const lastAttemptOn = telemetry.lastAttemptOn;

  return (
    <Panel>
      <PanelHeader title={title} />
      <PanelBody pad>
        <SettingRow
          label={title}
          description={t("settings.telemetry.description")}
          modified={modified}
          error={error}
        >
          {locked ? (
            <span className="sm mu">{t("settings.telemetry.off")}</span>
          ) : (
            <div id={controlId}>
              <RadioGroup<TelemetryChoice>
                label={title}
                value={choice}
                onValueChange={(next) => onChange(next === "send")}
                options={[
                  { value: "send", label: t("settings.telemetry.send") },
                  { value: "dontSend", label: t("settings.telemetry.dontSend") },
                ]}
              />
            </div>
          )}
        </SettingRow>
        <div className="col gap-ui-8 wrap-anywhere">
          {locked ? (
            <p className="sm mu m-0">
              {t(
                telemetry.reason === "stand"
                  ? "settings.telemetry.stand"
                  : "settings.telemetry.config",
              )}
            </p>
          ) : null}
          <p className="sm mu m-0">
            {t("settings.telemetry.receiver", { url: telemetry.receiver })}
          </p>
          {telemetry.status === "notice" && telemetry.firstSendOn ? (
            <p className="sm mu m-0">
              {t("settings.telemetry.first", {
                date: formatDateTime(telemetry.firstSendOn, locale),
              })}
            </p>
          ) : null}
          {lastOutcome && lastAttemptOn ? (
            <p className="sm mu m-0">
              {t("settings.telemetry.lastAttempt", {
                date: formatDateTime(lastAttemptOn, locale),
                outcome: t(`settings.telemetry.outcome.${lastOutcome}`),
              })}
            </p>
          ) : null}
          <div className="acts">
            <Button type="button" variant="tertiary" size="sm" onClick={() => setReport("preview")}>
              {t("settings.telemetry.preview")}
            </Button>
            {telemetry.lastPayload ? (
              <Button type="button" variant="tertiary" size="sm" onClick={() => setReport("last")}>
                {t("settings.telemetry.lastReport")}
              </Button>
            ) : null}
          </div>
        </div>
      </PanelBody>

      <UsageReportDrawer
        open={report !== null}
        onClose={() => setReport(null)}
        last={report === "last"}
        sampleId={report === "preview" && telemetry.previewUsesSampleId}
        payload={report === "last" ? (telemetry.lastPayload ?? "") : telemetry.preview}
        date={report === "last" ? telemetry.lastAttemptOn : telemetry.firstSendOn}
      />
    </Panel>
  );
}
