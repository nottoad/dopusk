import { Banner, Button, Panel, PanelBody, PanelHeader } from "@dopusk/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import { governanceDecisionMutationOptions, governancePendingQueryOptions } from "../../services";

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
    onSuccess: async () => {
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
          <Banner tone="err">{getErrorDisplay(decision.error, locale).description}</Banner>
        ) : null}
        {query.isLoading ? <span>{t("common.loadingMore")}</span> : null}
        {query.data?.requests.length === 0 ? (
          <span className="mu">{t("governance.pending.empty")}</span>
        ) : null}
        {query.data?.requests.map((item) => (
          <div className="stack" key={item.id}>
            <strong>
              {item.kind === "member_import"
                ? t("governance.pending.import")
                : t("governance.pending.mode")}
            </strong>
            <span>
              {item.kind === "member_import"
                ? t("governance.pending.summary", {
                    count:
                      typeof item.summary.memberCount === "number" ? item.summary.memberCount : 0,
                  })
                : `${item.previousMode ?? ""} → ${item.targetMode ?? ""}`}
            </span>
            <span className="sm mu">
              {t("governance.pending.scope", {
                id: item.entitlementId ?? item.systemId ?? item.id,
              })}
            </span>
            {item.containsOwnAccount ? <span>{t("governance.pending.own")}</span> : null}
            <span className="sm mu">
              {t("governance.pending.initiator", { id: item.initiatedBy })}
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
