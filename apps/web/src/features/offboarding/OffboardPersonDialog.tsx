import type { PersonCard } from "@dopusk/contract";
import { selectPlural } from "@dopusk/i18n";
import {
  Avatar,
  Button,
  FilterSelect,
  FormDialog,
  RadioGroup,
  SelectField,
  type SelectOption,
  SystemMark,
  TextField,
  useToast,
} from "@dopusk/ui";
import { useForm } from "@tanstack/react-form";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  adminSettingsQueryOptions,
  catalogKeys,
  grantKeys,
  offboardPersonMutationOptions,
  peopleKeys,
  peopleListQueryOptions,
  requestKeys,
  systemKeys,
} from "../../services";
import {
  buildOffboardingOwnershipTransfer,
  computeOffboardingConsequences,
  computeUniformTransferSelection,
  getOffboardingOwnedItems,
  hasOwnershipTransferSelections,
  OWNERSHIP_MIXED_VALUE,
  OWNERSHIP_NONE_VALUE,
} from "./offboardingHelpers";

type OffboardTiming = "now" | "scheduled";

const EMPTY_FORM = {
  justification: "",
  confirmLogin: "",
  timing: "now" as OffboardTiming,
  scheduleAt: "",
};

// A datetime-local value carries no zone; the browser reads it in the viewer's local time.
function parseScheduleAt(value: string): Date | null {
  if (value === "") return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export interface OffboardPersonDialogProps {
  open: boolean;
  card: PersonCard;
  onOpenChange: (open: boolean) => void;
  onStarted: () => void;
}

export function OffboardPersonDialog({
  open,
  card,
  onOpenChange,
  onStarted,
}: OffboardPersonDialogProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const offboardMutation = useMutation(offboardPersonMutationOptions());

  const [serverError, setServerError] = useState<string | null>(null);
  const [discardPromptOpen, setDiscardPromptOpen] = useState(false);
  const [systemRecipients, setSystemRecipients] = useState<Record<string, string>>({});
  const [entitlementRecipients, setEntitlementRecipients] = useState<Record<number, string>>({});
  const [serviceIdentityRecipients, setServiceIdentityRecipients] = useState<
    Record<number, string>
  >({});

  const { person } = card;
  const consequences = useMemo(() => computeOffboardingConsequences(card), [card]);
  const ownership = useMemo(() => getOffboardingOwnedItems(card), [card]);

  const settingsQuery = useQuery({ ...adminSettingsQueryOptions(), enabled: open });
  const requiresApproval = settingsQuery.data?.settings.offboardingRequiresApproval === true;

  const peopleQuery = useQuery({
    ...peopleListQueryOptions({ status: "active", limit: 100 }),
    enabled: open && ownership.hasOwnership,
  });

  const candidatePeople = useMemo(
    () =>
      (peopleQuery.data?.items ?? []).filter(
        (item) => item.status === "active" && !item.mergedInto && item.id !== person.id,
      ),
    [peopleQuery.data?.items, person.id],
  );

  const serviceIdentityCandidates = useMemo(
    () => candidatePeople.filter((item) => item.kind === "employee" || item.kind === "guest"),
    [candidatePeople],
  );

  const recipientOptions = useMemo<SelectOption[]>(
    () => [
      { value: OWNERSHIP_NONE_VALUE, label: t("offboarding.dialog.ownershipDoNotTransfer") },
      ...candidatePeople.map((candidate) => ({
        value: String(candidate.id),
        label: `${candidate.fullName} (${candidate.login})`,
      })),
    ],
    [candidatePeople, t],
  );

  const serviceIdentityRecipientOptions = useMemo<SelectOption[]>(
    () => [
      {
        value: OWNERSHIP_NONE_VALUE,
        label: t("offboarding.dialog.ownershipRetireServiceIdentity"),
      },
      ...serviceIdentityCandidates.map((candidate) => ({
        value: String(candidate.id),
        label: `${candidate.fullName} (${candidate.login})`,
      })),
    ],
    [serviceIdentityCandidates, t],
  );

  const bulkBaseOptions = useMemo<SelectOption[]>(() => {
    const bulkCandidates =
      ownership.serviceIdentities.length > 0 ? serviceIdentityCandidates : candidatePeople;
    const noneLabel =
      ownership.systems.length === 0 && ownership.directEntitlements.length === 0
        ? t("offboarding.dialog.ownershipRetireServiceIdentity")
        : t("offboarding.dialog.ownershipDoNotTransfer");
    return [
      { value: OWNERSHIP_NONE_VALUE, label: noneLabel },
      ...bulkCandidates.map((candidate) => ({
        value: String(candidate.id),
        label: `${candidate.fullName} (${candidate.login})`,
      })),
    ];
  }, [
    candidatePeople,
    ownership.directEntitlements.length,
    ownership.serviceIdentities.length,
    ownership.systems.length,
    serviceIdentityCandidates,
    t,
  ]);

  const bulkValue = useMemo(
    () =>
      computeUniformTransferSelection(
        ownership.systems,
        ownership.directEntitlements,
        ownership.serviceIdentities,
        systemRecipients,
        entitlementRecipients,
        serviceIdentityRecipients,
      ),
    [
      ownership.systems,
      ownership.directEntitlements,
      ownership.serviceIdentities,
      systemRecipients,
      entitlementRecipients,
      serviceIdentityRecipients,
    ],
  );

  const bulkOptions = useMemo<SelectOption[]>(
    () =>
      bulkValue === OWNERSHIP_MIXED_VALUE
        ? [
            { value: OWNERSHIP_MIXED_VALUE, label: t("offboarding.dialog.ownershipMixed") },
            ...bulkBaseOptions,
          ]
        : bulkBaseOptions,
    [bulkBaseOptions, bulkValue, t],
  );

  const handleTransferAllChange = (next: string) => {
    if (next === OWNERSHIP_MIXED_VALUE) return;
    setDiscardPromptOpen(false);
    const nextSystems: Record<string, string> = {};
    for (const sys of ownership.systems) {
      nextSystems[sys.code] = next;
    }
    const nextEntitlements: Record<number, string> = {};
    for (const ent of ownership.directEntitlements) {
      nextEntitlements[ent.id] = next;
    }
    const nextServiceIdentities: Record<number, string> = {};
    for (const si of ownership.serviceIdentities) {
      nextServiceIdentities[si.id] = next;
    }
    setSystemRecipients(nextSystems);
    setEntitlementRecipients(nextEntitlements);
    setServiceIdentityRecipients(nextServiceIdentities);
  };

  const formSchema = useMemo(
    () =>
      z
        .object({
          justification: z.string().refine((val) => val.trim().length > 0, {
            message: t("offboarding.dialog.reasonRequired"),
          }),
          confirmLogin: z.string().refine((val) => val === person.login, {
            message: t("offboarding.dialog.loginMismatch", { login: person.login }),
          }),
          timing: z.enum(["now", "scheduled"]),
          scheduleAt: z.string(),
        })
        .superRefine((value, ctx) => {
          if (value.timing !== "scheduled") return;
          const at = parseScheduleAt(value.scheduleAt);
          if (!at || at.getTime() <= Date.now()) {
            ctx.addIssue({
              code: "custom",
              path: ["scheduleAt"],
              message: t("offboarding.dialog.scheduleRequired"),
            });
          }
        }),
    [person.login, t],
  );

  const form = useForm({
    defaultValues: EMPTY_FORM,
    validators: {
      onSubmit: ({ value }) => {
        const parsed = formSchema.safeParse(value);
        if (parsed.success) return undefined;
        const fieldMap: Partial<Record<"justification" | "confirmLogin" | "scheduleAt", string>> =
          {};
        for (const issue of parsed.error.issues) {
          const path = issue.path[0];
          if (
            (path === "justification" || path === "confirmLogin" || path === "scheduleAt") &&
            !fieldMap[path]
          ) {
            fieldMap[path] = issue.message;
          }
        }
        return { fields: fieldMap };
      },
    },
    onSubmit: async ({ value }) => {
      setServerError(null);
      setDiscardPromptOpen(false);
      try {
        const ownershipTransfer = buildOffboardingOwnershipTransfer(
          ownership.systems,
          ownership.directEntitlements,
          ownership.serviceIdentities,
          systemRecipients,
          entitlementRecipients,
          serviceIdentityRecipients,
        );
        const scheduledAt = value.timing === "scheduled" ? parseScheduleAt(value.scheduleAt) : null;
        const result = await offboardMutation.mutateAsync({
          id: person.id,
          body: {
            justification: value.justification.trim(),
            ...(ownershipTransfer ? { ownershipTransfer } : {}),
            ...(scheduledAt ? { effectiveAt: scheduledAt.toISOString() } : {}),
          },
        });
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: peopleKeys.all }),
          queryClient.invalidateQueries({ queryKey: grantKeys.all }),
          queryClient.invalidateQueries({ queryKey: requestKeys.all }),
          queryClient.invalidateQueries({ queryKey: catalogKeys.all }),
          queryClient.invalidateQueries({ queryKey: systemKeys.all }),
        ]);
        onOpenChange(false);
        if ("kind" in result) {
          toast.showSuccess(t("offboarding.toastStarted", { person: person.fullName }));
          onStarted();
        } else {
          toast.showSuccess(
            t(
              result.status === "pending_approval"
                ? "offboarding.toastRequested"
                : "offboarding.toastScheduled",
              { person: person.fullName },
            ),
          );
        }
      } catch (err) {
        setServerError(getErrorDisplay(err, locale).description);
      }
    },
  });

  const wasOpenRef = useRef(false);
  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (justOpened) {
      form.reset(EMPTY_FORM);
      setSystemRecipients({});
      setEntitlementRecipients({});
      setServiceIdentityRecipients({});
      setServerError(null);
      setDiscardPromptOpen(false);
    }
  }, [open, form]);

  const requestClose = () => {
    if (offboardMutation.isPending) return;
    const values = form.state.values;
    const isDirty =
      values.justification.trim().length > 0 ||
      values.confirmLogin.length > 0 ||
      values.scheduleAt.length > 0 ||
      hasOwnershipTransferSelections(
        systemRecipients,
        entitlementRecipients,
        serviceIdentityRecipients,
      );
    if (isDirty) {
      setDiscardPromptOpen(true);
      return;
    }
    onOpenChange(false);
  };

  const confirmForceClose = () => {
    setDiscardPromptOpen(false);
    form.reset(EMPTY_FORM);
    setSystemRecipients({});
    setEntitlementRecipients({});
    setServiceIdentityRecipients({});
    setServerError(null);
    onOpenChange(false);
  };

  const accountsLine =
    consequences.activeAccountsCount > 0
      ? selectPlural(consequences.activeAccountsCount, locale, {
          one: t("offboarding.dialog.accountsOne", {
            count: consequences.activeAccountsCount,
            systems: consequences.accountSystemsText,
          }),
          few: t("offboarding.dialog.accountsFew", {
            count: consequences.activeAccountsCount,
            systems: consequences.accountSystemsText,
          }),
          other: t("offboarding.dialog.accountsOther", {
            count: consequences.activeAccountsCount,
            systems: consequences.accountSystemsText,
          }),
        })
      : t("offboarding.dialog.noAccounts");

  const grantsLine =
    consequences.activeGrantsCount > 0
      ? selectPlural(consequences.activeGrantsCount, locale, {
          one: t("offboarding.dialog.grantsOne", {
            count: consequences.activeGrantsCount,
            systems: consequences.grantSystemsText,
          }),
          few: t("offboarding.dialog.grantsFew", {
            count: consequences.activeGrantsCount,
            systems: consequences.grantSystemsText,
          }),
          other: t("offboarding.dialog.grantsOther", {
            count: consequences.activeGrantsCount,
            systems: consequences.grantSystemsText,
          }),
        })
      : t("offboarding.dialog.noGrants");

  return (
    <FormDialog
      open={open}
      onOpenChange={(next) => {
        if (next) {
          onOpenChange(true);
        } else {
          requestClose();
        }
      }}
      title={t("offboarding.dialog.title", { person: person.fullName })}
      description={t("offboarding.dialog.description")}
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
        <div className="sunk col p-ui-12 gap-ui-8">
          <span>
            {consequences.hasAuthUser
              ? t("offboarding.dialog.signInBlocked")
              : t("offboarding.dialog.noSignIn")}
          </span>
          <span>{accountsLine}</span>
          <span>{grantsLine}</span>
          <span className="sm mu">{t("offboarding.dialog.requestsCancelled")}</span>
        </div>

        {ownership.hasOwnership ? (
          <div className="sunk col p-ui-12 gap-ui-12">
            <div className="col gap-ui-4">
              <span className="b">{t("offboarding.dialog.ownershipTitle")}</span>
              <span className="sm mu">{t("offboarding.dialog.ownershipHint")}</span>
            </div>

            {peopleQuery.isPending ? (
              <span className="sm mu">{t("offboarding.dialog.ownershipLoading")}</span>
            ) : peopleQuery.isError ? (
              <p className="hint err-tx" role="alert">
                {t("offboarding.dialog.ownershipLoadError")}
              </p>
            ) : candidatePeople.length === 0 ? (
              <span className="sm mu">{t("offboarding.dialog.ownershipNoCandidates")}</span>
            ) : (
              <div className="col gap-ui-12">
                {ownership.totalCount > 1 ? (
                  <SelectField
                    id="offboard-transfer-all"
                    label={t("offboarding.dialog.ownershipAllLabel")}
                    options={bulkOptions}
                    value={bulkValue}
                    compact
                    onValueChange={handleTransferAllChange}
                  />
                ) : null}

                {ownership.systems.length > 0 ? (
                  <div className="col gap-ui-8">
                    <span className="lab">{t("offboarding.dialog.ownershipSystemsHeading")}</span>
                    {ownership.systems.map((sys) => (
                      <div key={sys.code} className="row gap-ui-8 justify-between flex-wrap">
                        <div className="row gap-ui-8 min-w-0 flex-1">
                          <SystemMark
                            name={sys.name}
                            code={sys.code}
                            mark={sys.mark}
                            iconAt={sys.iconAt}
                            size={24}
                          />
                          <span className="b cut">{sys.name}</span>
                        </div>
                        <FilterSelect
                          id={`offboard-transfer-system-${sys.code}`}
                          ariaLabel={t("offboarding.dialog.ownershipRecipientAria", {
                            item: sys.name,
                          })}
                          options={recipientOptions}
                          value={systemRecipients[sys.code] ?? OWNERSHIP_NONE_VALUE}
                          onValueChange={(next) => {
                            setDiscardPromptOpen(false);
                            setSystemRecipients((prev) => ({ ...prev, [sys.code]: next }));
                          }}
                        />
                      </div>
                    ))}
                  </div>
                ) : null}

                {ownership.directEntitlements.length > 0 ? (
                  <div className="col gap-ui-8">
                    <span className="lab">
                      {t("offboarding.dialog.ownershipEntitlementsHeading")}
                    </span>
                    {ownership.directEntitlements.map((ent) => (
                      <div key={ent.id} className="row gap-ui-8 justify-between flex-wrap">
                        <div className="row gap-ui-8 min-w-0 flex-1">
                          <SystemMark
                            name={ent.system.name}
                            code={ent.system.code}
                            mark={ent.system.mark}
                            iconAt={ent.system.iconAt}
                            size={24}
                          />
                          <div className="col min-w-0 flex-1">
                            <span className="b cut">{ent.name}</span>
                            <span className="sm mu cut">{ent.system.name}</span>
                          </div>
                        </div>
                        <FilterSelect
                          id={`offboard-transfer-entitlement-${ent.id}`}
                          ariaLabel={t("offboarding.dialog.ownershipRecipientAria", {
                            item: ent.name,
                          })}
                          options={recipientOptions}
                          value={entitlementRecipients[ent.id] ?? OWNERSHIP_NONE_VALUE}
                          onValueChange={(next) => {
                            setDiscardPromptOpen(false);
                            setEntitlementRecipients((prev) => ({ ...prev, [ent.id]: next }));
                          }}
                        />
                      </div>
                    ))}
                  </div>
                ) : null}

                {ownership.serviceIdentities.length > 0 ? (
                  <div className="col gap-ui-8">
                    <span className="lab">
                      {t("offboarding.dialog.ownershipServiceIdentitiesHeading")}
                    </span>
                    {ownership.serviceIdentities.map((si) => (
                      <div key={si.id} className="row gap-ui-8 justify-between flex-wrap">
                        <div className="row gap-ui-8 min-w-0 flex-1">
                          <Avatar seed={si.login} kind="service" size={24} />
                          <div className="col min-w-0 flex-1">
                            <span className="b cut">{si.fullName}</span>
                            <span className="sm mu mono cut">{si.login}</span>
                          </div>
                        </div>
                        <FilterSelect
                          id={`offboard-transfer-service-identity-${si.id}`}
                          ariaLabel={t("offboarding.dialog.ownershipRecipientAria", {
                            item: si.fullName,
                          })}
                          options={serviceIdentityRecipientOptions}
                          value={serviceIdentityRecipients[si.id] ?? OWNERSHIP_NONE_VALUE}
                          onValueChange={(next) => {
                            setDiscardPromptOpen(false);
                            setServiceIdentityRecipients((prev) => ({ ...prev, [si.id]: next }));
                          }}
                        />
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            )}
          </div>
        ) : null}

        <form.Field name="timing">
          {(field) => (
            <RadioGroup
              label={t("offboarding.dialog.timingLabel")}
              options={[
                { value: "now", label: t("offboarding.dialog.timingNow") },
                { value: "scheduled", label: t("offboarding.dialog.timingScheduled") },
              ]}
              value={field.state.value}
              onValueChange={(next) => {
                setDiscardPromptOpen(false);
                field.handleChange(next);
              }}
            />
          )}
        </form.Field>

        <form.Subscribe selector={(state) => state.values.timing}>
          {(timing) =>
            timing === "scheduled" ? (
              <form.Field name="scheduleAt">
                {(field) => {
                  const fieldErr =
                    field.state.meta.errors.length > 0
                      ? String(field.state.meta.errors[0])
                      : undefined;
                  return (
                    <TextField
                      id="offboard-schedule-at"
                      type="datetime-local"
                      label={t("offboarding.dialog.scheduleLabel")}
                      hint={t("offboarding.dialog.scheduleHint")}
                      error={fieldErr}
                      value={field.state.value}
                      onBlur={field.handleBlur}
                      onChange={(e) => {
                        setDiscardPromptOpen(false);
                        field.handleChange(e.target.value);
                      }}
                    />
                  );
                }}
              </form.Field>
            ) : null
          }
        </form.Subscribe>

        {requiresApproval ? <p className="sm mu">{t("offboarding.dialog.approvalNote")}</p> : null}

        <form.Field name="justification">
          {(field) => {
            const fieldErr =
              field.state.meta.errors.length > 0 ? String(field.state.meta.errors[0]) : undefined;
            return (
              <TextField
                id="offboard-justification"
                label={t("offboarding.dialog.reasonLabel")}
                placeholder={t("offboarding.dialog.reasonPlaceholder")}
                hint={t("offboarding.dialog.reasonHint")}
                error={fieldErr}
                value={field.state.value}
                onBlur={field.handleBlur}
                onChange={(e) => {
                  setDiscardPromptOpen(false);
                  field.handleChange(e.target.value);
                }}
              />
            );
          }}
        </form.Field>

        <form.Field name="confirmLogin">
          {(field) => {
            const fieldErr =
              field.state.meta.errors.length > 0 ? String(field.state.meta.errors[0]) : undefined;
            return (
              <TextField
                id="offboard-confirm-login"
                label={t("offboarding.dialog.loginLabel", { login: person.login })}
                placeholder={person.login}
                hint={t("offboarding.dialog.loginHint")}
                error={fieldErr}
                autoComplete="off"
                value={field.state.value}
                onBlur={field.handleBlur}
                onChange={(e) => {
                  setDiscardPromptOpen(false);
                  field.handleChange(e.target.value);
                }}
              />
            );
          }}
        </form.Field>

        {serverError ? (
          <p className="hint err-tx" role="alert">
            {serverError}
          </p>
        ) : null}

        {discardPromptOpen ? (
          <div className="sunk col p-ui-12 gap-ui-12" role="alert">
            <span className="b">{t("offboarding.dialog.discardPrompt")}</span>
            <div className="row gap-ui-8 justify-end flex-wrap">
              <Button variant="secondary" size="sm" onClick={() => setDiscardPromptOpen(false)}>
                {t("offboarding.dialog.discardKeep")}
              </Button>
              <Button variant="danger" size="sm" onClick={confirmForceClose}>
                {t("offboarding.dialog.discardConfirm")}
              </Button>
            </div>
          </div>
        ) : null}

        <form.Subscribe
          selector={(state) => ({
            justification: state.values.justification,
            confirmLogin: state.values.confirmLogin,
            timing: state.values.timing,
            scheduleAt: state.values.scheduleAt,
          })}
        >
          {({ justification, confirmLogin, timing, scheduleAt }) => {
            const scheduleReady = timing !== "scheduled" || parseScheduleAt(scheduleAt) !== null;
            const canConfirm =
              justification.trim().length > 0 && confirmLogin === person.login && scheduleReady;
            const deferred = timing === "scheduled" || requiresApproval;
            const confirmLabel =
              timing === "scheduled"
                ? t("offboarding.dialog.confirmSchedule", { person: person.fullName })
                : requiresApproval
                  ? t("offboarding.dialog.confirmRequest", { person: person.fullName })
                  : t("offboarding.dialog.confirm", { person: person.fullName });

            return (
              <div className="dialog-actions">
                <Button
                  variant="secondary"
                  size="md"
                  disabled={offboardMutation.isPending}
                  onClick={requestClose}
                >
                  {t("common.keep")}
                </Button>
                <Button
                  type="submit"
                  variant={deferred ? "primary" : "dangerFilled"}
                  size="md"
                  disabled={!canConfirm}
                  busy={offboardMutation.isPending}
                  busyLabel={t(
                    deferred ? "offboarding.dialog.busyRequest" : "offboarding.dialog.busy",
                  )}
                >
                  {confirmLabel}
                </Button>
              </div>
            );
          }}
        </form.Subscribe>
      </form>
    </FormDialog>
  );
}
