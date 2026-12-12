import type { MeResponse, OffboardingPlan, PeopleListResponse, PersonCard } from "@dopusk/contract";
import { formatDateTime } from "@dopusk/i18n";
import {
  Banner,
  Button,
  ConfirmDialog,
  SelectField,
  type SelectOption,
  TextField,
  useToast,
} from "@dopusk/ui";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { ApiError, getErrorDisplay } from "../../../lib/errors";
import { useI18n } from "../../../lib/i18n";
import {
  adminSettingsQueryOptions,
  approveOffboardMutationOptions,
  cancelOffboardMutationOptions,
  peopleKeys,
  peopleListQueryOptions,
  personDetailQueryOptions,
  rejectOffboardMutationOptions,
  requestKeys,
  rescheduleOffboardMutationOptions,
} from "../../../services";
import { replaceTransferRecipient } from "./offboardingPlanHelpers";

type PlanDialog = "reject" | "cancel" | "reschedule" | null;

const BLOCKED_KEYS = {
  last_admin: "offboarding.plan.blocked.last_admin",
  successor_disabled: "offboarding.plan.blocked.successor_disabled",
  successor_merged: "offboarding.plan.blocked.successor_merged",
  transfer_invalid: "offboarding.plan.blocked.transfer_invalid",
} as const;

export interface OffboardingPlanBannerProps {
  card: PersonCard;
  plan: OffboardingPlan;
  me: MeResponse | undefined;
  isOwnPage: boolean;
}

export function OffboardingPlanBanner({ card, plan, me, isOwnPage }: OffboardingPlanBannerProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const approveMutation = useMutation(approveOffboardMutationOptions());
  const rejectMutation = useMutation(rejectOffboardMutationOptions());
  const cancelMutation = useMutation(cancelOffboardMutationOptions());
  const rescheduleMutation = useMutation(rescheduleOffboardMutationOptions());

  const [dialog, setDialog] = useState<PlanDialog>(null);
  const [note, setNote] = useState("");
  const [scheduleAt, setScheduleAt] = useState("");
  const [newOwnerId, setNewOwnerId] = useState("");
  const [serverError, setServerError] = useState<string | null>(null);

  const { person } = card;
  const pending = plan.status === "pending_approval";
  const blockedBySuccessor =
    plan.blockedReason === "successor_disabled" || plan.blockedReason === "successor_merged";
  const transferInvalid = plan.blockedReason === "transfer_invalid";
  const needsOwner = blockedBySuccessor || transferInvalid;
  const canDecide = pending && me?.person.id !== plan.initiatedBy.id;
  const transfer = plan.ownershipTransfer;
  const recipientIds = Array.from(
    new Set([
      ...(transfer?.defaultToPersonId !== undefined ? [transfer.defaultToPersonId] : []),
      ...(transfer?.systems?.map((entry) => entry.toPersonId) ?? []),
      ...(transfer?.entitlements?.map((entry) => entry.toPersonId) ?? []),
      ...(transfer?.serviceIdentities?.map((entry) => entry.toPersonId) ?? []),
    ]),
  );
  const knownPeople = [
    card.person,
    plan.initiatedBy,
    plan.approvedBy,
    plan.blockedPerson,
    me?.person,
    ...queryClient
      .getQueriesData<PeopleListResponse>({ queryKey: ["people", "list"] })
      .flatMap(([, data]) => data?.items ?? []),
  ];
  const recipientQueries = useQueries({
    queries: recipientIds.map((id) => ({
      ...personDetailQueryOptions(id),
      enabled: !knownPeople.some((person) => person?.id === id),
      retry: false,
    })),
  });
  const recipientsLoading = recipientQueries.some((query) => query.isFetching);
  const recipientName = (id: number) =>
    knownPeople.find((person) => person?.id === id)?.fullName ??
    recipientQueries[recipientIds.indexOf(id)]?.data?.person.fullName ??
    t("offboarding.plan.transferPersonId", { id });
  const handoff = transfer
    ? [
        ...(transfer.defaultToPersonId !== undefined
          ? [
              t("offboarding.plan.transferDefault", {
                person: recipientName(transfer.defaultToPersonId),
              }),
            ]
          : []),
        ...(transfer.systems?.map((entry) =>
          t("offboarding.plan.transferSystem", {
            system:
              card.ownedSystems?.find((system) => system.code === entry.systemCode)?.name ??
              entry.systemCode,
            person: recipientName(entry.toPersonId),
          }),
        ) ?? []),
        ...(transfer.entitlements?.map((entry) =>
          t("offboarding.plan.transferResource", {
            resource:
              card.owns.find((item) => item.id === entry.entitlementId)?.name ??
              String(entry.entitlementId),
            person: recipientName(entry.toPersonId),
          }),
        ) ?? []),
        ...(transfer.serviceIdentities?.map((entry) =>
          t("offboarding.plan.transferServiceIdentity", {
            identity:
              card.serviceIdentities?.find((item) => item.id === entry.personId)?.fullName ??
              String(entry.personId),
            person: recipientName(entry.toPersonId),
          }),
        ) ?? []),
      ]
    : [];

  const peopleQuery = useQuery({
    ...peopleListQueryOptions({ status: "active", limit: 100 }),
    enabled: dialog === "reschedule" && needsOwner,
  });
  const settingsQuery = useQuery({
    ...adminSettingsQueryOptions(),
    enabled: dialog === "reschedule",
  });
  const hasServiceIdentityHandoff =
    (transfer?.serviceIdentities?.length ?? 0) > 0 ||
    (card.serviceIdentities ?? []).some((item) => item.status !== "disabled");
  const ownerOptions = useMemo<SelectOption[]>(
    () =>
      (peopleQuery.data?.items ?? [])
        .filter(
          (item) =>
            item.status === "active" &&
            !item.mergedInto &&
            item.id !== person.id &&
            (!hasServiceIdentityHandoff || item.kind === "employee" || item.kind === "guest"),
        )
        .map((item) => ({ value: String(item.id), label: `${item.fullName} (${item.login})` })),
    [hasServiceIdentityHandoff, peopleQuery.data?.items, person.id],
  );

  useEffect(() => {
    if (dialog === null) return;
    setNote("");
    setScheduleAt("");
    setNewOwnerId("");
    setServerError(null);
  }, [dialog]);

  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: peopleKeys.all }),
      queryClient.invalidateQueries({ queryKey: requestKeys.all }),
    ]);

  const run = async (action: () => Promise<unknown>, toastKey: ToastKey) => {
    setServerError(null);
    try {
      await action();
      await refresh();
      setDialog(null);
      toast.showSuccess(t(toastKey, { person: person.fullName }));
    } catch (err) {
      const message =
        toastKey === "offboarding.plan.toastApproved" &&
        err instanceof ApiError &&
        err.reason === "stale_revision"
          ? t("offboarding.plan.changed")
          : toastKey === "offboarding.plan.toastApproved" &&
              err instanceof ApiError &&
              err.reason === "own_request"
            ? t("offboarding.plan.ownApproval")
            : getErrorDisplay(err, locale).description;
      if (dialog === null) {
        toast.showConflict(message);
      } else {
        setServerError(message);
      }
      void queryClient.invalidateQueries({ queryKey: peopleKeys.detail(person.id) });
    }
  };

  const decisionBody = note.trim() === "" ? {} : { note: note.trim() };
  const scheduleValue = scheduleAt === "" ? null : new Date(scheduleAt);
  const scheduleValid = scheduleValue !== null && !Number.isNaN(scheduleValue.getTime());
  const ownerRequired = needsOwner && newOwnerId === "";

  const noteField = (
    <TextField
      id="offboard-plan-note"
      label={t("offboarding.plan.noteLabel")}
      value={note}
      onChange={(e) => setNote(e.target.value)}
    />
  );

  return (
    <>
      <PlanText
        plan={plan}
        handoff={handoff}
        tone={plan.blockedReason ? "err" : "warn"}
        action={
          isOwnPage ? undefined : (
            <span className="row gap-ui-8 flex-wrap">
              {canDecide ? (
                <Button
                  variant="primary"
                  size="sm"
                  busy={approveMutation.isPending}
                  disabled={recipientsLoading}
                  onClick={() =>
                    void run(
                      () =>
                        approveMutation.mutateAsync({
                          id: person.id,
                          body: {
                            planId: plan.id,
                            effectiveAt: plan.effectiveAt ?? null,
                            ownershipTransfer: plan.ownershipTransfer ?? null,
                          },
                        }),
                      "offboarding.plan.toastApproved",
                    )
                  }
                >
                  {t("offboarding.plan.approve")}
                </Button>
              ) : null}
              {canDecide ? (
                <Button variant="secondary" size="sm" onClick={() => setDialog("reject")}>
                  {t("offboarding.plan.reject")}
                </Button>
              ) : null}
              {pending ? null : (
                <Button variant="secondary" size="sm" onClick={() => setDialog("reschedule")}>
                  {t("offboarding.plan.reschedule")}
                </Button>
              )}
              <Button variant="danger" size="sm" onClick={() => setDialog("cancel")}>
                {t("offboarding.plan.cancel")}
              </Button>
            </span>
          )
        }
      />

      <ConfirmDialog
        open={dialog === "reject"}
        onOpenChange={(open) => setDialog(open ? "reject" : null)}
        title={t("offboarding.plan.rejectDialog.title", { person: person.fullName })}
        description={t("offboarding.plan.rejectDialog.description")}
        confirmLabel={t("offboarding.plan.reject")}
        cancelLabel={t("common.keep")}
        intent="destructive"
        busy={rejectMutation.isPending}
        error={serverError ?? undefined}
        onConfirm={() =>
          void run(
            () => rejectMutation.mutateAsync({ id: person.id, body: decisionBody }),
            "offboarding.plan.toastRejected",
          )
        }
      >
        {noteField}
      </ConfirmDialog>

      <ConfirmDialog
        open={dialog === "cancel"}
        onOpenChange={(open) => setDialog(open ? "cancel" : null)}
        title={t("offboarding.plan.cancelDialog.title", { person: person.fullName })}
        description={t("offboarding.plan.cancelDialog.description")}
        confirmLabel={t("offboarding.plan.cancel")}
        cancelLabel={t("common.keep")}
        intent="destructive"
        busy={cancelMutation.isPending}
        error={serverError ?? undefined}
        onConfirm={() =>
          void run(
            () => cancelMutation.mutateAsync({ id: person.id, body: decisionBody }),
            "offboarding.plan.toastCancelled",
          )
        }
      >
        {noteField}
      </ConfirmDialog>

      <ConfirmDialog
        open={dialog === "reschedule"}
        onOpenChange={(open) => setDialog(open ? "reschedule" : null)}
        title={t("offboarding.plan.rescheduleDialog.title", { person: person.fullName })}
        description={
          settingsQuery.data?.settings.offboardingRequiresApproval !== false
            ? t("offboarding.dialog.approvalNote")
            : t("offboarding.plan.rescheduleDialog.description")
        }
        confirmLabel={t("offboarding.plan.reschedule")}
        cancelLabel={t("common.keep")}
        busy={rescheduleMutation.isPending}
        confirmDisabled={!scheduleValid || ownerRequired || !settingsQuery.data}
        error={
          serverError ??
          (settingsQuery.isError
            ? getErrorDisplay(settingsQuery.error, locale).description
            : undefined)
        }
        onConfirm={() => {
          if (!scheduleValue || !scheduleValid) return;
          // A handoff that no longer holds is replaced by one owner for everything the person owns.
          const ownershipTransfer =
            blockedBySuccessor && plan.blockedPerson
              ? replaceTransferRecipient(
                  plan.ownershipTransfer,
                  plan.blockedPerson.id,
                  Number(newOwnerId),
                )
              : transferInvalid
                ? { defaultToPersonId: Number(newOwnerId) }
                : undefined;
          void run(async () => {
            const updated = await rescheduleMutation.mutateAsync({
              id: person.id,
              body: {
                effectiveAt: scheduleValue.toISOString(),
                ...(ownershipTransfer ? { ownershipTransfer } : {}),
              },
            });
            queryClient.setQueryData<PersonCard>(peopleKeys.detail(person.id), (current) => {
              if (!current) return current;
              if (updated.status === "pending_approval" || updated.status === "scheduled") {
                return { ...current, offboardingPlan: updated };
              }
              const { offboardingPlan: _plan, ...withoutPlan } = current;
              return withoutPlan;
            });
          }, "offboarding.plan.toastRescheduled");
        }}
      >
        <div className="col gap-ui-12">
          <TextField
            id="offboard-plan-reschedule-at"
            type="datetime-local"
            label={t("offboarding.dialog.scheduleLabel")}
            hint={t("offboarding.dialog.scheduleHint")}
            value={scheduleAt}
            onChange={(e) => setScheduleAt(e.target.value)}
          />
          {needsOwner ? (
            <SelectField
              id="offboard-plan-new-owner"
              label={t(
                transferInvalid
                  ? "offboarding.plan.rescheduleDialog.ownerAll"
                  : "offboarding.plan.rescheduleDialog.owner",
              )}
              options={ownerOptions}
              value={newOwnerId}
              onValueChange={setNewOwnerId}
            />
          ) : null}
        </div>
      </ConfirmDialog>
    </>
  );
}

type ToastKey =
  | "offboarding.plan.toastApproved"
  | "offboarding.plan.toastRejected"
  | "offboarding.plan.toastCancelled"
  | "offboarding.plan.toastRescheduled";

function PlanText({
  plan,
  handoff,
  tone,
  action,
}: {
  plan: OffboardingPlan;
  handoff: string[];
  tone: "warn" | "err";
  action?: ReactNode;
}) {
  const { t, locale } = useI18n();
  const date = plan.effectiveAt ? formatDateTime(plan.effectiveAt, locale) : null;
  const body = plan.blockedReason
    ? t(BLOCKED_KEYS[plan.blockedReason], {
        status: t("offboarding.plan.statusBlocked"),
        person: plan.blockedPerson?.fullName ?? "",
      })
    : plan.status === "pending_approval"
      ? [
          t("offboarding.plan.pendingBody", {
            status: t("offboarding.plan.statusPending"),
            by: plan.initiatedBy.fullName,
          }),
          date ? t("offboarding.plan.pendingDate", { date }) : null,
        ]
          .filter(Boolean)
          .join(" ")
      : t("offboarding.plan.scheduledBody", {
          status: t("offboarding.plan.statusScheduled"),
          date: date ?? "",
        });

  return (
    <Banner tone={tone} action={action}>
      <span>{body}</span>
      {handoff.length > 0 ? ` ${t("offboarding.plan.transferTitle")} ${handoff.join("; ")}` : null}
    </Banner>
  );
}
