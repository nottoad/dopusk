import { formatDate } from "@dopusk/i18n";
import { Panel, PanelBody, PanelHeader, SkeletonRows } from "@dopusk/ui";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import { meQueryOptions, setupStateQueryOptions } from "../../services";
import { linkInText, PersonLink } from "../links";
import { BlockErrorState } from "../shell/StateScreens";

export function SetupStatusPanel() {
  const { t, locale } = useI18n();
  const { data: me } = useQuery(meQueryOptions());
  const setupQuery = useQuery(setupStateQueryOptions());
  const state = setupQuery.data;

  return (
    <Panel>
      <PanelHeader title={t("setup.panel.title")} />
      <PanelBody pad>
        {setupQuery.isLoading ? (
          <SkeletonRows rows={2} />
        ) : !state ? (
          <BlockErrorState
            description={getErrorDisplay(setupQuery.error, locale).description}
            onRetry={() => void setupQuery.refetch()}
          />
        ) : (
          <div className="col gap-ui-8">
            <span>
              {state.completedAt && state.completedBy
                ? linkInText(
                    t("setup.panel.finished", {
                      date: formatDate(state.completedAt, locale, "short"),
                    }),
                    "person",
                    <PersonLink person={state.completedBy} viewer={{ me }} variant="inline" />,
                  )
                : t("setup.panel.notFinished", { count: state.openSteps })}
            </span>
            <Link to="/admin/setup" search={{ step: "summary" }}>
              {t("setup.panel.open")}
            </Link>
          </div>
        )}
      </PanelBody>
    </Panel>
  );
}
