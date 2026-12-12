import type { ApprovalQueueItem, DecidedApprovalItem } from "@dopusk/contract";
import { selectPlural } from "@dopusk/i18n";
import {
  Banner,
  Button,
  EmptyState,
  PageHead,
  Panel,
  PanelBody,
  PanelFooter,
  SkeletonRows,
  type SummaryProps,
  Tabs,
  useToast,
} from "@dopusk/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useRouter } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  approvalsDecidedQueryOptions,
  approvalsListQueryOptions,
  decideRequestItemMutationOptions,
  meQueryOptions,
  requestKeys,
} from "../../services";
import { formatCountWithMore, ShowMoreButton } from "../lists/ShowMoreButton";
import { useInfiniteList } from "../lists/useInfiniteList";
import { BlockErrorState, LostConnectionBanner, NoAccessState } from "../shell/StateScreens";
import { BulkDecisionDialog, type BulkItemFailure, RejectItemDialog } from "./ApprovalsDialogs";
import { ApprovalsQueueTable } from "./ApprovalsQueueTable";
import { DecidedTable } from "./DecidedTable";
import { NoApproverTable } from "./NoApproverTable";
import {
  type ApprovalsTab,
  findOldestTimestamp,
  formatElapsedDuration,
  isOwnApprovalItem,
  resolveConflictMessage,
} from "./utils";

export interface ApprovalsViewProps {
  tab: ApprovalsTab;
  onTabChange: (tab: ApprovalsTab) => void;
}

export function ApprovalsView({ tab, onTabChange }: ApprovalsViewProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const router = useRouter();
  const queryClient = useQueryClient();

  const meQuery = useQuery(meQueryOptions());
  const me = meQuery.data;
  const isAdmin = me?.role === "admin";
  const canSeeApprovals = Boolean(me && (me.role === "admin" || me.owns.length > 0));

  const effectiveTab: ApprovalsTab = tab === "no_approver" && !isAdmin ? "awaiting" : tab;
  const getApprovalItemKey = useCallback((item: ApprovalQueueItem) => item.itemId, []);
  const getDecidedItemKey = useCallback(
    (entry: DecidedApprovalItem) => `${entry.item.itemId}-${entry.decidedAt}`,
    [],
  );

  const {
    query: approvalsQuery,
    items: serverItems,
    canLoadMore: approvalsCanLoadMore,
  } = useInfiniteList({
    getOptions: (cursor) => approvalsListQueryOptions(cursor ? { cursor } : undefined),
    getItemKey: getApprovalItemKey,
    enabled: canSeeApprovals,
    refetchInterval: effectiveTab === "awaiting" ? 30_000 : false,
    refetchIntervalInBackground: false,
  });

  const {
    query: decidedQuery,
    items: decidedItems,
    canLoadMore: decidedCanLoadMore,
  } = useInfiniteList({
    getOptions: (cursor) => approvalsDecidedQueryOptions(cursor ? { cursor } : undefined),
    getItemKey: getDecidedItemKey,
    enabled: canSeeApprovals && effectiveTab === "decided",
  });

  const decideMutation = useMutation(decideRequestItemMutationOptions());

  // Snapshot displayed queue items so background 30s polls don't shift rows under the cursor.
  const [displayedItems, setDisplayedItems] = useState<ApprovalQueueItem[] | null>(null);
  const [removedIds, setRemovedIds] = useState<Set<number>>(() => new Set());
  const [selectedIds, setSelectedIds] = useState<Set<number>>(() => new Set());
  const [pendingItemIds, setPendingItemIds] = useState<Set<number>>(() => new Set());
  const [inlineError, setInlineError] = useState<string | null>(null);

  const [rejectTarget, setRejectTarget] = useState<ApprovalQueueItem | null>(null);
  const [rejectDialogError, setRejectDialogError] = useState<string | undefined>(undefined);

  const [bulkMode, setBulkMode] = useState<"approve" | "reject" | null>(null);
  const [bulkSending, setBulkSending] = useState(false);
  const [bulkSentCount, setBulkSentCount] = useState(0);
  const [bulkResult, setBulkResult] = useState<{
    total: number;
    succeededCount: number;
    failures: BulkItemFailure[];
  } | null>(null);

  const hasApprovalsData = Boolean(approvalsQuery.data);
  const loadedPagesCount = approvalsQuery.data?.pages.length ?? 0;
  const prevPagesCountRef = useRef(0);
  const removedIdsRef = useRef(removedIds);
  removedIdsRef.current = removedIds;
  const headingRef = useRef<HTMLSpanElement | null>(null);
  const queuePanelRef = useRef<HTMLDivElement | null>(null);
  const removalTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());

  useEffect(() => {
    const timers = removalTimersRef.current;
    return () => {
      for (const timer of timers) {
        clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  useEffect(() => {
    if (!hasApprovalsData) return;
    const pageLoaded = loadedPagesCount > prevPagesCountRef.current;
    prevPagesCountRef.current = loadedPagesCount;

    setDisplayedItems((prev) => {
      if (prev === null) {
        return [...serverItems];
      }
      const serverById = new Map(serverItems.map((item) => [item.itemId, item]));
      const existing = prev
        .filter((item) => serverById.has(item.itemId) && !removedIdsRef.current.has(item.itemId))
        .map((item) => serverById.get(item.itemId) ?? item);
      if (!pageLoaded) {
        return existing;
      }
      const existingIds = new Set(existing.map((item) => item.itemId));
      const appended = serverItems.filter(
        (item) => !existingIds.has(item.itemId) && !removedIdsRef.current.has(item.itemId),
      );
      return [...existing, ...appended];
    });
  }, [hasApprovalsData, loadedPagesCount, serverItems]);

  const queueItems = displayedItems ?? serverItems;

  const newServerItemsCount = useMemo(() => {
    if (!hasApprovalsData || displayedItems === null) return 0;
    const shownIds = new Set(displayedItems.map((item) => item.itemId));
    let count = 0;
    for (const item of serverItems) {
      if (!shownIds.has(item.itemId) && !removedIds.has(item.itemId)) {
        count += 1;
      }
    }
    return count;
  }, [hasApprovalsData, serverItems, displayedItems, removedIds]);

  const handleShowNewItems = () => {
    if (!hasApprovalsData) return;
    setRemovedIds(new Set());
    setDisplayedItems([...serverItems]);
  };

  const actionableItems = useMemo(
    () => queueItems.filter((item) => !isOwnApprovalItem(item, me)),
    [queueItems, me],
  );
  const actionableCount = actionableItems.length;
  const actionableRequestCount = useMemo(
    () => new Set(actionableItems.map((item) => item.requestId)).size,
    [actionableItems],
  );
  const oldestCreatedAt = useMemo(() => findOldestTimestamp(actionableItems), [actionableItems]);

  const noApproverItems = approvalsQuery.data?.pages[0]?.noApprover ?? [];

  const hasTwoStepPrivilegedItem = queueItems.some(
    (item) => item.entitlement.approvalClass === "privileged" && item.stepsTotal === 2,
  );

  // Clean up selection when items leave queue.
  useEffect(() => {
    const validIds = new Set(actionableItems.map((item) => item.itemId));
    setSelectedIds((prev) => {
      let changed = false;
      const next = new Set<number>();
      for (const id of prev) {
        if (validIds.has(id)) {
          next.add(id);
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [actionableItems]);

  const removeItemsFromQueue = (itemIds: readonly number[]) => {
    const idSet = new Set(itemIds);
    setRemovedIds((prev) => {
      const next = new Set(prev);
      for (const id of itemIds) next.add(id);
      return next;
    });
    setDisplayedItems((prev) => (prev ? prev.filter((item) => !idSet.has(item.itemId)) : prev));
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const id of itemIds) next.delete(id);
      return next;
    });
  };

  const clearPendingItem = (itemId: number) => {
    setPendingItemIds((prev) => {
      if (!prev.has(itemId)) return prev;
      const next = new Set(prev);
      next.delete(itemId);
      return next;
    });
  };

  const findNextRowItemId = (removedItemId: number): number | null => {
    const rows = queuePanelRef.current?.querySelectorAll<HTMLElement>("tbody tr[data-item-id]");
    if (!rows || rows.length === 0) return null;
    const ids = Array.from(rows, (el) => Number(el.dataset.itemId)).filter(Number.isFinite);
    const idx = ids.indexOf(removedItemId);
    if (idx === -1 || idx === ids.length - 1) return null;
    return ids[idx + 1] ?? null;
  };

  const moveFocusAfterRowRemoval = (nextItemId: number | null) => {
    requestAnimationFrame(() => {
      if (nextItemId !== null) {
        const nextRow = queuePanelRef.current?.querySelector<HTMLElement>(
          `tr[data-item-id="${nextItemId}"]`,
        );
        if (nextRow) {
          nextRow.focus({ preventScroll: true });
          return;
        }
      }
      headingRef.current?.focus({ preventScroll: true });
    });
  };

  const handleDecisionSuccess = (
    item: ApprovalQueueItem,
    decision: "approved" | "rejected",
    decidedItemIds?: readonly number[],
  ) => {
    const affectedIds =
      decidedItemIds && decidedItemIds.length > 0
        ? decidedItemIds
        : item.bundle
          ? queueItems
              .filter((q) => q.requestId === item.requestId && !isOwnApprovalItem(q, me))
              .map((q) => q.itemId)
          : [item.itemId];

    const toastTitle = item.bundle
      ? t(
          decision === "rejected"
            ? "approvals.bundleToastRejected"
            : "approvals.bundleToastApproved",
          {
            name: item.bundle.name,
            person: item.beneficiary.fullName,
          },
        )
      : decision === "rejected"
        ? t("approvals.toastRejected", {
            resource: item.entitlement.name,
            person: item.beneficiary.fullName,
          })
        : item.stepsTotal === 2 && item.step === 1
          ? t("approvals.toastApprovedStep1", {
              resource: item.entitlement.name,
              person: item.beneficiary.fullName,
            })
          : t("approvals.toastApproved", {
              resource: item.entitlement.name,
              person: item.beneficiary.fullName,
            });

    toast.showSuccess(toastTitle, {
      label: t("approvals.toastOpenRequest"),
      onClick: () => {
        void router.navigate({ to: `/requests/${item.requestId}` as "/" });
      },
    });

    // Delay row removal by 300ms so the next row's action button does not slide under the cursor.
    const timer = setTimeout(() => {
      removalTimersRef.current.delete(timer);
      const nextItemId = findNextRowItemId(item.itemId);
      for (const id of affectedIds) {
        clearPendingItem(id);
      }
      removeItemsFromQueue(affectedIds);
      void queryClient.invalidateQueries({ queryKey: requestKeys.approvals() });
      void queryClient.invalidateQueries({ queryKey: requestKeys.approvalsDecided() });
      moveFocusAfterRowRemoval(nextItemId);
    }, 300);
    removalTimersRef.current.add(timer);
  };

  const handleConflictError = (item: ApprovalQueueItem, err: unknown) => {
    const message = resolveConflictMessage(err, locale, t);
    const nextItemId = findNextRowItemId(item.itemId);
    removeItemsFromQueue([item.itemId]);
    void queryClient.invalidateQueries({ queryKey: requestKeys.approvals() });
    moveFocusAfterRowRemoval(nextItemId);
    toast.showConflict(message, {
      label: t("approvals.toastOpenRequest"),
      onClick: () => {
        void router.navigate({ to: `/requests/${item.requestId}` as "/" });
      },
    });
  };

  const handleApproveSingle = (item: ApprovalQueueItem) => {
    setInlineError(null);
    setPendingItemIds((prev) => new Set(prev).add(item.itemId));
    decideMutation.mutate(
      { id: item.itemId, body: { decision: "approved" } },
      {
        onSuccess: (res) => {
          handleDecisionSuccess(item, "approved", res.decidedItemIds);
        },
        onError: (err) => {
          clearPendingItem(item.itemId);
          if (err instanceof ApiError && err.is("conflict")) {
            handleConflictError(item, err);
            return;
          }
          if (err instanceof ApiError && err.is("forbidden")) {
            const nextItemId = findNextRowItemId(item.itemId);
            removeItemsFromQueue([item.itemId]);
            void queryClient.invalidateQueries({ queryKey: requestKeys.approvals() });
            moveFocusAfterRowRemoval(nextItemId);
          }
          setInlineError(getErrorDisplay(err, locale).description);
        },
      },
    );
  };

  const handleRejectSingleSubmit = (item: ApprovalQueueItem, comment: string) => {
    setRejectDialogError(undefined);
    setPendingItemIds((prev) => new Set(prev).add(item.itemId));
    decideMutation.mutate(
      { id: item.itemId, body: { decision: "rejected", comment } },
      {
        onSuccess: (res) => {
          setRejectTarget(null);
          handleDecisionSuccess(item, "rejected", res.decidedItemIds);
        },
        onError: (err) => {
          clearPendingItem(item.itemId);
          if (err instanceof ApiError && err.is("conflict")) {
            setRejectTarget(null);
            handleConflictError(item, err);
            return;
          }
          setRejectDialogError(getErrorDisplay(err, locale).description);
        },
      },
    );
  };

  const selectedItemsList = useMemo(
    () => actionableItems.filter((item) => selectedIds.has(item.itemId)),
    [actionableItems, selectedIds],
  );

  const selectedRequestCount = useMemo(
    () => new Set(selectedItemsList.map((item) => item.requestId)).size,
    [selectedItemsList],
  );

  const runBulkDecision = async (decision: "approved" | "rejected", comment?: string) => {
    const targets = [...selectedItemsList];
    if (targets.length === 0) return;

    setBulkSending(true);
    setBulkSentCount(0);
    setBulkResult(null);

    const succeededIds: number[] = [];
    const conflictIds: number[] = [];
    const handledIds = new Set<number>();
    const failures: BulkItemFailure[] = [];

    for (let idx = 0; idx < targets.length; idx += 1) {
      const target = targets[idx];
      if (!target) continue;
      setBulkSentCount(idx + 1);
      if (handledIds.has(target.itemId)) {
        continue;
      }
      try {
        const res = await decideMutation.mutateAsync({
          id: target.itemId,
          body: comment ? { decision, comment } : { decision },
        });
        const decided = res.decidedItemIds?.length ? res.decidedItemIds : [target.itemId];
        for (const id of decided) {
          handledIds.add(id);
          succeededIds.push(id);
        }
      } catch (err) {
        if (err instanceof ApiError && err.is("conflict")) {
          conflictIds.push(target.itemId);
        }
        failures.push({
          item: target,
          reason:
            err instanceof ApiError && err.is("conflict")
              ? resolveConflictMessage(err, locale, t)
              : getErrorDisplay(err, locale).description,
        });
      }
    }

    const toRemove = [...succeededIds, ...conflictIds];
    if (toRemove.length > 0) {
      removeItemsFromQueue(toRemove);
    }
    void queryClient.invalidateQueries({ queryKey: requestKeys.approvals() });
    void queryClient.invalidateQueries({ queryKey: requestKeys.approvalsDecided() });

    setBulkSending(false);

    const targetIds = new Set(targets.map((item) => item.itemId));
    const succeededTargetCount = new Set(succeededIds.filter((id) => targetIds.has(id))).size;

    if (failures.length === 0) {
      setBulkMode(null);
      setBulkResult(null);
      toast.showSuccess(
        decision === "rejected"
          ? t("approvals.bulkResultRejected", {
              ok: succeededTargetCount,
              total: targets.length,
            })
          : t("approvals.bulkResultApproved", {
              ok: succeededTargetCount,
              total: targets.length,
            }),
      );
      return;
    }

    setBulkResult({
      total: targets.length,
      succeededCount: succeededTargetCount,
      failures,
    });
  };

  if (meQuery.data && !canSeeApprovals) {
    return <NoAccessState requiredAccess="owner_or_admin" />;
  }

  if (approvalsQuery.error instanceof ApiError && approvalsQuery.error.is("forbidden")) {
    return (
      <NoAccessState
        requiredAccess="owner_or_admin"
        description={getErrorDisplay(approvalsQuery.error, locale).description}
      />
    );
  }

  const tabItems = [
    {
      value: "awaiting" as const,
      label: t("approvals.tabAwaiting"),
      count: approvalsQuery.data && !approvalsCanLoadMore ? actionableCount : undefined,
    },
    {
      value: "decided" as const,
      label: t("approvals.tabDecided"),
    },
    ...(isAdmin
      ? [
          {
            value: "no_approver" as const,
            label: t("approvals.tabNoApprover"),
            count: approvalsQuery.data ? noApproverItems.length : undefined,
          },
        ]
      : []),
  ];

  const getSummary = (): SummaryProps => {
    const label = t("approvals.summaryAria");
    if (meQuery.isLoading || approvalsQuery.isLoading) return { state: "loading", label };
    if (approvalsQuery.isError || actionableCount === 0) {
      return { state: "unavailable", label };
    }
    const unit = selectPlural(actionableCount, locale, {
      one: t("approvals.awaitOne"),
      few: t("approvals.awaitFew"),
      many: t("approvals.awaitOther"),
      other: t("approvals.awaitOther"),
    });
    const inRequests = selectPlural(actionableRequestCount, locale, {
      one: t("approvals.inRequestsOne", { count: actionableRequestCount }),
      few: t("approvals.inRequestsFew", { count: actionableRequestCount }),
      many: t("approvals.inRequestsOther", { count: actionableRequestCount }),
      other: t("approvals.inRequestsOther", { count: actionableRequestCount }),
    });
    const oldestLabel = oldestCreatedAt
      ? t("approvals.oldestWaited", {
          duration: formatElapsedDuration(oldestCreatedAt, locale, t),
        })
      : null;

    return {
      state: "ready",
      label,
      figure: formatCountWithMore(actionableCount, approvalsCanLoadMore, t),
      unit,
      tone: "now",
      note: oldestLabel ? `${inRequests}\u00a0· ${oldestLabel}` : inRequests,
    };
  };

  const renderAwaitingPanel = () => {
    if (approvalsQuery.isLoading) {
      return (
        <PanelBody>
          <SkeletonRows rows={4} />
        </PanelBody>
      );
    }

    if (approvalsQuery.isError && !approvalsQuery.data) {
      return (
        <PanelBody>
          <BlockErrorState
            description={getErrorDisplay(approvalsQuery.error, locale).description}
            onRetry={() => void approvalsQuery.refetch()}
          />
        </PanelBody>
      );
    }

    const newItemsBar =
      newServerItemsCount > 0 ? (
        <div className="panel-h" aria-live="polite">
          <span className="sm mu">
            {selectPlural(newServerItemsCount, locale, {
              one: t("approvals.newItemsOne", { count: newServerItemsCount }),
              few: t("approvals.newItemsFew", { count: newServerItemsCount }),
              many: t("approvals.newItemsOther", { count: newServerItemsCount }),
              other: t("approvals.newItemsOther", { count: newServerItemsCount }),
            })}
          </span>
          <span className="sp" />
          <Button variant="tertiary" size="sm" onClick={handleShowNewItems}>
            {t("approvals.showNewItems")}
          </Button>
        </div>
      ) : null;

    if (queueItems.length === 0 && !approvalsCanLoadMore) {
      return (
        <>
          {newItemsBar}
          <PanelBody>
            <EmptyState
              art="empty"
              title={t("approvals.emptyTitle")}
              description={t("approvals.emptyBody")}
              action={
                <Link to="/approvals" search={{ tab: "decided" }} className="btn s">
                  {t("approvals.tabDecided")}
                </Link>
              }
            />
          </PanelBody>
        </>
      );
    }

    return (
      <>
        {newItemsBar}
        <PanelBody>
          <ApprovalsQueueTable
            items={queueItems}
            me={me}
            selectedIds={selectedIds}
            pendingItemIds={pendingItemIds}
            bulkBusy={bulkSending}
            onToggleItem={(itemId, checked) => {
              setSelectedIds((prev) => {
                const next = new Set(prev);
                if (checked) next.add(itemId);
                else next.delete(itemId);
                return next;
              });
            }}
            onToggleGroup={(ids, checked) => {
              setSelectedIds((prev) => {
                const next = new Set(prev);
                for (const id of ids) {
                  if (checked) next.add(id);
                  else next.delete(id);
                }
                return next;
              });
            }}
            onToggleAll={(checked) => {
              if (checked) {
                setSelectedIds(new Set(actionableItems.map((item) => item.itemId)));
              } else {
                setSelectedIds(new Set());
              }
            }}
            onApprove={handleApproveSingle}
            onReject={(item) => {
              setRejectDialogError(undefined);
              setRejectTarget(item);
            }}
          />
        </PanelBody>
        <PanelFooter
          count={t("approvals.footerCount", {
            count: formatCountWithMore(queueItems.length, approvalsCanLoadMore, t),
          })}
          note={
            approvalsQuery.isFetchNextPageError ? (
              <span className="err-tx">
                {getErrorDisplay(approvalsQuery.error, locale).description}
              </span>
            ) : hasTwoStepPrivilegedItem ? (
              t("approvals.footerNotePrivilegedTwoSteps")
            ) : (
              t("approvals.footerNote")
            )
          }
          actions={
            approvalsCanLoadMore ? (
              <ShowMoreButton
                hasMore={approvalsCanLoadMore}
                isFetchingNextPage={approvalsQuery.isFetchingNextPage}
                isFetchNextPageError={approvalsQuery.isFetchNextPageError}
                onLoadMore={() => void approvalsQuery.fetchNextPage()}
              />
            ) : undefined
          }
        />
      </>
    );
  };

  const renderDecidedPanel = () => {
    if (decidedQuery.isLoading) {
      return (
        <PanelBody>
          <SkeletonRows rows={4} />
        </PanelBody>
      );
    }

    if (decidedQuery.isError && !decidedQuery.data) {
      return (
        <PanelBody>
          <BlockErrorState
            description={getErrorDisplay(decidedQuery.error, locale).description}
            onRetry={() => void decidedQuery.refetch()}
          />
        </PanelBody>
      );
    }

    if (decidedItems.length === 0 && !decidedCanLoadMore) {
      return (
        <PanelBody>
          <EmptyState
            art="empty"
            title={t("approvals.decidedEmptyTitle")}
            description={t("approvals.decidedEmptyBody")}
          />
        </PanelBody>
      );
    }

    return (
      <>
        <PanelBody>
          <DecidedTable items={decidedItems} />
        </PanelBody>
        <PanelFooter
          count={t("approvals.footerCount", {
            count: formatCountWithMore(decidedItems.length, decidedCanLoadMore, t),
          })}
          note={
            decidedQuery.isFetchNextPageError ? (
              <span className="err-tx">
                {getErrorDisplay(decidedQuery.error, locale).description}
              </span>
            ) : (
              t("approvals.decidedFooterNote")
            )
          }
          actions={
            decidedCanLoadMore ? (
              <ShowMoreButton
                hasMore={decidedCanLoadMore}
                isFetchingNextPage={decidedQuery.isFetchingNextPage}
                isFetchNextPageError={decidedQuery.isFetchNextPageError}
                onLoadMore={() => void decidedQuery.fetchNextPage()}
              />
            ) : undefined
          }
        />
      </>
    );
  };

  const renderNoApproverPanel = () => {
    if (approvalsQuery.isLoading) {
      return (
        <PanelBody>
          <SkeletonRows rows={3} />
        </PanelBody>
      );
    }

    if (approvalsQuery.isError && !approvalsQuery.data) {
      return (
        <PanelBody>
          <BlockErrorState
            description={getErrorDisplay(approvalsQuery.error, locale).description}
            onRetry={() => void approvalsQuery.refetch()}
          />
        </PanelBody>
      );
    }

    if (noApproverItems.length === 0) {
      return (
        <PanelBody>
          <EmptyState
            art="clear"
            title={t("approvals.noApproverEmptyTitle")}
            description={t("approvals.noApproverEmptyBody")}
          />
        </PanelBody>
      );
    }

    return (
      <>
        <PanelBody>
          <NoApproverTable items={noApproverItems} />
        </PanelBody>
        <PanelFooter
          count={t("approvals.footerCount", { count: noApproverItems.length })}
          note={t("approvals.noApproverFooterNote")}
          actions={
            <Link to={"/admin/users" as "/"} className="btn s">
              {t("approvals.openUsers")}
            </Link>
          }
        />
      </>
    );
  };

  const rejectRequestItemCount = rejectTarget
    ? queueItems.filter((item) => item.requestId === rejectTarget.requestId).length
    : 1;

  return (
    <div className="stack">
      <PageHead
        title={
          <span ref={headingRef} tabIndex={-1}>
            {t("nav.approvals")}
          </span>
        }
        summary={getSummary()}
        tabs={
          <Tabs
            items={tabItems}
            value={effectiveTab}
            onValueChange={onTabChange}
            ariaLabel={t("approvals.tabsAria")}
          />
        }
      />

      {approvalsQuery.isError && approvalsQuery.data ? (
        <LostConnectionBanner
          lastDataAt={approvalsQuery.dataUpdatedAt}
          onRetry={() =>
            void (approvalsQuery.isFetchNextPageError
              ? approvalsQuery.fetchNextPage()
              : approvalsQuery.refetch())
          }
        />
      ) : effectiveTab === "decided" && decidedQuery.isError && decidedQuery.data ? (
        <LostConnectionBanner
          lastDataAt={decidedQuery.dataUpdatedAt}
          onRetry={() =>
            void (decidedQuery.isFetchNextPageError
              ? decidedQuery.fetchNextPage()
              : decidedQuery.refetch())
          }
        />
      ) : null}

      {inlineError ? (
        <Banner
          tone="err"
          action={
            <Button variant="tertiary" size="sm" onClick={() => setInlineError(null)}>
              {t("common.close")}
            </Button>
          }
        >
          {inlineError}
        </Banner>
      ) : null}

      <div ref={queuePanelRef}>
        <Panel>
          {effectiveTab === "awaiting"
            ? renderAwaitingPanel()
            : effectiveTab === "decided"
              ? renderDecidedPanel()
              : renderNoApproverPanel()}
        </Panel>
      </div>

      {effectiveTab === "awaiting" && selectedIds.size > 0 ? (
        <section
          className="over bar flex-wrap"
          aria-label={t("approvals.selectedCount", {
            selected: selectedIds.size,
            total: actionableCount,
          })}
        >
          <div className="col flex-1 min-w-0">
            <span className="b">
              {t("approvals.selectedCount", {
                selected: selectedIds.size,
                total: actionableCount,
              })}
            </span>
            <span className="sm mu">
              {selectPlural(selectedRequestCount, locale, {
                one: t("approvals.selectedMetaOne", { count: selectedRequestCount }),
                few: t("approvals.selectedMetaFew", { count: selectedRequestCount }),
                many: t("approvals.selectedMetaOther", { count: selectedRequestCount }),
                other: t("approvals.selectedMetaOther", { count: selectedRequestCount }),
              })}
            </span>
          </div>
          <div className="acts">
            <Button
              variant="tertiary"
              size="sm"
              disabled={bulkSending}
              onClick={() => setSelectedIds(new Set())}
            >
              {t("common.clearSelection")}
            </Button>
            <Button
              variant="danger"
              size="sm"
              disabled={bulkSending}
              onClick={() => {
                setBulkResult(null);
                setBulkMode("reject");
              }}
            >
              {t("approvals.rejectSelected")}
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={bulkSending}
              onClick={() => {
                setBulkResult(null);
                setBulkMode("approve");
              }}
            >
              {t("approvals.approveSelected")}
            </Button>
          </div>
        </section>
      ) : null}

      <RejectItemDialog
        item={rejectTarget}
        requestItemCount={rejectRequestItemCount}
        busy={rejectTarget ? pendingItemIds.has(rejectTarget.itemId) : false}
        error={rejectDialogError}
        onOpenChange={(open) => {
          if (!open) {
            setRejectTarget(null);
            setRejectDialogError(undefined);
          }
        }}
        onSubmit={handleRejectSingleSubmit}
      />

      <BulkDecisionDialog
        mode={bulkMode}
        items={selectedItemsList}
        sending={bulkSending}
        sentCount={bulkSentCount}
        result={bulkResult}
        onClose={() => {
          setBulkMode(null);
          setBulkResult(null);
        }}
        onConfirmApprove={() => {
          void runBulkDecision("approved");
        }}
        onConfirmReject={(comment) => {
          void runBulkDecision("rejected", comment);
        }}
      />
    </div>
  );
}
