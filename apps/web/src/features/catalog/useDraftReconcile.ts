import type { CatalogItem } from "@dopusk/contract";
import { useMemo } from "react";
import { catalogListQueryOptions } from "../../services";
import { useInfiniteList } from "../lists/useInfiniteList";

const getCatalogItemKey = (item: CatalogItem) => item.id;

export function useDraftReconcile(recipientId: number | undefined, enabled: boolean) {
  const { query, items } = useInfiniteList({
    getOptions: (cursor) => {
      const list = catalogListQueryOptions({ for: recipientId, cursor });
      return {
        // Loading every page must not expand the visible catalog list.
        queryKey: [...list.queryKey, "reconcile"] as const,
        queryFn: (context) => {
          if (!list.queryFn) throw new Error("Missing catalog list queryFn");
          return list.queryFn({ ...context, queryKey: list.queryKey });
        },
      };
    },
    getItemKey: getCatalogItemKey,
    enabled,
    loadAll: true,
  });

  const catalogItemsById = useMemo(() => {
    const map = new Map<number, CatalogItem>();
    if (enabled && !query.isPlaceholderData) {
      for (const item of items) {
        map.set(item.id, item);
      }
    }
    return map;
  }, [enabled, items, query.isPlaceholderData]);

  return {
    catalogItemsById,
    catalogLoaded:
      enabled &&
      query.isSuccess &&
      !query.isPlaceholderData &&
      !query.hasNextPage &&
      !query.isFetching,
    catalogError: enabled && query.isError,
    retryCatalog: () => (query.isFetchNextPageError ? query.fetchNextPage() : query.refetch()),
  };
}
