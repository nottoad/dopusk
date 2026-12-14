import type { MyGrant } from "@dopusk/contract";
import { selectPlural } from "@dopusk/i18n";
import {
  PageHead,
  Panel,
  PanelBody,
  PanelHeader,
  ResourceTiles,
  StatusBadge,
  Tag,
} from "@dopusk/ui";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import { grantsMineQueryOptions } from "../../services/grants";
import { meQueryOptions } from "../../services/me";
import { approvalsListQueryOptions } from "../../services/requests";
import { formatCountWithMore } from "../lists/ShowMoreButton";
import { useInfiniteList } from "../lists/useInfiniteList";
import { parseServerTimeMs } from "../my-access/grantDates";
import { isOwnerOrAdmin } from "../shell/navigation";
import { BlockErrorState, LostConnectionBanner } from "../shell/StateScreens";
import { buildLauncherTiles } from "./buildLauncherTiles";
import { HomeResources } from "./HomeResources";

const grantKey = (grant: MyGrant) => grant.id;

export function HomeView() {
  const { t, locale } = useI18n();
  const me = useQuery(meQueryOptions()).data;
  const canSeeApprovals = me !== undefined && isOwnerOrAdmin(me);
  const { data: approvals } = useQuery({
    ...approvalsListQueryOptions(),
    enabled: canSeeApprovals,
  });
  const approvalsCount = canSeeApprovals
    ? (approvals?.items.filter((item) => !item.isOwn).length ?? 0)
    : 0;
  const { query: grantsQuery, items } = useInfiniteList({
    getOptions: (cursor) => grantsMineQueryOptions(cursor ? { cursor } : undefined),
    getItemKey: grantKey,
    loadAll: true,
  });

  const serverTimeMs = parseServerTimeMs(
    grantsQuery.data?.pages[0]?.serverTime,
    grantsQuery.dataUpdatedAt,
  );
  const { tiles, withoutLink, expiring } = buildLauncherTiles(items, serverTimeMs);
  const loading = grantsQuery.isPending || (grantsQuery.hasNextPage && !grantsQuery.isError);
  const summaryLabel = t("home.summary.aria");
  const retryGrants = () => {
    void (grantsQuery.isFetchNextPageError ? grantsQuery.fetchNextPage() : grantsQuery.refetch());
  };
  const expiringHeading = selectPlural(expiring, locale, {
    one: t("myAccess.now.expiringOne", { count: expiring }),
    few: t("myAccess.now.expiringFew", { count: expiring }),
    other: t("myAccess.now.expiringOther", { count: expiring }),
  });

  return (
    <div className="stack">
      <PageHead
        title={t("nav.home")}
        lead={t("home.lead")}
        summary={
          loading
            ? { state: "loading", label: summaryLabel }
            : grantsQuery.isError || tiles.length === 0
              ? { state: "unavailable", label: summaryLabel }
              : {
                  state: "ready",
                  label: summaryLabel,
                  figure: tiles.length,
                  unit: selectPlural(tiles.length, locale, {
                    one: t("home.summary.one"),
                    few: t("home.summary.few"),
                    other: t("home.summary.other"),
                  }),
                }
        }
      />
      {approvalsCount > 0 || (!loading && expiring > 0) ? (
        <Panel>
          <PanelHeader title={t("myAccess.now.title")} />
          <PanelBody>
            {approvalsCount > 0 ? (
              <div className="li flex-wrap">
                <div className="row flex-wrap gap-ui-8">
                  <span className="b">
                    {t("home.now.waitingApprovals", {
                      count: formatCountWithMore(approvalsCount, Boolean(approvals?.nextCursor), t),
                    })}
                  </span>
                  <Tag tone="now">{t("common.needsYourDecision")}</Tag>
                </div>
                <Link to="/approvals" className="btn p ml-auto">
                  {t("home.now.openApprovals")}
                </Link>
              </div>
            ) : null}
            {!loading && expiring > 0 ? (
              <div className="li flex-wrap">
                <StatusBadge tone="warn" shape="clock" label={expiringHeading} />
                <Link to="/access" search={{ filter: "expiring" }} className="btn s ml-auto">
                  {t("home.now.openExpiring")}
                </Link>
              </div>
            ) : null}
          </PanelBody>
        </Panel>
      ) : null}
      {grantsQuery.isError && grantsQuery.data ? (
        <LostConnectionBanner lastDataAt={grantsQuery.dataUpdatedAt} onRetry={retryGrants} />
      ) : null}
      {loading || (grantsQuery.isError && !grantsQuery.data) ? (
        <Panel>
          <PanelHeader title={t("home.resources")} />
          <PanelBody>
            {loading ? (
              <ResourceTiles loading />
            ) : (
              <BlockErrorState
                description={getErrorDisplay(grantsQuery.error, locale).description}
                onRetry={retryGrants}
              />
            )}
          </PanelBody>
        </Panel>
      ) : me ? (
        <HomeResources
          key={me.person.id}
          personId={me.person.id}
          isAdmin={me.role === "admin"}
          tiles={tiles}
          withoutLink={withoutLink}
        />
      ) : null}
    </div>
  );
}
