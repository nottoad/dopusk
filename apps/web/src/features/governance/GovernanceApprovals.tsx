import { formatNumber, selectPlural } from "@dopusk/i18n";
import { Banner, Button, Panel, PanelBody, PanelHeader } from "@dopusk/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import { governanceDecisionMutationOptions, governancePendingQueryOptions } from "../../services";
import { governanceErrorDisplay } from "./errors";
import { refreshApprovedViews } from "./modeViews";

export function GovernanceApprovals({
  personId,
  enabled,
}: {
  personId?: number;
  enabled: boolean;
}) {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();
  const query = useQuery({ ...governancePendingQueryOptions(), enabled });
  const decision = useMutation({
    ...governanceDecisionMutationOptions(),
    onSuccess: async (_result, { id, action }) => {
      // The queue stops listing a decided request, so it is read before the invalidation.
      const request = queryClient
        .getQueryData(governancePendingQueryOptions().queryKey)
        ?.requests.find((item) => item.id === id);
      // Reset before any await: a slow or failing read must not keep old pages on screen.
      if (action === "approve" && request) refreshApprovedViews(queryClient, request);
      await queryClient.invalidateQueries();
    },
  });
  return (
    <Panel>
      <PanelHeader title={t("governance.pending.title")} />
      <PanelBody pad>
        {query.isError ? (
          <Banner tone="err">{getErrorDisplay(query.error, locale).description}</Banner>
        ) : null}
        {decision.isError ? (
          <Banner tone="err">
            {governanceErrorDisplay(decision.error, locale, true).description}
          </Banner>
        ) : null}
        {query.isLoading ? <span>{t("common.loadingMore")}</span> : null}
        {query.data?.requests.length === 0 ? (
          <span className="mu">{t("governance.pending.empty")}</span>
        ) : null}
        {query.data?.requests.map((item) => (
          <div className="stack" key={item.id}>
            <strong>
              {t(
                item.kind === "member_import"
                  ? "governance.pending.import"
                  : item.kind === "reconcile_mode"
                    ? "governance.pending.entitlement"
                    : "governance.pending.system",
              )}
            </strong>
            {typeof item.summary.name === "string" && typeof item.summary.code === "string" ? (
              <a
                href={
                  item.kind === "reconcile_mode"
                    ? `/catalog/${item.entitlementId}`
                    : item.kind === "system_ceiling"
                      ? `/admin/systems?panel=${item.systemId}`
                      : `/systems/${encodeURIComponent(item.summary.code)}`
                }
              >
                {item.summary.name} ({item.summary.code})
              </a>
            ) : null}
            {item.kind === "reconcile_mode" && item.summary.externalRef != null ? (
              <code>{JSON.stringify(item.summary.externalRef)}</code>
            ) : null}
            {typeof item.summary.system === "string" ? (
              <a className="sm mu" href={`/systems/${encodeURIComponent(item.summary.system)}`}>
                {typeof item.summary.systemName === "string"
                  ? `${item.summary.systemName} (${item.summary.system})`
                  : item.summary.system}
              </a>
            ) : null}
            {Array.isArray(item.summary.entitlements)
              ? item.summary.entitlements.map((entry) =>
                  typeof entry === "object" &&
                  entry !== null &&
                  "id" in entry &&
                  "name" in entry &&
                  "code" in entry &&
                  typeof entry.id === "number" &&
                  typeof entry.name === "string" &&
                  typeof entry.code === "string" ? (
                    <a className="sm mu" key={entry.id} href={`/catalog/${entry.id}`}>
                      {entry.name} ({entry.code})
                    </a>
                  ) : null,
                )
              : null}
            <span>
              {item.kind === "member_import"
                ? (() => {
                    const count =
                      typeof item.summary.memberCount === "number" ? item.summary.memberCount : 0;
                    const formatted = formatNumber(count, locale);
                    return selectPlural(count, locale, {
                      one: t("governance.pending.summary.one", { count: formatted }),
                      few: t("governance.pending.summary.few", { count: formatted }),
                      other: t("governance.pending.summary.other", { count: formatted }),
                    });
                  })()
                : `${item.previousMode ? t(`systems.mode.${item.previousMode}`) : ""} → ${item.targetMode ? t(`systems.mode.${item.targetMode}`) : ""}`}
            </span>
            {typeof item.summary.name !== "string" &&
            typeof item.summary.code !== "string" &&
            typeof item.summary.system !== "string" ? (
              <span className="sm mu">
                {t("governance.pending.scope", {
                  id: item.entitlementId ?? item.systemId ?? item.id,
                })}
              </span>
            ) : null}
            {item.containsOwnAccount ? <span>{t("governance.pending.own")}</span> : null}
            <span className="sm mu">
              {t("governance.pending.initiator", { name: item.initiatorName })}
            </span>
            <div className="row gap-ui-4">
              {item.initiatedBy !== personId ? (
                <>
                  <Button
                    type="button"
                    size="sm"
                    variant="primary"
                    disabled={decision.isPending}
                    onClick={() => decision.mutate({ id: item.id, action: "approve" })}
                  >
                    {t("governance.pending.approve")}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={decision.isPending}
                    onClick={() => decision.mutate({ id: item.id, action: "reject" })}
                  >
                    {t("governance.pending.reject")}
                  </Button>
                </>
              ) : null}
              <Button
                type="button"
                size="sm"
                variant="tertiary"
                disabled={decision.isPending}
                onClick={() => decision.mutate({ id: item.id, action: "cancel" })}
              >
                {t("governance.pending.cancel")}
              </Button>
            </div>
          </div>
        ))}
      </PanelBody>
    </Panel>
  );
}
