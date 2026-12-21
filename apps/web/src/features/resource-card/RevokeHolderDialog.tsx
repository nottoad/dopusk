import type { EntitlementHolder, RevokeGrantResponse } from "@dopusk/contract";
import { ConfirmDialog, TextField, useToast } from "@dopusk/ui";
import { useForm } from "@tanstack/react-form";
import {
  type Query,
  type QueryCacheNotifyEvent,
  type QueryClient,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { z } from "zod";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  adminKeys,
  catalogKeys,
  grantKeys,
  requestKeys,
  revokeGrantMutationOptions,
} from "../../services";

type HoldersPage = { items: unknown[] };
type InfiniteHoldersData = { pages: unknown[] };

interface QueryFetchState {
  isFull: boolean;
  startSeq: number;
}

interface PendingRevokeStore {
  seq: number;
  pendingByEntitlement: Map<number, Map<number, number>>;
  snapshots: Map<number, ReadonlySet<number>>;
  queryFetchState: WeakMap<Query, QueryFetchState>;
  listeners: Set<() => void>;
  scheduledInvalidations: Set<number>;
}

const EMPTY_PENDING_GRANT_IDS: ReadonlySet<number> = new Set();
const pendingRevokeStores = new WeakMap<QueryClient, PendingRevokeStore>();

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFetchMoreMeta(meta: unknown): boolean {
  return isObject(meta) && "fetchMore" in meta && Boolean(meta.fetchMore);
}

function extractHoldersEntitlementId(queryKey: readonly unknown[]): number | null {
  if (
    queryKey.length >= 3 &&
    queryKey[0] === "catalog" &&
    queryKey[1] === "holders" &&
    typeof queryKey[2] === "number"
  ) {
    return queryKey[2];
  }
  return null;
}

function notifyPendingStore(store: PendingRevokeStore): void {
  for (const listener of store.listeners) {
    listener();
  }
}

function updatePendingSnapshot(store: PendingRevokeStore, entitlementId: number): void {
  const entries = store.pendingByEntitlement.get(entitlementId);
  if (!entries || entries.size === 0) {
    store.pendingByEntitlement.delete(entitlementId);
    store.snapshots.delete(entitlementId);
  } else {
    store.snapshots.set(entitlementId, new Set(entries.keys()));
  }
}

function scheduleHoldersReinvalidation(
  queryClient: QueryClient,
  store: PendingRevokeStore,
  entitlementId: number,
): void {
  if (store.scheduledInvalidations.has(entitlementId)) return;
  store.scheduledInvalidations.add(entitlementId);
  queueMicrotask(() => {
    store.scheduledInvalidations.delete(entitlementId);
    const pending = store.pendingByEntitlement.get(entitlementId);
    if (!pending || pending.size === 0) return;
    let maxAcceptedSeq = 0;
    for (const seq of pending.values()) {
      if (seq > maxAcceptedSeq) maxAcceptedSeq = seq;
    }
    const holderQueries = queryClient
      .getQueryCache()
      .findAll({ queryKey: ["catalog", "holders", entitlementId] });
    const hasCoveringFullFetch = holderQueries.some((q) => {
      if (q.state.fetchStatus !== "fetching" || isFetchMoreMeta(q.state.fetchMeta)) {
        return false;
      }
      const fetchState = store.queryFetchState.get(q);
      return Boolean(fetchState?.isFull && fetchState.startSeq > maxAcceptedSeq);
    });
    if (hasCoveringFullFetch) return;
    try {
      void queryClient
        .invalidateQueries({ queryKey: ["catalog", "holders", entitlementId] })
        .catch(() => {
          // A local invalidation failure must not produce an unhandled rejection.
        });
    } catch {
      // A local invalidation failure must not interrupt the cache subscriber.
    }
  });
}

function settleFullFetch(
  queryClient: QueryClient,
  store: PendingRevokeStore,
  entitlementId: number,
  startSeq: number,
): void {
  const pending = store.pendingByEntitlement.get(entitlementId);
  if (!pending || pending.size === 0) return;
  let removed = false;
  for (const [grantId, acceptedSeq] of pending) {
    if (acceptedSeq < startSeq) {
      pending.delete(grantId);
      removed = true;
    }
  }
  if (removed) {
    updatePendingSnapshot(store, entitlementId);
    notifyPendingStore(store);
  }
  if (pending.size > 0) {
    scheduleHoldersReinvalidation(queryClient, store, entitlementId);
  }
}

function handleQueryCacheEvent(
  queryClient: QueryClient,
  store: PendingRevokeStore,
  event: QueryCacheNotifyEvent,
): void {
  const entitlementId = extractHoldersEntitlementId(event.query.queryKey);
  if (entitlementId === null) return;

  if (event.type === "removed") {
    const remaining = queryClient
      .getQueryCache()
      .findAll({ queryKey: ["catalog", "holders", entitlementId] });
    if (remaining.length === 0 && store.pendingByEntitlement.has(entitlementId)) {
      store.pendingByEntitlement.delete(entitlementId);
      store.snapshots.delete(entitlementId);
      notifyPendingStore(store);
    }
    return;
  }

  if (event.type !== "updated") return;

  const { action } = event;
  if (action.type === "fetch") {
    store.queryFetchState.set(event.query, {
      isFull: !isFetchMoreMeta(action.meta),
      startSeq: ++store.seq,
    });
    return;
  }

  if (action.type === "success") {
    if (action.manual === true) return;
    const fetchState = store.queryFetchState.get(event.query);
    if (fetchState?.isFull) {
      settleFullFetch(queryClient, store, entitlementId, fetchState.startSeq);
    } else if ((store.pendingByEntitlement.get(entitlementId)?.size ?? 0) > 0) {
      scheduleHoldersReinvalidation(queryClient, store, entitlementId);
    }
    return;
  }

  if (action.type === "error") {
    const fetchState = store.queryFetchState.get(event.query);
    if (fetchState?.isFull) {
      settleFullFetch(queryClient, store, entitlementId, fetchState.startSeq);
    } else if ((store.pendingByEntitlement.get(entitlementId)?.size ?? 0) > 0) {
      scheduleHoldersReinvalidation(queryClient, store, entitlementId);
    }
  }
}

function getPendingRevokeStore(queryClient: QueryClient): PendingRevokeStore {
  const existing = pendingRevokeStores.get(queryClient);
  if (existing) return existing;
  const store: PendingRevokeStore = {
    seq: 0,
    pendingByEntitlement: new Map(),
    snapshots: new Map(),
    queryFetchState: new WeakMap(),
    listeners: new Set(),
    scheduledInvalidations: new Set(),
  };
  pendingRevokeStores.set(queryClient, store);
  queryClient.getQueryCache().subscribe((event) => {
    handleQueryCacheEvent(queryClient, store, event);
  });
  return store;
}

function markGrantRevokePending(
  queryClient: QueryClient,
  entitlementId: number,
  grantId: number,
): number {
  const store = getPendingRevokeStore(queryClient);
  const acceptedSeq = ++store.seq;
  let pending = store.pendingByEntitlement.get(entitlementId);
  if (!pending) {
    pending = new Map();
    store.pendingByEntitlement.set(entitlementId, pending);
  }
  pending.set(grantId, acceptedSeq);
  updatePendingSnapshot(store, entitlementId);
  notifyPendingStore(store);
  return acceptedSeq;
}

function isGrantRevokePending(
  queryClient: QueryClient,
  entitlementId: number,
  grantId: number,
): boolean {
  const store = pendingRevokeStores.get(queryClient);
  return store?.pendingByEntitlement.get(entitlementId)?.has(grantId) ?? false;
}

function recordActiveHoldersFullFetch(
  queryClient: QueryClient,
  entitlementId: number,
  acceptedSeq: number,
): boolean {
  const store = getPendingRevokeStore(queryClient);
  const holderQueries = queryClient
    .getQueryCache()
    .findAll({ queryKey: ["catalog", "holders", entitlementId] });
  let observedRealFetch = false;
  for (const query of holderQueries) {
    if (query.state.fetchStatus !== "idle" && !isFetchMoreMeta(query.state.fetchMeta)) {
      store.queryFetchState.set(query, { isFull: true, startSeq: ++store.seq });
      observedRealFetch = true;
      continue;
    }
    const existing = store.queryFetchState.get(query);
    if (existing?.isFull && existing.startSeq > acceptedSeq) {
      observedRealFetch = true;
    }
  }
  return observedRealFetch;
}

function clearPendingRevokeIfUnfetched(
  queryClient: QueryClient,
  entitlementId: number,
  grantId: number,
  acceptedSeq: number,
): void {
  const store = getPendingRevokeStore(queryClient);
  const pending = store.pendingByEntitlement.get(entitlementId);
  if (!pending || pending.get(grantId) !== acceptedSeq) return;
  const hasPendingHoldersQuery = queryClient
    .getQueryCache()
    .findAll({ queryKey: ["catalog", "holders", entitlementId] })
    .some((q) => q.state.fetchStatus !== "idle" || q.state.isInvalidated);
  if (hasPendingHoldersQuery) return;
  pending.delete(grantId);
  updatePendingSnapshot(store, entitlementId);
  notifyPendingStore(store);
}

export function usePendingRevokeGrantIds(entitlementId: number): ReadonlySet<number> {
  const queryClient = useQueryClient();
  const store = getPendingRevokeStore(queryClient);
  const subscribe = useCallback(
    (listener: () => void) => {
      store.listeners.add(listener);
      return () => {
        store.listeners.delete(listener);
      };
    },
    [store],
  );
  const getSnapshot = useCallback(
    () => store.snapshots.get(entitlementId) ?? EMPTY_PENDING_GRANT_IDS,
    [store, entitlementId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function isHoldersPage(value: unknown): value is HoldersPage {
  return isObject(value) && Array.isArray(value.items);
}

function isInfiniteHoldersData(value: unknown): value is InfiniteHoldersData {
  return isObject(value) && Array.isArray(value.pages);
}

function markPageRevoking(page: HoldersPage, grantId: number): HoldersPage {
  return {
    ...page,
    items: page.items.map((item) =>
      isObject(item) && item.grantId === grantId ? { ...item, status: "revoking" } : item,
    ),
  };
}

function markHoldersRevoking(prev: unknown, grantId: number): unknown {
  if (isInfiniteHoldersData(prev)) {
    return {
      ...prev,
      pages: prev.pages.map((page) =>
        isHoldersPage(page) ? markPageRevoking(page, grantId) : page,
      ),
    };
  }
  if (isHoldersPage(prev)) {
    return markPageRevoking(prev, grantId);
  }
  return prev;
}

export interface RevokeHolderDialogProps {
  entitlementId: number;
  resourceName: string;
  systemName: string;
  holder: EntitlementHolder | null;
  onOpenChange: (open: boolean) => void;
}

export function RevokeHolderDialog({
  entitlementId,
  resourceName,
  systemName,
  holder,
  onOpenChange,
}: RevokeHolderDialogProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const revokeMutation = useMutation(revokeGrantMutationOptions());
  const submittingRef = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);

  const schema = useMemo(
    () =>
      z.object({
        comment: z.string().trim().min(1, t("resourceCard.revoke.commentError")),
      }),
    [t],
  );

  const form = useForm({
    defaultValues: { comment: "" },
    validators: {
      onSubmit: ({ value }) => {
        const parsed = schema.safeParse(value);
        if (parsed.success) return undefined;
        return {
          fields: {
            comment: parsed.error.issues[0]?.message ?? t("resourceCard.revoke.commentError"),
          },
        };
      },
    },
    onSubmit: async ({ value }) => {
      if (
        !holder ||
        submittingRef.current ||
        isGrantRevokePending(queryClient, entitlementId, holder.grantId)
      ) {
        return;
      }
      submittingRef.current = true;
      setSubmitting(true);
      setServerError(null);
      let result: RevokeGrantResponse;
      try {
        result = await revokeMutation.mutateAsync({
          id: holder.grantId,
          body: { comment: value.comment.trim() },
        });
      } catch (err) {
        submittingRef.current = false;
        setSubmitting(false);
        setServerError(getErrorDisplay(err, locale).description);
        return;
      }
      const acceptedGrantId = holder.grantId;
      const acceptedSeq = markGrantRevokePending(queryClient, entitlementId, acceptedGrantId);
      const requestId = result.requestId;
      if (requestId === undefined && result.status === "revoking") {
        try {
          queryClient.setQueriesData<unknown>(
            { queryKey: ["catalog", "holders", entitlementId] },
            (prev: unknown) => markHoldersRevoking(prev, acceptedGrantId),
          );
        } catch {
          // The server already accepted the revocation; a local cache sync failure must not report it as failed.
        }
      }
      let holdersInvalidatePromise: Promise<unknown>;
      try {
        holdersInvalidatePromise = queryClient.invalidateQueries({
          queryKey: ["catalog", "holders", entitlementId],
        });
      } catch {
        holdersInvalidatePromise = Promise.resolve();
      }
      const observedRealFetch = recordActiveHoldersFullFetch(
        queryClient,
        entitlementId,
        acceptedSeq,
      );
      const settledHoldersInvalidate = holdersInvalidatePromise.catch(() => {
        // Post-acceptance invalidation errors must not cause unhandled rejections.
      });
      if (!observedRealFetch) {
        void settledHoldersInvalidate.finally(() => {
          clearPendingRevokeIfUnfetched(queryClient, entitlementId, acceptedGrantId, acceptedSeq);
        });
      }
      const secondaryInvalidationKeys: Array<readonly unknown[]> = [
        catalogKeys.detail(entitlementId),
        grantKeys.all,
        adminKeys.audit({ objectType: "entitlement", objectId: entitlementId }),
      ];
      if (requestId !== undefined) {
        secondaryInvalidationKeys.push(requestKeys.all);
      }
      for (const queryKey of secondaryInvalidationKeys) {
        try {
          void queryClient.invalidateQueries({ queryKey }).catch(() => {
            // Secondary invalidation errors must not cause unhandled rejections.
          });
        } catch {
          // Ignore synchronous invalidation errors after server-side acceptance.
        }
      }
      onOpenChange(false);
      if (requestId !== undefined) {
        toast.showSuccess(
          t("resourceCard.revoke.toastRequested", {
            id: requestId,
            person: holder.person.fullName,
          }),
        );
      } else if (result.status === "revoking") {
        toast.showSuccess(t("resourceCard.revoke.toast", { person: holder.person.fullName }));
      }
    },
  });

  useEffect(() => {
    submittingRef.current = false;
    setSubmitting(false);
    if (holder) {
      form.reset({ comment: "" });
      setServerError(null);
    }
  }, [holder, form]);

  return (
    <ConfirmDialog
      open={Boolean(holder)}
      onOpenChange={(next) => {
        if (!revokeMutation.isPending && !submitting) {
          onOpenChange(next);
        }
      }}
      title={t("resourceCard.revoke.title", {
        resource: resourceName,
        person: holder?.person.fullName ?? "",
      })}
      description={t("resourceCard.revoke.description", { system: systemName })}
      confirmLabel={t("resourceCard.revoke.confirm")}
      cancelLabel={t("common.keep")}
      intent="destructive"
      busy={revokeMutation.isPending || submitting}
      busyLabel={t("resourceCard.revoke.busy")}
      error={serverError ?? undefined}
      onConfirm={() => {
        void form.handleSubmit();
      }}
    >
      <form.Field name="comment">
        {(field) => {
          const err = field.state.meta.errors[0] ? String(field.state.meta.errors[0]) : undefined;
          return (
            <TextField
              id="revoke-holder-comment"
              label={t("resourceCard.revoke.commentLabel")}
              placeholder={t("resourceCard.revoke.commentPlaceholder")}
              hint={t("resourceCard.revoke.commentHint")}
              value={field.state.value}
              error={err}
              onBlur={field.handleBlur}
              onChange={(e) => field.handleChange(e.target.value)}
            />
          );
        }}
      </form.Field>
    </ConfirmDialog>
  );
}
