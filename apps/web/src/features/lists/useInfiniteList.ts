import {
  type InfiniteData,
  keepPreviousData,
  type Query,
  type QueryFunction,
  type QueryKey,
  type SkipToken,
  useInfiniteQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useMemo } from "react";

export interface CursorListPage<TItem> {
  items: readonly TItem[];
  nextCursor: string | null;
}

export interface CursorQueryOptions<TPage, TQueryKey extends QueryKey = QueryKey> {
  queryKey: TQueryKey;
  queryFn?: QueryFunction<TPage, TQueryKey, never> | SkipToken;
}

function mergeCursorPages<TItem, TKey extends string | number>(
  pages: readonly (CursorListPage<TItem> | undefined)[] | undefined,
  getKey: (item: TItem) => TKey,
): TItem[] {
  if (!pages) return [];
  const seen = new Set<TKey>();
  const merged: TItem[] = [];
  for (const page of pages) {
    if (!page) continue;
    for (const item of page.items) {
      const key = getKey(item);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(item);
    }
  }
  return merged;
}

export function useInfiniteList<
  TPage extends CursorListPage<TItem>,
  TItem,
  TItemKey extends string | number,
  TQueryKey extends QueryKey,
>({
  getOptions,
  getItemKey,
  enabled = true,
  refetchInterval,
  refetchIntervalInBackground,
  loadAll = false,
}: {
  getOptions: (cursor?: string) => CursorQueryOptions<TPage, TQueryKey>;
  getItemKey: (item: TItem) => TItemKey;
  enabled?: boolean;
  loadAll?: boolean;
  refetchInterval?:
    | number
    | false
    | ((
        query: Query<
          TPage,
          Error,
          InfiniteData<TPage, string | undefined>,
          readonly [...TQueryKey, "infinite"]
        >,
      ) => number | false | undefined);
  refetchIntervalInBackground?: boolean;
}) {
  const queryClient = useQueryClient();
  const baseOptions = getOptions(undefined);

  const query = useInfiniteQuery<
    TPage,
    Error,
    InfiniteData<TPage, string | undefined>,
    readonly [...TQueryKey, "infinite"],
    string | undefined
  >({
    queryKey: [...baseOptions.queryKey, "infinite"] as const,
    initialPageParam: undefined,
    queryFn: async ({ pageParam, signal }) => {
      const opts = pageParam ? getOptions(pageParam) : baseOptions;
      if (typeof opts.queryFn !== "function") {
        throw new Error("queryOptions.queryFn is unavailable");
      }
      return opts.queryFn({
        queryKey: opts.queryKey,
        client: queryClient,
        meta: undefined,
        signal,
      });
    },
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    enabled,
    placeholderData: keepPreviousData,
    refetchInterval,
    refetchIntervalInBackground,
  });

  const items = useMemo(
    () => mergeCursorPages(query.data?.pages, getItemKey),
    [query.data?.pages, getItemKey],
  );

  const canLoadMore = !query.isPlaceholderData && Boolean(query.hasNextPage);

  useEffect(() => {
    if (enabled && loadAll && canLoadMore && !query.isFetching && !query.isFetchNextPageError) {
      void query.fetchNextPage();
    }
  }, [
    enabled,
    loadAll,
    canLoadMore,
    query.isFetching,
    query.isFetchNextPageError,
    query.fetchNextPage,
  ]);

  return {
    query,
    items,
    canLoadMore,
  };
}
