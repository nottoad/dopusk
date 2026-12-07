import type { SnapshotObject, SystemObjectsQuery } from "@dopusk/contract";
import { queryOptions } from "@tanstack/react-query";
import { systemKeys, systemObjectsQueryOptions } from "../../services";

export function catalogSnapshotObjectsQueryOptions(
  code: string,
  kind?: SystemObjectsQuery["kind"],
) {
  return queryOptions({
    queryKey: [...systemKeys.objects(code), "all", kind],
    queryFn: async ({ client, signal }) => {
      const items: SnapshotObject[] = [];
      const seenCursors = new Set<string>();
      let cursor: string | undefined;
      for (;;) {
        const opts = systemObjectsQueryOptions(code, { kind, cursor });
        if (typeof opts.queryFn !== "function") {
          throw new Error("systemObjectsQueryOptions.queryFn is unavailable");
        }
        const page = await opts.queryFn({
          queryKey: opts.queryKey,
          client,
          meta: undefined,
          signal,
        });
        items.push(...page.items);
        const next = page.nextCursor;
        if (!next || seenCursors.has(next)) {
          return { ...page, items, nextCursor: null };
        }
        seenCursors.add(next);
        cursor = next;
      }
    },
  });
}
