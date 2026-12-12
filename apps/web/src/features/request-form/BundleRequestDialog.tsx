import type { CatalogBundle, EffectiveSettingsResponse, PersonSummary } from "@dopusk/contract";
import { formatUnitDays, formatUtcDate } from "@dopusk/i18n";
import {
  Avatar,
  Button,
  DateField,
  FormDialog,
  PillGroup,
  SystemMark,
  Tag,
  TextAreaField,
  useToast,
} from "@dopusk/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import { SafeMarkdown } from "../../lib/markdown/SafeMarkdown";
import {
  bundleKeys,
  catalogBundleDetailQueryOptions,
  catalogKeys,
  createBundleRequestMutationOptions,
  requestKeys,
} from "../../services";
import {
  addDaysLocal,
  type DraftPerson,
  dateStrToApiIso,
  diffDaysFromToday,
  getMaxDateStr,
  getTomorrowDateStr,
  isItemPerpetual,
  toLocalIsoDate,
} from "../catalog/draftStore";
import { PersonPicker } from "../catalog/PersonPicker";
import { accessLevelLabel } from "./accessLevel";

export interface BundleRequestDialogProps {
  bundle: CatalogBundle | null;
  currentUser: PersonSummary;
  isAdmin: boolean;
  requestForOthers: boolean;
  effectiveSettings?: EffectiveSettingsResponse;
  initialRecipient: DraftPerson | null;
  onClose: () => void;
}

export function BundleRequestDialog({
  bundle,
  currentUser,
  isAdmin,
  requestForOthers,
  effectiveSettings,
  initialRecipient,
  onClose,
}: BundleRequestDialogProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const createMutation = useMutation(createBundleRequestMutationOptions());

  const [recipientMode, setRecipientMode] = useState<"me" | "other">(
    requestForOthers && initialRecipient ? "other" : "me",
  );
  const [recipient, setRecipient] = useState<DraftPerson | null>(
    requestForOthers ? initialRecipient : null,
  );
  const [durationMode, setDurationMode] = useState<"days" | "date">("days");
  const [durationDays, setDurationDays] = useState<number>(bundle?.term.defaultDays ?? 90);
  const [requestedUntilDate, setRequestedUntilDate] = useState<string>("");
  const [justification, setJustification] = useState("");
  const [dateError, setDateError] = useState<string | null>(null);
  const [justificationError, setJustificationError] = useState<string | null>(null);
  const [recipientError, setRecipientError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const detailQuery = useQuery({
    ...catalogBundleDetailQueryOptions(
      bundle?.id ?? 0,
      recipientMode === "other" && recipient ? recipient.id : undefined,
    ),
    enabled: Boolean(bundle),
  });

  useEffect(() => {
    if (!bundle) return;
    setRecipientMode(requestForOthers && initialRecipient ? "other" : "me");
    setRecipient(requestForOthers ? initialRecipient : null);
    setDurationMode("days");
    setDurationDays(bundle.term.defaultDays ?? 90);
    setRequestedUntilDate("");
    setJustification("");
    setDateError(null);
    setJustificationError(null);
    setRecipientError(null);
    setSubmitError(null);
  }, [bundle, requestForOthers, initialRecipient]);

  const term = detailQuery.data?.term ?? bundle?.term;
  const perpetual = term ? isItemPerpetual(term) : false;
  const maxDays = term?.maxDays;
  const tomorrowStr = getTomorrowDateStr();
  const maxDateStr = getMaxDateStr(maxDays);

  const pillOptions = useMemo(() => {
    if (!term || perpetual) return [];
    const candidates = new Set<number>();
    if (maxDays === undefined || maxDays > 30) candidates.add(30);
    if (maxDays === undefined || maxDays > 90) candidates.add(90);
    if (term.defaultDays !== undefined && (maxDays === undefined || term.defaultDays <= maxDays)) {
      candidates.add(term.defaultDays);
    }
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
  }, [term, perpetual, maxDays, locale, t]);

  if (!bundle) return null;

  const activePillValue = durationMode === "date" ? "date" : `days:${durationDays}`;
  const previewDateStr =
    perpetual || durationMode === "date"
      ? requestedUntilDate
      : toLocalIsoDate(addDaysLocal(new Date(), durationDays));
  const previewDateLabel = previewDateStr
    ? formatUtcDate(previewDateStr, locale, "long")
    : undefined;
  const justificationAlways = Boolean(effectiveSettings?.justificationRequired.standard);
  const detailsText = detailQuery.data?.details?.trim();

  const validateDate = (mode: "days" | "date", dateVal: string): string | null => {
    if (perpetual) return null;
    if (mode === "days") {
      if (maxDays !== undefined && durationDays > maxDays) {
        return t("requestForm.errDurationExceedsMax", { days: formatUnitDays(maxDays, locale) });
      }
      return null;
    }
    const trimmed = dateVal.trim();
    if (!trimmed) return t("requestForm.errDateRequired");
    const diff = diffDaysFromToday(trimmed);
    if (diff === null || diff < 1) return t("requestForm.errDateMin");
    if (maxDays !== undefined && diff > maxDays) {
      return t("requestForm.errDateMax", {
        date: maxDateStr
          ? formatUtcDate(maxDateStr, locale, "long")
          : formatUnitDays(maxDays, locale),
      });
    }
    return null;
  };

  const handleSubmit = () => {
    setSubmitError(null);
    let hasError = false;
    if (requestForOthers && recipientMode === "other" && !recipient) {
      setRecipientError(t("cart.personSearchHint"));
      hasError = true;
    } else {
      setRecipientError(null);
    }
    const nextDateError = validateDate(durationMode, requestedUntilDate);
    setDateError(nextDateError);
    if (nextDateError) hasError = true;

    const trimmedJustification = justification.trim();
    if (justificationAlways && trimmedJustification.length < 10) {
      setJustificationError(
        trimmedJustification.length === 0
          ? t("requestForm.errJustificationRequired")
          : t("requestForm.errJustificationMin"),
      );
      hasError = true;
    } else if (trimmedJustification.length > 0 && trimmedJustification.length < 10) {
      setJustificationError(t("requestForm.errJustificationMin"));
      hasError = true;
    } else {
      setJustificationError(null);
    }

    if (hasError) return;

    const requestedUntil = perpetual
      ? undefined
      : durationMode === "date"
        ? dateStrToApiIso(requestedUntilDate)
        : dateStrToApiIso(toLocalIsoDate(addDaysLocal(new Date(), durationDays)));

    createMutation.mutate(
      {
        bundleId: bundle.id,
        beneficiaryId:
          requestForOthers && recipientMode === "other" && recipient ? recipient.id : undefined,
        justification: trimmedJustification || undefined,
        perpetual: perpetual ? true : undefined,
        requestedUntil,
      },
      {
        onSuccess: (detail) => {
          void Promise.all([
            queryClient.invalidateQueries({ queryKey: bundleKeys.all }),
            queryClient.invalidateQueries({ queryKey: catalogKeys.all }),
            queryClient.invalidateQueries({ queryKey: requestKeys.all }),
          ]);
          onClose();
          toast.showSuccess(t("bundles.request.toastSent", { id: detail.id }));
          void navigate({ to: "/requests/$id", params: { id: String(detail.id) } });
        },
        onError: (err) => {
          setSubmitError(getErrorDisplay(err, locale).description);
        },
      },
    );
  };

  return (
    <FormDialog
      open={Boolean(bundle)}
      onOpenChange={(next) => {
        if (!next && !createMutation.isPending) onClose();
      }}
      title={t("bundles.request.title", { name: bundle.name })}
      description={bundle.description}
    >
      <form
        className="col gap-ui-16"
        onSubmit={(e) => {
          e.preventDefault();
          handleSubmit();
        }}
      >
        {submitError ? (
          <p className="hint err-tx" role="alert">
            {submitError}
          </p>
        ) : null}

        {detailsText ? (
          <div className="sunk p-ui-12">
            <SafeMarkdown text={detailsText} />
          </div>
        ) : null}

        <div className="col gap-ui-8">
          <span className="lab">
            {t("bundles.request.includesTitle", { count: bundle.components.length })}
          </span>
          <div className="bundle-picker-list">
            {bundle.components.map((component) => (
              <div key={component.entitlement.id} className="bundle-picker-row">
                <div className="bundle-picker-info">
                  <SystemMark
                    name={component.entitlement.system.name}
                    code={component.entitlement.system.code}
                    mark={component.entitlement.system.mark}
                    iconAt={component.entitlement.system.iconAt}
                    size={24}
                  />
                  <span className="sm">{component.entitlement.name}</span>
                  <span className="sm mu">{component.entitlement.system.name}</span>
                </div>
                {component.level ? <Tag>{accessLevelLabel(component.level, t)}</Tag> : null}
              </div>
            ))}
          </div>
        </div>

        {requestForOthers ? (
          <div className="col gap-ui-8">
            <span className="lab">{t("requestForm.bundleRecipientLabel")}</span>
            <PillGroup
              label={t("requestForm.bundleRecipientLabel")}
              value={recipientMode}
              onValueChange={(nextMode) => {
                setRecipientError(null);
                setRecipientMode(nextMode);
              }}
              options={[
                { value: "me", label: t("common.forMe") },
                { value: "other", label: t("common.forSomeoneElse") },
              ]}
            />
            {recipientMode === "other" ? (
              recipient ? (
                <div className="sunk row justify-between gap-ui-8 p-ui-12">
                  <div className="row min-w-0 flex-1 gap-ui-8">
                    <Avatar
                      seed={recipient.login}
                      kind={recipient.kind === "guest" ? "external" : "person"}
                      size={24}
                    />
                    <div className="col min-w-0 flex-1">
                      <span className="b cut">{recipient.fullName}</span>
                      <span className="sm mu mono cut">{recipient.login}</span>
                    </div>
                  </div>
                  <Button variant="tertiary" size="sm" onClick={() => setRecipient(null)}>
                    {t("people.admin.merge.changeSource")}
                  </Button>
                </div>
              ) : (
                <PersonPicker
                  currentUserId={currentUser.id}
                  isAdmin={isAdmin}
                  cartEntitlementIds={bundle.components.map((c) => c.entitlement.id)}
                  onSelectPerson={(person) => {
                    setRecipient(person);
                    setRecipientError(null);
                  }}
                  onSwitchToMe={() => {
                    setRecipientMode("me");
                    setRecipient(null);
                    setRecipientError(null);
                  }}
                />
              )
            ) : null}
            {recipientError ? (
              <p className="hint err-tx" role="alert">
                {recipientError}
              </p>
            ) : null}
          </div>
        ) : null}

        <div className="col gap-ui-8">
          <span className="lab">{t("bundles.request.durationTitle")}</span>
          {perpetual ? (
            <p className="sm mu">{t("requestForm.bundleNoExpiry")}</p>
          ) : (
            <>
              <p className="hint">{t("bundles.request.durationHint")}</p>
              <PillGroup
                label={t("bundles.request.durationTitle")}
                value={activePillValue}
                onValueChange={(next) => {
                  setDateError(null);
                  if (next === "date") {
                    setDurationMode("date");
                    if (!requestedUntilDate) {
                      setRequestedUntilDate(toLocalIsoDate(addDaysLocal(new Date(), durationDays)));
                    }
                  } else {
                    const days = Number(next.replace("days:", ""));
                    setDurationMode("days");
                    setDurationDays(Number.isFinite(days) ? days : (term?.defaultDays ?? 90));
                  }
                }}
                options={pillOptions}
              />
              {durationMode === "date" ? (
                <DateField
                  id="bundle-request-until"
                  label={t("requestForm.pillUntilDate")}
                  min={tomorrowStr}
                  max={maxDateStr}
                  value={requestedUntilDate}
                  error={dateError ?? undefined}
                  onChange={(e) => {
                    setRequestedUntilDate(e.target.value);
                    setDateError(null);
                  }}
                  hint={
                    maxDateStr && maxDays !== undefined
                      ? t("requestForm.untilDateHint", {
                          date: formatUtcDate(maxDateStr, locale, "long"),
                          days: formatUnitDays(maxDays, locale),
                        })
                      : t("requestForm.untilDateHintNoMax")
                  }
                />
              ) : previewDateLabel ? (
                <p className="hint">
                  {t("requestForm.untilDateValue", { date: previewDateLabel })}
                </p>
              ) : null}
            </>
          )}
        </div>

        <TextAreaField
          id="bundle-request-justification"
          label={t("requestForm.justificationLabel")}
          hint={
            justificationAlways
              ? t("requestForm.justificationRequired")
              : t("requestForm.justificationOptional")
          }
          placeholder={t("requestForm.justificationPlaceholder")}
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
            disabled={createMutation.isPending}
            onClick={onClose}
          >
            {t("common.cancel")}
          </Button>
          <Button
            type="submit"
            variant="primary"
            size="md"
            busy={createMutation.isPending}
            busyLabel={t("bundles.request.submitting")}
          >
            {t("bundles.request.submit")}
          </Button>
        </div>
      </form>
    </FormDialog>
  );
}
