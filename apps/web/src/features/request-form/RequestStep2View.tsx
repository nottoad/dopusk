import type { CatalogItem } from "@dopusk/contract";
import { formatUnitDays, formatUtcDate, type Locale, selectPlural } from "@dopusk/i18n";
import {
  Avatar,
  Button,
  DateField,
  EmptyState,
  Panel,
  PanelBody,
  PanelFooter,
  PanelHeader,
  PillGroup,
  SelectField,
  SkeletonRows,
  SystemMark,
  Tag,
  TextAreaField,
} from "@dopusk/ui";
import { useForm } from "@tanstack/react-form";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { z } from "zod";
import { useI18n } from "../../lib/i18n";
import {
  canRequestForOthers,
  effectiveSettingsQueryOptions,
  meQueryOptions,
  myServiceIdentitiesQueryOptions,
} from "../../services";
import { resolveCartItemStatus } from "../catalog/CartPanel";
import { CoverageBadge } from "../catalog/CoverageBadge";
import {
  addDaysLocal,
  type DraftCatalogItem,
  dateStrToApiIso,
  diffDaysFromToday,
  getMaxDateStr,
  getTomorrowDateStr,
  isItemPerpetual,
  resolveItemExpiryDateStr,
  toLocalIsoDate,
  useRequestDraft,
} from "../catalog/draftStore";
import { resolveApproverPreview } from "../catalog/owners";
import { useDraftReconcile } from "../catalog/useDraftReconcile";
import { mapPersonAvatarKind } from "../people/peopleHelpers";
import { BlockErrorState } from "../shell/StateScreens";
import { accessLevelLabel, allowedRequestLevels, resolveRequestLevel } from "./accessLevel";
import { RequestStepHeader } from "./RequestStepHeader";

export interface RequestStep2ViewProps {
  onBackToCatalog: () => void;
  onProceedToReview: () => void;
}

interface Step2FormValues {
  justification: string;
}

export function validateDraftItemDurations(
  items: readonly DraftCatalogItem[],
  locale: Locale,
  t: ReturnType<typeof useI18n>["t"],
): Record<number, string> {
  const errors: Record<number, string> = {};
  for (const item of items) {
    if (isItemPerpetual(item.term) || item.durationMode === "perpetual") {
      continue;
    }
    const maxDays = item.term.maxDays;
    if (item.durationMode === "days") {
      const days = item.durationDays ?? item.term.defaultDays ?? 90;
      if (maxDays !== undefined && days > maxDays) {
        errors[item.entitlementId] = t("requestForm.errDurationExceedsMax", {
          days: formatUnitDays(maxDays, locale),
        });
      }
      continue;
    }
    const dateVal = item.requestedUntilDate?.trim() ?? "";
    if (!dateVal) {
      errors[item.entitlementId] = t("requestForm.errDateRequired");
      continue;
    }
    const diff = diffDaysFromToday(dateVal);
    if (diff === null || diff < 1) {
      errors[item.entitlementId] = t("requestForm.errDateMin");
      continue;
    }
    if (maxDays !== undefined && diff > maxDays) {
      const maxStr = getMaxDateStr(maxDays);
      errors[item.entitlementId] = t("requestForm.errDateMax", {
        date: maxStr ? formatUtcDate(maxStr, locale, "long") : formatUnitDays(maxDays, locale),
      });
    }
  }
  return errors;
}

export interface RequestDurationsPanelProps {
  title?: string;
  subtitle?: string;
  headerActions?: ReactNode;
  items: readonly DraftCatalogItem[];
  liveCatalogItems?: ReadonlyMap<number, Pick<CatalogItem, "owners" | "approvalClass">>;
  itemErrors: Readonly<Record<number, string>>;
  // Selected items absent from the catalog: shown crossed out and left out of the request.
  excludedIds?: ReadonlySet<number>;
  currentUserId: number;
  recipientId?: number;
  allowRemoveLast?: boolean;
  hideSelfOwnerWarning?: boolean;
  emptyContent?: ReactNode;
  footerNote?: string;
  renderAccessLevel?: (item: DraftCatalogItem) => ReactNode;
  renderCoverage?: (item: DraftCatalogItem) => ReactNode;
  onUpdateDuration: (
    entitlementId: number,
    patch: Partial<Pick<DraftCatalogItem, "durationMode" | "durationDays" | "requestedUntilDate">>,
  ) => void;
  onBlurDate: (item: DraftCatalogItem) => void;
  onApplyToAll: (sourceItem: DraftCatalogItem) => void;
  onRemoveItem: (entitlementId: number) => void;
}

export function RequestDurationsPanel({
  title,
  subtitle,
  headerActions,
  items,
  liveCatalogItems,
  itemErrors,
  excludedIds,
  currentUserId,
  recipientId,
  allowRemoveLast = false,
  hideSelfOwnerWarning = false,
  emptyContent,
  footerNote,
  renderAccessLevel,
  renderCoverage,
  onUpdateDuration,
  onBlurDate,
  onApplyToAll,
  onRemoveItem,
}: RequestDurationsPanelProps) {
  const { t, locale } = useI18n();
  const sendableItems = items.filter((item) => !excludedIds?.has(item.entitlementId));
  const itemsWithExpiry = sendableItems.filter((item) => !isItemPerpetual(item.term));
  const firstExpiryId = itemsWithExpiry[0]?.entitlementId;
  const tomorrowStr = getTomorrowDateStr();

  return (
    <Panel>
      <PanelHeader
        title={title ?? t("requestForm.durationsTitle")}
        subtitle={subtitle ?? t("requestForm.durationsSub")}
        actions={headerActions}
      />
      <PanelBody>
        {items.length === 0 && emptyContent
          ? emptyContent
          : items.map((item) => {
              const excluded = excludedIds?.has(item.entitlementId) === true;
              const perpetual = isItemPerpetual(item.term);
              const maxDays = item.term.maxDays;
              const maxDateStr = getMaxDateStr(maxDays);
              const currentError = itemErrors[item.entitlementId];

              const pillOptions: Array<{ value: string; label: string }> = [];
              if (!perpetual) {
                const dayCandidates = new Set<number>();
                if (maxDays === undefined || maxDays > 30) {
                  dayCandidates.add(30);
                }
                if (maxDays === undefined || maxDays > 90) {
                  dayCandidates.add(90);
                }
                if (
                  item.term.defaultDays !== undefined &&
                  (maxDays === undefined || item.term.defaultDays <= maxDays)
                ) {
                  dayCandidates.add(item.term.defaultDays);
                }
                const sortedDays = [...dayCandidates]
                  .filter((d) => maxDays === undefined || d !== maxDays)
                  .sort((a, b) => a - b);

                for (const d of sortedDays) {
                  pillOptions.push({ value: `days:${d}`, label: formatUnitDays(d, locale) });
                }
                if (maxDays !== undefined) {
                  pillOptions.push({
                    value: `days:${maxDays}`,
                    label: t("requestForm.pillMax", { days: formatUnitDays(maxDays, locale) }),
                  });
                }
                pillOptions.push({ value: "date", label: t("requestForm.pillUntilDate") });
              }

              const activePillValue =
                item.durationMode === "date"
                  ? "date"
                  : `days:${item.durationDays ?? item.term.defaultDays ?? 90}`;

              const resolvedDateStr = resolveItemExpiryDateStr(item);
              const resolvedDateLabel = resolvedDateStr
                ? formatUtcDate(resolvedDateStr, locale, "long")
                : undefined;

              const liveItem = liveCatalogItems?.get(item.entitlementId);
              const {
                approvers,
                isSelfOwner: primarySelfOwner,
                hasOtherOwner,
              } = resolveApproverPreview({
                approvalClass: liveItem?.approvalClass ?? item.approvalClass,
                owners: liveItem?.owners ?? item.owners,
                excludedPersonIds: [currentUserId, recipientId],
              });
              const isSelfOwner = !hideSelfOwnerWarning && primarySelfOwner;

              return (
                <div key={item.entitlementId} className="li items-start py-ui-16">
                  <SystemMark
                    name={item.system.name}
                    code={item.system.code}
                    mark={item.system.mark}
                    iconAt={item.system.iconAt}
                    size={32}
                  />
                  <div className="col min-w-0 flex-1 gap-ui-12">
                    <div className="row flex-wrap justify-between gap-ui-8">
                      <div className="col min-w-0 flex-1 gap-ui-4">
                        <div className="row flex-wrap gap-ui-8">
                          <span
                            className={excluded ? "b cut line-through text-muted" : "b cut"}
                            title={item.name}
                          >
                            {item.name}
                          </span>
                          {!excluded && item.approvalClass === "privileged" ? (
                            <Tag>{t("common.privileged")}</Tag>
                          ) : null}
                        </div>
                        <span
                          className="sm mu mono cut"
                          title={`${item.system.name} · ${item.code}`}
                        >
                          {item.system.name} · {item.code}
                        </span>
                      </div>
                      {allowRemoveLast || items.length > 1 ? (
                        <Button
                          variant="tertiary"
                          size="sm"
                          aria-label={t("catalog.removeFromRequestAria", { resource: item.name })}
                          onClick={() => onRemoveItem(item.entitlementId)}
                        >
                          {t("common.remove")}
                        </Button>
                      ) : null}
                    </div>

                    {excluded ? (
                      <span className="sm err-tx">{t("cart.excludedUnavailable")}</span>
                    ) : null}
                    {excluded ? null : renderCoverage?.(item)}
                    {excluded ? null : renderAccessLevel?.(item)}

                    {excluded ? null : perpetual ? (
                      <div className="col gap-ui-4">
                        <span className="b">{t("common.noExpiry")}</span>
                        <span className="hint">{t("requestForm.noExpiryHint")}</span>
                        {currentError ? (
                          <span
                            id={`item-duration-${item.entitlementId}`}
                            tabIndex={-1}
                            className="hint err-tx"
                          >
                            {currentError}
                          </span>
                        ) : null}
                      </div>
                    ) : (
                      <div className="col gap-ui-8">
                        <PillGroup
                          label={t("common.duration")}
                          value={activePillValue}
                          onValueChange={(nextVal) => {
                            if (nextVal === "date") {
                              const initialDate =
                                item.requestedUntilDate ??
                                toLocalIsoDate(
                                  addDaysLocal(
                                    new Date(),
                                    item.durationDays ?? item.term.defaultDays ?? 30,
                                  ),
                                );
                              onUpdateDuration(item.entitlementId, {
                                durationMode: "date",
                                requestedUntilDate: initialDate,
                              });
                            } else if (nextVal.startsWith("days:")) {
                              const days = Number(nextVal.slice(5));
                              onUpdateDuration(item.entitlementId, {
                                durationMode: "days",
                                durationDays: days,
                              });
                            }
                          }}
                          options={pillOptions}
                        />

                        {item.durationMode === "date" ? (
                          <DateField
                            id={`item-duration-${item.entitlementId}`}
                            label={t("requestForm.pillUntilDate")}
                            min={tomorrowStr}
                            max={maxDateStr}
                            value={item.requestedUntilDate ?? ""}
                            hint={
                              maxDateStr && maxDays !== undefined
                                ? t("requestForm.untilDateHint", {
                                    date: formatUtcDate(maxDateStr, locale, "long"),
                                    days: formatUnitDays(maxDays, locale),
                                  })
                                : t("requestForm.untilDateHintNoMax")
                            }
                            error={currentError}
                            onBlur={() => onBlurDate(item)}
                            onChange={(e) =>
                              onUpdateDuration(item.entitlementId, {
                                durationMode: "date",
                                requestedUntilDate: e.target.value,
                              })
                            }
                          />
                        ) : (
                          <div className="col gap-ui-4">
                            {resolvedDateLabel ? (
                              <span className="hint">
                                {t("requestForm.untilDateValue", { date: resolvedDateLabel })}
                              </span>
                            ) : null}
                            {currentError ? (
                              <span
                                id={`item-duration-${item.entitlementId}`}
                                tabIndex={-1}
                                className="hint err-tx"
                              >
                                {currentError}
                              </span>
                            ) : null}
                          </div>
                        )}

                        {item.entitlementId === firstExpiryId && itemsWithExpiry.length >= 2 ? (
                          <div>
                            <Button variant="tertiary" size="sm" onClick={() => onApplyToAll(item)}>
                              {t("requestForm.applyToAll")}
                            </Button>
                          </div>
                        ) : null}
                      </div>
                    )}

                    {excluded ? null : (
                      <div className="col gap-ui-4">
                        <span className="sm mu">
                          {t("requestForm.approverLabel")}:{" "}
                          {approvers.length > 0
                            ? approvers.map((o) => o.fullName).join(", ")
                            : t("catalog.ownersAdmins")}
                        </span>
                        {item.approvalsRequired === 2 ? (
                          <span className="sm mu">{t("requestForm.approversTwo")}</span>
                        ) : null}
                        {isSelfOwner ? (
                          <span className="sm text-warn">
                            {hasOtherOwner
                              ? t("requestForm.approverSelfNote")
                              : t("requestForm.approverNoOther")}
                          </span>
                        ) : null}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
      </PanelBody>
      {items.length > 0 && footerNote ? <PanelFooter note={footerNote} /> : null}
    </Panel>
  );
}

export function RequestStep2View({ onBackToCatalog, onProceedToReview }: RequestStep2ViewProps) {
  const { t, locale } = useI18n();
  const meQuery = useQuery(meQueryOptions());
  const settingsQuery = useQuery(effectiveSettingsQueryOptions());
  const me = meQuery.data;
  const effectiveSettings = settingsQuery.data;
  const requestForOthers = canRequestForOthers(effectiveSettings, me);
  const myServiceIdentitiesQuery = useQuery({
    ...myServiceIdentitiesQueryOptions(),
    enabled: Boolean(me),
  });

  const { draft, updateDraft } = useRequestDraft(me?.person.id);

  const draftRecipient = draft.recipientMode === "other" ? draft.recipient : null;
  const isOwnServiceRecipient =
    draftRecipient !== null &&
    (myServiceIdentitiesQuery.data?.items ?? []).some(
      (item) => item.id === draftRecipient.id && item.status === "active",
    );
  const canUseDraftRecipient = requestForOthers || isOwnServiceRecipient;
  const activeRecipientId = canUseDraftRecipient ? draftRecipient?.id : undefined;
  const needsRecipientSettings =
    draftRecipient !== null &&
    (!effectiveSettings || (!requestForOthers && myServiceIdentitiesQuery.isLoading));
  const recipientSettingsError =
    draftRecipient !== null &&
    ((!effectiveSettings && settingsQuery.isError) ||
      (!requestForOthers && myServiceIdentitiesQuery.isError));
  const hasDraftItems = draft.items.length > 0;
  const { catalogItemsById, catalogLoaded, catalogError, retryCatalog } = useDraftReconcile(
    activeRecipientId,
    Boolean(me) && hasDraftItems && !needsRecipientSettings,
  );

  const sendableItems = useMemo(
    () =>
      draft.items.filter(
        (item) => resolveCartItemStatus(item, catalogItemsById, catalogLoaded).kind === "ok",
      ),
    [draft.items, catalogItemsById, catalogLoaded],
  );

  const requiresCoverageJustification = sendableItems.some((item) => {
    const access = catalogItemsById.get(item.entitlementId);
    const covered = access?.covered;
    if (!covered || covered.level !== resolveRequestLevel(access, item.level)) return false;
    if (!covered.until) return true;
    const date = resolveItemExpiryDateStr(item);
    return date !== undefined && Date.parse(covered.until) >= Date.parse(dateStrToApiIso(date));
  });
  const hasPrivileged = sendableItems.some((item) => item.approvalClass === "privileged");
  const hasStandard = sendableItems.some((item) => item.approvalClass === "standard");

  const isJustificationRequired = useMemo(() => {
    if (requiresCoverageJustification) return true;
    if (!effectiveSettings) return hasPrivileged;
    return (
      (hasStandard && effectiveSettings.justificationRequired.standard) ||
      (hasPrivileged && effectiveSettings.justificationRequired.privileged)
    );
  }, [effectiveSettings, hasPrivileged, hasStandard, requiresCoverageJustification]);

  const [itemErrors, setItemErrors] = useState<Record<number, string>>({});
  const [justificationError, setJustificationError] = useState<string | undefined>();
  const [submitAttempted, setSubmitAttempted] = useState(false);

  const validateItemDurations = (items: DraftCatalogItem[]): Record<number, string> =>
    validateDraftItemDurations(items, locale, t);

  const validateJustification = (value: string): string | undefined => {
    const trimmed = value.trim();
    if (isJustificationRequired && trimmed.length === 0) {
      return t("requestForm.errJustificationRequired");
    }
    if ((isJustificationRequired || trimmed.length > 0) && trimmed.length < 10) {
      return t("requestForm.errJustificationMin");
    }
    return undefined;
  };

  const step2ZodSchema = useMemo(
    () =>
      z
        .object({
          justification: z.string(),
        })
        .superRefine((val, ctx) => {
          const jErr = validateJustification(val.justification);
          if (jErr) {
            ctx.addIssue({
              code: "custom",
              path: ["justification"],
              message: jErr,
            });
          }
        }),
    [isJustificationRequired, locale],
  );

  const form = useForm({
    defaultValues: {
      justification: draft.justification,
    } as Step2FormValues,
    validators: {
      onSubmit: step2ZodSchema,
    },
    onSubmitInvalid: ({ formApi }) => {
      setSubmitAttempted(true);
      const nextItemErrors = validateItemDurations(sendableItems);
      setItemErrors(nextItemErrors);
      const rawErrors = formApi.state.errorMap.onSubmit as
        | Record<string, Array<{ message?: string }>>
        | undefined;
      const nextJustError = rawErrors?.justification?.[0]?.message;
      setJustificationError(nextJustError);

      const firstInvalidId = Object.keys(nextItemErrors)[0];
      if (firstInvalidId) {
        document.getElementById(`item-duration-${firstInvalidId}`)?.focus();
      } else if (nextJustError) {
        document.getElementById("request-justification")?.focus();
      }
    },
    onSubmit: async () => {
      const nextItemErrors = validateItemDurations(sendableItems);
      setItemErrors(nextItemErrors);
      setJustificationError(undefined);
      const firstInvalidId = Object.keys(nextItemErrors)[0];
      if (firstInvalidId) {
        setSubmitAttempted(true);
        document.getElementById(`item-duration-${firstInvalidId}`)?.focus();
        return;
      }
      updateDraft((prev) => ({
        ...prev,
        items: prev.items.map((item) => ({
          ...item,
          level: resolveRequestLevel(catalogItemsById.get(item.entitlementId), item.level),
        })),
      }));
      onProceedToReview();
    },
  });

  useEffect(() => {
    form.setFieldValue("justification", draft.justification);
  }, [draft.justification, form]);

  const updateItemDuration = (
    entitlementId: number,
    patch: Partial<Pick<DraftCatalogItem, "durationMode" | "durationDays" | "requestedUntilDate">>,
  ) => {
    const currentItem = sendableItems.find((entry) => entry.entitlementId === entitlementId);
    const updatedItem = currentItem ? { ...currentItem, ...patch } : undefined;
    updateDraft((prev) => ({
      ...prev,
      items: prev.items.map((item) =>
        item.entitlementId === entitlementId ? { ...item, ...patch } : item,
      ),
    }));
    if (updatedItem && (submitAttempted || itemErrors[entitlementId] !== undefined)) {
      const nextErr = validateItemDurations([updatedItem])[entitlementId];
      setItemErrors((prev) => {
        const next = { ...prev };
        if (nextErr) {
          next[entitlementId] = nextErr;
        } else {
          delete next[entitlementId];
        }
        return next;
      });
    }
  };

  const renderAccessLevel = (item: DraftCatalogItem) => {
    const access = catalogItemsById.get(item.entitlementId);
    if (!access?.levels || !access.defaultLevel) return null;
    const levels = allowedRequestLevels(access) ?? access.levels;
    const value = resolveRequestLevel(access, item.level);
    if (!value) return null;
    const options = levels.map((level) => ({
      value: level,
      label: accessLevelLabel(level, t),
    }));
    const label = t("common.accessLevel");
    const error = levels.includes(value) ? undefined : t("reason.auth.level_not_allowed");
    const inherited = access.covered?.level;
    const hint = inherited
      ? t("coverage.inheritedHint", { level: accessLevelLabel(inherited, t) })
      : undefined;
    const onValueChange = (level: string) => {
      updateDraft((prev) => ({
        ...prev,
        items: prev.items.map((entry) =>
          entry.entitlementId === item.entitlementId ? { ...entry, level } : entry,
        ),
      }));
    };
    if (options.length === 1 && !error) {
      return (
        <div className="col gap-ui-4">
          <span className="sm mu">
            {t("common.accessLevelValue", { level: accessLevelLabel(value, t) })}
          </span>
          {hint ? <span className="hint">{hint}</span> : null}
        </div>
      );
    }
    if (options.length < 5) {
      return (
        <div className="col gap-1">
          <span className="lab">{label}</span>
          <PillGroup label={label} options={options} value={value} onValueChange={onValueChange} />
          {hint ? <span className="hint">{hint}</span> : null}
          {error ? (
            <span className="hint err-tx" role="alert">
              {error}
            </span>
          ) : null}
        </div>
      );
    }
    return (
      <SelectField
        id={`item-level-${item.entitlementId}`}
        label={label}
        options={options}
        value={value}
        onValueChange={onValueChange}
        error={error}
        hint={hint}
      />
    );
  };

  const applyFirstExpiryToAll = (sourceItem: DraftCatalogItem) => {
    const patchItem = (item: DraftCatalogItem): DraftCatalogItem => {
      if (isItemPerpetual(item.term)) return item;
      if (sourceItem.durationMode === "date") {
        return {
          ...item,
          durationMode: "date",
          requestedUntilDate: sourceItem.requestedUntilDate,
        };
      }
      const desiredDays = sourceItem.durationDays ?? 90;
      const clamped =
        item.term.maxDays !== undefined ? Math.min(desiredDays, item.term.maxDays) : desiredDays;
      return {
        ...item,
        durationMode: "days",
        durationDays: clamped,
      };
    };

    updateDraft((prev) => ({
      ...prev,
      items: prev.items.map(patchItem),
    }));

    if (submitAttempted || Object.keys(itemErrors).length > 0) {
      const nextErrors = validateItemDurations(sendableItems.map(patchItem));
      if (submitAttempted) {
        setItemErrors(nextErrors);
      } else {
        setItemErrors((prev) => {
          const next: Record<number, string> = {};
          for (const idStr of Object.keys(prev)) {
            const id = Number(idStr);
            if (nextErrors[id] !== undefined) {
              next[id] = nextErrors[id];
            }
          }
          return next;
        });
      }
    }
  };

  const recipientPerson = (canUseDraftRecipient ? draftRecipient : null) ?? me?.person;

  const recipientCountText = selectPlural(sendableItems.length, locale, {
    one: `${sendableItems.length}\u00a0${t("catalog.summaryUnitOne")}`,
    few: `${sendableItems.length}\u00a0${t("catalog.summaryUnitFew")}`,
    other: `${sendableItems.length}\u00a0${t("catalog.summaryUnitOther")}`,
  });

  const currentJustificationError = justificationError
    ? validateJustification(draft.justification)
    : undefined;
  const errorEntries = [
    ...Object.entries(itemErrors).map(([id, message]) => ({
      targetId: `item-duration-${id}`,
      message,
    })),
    ...(currentJustificationError
      ? [{ targetId: "request-justification", message: currentJustificationError }]
      : []),
  ];

  if (!me || (hasDraftItems && !catalogLoaded)) {
    return (
      <div className="stack">
        <RequestStepHeader step={2} />
        <Panel>
          {recipientSettingsError || catalogError ? (
            <BlockErrorState
              onRetry={() => {
                if (recipientSettingsError) {
                  void settingsQuery.refetch();
                  void myServiceIdentitiesQuery.refetch();
                } else {
                  void retryCatalog();
                }
              }}
            />
          ) : (
            <SkeletonRows rows={4} />
          )}
        </Panel>
      </div>
    );
  }

  if (sendableItems.length === 0) {
    return (
      <div className="stack">
        <RequestStepHeader step={2} />
        <Panel>
          <EmptyState
            art="empty"
            title={t("cart.emptyTitle")}
            description={t("cart.emptyBody")}
            action={
              <Link to="/catalog" className="btn p">
                {t("kit.state.emptyAction")}
              </Link>
            }
          />
        </Panel>
      </div>
    );
  }

  const justificationSub = requiresCoverageJustification
    ? t("coverage.justificationRequired")
    : isJustificationRequired
      ? hasPrivileged &&
        effectiveSettings?.justificationRequired.privileged &&
        !effectiveSettings?.justificationRequired.standard
        ? t("requestForm.justificationRequiredPrivileged")
        : t("requestForm.justificationRequired")
      : t("requestForm.justificationOptional");

  return (
    <div className="form-stack">
      <RequestStepHeader step={2} />

      <div className="fcols">
        <form
          className="stack"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            e.stopPropagation();
            void form.handleSubmit();
          }}
        >
          {submitAttempted && errorEntries.length > 0 ? (
            <div className="ban err" role="alert">
              <div className="col gap-ui-4">
                <span className="b">{t("requestForm.errorSummaryTitle")}</span>
                {errorEntries.map((err) => (
                  <a
                    key={err.targetId}
                    href={`#${err.targetId}`}
                    className="sm"
                    onClick={(ev) => {
                      ev.preventDefault();
                      document.getElementById(err.targetId)?.focus();
                    }}
                  >
                    {err.message}
                  </a>
                ))}
              </div>
            </div>
          ) : null}

          <Panel>
            <PanelHeader title={t("cart.requestForLabel")} />
            <PanelBody pad>
              <div className="row flex-wrap justify-between gap-ui-12">
                <div className="row flex-wrap gap-ui-8">
                  <span>{t("requestForm.recipientRow", { count: recipientCountText })}</span>
                  {recipientPerson ? (
                    <span className="row gap-ui-8">
                      <Avatar
                        seed={recipientPerson.login}
                        kind={mapPersonAvatarKind(recipientPerson.kind)}
                        size={24}
                      />
                      <span className="b">{recipientPerson.fullName}</span>
                    </span>
                  ) : null}
                </div>
                <Link to="/catalog" search={{ panel: "cart" }} className="btn t">
                  {t("cart.changeRecipient")}
                </Link>
              </div>
            </PanelBody>
          </Panel>

          <RequestDurationsPanel
            items={sendableItems}
            liveCatalogItems={catalogItemsById}
            itemErrors={itemErrors}
            currentUserId={me.person.id}
            recipientId={recipientPerson?.id}
            renderAccessLevel={renderAccessLevel}
            renderCoverage={(item) => {
              const access = catalogItemsById.get(item.entitlementId);
              const covered = access?.covered;
              return covered && covered.level === resolveRequestLevel(access, item.level) ? (
                <CoverageBadge covered={covered} />
              ) : null;
            }}
            onUpdateDuration={updateItemDuration}
            onBlurDate={(item) => {
              const err = validateItemDurations([item])[item.entitlementId];
              setItemErrors((prev) => {
                const next = { ...prev };
                if (err) {
                  next[item.entitlementId] = err;
                } else {
                  delete next[item.entitlementId];
                }
                return next;
              });
            }}
            onApplyToAll={applyFirstExpiryToAll}
            onRemoveItem={(entitlementId) => {
              updateDraft((prev) => ({
                ...prev,
                items: prev.items.filter((entry) => entry.entitlementId !== entitlementId),
              }));
              setItemErrors((prev) => {
                if (prev[entitlementId] === undefined) return prev;
                const next = { ...prev };
                delete next[entitlementId];
                return next;
              });
            }}
          />

          <Panel>
            <PanelHeader title={t("requestForm.justificationTitle")} subtitle={justificationSub} />
            <PanelBody pad>
              <form.Field name="justification">
                {(field) => (
                  <TextAreaField
                    id="request-justification"
                    label={t("requestForm.justificationLabel")}
                    placeholder={t("requestForm.justificationPlaceholder")}
                    value={field.state.value}
                    hint={
                      effectiveSettings?.requestVisibility === "all"
                        ? t("requestForm.justificationHintAll")
                        : t("requestForm.justificationHintParticipants")
                    }
                    error={currentJustificationError}
                    onBlur={() => {
                      field.handleBlur();
                      setJustificationError(validateJustification(field.state.value));
                    }}
                    onChange={(e) => {
                      const next = e.target.value;
                      field.handleChange(next);
                      updateDraft((prev) => ({ ...prev, justification: next }));
                      if (submitAttempted || justificationError !== undefined) {
                        setJustificationError(validateJustification(next));
                      }
                    }}
                  />
                )}
              </form.Field>
            </PanelBody>
          </Panel>

          <Panel>
            <div className="panel-b btns">
              <Button variant="primary" size="md" type="submit">
                {t("requestForm.reviewAction")}
              </Button>
              <Button variant="tertiary" size="md" onClick={onBackToCatalog}>
                {t("requestForm.backToCatalog")}
              </Button>
            </div>
          </Panel>
        </form>

        <aside className="stack">
          <Panel>
            <PanelHeader title={t("requestForm.sidebarTitle")} />
            <PanelBody pad>
              <p className="mu">{t("requestForm.sidebarBody")}</p>
            </PanelBody>
          </Panel>
        </aside>
      </div>
    </div>
  );
}
