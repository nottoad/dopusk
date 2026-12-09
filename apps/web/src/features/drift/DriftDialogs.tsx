import type { DriftItem, PersonDirectoryItem } from "@dopusk/contract";
import { selectPlural } from "@dopusk/i18n";
import { Avatar, Button, ConfirmDialog, FormDialog, SkeletonRows, useToast } from "@dopusk/ui";
import { useForm } from "@tanstack/react-form";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { z } from "zod";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  acceptDriftMutationOptions,
  driftKeys,
  enforceAccountDriftMutationOptions,
  enforceDriftMutationOptions,
  linkExternalAccountMutationOptions,
  meQueryOptions,
  peopleListQueryOptions,
  removeAccountAccessMutationOptions,
} from "../../services";
import { accessLevelLabel } from "../request-form/accessLevel";
import {
  getAccountDriftActionKey,
  getAccountLabel,
  getDriftLevelText,
  getOpenExtraCountForAccount,
  getTargetDisplayName,
} from "./driftHelpers";

export interface AcceptDriftDialogProps {
  item: DriftItem | null;
  onOpenChange: (open: boolean) => void;
}

export function AcceptDriftDialog({ item, onOpenChange }: AcceptDriftDialogProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const acceptMutation = useMutation(acceptDriftMutationOptions());
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setError(null);
  }, [item?.id]);

  const accountLabel = item ? getAccountLabel(item) : "";
  const personLabel = item ? getTargetDisplayName(item) : "";
  const accessName = item?.entitlement?.name ?? "";
  const accessCode = item?.entitlement?.code ?? "";
  const systemName = item?.system.name ?? "";
  const levelChange =
    item?.kind === "missing" && item.level
      ? {
          actual: accessLevelLabel(item.level.actual, t),
          expected: accessLevelLabel(item.level.expected, t),
        }
      : undefined;

  const handleConfirm = () => {
    if (!item) return;
    setError(null);
    acceptMutation.mutate(item.id, {
      onSuccess: () => {
        void queryClient.invalidateQueries({ queryKey: driftKeys.all });
        toast.showSuccess(
          levelChange
            ? t("drift.acceptLevel.toast", { actual: levelChange.actual })
            : t("drift.accept.toast"),
        );
        onOpenChange(false);
      },
      onError: (err) => {
        setError(getErrorDisplay(err, locale).description);
      },
    });
  };

  return (
    <ConfirmDialog
      open={item !== null}
      onOpenChange={(next) => {
        if (!acceptMutation.isPending) {
          onOpenChange(next);
        }
      }}
      title={
        levelChange
          ? t("drift.acceptLevel.title", {
              actual: levelChange.actual,
              access: accessName,
              person: personLabel,
            })
          : t("drift.accept.title", { access: accessName, person: personLabel })
      }
      description={
        levelChange
          ? t("drift.acceptLevel.description", {
              expected: levelChange.expected,
              actual: levelChange.actual,
              system: systemName,
              account: accountLabel,
            })
          : t("drift.accept.description", {
              code: accessCode,
              system: systemName,
              account: accountLabel,
            })
      }
      confirmLabel={t(levelChange ? "drift.acceptLevel.confirm" : "drift.accept.confirm")}
      cancelLabel={t("common.back")}
      busy={acceptMutation.isPending}
      busyLabel={t("common.sending")}
      error={error ?? undefined}
      onConfirm={handleConfirm}
    />
  );
}

export interface EnforceDriftDialogProps {
  item: DriftItem | null;
  onOpenChange: (open: boolean) => void;
  onTaskStarted: (driftId: number, taskId: number) => void;
}

export function EnforceDriftDialog({ item, onOpenChange, onTaskStarted }: EnforceDriftDialogProps) {
  const { t, locale } = useI18n();
  const enforceMutation = useMutation(enforceDriftMutationOptions());
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setError(null);
  }, [item?.id]);

  const isExtra = item?.kind === "extra";
  const isObject = item?.kind === "object";
  const isDirectRole = item?.kind === "direct_role";
  const accountLabel = item ? getAccountLabel(item) : "";
  const targetLabel = item ? getTargetDisplayName(item) : "";
  const entitlementName = item?.entitlement?.name ?? accountLabel;
  const systemName = item?.system.name ?? "";

  const title = !item
    ? ""
    : isExtra
      ? t("drift.enforceExtra.title", {
          access: entitlementName,
          target: targetLabel,
        })
      : isDirectRole
        ? t("drift.enforceDirectRole.title", { target: targetLabel })
        : isObject
          ? t("drift.enforceObject.title", { access: entitlementName })
          : t("drift.enforceMissing.title", {
              access: entitlementName,
              target: targetLabel,
            });

  const description = !item
    ? ""
    : isExtra
      ? t("drift.enforceExtra.description", {
          system: systemName,
          account: accountLabel,
        })
      : isDirectRole
        ? t("drift.enforceDirectRole.description", {
            system: systemName,
            account: accountLabel,
          })
        : isObject
          ? t("drift.enforceObject.description", { system: systemName })
          : t("drift.enforceMissing.description", {
              system: systemName,
              account: accountLabel,
            });

  const levelText = item?.level ? getDriftLevelText(item, locale, t) : undefined;
  const levelNote =
    item?.kind === "missing" && levelText
      ? t("drift.enforceMissing.levelNote", {
          levelText,
          system: systemName,
        })
      : null;

  const confirmLabel = isExtra
    ? t("drift.enforceExtra.confirm")
    : isDirectRole
      ? item?.lastError
        ? t("common.retry")
        : t("drift.enforceDirectRole.confirm")
      : item?.lastError
        ? t("common.retry")
        : t(isObject ? "drift.action.enforce" : "drift.enforceMissing.confirm");

  const handleConfirm = () => {
    if (!item) return;
    setError(null);
    enforceMutation.mutate(item.id, {
      onSuccess: (accepted) => {
        onTaskStarted(item.id, accepted.taskId);
        onOpenChange(false);
      },
      onError: (err) => {
        setError(getErrorDisplay(err, locale).description);
      },
    });
  };

  return (
    <ConfirmDialog
      open={item !== null}
      onOpenChange={(next) => {
        if (!enforceMutation.isPending) {
          onOpenChange(next);
        }
      }}
      title={title}
      description={description}
      confirmLabel={confirmLabel}
      cancelLabel={isExtra || isDirectRole ? t("common.keep") : t("common.back")}
      intent={isExtra || isDirectRole ? "destructive" : "default"}
      busy={enforceMutation.isPending}
      busyLabel={t("common.sending")}
      error={error ?? undefined}
      onConfirm={handleConfirm}
    >
      {levelNote ? <p className="hint">{levelNote}</p> : null}
    </ConfirmDialog>
  );
}

export interface AccountStateDriftDialogProps {
  item: DriftItem | null;
  onOpenChange: (open: boolean) => void;
  onTaskStarted: (driftId: number, taskId: number) => void;
}

export function AccountStateDriftDialog({
  item,
  onOpenChange,
  onTaskStarted,
}: AccountStateDriftDialogProps) {
  const { t, locale } = useI18n();
  const enforceMutation = useMutation(enforceDriftMutationOptions());
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setError(null);
  }, [item?.id]);

  const isDisable = item?.accountState?.expectedEnabled === false;
  const accountLabel = item ? getAccountLabel(item) : "";
  const targetLabel = item ? getTargetDisplayName(item) : "";
  const systemName = item?.system.name ?? "";

  const title = !item
    ? ""
    : isDisable
      ? t("drift.enforceAccountState.disableTitle", { target: targetLabel })
      : t("drift.enforceAccountState.enableTitle", { target: targetLabel });

  const description = !item
    ? ""
    : isDisable
      ? t("drift.enforceAccountState.disableDescription", {
          account: accountLabel,
          system: systemName,
        })
      : t("drift.enforceAccountState.enableDescription", {
          account: accountLabel,
          system: systemName,
        });

  const confirmLabel = item?.lastError
    ? t("common.retry")
    : item
      ? t(getAccountDriftActionKey(item))
      : t("drift.action.enableAccount");

  const handleConfirm = () => {
    if (!item) return;
    setError(null);
    enforceMutation.mutate(item.id, {
      onSuccess: (accepted) => {
        onTaskStarted(item.id, accepted.taskId);
        onOpenChange(false);
      },
      onError: (err) => {
        setError(getErrorDisplay(err, locale).description);
      },
    });
  };

  return (
    <ConfirmDialog
      open={item !== null}
      onOpenChange={(next) => {
        if (!enforceMutation.isPending) {
          onOpenChange(next);
        }
      }}
      title={title}
      description={description}
      confirmLabel={confirmLabel}
      cancelLabel={isDisable ? t("common.keep") : t("common.back")}
      intent={isDisable ? "destructive" : "default"}
      busy={enforceMutation.isPending}
      busyLabel={t("common.sending")}
      error={error ?? undefined}
      onConfirm={handleConfirm}
    />
  );
}

export interface EnforceAccountDriftDialogProps {
  item: DriftItem | null;
  items: readonly DriftItem[];
  onOpenChange: (open: boolean) => void;
  onTasksStarted: (
    tasks: ReadonlyArray<{ driftId: number; taskId: number }>,
    item: DriftItem,
  ) => void;
}

export function EnforceAccountDriftDialog({
  item,
  items,
  onOpenChange,
  onTasksStarted,
}: EnforceAccountDriftDialogProps) {
  const { t, locale } = useI18n();
  const enforceAccountMutation = useMutation(enforceAccountDriftMutationOptions());
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setError(null);
  }, [item?.account?.id, item?.id]);

  const accountId = item?.account?.id;
  const accountLabel = item ? getAccountLabel(item) : "";
  const systemName = item?.system.name ?? "";
  const count = item ? getOpenExtraCountForAccount(item, items) : 0;
  const descriptionParams = {
    count,
    system: systemName,
    account: accountLabel,
  };
  const description = selectPlural(count, locale, {
    one: t("drift.enforceAccount.descriptionOne", descriptionParams),
    few: t("drift.enforceAccount.descriptionFew", descriptionParams),
    other: t("drift.enforceAccount.descriptionOther", descriptionParams),
  });

  const handleConfirm = () => {
    if (!item || accountId === undefined) return;
    setError(null);
    enforceAccountMutation.mutate(accountId, {
      onSuccess: (accepted) => {
        onTasksStarted(accepted.tasks, item);
        onOpenChange(false);
      },
      onError: (err) => {
        setError(getErrorDisplay(err, locale).description);
      },
    });
  };

  return (
    <ConfirmDialog
      open={item !== null && accountId !== undefined}
      onOpenChange={(next) => {
        if (!enforceAccountMutation.isPending) {
          onOpenChange(next);
        }
      }}
      title={t("drift.enforceAccount.title", { account: accountLabel })}
      description={description}
      confirmLabel={t("drift.action.removeAllAccess", { count })}
      cancelLabel={t("common.keep")}
      intent="destructive"
      busy={enforceAccountMutation.isPending}
      busyLabel={t("common.sending")}
      error={error ?? undefined}
      onConfirm={handleConfirm}
    >
      {item?.effectiveMode === "observe" ? (
        <p className="hint">{t("drift.observeNoAutoRemove")}</p>
      ) : null}
    </ConfirmDialog>
  );
}

export interface RemoveAccountAccessDialogProps {
  item: DriftItem | null;
  onOpenChange: (open: boolean) => void;
  onTaskStarted: (accountId: number, taskId: number, item: DriftItem) => void;
}

export function RemoveAccountAccessDialog({
  item,
  onOpenChange,
  onTaskStarted,
}: RemoveAccountAccessDialogProps) {
  const { t, locale } = useI18n();
  const removeAccessMutation = useMutation(removeAccountAccessMutationOptions());
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setError(null);
  }, [item?.account?.id, item?.id]);

  const accountId = item?.account?.id;
  const accountLabel = item ? getAccountLabel(item) : "";
  const systemName = item?.system.name ?? "";

  const handleConfirm = () => {
    if (!item || accountId === undefined) return;
    setError(null);
    removeAccessMutation.mutate(accountId, {
      onSuccess: (accepted) => {
        onTaskStarted(accountId, accepted.taskId, item);
        onOpenChange(false);
      },
      onError: (err) => {
        setError(getErrorDisplay(err, locale).description);
      },
    });
  };

  return (
    <ConfirmDialog
      open={item !== null && accountId !== undefined}
      onOpenChange={(next) => {
        if (!removeAccessMutation.isPending) {
          onOpenChange(next);
        }
      }}
      title={t("drift.removeAccountAccess.title", { account: accountLabel })}
      description={t("drift.removeAccountAccess.description", {
        system: systemName,
        account: accountLabel,
      })}
      confirmLabel={t("drift.removeAccountAccess.confirm")}
      cancelLabel={t("common.keep")}
      intent="destructive"
      busy={removeAccessMutation.isPending}
      busyLabel={t("common.sending")}
      error={error ?? undefined}
      onConfirm={handleConfirm}
    >
      {item?.effectiveMode === "observe" ? (
        <p className="hint">{t("drift.observeNoAutoRemove")}</p>
      ) : null}
    </ConfirmDialog>
  );
}

export interface LinkPersonDialogProps {
  item: DriftItem | null;
  onOpenChange: (open: boolean) => void;
}

export function LinkPersonDialog({ item, onOpenChange }: LinkPersonDialogProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const meQuery = useQuery(meQueryOptions());
  const linkMutation = useMutation(linkExternalAccountMutationOptions());

  const account = item?.account;
  const accountEmail = account?.email?.trim();
  const accountLabel = item ? getAccountLabel(item) : "";
  const systemName = item?.system.name ?? "";

  const peopleQuery = useQuery({
    ...peopleListQueryOptions({ email: accountEmail, status: "active" }),
    enabled: Boolean(item && account && accountEmail),
  });

  const matchingPeople = useMemo(() => {
    if (!accountEmail) return [];
    const normalizedEmail = accountEmail.toLowerCase();
    const myPersonId = meQuery.data?.person.id;
    return (peopleQuery.data?.items ?? []).filter(
      (person) =>
        person.email?.trim().toLowerCase() === normalizedEmail &&
        (myPersonId === undefined || person.id !== myPersonId),
    );
  }, [accountEmail, meQuery.data?.person.id, peopleQuery.data?.items]);

  const [submitError, setSubmitError] = useState<string | null>(null);

  const linkSchema = useMemo(
    () =>
      z.object({
        personId: z
          .number()
          .int()
          .positive({ message: t("drift.link.selectError") }),
      }),
    [t],
  );

  const form = useForm({
    defaultValues: {
      personId: 0,
    },
    validators: {
      onSubmit: ({ value }) => {
        const parsed = linkSchema.safeParse(value);
        if (parsed.success) return undefined;
        return {
          fields: {
            personId: parsed.error.issues[0]?.message ?? t("drift.link.selectError"),
          },
        };
      },
    },
    onSubmit: async ({ value }) => {
      if (!account) return;
      setSubmitError(null);
      try {
        await linkMutation.mutateAsync({
          id: account.id,
          body: { personId: value.personId },
        });
        const chosen: PersonDirectoryItem | undefined = matchingPeople.find(
          (p) => p.id === value.personId,
        );
        await queryClient.invalidateQueries({ queryKey: driftKeys.all });
        toast.showSuccess(
          t("drift.link.toast", { person: chosen?.fullName ?? String(value.personId) }),
        );
        onOpenChange(false);
      } catch (err) {
        setSubmitError(getErrorDisplay(err, locale).description);
      }
    },
  });

  useEffect(() => {
    setSubmitError(null);
    const firstId = matchingPeople[0]?.id ?? 0;
    form.reset({ personId: firstId });
  }, [item?.id, matchingPeople, form]);

  return (
    <FormDialog
      open={item !== null}
      onOpenChange={(next) => {
        if (!linkMutation.isPending) {
          onOpenChange(next);
        }
      }}
      title={t("drift.link.title", { account: accountLabel })}
      description={
        accountEmail
          ? t("drift.link.description", { email: accountEmail })
          : t("drift.link.noEmailDescription")
      }
    >
      {!accountEmail ? (
        <div className="col gap-ui-12">
          <p className="sm mu">{t("drift.link.noEmailBody", { system: systemName })}</p>
          <div className="dialog-actions">
            <Link to={"/onboarding" as "/"} className="btn s">
              {t("drift.link.openOnboarding")}
            </Link>
            <Button variant="secondary" size="md" onClick={() => onOpenChange(false)}>
              {t("common.close")}
            </Button>
          </div>
        </div>
      ) : peopleQuery.isLoading ? (
        <SkeletonRows rows={2} />
      ) : peopleQuery.isError ? (
        <div className="col gap-ui-12">
          <p className="b">{t("state.loadErrorTitle")}</p>
          <p className="sm err-tx">{getErrorDisplay(peopleQuery.error, locale).description}</p>
          <div className="dialog-actions">
            <Button variant="secondary" size="md" onClick={() => onOpenChange(false)}>
              {t("common.close")}
            </Button>
            <Button
              variant="primary"
              size="md"
              busy={peopleQuery.isFetching}
              busyLabel={t("common.retry")}
              onClick={() => void peopleQuery.refetch()}
            >
              {t("common.retry")}
            </Button>
          </div>
        </div>
      ) : matchingPeople.length === 0 ? (
        <div className="col gap-ui-12">
          <p className="b">{t("drift.link.noMatchesTitle")}</p>
          <p className="sm mu">
            {t("drift.link.noMatchesBody", { email: accountEmail, system: systemName })}
          </p>
          <div className="dialog-actions">
            <Link to={"/onboarding" as "/"} className="btn s">
              {t("drift.link.openOnboarding")}
            </Link>
            <Button variant="secondary" size="md" onClick={() => onOpenChange(false)}>
              {t("common.close")}
            </Button>
          </div>
        </div>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            e.stopPropagation();
            void form.handleSubmit();
          }}
        >
          <form.Field name="personId">
            {(field) => {
              const fieldError = field.state.meta.errors[0];
              return (
                <div className="col gap-ui-8">
                  <span className="lab">{t("drift.link.fieldLabel")}</span>
                  <div className="col" role="radiogroup" aria-label={t("drift.link.fieldLabel")}>
                    {matchingPeople.map((person) => {
                      const selected = field.state.value === person.id;
                      return (
                        <label
                          key={person.id}
                          className={selected ? "opt sunk p-ui-8" : "opt p-ui-8"}
                        >
                          <input
                            type="radio"
                            name="linkPersonId"
                            className={
                              selected ? "rd on appearance-none m-0" : "rd appearance-none m-0"
                            }
                            checked={selected}
                            onChange={() => field.handleChange(person.id)}
                          />
                          <Avatar seed={person.login} size={24} />
                          <span className="col min-w-0">
                            <span className="b cut" title={person.fullName}>
                              {person.fullName}
                            </span>
                            <span className="sm mu mono cut" title={person.login}>
                              {person.login}
                            </span>
                          </span>
                        </label>
                      );
                    })}
                  </div>
                  {fieldError ? <p className="hint err-tx">{String(fieldError)}</p> : null}
                </div>
              );
            }}
          </form.Field>

          {submitError ? <p className="hint err-tx">{submitError}</p> : null}

          <div className="dialog-actions">
            <Button
              variant="secondary"
              size="md"
              disabled={linkMutation.isPending}
              onClick={() => onOpenChange(false)}
            >
              {t("common.back")}
            </Button>
            <Button
              type="submit"
              variant="primary"
              size="md"
              busy={linkMutation.isPending}
              busyLabel={t("common.sending")}
            >
              {t("drift.link.confirm")}
            </Button>
          </div>
        </form>
      )}
    </FormDialog>
  );
}
