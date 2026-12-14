import type {
  ConnectorErrorReason,
  ReconcileMode,
  RequestDetail,
  RequestItemDetail,
} from "@dopusk/contract";
import { formatDateTime } from "@dopusk/i18n";
import { getReasonText } from "@dopusk/i18n/client";
import {
  ActivityLog,
  Button,
  ChevronDownIcon,
  EmptyState,
  MiniProgress,
  MoreHorizontalIcon,
  PageHead,
  PageHeadSkeleton,
  Panel,
  PanelBody,
  PanelFooter,
  PanelHeader,
  PopoverMenu,
  SkeletonRows,
  StatusBadge,
  type SummarySegment,
  SystemMark,
  Tag,
  UserCogIcon,
  UsersIcon,
  useToast,
} from "@dopusk/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Fragment, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import { SpaHrefLink } from "../../lib/SpaHrefLink";
import { useApplyWait } from "../../lib/useApplyWait";
import {
  adminSystemsQueryOptions,
  archiveRequestMutationOptions,
  cancelRequestItemMutationOptions,
  cancelRequestMutationOptions,
  canRequestForOthers,
  closeGrantMutationOptions,
  decideRequestItemMutationOptions,
  grantKeys,
  meQueryOptions,
  peopleKeys,
  requestDetailQueryOptions,
  requestKeys,
  retryGrantMutationOptions,
  retryRequestOffboardingMutationOptions,
  useEffectiveSettings,
} from "../../services";
import { type EntityLinkViewer, linkInText, PersonLink, ResourceLink } from "../links";
import { summarizeOffboarding } from "../offboarding";
import {
  getOnboardingBeneficiaryStatusBadge,
  getOnboardingPageLead,
  OnboardingNowAccountRow,
  OnboardingStepsPanel,
} from "../onboarding/OnboardingRequestSection";
import { BlockErrorState, LostConnectionBanner } from "../shell/StateScreens";
import { useJobPoll } from "../tasks/useJobPoll";
import { ItemStageTimeline } from "./ItemStageTimeline";
import { buildItemStages } from "./itemStages";
import {
  getOffboardingPageSummary,
  OffboardingNowContent,
  OffboardingRequestSteps,
} from "./OffboardingRequestSection";
import {
  ApproveItemsDialog,
  ArchiveRequestDialog,
  CancelItemDialog,
  CancelRequestDialog,
  CloseFailedItemDialog,
  RejectItemDialog,
} from "./RequestActionDialogs";
import {
  buildRequestActivity,
  formatActivityShowMoreLabel,
  formatAllGrantedLabel,
  formatAttemptsCount,
  formatCurrentApprovers,
  formatRequestDetailTitle,
  formatRequestItemLevel,
  formatRequestNumber,
  formatRequestNumberPrefix,
  formatSummaryGrantedUnit,
  getApproversEscalation,
  getConnectorReasonDetail,
  getFailedReasonFromItem,
  getItemStatusBadgeProps,
  getRequestTypeLabel,
} from "./requestFormatters";

export interface RequestDetailViewProps {
  requestId: number;
}

function CurrentApprovers({ item, viewer }: { item: RequestItemDetail; viewer: EntityLinkViewer }) {
  const { t } = useI18n();
  const approvers = item.currentApprovers;
  const people = approvers?.people?.filter((person) => person.fullName) ?? [];
  if (!approvers || approvers.noApprover || people.length === 0) {
    return formatCurrentApprovers(item, t);
  }

  const names = people.map((person, index) => (
    <Fragment key={person.id}>
      {index > 0 ? ", " : null}
      <PersonLink
        person={person}
        viewer={viewer}
        avatarSize={index < 2 ? 24 : undefined}
        variant="inline"
      />
    </Fragment>
  ));
  if (approvers.kind === "admins") {
    return (
      <>
        {t("requests.nowDecideAdmins")} · {names}
      </>
    );
  }
  const key =
    approvers.kind === "owners_or_admins"
      ? "requests.nowDecideOwnersOrAdmins"
      : "requests.nowDecideOwners";
  return linkInText(t(key), "owners", names);
}

function CatalogCartLink({
  itemIds,
  className,
  children,
}: {
  itemIds: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <SpaHrefLink
      href={`/catalog?panel=cart&items=${encodeURIComponent(itemIds)}`}
      className={className}
    >
      {children}
    </SpaHrefLink>
  );
}

function GrantTaskPoller({
  grantId,
  taskId,
  resourceName,
  mode,
  onDone,
  onFailed,
}: {
  grantId: number;
  taskId: number;
  resourceName: string;
  mode: "retry" | "close";
  onDone: (grantId: number, resourceName: string, mode: "retry" | "close") => void;
  onFailed: (grantId: number, mode: "retry" | "close", reason: ConnectorErrorReason) => void;
}) {
  useJobPoll({
    taskId,
    onSuccess: () => onDone(grantId, resourceName, mode),
    onError: (task) => onFailed(grantId, mode, task?.error ?? "unknown"),
  });
  return null;
}

function AdminFailureGuidance({
  reason,
  actionText,
}: {
  reason: ConnectorErrorReason;
  actionText?: string;
}) {
  const { t } = useI18n();
  const showCatalogLink = reason === "group_missing" || reason === "role_missing";
  const showSystemsLink =
    reason === "account_missing" ||
    reason === "system_denied" ||
    reason === "system_unavailable" ||
    reason === "mail_not_configured";

  return (
    <div className="row gap-ui-8 flex-wrap">
      {actionText ? <span className="sm mu">{actionText}</span> : null}
      {showCatalogLink ? (
        <Link to="/catalog" search={{ tab: "manage" }} className="sm">
          {t("requests.openCatalogAdmin")}
        </Link>
      ) : showSystemsLink ? (
        <Link to="/admin/systems" className="sm">
          {t("requests.openSystemsAdmin")}
        </Link>
      ) : null}
    </div>
  );
}

export function RequestDetailView({ requestId }: RequestDetailViewProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();

  const meQuery = useQuery(meQueryOptions());
  const settingsQuery = useEffectiveSettings();
  const [retryOffboardingWaiting, setRetryOffboardingWaiting] = useState(false);
  const [retryOffboardingError, setRetryOffboardingError] = useState<string | undefined>();

  const offboardingWaitInterval = useApplyWait<RequestDetail>({
    key: requestId,
    isPending: (data) => {
      if (data?.kind !== "offboarding") return false;
      if (retryOffboardingWaiting) return true;
      if (data.offboarding) {
        return summarizeOffboarding({ ...data.offboarding, status: data.status }).isInProgress;
      }
      return data.status === "in_progress" || data.status === "pending";
    },
  });

  const detailQuery = useQuery({
    ...requestDetailQueryOptions(requestId),
    enabled: Number.isInteger(requestId) && requestId > 0,
    refetchInterval: (q) => {
      const data = q.state.data;
      if (!data) return false;
      if (data.kind === "offboarding") {
        return offboardingWaitInterval(q);
      }
      const hasUnfinishedItem = data.items.some(
        (item) => item.status === "pending" || item.status === "approved",
      );
      const hasUnfinishedAccount =
        data.accountStep?.status === "awaiting_approval" || data.accountStep?.status === "creating";
      return hasUnfinishedItem || hasUnfinishedAccount ? 5_000 : false;
    },
    refetchIntervalInBackground: false,
  });

  const archiveMutation = useMutation(archiveRequestMutationOptions());
  const cancelRequestMutation = useMutation(cancelRequestMutationOptions());
  const cancelItemMutation = useMutation(cancelRequestItemMutationOptions());
  const decideMutation = useMutation(decideRequestItemMutationOptions());
  const retryGrantMutation = useMutation(retryGrantMutationOptions());
  const closeGrantMutation = useMutation(closeGrantMutationOptions());
  const retryOffboardingMutation = useMutation(retryRequestOffboardingMutationOptions());

  const [cancelRequestOpen, setCancelRequestOpen] = useState(false);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [archiveError, setArchiveError] = useState<string | undefined>();
  const [cancelRequestError, setCancelRequestError] = useState<string | undefined>(undefined);
  const [cancelItemTarget, setCancelItemTarget] = useState<RequestItemDetail | null>(null);
  const [cancelItemError, setCancelItemError] = useState<string | undefined>(undefined);
  const [rejectTarget, setRejectTarget] = useState<RequestItemDetail | null>(null);
  const [rejectError, setRejectError] = useState<string | undefined>(undefined);
  const [closeTarget, setCloseTarget] = useState<RequestItemDetail | null>(null);
  const [closeError, setCloseError] = useState<string | undefined>(undefined);
  const [approvalTargets, setApprovalTargets] = useState<RequestItemDetail[]>([]);
  const [approvalError, setApprovalError] = useState<string | undefined>();
  const [approving, setApproving] = useState(false);
  const [retryingGrantId, setRetryingGrantId] = useState<number | null>(null);
  const [expandedOverrides, setExpandedOverrides] = useState<Record<number, boolean>>({});
  const [showAllActivity, setShowAllActivity] = useState(false);
  const [grantTasks, setGrantTasks] = useState<
    Record<number, { taskId: number; resourceName: string; mode: "retry" | "close" }>
  >({});
  const [itemActionErrors, setItemActionErrors] = useState<Record<number, string>>({});
  const [grantTaskErrors, setGrantTaskErrors] = useState<Record<number, string>>({});

  const me = meQuery.data;
  const isAdmin = me?.role === "admin";
  const effectiveSettings = settingsQuery.data;
  const linkViewer = { me, settings: effectiveSettings };
  const detail = detailQuery.data;

  const adminSystemsQuery = useQuery({
    ...adminSystemsQueryOptions(),
    enabled: isAdmin && detail?.kind === "offboarding",
  });
  const systemCeilings = useMemo(() => {
    const map = new Map<string, ReconcileMode>();
    for (const sys of adminSystemsQuery.data?.items ?? []) {
      map.set(sys.code, sys.effectiveCeiling);
    }
    return map;
  }, [adminSystemsQuery.data]);

  const prevOffboardingStatusRef = useRef<RequestDetail["status"] | undefined>(undefined);
  useEffect(() => {
    if (detail?.kind !== "offboarding") {
      prevOffboardingStatusRef.current = undefined;
      return;
    }
    const prev = prevOffboardingStatusRef.current;
    prevOffboardingStatusRef.current = detail.status;
    if (
      (prev === "in_progress" || prev === "pending") &&
      (detail.status === "completed" || detail.status === "failed")
    ) {
      void queryClient.invalidateQueries({ queryKey: requestKeys.list() });
      void queryClient.invalidateQueries({ queryKey: peopleKeys.all });
      void queryClient.invalidateQueries({ queryKey: grantKeys.all });
    }
  }, [detail, queryClient]);

  const invalidateRequestQueries = () => {
    void queryClient.invalidateQueries({ queryKey: requestKeys.detail(requestId) });
    void queryClient.invalidateQueries({ queryKey: requestKeys.all });
  };

  const handleRetryOffboarding = () => {
    if (detail?.kind !== "offboarding") return;
    setRetryOffboardingError(undefined);
    retryOffboardingMutation.mutate(requestId, {
      onSuccess: async (res) => {
        setRetryOffboardingWaiting(true);
        toast.showSuccess(t("offboarding.toastRetryStarted", { count: res.tasks.length }));
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: requestKeys.detail(requestId) }),
          queryClient.invalidateQueries({ queryKey: ["requests", "list"] }),
          queryClient.invalidateQueries({ queryKey: peopleKeys.all }),
          queryClient.invalidateQueries({ queryKey: grantKeys.all }),
        ]);
        setRetryOffboardingWaiting(false);
      },
      onError: (err) => {
        setRetryOffboardingWaiting(false);
        const display = getErrorDisplay(err, locale);
        if (err instanceof ApiError && err.is("conflict")) {
          toast.showConflict(display.description);
        } else {
          setRetryOffboardingError(display.description);
        }
        invalidateRequestQueries();
      },
    });
  };

  const clearItemActionError = (itemId: number) => {
    setItemActionErrors((prev) => {
      if (!(itemId in prev)) return prev;
      const next = { ...prev };
      delete next[itemId];
      return next;
    });
  };

  const clearGrantTaskError = (grantId: number) => {
    setGrantTaskErrors((prev) => {
      if (!(grantId in prev)) return prev;
      const next = { ...prev };
      delete next[grantId];
      return next;
    });
  };

  const handleCancelRequest = (comment: string | undefined) => {
    setCancelRequestError(undefined);
    cancelRequestMutation.mutate(
      { id: requestId, body: comment ? { comment } : {} },
      {
        onSuccess: (updated) => {
          queryClient.setQueryData<RequestDetail>(requestKeys.detail(requestId), (current) =>
            current
              ? {
                  ...updated,
                  items: updated.items.map((item) => ({
                    ...item,
                    timeline:
                      current.items.find((previous) => previous.id === item.id)?.timeline ??
                      item.timeline,
                  })),
                }
              : updated,
          );
          invalidateRequestQueries();
          setCancelRequestOpen(false);
          toast.showSuccess(
            t("requests.toastRequestCancelled", { id: formatRequestNumber(requestId) }),
          );
        },
        onError: (err) => {
          const display = getErrorDisplay(err, locale);
          if (err instanceof ApiError && err.is("conflict")) {
            setCancelRequestOpen(false);
            toast.showConflict(display.description);
            invalidateRequestQueries();
            return;
          }
          if (err instanceof ApiError && err.is("forbidden")) {
            invalidateRequestQueries();
          }
          setCancelRequestError(display.description);
        },
      },
    );
  };

  const handleArchive = (comment: string | undefined) => {
    setArchiveError(undefined);
    archiveMutation.mutate(
      { id: requestId, body: comment ? { comment } : {} },
      {
        onSuccess: (updated) => {
          queryClient.setQueryData<RequestDetail>(requestKeys.detail(requestId), (current) =>
            current
              ? { ...current, archivedAt: updated.archivedAt, canArchive: updated.canArchive }
              : updated,
          );
          invalidateRequestQueries();
          void queryClient.invalidateQueries({ queryKey: ["admin", "audit"] });
          setArchiveOpen(false);
          toast.showSuccess(t("requests.archiveSuccess"));
        },
        onError: (error) => {
          setArchiveError(getErrorDisplay(error, locale).description);
          invalidateRequestQueries();
        },
      },
    );
  };

  const handleCancelItem = (comment: string | undefined) => {
    if (!cancelItemTarget) return;
    const targetId = cancelItemTarget.id;
    const itemName = cancelItemTarget.entitlement.name;
    setCancelItemError(undefined);
    clearItemActionError(targetId);
    cancelItemMutation.mutate(
      { id: targetId, body: comment ? { comment } : {} },
      {
        onSuccess: () => {
          invalidateRequestQueries();
          setCancelItemTarget(null);
          toast.showSuccess(t("requests.toastItemCancelled", { resource: itemName }));
        },
        onError: (err) => {
          const display = getErrorDisplay(err, locale);
          if (err instanceof ApiError && err.is("conflict")) {
            setCancelItemTarget(null);
            toast.showConflict(display.description);
            invalidateRequestQueries();
            return;
          }
          if (err instanceof ApiError && err.is("forbidden")) {
            invalidateRequestQueries();
          }
          setCancelItemError(display.description);
        },
      },
    );
  };

  const handleApproveItems = async (comment: string | undefined) => {
    if (!detail || approving || approvalTargets.length === 0) return;
    setApproving(true);
    setApprovalError(undefined);
    const single = approvalTargets.length === 1 ? approvalTargets[0] : undefined;
    let singleConflict = false;
    const decidedIds = new Set<number>();
    const errors: Record<number, string> = {};
    for (const item of approvalTargets) {
      if (decidedIds.has(item.id)) continue;
      clearItemActionError(item.id);
      const current = queryClient
        .getQueryData<RequestDetail>(requestKeys.detail(requestId))
        ?.items.find((candidate) => candidate.id === item.id);
      if (!current?.canDecide || current.currentStep !== item.currentStep) {
        errors[item.id] = t("requests.approvalChanged");
        continue;
      }
      try {
        const res = await decideMutation.mutateAsync({
          id: item.id,
          body: comment ? { decision: "approved", comment } : { decision: "approved" },
        });
        decidedIds.add(item.id);
        for (const id of res.decidedItemIds ?? []) {
          decidedIds.add(id);
        }
      } catch (error) {
        errors[item.id] = getErrorDisplay(error, locale).description;
        if (single) {
          singleConflict = error instanceof ApiError && error.is("conflict");
        }
      }
    }
    await queryClient.invalidateQueries({ queryKey: requestKeys.all });
    setApproving(false);

    if (single) {
      const error = errors[single.id];
      if (error && !singleConflict) {
        setApprovalError(error);
        return;
      }
      setApprovalTargets([]);
      if (error) {
        toast.showConflict(error);
      } else {
        toast.showSuccess(
          t("requests.toastApproved", {
            resource: single.entitlement.name,
            person: detail.beneficiary.fullName,
          }),
        );
      }
      return;
    }
    setApprovalTargets([]);
    const failed = Object.values(errors);
    if (failed.length > 0) {
      setItemActionErrors((prev) => ({ ...prev, ...errors }));
    }
    const result = t("approvals.bulkResultApproved", {
      ok: approvalTargets.length - failed.length,
      total: approvalTargets.length,
    });
    if (failed.length > 0) {
      toast.showConflict(result);
    } else {
      toast.showSuccess(result);
    }
  };

  const handleRejectItem = (comment: string) => {
    if (!rejectTarget) return;
    const targetId = rejectTarget.id;
    const resource = rejectTarget.entitlement.name;
    setRejectError(undefined);
    clearItemActionError(targetId);
    decideMutation.mutate(
      { id: targetId, body: { decision: "rejected", comment } },
      {
        onSuccess: () => {
          setRejectTarget(null);
          invalidateRequestQueries();
          toast.showSuccess(t("requests.toastRejected", { resource }));
        },
        onError: (err) => {
          const display = getErrorDisplay(err, locale);
          if (err instanceof ApiError && err.is("conflict")) {
            setRejectTarget(null);
            toast.showConflict(display.description);
            invalidateRequestQueries();
          } else {
            if (err instanceof ApiError && err.is("forbidden")) {
              invalidateRequestQueries();
            }
            setRejectError(display.description);
          }
        },
      },
    );
  };

  const handleRetryGrant = (item: RequestItemDetail) => {
    if (!item.grantId) return;
    const grantId = item.grantId;
    clearItemActionError(item.id);
    clearGrantTaskError(grantId);
    setRetryingGrantId(grantId);
    retryGrantMutation.mutate(grantId, {
      onSuccess: (accepted) => {
        setRetryingGrantId(null);
        setGrantTasks((prev) => ({
          ...prev,
          [grantId]: {
            taskId: accepted.taskId,
            resourceName: item.entitlement.name,
            mode: "retry",
          },
        }));
      },
      onError: (err) => {
        setRetryingGrantId(null);
        const display = getErrorDisplay(err, locale);
        if (err instanceof ApiError && err.is("conflict")) {
          toast.showConflict(display.description);
          invalidateRequestQueries();
        } else {
          setItemActionErrors((prev) => ({ ...prev, [item.id]: display.description }));
          invalidateRequestQueries();
        }
      },
    });
  };

  const handleCloseGrant = () => {
    if (!closeTarget?.grantId) return;
    const grantId = closeTarget.grantId;
    const resourceName = closeTarget.entitlement.name;
    setCloseError(undefined);
    clearItemActionError(closeTarget.id);
    clearGrantTaskError(grantId);
    closeGrantMutation.mutate(grantId, {
      onSuccess: (accepted) => {
        setCloseTarget(null);
        setGrantTasks((prev) => ({
          ...prev,
          [grantId]: {
            taskId: accepted.taskId,
            resourceName,
            mode: "close",
          },
        }));
      },
      onError: (err) => {
        if (err instanceof ApiError && err.is("forbidden")) {
          invalidateRequestQueries();
        }
        setCloseError(getErrorDisplay(err, locale).description);
      },
    });
  };

  const renderGrantActions = (item: RequestItemDetail, primary: boolean) => {
    if (!isAdmin || item.grantId === undefined || item.kind === "level") return null;
    const task = grantTasks[item.grantId];
    if (task) {
      return (
        <StatusBadge
          label={t(task.mode === "close" ? "status.closing" : "status.granting")}
          tone="now"
          shape="progress"
        />
      );
    }
    return (
      <div className="acts">
        <Button
          variant="secondary"
          size="sm"
          onClick={() => {
            setCloseError(undefined);
            setCloseTarget(item);
          }}
        >
          {t("requests.closeItem")}
        </Button>
        <Button
          variant={primary ? "primary" : "secondary"}
          size="sm"
          busy={retryingGrantId === item.grantId}
          busyLabel={t("common.sending")}
          onClick={() => handleRetryGrant(item)}
        >
          {t("requests.retryGrant")}
        </Button>
      </div>
    );
  };

  const activityEntries = useMemo(
    () => (detail ? buildRequestActivity(detail, locale, t) : []),
    [detail, locale, t],
  );

  if (!Number.isInteger(requestId) || requestId <= 0) {
    return (
      <Panel>
        <EmptyState
          art="notfound"
          title={t("state.notFoundTitle")}
          description={t("requests.notFoundById", { id: String(requestId) })}
          action={
            <Link to="/requests" className="btn s">
              {t("requests.openRequests")}
            </Link>
          }
        />
      </Panel>
    );
  }

  const summaryLabel = t("requests.title");

  if (detailQuery.isLoading) {
    return (
      <div className="stack">
        <PageHeadSkeleton
          className="request-page-head"
          summaryLabel={summaryLabel}
          crumbs
          who
          actions="desktop"
        />
        <Panel>
          <SkeletonRows rows={2} />
        </Panel>
        <Panel>
          <SkeletonRows rows={4} />
        </Panel>
      </div>
    );
  }

  if (detailQuery.isError && !detail) {
    if (detailQuery.error instanceof ApiError) {
      if (detailQuery.error.is("not_found")) {
        return (
          <Panel>
            <EmptyState
              art="notfound"
              title={t("state.notFoundTitle")}
              description={t("requests.notFoundById", { id: formatRequestNumber(requestId) })}
              action={
                <Link to="/requests" className="btn s">
                  {t("requests.openRequests")}
                </Link>
              }
            />
          </Panel>
        );
      }
      if (detailQuery.error.is("forbidden")) {
        return (
          <Panel>
            <EmptyState
              art="forbidden"
              title={t("state.noAccessTitle")}
              description={t("requests.noAccessDetail")}
              action={
                <Link to="/requests" className="btn s">
                  {t("requests.openRequests")}
                </Link>
              }
            />
          </Panel>
        );
      }
    }
    return (
      <div className="stack">
        <PageHead title={summaryLabel} summary={{ state: "unavailable", label: summaryLabel }} />
        <Panel>
          <BlockErrorState
            description={getErrorDisplay(detailQuery.error, locale).description}
            onRetry={() => void detailQuery.refetch()}
          />
        </Panel>
      </div>
    );
  }

  if (!detail) {
    return null;
  }

  const isRequester = me?.person.id === detail.author.id;
  const isRecipient = me?.person.id === detail.beneficiary.id;
  const isSelfRequest = detail.author.id === detail.beneficiary.id;
  const hasAnyDecision = detail.items.some((i) => i.decisions.length > 0);
  const hasPendingItems = detail.items.some((i) => i.status === "pending");

  const grantedCount = detail.items.filter((i) => i.status === "provisioned").length;
  const approvalItems = detail.items.filter((i) => i.status === "pending" && i.canDecide);
  const needsDecisionCount = approvalItems.length;
  const awaitingOrGrantingCount = detail.items.filter(
    (i) => (i.status === "pending" && !i.canDecide) || i.status === "approved",
  ).length;
  const failedCount = detail.items.filter((i) => i.status === "failed").length;
  const rejectedCount = detail.items.filter((i) => i.status === "rejected").length;
  const cancelledCount = detail.items.filter((i) => i.status === "cancelled").length;

  const summarySegments: SummarySegment[] = [];
  if (grantedCount > 0) {
    summarySegments.push({
      tone: "ink",
      value: grantedCount,
      label: t("requests.summarySegGranted"),
    });
  }
  if (needsDecisionCount > 0) {
    summarySegments.push({
      tone: "now",
      value: needsDecisionCount,
      label: t("requests.summarySegNeedsDecision"),
    });
  }
  if (awaitingOrGrantingCount > 0) {
    summarySegments.push({
      tone: "now-o",
      value: awaitingOrGrantingCount,
      label: t("requests.summarySegPending"),
    });
  }
  if (failedCount > 0) {
    summarySegments.push({
      tone: "err",
      value: failedCount,
      label: t("requests.summarySegFailed"),
    });
  }
  if (rejectedCount > 0) {
    summarySegments.push({
      tone: "err",
      value: rejectedCount,
      label: t("requests.summarySegRejected"),
    });
  }
  if (cancelledCount > 0) {
    summarySegments.push({
      tone: "neutral",
      value: cancelledCount,
      label: t("requests.summarySegCancelled"),
    });
  }

  const nowItems = detail.items.filter(
    (item) => item.status === "pending" || item.status === "approved" || item.status === "failed",
  );
  const primaryNowItemId = nowItems.find(
    (item) =>
      (item.status === "failed" &&
        isAdmin &&
        item.kind !== "level" &&
        item.grantId !== undefined &&
        !grantTasks[item.grantId]) ||
      (item.status === "pending" && item.canDecide),
  )?.id;

  const visibleActivity = showAllActivity ? activityEntries : activityEntries.slice(0, 8);
  const isLevelChange = detail.items.length > 0 && detail.items.every((i) => i.kind === "level");
  const requestTypeLabel = isLevelChange
    ? t("requests.typeLevelChange")
    : getRequestTypeLabel(
        detail.kind,
        detail.items.some((i) => i.kind === "extension"),
        t,
      );

  const isApprover =
    needsDecisionCount > 0 ||
    detail.items.some((i) => i.decisions.some((d) => d.approver.id === me?.person.id));
  const isReadOnlyViewer = !isRequester && !isRecipient && !isApprover && !isAdmin;
  const canRequestAgain =
    !isReadOnlyViewer && detail.kind === "access" && detail.items.length > 0 && !isLevelChange;
  const archiveCommentRequired =
    detail.items.some((item) => item.status === "failed") ||
    detail.accountStep?.status === "failed";
  const showHeaderActions = detail.canCancel || detail.canArchive || canRequestAgain;

  const requestAgainIds = detail.items.map((item) => item.entitlement.id).join(",");
  const requestAgainLabel = canRequestForOthers(effectiveSettings, me)
    ? t("requests.requestAgainForOther")
    : t("requests.requestAgain");

  const sidebarNote =
    !detail.canCancel && isRequester && hasAnyDecision && hasPendingItems
      ? t("requests.partialCancelNote")
      : isRecipient && !isRequester && hasPendingItems
        ? t("requests.recipientCancelNote")
        : isReadOnlyViewer
          ? t("requests.readOnlyNote")
          : undefined;

  return (
    <div className="stack">
      {Object.entries(grantTasks).map(([grantIdStr, taskMeta]) => (
        <GrantTaskPoller
          key={`${grantIdStr}-${taskMeta.taskId}`}
          grantId={Number(grantIdStr)}
          taskId={taskMeta.taskId}
          resourceName={taskMeta.resourceName}
          mode={taskMeta.mode}
          onDone={(doneGrantId, resourceName, mode) => {
            setGrantTasks((prev) => {
              const next = { ...prev };
              delete next[doneGrantId];
              return next;
            });
            clearGrantTaskError(doneGrantId);
            invalidateRequestQueries();
            toast.showSuccess(
              mode === "close"
                ? t("requests.toastClosed", { resource: resourceName })
                : t("requests.toastRetried", { resource: resourceName }),
            );
          }}
          onFailed={(failedGrantId, _mode, reason) => {
            setGrantTasks((prev) => {
              const next = { ...prev };
              delete next[failedGrantId];
              return next;
            });
            setGrantTaskErrors((prev) => ({
              ...prev,
              [failedGrantId]: getReasonText(locale, "connector", reason),
            }));
            invalidateRequestQueries();
          }}
        />
      ))}

      <PageHead
        className="request-page-head"
        crumbs={
          <>
            <Link to="/requests">{t("requests.title")}</Link>
            <span aria-hidden="true">/</span>
            <span className="nom">
              {formatRequestNumberPrefix(locale)}
              <span className="mono">{formatRequestNumber(detail.id)}</span>
            </span>
          </>
        }
        title={formatRequestDetailTitle(detail, locale, t)}
        lead={
          getOnboardingPageLead(detail, locale, t) ??
          (isRecipient && !isRequester && hasPendingItems
            ? t("reason.auth.author_only")
            : undefined)
        }
        who={
          <>
            <PersonLink person={detail.author} viewer={linkViewer} avatarSize={24} variant="who" />
            {isSelfRequest ? null : isRecipient ? (
              <span>{t("requests.requestedForYou")}</span>
            ) : (
              <>
                <span>{t("requests.requestedForPerson")}</span>
                <PersonLink
                  person={detail.beneficiary}
                  viewer={linkViewer}
                  avatarSize={24}
                  variant="who"
                />
              </>
            )}
            {detail.kind === "onboarding" ? (
              <>
                <span aria-hidden="true">·</span>
                <StatusBadge
                  {...getOnboardingBeneficiaryStatusBadge(detail.beneficiary.status, t)}
                />
              </>
            ) : null}
            {detail.bundle ? (
              <>
                <span aria-hidden="true">·</span>
                <Tag tone="now">{t("requests.bundleTag", { name: detail.bundle.name })}</Tag>
              </>
            ) : null}
            <span aria-hidden="true">·</span>
            <span className="mono">{formatDateTime(detail.createdAt, locale)}</span>
          </>
        }
        summary={
          detailQuery.isError
            ? { state: "unavailable", label: summaryLabel }
            : detail.kind === "offboarding"
              ? getOffboardingPageSummary(detail, isAdmin, summaryLabel, t)
              : detail.items.length === 0
                ? { state: "unavailable", label: summaryLabel }
                : {
                    state: "ready",
                    label: summaryLabel,
                    figure: grantedCount,
                    unit: formatSummaryGrantedUnit(grantedCount, detail.items.length, locale, t),
                    tone:
                      (failedCount > 0 || detail.accountStep?.status === "failed") && isAdmin
                        ? "err"
                        : needsDecisionCount > 0
                          ? "now"
                          : "default",
                    segments: summarySegments,
                  }
        }
        actions={
          showHeaderActions ? (
            <div className="acts d-only">
              {detail.canArchive ? (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setArchiveError(undefined);
                    setArchiveOpen(true);
                  }}
                >
                  {t("requests.archiveRequest")}
                </Button>
              ) : null}
              {detail.canCancel ? (
                <Button
                  variant="danger"
                  size="sm"
                  onClick={() => {
                    setCancelRequestError(undefined);
                    setCancelRequestOpen(true);
                  }}
                >
                  {t("requests.cancelRequest")}
                </Button>
              ) : null}
              {canRequestAgain ? (
                <CatalogCartLink itemIds={requestAgainIds} className="btn s">
                  {requestAgainLabel}
                </CatalogCartLink>
              ) : null}
            </div>
          ) : undefined
        }
      />

      {detailQuery.isError ? (
        <LostConnectionBanner
          lastDataAt={detailQuery.dataUpdatedAt}
          onRetry={() => void detailQuery.refetch()}
        />
      ) : null}

      <div className="cols">
        <div className="stack">
          <Panel>
            <PanelHeader
              title={t("requests.nowTitle")}
              actions={
                needsDecisionCount > 1 ? (
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={approving}
                    onClick={() => setApprovalTargets(approvalItems)}
                  >
                    {t("requests.approveAll")}
                  </Button>
                ) : null
              }
            />
            <PanelBody>
              {detail.kind === "offboarding" ? (
                <OffboardingNowContent
                  detail={detail}
                  isAdmin={isAdmin}
                  retryBusy={retryOffboardingMutation.isPending}
                  retryWaiting={retryOffboardingWaiting}
                  retryError={retryOffboardingError}
                  onRetry={handleRetryOffboarding}
                />
              ) : (
                <>
                  <OnboardingNowAccountRow
                    detail={detail}
                    isAdmin={isAdmin}
                    isRequester={isRequester}
                    onUpdated={invalidateRequestQueries}
                  />

                  {nowItems.length === 0 ? (
                    detail.kind === "onboarding" &&
                    (detail.accountStep?.status === "creating" ||
                      detail.accountStep?.status === "failed") ? null : (
                      <div className="li">
                        <StatusBadge
                          label={
                            grantedCount === detail.items.length && detail.items.length > 0
                              ? formatAllGrantedLabel(detail.items.length, locale, t)
                              : t("requests.nowClosed", {
                                  date: formatDateTime(detail.closedAt ?? detail.createdAt, locale),
                                })
                          }
                          tone="default"
                          shape={grantedCount === detail.items.length ? "check" : "circle"}
                        />
                      </div>
                    )
                  ) : (
                    nowItems.map((item) => {
                      if (item.status === "failed") {
                        const reason = getFailedReasonFromItem(item);
                        const detailReason = getConnectorReasonDetail(reason, locale, isAdmin);
                        const failedStep = [...item.timeline]
                          .reverse()
                          .find((step) => step.stage === "failed");
                        const failedAttempts =
                          failedStep?.attempts && failedStep.attempts > 0
                            ? formatAttemptsCount(failedStep.attempts, locale, t)
                            : undefined;
                        const inlineError =
                          itemActionErrors[item.id] ??
                          (item.grantId ? grantTaskErrors[item.grantId] : undefined);

                        return (
                          <div key={`now-${item.id}`} className="li flex-wrap">
                            <SystemMark
                              name={item.entitlement.system.name}
                              code={item.entitlement.system.code}
                              mark={item.entitlement.system.mark}
                              iconAt={item.entitlement.system.iconAt}
                              size={32}
                            />
                            <div className="col flex-1 min-w-0 gap-ui-4">
                              <div className="row gap-ui-8 flex-wrap">
                                <span className="b">
                                  {linkInText(
                                    t("requests.nowNotGranted"),
                                    "resource",
                                    <ResourceLink
                                      resource={item.entitlement}
                                      viewer={linkViewer}
                                      variant="inline"
                                    />,
                                  )}
                                </span>
                                <Tag tone="err">{t("status.notGranted")}</Tag>
                              </div>
                              {isAdmin ? (
                                <div className="col gap-ui-4">
                                  <span className="sm mu">
                                    {[detailReason.short, failedAttempts]
                                      .filter(Boolean)
                                      .join(" · ")}
                                  </span>
                                  <AdminFailureGuidance
                                    reason={reason}
                                    actionText={detailReason.action}
                                  />
                                </div>
                              ) : (
                                <span className="sm mu">
                                  {t("requests.nowNotGrantedEmployee", {
                                    reason: detailReason.short,
                                  })}
                                </span>
                              )}
                              {inlineError ? (
                                <span className="sm hint err-tx" role="alert">
                                  {inlineError}
                                </span>
                              ) : null}
                            </div>
                            {renderGrantActions(
                              item,
                              needsDecisionCount <= 1 && item.id === primaryNowItemId,
                            )}
                          </div>
                        );
                      }

                      if (item.status === "approved") {
                        const provisioningStep = [...item.timeline]
                          .reverse()
                          .find((step) => step.stage === "provisioning");
                        const retrySummary = [
                          provisioningStep?.attempts && provisioningStep.attempts > 0
                            ? t("requests.grantAttempt", { count: provisioningStep.attempts })
                            : "",
                          provisioningStep?.reason
                            ? getReasonText(locale, "connector", provisioningStep.reason)
                            : "",
                        ]
                          .filter(Boolean)
                          .join(" · ");
                        return (
                          <div key={`now-${item.id}`} className="li flex-wrap">
                            <SystemMark
                              name={item.entitlement.system.name}
                              code={item.entitlement.system.code}
                              mark={item.entitlement.system.mark}
                              iconAt={item.entitlement.system.iconAt}
                              size={32}
                            />
                            <div className="col flex-1 min-w-0 gap-ui-4">
                              <span className="b">
                                {linkInText(
                                  t("requests.nowIsGranting", {
                                    system: item.entitlement.system.name,
                                  }),
                                  "resource",
                                  <ResourceLink
                                    resource={item.entitlement}
                                    viewer={linkViewer}
                                    variant="inline"
                                  />,
                                )}
                              </span>
                              <span className="sm mu">
                                {retrySummary || t("requests.nowGrantingHint")}
                              </span>
                            </div>
                            <StatusBadge label={t("status.granting")} tone="now" shape="progress" />
                          </div>
                        );
                      }

                      const awaitingBundle = item.timeline.some(
                        (step) => step.stage === "awaiting_bundle",
                      );
                      if (awaitingBundle) {
                        return (
                          <div key={`now-${item.id}`} className="li flex-wrap">
                            <SystemMark
                              name={item.entitlement.system.name}
                              code={item.entitlement.system.code}
                              mark={item.entitlement.system.mark}
                              iconAt={item.entitlement.system.iconAt}
                              size={32}
                            />
                            <div className="col flex-1 min-w-0 gap-ui-4">
                              <span className="b">
                                <ResourceLink
                                  resource={item.entitlement}
                                  viewer={linkViewer}
                                  variant="inline"
                                />
                              </span>
                              <span className="sm mu">{t("requests.nowAwaitingBundle")}</span>
                            </div>
                            <StatusBadge
                              label={t("requests.summaryAwaitingBundle")}
                              tone="default"
                              shape="clock"
                            />
                          </div>
                        );
                      }

                      const approverPeople = item.currentApprovers?.people ?? [];
                      const approvedCount = item.decisions.filter(
                        (d) => d.decision === "approved",
                      ).length;
                      const pendingStep =
                        item.currentStep ?? Math.min(item.stepsTotal, approvedCount + 1);
                      const pendingEscalation = getApproversEscalation(item.currentApprovers);
                      const inlineError = itemActionErrors[item.id];

                      return (
                        <div key={`now-${item.id}`} className="li flex-wrap">
                          {approverPeople.length === 0 ? (
                            <span className="av sunk" aria-hidden="true">
                              {item.currentApprovers?.kind === "admins" ? (
                                <UserCogIcon size={16} />
                              ) : (
                                <UsersIcon size={16} />
                              )}
                            </span>
                          ) : null}
                          <div className="col flex-1 min-w-0 gap-ui-4">
                            <div className="row gap-ui-8 flex-wrap">
                              <span className="b">
                                {linkInText(
                                  t("requests.nowAwaitsDecision"),
                                  "resource",
                                  <ResourceLink
                                    resource={item.entitlement}
                                    viewer={linkViewer}
                                    variant="inline"
                                  />,
                                )}
                              </span>
                              {item.canDecide ? (
                                <Tag tone="now">{t("common.needsYourDecision")}</Tag>
                              ) : null}
                            </div>
                            <span className="sm mu">
                              {t("requests.nowStepOf", {
                                step: pendingStep,
                                total: item.stepsTotal,
                              })}{" "}
                              · <CurrentApprovers item={item} viewer={linkViewer} />
                            </span>
                            {pendingEscalation === "no_other_owner" ? (
                              <span className="sm mu">
                                {t("requests.nowEscalatedNoOtherOwner")}
                              </span>
                            ) : null}
                            {inlineError ? (
                              <span className="sm hint err-tx" role="alert">
                                {inlineError}
                              </span>
                            ) : null}
                          </div>
                          {item.canDecide ? (
                            <div className="acts">
                              <Button
                                variant="tertiary"
                                size="sm"
                                disabled={approving}
                                onClick={() => {
                                  setRejectError(undefined);
                                  setRejectTarget(item);
                                }}
                              >
                                {t("common.reject")}
                              </Button>
                              <Button
                                variant={
                                  needsDecisionCount === 1 && item.id === primaryNowItemId
                                    ? "primary"
                                    : "secondary"
                                }
                                size="sm"
                                disabled={approving}
                                onClick={() => setApprovalTargets([item])}
                              >
                                {t("common.approve")}
                              </Button>
                            </div>
                          ) : item.canCancel && !detail.bundle ? (
                            <div className="acts">
                              <Button
                                variant="danger"
                                size="sm"
                                onClick={() => {
                                  setCancelItemError(undefined);
                                  setCancelItemTarget(item);
                                }}
                              >
                                {t("requests.cancelItem")}
                              </Button>
                            </div>
                          ) : null}
                        </div>
                      );
                    })
                  )}
                </>
              )}
            </PanelBody>
          </Panel>

          <OnboardingStepsPanel
            detail={detail}
            isAdmin={isAdmin}
            onUpdated={invalidateRequestQueries}
          />

          {detail.kind === "offboarding" ? (
            <OffboardingRequestSteps
              detail={detail}
              isAdmin={isAdmin}
              retryBusy={retryOffboardingMutation.isPending}
              retryWaiting={retryOffboardingWaiting}
              onRetry={handleRetryOffboarding}
              systemCeilings={systemCeilings}
            />
          ) : (
            <Panel>
              <PanelHeader
                title={t("requests.itemsTitle")}
                subtitle={t("requests.itemsSubtitle")}
              />
              <PanelBody>
                {detail.items.map((item, idx) => {
                  const progress = buildItemStages(
                    item,
                    detail,
                    locale,
                    t,
                    isRecipient ? "myAccess" : "person",
                  );
                  const badge = getItemStatusBadgeProps(item, t);
                  const isExpanded =
                    expandedOverrides[item.id] ??
                    (item.status === "failed" || detail.items.length === 1);
                  const timelineId = `request-item-${item.id}-timeline`;
                  const failedReason =
                    item.status === "failed" ? getFailedReasonFromItem(item) : undefined;
                  const inlineItemError = itemActionErrors[item.id];
                  const applied = item.timeline.find((step) => step.stage === "provisioned");
                  const levelLabel = formatRequestItemLevel(
                    { ...item, currentLevel: applied?.previousLevel ?? item.currentLevel },
                    t,
                  );

                  return (
                    <div key={item.id} className={idx === 0 ? undefined : "border-t border-line"}>
                      <div className="li request-item-head">
                        <SystemMark
                          name={item.entitlement.system.name}
                          code={item.entitlement.system.code}
                          mark={item.entitlement.system.mark}
                          iconAt={item.entitlement.system.iconAt}
                          size={32}
                        />

                        <div className="col flex-1 min-w-0 gap-ui-4">
                          <div className="row gap-ui-8 flex-wrap">
                            <ResourceLink
                              resource={item.entitlement}
                              viewer={linkViewer}
                              variant="cell"
                              className="b"
                            />
                            {item.entitlement.approvalClass === "privileged" ? (
                              <Tag>{t("common.privileged")}</Tag>
                            ) : null}
                            {item.kind === "extension" ? (
                              <Tag>{t("requests.typeExtension")}</Tag>
                            ) : null}
                            {item.kind === "level" ? (
                              <Tag>{t("requests.typeLevelChange")}</Tag>
                            ) : null}
                          </div>

                          <div className="request-item-meta sm mu">
                            <span>{item.entitlement.system.name}</span>
                            <span aria-hidden="true">·</span>
                            <span className="mono">{item.entitlement.code}</span>
                            {levelLabel ? (
                              <>
                                <span aria-hidden="true">·</span>
                                <span>{levelLabel}</span>
                              </>
                            ) : null}
                          </div>
                          <div
                            className={
                              item.status === "failed" || item.status === "rejected"
                                ? "sm text-err"
                                : "sm"
                            }
                          >
                            {progress.summary}
                          </div>

                          {inlineItemError ? (
                            <span className="sm hint err-tx" role="alert">
                              {inlineItemError}
                            </span>
                          ) : null}
                        </div>

                        <div className="request-item-controls">
                          <StatusBadge label={badge.label} tone={badge.tone} shape={badge.shape} />
                          <MiniProgress
                            states={progress.miniStates}
                            ariaLabel={t("requests.stagesSummary", { stage: progress.stageNumber })}
                          />

                          <div className="acts">
                            {item.canDecide ? (
                              <>
                                <Button
                                  variant="tertiary"
                                  size="sm"
                                  disabled={approving}
                                  onClick={() => {
                                    setRejectError(undefined);
                                    setRejectTarget(item);
                                  }}
                                >
                                  {t("common.reject")}
                                </Button>
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  disabled={approving}
                                  onClick={() => setApprovalTargets([item])}
                                >
                                  {t("common.approve")}
                                </Button>
                              </>
                            ) : null}

                            {item.canCancel && !detail.bundle ? (
                              <PopoverMenu
                                trigger={<MoreHorizontalIcon />}
                                triggerLabel={t("common.moreActions")}
                                triggerClassName="btn t i"
                                items={[
                                  {
                                    id: `cancel-item-${item.id}`,
                                    label: t("requests.cancelItem"),
                                    danger: true,
                                    onSelect: () => {
                                      setCancelItemError(undefined);
                                      setCancelItemTarget(item);
                                    },
                                  },
                                ]}
                              />
                            ) : null}

                            <Button
                              variant="tertiary"
                              size="sm"
                              iconOnly
                              aria-expanded={isExpanded}
                              aria-controls={isExpanded ? timelineId : undefined}
                              aria-label={
                                isExpanded
                                  ? t("requests.collapseItem", { resource: item.entitlement.name })
                                  : t("requests.expandItem", { resource: item.entitlement.name })
                              }
                              onClick={() =>
                                setExpandedOverrides((prev) => ({
                                  ...prev,
                                  [item.id]: !isExpanded,
                                }))
                              }
                            >
                              <ChevronDownIcon />
                            </Button>
                          </div>
                        </div>
                      </div>

                      {isExpanded ? (
                        <ItemStageTimeline
                          id={timelineId}
                          stages={progress.stages}
                          accessLink={
                            isRecipient ? (
                              <Link to="/access">{t("requests.openInMyAccess")}</Link>
                            ) : (
                              <Link to="/people/$id" params={{ id: String(detail.beneficiary.id) }}>
                                {t("requests.openInPerson")}
                              </Link>
                            )
                          }
                          rejectedAction={
                            isReadOnlyViewer || item.kind === "level" ? undefined : (
                              <CatalogCartLink itemIds={String(item.entitlement.id)}>
                                {t("requests.requestAgainItem")}
                              </CatalogCartLink>
                            )
                          }
                          failureAction={
                            failedReason && isAdmin ? (
                              <div className="col gap-2">
                                <AdminFailureGuidance
                                  reason={failedReason}
                                  actionText={
                                    getConnectorReasonDetail(failedReason, locale, true).action
                                  }
                                />
                                {renderGrantActions(item, false)}
                              </div>
                            ) : (
                              <span className="mu">{t("requests.failureNext")}</span>
                            )
                          }
                        />
                      ) : null}
                    </div>
                  );
                })}
              </PanelBody>
            </Panel>
          )}

          <Panel>
            <PanelHeader
              title={t("requests.activityTitle")}
              subtitle={t("requests.activitySubtitle")}
            />
            <PanelBody>
              <ActivityLog entries={visibleActivity} />
              {activityEntries.length > 8 && !showAllActivity ? (
                <div className="p-ui-16">
                  <Button variant="tertiary" size="sm" onClick={() => setShowAllActivity(true)}>
                    {formatActivityShowMoreLabel(activityEntries.length - 8, locale, t)}
                  </Button>
                </div>
              ) : null}
            </PanelBody>
          </Panel>
        </div>

        <aside className="stack">
          <Panel>
            <PanelHeader title={t("requests.aboutTitle")} />
            <PanelBody pad>
              <dl className="dl">
                <div>
                  <dt>{t("requests.colType")}</dt>
                  <dd>{requestTypeLabel}</dd>
                </div>
                {detail.bundle ? (
                  <div>
                    <dt>{t("requests.aboutBundle")}</dt>
                    <dd>{detail.bundle.name}</dd>
                  </div>
                ) : null}
                <div>
                  <dt>{t("requests.colRequestedBy")}</dt>
                  <dd>
                    <PersonLink
                      person={detail.author}
                      viewer={linkViewer}
                      avatarSize={24}
                      variant="cell"
                      showLogin
                    />
                  </dd>
                </div>
                <div>
                  <dt>{t("requests.colRecipient")}</dt>
                  <dd>
                    {isSelfRequest ? (
                      <span className="mu">{t("requests.forThemselves")}</span>
                    ) : (
                      <PersonLink
                        person={detail.beneficiary}
                        viewer={linkViewer}
                        avatarSize={24}
                        variant="cell"
                        showLogin
                      />
                    )}
                  </dd>
                </div>
                <div>
                  <dt>{t("requests.aboutJustification")}</dt>
                  <dd>
                    {detail.justification || (
                      <span className="mu">{t("requestForm.justificationNotProvided")}</span>
                    )}
                  </dd>
                </div>
                <div>
                  <dt>{t("requests.colSent")}</dt>
                  <dd>{formatDateTime(detail.createdAt, locale)}</dd>
                </div>
                {detail.kind === "onboarding" ? (
                  <div>
                    <dt>{t("onboarding.personStatusLabel")}</dt>
                    <dd>
                      <StatusBadge
                        {...getOnboardingBeneficiaryStatusBadge(detail.beneficiary.status, t)}
                      />
                    </dd>
                  </div>
                ) : null}
                <div>
                  {detail.archivedAt ? (
                    <>
                      <dt>{t("requests.archivedRequests")}</dt>
                      <dd>{formatDateTime(detail.archivedAt, locale)}</dd>
                    </>
                  ) : null}
                  <dt>{t("requests.aboutVisibleTo")}</dt>
                  <dd className="sm mu">
                    {effectiveSettings?.requestVisibility === "participants"
                      ? t("requests.aboutVisibleParticipants")
                      : t("requests.aboutVisibleAll")}
                  </dd>
                </div>
              </dl>
            </PanelBody>
            {sidebarNote ? <PanelFooter note={sidebarNote} /> : null}
          </Panel>
        </aside>
      </div>

      {showHeaderActions ? (
        <div className="m-bar">
          {detail.canArchive ? (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                setArchiveError(undefined);
                setArchiveOpen(true);
              }}
            >
              {t("requests.archiveRequest")}
            </Button>
          ) : null}
          {detail.canCancel && canRequestAgain ? (
            <>
              <PopoverMenu
                trigger={<MoreHorizontalIcon />}
                triggerLabel={t("common.moreActions")}
                triggerClassName="btn s i"
                items={[
                  {
                    id: "mobile-cancel-request",
                    label: t("requests.cancelRequest"),
                    danger: true,
                    onSelect: () => {
                      setCancelRequestError(undefined);
                      setCancelRequestOpen(true);
                    },
                  },
                ]}
              />
              <CatalogCartLink itemIds={requestAgainIds} className="btn s flex-1">
                {requestAgainLabel}
              </CatalogCartLink>
            </>
          ) : detail.canCancel ? (
            <Button
              variant="danger"
              size="sm"
              className="flex-1"
              onClick={() => {
                setCancelRequestError(undefined);
                setCancelRequestOpen(true);
              }}
            >
              {t("requests.cancelRequest")}
            </Button>
          ) : canRequestAgain ? (
            <CatalogCartLink itemIds={requestAgainIds} className="btn s flex-1">
              {requestAgainLabel}
            </CatalogCartLink>
          ) : null}
        </div>
      ) : null}

      <ArchiveRequestDialog
        open={archiveOpen}
        onOpenChange={setArchiveOpen}
        busy={archiveMutation.isPending}
        error={archiveError}
        commentRequired={archiveCommentRequired}
        onConfirm={handleArchive}
      />
      <CancelRequestDialog
        open={cancelRequestOpen}
        onOpenChange={setCancelRequestOpen}
        requestId={detail.id}
        busy={cancelRequestMutation.isPending}
        error={cancelRequestError}
        onConfirm={handleCancelRequest}
      />

      <CancelItemDialog
        item={cancelItemTarget}
        onOpenChange={(open) => {
          if (!open) setCancelItemTarget(null);
        }}
        busy={cancelItemMutation.isPending}
        error={cancelItemError}
        onConfirm={handleCancelItem}
      />

      <RejectItemDialog
        item={rejectTarget}
        requestId={detail.id}
        recipientName={detail.beneficiary.fullName}
        onOpenChange={(open) => {
          if (!open) setRejectTarget(null);
        }}
        busy={decideMutation.isPending}
        error={rejectError}
        onConfirm={handleRejectItem}
      />

      <ApproveItemsDialog
        items={approvalTargets}
        recipientName={detail.beneficiary.fullName}
        onOpenChange={(open) => {
          if (!open && !approving) {
            setApprovalTargets([]);
            setApprovalError(undefined);
          }
        }}
        busy={approving}
        error={approvalError}
        onConfirm={(comment) => void handleApproveItems(comment)}
      />

      <CloseFailedItemDialog
        item={closeTarget}
        onOpenChange={(open) => {
          if (!open) setCloseTarget(null);
        }}
        busy={closeGrantMutation.isPending}
        error={closeError}
        onConfirm={handleCloseGrant}
      />
    </div>
  );
}
