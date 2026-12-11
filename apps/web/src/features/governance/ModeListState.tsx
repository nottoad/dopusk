import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import { BlockErrorState } from "../shell/StateScreens";

interface ModeListQuery {
  isFetching: boolean;
  isError: boolean;
  error: unknown;
  refetch: () => Promise<unknown>;
  isFetchingNextPage?: boolean;
  isFetchNextPageError?: boolean;
  fetchNextPage?: () => Promise<unknown>;
}

export function ModeListState({ query }: { query: ModeListQuery }) {
  const { t, locale } = useI18n();
  if (query.isFetching && !query.isFetchingNextPage) {
    return (
      <p className="sm mu" role="status">
        {t("common.loadingMore")}
      </p>
    );
  }
  if (query.isError) {
    return (
      <BlockErrorState
        description={getErrorDisplay(query.error, locale).description}
        onRetry={() =>
          void (query.isFetchNextPageError && query.fetchNextPage
            ? query.fetchNextPage()
            : query.refetch())
        }
      />
    );
  }
  return null;
}
