import type { BundleGrant, EffectiveSettingsResponse } from "@dopusk/contract";
import { formatUnitDays, formatUtcDate } from "@dopusk/i18n";
import { Button, DateField, FormDialog, PillGroup, TextAreaField, useToast } from "@dopusk/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  bundleKeys,
  catalogBundleDetailQueryOptions,
  extendBundleGrantMutationOptions,
  grantKeys,
  requestKeys,
} from "../../services";
import {
  addDaysLocal,
  dateStrToApiIso,
  diffDaysFromToday,
  getMaxDateStr,
  getTomorrowDateStr,
  isItemPerpetual,
  toLocalIsoDate,
} from "../catalog/draftStore";

export interface BundleExtendDialogProps {
  bundleGrant: BundleGrant | null;
  effectiveSettings?: EffectiveSettingsResponse;
  onClose: () => void;
}

export function BundleExtendDialog({
  bundleGrant,
  effectiveSettings,
  onClose,
}: BundleExtendDialogProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const extendMutation = useMutation(extendBundleGrantMutationOptions());

  const detailQuery = useQuery({
    ...catalogBundleDetailQueryOptions(bundleGrant?.bundle.id ?? 0),
    enabled: Boolean(bundleGrant),
  });

  const term = detailQuery.data?.term;
  const perpetual = term ? isItemPerpetual(term) : false;
  const maxDays = term?.maxDays ?? effectiveSettings?.terms.standard.maxDays;
  const defaultDays = term?.defaultDays ?? effectiveSettings?.terms.standard.defaultDays ?? 90;

  const [durationMode, setDurationMode] = useState<"days" | "date">("days");
  const [durationDays, setDurationDays] = useState<number>(defaultDays);
  const [requestedUntilDate, setRequestedUntilDate] = useState<string>("");
  const [justification, setJustification] = useState("");
  const [dateError, setDateError] = useState<string | null>(null);
  const [justificationError, setJustificationError] = useState<string | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);

  const bundleGrantId = bundleGrant?.id;
  const durationTouchedRef = useRef(false);

  useEffect(() => {
    if (bundleGrantId === undefined) return;
    durationTouchedRef.current = false;
    setDurationMode("days");
    setRequestedUntilDate("");
    setJustification("");
    setDateError(null);
    setJustificationError(null);
    setServerError(null);
  }, [bundleGrantId]);

  useEffect(() => {
    if (bundleGrantId === undefined || durationTouchedRef.current) return;
    setDurationDays(defaultDays);
  }, [bundleGrantId, defaultDays]);

  const tomorrowStr = getTomorrowDateStr();
  const maxDateStr = getMaxDateStr(maxDays);

  const pillOptions = useMemo(() => {
    if (perpetual) return [];
    const candidates = new Set<number>();
    if (maxDays === undefined || maxDays > 30) candidates.add(30);
    if (maxDays === undefined || maxDays > 90) candidates.add(90);
    if (maxDays === undefined || defaultDays <= maxDays) candidates.add(defaultDays);
    const sorted = [...candidates]
      .filter((d) => maxDays === undefined || d !== maxDays)
      .sort((a, b) => a - b);
    const opts = sorted.map((d) => ({ value: `days:${d}`, label: formatUnitDays(d, locale) }));
    if (maxDays !== undefined) {
      opts.push({
        value: `days:${maxDays}`,
        label: t("requestForm.pillMax", { days: formatUnitDays(maxDays, locale) }),
      });
    }
    opts.push({ value: "date", label: t("requestForm.pillUntilDate") });
    return opts;
  }, [perpetual, maxDays, defaultDays, locale, t]);

  if (!bundleGrant) return null;

  const activePillValue = durationMode === "date" ? "date" : `days:${durationDays}`;
  const previewDateStr =
    perpetual || durationMode === "date"
      ? requestedUntilDate
      : toLocalIsoDate(addDaysLocal(new Date(), durationDays));
  const previewDateLabel = previewDateStr
    ? formatUtcDate(previewDateStr, locale, "long")
    : undefined;
  const justificationAlways = Boolean(effectiveSettings?.justificationRequired.standard);

  const handleSubmit = () => {
    setServerError(null);
    let invalid = false;

    if (!perpetual && durationMode === "date") {
      const trimmed = requestedUntilDate.trim();
      const diff = trimmed ? diffDaysFromToday(trimmed) : null;
      if (!trimmed) {
        setDateError(t("myAccess.extend.errorInvalidDate"));
        invalid = true;
      } else if (diff === null || diff < 1) {
        setDateError(t("requestForm.errDateMin"));
        invalid = true;
      } else if (maxDays !== undefined && diff > maxDays) {
        setDateError(
          t("myAccess.extend.errorBeyondMax", {
            date: maxDateStr
              ? formatUtcDate(maxDateStr, locale, "long")
              : formatUnitDays(maxDays, locale),
          }),
        );
        invalid = true;
      } else {
        setDateError(null);
      }
    } else if (!perpetual && maxDays !== undefined && durationDays > maxDays) {
      setDateError(
        t("requestForm.errDurationExceedsMax", { days: formatUnitDays(maxDays, locale) }),
      );
      invalid = true;
    } else {
      setDateError(null);
    }

    const trimmedJustification = justification.trim();
    if (
      (justificationAlways && trimmedJustification.length < 10) ||
      (trimmedJustification.length > 0 && trimmedJustification.length < 10)
    ) {
      setJustificationError(t("myAccess.extend.justificationError"));
      invalid = true;
    } else {
      setJustificationError(null);
    }

    if (invalid) return;

    const requestedUntil = perpetual
      ? undefined
      : durationMode === "date"
        ? dateStrToApiIso(requestedUntilDate)
        : dateStrToApiIso(toLocalIsoDate(addDaysLocal(new Date(), durationDays)));

    extendMutation.mutate(
      {
        id: bundleGrant.id,
        body: {
          ...(perpetual ? { perpetual: true } : { requestedUntil }),
          ...(trimmedJustification ? { justification: trimmedJustification } : {}),
        },
      },
      {
        onSuccess: (detail) => {
          void Promise.all([
            queryClient.invalidateQueries({ queryKey: bundleKeys.all }),
            queryClient.invalidateQueries({ queryKey: grantKeys.all }),
            queryClient.invalidateQueries({ queryKey: requestKeys.all }),
          ]);
          onClose();
          toast.showSuccess(t("myAccess.bundles.extendToast"));
          void navigate({ to: "/requests/$id", params: { id: String(detail.id) } });
        },
        onError: (err) => {
          setServerError(getErrorDisplay(err, locale).description);
        },
      },
    );
  };

  return (
    <FormDialog
      open={Boolean(bundleGrant)}
      onOpenChange={(next) => {
        if (!next && !extendMutation.isPending) onClose();
      }}
      title={t("myAccess.bundles.extendTitle", { name: bundleGrant.bundle.name })}
      description={t("myAccess.bundles.extendDesc")}
    >
      <form
        className="col gap-ui-16"
        onSubmit={(e) => {
          e.preventDefault();
          handleSubmit();
        }}
      >
        {serverError ? (
          <p className="hint err-tx" role="alert">
            {serverError}
          </p>
        ) : null}

        {!perpetual ? (
          <div className="col gap-ui-8">
            <span className="lab">{t("myAccess.extend.durationLabel")}</span>
            <PillGroup
              label={t("myAccess.extend.durationLabel")}
              value={activePillValue}
              onValueChange={(next) => {
                durationTouchedRef.current = true;
                setDateError(null);
                if (next === "date") {
                  setDurationMode("date");
                  if (!requestedUntilDate) {
                    setRequestedUntilDate(toLocalIsoDate(addDaysLocal(new Date(), durationDays)));
                  }
                } else {
                  const days = Number(next.replace("days:", ""));
                  setDurationMode("days");
                  setDurationDays(Number.isFinite(days) ? days : defaultDays);
                }
              }}
              options={pillOptions}
            />
            {durationMode === "date" ? (
              <DateField
                id="bundle-extend-until"
                label={t("myAccess.extend.untilDateAria")}
                min={tomorrowStr}
                max={maxDateStr}
                value={requestedUntilDate}
                error={dateError ?? undefined}
                onChange={(e) => {
                  durationTouchedRef.current = true;
                  setRequestedUntilDate(e.target.value);
                  setDateError(null);
                }}
                hint={
                  maxDateStr && maxDays !== undefined
                    ? t("myAccess.extend.maxHint", {
                        date: formatUtcDate(maxDateStr, locale, "long"),
                        days: formatUnitDays(maxDays, locale),
                      })
                    : undefined
                }
              />
            ) : previewDateLabel ? (
              <p className="hint">
                {t("myAccess.extend.newExpiryHint", { date: previewDateLabel })}
              </p>
            ) : null}
          </div>
        ) : null}

        <TextAreaField
          id="bundle-extend-justification"
          label={t("myAccess.extend.justificationLabel")}
          hint={
            justificationAlways
              ? t("myAccess.extend.justificationRequiredStandard")
              : t("myAccess.extend.justificationOptional")
          }
          placeholder={t("myAccess.extend.justificationPlaceholder")}
          value={justification}
          error={justificationError ?? undefined}
          onChange={(e) => {
            setJustification(e.target.value);
            if (justificationError) setJustificationError(null);
          }}
          rows={3}
        />

        <div className="dialog-actions">
          <Button
            type="button"
            variant="secondary"
            size="md"
            disabled={extendMutation.isPending}
            onClick={onClose}
          >
            {t("common.cancel")}
          </Button>
          <Button
            type="submit"
            variant="primary"
            size="md"
            busy={extendMutation.isPending}
            busyLabel={t("common.sending")}
          >
            {t("myAccess.bundles.extendConfirm")}
          </Button>
        </div>
      </form>
    </FormDialog>
  );
}
