import type { ApplicationDetail } from "@dopusk/contract";
import type { TranslationKey } from "@dopusk/i18n";
import { selectPlural } from "@dopusk/i18n";
import {
  Button,
  ConfirmDialog,
  EmptyState,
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
  useToast,
} from "@dopusk/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { createColumnHelper, tableFeatures, useTable } from "@tanstack/react-table";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  applicationKeys,
  applicationsListQueryOptions,
  catalogKeys,
  deleteApplicationMutationOptions,
} from "../../services";
import { formatCountWithMore, ShowMoreButton } from "../lists/ShowMoreButton";
import { useInfiniteList } from "../lists/useInfiniteList";
import { BlockErrorState, LostConnectionBanner } from "../shell/StateScreens";
import { ApplicationFormDialog } from "./ApplicationFormDialog";
import { ApplicationMark } from "./ApplicationMark";

const applicationsTableFeatures = tableFeatures({});
const columnHelper = createColumnHelper<typeof applicationsTableFeatures, ApplicationDetail>();

interface PluralKeys {
  one: TranslationKey;
  few: TranslationKey;
  other: TranslationKey;
}

export interface ApplicationsViewProps {
  query?: string;
  onQueryChange?: (query: string | undefined, options?: { replace?: boolean }) => void;
  tabs?: ReactNode;
}

// The administrator's view of the application directory.
export function ApplicationsView({ query, onQueryChange, tabs }: ApplicationsViewProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();
  const deleteMutation = useMutation(deleteApplicationMutationOptions());
  const [searchInput, setSearchInput] = useState(query ?? "");
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<ApplicationDetail | undefined>();
  const [deleting, setDeleting] = useState<ApplicationDetail | null>(null);
  const [deleteError, setDeleteError] = useState<string | undefined>();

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

  const getItemKey = useCallback((item: ApplicationDetail) => item.id, []);
  const {
    query: directoryQuery,
    items,
    canLoadMore,
  } = useInfiniteList({
    getOptions: (cursor) => applicationsListQueryOptions({ q: query || undefined, cursor }),
    getItemKey,
  });
  const searching = Boolean(query);
  // The summary counts the whole directory even while the list answers a search.
  const summaryDirectory = useInfiniteList({
    getOptions: (cursor) => applicationsListQueryOptions({ cursor }),
    getItemKey,
    enabled: searching,
  });
  const total = searching ? summaryDirectory.items.length : items.length;
  const totalWithMore = searching ? summaryDirectory.canLoadMore : canLoadMore;

  const countLabel = (count: number, keys: PluralKeys) => {
    const params = { count };
    return selectPlural(count, locale, {
      one: t(keys.one, params),
      few: t(keys.few, params),
      other: t(keys.other, params),
    });
  };
  const unit = countLabel(total, {
    one: "applications.summaryUnitOne",
    few: "applications.summaryUnitFew",
    other: "applications.summaryUnitOther",
  });

  const openDelete = (item: ApplicationDetail) => {
    setDeleteError(undefined);
    setDeleting(item);
  };

  const columns = [
    columnHelper.display({
      id: "anchor",
      header: () => "",
      cell: ({ row }) => <ApplicationMark application={row.original} size={32} />,
    }),
    columnHelper.display({
      id: "application",
      header: () => t("applications.colApplication"),
      cell: ({ row }) => (
        <div className="col min-w-0 gap-ui-4">
          <span className="b cut" title={row.original.name}>
            {row.original.name}
          </span>
          {row.original.description ? (
            <span className="sm mu cut" title={row.original.description}>
              {row.original.description}
            </span>
          ) : null}
        </div>
      ),
    }),
    columnHelper.display({
      id: "slug",
      header: () => t("applications.colSlug"),
      cell: ({ row }) => <span className="mono">{row.original.slug}</span>,
    }),
    columnHelper.display({
      id: "items",
      header: () => t("applications.colAccessItems"),
      cell: ({ row }) => {
        const count = countLabel(row.original.entitlementsCount, {
          one: "applications.accessItemsOne",
          few: "applications.accessItemsFew",
          other: "applications.accessItemsOther",
        });
        // Nothing to open for an application without access items.
        if (row.original.entitlementsCount === 0) return count;
        return (
          <Link
            to="/catalog"
            search={{ tab: "manage", applicationId: row.original.id }}
            className="btn t"
            title={t("applications.accessItemsAria", { name: row.original.name })}
          >
            {count}
          </Link>
        );
      },
    }),
    columnHelper.display({
      id: "actions",
      header: () => t("applications.colActions"),
      cell: ({ row }) => {
        const item = row.original;
        const menuItems: PopoverMenuItem[] = [
          {
            id: "delete",
            label: t("applications.actionDelete"),
            danger: true,
            onSelect: () => openDelete(item),
          },
        ];
        return (
          <span>
            <Button variant="secondary" size="sm" onClick={() => setEditing(item)}>
              {t("applications.actionEdit")}
            </Button>
            <PopoverMenu
              triggerVariant="icon"
              trigger={<MoreHorizontalIcon />}
              triggerLabel={t("common.moreActions")}
              items={menuItems}
            />
          </span>
        );
      },
    }),
  ];

  const table = useTable({
    features: applicationsTableFeatures,
    columns,
    data: items,
  });

  const cellClass = (columnId: string) =>
    columnId === "anchor"
      ? "tbl-anchor"
      : columnId === "application"
        ? "col-main"
        : columnId === "actions"
          ? "act col-fit"
          : undefined;

  const columnLabels: Record<string, string | undefined> = {
    slug: t("applications.colSlug"),
    items: t("applications.colAccessItems"),
  };

  const summary = directoryQuery.isLoading
    ? { state: "loading" as const, label: t("applications.title") }
    : directoryQuery.isError
      ? { state: "unavailable" as const, label: t("applications.title") }
      : {
          state: "ready" as const,
          label: t("applications.title"),
          figure: formatCountWithMore(total, totalWithMore, t),
          unit,
        };

  return (
    <div className="stack">
      <PageHead
        title={t("applications.title")}
        lead={t("applications.lead")}
        tabs={tabs}
        summary={summary}
        actions={
          <Button variant="primary" size="sm" onClick={() => setFormOpen(true)}>
            {t("applications.add")}
          </Button>
        }
      />

      {directoryQuery.isError && directoryQuery.data ? (
        <LostConnectionBanner
          lastDataAt={directoryQuery.dataUpdatedAt}
          onRetry={() => void directoryQuery.refetch()}
        />
      ) : null}

      <Panel>
        <PanelHeader tools>
          <div className="fld c fld-filter tb-q">
            <SearchIcon />
            <input
              type="search"
              value={searchInput}
              aria-label={t("applications.searchAria")}
              placeholder={t("applications.searchPlaceholder")}
              onChange={(event) => setSearchInput(event.target.value)}
            />
          </div>
        </PanelHeader>
        <PanelBody>
          {directoryQuery.isLoading ? (
            <SkeletonRows rows={4} />
          ) : directoryQuery.isError && !directoryQuery.data ? (
            <BlockErrorState
              description={getErrorDisplay(directoryQuery.error, locale).description}
              onRetry={() => void directoryQuery.refetch()}
            />
          ) : items.length === 0 ? (
            <EmptyState
              art={searching ? "search" : "empty"}
              title={searching ? t("catalog.searchEmptyTitle") : t("applications.emptyTitle")}
              description={searching ? t("catalog.searchEmptyBody") : t("applications.emptyBody")}
              action={
                searching ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setSearchInput("");
                      onQueryChange?.(undefined, { replace: true });
                    }}
                  >
                    {t("common.resetFilters")}
                  </Button>
                ) : (
                  <Button variant="secondary" size="sm" onClick={() => setFormOpen(true)}>
                    {t("applications.add")}
                  </Button>
                )
              }
            />
          ) : (
            <div className="tbl-scroll">
              <table className="tbl r2">
                <thead>
                  {table.getHeaderGroups().map((headerGroup) => (
                    <tr key={headerGroup.id}>
                      {headerGroup.headers.map((header) => (
                        <th key={header.id} className={cellClass(header.column.id)}>
                          {header.isPlaceholder ? null : <table.FlexRender header={header} />}
                        </th>
                      ))}
                    </tr>
                  ))}
                </thead>
                <tbody>
                  {table.getRowModel().rows.map((row) => (
                    <tr key={row.id}>
                      {row.getAllCells().map((cell) => (
                        <td
                          key={cell.id}
                          className={cellClass(cell.column.id)}
                          data-label={columnLabels[cell.column.id]}
                        >
                          <table.FlexRender cell={cell} />
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </PanelBody>
        {items.length > 0 || canLoadMore ? (
          <PanelFooter
            count={
              canLoadMore
                ? t("applications.footerMore", {
                    count: formatCountWithMore(items.length, canLoadMore, t),
                  })
                : countLabel(items.length, {
                    one: "applications.footerCountOne",
                    few: "applications.footerCountFew",
                    other: "applications.footerCountOther",
                  })
            }
            note={
              directoryQuery.isFetchNextPageError ? (
                <span className="err-tx">
                  {getErrorDisplay(directoryQuery.error, locale).description}
                </span>
              ) : undefined
            }
            actions={
              canLoadMore ? (
                <ShowMoreButton
                  hasMore={canLoadMore}
                  isFetchingNextPage={directoryQuery.isFetchingNextPage}
                  isFetchNextPageError={directoryQuery.isFetchNextPageError}
                  onLoadMore={() => void directoryQuery.fetchNextPage()}
                />
              ) : undefined
            }
          />
        ) : null}
      </Panel>

      {formOpen ? <ApplicationFormDialog onClose={() => setFormOpen(false)} /> : null}
      {editing ? (
        <ApplicationFormDialog application={editing} onClose={() => setEditing(undefined)} />
      ) : null}

      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open && !deleteMutation.isPending) setDeleting(null);
        }}
        title={t("applications.delete.title", { name: deleting?.name ?? "" })}
        description={
          deleting
            ? deleting.entitlementsCount === 0
              ? t("applications.delete.bodyNone")
              : countLabel(deleting.entitlementsCount, {
                  one: "applications.delete.bodyOne",
                  few: "applications.delete.bodyFew",
                  other: "applications.delete.bodyOther",
                })
            : undefined
        }
        confirmLabel={t("applications.actionDelete")}
        cancelLabel={t("common.keep")}
        intent="destructive"
        busy={deleteMutation.isPending}
        busyLabel={t("common.sending")}
        error={deleteError}
        onConfirm={() => {
          if (!deleting) return;
          const target = deleting;
          deleteMutation.mutate(target.id, {
            onSuccess: async () => {
              setDeleting(null);
              await Promise.all([
                queryClient.invalidateQueries({ queryKey: applicationKeys.all }),
                queryClient.invalidateQueries({ queryKey: catalogKeys.all }),
              ]);
              toast.showSuccess(t("applications.toast.deleted", { name: target.name }));
            },
            onError: (error) => setDeleteError(getErrorDisplay(error, locale).description),
          });
        }}
      />
    </div>
  );
}
