import type {
  ConnectorErrorReason,
  ImportMembersApplyResponse,
  ImportMembersPreviewResponse,
  OutboxStatus,
} from "@dopusk/contract";
import { formatNumber, selectPlural } from "@dopusk/i18n";
import {
  Button,
  Checkbox,
  ConfirmDialog,
  EmptyState,
  Panel,
  PanelBody,
  PanelFooter,
  PanelHeader,
  SkeletonRows,
  useToast,
} from "@dopusk/ui";
import { useForm, useStore } from "@tanstack/react-form";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { createColumnHelper, tableFeatures, useTable } from "@tanstack/react-table";
import { useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  catalogKeys,
  importMembersApplyMutationOptions,
  importMembersPreviewQueryOptions,
} from "../../services";
import { governanceErrorDisplay } from "../governance/errors";
import { refreshModeViews } from "../governance/modeViews";
import { TableMeta } from "../lists/TableMeta";
import { BlockErrorState, LostConnectionBanner } from "../shell/StateScreens";
import { SnapshotData } from "../snapshot/SnapshotData";
import {
  formatGrantDuration,
  NumericCell,
  normalizeSnapshotAt,
  OrphansPanel,
  SnapshotRefreshStatus,
  TableCheckbox,
} from "./CatalogImportShared";

type GrantPreviewRow = ImportMembersPreviewResponse["grants"][number];

export interface CatalogImportMembersStepProps {
  entitlementIds: readonly number[];
  systemName: string;
  isKubernetes: boolean;
  hasGroupsReport: boolean;
  isRefreshingSnapshot: boolean;
  refreshErrorCode: ConnectorErrorReason | null;
  refreshJobStatus: OutboxStatus | null;
  onRefreshSnapshot: () => void;
  onBackToGroups: () => void;
  onSkipMembers: () => void;
  onMembersImported: (payload: {
    report: ImportMembersApplyResponse;
    entitlementNames: Record<number, string>;
  }) => void;
}

interface PeopleSummary {
  ready: boolean;
  toCreate: number;
  heldBack: number;
  hasDuplicates: boolean;
  confirmed: boolean;
  stale: boolean;
  error: Error | null;
  onConfirmChange: (confirmed: boolean) => void;
  onRetry: () => void;
}

const grantsTableFeatures = tableFeatures({});
const columnHelper = createColumnHelper<typeof grantsTableFeatures, GrantPreviewRow>();

export function CatalogImportMembersStep({
  entitlementIds,
  systemName,
  isKubernetes,
  hasGroupsReport,
  isRefreshingSnapshot,
  refreshErrorCode,
  refreshJobStatus,
  onRefreshSnapshot,
  onBackToGroups,
  onSkipMembers,
  onMembersImported,
}: CatalogImportMembersStepProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();

  const stableIds = useMemo(
    () => [...new Set(entitlementIds.filter((id) => Number.isInteger(id) && id > 0))],
    [entitlementIds],
  );

  const previewQuery = useQuery({
    ...importMembersPreviewQueryOptions({ entitlement: stableIds }),
    enabled: stableIds.length > 0,
  });

  const applyMutation = useMutation(importMembersApplyMutationOptions());

  const [formError, setFormError] = useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [pendingId, setPendingId] = useState<number | null>(null);
  const [dialogError, setDialogError] = useState<string | undefined>(undefined);
  const initializedKeyRef = useRef<string | null>(null);

  const membersFormSchema = useMemo(
    () =>
      z.object({
        entitlementIds: z
          .array(z.number().int().positive())
          .min(1, t("catalogImport.err.selectResources")),
      }),
    [t],
  );

  const form = useForm({
    defaultValues: {
      entitlementIds: stableIds,
    },
    onSubmit: async ({ value }) => {
      setFormError(null);
      setDialogError(undefined);
      const parsed = membersFormSchema.safeParse(value);
      if (!parsed.success) {
        setFormError(parsed.error.issues[0]?.message ?? t("catalogImport.err.selectResources"));
        return;
      }
      setConfirmOpen(true);
    },
  });

  const preview = previewQuery.data;
  const grants = preview?.grants ?? [];
  const orphans = preview?.orphans ?? [];

  const checkedIds = useStore(form.store, (state) => state.values.entitlementIds);
  // Kept in preview order, so selecting every resource reuses the full preview query.
  const selectionIds = stableIds.filter((id) => checkedIds.includes(id));
  const selectionQuery = useQuery({
    ...importMembersPreviewQueryOptions({ entitlement: selectionIds }),
    enabled: selectionIds.length > 0,
    placeholderData: keepPreviousData,
  });
  const selection = selectionIds.length > 0 ? selectionQuery.data : undefined;
  const duplicates = [
    ...new Set(
      selection?.orphans.flatMap((orphan) =>
        orphan.reason === "possible_duplicate" ? [orphan.externalId] : [],
      ),
    ),
  ];
  // A confirmation holds only for the resources and accounts it was given for.
  const duplicatesKey = `${selectionIds.join(",")}|${duplicates.join(",")}`;
  const [confirmedKey, setConfirmedKey] = useState<string | null>(null);
  const createDuplicates = duplicates.length > 0 && confirmedKey === duplicatesKey;
  const people: PeopleSummary = {
    ready: selectionIds.length === 0 || selection !== undefined,
    toCreate: (selection?.newPeople ?? 0) + (createDuplicates ? duplicates.length : 0),
    heldBack: createDuplicates ? 0 : duplicates.length,
    hasDuplicates: duplicates.length > 0,
    confirmed: createDuplicates,
    stale: selectionQuery.isPlaceholderData,
    error: selectionQuery.isError ? selectionQuery.error : null,
    onConfirmChange: (confirmed) => setConfirmedKey(confirmed ? duplicatesKey : null),
    onRetry: () => void selectionQuery.refetch(),
  };
  const grantCount = (grant: GrantPreviewRow) =>
    grant.count +
    (createDuplicates && checkedIds.includes(grant.entitlementId)
      ? (grant.possibleDuplicates ?? 0)
      : 0);

  const entitlementNames = useMemo(() => {
    const map: Record<number, string> = {};
    for (const grant of grants) {
      map[grant.entitlementId] = grant.entitlementName;
    }
    return map;
  }, [grants]);

  useEffect(() => {
    const key = stableIds.join(",");
    if (initializedKeyRef.current !== key) {
      initializedKeyRef.current = key;
      form.setFieldValue("entitlementIds", stableIds);
      setFormError(null);
    }
  }, [form, stableIds]);

  const handleConfirmImport = async () => {
    const selectedIds = form.state.values.entitlementIds;
    const parsed = membersFormSchema.safeParse({ entitlementIds: selectedIds });
    if (!parsed.success) {
      setConfirmOpen(false);
      setFormError(parsed.error.issues[0]?.message ?? t("catalogImport.err.selectResources"));
      return;
    }

    setDialogError(undefined);
    try {
      const result = await applyMutation.mutateAsync({
        body: {
          entitlementIds: parsed.data.entitlementIds,
          ...(createDuplicates ? { createPossibleDuplicates: true } : {}),
        },
      });
      if (typeof result === "string") {
        setDialogError(t("state.loadErrorBody"));
        return;
      }
      if ("requestId" in result) {
        setConfirmOpen(false);
        setPendingId(result.requestId);
        await queryClient.invalidateQueries({ queryKey: ["governance", "pending"] });
        return;
      }
      // An imported access leaves the off mode, so its views are reset like after a mode change,
      // before any await: a slow or failing read must not keep old pages on screen.
      refreshModeViews(queryClient, "resource", parsed.data.entitlementIds);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: catalogKeys.all }),
        queryClient.invalidateQueries({ queryKey: ["admin", "importMembersPreview"] }),
      ]);
      setConfirmOpen(false);
      toast.showSuccess(
        t("catalogImport.step2.toastMembersImported", {
          created: result.created,
          skipped: result.skipped,
        }),
      );
      onMembersImported({
        report: result,
        entitlementNames,
      });
    } catch (err) {
      setDialogError(governanceErrorDisplay(err, locale).description);
    }
  };

  if (pendingId !== null) {
    return (
      <Panel>
        <PanelBody pad>
          <p>{t("governance.pending.submitted")}</p>
          <Link to="/admin/settings">{t("governance.pending.open")}</Link>
        </PanelBody>
      </Panel>
    );
  }

  if (stableIds.length === 0) {
    return (
      <Panel>
        <EmptyState
          art="empty"
          title={t("catalogImport.step2.noSelectionTitle")}
          description={t("catalogImport.step2.noSelectionBody")}
          action={
            <div className="acts">
              <Button variant="primary" size="sm" onClick={onBackToGroups}>
                {t("catalogImport.step2.backToGroups")}
              </Button>
              {hasGroupsReport ? (
                <Button variant="secondary" size="sm" onClick={onSkipMembers}>
                  {t("catalogImport.step2.skipMembers")}
                </Button>
              ) : null}
            </div>
          }
        />
      </Panel>
    );
  }

  return (
    <form.Subscribe selector={(s) => s.values.entitlementIds}>
      {(selectedIds) => {
        const selectedSet = new Set(selectedIds);
        const selectableIds = grants.map((g) => g.entitlementId);
        const allSelected =
          selectableIds.length > 0 && selectableIds.every((id) => selectedSet.has(id));

        const toggleAll = () => {
          setFormError(null);
          setConfirmedKey(null);
          if (allSelected) {
            form.setFieldValue("entitlementIds", []);
          } else {
            form.setFieldValue("entitlementIds", [...selectableIds]);
          }
        };

        const toggleOne = (id: number) => {
          setFormError(null);
          setConfirmedKey(null);
          if (selectedSet.has(id)) {
            form.setFieldValue(
              "entitlementIds",
              selectedIds.filter((item) => item !== id),
            );
          } else {
            form.setFieldValue("entitlementIds", [...selectedIds, id]);
          }
        };

        const totalSelectedGrants = grants
          .filter((g) => selectedSet.has(g.entitlementId))
          .reduce((acc, g) => acc + grantCount(g), 0);

        return (
          <>
            <MembersStepInner
              previewQuery={previewQuery}
              grants={grants}
              orphans={orphans}
              entitlementNames={entitlementNames}
              selectedSet={selectedSet}
              allSelected={allSelected}
              totalSelectedGrants={totalSelectedGrants}
              grantCount={grantCount}
              people={people}
              systemName={systemName}
              hasGroupsReport={hasGroupsReport}
              isRefreshingSnapshot={isRefreshingSnapshot}
              refreshErrorCode={refreshErrorCode}
              refreshJobStatus={refreshJobStatus}
              onRefreshSnapshot={onRefreshSnapshot}
              onToggleAll={toggleAll}
              onToggleOne={toggleOne}
              onBackToGroups={onBackToGroups}
              onSkipMembers={onSkipMembers}
              formError={formError}
              isSubmitting={applyMutation.isPending}
              onSubmit={() => void form.handleSubmit()}
              locale={locale}
              t={t}
            />

            <ConfirmDialog
              open={confirmOpen}
              onOpenChange={(open) => {
                if (!open && !applyMutation.isPending) {
                  setConfirmOpen(false);
                  setDialogError(undefined);
                }
              }}
              title={selectPlural(totalSelectedGrants, locale, {
                one: t("catalogImport.step2.confirmTitleOne", { count: totalSelectedGrants }),
                few: t("catalogImport.step2.confirmTitleFew", { count: totalSelectedGrants }),
                other: t("catalogImport.step2.confirmTitleOther", { count: totalSelectedGrants }),
              })}
              description={
                isKubernetes
                  ? t("catalogImport.step2.kubernetesConfirmBody")
                  : t("catalogImport.step2.confirmBody", { resources: selectedSet.size })
              }
              confirmLabel={t("catalogImport.step2.submit")}
              cancelLabel={t("common.back")}
              intent="default"
              busy={applyMutation.isPending}
              busyLabel={t("common.sending")}
              error={dialogError}
              onConfirm={() => void handleConfirmImport()}
            />
          </>
        );
      }}
    </form.Subscribe>
  );
}

function MembersStepInner({
  previewQuery,
  grants,
  orphans,
  entitlementNames,
  selectedSet,
  allSelected,
  totalSelectedGrants,
  grantCount,
  people,
  systemName,
  hasGroupsReport,
  isRefreshingSnapshot,
  refreshErrorCode,
  refreshJobStatus,
  onRefreshSnapshot,
  onToggleAll,
  onToggleOne,
  onBackToGroups,
  onSkipMembers,
  formError,
  isSubmitting,
  onSubmit,
  locale,
  t,
}: {
  previewQuery: ReturnType<typeof useQuery<ImportMembersPreviewResponse>>;
  grants: readonly GrantPreviewRow[];
  orphans: ImportMembersPreviewResponse["orphans"];
  entitlementNames: Readonly<Record<number, string>>;
  selectedSet: ReadonlySet<number>;
  allSelected: boolean;
  totalSelectedGrants: number;
  grantCount: (grant: GrantPreviewRow) => number;
  people: PeopleSummary;
  systemName: string;
  hasGroupsReport: boolean;
  isRefreshingSnapshot: boolean;
  refreshErrorCode: ConnectorErrorReason | null;
  refreshJobStatus: OutboxStatus | null;
  onRefreshSnapshot: () => void;
  onToggleAll: () => void;
  onToggleOne: (id: number) => void;
  onBackToGroups: () => void;
  onSkipMembers: () => void;
  formError: string | null;
  isSubmitting: boolean;
  onSubmit: () => void;
  locale: ReturnType<typeof useI18n>["locale"];
  t: ReturnType<typeof useI18n>["t"];
}) {
  const columns = useMemo(
    () => [
      columnHelper.display({
        id: "select",
        header: () => null,
        cell: () => null,
      }),
      columnHelper.display({
        id: "resource",
        header: () => t("catalogImport.step2.colResource"),
        cell: ({ row }) => {
          const grant = row.original;
          return (
            <div className="cell-cut">
              <Link
                to="/admin/catalog/$id"
                params={{ id: String(grant.entitlementId) }}
                className="b cut row-link"
                title={grant.entitlementName}
              >
                {grant.entitlementName}
              </Link>
            </div>
          );
        },
      }),
      columnHelper.display({
        id: "duration",
        header: () => t("catalogImport.step2.colDuration"),
        cell: ({ row }) => <span>{formatGrantDuration(row.original, locale, t)}</span>,
      }),
      columnHelper.display({
        id: "count",
        header: () => t("catalogImport.step2.colGrants"),
        cell: ({ row }) => (
          <NumericCell
            label={t("catalogImport.step2.colGrants")}
            value={formatNumber(grantCount(row.original), locale)}
          />
        ),
      }),
    ],
    [grantCount, locale, t],
  );

  const table = useTable({
    features: grantsTableFeatures,
    columns,
    data: grants as GrantPreviewRow[],
  });

  const preview = previewQuery.data;
  const snapshotAt = normalizeSnapshotAt(preview?.snapshotAt);
  const snapshotMissing = Boolean(preview?.snapshotMissing);
  const showJobProgress = isRefreshingSnapshot || refreshJobStatus === "failed";
  const perpetualCount = preview?.termRange.perpetualCount ?? 0;
  const timedCount = Math.max(0, grants.length - perpetualCount);

  return (
    <>
      {previewQuery.isError && previewQuery.data ? (
        <LostConnectionBanner
          lastDataAt={previewQuery.dataUpdatedAt}
          onRetry={() => void previewQuery.refetch()}
        />
      ) : null}

      <Panel>
        <PanelHeader
          title={t("catalogImport.step2.grantsTitle")}
          subtitle={
            grants.length > 0
              ? t("catalogImport.step2.grantsSub", {
                  perpetual: perpetualCount,
                  timed: timedCount,
                })
              : undefined
          }
          actions={
            <SnapshotData
              snapshotAt={snapshotAt}
              snapshotMissing={snapshotMissing}
              isRefreshing={isRefreshingSnapshot}
              errorCode={refreshErrorCode}
              refreshAriaLabel={`${t("common.refresh")}: ${systemName}`}
              onRefresh={onRefreshSnapshot}
            />
          }
        />

        {grants.length > 0 && !snapshotMissing ? (
          <div className="panel-h tools m-flex">
            <span className="tb-1" title={t("catalogImport.step2.selectAllAria")}>
              <Checkbox
                id="catalog-import-step2-select-all-mobile"
                label={t("catalogImport.step2.selectAllAria")}
                checked={allSelected}
                disabled={grants.length === 0}
                onCheckedChange={() => onToggleAll()}
              />
            </span>
          </div>
        ) : null}

        {showJobProgress && !snapshotMissing ? (
          <PanelBody pad>
            <SnapshotRefreshStatus
              status={refreshJobStatus ?? "queued"}
              errorCode={refreshErrorCode}
              onRetry={onRefreshSnapshot}
              retrying={isRefreshingSnapshot}
            />
          </PanelBody>
        ) : null}

        <PanelBody>
          {previewQuery.isLoading ? (
            <SkeletonRows rows={3} />
          ) : previewQuery.isError && !previewQuery.data ? (
            <BlockErrorState
              description={getErrorDisplay(previewQuery.error, locale).description}
              onRetry={() => void previewQuery.refetch()}
            />
          ) : snapshotMissing ? (
            <EmptyState
              variant="inline"
              title={t("catalogImport.snapshotMissingTitle")}
              description={t("catalogImport.snapshotMissingBody", { system: systemName })}
              action={
                <div className="col gap-ui-12">
                  <Button
                    variant="secondary"
                    size="sm"
                    busy={isRefreshingSnapshot}
                    busyLabel={t("common.sending")}
                    onClick={onRefreshSnapshot}
                  >
                    {t("common.refresh")}
                  </Button>
                  {showJobProgress ? (
                    <SnapshotRefreshStatus
                      status={refreshJobStatus ?? "queued"}
                      errorCode={refreshErrorCode}
                      onRetry={onRefreshSnapshot}
                      retrying={isRefreshingSnapshot}
                    />
                  ) : null}
                </div>
              }
            />
          ) : grants.length === 0 ? (
            <EmptyState
              art="empty"
              title={t("catalogImport.step2.noSelectionTitle")}
              description={t("catalogImport.step2.noSelectionBody")}
              action={
                <Button variant="secondary" size="sm" onClick={onBackToGroups}>
                  {t("catalogImport.step2.backToGroups")}
                </Button>
              }
            />
          ) : (
            <div className="tbl-scroll">
              <table className="tbl">
                <thead>
                  {table.getHeaderGroups().map((headerGroup) => (
                    <tr key={headerGroup.id}>
                      {headerGroup.headers.map((header) => (
                        <th
                          key={header.id}
                          className={
                            header.id === "count"
                              ? "num"
                              : header.id === "duration"
                                ? "col-p-med"
                                : undefined
                          }
                        >
                          {header.isPlaceholder ? null : header.column.id === "select" ? (
                            <TableCheckbox
                              checked={allSelected}
                              disabled={grants.length === 0}
                              ariaLabel={t("catalogImport.step2.selectAllAria")}
                              onToggle={onToggleAll}
                            />
                          ) : (
                            <table.FlexRender header={header} />
                          )}
                        </th>
                      ))}
                    </tr>
                  ))}
                </thead>
                <tbody>
                  {table.getCoreRowModel().rows.map((row) => (
                    <tr key={row.id}>
                      {row.getAllCells().map((cell) => {
                        const colId = cell.column.id;
                        const cls =
                          colId === "count"
                            ? "num"
                            : colId === "duration"
                              ? "col-p-med"
                              : undefined;
                        const label =
                          colId === "duration"
                            ? t("catalogImport.step2.colDuration")
                            : colId === "count"
                              ? t("catalogImport.step2.colGrants")
                              : undefined;
                        return (
                          <td
                            key={cell.id}
                            className={colId === "resource" ? "col-main" : cls}
                            data-label={label}
                          >
                            {colId === "select" ? (
                              <TableCheckbox
                                checked={selectedSet.has(row.original.entitlementId)}
                                ariaLabel={t("catalogImport.step2.selectRowAria", {
                                  name: row.original.entitlementName,
                                })}
                                mobileLabel={t("catalogImport.selectRowLabel")}
                                onToggle={() => onToggleOne(row.original.entitlementId)}
                              />
                            ) : (
                              <table.FlexRender cell={cell} />
                            )}
                            {colId === "resource" ? (
                              <TableMeta med={[formatGrantDuration(row.original, locale, t)]} />
                            ) : null}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </PanelBody>

        {grants.length > 0 && !snapshotMissing ? (
          <PanelFooter
            count={t("catalogImport.step2.totalGrants", {
              count: totalSelectedGrants,
              resources: selectedSet.size,
            })}
            note={t("catalogImport.step2.grantsNote")}
          />
        ) : null}
      </Panel>

      {preview && !snapshotMissing ? (
        <>
          {grants.length > 0 ? <PeoplePanel people={people} locale={locale} t={t} /> : null}
          <OrphansPanel orphans={orphans} entitlementNames={entitlementNames} t={t} />
        </>
      ) : null}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit();
        }}
      >
        <Panel>
          <div className="panel-b btns">
            {!snapshotMissing && grants.length > 0 ? (
              <Button
                type="submit"
                variant="primary"
                size="md"
                busy={isSubmitting}
                busyLabel={t("common.sending")}
              >
                {t("catalogImport.step2.submit")}
              </Button>
            ) : null}
            <Button variant="tertiary" size="md" onClick={onBackToGroups}>
              {t("catalogImport.step2.backToGroups")}
            </Button>
            {hasGroupsReport ? (
              <Button variant="tertiary" size="md" onClick={onSkipMembers}>
                {t("catalogImport.step2.skipMembers")}
              </Button>
            ) : null}
            {formError ? (
              <span className="hint err-tx" role="alert">
                {formError}
              </span>
            ) : null}
          </div>
        </Panel>
      </form>
    </>
  );
}

function PeoplePanel({
  people,
  locale,
  t,
}: {
  people: PeopleSummary;
  locale: ReturnType<typeof useI18n>["locale"];
  t: ReturnType<typeof useI18n>["t"];
}) {
  const count = (value: number) => (people.ready ? formatNumber(value, locale) : "—");

  return (
    <Panel>
      <PanelHeader title={t("catalogImport.step2.peopleTitle")} />
      <PanelBody pad>
        {people.error && !people.ready ? (
          <BlockErrorState
            description={getErrorDisplay(people.error, locale).description}
            onRetry={people.onRetry}
          />
        ) : (
          <div className="col gap-ui-12">
            <dl className="dl">
              <div>
                <dt>{t("catalogImport.step2.newPeople")}</dt>
                <dd className="b mono">{count(people.toCreate)}</dd>
              </div>
              <div>
                <dt>{t("catalogImport.step2.heldBack")}</dt>
                <dd className="b mono">{count(people.heldBack)}</dd>
              </div>
            </dl>
            {people.hasDuplicates ? (
              <div className="col gap-ui-4">
                <Checkbox
                  id="catalog-import-create-duplicates"
                  label={t("catalogImport.step2.createDuplicates")}
                  checked={people.confirmed}
                  disabled={people.stale}
                  onCheckedChange={people.onConfirmChange}
                />
                <p className="sm mu">{t("catalogImport.step2.createDuplicatesHint")}</p>
              </div>
            ) : null}
          </div>
        )}
      </PanelBody>
    </Panel>
  );
}
