import type { ServiceIdentity } from "@dopusk/contract";
import {
  Avatar,
  Button,
  EmptyState,
  PageHead,
  Panel,
  PanelBody,
  PanelFooter,
  SkeletonRows,
  StatusBadge,
  type SummaryProps,
} from "@dopusk/ui";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import { SpaHrefLink } from "../../lib/SpaHrefLink";
import {
  effectiveSettingsQueryOptions,
  meQueryOptions,
  myServiceIdentitiesQueryOptions,
} from "../../services";
import { BlockErrorState, LostConnectionBanner } from "../shell/StateScreens";
import { CreateServiceIdentityDialog } from "./CreateServiceIdentityDialog";
import {
  RetireServiceIdentityDialog,
  type RetireServiceIdentityTarget,
} from "./RetireServiceIdentityDialog";

export function ServiceIdentitiesView() {
  const { t, locale } = useI18n();
  const meQuery = useQuery(meQueryOptions());
  const settingsQuery = useQuery(effectiveSettingsQueryOptions());
  const listQuery = useQuery(myServiceIdentitiesQueryOptions());

  const [createOpen, setCreateOpen] = useState(false);
  const [retireTarget, setRetireTarget] = useState<RetireServiceIdentityTarget | null>(null);

  const me = meQuery.data;
  const serviceIdentitiesEnabled = settingsQuery.data?.serviceIdentitiesEnabled === true;
  const canCreate =
    serviceIdentitiesEnabled &&
    me !== undefined &&
    me.person.status === "active" &&
    (me.person.kind === "employee" || me.person.kind === "guest");

  const items: readonly ServiceIdentity[] = listQuery.data?.items ?? [];
  const activeCount = useMemo(
    () => items.filter((item) => item.status === "active").length,
    [items],
  );
  const retiredCount = items.length - activeCount;

  const summary = useMemo<SummaryProps>(() => {
    const label = t("serviceIdentities.title");
    if (listQuery.isLoading) return { state: "loading", label };
    if (listQuery.isError || items.length === 0) return { state: "unavailable", label };
    return {
      state: "ready",
      label,
      figure: activeCount,
      unit: t("serviceIdentities.summary.unit"),
      segments: [
        ...(activeCount > 0
          ? [
              {
                tone: "ink" as const,
                value: activeCount,
                label: t("serviceIdentities.summary.active"),
              },
            ]
          : []),
        ...(retiredCount > 0
          ? [
              {
                tone: "neutral" as const,
                value: retiredCount,
                label: t("serviceIdentities.summary.retired"),
              },
            ]
          : []),
      ],
    };
  }, [activeCount, items.length, listQuery.isError, listQuery.isLoading, retiredCount, t]);

  const featureDisabledEmpty =
    settingsQuery.isSuccess && !serviceIdentitiesEnabled && items.length === 0;

  return (
    <div className="stack">
      <PageHead
        title={t("serviceIdentities.title")}
        lead={
          settingsQuery.isSuccess && !serviceIdentitiesEnabled
            ? t("serviceIdentities.leadDisabled")
            : t("serviceIdentities.lead")
        }
        summary={summary}
        actions={
          canCreate ? (
            <Button variant="primary" size="sm" onClick={() => setCreateOpen(true)}>
              {t("serviceIdentities.createAction")}
            </Button>
          ) : undefined
        }
      />

      {listQuery.isError && listQuery.data ? (
        <LostConnectionBanner
          lastDataAt={listQuery.dataUpdatedAt}
          onRetry={() => void listQuery.refetch()}
        />
      ) : null}

      <Panel>
        <PanelBody>
          {listQuery.isLoading ? (
            <SkeletonRows rows={4} />
          ) : listQuery.isError && !listQuery.data ? (
            <BlockErrorState
              description={getErrorDisplay(listQuery.error, locale).description}
              onRetry={() => void listQuery.refetch()}
            />
          ) : featureDisabledEmpty ? (
            <EmptyState
              art="empty"
              title={t("serviceIdentities.disabledTitle")}
              description={t("serviceIdentities.disabledBody")}
            />
          ) : items.length === 0 ? (
            <EmptyState
              art="empty"
              title={t("serviceIdentities.emptyTitle")}
              description={
                canCreate
                  ? t("serviceIdentities.emptyBody")
                  : t("serviceIdentities.emptyDisabledBody")
              }
              action={
                canCreate ? (
                  <Button variant="primary" size="sm" onClick={() => setCreateOpen(true)}>
                    {t("serviceIdentities.createAction")}
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <div className="tbl-scroll">
              <table className="tbl service-identities-table">
                <thead>
                  <tr>
                    <th className="col-main">{t("serviceIdentities.colIdentity")}</th>
                    <th className="si-col-login col-p-med">{t("serviceIdentities.colLogin")}</th>
                    <th className="si-col-purpose col-p-low">
                      {t("serviceIdentities.colPurpose")}
                    </th>
                    <th className="col-fit">{t("serviceIdentities.colStatus")}</th>
                    <th className="act col-fit">{t("serviceIdentities.colActions")}</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((item) => {
                    const isActive = item.status === "active";
                    return (
                      <tr key={item.id}>
                        <td className="col-main">
                          <div className="row gap-ui-12 min-w-0">
                            <Avatar
                              seed={item.login}
                              kind="service"
                              size={32}
                              label={item.fullName}
                            />
                            <div className="col flex-1 min-w-0">
                              <div className="cell-cut">
                                <SpaHrefLink
                                  href={`/people/${item.id}`}
                                  className="b cut"
                                  title={item.fullName}
                                >
                                  {item.fullName}
                                </SpaHrefLink>
                              </div>
                              <span className="tbl-meta tbl-meta-low">
                                {item.purpose ?? "\u2014"}
                              </span>
                              <span className="tbl-meta tbl-meta-med">
                                <span className="mono">{item.login}</span>
                                {item.purpose ? ` · ${item.purpose}` : null}
                              </span>
                            </div>
                          </div>
                        </td>
                        <td
                          className="si-col-login col-p-med"
                          data-label={t("serviceIdentities.colLogin")}
                        >
                          <div className="cell-cut">
                            <span className="mono cut" title={item.login}>
                              {item.login}
                            </span>
                          </div>
                        </td>
                        <td
                          className="si-col-purpose col-p-low"
                          data-label={t("serviceIdentities.colPurpose")}
                        >
                          {item.purpose ? (
                            <div className="cell-cut">
                              <span className="cut" title={item.purpose}>
                                {item.purpose}
                              </span>
                            </div>
                          ) : (
                            <span className="mu">{"\u2014"}</span>
                          )}
                        </td>
                        <td className="col-fit" data-label={t("serviceIdentities.colStatus")}>
                          <StatusBadge
                            label={
                              isActive
                                ? t("serviceIdentities.statusActive")
                                : t("serviceIdentities.statusRetired")
                            }
                            tone={isActive ? "default" : "muted"}
                            shape={isActive ? "check" : "cross"}
                          />
                        </td>
                        <td className="act col-fit">
                          {isActive ? (
                            <span>
                              <Button
                                variant="danger"
                                size="sm"
                                onClick={() =>
                                  setRetireTarget({
                                    id: item.id,
                                    fullName: item.fullName,
                                    login: item.login,
                                  })
                                }
                              >
                                {t("serviceIdentities.retire.action")}
                              </Button>
                            </span>
                          ) : null}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </PanelBody>
        {items.length > 0 ? (
          <PanelFooter
            count={t("serviceIdentities.footerCount", { count: items.length })}
            note={t("serviceIdentities.footerNote")}
          />
        ) : null}
      </Panel>

      <CreateServiceIdentityDialog open={createOpen} onOpenChange={setCreateOpen} />
      <RetireServiceIdentityDialog
        open={retireTarget !== null}
        target={retireTarget}
        scope="me"
        onOpenChange={(next) => {
          if (!next) setRetireTarget(null);
        }}
      />
    </div>
  );
}
