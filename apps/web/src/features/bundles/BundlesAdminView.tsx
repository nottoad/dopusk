import type { AdminBundle } from "@dopusk/contract";
import { formatUnitDays, selectPlural } from "@dopusk/i18n";
import {
  Button,
  Checkbox,
  ConfirmDialog,
  EmptyState,
  FiltersButton,
  FiltersDrawer,
  MoreHorizontalIcon,
  PageHead,
  Panel,
  PanelBody,
  PanelFooter,
  PanelHeader,
  PopoverMenu,
  type PopoverMenuItem,
  SearchIcon,
  SkeletonRows,
  StatusBadge,
  Tag,
  useToast,
} from "@dopusk/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useState } from "react";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  adminBundlesQueryOptions,
  bundleKeys,
  catalogKeys,
  deleteBundleMutationOptions,
  restoreBundleMutationOptions,
  retireBundleMutationOptions,
} from "../../services";
import { isItemPerpetual } from "../catalog/draftStore";
import { accessLevelLabel } from "../request-form/accessLevel";
import { BlockErrorState, LostConnectionBanner } from "../shell/StateScreens";
import { BundleFormDialog } from "./BundleFormDialog";

export interface BundlesAdminViewProps {
  query?: string;
  onQueryChange?: (query: string | undefined, options?: { replace?: boolean }) => void;
  tabs?: ReactNode;
}

export function BundlesAdminView({ query, onQueryChange, tabs }: BundlesAdminViewProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();

  const [searchInput, setSearchInput] = useState(query ?? "");
  const [showRetired, setShowRetired] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<AdminBundle | undefined>();
  const [retiring, setRetiring] = useState<AdminBundle | null>(null);
  const [restoring, setRestoring] = useState<AdminBundle | null>(null);
  const [deleting, setDeleting] = useState<AdminBundle | null>(null);
  const [actionError, setActionError] = useState<string | undefined>();

  const retireMutation = useMutation(retireBundleMutationOptions());
  const restoreMutation = useMutation(restoreBundleMutationOptions());
  const deleteMutation = useMutation(deleteBundleMutationOptions());

  useEffect(() => {
    setSearchInput(query ?? "");
  }, [query]);

  useEffect(() => {
    const trimmed = searchInput.trim();
    if (trimmed === (query ?? "")) return;
    const timer = window.setTimeout(() => {
      onQueryChange?.(trimmed || undefined, { replace: true });
    }, 200);
    return () => window.clearTimeout(timer);
  }, [searchInput, query, onQueryChange]);

  const listQuery = useQuery(
    adminBundlesQueryOptions({
      q: query || undefined,
      retired: showRetired ? true : undefined,
    }),
  );

  const items = listQuery.data?.items ?? [];
  const hasFilters = Boolean(query) || showRetired;
  const canReset = hasFilters || searchInput.trim().length > 0;
  const activeFilterCount = showRetired ? 1 : 0;

  const resetFilters = () => {
    setSearchInput("");
    setShowRetired(false);
    onQueryChange?.(undefined, { replace: true });
  };

  const invalidateAll = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: bundleKeys.all }),
      queryClient.invalidateQueries({ queryKey: catalogKeys.all }),
    ]);

  const handleConfirmRetire = () => {
    if (!retiring) return;
    setActionError(undefined);
    retireMutation.mutate(
      { id: retiring.id, body: { revision: retiring.revision } },
      {
        onSuccess: (res) => {
          void invalidateAll();
          setRetiring(null);
          toast.showSuccess(t("bundles.admin.toastRetired", { count: res.cancelledItems }));
        },
        onError: (err) => setActionError(getErrorDisplay(err, locale).description),
      },
    );
  };

  const handleConfirmRestore = () => {
    if (!restoring) return;
    setActionError(undefined);
    restoreMutation.mutate(
      { id: restoring.id, body: { revision: restoring.revision } },
      {
        onSuccess: (res) => {
          void invalidateAll();
          setRestoring(null);
          toast.showSuccess(t("bundles.admin.toastRestored", { name: res.name }));
        },
        onError: (err) => setActionError(getErrorDisplay(err, locale).description),
      },
    );
  };

  const handleConfirmDelete = () => {
    if (!deleting) return;
    setActionError(undefined);
    deleteMutation.mutate(deleting.id, {
      onSuccess: () => {
        void invalidateAll();
        const deletedName = deleting.name;
        setDeleting(null);
        toast.showSuccess(t("bundles.admin.toastDeleted", { name: deletedName }));
      },
      onError: (err) => setActionError(getErrorDisplay(err, locale).description),
    });
  };

  const countLabel = selectPlural(items.length, locale, {
    one: t("bundles.catalog.countOne", { count: items.length }),
    few: t("bundles.catalog.countFew", { count: items.length }),
    other: t("bundles.catalog.countOther", { count: items.length }),
  });

  return (
    <div className="stack">
      <PageHead
        title={t("bundles.admin.title")}
        lead={t("bundles.admin.lead")}
        tabs={tabs}
        summary={
          listQuery.isLoading
            ? { state: "loading", label: t("bundles.admin.title") }
            : listQuery.isError
              ? { state: "unavailable", label: t("bundles.admin.title") }
              : {
                  state: "ready",
                  label: t("bundles.admin.title"),
                  figure: String(items.length),
                  unit: countLabel,
                }
        }
        actions={
          <Button
            variant="primary"
            size="sm"
            onClick={() => {
              setEditing(undefined);
              setFormOpen(true);
            }}
          >
            {t("bundles.admin.addBtn")}
          </Button>
        }
      />

      {listQuery.isError && listQuery.data ? (
        <LostConnectionBanner
          lastDataAt={listQuery.dataUpdatedAt}
          onRetry={() => void listQuery.refetch()}
        />
      ) : null}

      <Panel>
        <PanelHeader tools>
          <div className="fld c fld-filter tb-q">
            <SearchIcon />
            <input
              type="search"
              value={searchInput}
              aria-label={t("bundles.admin.searchPlaceholder")}
              placeholder={t("bundles.admin.searchPlaceholder")}
              onChange={(e) => setSearchInput(e.target.value)}
            />
          </div>
          <span className="tb-1" title={t("bundles.admin.showRetired")}>
            <Checkbox
              id="bundles-admin-retired"
              label={t("bundles.admin.showRetiredShort")}
              checked={showRetired}
              onCheckedChange={setShowRetired}
            />
          </span>
          {canReset ? (
            <Button
              variant="tertiary"
              size="sm"
              className="tb-x"
              aria-label={t("common.resetFilters")}
              onClick={resetFilters}
            >
              {t("common.reset")}
            </Button>
          ) : null}
          <FiltersButton
            label={t("common.filters")}
            activeCount={activeFilterCount}
            tiers={["mobile"]}
            onClick={() => setDrawerOpen(true)}
          />
        </PanelHeader>

        <PanelBody>
          {listQuery.isLoading ? (
            <SkeletonRows rows={4} />
          ) : listQuery.isError && !listQuery.data ? (
            <BlockErrorState
              description={getErrorDisplay(listQuery.error, locale).description}
              onRetry={() => void listQuery.refetch()}
            />
          ) : items.length === 0 ? (
            <EmptyState
              art={hasFilters ? "search" : "empty"}
              title={
                hasFilters ? t("bundles.admin.searchEmptyTitle") : t("bundles.admin.emptyTitle")
              }
              description={
                hasFilters ? t("bundles.admin.searchEmptyBody") : t("bundles.admin.emptyBody")
              }
              action={
                hasFilters ? (
                  <Button variant="secondary" size="sm" onClick={resetFilters}>
                    {t("common.resetFilters")}
                  </Button>
                ) : (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setEditing(undefined);
                      setFormOpen(true);
                    }}
                  >
                    {t("bundles.admin.addBtn")}
                  </Button>
                )
              }
            />
          ) : (
            <div className="tbl-scroll">
              <table className="tbl r2">
                <thead>
                  <tr>
                    <th className="col-main">{t("bundles.admin.colName")}</th>
                    <th>{t("bundles.admin.colComponents")}</th>
                    <th>{t("bundles.admin.colTerm")}</th>
                    <th>{t("bundles.admin.colStatus")}</th>
                    <th className="act col-fit">{t("bundles.admin.colActions")}</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((bundle) => {
                    const termText = isItemPerpetual(bundle.term)
                      ? t("bundles.catalog.termPerpetual")
                      : bundle.term.maxDays !== undefined
                        ? formatUnitDays(bundle.term.maxDays, locale)
                        : bundle.term.defaultDays !== undefined
                          ? formatUnitDays(bundle.term.defaultDays, locale)
                          : t("bundles.catalog.termPerpetual");

                    const menuItems: PopoverMenuItem[] = [];
                    if (bundle.retired) {
                      menuItems.push({
                        id: "restore",
                        label: t("bundles.admin.restoreAction"),
                        onSelect: () => {
                          setActionError(undefined);
                          setRestoring(bundle);
                        },
                      });
                    } else {
                      menuItems.push({
                        id: "retire",
                        label: t("bundles.admin.retireAction"),
                        onSelect: () => {
                          setActionError(undefined);
                          setRetiring(bundle);
                        },
                      });
                    }
                    menuItems.push({
                      id: "delete",
                      label: t("bundles.admin.deleteAction"),
                      danger: true,
                      onSelect: () => {
                        setActionError(undefined);
                        setDeleting(bundle);
                      },
                    });

                    return (
                      <tr key={bundle.id}>
                        <td className="col-main">
                          <div className="col gap-ui-2">
                            <span className="b">{bundle.name}</span>
                            <span className="sm mu mono">{bundle.code}</span>
                            {bundle.description ? (
                              <span className="sm mu">{bundle.description}</span>
                            ) : null}
                          </div>
                        </td>
                        <td data-label={t("bundles.admin.colComponents")}>
                          <div className="row flex-wrap gap-ui-4">
                            {bundle.components.map((component) => (
                              <Tag key={component.entitlement.id}>
                                {component.level
                                  ? `${component.entitlement.name} · ${accessLevelLabel(component.level, t)}`
                                  : component.entitlement.name}
                              </Tag>
                            ))}
                          </div>
                        </td>
                        <td data-label={t("bundles.admin.colTerm")}>{termText}</td>
                        <td data-label={t("bundles.admin.colStatus")}>
                          <StatusBadge
                            tone={bundle.retired ? "muted" : bundle.isRequestable ? "now" : "warn"}
                            shape={
                              bundle.retired ? "cross" : bundle.isRequestable ? "check" : "circle"
                            }
                            label={t(
                              bundle.retired
                                ? "bundles.admin.statusRetired"
                                : bundle.isRequestable
                                  ? "bundles.admin.statusActive"
                                  : "bundles.admin.statusHidden",
                            )}
                          />
                        </td>
                        <td className="act col-fit">
                          <span>
                            {!bundle.retired ? (
                              <Button
                                variant="secondary"
                                size="sm"
                                onClick={() => {
                                  setEditing(bundle);
                                  setFormOpen(true);
                                }}
                              >
                                {t("bundles.admin.editAction")}
                              </Button>
                            ) : null}
                            <PopoverMenu
                              triggerVariant="icon"
                              trigger={<MoreHorizontalIcon />}
                              triggerLabel={t("bundles.admin.moreActionsAria", {
                                name: bundle.name,
                              })}
                              items={menuItems}
                            />
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </PanelBody>

        {items.length > 0 ? <PanelFooter count={countLabel} /> : null}
      </Panel>

      <FiltersDrawer
        open={drawerOpen}
        onOpenChange={setDrawerOpen}
        title={t("common.filters")}
        closeLabel={t("common.close")}
        applyLabel={t("common.showCount", { count: items.length })}
        resetLabel={t("common.resetFilters")}
        onReset={resetFilters}
        canReset={canReset}
      >
        <Checkbox
          id="bundles-admin-drawer-retired"
          label={t("bundles.admin.showRetired")}
          checked={showRetired}
          onCheckedChange={setShowRetired}
        />
      </FiltersDrawer>

      <BundleFormDialog
        open={formOpen}
        bundle={editing}
        onClose={() => {
          setFormOpen(false);
          setEditing(undefined);
        }}
      />

      <ConfirmDialog
        open={Boolean(retiring)}
        onOpenChange={(next) => {
          if (!next && !retireMutation.isPending) {
            setRetiring(null);
            setActionError(undefined);
          }
        }}
        title={retiring ? t("bundles.admin.retireTitle", { name: retiring.name }) : ""}
        description={t("bundles.admin.retireBody")}
        confirmLabel={t("bundles.admin.retireConfirm")}
        cancelLabel={t("common.cancel")}
        busy={retireMutation.isPending}
        error={actionError}
        onConfirm={handleConfirmRetire}
      />

      <ConfirmDialog
        open={Boolean(restoring)}
        onOpenChange={(next) => {
          if (!next && !restoreMutation.isPending) {
            setRestoring(null);
            setActionError(undefined);
          }
        }}
        title={restoring ? t("bundles.admin.restoreTitle", { name: restoring.name }) : ""}
        description={t("bundles.admin.restoreBody")}
        confirmLabel={t("bundles.admin.restoreConfirm")}
        cancelLabel={t("common.cancel")}
        busy={restoreMutation.isPending}
        error={actionError}
        onConfirm={handleConfirmRestore}
      />

      <ConfirmDialog
        open={Boolean(deleting)}
        onOpenChange={(next) => {
          if (!next && !deleteMutation.isPending) {
            setDeleting(null);
            setActionError(undefined);
          }
        }}
        title={deleting ? t("bundles.admin.deleteTitle", { name: deleting.name }) : ""}
        description={t("bundles.admin.deleteBody")}
        confirmLabel={t("bundles.admin.deleteConfirm")}
        cancelLabel={t("common.cancel")}
        intent="destructive"
        busy={deleteMutation.isPending}
        error={actionError}
        onConfirm={handleConfirmDelete}
      />
    </div>
  );
}
