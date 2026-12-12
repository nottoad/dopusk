import type { PersonGrant, ServiceCredential } from "@dopusk/contract";
import { formatDate, formatDateTime } from "@dopusk/i18n";
import { Button, Panel, PanelBody, PanelHeader, StatusBadge } from "@dopusk/ui";
import { useQueries } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import { grantServiceCredentialsQueryOptions } from "../../services/serviceIdentities";
import { BlockErrorState } from "../shell/StateScreens";
import {
  IssueServiceCredentialDialog,
  type IssueServiceCredentialTarget,
} from "./IssueServiceCredentialDialog";

export interface ServiceCredentialsPanelProps {
  grants: readonly PersonGrant[];
  ownerPersonId: number | undefined;
  canIssue: boolean;
}

interface GrantCredentialRow {
  grant: PersonGrant;
  credential: ServiceCredential;
}

export function ServiceCredentialsPanel({
  grants,
  ownerPersonId,
  canIssue,
}: ServiceCredentialsPanelProps) {
  const { t, locale } = useI18n();
  const [issueTarget, setIssueTarget] = useState<IssueServiceCredentialTarget | null>(null);
  const handleDialogOpenChange = useCallback((next: boolean) => {
    if (!next) setIssueTarget(null);
  }, []);

  const queries = useQueries({
    queries: grants.map((grant) => grantServiceCredentialsQueryOptions(grant.id)),
  });

  const rows = useMemo<GrantCredentialRow[]>(() => {
    const result: GrantCredentialRow[] = [];
    for (let i = 0; i < grants.length; i += 1) {
      const grant = grants[i];
      const items = queries[i]?.data?.items;
      if (!grant || !items || items.length === 0) continue;
      const active = items.find((item) => item.revokedAt === undefined);
      const latest = active ?? items[0];
      if (latest) {
        result.push({ grant, credential: latest });
      }
    }
    return result;
  }, [grants, queries]);

  const firstErrorQuery = queries.find((query) => query.isError);
  const isAnyLoading = queries.some((query) => query.isLoading);

  if (!isAnyLoading && !firstErrorQuery && rows.length === 0) {
    return null;
  }
  if (isAnyLoading && rows.length === 0 && !firstErrorQuery) {
    return null;
  }

  return (
    <Panel>
      <PanelHeader title={t("serviceIdentities.credentials.title")} />
      <PanelBody>
        {firstErrorQuery && rows.length === 0 ? (
          <BlockErrorState
            description={getErrorDisplay(firstErrorQuery.error, locale).description}
            onRetry={() => {
              for (const query of queries) {
                if (query.isError) void query.refetch();
              }
            }}
          />
        ) : (
          <div className="tbl-scroll">
            <table className="tbl">
              <thead>
                <tr>
                  <th className="col-main">{t("serviceIdentities.credentials.colResource")}</th>
                  <th className="col-fit">{t("serviceIdentities.credentials.colTokenId")}</th>
                  <th className="col-fit">{t("serviceIdentities.credentials.colExpires")}</th>
                  <th className="col-fit">{t("serviceIdentities.credentials.colStatus")}</th>
                  {canIssue ? (
                    <th className="act col-fit">{t("serviceIdentities.colActions")}</th>
                  ) : null}
                </tr>
              </thead>
              <tbody>
                {rows.map(({ grant, credential }) => {
                  const isActive = grant.status === "active" && credential.revokedAt === undefined;
                  return (
                    <tr key={credential.id}>
                      <td className="col-main">
                        <div className="col min-w-0">
                          <span className="b cut" title={grant.entitlement.name}>
                            {grant.entitlement.name}
                          </span>
                          <span className="sm mu cut" title={grant.entitlement.system.name}>
                            {grant.entitlement.system.name}
                          </span>
                        </div>
                      </td>
                      <td
                        className="col-fit"
                        data-label={t("serviceIdentities.credentials.colTokenId")}
                      >
                        <span className="mono">{credential.externalId}</span>
                      </td>
                      <td
                        className="col-fit"
                        data-label={t("serviceIdentities.credentials.colExpires")}
                      >
                        <div className="col gap-ui-4">
                          <span className="mono">
                            {formatDate(credential.expiresAt, locale, "short")}
                          </span>
                          <span className="sm mu">
                            {credential.deliveredAt
                              ? t("serviceIdentities.credentials.deliveredAt", {
                                  date: formatDateTime(credential.deliveredAt, locale),
                                })
                              : t("serviceIdentities.credentials.notPickedUp")}
                          </span>
                        </div>
                      </td>
                      <td
                        className="col-fit"
                        data-label={t("serviceIdentities.credentials.colStatus")}
                      >
                        <StatusBadge
                          label={
                            isActive
                              ? t("serviceIdentities.credentials.statusActive")
                              : t("serviceIdentities.credentials.statusRevoked")
                          }
                          tone={isActive ? "default" : "muted"}
                          shape={isActive ? "check" : "cross"}
                        />
                      </td>
                      {canIssue ? (
                        <td className="act col-fit">
                          {isActive ? (
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              onClick={() =>
                                setIssueTarget({
                                  grantId: grant.id,
                                  entitlementName: grant.entitlement.name,
                                  systemName: grant.entitlement.system.name,
                                })
                              }
                            >
                              {t("serviceIdentities.credentials.issueAction")}
                            </Button>
                          ) : null}
                        </td>
                      ) : null}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </PanelBody>

      {issueTarget !== null && ownerPersonId !== undefined ? (
        <IssueServiceCredentialDialog
          open
          target={issueTarget}
          ownerPersonId={ownerPersonId}
          onOpenChange={handleDialogOpenChange}
        />
      ) : null}
    </Panel>
  );
}
