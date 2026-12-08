import type { EffectiveSettingsResponse, MyGrant } from "@dopusk/contract";
import { formatRelativeTime, formatUnitDays, formatUtcDate, selectPlural } from "@dopusk/i18n";
import { Button, DateField, FormDialog, PillGroup, TextField, useToast } from "@dopusk/ui";
import { useForm } from "@tanstack/react-form";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  catalogDetailQueryOptions,
  extendGrantMutationOptions,
  grantKeys,
  requestKeys,
} from "../../services";
import { resolveApproverPreview } from "../catalog/owners";
import {
  computeDaysLeft,
  type DurationPresetOption,
  dateStringToEndOfDayIso,
  formatPresetDaysLabel,
  parseDateStringUtcMs,
  resolveExtensionBounds,
} from "./grantDates";

export interface ExtendGrantDialogProps {
  open: boolean;
  grants: readonly MyGrant[];
  serverTimeMs: number;
  currentUserId?: number;
  effectiveSettings?: EffectiveSettingsResponse;
  onOpenChange: (open: boolean) => void;
}

export function ExtendGrantDialog({
  open,
  grants,
  serverTimeMs,
  currentUserId,
  effectiveSettings,
  onOpenChange,
}: ExtendGrantDialogProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const extendMutation = useMutation(extendGrantMutationOptions());

  const isBatch = grants.length > 1;
  const primaryGrant = grants[0];

  const bounds = useMemo(
    () => resolveExtensionBounds(grants, serverTimeMs, effectiveSettings),
    [grants, serverTimeMs, effectiveSettings],
  );

  const justificationRequired = useMemo(
    () =>
      grants.some(
        (g) =>
          effectiveSettings?.justificationRequired[g.entitlement.approvalClass] ??
          g.entitlement.approvalClass === "privileged",
      ),
    [grants, effectiveSettings],
  );

  const hasPrivileged = useMemo(
    () => grants.some((g) => g.entitlement.approvalClass === "privileged"),
    [grants],
  );

  const catalogQuery = useQuery({
    ...catalogDetailQueryOptions(primaryGrant?.entitlement.id ?? 0),
    enabled: open && !isBatch && Boolean(primaryGrant),
  });

  const [activePreset, setActivePreset] = useState<DurationPresetOption["id"]>(
    bounds.defaultPreset,
  );
  const [serverError, setServerError] = useState<string | null>(null);
  const [remainingIds, setRemainingIds] = useState<readonly number[]>([]);
  const [submitting, setSubmitting] = useState(false);

  const targetGrants = useMemo(() => {
    if (!isBatch || remainingIds.length === 0) return grants;
    const set = new Set(remainingIds);
    return grants.filter((g) => set.has(g.id));
  }, [grants, isBatch, remainingIds]);

  const formSchema = useMemo(
    () =>
      z.object({
        untilDate: z
          .string()
          .refine((val) => parseDateStringUtcMs(val) !== null, {
            message: t("myAccess.extend.errorInvalidDate"),
          })
          .refine((val) => val >= bounds.minDateStr, {
            message: t("myAccess.extend.errorTooEarly"),
          })
          .refine((val) => val <= bounds.maxDateStr, {
            message: t("myAccess.extend.errorBeyondMax", {
              date: formatUtcDate(bounds.maxDateStr, locale, "long"),
            }),
          }),
        justification: z.string().refine(
          (val) => {
            if (!justificationRequired) return true;
            return val.trim().length >= 10;
          },
          {
            message: t("myAccess.extend.justificationError"),
          },
        ),
      }),
    [bounds.maxDateStr, bounds.minDateStr, justificationRequired, locale, t],
  );

  const form = useForm({
    defaultValues: {
      untilDate: bounds.defaultDateStr,
      justification: "",
    },
    validators: {
      onSubmit: ({ value }) => {
        const parsed = formSchema.safeParse(value);
        if (parsed.success) return undefined;
        const fieldMap: Partial<Record<"untilDate" | "justification", string>> = {};
        for (const issue of parsed.error.issues) {
          const path = issue.path[0];
          if ((path === "untilDate" || path === "justification") && !fieldMap[path]) {
            fieldMap[path] = issue.message;
          }
        }
        return { fields: fieldMap };
      },
    },
    onSubmit: async ({ value }) => {
      if (targetGrants.length === 0) return;
      setServerError(null);
      setSubmitting(true);

      const requestedUntil = dateStringToEndOfDayIso(value.untilDate);
      const trimmedJust = value.justification.trim();
      const body = {
        requestedUntil,
        ...(trimmedJust.length > 0 ? { justification: trimmedJust } : {}),
      };

      try {
        if (!isBatch && targetGrants[0]) {
          const req = await extendMutation.mutateAsync({ id: targetGrants[0].id, body });
          await queryClient.invalidateQueries({ queryKey: grantKeys.all });
          await queryClient.invalidateQueries({ queryKey: requestKeys.all });
          onOpenChange(false);
          toast.showSuccess(t("myAccess.extend.toastSent"), {
            label: t("common.open"),
            onClick: () => {
              void navigate({ to: `/requests/${req.id}` as "/" });
            },
          });
          return;
        }

        let sentCount = 0;
        const failedIds: number[] = [];
        let lastErr: unknown = null;

        for (const grant of targetGrants) {
          try {
            await extendMutation.mutateAsync({ id: grant.id, body });
            sentCount += 1;
          } catch (err) {
            failedIds.push(grant.id);
            lastErr = err;
          }
        }

        if (sentCount > 0) {
          await queryClient.invalidateQueries({ queryKey: grantKeys.all });
          await queryClient.invalidateQueries({ queryKey: requestKeys.all });
        }

        if (failedIds.length === 0) {
          onOpenChange(false);
          toast.showSuccess(
            t("myAccess.extend.toastBatchSent", {
              sent: sentCount,
              total: targetGrants.length,
            }),
          );
        } else {
          setRemainingIds(failedIds);
          const display = getErrorDisplay(lastErr, locale).description;
          setServerError(
            t("myAccess.extend.batchPartialError", {
              sent: sentCount,
              total: targetGrants.length,
              error: display,
            }),
          );
        }
      } catch (err) {
        setServerError(getErrorDisplay(err, locale).description);
      } finally {
        setSubmitting(false);
      }
    },
  });

  const grantIdsKey = grants.map((g) => g.id).join(",");
  const wasOpenRef = useRef(false);
  const prevGrantIdsKeyRef = useRef(grantIdsKey);

  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    const grantsChanged = open && grantIdsKey !== prevGrantIdsKeyRef.current;
    wasOpenRef.current = open;
    prevGrantIdsKeyRef.current = grantIdsKey;

    if (!justOpened && !grantsChanged) return;
    form.reset({
      untilDate: bounds.defaultDateStr,
      justification: "",
    });
    setActivePreset(bounds.defaultPreset);
    setServerError(null);
    setRemainingIds([]);
  }, [open, grantIdsKey, bounds.defaultDateStr, bounds.defaultPreset, form]);

  if (!primaryGrant) {
    return null;
  }

  const formatExpiryCountdown = (grant: MyGrant): string => {
    if (!grant.expiresAt) return t("common.noExpiry");
    const days = computeDaysLeft(grant.expiresAt, serverTimeMs);
    if (days < 0) return t("myAccess.remaining.expired");
    if (days === 0) return t("myAccess.remaining.todayUntil");
    return formatRelativeTime(days, "day", locale);
  };

  const title = isBatch
    ? selectPlural(targetGrants.length, locale, {
        one: t("myAccess.extend.batchTitleOne", { count: targetGrants.length }),
        few: t("myAccess.extend.batchTitleFew", { count: targetGrants.length }),
        other: t("myAccess.extend.batchTitleOther", { count: targetGrants.length }),
      })
    : t("myAccess.extend.title", { resource: primaryGrant.entitlement.name });

  const description = isBatch
    ? selectPlural(targetGrants.length, locale, {
        one: t("myAccess.extend.batchDescOne", { count: targetGrants.length }),
        few: t("myAccess.extend.batchDescFew", { count: targetGrants.length }),
        other: t("myAccess.extend.batchDescOther", { count: targetGrants.length }),
      })
    : t("myAccess.extend.currentExpiry", {
        date: primaryGrant.expiresAt
          ? formatUtcDate(primaryGrant.expiresAt, locale, "long")
          : t("common.noExpiry"),
        remaining: formatExpiryCountdown(primaryGrant),
      });

  const presetOptions = bounds.presets.map((preset) => {
    if (preset.id === "custom") {
      return { value: "custom" as const, label: t("myAccess.extend.untilDate") };
    }
    if (preset.id === "max") {
      return {
        value: "max" as const,
        label: t("myAccess.extend.pillMax", {
          days: formatUnitDays(bounds.maxDays, locale),
        }),
      };
    }
    return {
      value: preset.id,
      label: formatPresetDaysLabel(preset.days ?? 30, locale),
    };
  });

  const approverText = (() => {
    if (isBatch) return null;
    const detail = catalogQuery.data;
    if (primaryGrant.entitlement.approvalClass === "privileged") {
      return t(
        detail?.approvalsRequired === 2
          ? "myAccess.extend.approverTwoAdmins"
          : "myAccess.extend.approverAdmin",
      );
    }
    if (detail) {
      const { approvers } = resolveApproverPreview({
        approvalClass: primaryGrant.entitlement.approvalClass,
        owners: detail.owners,
        excludedPersonIds: [currentUserId],
      });
      if (approvers.length > 0) {
        const ownerNames = approvers.map((o) => o.fullName).join(", ");
        return t("myAccess.extend.approverNamed", {
          approvers: t("myAccess.extend.approverOwnerOrAdmin", { owners: ownerNames }),
        });
      }
    }
    return t("myAccess.extend.approverAdmin");
  })();

  const justificationHint = justificationRequired
    ? hasPrivileged
      ? t("myAccess.extend.justificationRequiredPrivileged")
      : t("myAccess.extend.justificationRequiredStandard")
    : t("myAccess.extend.justificationOptional");

  return (
    <FormDialog
      open={open}
      onOpenChange={(next) => {
        if (!submitting) onOpenChange(next);
      }}
      title={title}
      description={description}
    >
      <form
        noValidate
        className="col gap-ui-16"
        onSubmit={(e) => {
          e.preventDefault();
          e.stopPropagation();
          void form.handleSubmit();
        }}
      >
        {isBatch ? (
          <div className="sunk col p-ui-12 gap-ui-4">
            {targetGrants.map((g) => (
              <div key={g.id} className="row justify-between gap-ui-8">
                <span className="b cut" title={g.entitlement.name}>
                  {g.entitlement.name}
                </span>
                <span className="sm mu">{formatExpiryCountdown(g)}</span>
              </div>
            ))}
          </div>
        ) : null}

        <form.Field name="untilDate">
          {(field) => {
            const fieldErr =
              field.state.meta.errors.length > 0 ? String(field.state.meta.errors[0]) : undefined;
            const validTargetDate = parseDateStringUtcMs(field.state.value) !== null;
            const maxLong = formatUtcDate(bounds.maxDateStr, locale, "long");
            const dateHint = validTargetDate
              ? `${t("myAccess.extend.newExpiryHint", {
                  date: formatUtcDate(field.state.value, locale, "long"),
                })} ${t("myAccess.extend.maxHint", {
                  date: maxLong,
                  days: formatUnitDays(bounds.maxDays, locale),
                })}`
              : t("myAccess.extend.maxHint", {
                  date: maxLong,
                  days: formatUnitDays(bounds.maxDays, locale),
                });

            return (
              <div className="col gap-ui-8">
                <span className="lab">{t("myAccess.extend.durationLabel")}</span>
                <PillGroup
                  label={t("myAccess.extend.durationLabel")}
                  options={presetOptions}
                  value={activePreset}
                  onValueChange={(nextPreset) => {
                    setActivePreset(nextPreset);
                    const matched = bounds.presets.find((p) => p.id === nextPreset);
                    if (matched?.dateStr) {
                      field.handleChange(matched.dateStr);
                    }
                  }}
                />
                <DateField
                  id="extend-until-date"
                  label={t("myAccess.extend.untilDate")}
                  aria-label={t("myAccess.extend.untilDateAria")}
                  min={bounds.minDateStr}
                  max={bounds.maxDateStr}
                  value={field.state.value}
                  hint={dateHint}
                  error={fieldErr}
                  onBlur={field.handleBlur}
                  onChange={(e) => {
                    setActivePreset("custom");
                    field.handleChange(e.target.value);
                  }}
                />
              </div>
            );
          }}
        </form.Field>

        <form.Field name="justification">
          {(field) => {
            const fieldErr =
              field.state.meta.errors.length > 0 ? String(field.state.meta.errors[0]) : undefined;
            return (
              <TextField
                id="extend-justification"
                label={
                  isBatch
                    ? t("myAccess.extend.justificationBatchLabel")
                    : t("myAccess.extend.justificationLabel")
                }
                placeholder={t("myAccess.extend.justificationPlaceholder")}
                hint={justificationHint}
                error={fieldErr}
                value={field.state.value}
                onBlur={field.handleBlur}
                onChange={(e) => field.handleChange(e.target.value)}
              />
            );
          }}
        </form.Field>

        {approverText ? <p className="sm mu">{approverText}</p> : null}

        {serverError ? (
          <p className="hint err-tx" role="alert">
            {serverError}
          </p>
        ) : null}

        <form.Subscribe selector={(state) => state.values.untilDate}>
          {(untilDateValue) => {
            const validTargetDate = parseDateStringUtcMs(untilDateValue) !== null;
            const submitLabel = isBatch
              ? selectPlural(targetGrants.length, locale, {
                  one: t("myAccess.extend.submitBatchOne", { count: targetGrants.length }),
                  few: t("myAccess.extend.submitBatchFew", { count: targetGrants.length }),
                  other: t("myAccess.extend.submitBatchOther", { count: targetGrants.length }),
                })
              : validTargetDate
                ? t("myAccess.extend.submitSingle", {
                    date: formatUtcDate(untilDateValue, locale),
                  })
                : t("common.extend");

            return (
              <div className="dialog-actions">
                <Button
                  variant="secondary"
                  size="md"
                  disabled={submitting}
                  onClick={() => onOpenChange(false)}
                >
                  {t("common.back")}
                </Button>
                <Button
                  type="submit"
                  variant="primary"
                  size="md"
                  busy={submitting}
                  busyLabel={t("common.sending")}
                >
                  {submitLabel}
                </Button>
              </div>
            );
          }}
        </form.Subscribe>
      </form>
    </FormDialog>
  );
}
