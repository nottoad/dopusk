import {
  type AdminSystemSummary,
  type ConnectorErrorReason,
  gitlabImportAccessLevelSchema,
  type ImportGroupPreviewItem,
  type ImportGroupsApplyResponse,
  type OutboxStatus,
} from "@dopusk/contract";
import { formatNumber, selectPlural } from "@dopusk/i18n";
import {
  Button,
  Checkbox,
  ChevronDownIcon,
  EmptyState,
  FilterSelect,
  FiltersButton,
  FiltersDrawer,
  GroupHeader,
  Panel,
  PanelBody,
  PanelFooter,
  PanelHeader,
  SearchIcon,
  SelectField,
  SkeletonRows,
  useToast,
} from "@dopusk/ui";
import { useForm } from "@tanstack/react-form";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { createColumnHelper, tableFeatures, useTable } from "@tanstack/react-table";
import { type CSSProperties, Fragment, useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import {
  adminCatalogQueryOptions,
  adminKeys,
  catalogKeys,
  importGroupsApplyMutationOptions,
  importGroupsPreviewQueryOptions,
} from "../../services";
import { TableMeta } from "../lists/TableMeta";
import { accessLevelLabel } from "../request-form/accessLevel";
import { BlockErrorState, LostConnectionBanner } from "../shell/StateScreens";
import { SnapshotData } from "../snapshot/SnapshotData";
import {
  type ImportGroupState,
  type ImportGroupStateFilter,
  type ImportSearchParams,
  isGroupSelectable,
  NumericCell,
  normalizeSnapshotAt,
  renderGroupSkipReason,
  renderGroupState,
  renderGroupSuggestionReason,
  SnapshotRefreshStatus,
  TableCheckbox,
} from "./CatalogImportShared";
import { buildImportTree, type ImportTreeRow } from "./importTree";

export interface CatalogImportGroupsStepProps {
  systems: readonly AdminSystemSummary[];
  selectedSystemCode: string;
  search: ImportSearchParams;
  onSearchChange: (next: Partial<ImportSearchParams>, replace?: boolean) => void;
  isRefreshingSnapshot: boolean;
  refreshErrorCode: ConnectorErrorReason | null;
  refreshJobStatus: OutboxStatus | null;
  onRefreshSnapshot: () => void;
  onGroupsImported: (payload: {
    systemCode: string;
    systemName: string;
    report: ImportGroupsApplyResponse;
    entitlementIds: number[];
    entitlementNames: Record<number, string>;
  }) => void;
}

const groupsTableFeatures = tableFeatures({});
const columnHelper = createColumnHelper<typeof groupsTableFeatures, ImportGroupPreviewItem>();

const STATE_ORDER: readonly ImportGroupState[] = ["new", "exists", "excluded"];

function itemAccessLevels(
  item: Pick<ImportGroupPreviewItem, "accessLevels" | "suggestedAccessLevel">,
  isGitLab: boolean,
): readonly string[] {
  if (item.accessLevels !== undefined) return item.accessLevels;
  if (isGitLab && item.suggestedAccessLevel !== undefined) {
    return gitlabImportAccessLevelSchema.options;
  }
  return [];
}

function initialAccessLevel(
  item: Pick<ImportGroupPreviewItem, "suggestedAccessLevel">,
  levels: readonly string[],
): string {
  const suggested = item.suggestedAccessLevel;
  return suggested && levels.includes(suggested) ? suggested : "";
}

function resolveAccessLevel(
  item: Pick<ImportGroupPreviewItem, "path" | "suggestedAccessLevel">,
  levels: readonly string[],
  selectedLevels: Readonly<Record<string, string>>,
): string {
  const selected = selectedLevels[item.path];
  if (selected !== undefined && levels.includes(selected)) return selected;
  return initialAccessLevel(item, levels);
}

function resolveMaxAccessLevel(
  path: string,
  levels: readonly string[],
  defaultLevel: string,
  selectedMaxLevels: Readonly<Record<string, string>>,
): string {
  const raw = selectedMaxLevels[path];
  if (!raw) return "";
  const minIndex = defaultLevel ? levels.indexOf(defaultLevel) : 0;
  const maxIndex = levels.indexOf(raw);
  return maxIndex >= Math.max(0, minIndex) ? raw : "";
}

function importAccessLevelLabel(
  level: string,
  systemType: string | undefined,
  t: ReturnType<typeof useI18n>["t"],
): string {
  const normalized = level.toLowerCase();
  if (systemType === "github") {
    if (normalized === "member") return t("catalogImport.accessLevel.member");
    if (normalized === "maintainer") return t("github.level.maintainer");
    return level;
  }
  if (systemType === "kubernetes") {
    return level;
  }
  if (normalized === "member") return t("catalogImport.accessLevel.member");
  return accessLevelLabel(level, t);
}

interface GroupSelection {
  manualPaths: string[];
  autoRoots: string[];
  excludedPaths: string[];
}

function resolveSelection(
  selection: GroupSelection,
  selectablePaths: ReadonlySet<string>,
  recommendedDescendantsByRoot: ReadonlyMap<string, readonly string[]>,
) {
  const manual = new Set(selection.manualPaths.filter((path) => selectablePaths.has(path)));
  const excluded = new Set(selection.excludedPaths);
  const paths = new Set(manual);
  const autoSelectedByRoot: Record<string, string[]> = {};
  for (const root of selection.autoRoots) {
    if (!manual.has(root)) continue;
    const descendants = (recommendedDescendantsByRoot.get(root) ?? []).filter(
      (path) => selectablePaths.has(path) && !excluded.has(path) && !manual.has(path),
    );
    if (descendants.length > 0) autoSelectedByRoot[root] = descendants;
    for (const path of descendants) paths.add(path);
  }
  return { paths: Array.from(paths), autoSelectedByRoot };
}

export function CatalogImportGroupsStep({
  systems,
  selectedSystemCode,
  search,
  onSearchChange,
  isRefreshingSnapshot,
  refreshErrorCode,
  refreshJobStatus,
  onRefreshSnapshot,
  onGroupsImported,
}: CatalogImportGroupsStepProps) {
  const { t, locale } = useI18n();
  const toast = useToast();
  const queryClient = useQueryClient();

  const selectedSystem = systems.find((s) => s.code === selectedSystemCode) ?? systems[0];
  const isGitLab = selectedSystem?.type === "gitlab";

  const previewQuery = useQuery({
    ...importGroupsPreviewQueryOptions({ system: selectedSystemCode }),
    enabled: Boolean(selectedSystemCode),
  });

  const applyMutation = useMutation(importGroupsApplyMutationOptions());

  const [formError, setFormError] = useState<string | null>(null);
  const initializedKeyRef = useRef<string | null>(null);

  const groupsFormSchema = useMemo(
    () =>
      z.object({
        paths: z.array(z.string().min(1)).min(1, t("catalogImport.err.selectGroups")),
      }),
    [t],
  );

  const form = useForm({
    defaultValues: {
      selection: { manualPaths: [], autoRoots: [], excludedPaths: [] } as GroupSelection,
      accessLevels: {} as Record<string, string>,
      maxAccessLevels: {} as Record<string, string>,
    },
    onSubmit: async ({ value }) => {
      setFormError(null);
      const { paths } = resolveSelection(
        value.selection,
        new Set(selectablePaths),
        recommendedDescendantsByRoot,
      );
      const parsed = groupsFormSchema.safeParse({ paths });
      if (!parsed.success) {
        setFormError(parsed.error.issues[0]?.message ?? t("catalogImport.err.selectGroups"));
        return;
      }

      const selectedPaths = new Set(parsed.data.paths);
      const accessLevels: Record<string, string> = {};
      const maxAccessLevels: Record<string, string> = {};
      for (const group of previewQuery.data?.groups ?? []) {
        const levels = itemAccessLevels(group, isGitLab);
        if (group.state !== "new" || levels.length === 0 || !selectedPaths.has(group.path)) {
          continue;
        }
        const level = resolveAccessLevel(group, levels, value.accessLevels);
        if (!level) {
          setFormError(t("catalogImport.err.selectAccessLevels"));
          return;
        }
        accessLevels[group.path] = level;
        if (levels.length > 1) {
          const maxLevel = resolveMaxAccessLevel(group.path, levels, level, value.maxAccessLevels);
          if (maxLevel) {
            maxAccessLevels[group.path] = maxLevel;
          }
        }
      }

      try {
        const report = await applyMutation.mutateAsync({
          system: selectedSystemCode,
          paths: parsed.data.paths,
          ...(Object.keys(accessLevels).length > 0 ? { accessLevels } : {}),
          ...(Object.keys(maxAccessLevels).length > 0 ? { maxAccessLevels } : {}),
        });

        await Promise.all([
          queryClient.invalidateQueries({ queryKey: catalogKeys.all }),
          queryClient.invalidateQueries({
            queryKey: adminKeys.importGroupsPreview({ system: selectedSystemCode }),
          }),
        ]);

        const disappearedSet = new Set(report.disappeared);
        const requestedPaths = new Set(
          parsed.data.paths.filter((path) => !disappearedSet.has(path)),
        );
        const entitlementIds: number[] = [];
        const entitlementNames: Record<number, string> = {};

        if (requestedPaths.size > 0) {
          let cursor: string | undefined;
          const seenCursors = new Set<string>();
          while (entitlementIds.length < requestedPaths.size) {
            const catalogData = await queryClient.fetchQuery(
              adminCatalogQueryOptions({
                system: selectedSystemCode,
                retired: false,
                limit: 100,
                ...(cursor ? { cursor } : {}),
              }),
            );
            for (const item of catalogData.items) {
              if (
                !item.retired &&
                requestedPaths.has(item.externalObject) &&
                !(item.id in entitlementNames)
              ) {
                entitlementIds.push(item.id);
                entitlementNames[item.id] = item.name;
              }
            }
            if (!catalogData.nextCursor || seenCursors.has(catalogData.nextCursor)) {
              break;
            }
            seenCursors.add(catalogData.nextCursor);
            cursor = catalogData.nextCursor;
          }
        }

        toast.showSuccess(
          t("catalogImport.toast.groupsImported", {
            created: report.created,
            skipped: report.skipped,
          }),
        );

        onGroupsImported({
          systemCode: selectedSystemCode,
          systemName: selectedSystem?.name ?? selectedSystemCode,
          report,
          entitlementIds,
          entitlementNames,
        });
      } catch (err) {
        setFormError(getErrorDisplay(err, locale).description);
      }
    },
  });

  const preview = previewQuery.data;
  const allGroups = useMemo(() => {
    const groups = preview?.groups ?? [];
    if (selectedSystem?.type !== "kubernetes") return groups;
    return groups.map((group) =>
      group.path === "cluster"
        ? { ...group, name: t("catalogAdmin.form.kubernetesCluster") }
        : group,
    );
  }, [preview, selectedSystem?.type, t]);

  const tree = useMemo(() => (isGitLab ? buildImportTree(allGroups) : null), [allGroups, isGitLab]);

  const recommendedDescendantsByRoot = useMemo(() => {
    const map = new Map<string, string[]>();
    if (!tree) return map;
    for (const row of tree.values()) {
      const { group, depth, rootPath } = row;
      if (
        depth > 0 &&
        group.state === "new" &&
        isGroupSelectable(group) &&
        group.recommended === true
      ) {
        const list = map.get(rootPath) ?? [];
        list.push(group.path);
        map.set(rootPath, list);
      }
    }
    return map;
  }, [tree]);

  const selectablePaths = useMemo(
    () => allGroups.filter(isGroupSelectable).map((g) => g.path),
    [allGroups],
  );

  useEffect(() => {
    if (!preview || !selectedSystemCode) return;
    const groupsSignature = preview.groups
      .map(
        (g) =>
          `${g.path}:${g.parentPath ?? ""}:${g.state}:${g.skipReason ?? ""}:${g.suggestionReason ?? ""}:${g.recommended ?? ""}:${g.suggestedAccessLevel ?? ""}:${g.suggestedMaxLevel ?? ""}`,
      )
      .join("|");
    const initKey = `${selectedSystemCode}:${preview.snapshotAt ?? "missing"}:${groupsSignature}`;
    if (initializedKeyRef.current !== initKey) {
      initializedKeyRef.current = initKey;
      const defaultSelected = preview.groups
        .filter((g) => {
          if (g.state !== "new" || !isGroupSelectable(g)) return false;
          const levels = itemAccessLevels(g, isGitLab);
          const hasLevelChoice = levels.length === 0 || initialAccessLevel(g, levels) !== "";
          return g.recommended ?? hasLevelChoice;
        })
        .map((g) => g.path);
      const defaultSet = new Set(defaultSelected);
      const autoRoots: string[] = [];
      const autoPaths = new Set<string>();
      if (tree) {
        for (const [rootPath, row] of tree.entries()) {
          if (row.depth !== 0 || !defaultSet.has(rootPath)) continue;
          autoRoots.push(rootPath);
          for (const path of recommendedDescendantsByRoot.get(rootPath) ?? []) {
            if (defaultSet.has(path)) autoPaths.add(path);
          }
        }
      }
      form.setFieldValue("selection", {
        manualPaths: defaultSelected.filter((path) => !autoPaths.has(path)),
        autoRoots,
        excludedPaths: [],
      });
      form.setFieldValue("accessLevels", {});
      form.setFieldValue("maxAccessLevels", {});
      setFormError(null);
    }
  }, [form, isGitLab, preview, recommendedDescendantsByRoot, selectedSystemCode, tree]);

  const queryText = (search.q ?? "").trim().toLowerCase();
  const stateFilter: ImportGroupStateFilter = search.state ?? "all";

  const filteredGroups = useMemo(
    () =>
      allGroups.filter((group) => {
        if (stateFilter !== "all" && group.state !== stateFilter) return false;
        if (queryText) {
          const matchesName = group.name.toLowerCase().includes(queryText);
          const matchesPath = group.path.toLowerCase().includes(queryText);
          const matchesRole = group.roles.some((r) => r.toLowerCase().includes(queryText));
          if (!matchesName && !matchesPath && !matchesRole) return false;
        }
        return true;
      }),
    [allGroups, queryText, stateFilter],
  );

  const visibleSelectablePaths = useMemo(
    () => filteredGroups.filter(isGroupSelectable).map((g) => g.path),
    [filteredGroups],
  );

  const hasActiveFilters = Boolean(search.q || (search.state && search.state !== "all"));

  return (
    <form.Subscribe selector={(s) => s.values}>
      {({ selection, accessLevels, maxAccessLevels }) => {
        const { paths: selectedPaths, autoSelectedByRoot } = resolveSelection(
          selection,
          new Set(selectablePaths),
          recommendedDescendantsByRoot,
        );
        const selectedSet = new Set(selectedPaths);
        const allVisibleSelected =
          visibleSelectablePaths.length > 0 &&
          visibleSelectablePaths.every((path) => selectedSet.has(path));

        const toggleAllVisible = () => {
          setFormError(null);
          const visibleSet = new Set(visibleSelectablePaths);
          if (allVisibleSelected) {
            form.setFieldValue("selection", {
              manualPaths: selection.manualPaths.filter((path) => !visibleSet.has(path)),
              autoRoots: selection.autoRoots.filter((path) => !visibleSet.has(path)),
              excludedPaths: Array.from(
                new Set([...selection.excludedPaths, ...visibleSelectablePaths]),
              ),
            });
            return;
          }
          form.setFieldValue("selection", {
            ...selection,
            manualPaths: [
              ...selection.manualPaths,
              ...visibleSelectablePaths.filter((path) => !selectedSet.has(path)),
            ],
            excludedPaths: selection.excludedPaths.filter((path) => !visibleSet.has(path)),
          });
        };

        const toggleOne = (path: string) => {
          setFormError(null);
          const treeRow = tree?.get(path);
          if (selectedSet.has(path)) {
            form.setFieldValue("selection", {
              manualPaths: selection.manualPaths.filter((item) => item !== path),
              autoRoots: selection.autoRoots.filter((root) => root !== path),
              excludedPaths: Array.from(new Set([...selection.excludedPaths, path])),
            });
            return;
          }
          const descendants =
            treeRow?.depth === 0 ? (recommendedDescendantsByRoot.get(path) ?? []) : [];
          const resetExclusions = new Set([path, ...descendants]);
          form.setFieldValue("selection", {
            manualPaths: [...selection.manualPaths, path],
            autoRoots: treeRow?.depth === 0 ? [...selection.autoRoots, path] : selection.autoRoots,
            excludedPaths: selection.excludedPaths.filter((item) => !resetExclusions.has(item)),
          });
        };

        const clearAutoItems = (rootPath: string) => {
          setFormError(null);
          form.setFieldValue("selection", {
            ...selection,
            autoRoots: selection.autoRoots.filter((root) => root !== rootPath),
          });
        };

        return (
          <GroupsStepInner
            systems={systems}
            selectedSystem={selectedSystem}
            selectedSystemCode={selectedSystemCode}
            search={search}
            onSearchChange={onSearchChange}
            previewQuery={previewQuery}
            allGroups={allGroups}
            filteredGroups={filteredGroups}
            tree={tree}
            recommendedDescendantsByRoot={recommendedDescendantsByRoot}
            autoSelectedByRoot={autoSelectedByRoot}
            selectableCount={selectablePaths.length}
            selectedSet={selectedSet}
            allVisibleSelected={allVisibleSelected}
            visibleSelectableCount={visibleSelectablePaths.length}
            hasActiveFilters={hasActiveFilters}
            isRefreshingSnapshot={isRefreshingSnapshot}
            refreshErrorCode={refreshErrorCode}
            refreshJobStatus={refreshJobStatus}
            onRefreshSnapshot={onRefreshSnapshot}
            onToggleAllVisible={toggleAllVisible}
            onToggleOne={toggleOne}
            onTopLevelOnly={clearAutoItems}
            accessLevels={accessLevels}
            maxAccessLevels={maxAccessLevels}
            onAccessLevelChange={(path, level) => {
              setFormError(null);
              form.setFieldValue("accessLevels", (levels) => ({ ...levels, [path]: level }));
              const group = allGroups.find((item) => item.path === path);
              if (!group) return;
              const ladder = itemAccessLevels(group, isGitLab);
              const nextMin = ladder.indexOf(level);
              form.setFieldValue("maxAccessLevels", (current) => {
                const prev = current[path];
                if (prev && ladder.indexOf(prev) < nextMin) {
                  return { ...current, [path]: "" };
                }
                return current;
              });
            }}
            onMaxAccessLevelChange={(path, level) => {
              setFormError(null);
              form.setFieldValue("maxAccessLevels", (levels) => ({ ...levels, [path]: level }));
            }}
            formError={formError}
            isSubmitting={applyMutation.isPending}
            onSubmit={() => void form.handleSubmit()}
            locale={locale}
            t={t}
          />
        );
      }}
    </form.Subscribe>
  );
}

function GroupsStepInner({
  systems,
  selectedSystem,
  selectedSystemCode,
  search,
  onSearchChange,
  previewQuery,
  allGroups,
  filteredGroups,
  tree,
  recommendedDescendantsByRoot,
  autoSelectedByRoot,
  selectableCount,
  selectedSet,
  allVisibleSelected,
  visibleSelectableCount,
  hasActiveFilters,
  isRefreshingSnapshot,
  refreshErrorCode,
  refreshJobStatus,
  onRefreshSnapshot,
  onToggleAllVisible,
  onToggleOne,
  onTopLevelOnly,
  accessLevels,
  maxAccessLevels,
  onAccessLevelChange,
  onMaxAccessLevelChange,
  formError,
  isSubmitting,
  onSubmit,
  locale,
  t,
}: {
  systems: readonly AdminSystemSummary[];
  selectedSystem: AdminSystemSummary | undefined;
  selectedSystemCode: string;
  search: ImportSearchParams;
  onSearchChange: (next: Partial<ImportSearchParams>, replace?: boolean) => void;
  previewQuery: ReturnType<typeof useQuery<import("@dopusk/contract").ImportGroupsPreviewResponse>>;
  allGroups: readonly ImportGroupPreviewItem[];
  filteredGroups: readonly ImportGroupPreviewItem[];
  tree: ReadonlyMap<string, ImportTreeRow> | null;
  recommendedDescendantsByRoot: ReadonlyMap<string, readonly string[]>;
  autoSelectedByRoot: Readonly<Record<string, readonly string[]>>;
  selectableCount: number;
  selectedSet: ReadonlySet<string>;
  allVisibleSelected: boolean;
  visibleSelectableCount: number;
  hasActiveFilters: boolean;
  isRefreshingSnapshot: boolean;
  refreshErrorCode: ConnectorErrorReason | null;
  refreshJobStatus: OutboxStatus | null;
  onRefreshSnapshot: () => void;
  onToggleAllVisible: () => void;
  onToggleOne: (path: string) => void;
  onTopLevelOnly: (rootPath: string) => void;
  accessLevels: Readonly<Record<string, string>>;
  maxAccessLevels: Readonly<Record<string, string>>;
  onAccessLevelChange: (path: string, level: string) => void;
  onMaxAccessLevelChange: (path: string, level: string) => void;
  formError: string | null;
  isSubmitting: boolean;
  onSubmit: () => void;
  locale: ReturnType<typeof useI18n>["locale"];
  t: ReturnType<typeof useI18n>["t"];
}) {
  const checkboxRefs = useRef(new Map<string, HTMLInputElement | null>());
  const pendingFocusPathRef = useRef<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);

  useEffect(() => {
    const targetPath = pendingFocusPathRef.current;
    if (!targetPath) return;
    pendingFocusPathRef.current = null;
    checkboxRefs.current.get(targetPath)?.focus();
  });

  const handleTopLevelOnly = (rootPath: string) => {
    pendingFocusPathRef.current = rootPath;
    onTopLevelOnly(rootPath);
  };

  const isGitLab = selectedSystem?.type === "gitlab";
  const isGitHub = selectedSystem?.type === "github";
  const isKubernetes = selectedSystem?.type === "kubernetes";
  const hasRowAccessLevels = allGroups.some(
    (group) => itemAccessLevels(group, isGitLab).length > 0,
  );
  const showAccessLevels = isGitLab || isGitHub || isKubernetes || hasRowAccessLevels;
  const showMaxAccessLevels = allGroups.some(
    (group) => itemAccessLevels(group, isGitLab).length > 1,
  );
  const rolesHeader = t(
    showAccessLevels ? "catalogImport.step1.colAccessLevel" : "catalogImport.step1.colRoles",
  );
  const maxLevelHeader = t("catalogImport.step1.colMaxAccessLevel");
  const hasTree = tree !== null;
  const tableGroups = useMemo(() => {
    if (!tree) return filteredGroups;
    const visiblePaths = new Set(filteredGroups.map((group) => group.path));
    return [...tree.values()]
      .map(({ group }) => group)
      .filter(({ path }) => visiblePaths.has(path));
  }, [filteredGroups, tree]);
  const memberColumns = useMemo(
    () =>
      hasTree
        ? ([
            ["members", t("catalogImport.step1.colDirect")],
            ["covered", t("catalogImport.step1.colCovered")],
            ["elevated", t("catalogImport.step1.colElevated")],
            ["onlyHere", t("catalogImport.step1.colOnlyHere")],
          ] as const)
        : ([["members", t("catalogImport.step1.colMembers")]] as const),
    [hasTree, t],
  );

  const renderAccessLevel = (item: ImportGroupPreviewItem, levels: readonly string[]) => {
    if (item.state !== "new" || levels.length === 0) {
      return <span className="mu">—</span>;
    }
    const currentLevel = resolveAccessLevel(item, levels, accessLevels);
    return (
      <div className="col gap-ui-4 min-w-0 flex-1">
        <div className="fld c fld-select min-w-0">
          <select
            aria-label={t("catalogImport.step1.accessLevelAria", { name: item.name })}
            title={
              currentLevel
                ? importAccessLevelLabel(currentLevel, selectedSystem?.type, t)
                : t("catalogImport.step1.chooseAccessLevel")
            }
            value={currentLevel}
            disabled={isSubmitting}
            onChange={(event) => {
              const level = event.currentTarget.value;
              if (levels.includes(level)) onAccessLevelChange(item.path, level);
            }}
          >
            <option value="" disabled>
              {t("catalogImport.step1.chooseAccessLevel")}
            </option>
            {levels.map((level) => (
              <option key={level} value={level}>
                {importAccessLevelLabel(level, selectedSystem?.type, t)}
              </option>
            ))}
          </select>
          <span className="fld-select-icon" aria-hidden="true">
            <ChevronDownIcon />
          </span>
        </div>
        {item.suggestionReason ? renderGroupSuggestionReason(item.suggestionReason, t) : null}
      </div>
    );
  };

  const renderMaxAccessLevel = (item: ImportGroupPreviewItem, levels: readonly string[]) => {
    if (item.state !== "new" || levels.length <= 1) {
      return <span className="mu">—</span>;
    }
    const currentLevel = resolveAccessLevel(item, levels, accessLevels);
    const defaultIndex = currentLevel ? levels.indexOf(currentLevel) : 0;
    const maxOptions = levels.slice(Math.max(0, defaultIndex));
    const currentMax = resolveMaxAccessLevel(item.path, levels, currentLevel, maxAccessLevels);
    return (
      <div className="fld c fld-select min-w-0 flex-1">
        <select
          aria-label={t("catalogImport.step1.maxAccessLevelAria", { name: item.name })}
          title={
            currentMax
              ? importAccessLevelLabel(currentMax, selectedSystem?.type, t)
              : t("common.defaultAccessLevelOnly")
          }
          value={currentMax}
          disabled={isSubmitting}
          onChange={(event) => {
            const level = event.currentTarget.value;
            if (level === "" || maxOptions.includes(level)) {
              onMaxAccessLevelChange(item.path, level);
            }
          }}
        >
          <option value="">{t("common.defaultAccessLevelOnly")}</option>
          {maxOptions.map((level) => (
            <option key={level} value={level}>
              {importAccessLevelLabel(level, selectedSystem?.type, t)}
            </option>
          ))}
        </select>
        <span className="fld-select-icon" aria-hidden="true">
          <ChevronDownIcon />
        </span>
      </div>
    );
  };
  const renderSelectCell = (item: ImportGroupPreviewItem) => {
    if (!isGroupSelectable(item)) {
      return null;
    }
    return (
      <TableCheckbox
        inputRef={(el) => {
          if (el) {
            checkboxRefs.current.set(item.path, el);
          } else {
            checkboxRefs.current.delete(item.path);
          }
        }}
        checked={selectedSet.has(item.path)}
        ariaLabel={t(
          isGitLab
            ? "catalogImport.step1.selectGitLabRowAria"
            : isGitHub
              ? "catalogImport.step1.selectGitHubRowAria"
              : isKubernetes
                ? "catalogImport.step1.selectKubernetesRowAria"
                : "catalogImport.step1.selectRowAria",
          { name: item.name },
        )}
        mobileLabel={t("catalogImport.selectRowLabel")}
        onToggle={() => onToggleOne(item.path)}
      />
    );
  };

  const renderGroupCell = (item: ImportGroupPreviewItem) => {
    const treeRow = tree?.get(item.path);
    const subgroups = treeRow?.subgroups ?? 0;
    const subgroupParams = { count: formatNumber(subgroups, locale), name: item.name };
    const autoItemsCount =
      treeRow?.depth === 0 && selectedSet.has(item.path)
        ? (autoSelectedByRoot[item.path] ?? []).filter((p) => selectedSet.has(p)).length
        : 0;
    const autoItemParams = { count: formatNumber(autoItemsCount, locale) };
    const hasAutoStatusSlot =
      treeRow?.depth === 0 && (autoItemsCount > 0 || recommendedDescendantsByRoot.has(item.path));
    return (
      <div
        className={treeRow ? "cell-cut import-tree-object" : "cell-cut"}
        style={treeRow ? ({ "--depth": treeRow.depth } as CSSProperties) : undefined}
      >
        <div className="col min-w-0">
          <span className="b cut" title={item.name}>
            {item.name}
          </span>
          <span className="sm mu mono cut" title={item.path}>
            {item.path}
          </span>
          {treeRow && item.recommended ? (
            <span className="tag self-start">{t("catalogImport.step1.recommended")}</span>
          ) : null}
          {subgroups > 0 ? (
            <span className="sm mu">
              {selectPlural(subgroups, locale, {
                one: t("catalogImport.step1.subgroupsOne", subgroupParams),
                few: t("catalogImport.step1.subgroupsFew", subgroupParams),
                other: t("catalogImport.step1.subgroupsOther", subgroupParams),
              })}
            </span>
          ) : null}
          {hasAutoStatusSlot ? (
            <div className={autoItemsCount > 0 ? "row flex-wrap gap-ui-8" : undefined}>
              <span className={autoItemsCount > 0 ? "sm mu" : "sr-only"} role="status">
                {autoItemsCount > 0
                  ? selectPlural(autoItemsCount, locale, {
                      one: t("catalogImport.step1.autoItemsOne", autoItemParams),
                      few: t("catalogImport.step1.autoItemsFew", autoItemParams),
                      other: t("catalogImport.step1.autoItemsOther", autoItemParams),
                    })
                  : null}
              </span>
              {autoItemsCount > 0 ? (
                <Button
                  variant="tertiary"
                  size="sm"
                  inline
                  disabled={isSubmitting}
                  onClick={() => handleTopLevelOnly(item.path)}
                >
                  {t("catalogImport.step1.topLevelOnly")}
                </Button>
              ) : null}
            </div>
          ) : null}
          {item.warnings?.map((warning) => (
            <span key={warning} className="sm text-warn">
              {t(
                warning === "nested_groups"
                  ? "catalogImport.warning.nested_groups"
                  : "catalogImport.warning.external_members",
              )}
            </span>
          ))}
        </div>
      </div>
    );
  };

  const columns = useMemo(
    () => [
      columnHelper.display({
        id: "select",
        header: () => null,
        cell: () => null,
      }),
      columnHelper.display({
        id: "group",
        header: () =>
          t(
            isGitLab
              ? "catalogImport.step1.colGitLabObject"
              : isGitHub
                ? "github.catalog.object"
                : isKubernetes
                  ? "catalogAdmin.form.kubernetesObject"
                  : "catalogImport.step1.colGroup",
          ),
        cell: () => null,
      }),
      columnHelper.display({
        id: "state",
        header: () => t("catalogImport.step1.colState"),
        cell: ({ row }) => {
          const item = row.original;
          if (!item.skipReason) {
            return <div className="cell-wrap">{renderGroupState(item.state, t)}</div>;
          }
          return (
            <div className="col cell-wrap gap-ui-4">
              {renderGroupState(item.state, t)}
              {renderGroupSkipReason(item.skipReason, t)}
            </div>
          );
        },
      }),
      columnHelper.display({
        id: "roles",
        header: () => rolesHeader,
        cell: ({ row }) => {
          const roles = row.original.roles;
          if (roles.length === 0) {
            return <span className="mu">—</span>;
          }
          const joined = roles.join(", ");
          return (
            <div className="cell-cut">
              <span className="mono cut" title={joined}>
                {joined}
              </span>
            </div>
          );
        },
      }),
      ...(showMaxAccessLevels
        ? [
            columnHelper.display({
              id: "maxAccessLevel",
              header: () => maxLevelHeader,
              cell: () => null,
            }),
          ]
        : []),
      ...memberColumns.map(([id, label]) =>
        columnHelper.display({
          id,
          header: () => label,
          cell: ({ row }) => {
            const count = row.original[id];
            return count === undefined ? (
              <span className="mu">—</span>
            ) : (
              <NumericCell value={formatNumber(count, locale)} />
            );
          },
        }),
      ),
    ],
    [
      isGitHub,
      isGitLab,
      isKubernetes,
      locale,
      maxLevelHeader,
      memberColumns,
      rolesHeader,
      showMaxAccessLevels,
      t,
    ],
  );

  const table = useTable({
    features: groupsTableFeatures,
    columns,
    data: tableGroups as ImportGroupPreviewItem[],
    getRowId: ({ path }) => path,
  });

  const memberLabels = new Map<string, string>(memberColumns);
  const columnClass = (id: string) => {
    if (memberLabels.has(id)) return hasTree ? "num col-fit" : "num col-p-low";
    if (id === "roles") return showAccessLevels ? "import-level-col" : "col-p-med";
    if (id === "maxAccessLevel") return "import-max-level-col";
    if (id === "group") return "col-main";
  };

  const renderRow = (row: ReturnType<typeof table.getCoreRowModel>["rows"][number]) => (
    <tr key={row.id}>
      {row.getAllCells().map((cell) => {
        const colId = cell.column.id;
        const label =
          colId === "state"
            ? t("catalogImport.step1.colState")
            : colId === "roles"
              ? rolesHeader
              : colId === "maxAccessLevel"
                ? maxLevelHeader
                : memberLabels.get(colId);
        const { members, roles } = row.original;
        const rowLevels = itemAccessLevels(row.original, isGitLab);
        return (
          <td key={cell.id} className={columnClass(colId)} data-label={label}>
            {colId === "select" ? (
              renderSelectCell(row.original)
            ) : colId === "group" ? (
              renderGroupCell(row.original)
            ) : colId === "roles" && rowLevels.length > 0 ? (
              renderAccessLevel(row.original, rowLevels)
            ) : colId === "maxAccessLevel" ? (
              renderMaxAccessLevel(row.original, rowLevels)
            ) : (
              <table.FlexRender cell={cell} />
            )}
            {colId === "group" && !hasTree ? (
              <TableMeta
                low={[
                  selectPlural(members, locale, {
                    one: t("common.membersOne", { count: members }),
                    few: t("common.membersFew", { count: members }),
                    other: t("common.membersOther", { count: members }),
                  }),
                ]}
                med={!showAccessLevels && roles.length ? [roles.join(", ")] : []}
              />
            ) : null}
          </td>
        );
      })}
    </tr>
  );

  const groupedByState = useMemo(() => {
    if (hasTree || filteredGroups.length < 7) return null;
    const byState = new Map<ImportGroupState, ImportGroupPreviewItem[]>();
    for (const state of STATE_ORDER) {
      byState.set(state, []);
    }
    for (const group of filteredGroups) {
      byState.get(group.state)?.push(group);
    }
    return STATE_ORDER.map((state) => ({
      state,
      rows: byState.get(state) ?? [],
    })).filter((g) => g.rows.length > 0);
  }, [filteredGroups, hasTree]);

  const groupMeta = (state: ImportGroupState): { title: string; note: string } => {
    switch (state) {
      case "new":
        return {
          title: t("catalogImport.step1.filterNew"),
          note: t("catalogImport.step1.grpNewNote"),
        };
      case "exists":
        return {
          title: t("catalogImport.step1.filterExists"),
          note: t("catalogImport.step1.grpExistsNote"),
        };
      case "excluded":
        return {
          title: t("catalogImport.step1.filterExcluded"),
          note: t("catalogImport.step1.grpExcludedNote"),
        };
    }
  };

  const preview = previewQuery.data;
  const snapshotAt = normalizeSnapshotAt(preview?.snapshotAt ?? selectedSystem?.snapshotAt ?? null);
  const snapshotMissing = Boolean(preview?.snapshotMissing ?? selectedSystem?.snapshotMissing);
  const showJobProgress = isRefreshingSnapshot || refreshJobStatus === "failed";
  const systemOptions = useMemo(
    () => systems.map((sys) => ({ value: sys.code, label: sys.name })),
    [systems],
  );
  const stateOptions = useMemo(
    () =>
      [
        { value: "all", label: t("common.all") },
        { value: "new", label: t("catalogImport.step1.filterNew") },
        { value: "exists", label: t("catalogImport.step1.filterExists") },
        { value: "excluded", label: t("catalogImport.step1.filterExcluded") },
      ] as const,
    [t],
  );
  const activeFilterCount = search.state !== "all" ? 1 : 0;
  const resetFilters = () => onSearchChange({ q: undefined, state: "all" });
  const handleSystemChange = (nextSystem: string) => {
    if (nextSystem === selectedSystemCode) return;
    onSearchChange({
      system: nextSystem || undefined,
      q: undefined,
      state: "all",
    });
  };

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
          title={t(
            isGitLab
              ? "catalogImport.step1.gitLabPanelTitle"
              : isGitHub
                ? "catalogImport.step1.gitHubPanelTitle"
                : isKubernetes
                  ? "catalogImport.step1.kubernetesPanelTitle"
                  : "catalogImport.step1.panelTitle",
          )}
          actions={
            <SnapshotData
              snapshotAt={snapshotAt}
              snapshotMissing={snapshotMissing}
              isRefreshing={isRefreshingSnapshot}
              errorCode={refreshErrorCode}
              refreshAriaLabel={`${t("common.refresh")}: ${selectedSystem?.name ?? selectedSystemCode}`}
              onRefresh={onRefreshSnapshot}
            />
          }
        />

        <PanelHeader tools>
          <div className="fld c fld-filter tb-q">
            <SearchIcon />
            <input
              type="search"
              value={search.q ?? ""}
              aria-label={t("catalogImport.step1.searchAria")}
              placeholder={t("catalogImport.step1.searchPlaceholder")}
              onChange={(e) => onSearchChange({ q: e.target.value || undefined }, true)}
            />
          </div>

          <FilterSelect
            id="catalog-import-system"
            label={t("catalogAdmin.form.system")}
            ariaLabel={t("catalogAdmin.filterSystemAria")}
            value={selectedSystemCode}
            onValueChange={handleSystemChange}
            options={systemOptions}
            className="tb-1"
          />

          <FilterSelect<ImportGroupStateFilter>
            id="catalog-import-state"
            label={t("catalogImport.step1.colState")}
            ariaLabel={t("catalogImport.step1.filterStateAria")}
            value={search.state}
            onValueChange={(nextState) => onSearchChange({ state: nextState })}
            options={stateOptions}
            active={search.state !== "all"}
            className="tb-wide"
          />

          {hasActiveFilters ? (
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
            tiers={["compact", "mobile"]}
            onClick={() => setDrawerOpen(true)}
          />
        </PanelHeader>

        {!snapshotMissing && filteredGroups.length > 0 ? (
          <div className="panel-h tools m-flex">
            <span className="tb-1" title={t("catalogImport.step1.selectAllAria")}>
              <Checkbox
                id="catalog-import-step1-select-all-mobile"
                label={t("catalogImport.step1.selectAllAria")}
                checked={allVisibleSelected}
                disabled={visibleSelectableCount === 0}
                onCheckedChange={() => onToggleAllVisible()}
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
            <SkeletonRows rows={4} />
          ) : previewQuery.isError && !previewQuery.data ? (
            <BlockErrorState
              description={getErrorDisplay(previewQuery.error, locale).description}
              onRetry={() => void previewQuery.refetch()}
            />
          ) : snapshotMissing ? (
            <EmptyState
              variant="inline"
              title={t("catalogImport.snapshotMissingTitle")}
              description={t("catalogImport.snapshotMissingBody", {
                system: selectedSystem?.name ?? selectedSystemCode,
              })}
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
          ) : allGroups.length === 0 ? (
            <EmptyState
              art="empty"
              title={t("catalogImport.step1.emptyTitle")}
              description={t("catalogImport.step1.emptyBody")}
              action={
                <Button
                  variant="secondary"
                  size="sm"
                  busy={isRefreshingSnapshot}
                  busyLabel={t("common.sending")}
                  onClick={onRefreshSnapshot}
                >
                  {t("common.refresh")}
                </Button>
              }
            />
          ) : filteredGroups.length === 0 && hasActiveFilters ? (
            <EmptyState
              art="search"
              title={t("kit.state.searchTitle")}
              description={t("kit.state.searchBody")}
              action={
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => onSearchChange({ q: undefined, state: "all" })}
                >
                  {t("common.resetFilters")}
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
                        <th key={header.id} className={columnClass(header.id)}>
                          {header.isPlaceholder ? null : header.id === "select" ? (
                            <TableCheckbox
                              checked={allVisibleSelected}
                              disabled={visibleSelectableCount === 0}
                              ariaLabel={t("catalogImport.step1.selectAllAria")}
                              onToggle={onToggleAllVisible}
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
                  {groupedByState
                    ? groupedByState.map((group, gIdx) => {
                        const meta = groupMeta(group.state);
                        const groupRowPaths = new Set(group.rows.map((r) => r.path));
                        const rowsForGroup = table
                          .getCoreRowModel()
                          .rows.filter((r) => groupRowPaths.has(r.original.path));
                        return (
                          <Fragment key={group.state}>
                            <tr className="grp-row">
                              <td colSpan={columns.length}>
                                <GroupHeader
                                  title={meta.title}
                                  count={group.rows.length}
                                  note={meta.note}
                                  first={gIdx === 0}
                                />
                              </td>
                            </tr>
                            {rowsForGroup.map(renderRow)}
                          </Fragment>
                        );
                      })
                    : table.getCoreRowModel().rows.map(renderRow)}
                </tbody>
              </table>
            </div>
          )}
        </PanelBody>

        {allGroups.length > 0 && !snapshotMissing ? (
          <PanelFooter
            count={t("catalogImport.step1.selectionCount", {
              selected: selectedSet.size,
              total: selectableCount,
            })}
            note={t(
              showAccessLevels
                ? "catalogImport.step1.accessLevelFooterNote"
                : "catalogImport.step1.footerNote",
            )}
          />
        ) : null}
      </Panel>

      <FiltersDrawer
        open={drawerOpen}
        onOpenChange={setDrawerOpen}
        title={t("common.filters")}
        closeLabel={t("common.close")}
        applyLabel={t("common.showCount", { count: filteredGroups.length })}
        resetLabel={t("common.resetFilters")}
        onReset={resetFilters}
        canReset={hasActiveFilters}
      >
        <SelectField
          id="catalog-import-drawer-system"
          label={t("catalogAdmin.form.system")}
          options={systemOptions}
          value={selectedSystemCode}
          onValueChange={handleSystemChange}
        />
        <SelectField<ImportGroupStateFilter>
          id="catalog-import-drawer-state"
          label={t("catalogImport.step1.colState")}
          options={stateOptions}
          value={search.state}
          onValueChange={(nextState) => onSearchChange({ state: nextState })}
        />
      </FiltersDrawer>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit();
        }}
      >
        <Panel>
          <div className="panel-b btns">
            <Button
              type="submit"
              variant="primary"
              size="md"
              busy={isSubmitting}
              busyLabel={t("common.sending")}
            >
              {t("catalogImport.step1.submit")}
            </Button>
            <Link to="/catalog" search={{ tab: "manage" }} className="btn t m">
              {t("common.cancel")}
            </Link>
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
