import type { AdminCatalogItem, AdminEntitlementDetail, CoverSource } from "@dopusk/contract";
import {
  Button,
  Panel,
  PanelBody,
  PanelHeader,
  SelectField,
  SkeletonRows,
  XIcon,
} from "@dopusk/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  adminCatalogQueryOptions,
  adminKeys,
  catalogKeys,
  grantKeys,
  setEntitlementCoversMutationOptions,
} from "../../services";
import { ShowMoreButton } from "../lists/ShowMoreButton";
import { useInfiniteList } from "../lists/useInfiniteList";

export function HierarchyLinks({
  detail,
  canEdit,
}: {
  detail: AdminEntitlementDetail;
  canEdit: boolean;
}) {
  const { t, locale } = useI18n();
  const client = useQueryClient();
  const [adding, setAdding] = useState(false);
  const [candidate, setCandidate] = useState("");
  const { includes, includedIn, removed } = detail.covers;
  const editableIds = includes.filter(({ source }) => source !== "structure").map(({ id }) => id);
  const { query, items, canLoadMore } = useInfiniteList({
    getOptions: (cursor) =>
      adminCatalogQueryOptions({ system: detail.system.code, retired: false, cursor }),
    getItemKey: (item: AdminCatalogItem) => item.id,
    enabled: canEdit && adding,
  });
  const relatedIds = new Set([
    detail.id,
    ...includes.map(({ id }) => id),
    ...includedIn.map(({ id }) => id),
    ...removed.map(({ id }) => id),
  ]);
  const options = items
    .filter(({ id }) => !relatedIds.has(id))
    .map(({ id, name, code }) => ({
      value: String(id),
      label: `${name} · ${code}`,
    }));

  const save = useMutation({
    ...setEntitlementCoversMutationOptions(detail.id),
    onSuccess: async ({ covers }) => {
      await client.cancelQueries({ queryKey: catalogKeys.adminDetail(detail.id) });
      client.setQueryData<AdminEntitlementDetail>(catalogKeys.adminDetail(detail.id), (current) =>
        current ? { ...current, covers } : current,
      );
      setCandidate("");
      setAdding(false);
      await Promise.all([
        client.invalidateQueries({ queryKey: catalogKeys.all }),
        client.invalidateQueries({ queryKey: grantKeys.all }),
        client.invalidateQueries({
          queryKey: adminKeys.audit({ objectType: "entitlement", objectId: detail.id }),
        }),
      ]);
    },
  });
  const error = save.error ? getErrorDisplay(save.error, locale) : undefined;
  const groups = [
    { label: "coverage.includes", links: includes },
    { label: "coverage.includedIn", links: includedIn },
    { label: "coverage.removed", links: removed },
  ] as const;

  if (!canEdit && groups.every(({ links }) => links.length === 0)) return null;

  const canRemove = (group: (typeof groups)[number]["label"], source: CoverSource) =>
    canEdit && group === "coverage.includes" && source !== "structure";

  return (
    <Panel>
      <PanelHeader title={t("coverage.links")} />
      <PanelBody pad>
        <div className="col gap-ui-12">
          {groups.map(({ label, links }) =>
            links.length > 0 ? (
              <section key={label} className="col gap-ui-4" aria-label={t(label)}>
                <div className="lab">{t(label)}</div>
                <ul className="col gap-ui-4">
                  {links.map(({ id, name, source }) => (
                    <li
                      key={id}
                      className="hierarchy-link row items-center justify-between gap-ui-8"
                    >
                      <div className="col min-w-0">
                        <Link to="/catalog/$id" params={{ id: String(id) }} className="row-link">
                          {name}
                        </Link>
                        <span className="sm mu">{t(`coverage.source.${source}`)}</span>
                      </div>
                      {canRemove(label, source) ? (
                        <Button
                          variant="tertiary"
                          size="sm"
                          aria-label={t("coverage.removeLink", { name })}
                          disabled={save.isPending}
                          onClick={() =>
                            save.mutate({
                              entitlementIds: editableIds.filter((linkedId) => linkedId !== id),
                            })
                          }
                        >
                          <XIcon />
                        </Button>
                      ) : canEdit && label === "coverage.removed" ? (
                        <Button
                          variant="tertiary"
                          size="sm"
                          aria-label={t("coverage.restoreLinkAria", { name })}
                          disabled={save.isPending}
                          onClick={() => save.mutate({ entitlementIds: [...editableIds, id] })}
                        >
                          {t("coverage.restoreLink")}
                        </Button>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </section>
            ) : null,
          )}
          {canEdit &&
            (adding ? (
              <div className="col gap-ui-8">
                {query.isPending ? <SkeletonRows rows={2} /> : null}
                {query.isError && !query.data ? (
                  <Button variant="tertiary" size="sm" onClick={() => void query.refetch()}>
                    {t("common.retry")}
                  </Button>
                ) : null}
                {options.length > 0 ? (
                  <SelectField
                    id="hierarchy-link-target"
                    label={t("coverage.selectLink")}
                    value={candidate}
                    options={options}
                    onValueChange={setCandidate}
                  />
                ) : !query.isPending && !query.isError && !canLoadMore ? (
                  <p className="sm mu">{t("coverage.noCandidates")}</p>
                ) : null}
                {canLoadMore ? (
                  <ShowMoreButton
                    hasMore={canLoadMore}
                    isFetchingNextPage={query.isFetchingNextPage}
                    isFetchNextPageError={query.isFetchNextPageError}
                    onLoadMore={() => void query.fetchNextPage()}
                  />
                ) : null}
                <div className="row flex-wrap gap-ui-8">
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={save.isPending || !options.some(({ value }) => value === candidate)}
                    onClick={() =>
                      save.mutate({ entitlementIds: [...editableIds, Number(candidate)] })
                    }
                  >
                    {t("catalog.addBtn")}
                  </Button>
                  <Button
                    variant="tertiary"
                    size="sm"
                    disabled={save.isPending}
                    onClick={() => {
                      setAdding(false);
                      setCandidate("");
                      save.reset();
                    }}
                  >
                    {t("common.cancel")}
                  </Button>
                </div>
              </div>
            ) : (
              <div>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={save.isPending}
                  onClick={() => {
                    save.reset();
                    setAdding(true);
                  }}
                >
                  {t("coverage.addLink")}
                </Button>
              </div>
            ))}
          {error ? (
            <p className="hint err-tx" role="alert">
              {Object.values(error.fieldErrors)[0] ?? error.description}
            </p>
          ) : null}
        </div>
      </PanelBody>
    </Panel>
  );
}
