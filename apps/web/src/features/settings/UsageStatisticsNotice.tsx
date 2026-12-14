import { formatDateTime } from "@dopusk/i18n";
import { Banner, Button, ConfirmDialog, XIcon } from "@dopusk/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  adminSettingsQueryOptions,
  settingsKeys,
  updateAdminSettingsMutationOptions,
} from "../../services";
import { UsageReportDrawer } from "./UsageStatisticsPanel";

function wasDismissed(key: string): boolean {
  try {
    return window.localStorage.getItem(key) === "dismissed";
  } catch {
    return false;
  }
}

export function UsageStatisticsNotice() {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();
  const settings = useQuery(adminSettingsQueryOptions());
  const update = useMutation(updateAdminSettingsMutationOptions());
  const [dismissed, setDismissed] = useState<string>();
  const [dialog, setDialog] = useState<"report" | "disable" | null>(null);

  const data = settings.data;
  const telemetry = data?.telemetry;
  const firstSendOn = telemetry?.status === "notice" ? telemetry.firstSendOn : undefined;
  useEffect(() => {
    if (!firstSendOn) return;
    const timer = window.setTimeout(
      () => void queryClient.invalidateQueries({ queryKey: settingsKeys.admin }),
      Math.max(0, Date.parse(firstSendOn) - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [firstSendOn, queryClient]);

  if (data && telemetry?.reason === "unanswered" && data.settings.telemetry.enabled === null) {
    const choose = (enabled: boolean) =>
      update.mutate(
        { revision: data.revision, settings: { telemetry: { enabled } } },
        {
          onSuccess: () => void queryClient.invalidateQueries({ queryKey: settingsKeys.admin }),
          onError: () => void settings.refetch(),
        },
      );
    return (
      <>
        <Banner
          tone="warn"
          action={
            <div className="acts">
              <Button variant="tertiary" size="sm" onClick={() => setDialog("report")}>
                {t("settings.telemetry.preview")}
              </Button>
              <Button
                variant="tertiary"
                size="sm"
                disabled={update.isPending}
                onClick={() => choose(true)}
              >
                {t("settings.telemetry.send")}
              </Button>
              <Button
                variant="tertiary"
                size="sm"
                disabled={update.isPending}
                onClick={() => choose(false)}
              >
                {t("settings.telemetry.dontSend")}
              </Button>
            </div>
          }
        >
          <div className="col gap-ui-4">
            <span>{t("settings.telemetry.ask")}</span>
            {update.error ? <span>{getErrorDisplay(update.error, locale).description}</span> : null}
          </div>
        </Banner>
        <UsageReportDrawer
          open={dialog === "report"}
          onClose={() => setDialog(null)}
          payload={telemetry.preview}
          sampleId={telemetry.previewUsesSampleId}
        />
      </>
    );
  }

  if (!data || telemetry?.status !== "notice" || !telemetry.firstSendOn) return null;
  if (!data.settings.telemetry.enabled) return null;
  const dismissKey = `dopusk.usageNotice.${telemetry.preview.installationId}`;
  if (dismissed === dismissKey || wasDismissed(dismissKey)) {
    return null;
  }

  return (
    <>
      <Banner
        tone="warn"
        action={
          <div className="acts">
            <Button variant="tertiary" size="sm" onClick={() => setDialog("report")}>
              {t("settings.telemetry.preview")}
            </Button>
            <Button variant="tertiary" size="sm" onClick={() => setDialog("disable")}>
              {t("settings.telemetry.turnOff")}
            </Button>
            <Button
              variant="tertiary"
              size="sm"
              iconOnly
              aria-label={t("settings.telemetry.dismiss")}
              onClick={() => {
                setDismissed(dismissKey);
                try {
                  window.localStorage.setItem(dismissKey, "dismissed");
                } catch {
                  // Keep the notice dismissed for this session when storage is unavailable.
                }
              }}
            >
              <XIcon />
            </Button>
          </div>
        }
      >
        {t("settings.telemetry.notice", { date: formatDateTime(telemetry.firstSendOn, locale) })}
      </Banner>
      <UsageReportDrawer
        open={dialog === "report"}
        onClose={() => setDialog(null)}
        payload={telemetry.preview}
        date={telemetry.firstSendOn}
      />
      <ConfirmDialog
        open={dialog === "disable"}
        onOpenChange={(open) => {
          if (!open) {
            setDialog(null);
            update.reset();
          }
        }}
        title={t("settings.telemetry.turnOff")}
        description={t("settings.telemetry.turnOffDescription")}
        confirmLabel={t("settings.telemetry.turnOff")}
        cancelLabel={t("common.back")}
        busy={update.isPending}
        busyLabel={t("common.sending")}
        error={update.error ? getErrorDisplay(update.error, locale).description : undefined}
        onConfirm={() => {
          update.mutate(
            { revision: data.revision, settings: { telemetry: { enabled: false } } },
            {
              onSuccess: async () => {
                await queryClient.invalidateQueries({ queryKey: settingsKeys.admin });
                setDialog(null);
              },
              onError: () => void settings.refetch(),
            },
          );
        }}
      />
    </>
  );
}
