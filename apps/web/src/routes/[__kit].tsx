import {
  formatDate,
  formatDateTime,
  formatNumber,
  formatRelativeTime,
  formatUnitDays,
  formatUtcDate,
  selectPlural,
} from "@dopusk/i18n";
import {
  Avatar,
  Button,
  Checkbox,
  ConfirmDialog,
  CountBadge,
  DateField,
  EmptyState,
  ExternalLinkIcon,
  FilterSelect,
  type FilterSelectGroup,
  FiltersButton,
  FiltersDrawer,
  GroupHeader,
  GroupIcon,
  HomeIcon,
  MiniProgress,
  MoreHorizontalIcon,
  PageHead,
  PageHeadSkeleton,
  Panel,
  PanelBody,
  PanelFooter,
  PanelHeader,
  PillGroup,
  PinIcon,
  ProgressSteps,
  RadioGroup,
  ResourceTile,
  ResourceTiles,
  SearchIcon,
  SelectField,
  StatusBadge,
  Summary,
  type SummaryProps,
  Switch,
  SYSTEM_GLYPHS,
  SystemMark,
  Table,
  type TableColumn,
  type TableGroup,
  Tabs,
  Tag,
  TermBar,
  TextField,
  TwoApprovals,
  useToast,
} from "@dopusk/ui";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { z } from "zod";
import { EntityLink, type EntityLinkViewer, PersonLink } from "../features/links";
import { useI18n } from "../lib/i18n";

const LazyDataLayerShowcase = import.meta.env.DEV
  ? lazy(async () => {
      const mod = await import("../features/kit/DataLayerShowcase");
      return { default: mod.DataLayerShowcase };
    })
  : null;

const kitSearchSchema = z.object({
  tab: z.enum(["all", "long"]).default("all").catch("all"),
  tableMode: z.enum(["rows", "empty", "skeleton"]).default("rows").catch("rows"),
});

export const Route = createFileRoute("/__kit")({
  validateSearch: kitSearchSchema,
  component: KitPage,
});

interface SampleGrantRow {
  id: string;
  system: string;
  mark: number;
  resource: string;
  group: string;
  holder: string;
  holderLogin: string;
  daysLeft: number | null;
  totalDays: number | null;
  expiresAt: string | null;
  status: "active" | "expiring" | "granting" | "revoking";
}

const SAMPLE_DATE = new Date("2026-11-27T12:40:05Z");
const MAX_EXPIRY_DATE = new Date("2027-02-25T00:00:00Z");
const linkViewer: EntityLinkViewer = {
  me: { role: "user", person: { id: 1 } },
  settings: { accessVisibility: "all", requestVisibility: "all" },
};

const SIZE_SAMPLES = [
  {
    label: "kit.sizes.spacing",
    samples: [
      ["--size-4", "w-ui-4 h-ui-4 bg-ink"],
      ["--size-8", "w-ui-8 h-ui-4 bg-ink"],
      ["--size-12", "w-ui-12 h-ui-4 bg-ink"],
      ["--size-16", "w-ui-16 h-ui-4 bg-ink"],
      ["--size-24", "w-ui-24 h-ui-4 bg-ink"],
      ["--size-32", "w-ui-32 h-ui-4 bg-ink"],
      ["--size-48", "w-ui-48 h-ui-4 bg-ink"],
    ],
  },
  {
    label: "kit.sizes.radii",
    samples: [
      ["--radius-xs", "size-ui-32 rounded-xs bg-field"],
      ["--radius-sm", "size-ui-32 rounded-sm bg-field"],
      ["--radius-md", "size-ui-32 rounded-md bg-field"],
      ["--radius-lg", "size-ui-32 rounded-lg bg-field"],
    ],
  },
  {
    label: "kit.sizes.lines",
    samples: [
      ["--line-half", "w-ui-48 h-(--line-half) bg-ink"],
      ["--line-thin", "w-ui-48 h-(--line-thin) bg-ink"],
      ["--line-strong", "w-ui-48 h-(--line-strong) bg-ink"],
    ],
  },
  {
    label: "kit.sizes.icons",
    samples: [
      ["--size-12", "size-ui-12 bg-field rounded-xs"],
      ["--size-16", "size-ui-16 bg-field rounded-xs"],
      ["--size-24", "size-ui-24 bg-field rounded-xs"],
      ["--size-32", "size-ui-32 bg-field rounded-xs"],
    ],
  },
  {
    label: "kit.sizes.widths",
    samples: [
      ["--size-240", "w-(--size-240) h-ui-4 bg-ink"],
      ["--size-320", "w-(--size-320) h-ui-4 bg-ink"],
      ["--size-560", "w-(--size-560) h-ui-4 bg-ink"],
    ],
  },
] as const;

// Neutral 16x16 monochrome PNG data URI for demonstrating favicon state without hitting API
const SAMPLE_FAVICON_DATA_URI =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAH0lEQVQ4T2NkYGD4z0ABYBw1gGE0DBhGw4BhWIQBAE8AAf8B9Y6GAAAAAElFTkSuQmCC";

const SAMPLE_ROWS: readonly SampleGrantRow[] = [
  {
    id: "g1",
    system: "Grafana",
    mark: 0,
    resource: "Grafana Admin",
    group: "grafana-admins",
    holder: "Elena Sokolova",
    holderLogin: "elena.sokolova",
    daysLeft: 9,
    totalDays: 90,
    expiresAt: "2026-12-06",
    status: "expiring",
  },
  {
    id: "g2",
    system: "GitLab",
    mark: 4,
    resource: "Platform Maintainer",
    group: "platform-maintainers",
    holder: "Oleg Kuznetsov",
    holderLogin: "oleg.kuznetsov",
    daysLeft: 21,
    totalDays: 90,
    expiresAt: "2026-12-18",
    status: "active",
  },
  {
    id: "g3",
    system: "Keycloak",
    mark: 9,
    resource: "Release Approver",
    group: "release-approvers",
    holder: "Anna Smirnova",
    holderLogin: "anna.smirnova",
    daysLeft: 45,
    totalDays: 180,
    expiresAt: "2027-01-11",
    status: "granting",
  },
  {
    id: "g4",
    system: "Grafana",
    mark: 0,
    resource: "Dashboard Editor",
    group: "grafana-editors",
    holder: "Dmitry Volkov",
    holderLogin: "dmitry.volkov",
    daysLeft: null,
    totalDays: null,
    expiresAt: null,
    status: "active",
  },
  {
    id: "g5",
    system: "GitLab",
    mark: 4,
    resource: "Backend Developer",
    group: "backend-developers",
    holder: "Kirill Morozov",
    holderLogin: "kirill.morozov",
    daysLeft: null,
    totalDays: null,
    expiresAt: null,
    status: "active",
  },
  {
    id: "g6",
    system: "SonarQube",
    mark: 7,
    resource: "Quality Analyst",
    group: "sonar-analysts",
    holder: "Maria Orlova",
    holderLogin: "maria.orlova",
    daysLeft: null,
    totalDays: null,
    expiresAt: null,
    status: "active",
  },
  {
    id: "g7",
    system: "Keycloak",
    mark: 9,
    resource: "VPN Operator",
    group: "vpn-operators",
    holder: "Timur Akhmetov",
    holderLogin: "timur.akhmetov",
    daysLeft: null,
    totalDays: null,
    expiresAt: null,
    status: "revoking",
  },
  {
    id: "g8",
    system: "GitLab",
    mark: 4,
    resource: "Frontend Developer",
    group: "frontend-developers",
    holder: "Svetlana Lebedeva",
    holderLogin: "svetlana.lebedeva",
    daysLeft: null,
    totalDays: null,
    expiresAt: null,
    status: "active",
  },
];

interface SampleResourceTile {
  id: string;
  name: string;
  host: string;
  href: string;
  group: "apps" | "gitlab";
  glyph: number;
  rolesCount: number;
  expiringDays: number | null;
}

const SAMPLE_TILES: readonly SampleResourceTile[] = [
  {
    id: "grafana",
    name: "Grafana",
    host: "grafana.example.com",
    href: "https://grafana.example.com",
    group: "apps",
    glyph: 7,
    rolesCount: 2,
    expiringDays: 3,
  },
  {
    id: "airflow",
    name: "Airflow",
    host: "airflow.example.com",
    href: "https://airflow.example.com",
    group: "apps",
    glyph: 4,
    rolesCount: 1,
    expiringDays: null,
  },
  {
    id: "kibana-prod",
    name: "Kibana — prod",
    host: "kibana.prod.example.com",
    href: "https://kibana.prod.example.com",
    group: "apps",
    glyph: 6,
    rolesCount: 1,
    expiringDays: null,
  },
  {
    id: "kibana-stage",
    name: "Kibana — stage",
    host: "kibana.stage.example.com",
    href: "https://kibana.stage.example.com",
    group: "apps",
    glyph: 6,
    rolesCount: 1,
    expiringDays: null,
  },
  {
    id: "long-service",
    name: "Observability metrics and tracing portal",
    host: "observability-metrics.example.com/dashboards/overview",
    href: "https://observability-metrics.example.com/dashboards/overview",
    group: "apps",
    glyph: 9,
    rolesCount: 3,
    expiringDays: null,
  },
  {
    id: "gl-api",
    name: "platform/api",
    host: "git.example.com/platform/api",
    href: "https://git.example.com/platform/api",
    group: "gitlab",
    glyph: 3,
    rolesCount: 1,
    expiringDays: 5,
  },
  {
    id: "gl-deploy",
    name: "tools/deploy",
    host: "git.example.com/tools/deploy",
    href: "https://git.example.com/tools/deploy",
    group: "gitlab",
    glyph: 3,
    rolesCount: 1,
    expiringDays: null,
  },
];

function ResourceTilesShowcase() {
  const { t, locale } = useI18n();
  const [tilesMode, setTilesMode] = useState<"tiles" | "skeleton" | "empty">("tiles");
  const [pinnedIds, setPinnedIds] = useState<readonly string[]>(["grafana", "gl-api"]);
  const pinButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const pendingFocusId = useRef<string | null>(null);

  useEffect(() => {
    const id = pendingFocusId.current;
    if (!id) return;
    pendingFocusId.current = null;
    pinButtonRefs.current.get(id)?.focus();
  }, [pinnedIds]);

  const togglePin = (id: string) => {
    pendingFocusId.current = id;
    setPinnedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const renderTile = (tile: SampleResourceTile) => {
    const pinned = pinnedIds.includes(tile.id);
    const expiringDaysText =
      tile.expiringDays !== null ? formatUnitDays(tile.expiringDays, locale) : undefined;
    const rolesLabel =
      tile.rolesCount > 1
        ? selectPlural(tile.rolesCount, locale, {
            one: t("kit.tiles.rolesOne", { count: tile.rolesCount }),
            few: t("kit.tiles.rolesFew", { count: tile.rolesCount }),
            many: t("kit.tiles.rolesOther", { count: tile.rolesCount }),
            other: t("kit.tiles.rolesOther", { count: tile.rolesCount }),
          })
        : undefined;

    return (
      <ResourceTile
        key={tile.id}
        name={tile.name}
        host={tile.host}
        href={tile.href}
        openLabel={t("kit.tiles.openAria", { resource: tile.name })}
        glyph={tile.glyph}
        expiringLabel={expiringDaysText}
        expiringTitle={
          expiringDaysText ? t("kit.tiles.expiringTitle", { days: expiringDaysText }) : undefined
        }
        rolesLabel={rolesLabel}
        pinned={pinned}
        pinLabel={
          pinned
            ? t("kit.tiles.unpinAria", { resource: tile.name })
            : t("kit.tiles.pinAria", { resource: tile.name })
        }
        pinTitle={pinned ? t("kit.tiles.unpinTitle") : t("kit.tiles.pinTitle")}
        onTogglePin={() => togglePin(tile.id)}
        pinButtonRef={(node) => {
          if (node) {
            pinButtonRefs.current.set(tile.id, node);
          } else {
            pinButtonRefs.current.delete(tile.id);
          }
        }}
      />
    );
  };

  const pinnedTiles = SAMPLE_TILES.filter((tile) => pinnedIds.includes(tile.id));
  const appTiles = SAMPLE_TILES.filter(
    (tile) => tile.group === "apps" && !pinnedIds.includes(tile.id),
  );
  const gitlabTiles = SAMPLE_TILES.filter(
    (tile) => tile.group === "gitlab" && !pinnedIds.includes(tile.id),
  );

  const groups = [
    {
      id: "pinned",
      title: t("kit.tiles.grpPinned"),
      note: t("kit.tiles.grpPinnedNote"),
      tiles: pinnedTiles,
    },
    {
      id: "apps",
      title: t("kit.tiles.grpApps"),
      note: t("kit.tiles.grpAppsNote"),
      tiles: appTiles,
    },
    {
      id: "gitlab",
      title: t("kit.tiles.grpGitlab"),
      note: t("kit.tiles.grpGitlabNote"),
      tiles: gitlabTiles,
    },
  ].filter((group) => group.tiles.length > 0);

  return (
    <Panel>
      <PanelHeader
        title={t("kit.section.tiles")}
        subtitle={t("kit.section.tilesSub")}
        actions={
          <div className="acts">
            <Button
              variant={tilesMode === "tiles" ? "secondary" : "tertiary"}
              size="sm"
              onClick={() => setTilesMode("tiles")}
            >
              {t("kit.tiles.toggleTiles")}
            </Button>
            <Button
              variant={tilesMode === "empty" ? "secondary" : "tertiary"}
              size="sm"
              onClick={() => setTilesMode("empty")}
            >
              {t("kit.tiles.toggleEmpty")}
            </Button>
            <Button
              variant={tilesMode === "skeleton" ? "secondary" : "tertiary"}
              size="sm"
              onClick={() => setTilesMode("skeleton")}
            >
              {t("kit.tiles.toggleSkeleton")}
            </Button>
          </div>
        }
      />
      <PanelBody>
        {tilesMode === "tiles" ? (
          groups.map((group, idx) => (
            <div key={group.id}>
              <GroupHeader
                title={group.title}
                count={group.tiles.length}
                note={group.note}
                first={idx === 0}
              />
              <ResourceTiles>{group.tiles.map(renderTile)}</ResourceTiles>
            </div>
          ))
        ) : (
          <ResourceTiles
            loading={tilesMode === "skeleton"}
            skeletonCount={6}
            empty={
              <EmptyState
                art="empty"
                title={t("kit.tiles.emptyTitle")}
                description={t("kit.tiles.emptyBody")}
                action={
                  <Button variant="primary" size="sm">
                    {t("kit.tiles.emptyAction")}
                  </Button>
                }
              />
            }
          />
        )}
      </PanelBody>
      <PanelFooter
        count={
          tilesMode === "skeleton"
            ? t("kit.tiles.footerLoading")
            : t("kit.tiles.footerCount", {
                count: tilesMode === "empty" ? 0 : SAMPLE_TILES.length,
              })
        }
        note={t("kit.tiles.footerNote")}
        actions={
          <div className="row gap-ui-12" aria-hidden="true">
            <HomeIcon size={16} />
            <ExternalLinkIcon size={16} />
            <PinIcon size={16} />
            <PinIcon size={16} filled />
          </div>
        }
      />
    </Panel>
  );
}

interface SampleToolbarItem {
  id: string;
  name: string;
  system: string;
  app?: string;
  tag: "ops" | "prod" | "observability";
  status: "open" | "noOwners";
  owned: boolean;
}

const SAMPLE_TOOLBAR_ITEMS: readonly SampleToolbarItem[] = [
  {
    id: "t1",
    name: "Grafana Viewer",
    system: "keycloak",
    app: "keycloak:grafana",
    tag: "observability",
    status: "open",
    owned: true,
  },
  {
    id: "t2",
    name: "Grafana Editor",
    system: "keycloak",
    app: "keycloak:grafana",
    tag: "observability",
    status: "open",
    owned: false,
  },
  {
    id: "t3",
    name: "Billing Read-Only",
    system: "keycloak",
    app: "keycloak:billing",
    tag: "prod",
    status: "open",
    owned: false,
  },
  {
    id: "t4",
    name: "Platform Maintainer",
    system: "gitlab",
    app: "gitlab:platform",
    tag: "ops",
    status: "open",
    owned: false,
  },
  {
    id: "t5",
    name: "Analytics Reader",
    system: "analytics-db",
    tag: "prod",
    status: "noOwners",
    owned: false,
  },
  {
    id: "t6",
    name: "Office VPN Operator",
    system: "office-vpn",
    tag: "ops",
    status: "open",
    owned: true,
  },
  {
    id: "t7",
    name: "Cluster Viewer",
    system: "k8s",
    tag: "observability",
    status: "noOwners",
    owned: false,
  },
  {
    id: "t8",
    name: "SonarQube Analyst",
    system: "sonarqube",
    tag: "ops",
    status: "open",
    owned: false,
  },
];

function FilterToolbarShowcase() {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [system, setSystem] = useState("keycloak:grafana");
  const [tag, setTag] = useState("all");
  const [status, setStatus] = useState("all");
  const [hideOwned, setHideOwned] = useState(false);
  const [groupBy, setGroupBy] = useState<"app" | "system">("app");
  const [drawerOpen, setDrawerOpen] = useState(false);

  const systemLabel = t("kit.toolbar.system");
  const systemGroups: FilterSelectGroup[] = [
    {
      label: t("kit.toolbar.kindIdentity"),
      options: [
        { value: "keycloak", label: "Keycloak", caption: t("kit.toolbar.allApps") },
        {
          value: "keycloak:billing",
          label: "Billing",
          indented: true,
          title: `${systemLabel}: Keycloak › Billing`,
        },
        {
          value: "keycloak:grafana",
          label: "Grafana",
          indented: true,
          title: `${systemLabel}: Keycloak › Grafana`,
        },
      ],
    },
    {
      label: t("kit.toolbar.kindCode"),
      options: [
        { value: "gitlab", label: "GitLab", caption: t("kit.toolbar.allApps") },
        {
          value: "gitlab:platform",
          label: "Platform",
          indented: true,
          title: `${systemLabel}: GitLab › Platform`,
        },
      ],
    },
    {
      label: t("kit.toolbar.kindDatabase"),
      options: [{ value: "analytics-db", label: "analytics-db", caption: "PostgreSQL" }],
    },
    {
      label: t("kit.toolbar.kindNetwork"),
      options: [{ value: "office-vpn", label: t("kit.toolbar.officeVpn"), caption: "VPN" }],
    },
    {
      label: t("kit.toolbar.kindInfra"),
      options: [{ value: "k8s", label: "Kubernetes" }],
    },
    {
      label: t("kit.toolbar.kindOther"),
      options: [{ value: "sonarqube", label: "SonarQube" }],
    },
  ];

  const drawerSystemOptions = [
    { value: "all", label: t("kit.toolbar.allSystems") },
    { value: "keycloak", label: "Keycloak" },
    { value: "keycloak:billing", label: "Keycloak › Billing" },
    { value: "keycloak:grafana", label: "Keycloak › Grafana" },
    { value: "gitlab", label: "GitLab" },
    { value: "gitlab:platform", label: "GitLab › Platform" },
    { value: "analytics-db", label: "analytics-db (PostgreSQL)" },
    { value: "office-vpn", label: `${t("kit.toolbar.officeVpn")} (VPN)` },
    { value: "k8s", label: "Kubernetes" },
    { value: "sonarqube", label: "SonarQube" },
  ];

  const tagOptions = [
    { value: "all", label: t("common.all") },
    { value: "ops", label: t("kit.toolbar.tagOps") },
    { value: "prod", label: t("kit.toolbar.tagProd") },
    { value: "observability", label: t("kit.toolbar.tagObservability") },
  ];

  const statusOptions = [
    { value: "all", label: t("common.all") },
    { value: "open", label: t("kit.toolbar.statusOpen") },
    { value: "noOwners", label: t("kit.toolbar.statusNoOwners") },
  ];

  const groupOptions = [
    { value: "app" as const, label: t("kit.toolbar.groupApp") },
    { value: "system" as const, label: t("kit.toolbar.groupSystem") },
  ];

  const normalizedQuery = query.trim().toLowerCase();
  const matchedCount = SAMPLE_TOOLBAR_ITEMS.filter((item) => {
    if (normalizedQuery && !item.name.toLowerCase().includes(normalizedQuery)) return false;
    if (system !== "all" && item.system !== system && item.app !== system) return false;
    if (tag !== "all" && item.tag !== tag) return false;
    if (status !== "all" && item.status !== status) return false;
    if (hideOwned && item.owned) return false;
    return true;
  }).length;

  const activeCount =
    (system !== "all" ? 1 : 0) +
    (tag !== "all" ? 1 : 0) +
    (status !== "all" ? 1 : 0) +
    (hideOwned ? 1 : 0);
  const canReset = activeCount > 0 || normalizedQuery.length > 0;

  const resetAll = () => {
    setQuery("");
    setSystem("all");
    setTag("all");
    setStatus("all");
    setHideOwned(false);
  };

  return (
    <Panel>
      <PanelHeader
        title={t("kit.section.filterToolbar")}
        subtitle={t("kit.section.filterToolbarSub")}
      />
      <PanelHeader tools>
        <div className="fld c fld-filter tb-q">
          <SearchIcon size={16} />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label={t("kit.toolbar.searchPlaceholder")}
            placeholder={t("kit.toolbar.searchPlaceholder")}
          />
        </div>
        <FilterSelect
          id="kit-toolbar-system"
          label={systemLabel}
          options={[{ value: "all", label: t("kit.toolbar.allSystems") }]}
          groups={systemGroups}
          value={system}
          onValueChange={setSystem}
          active={system !== "all"}
          renderValue={(opt, val) => (val === "all" ? t("common.all") : (opt?.label ?? val))}
          title={system === "all" ? `${systemLabel}: ${t("common.all")}` : undefined}
          className="tb-1"
        />
        <FilterSelect
          id="kit-toolbar-tags"
          label={t("kit.toolbar.tags")}
          options={tagOptions}
          value={tag}
          onValueChange={setTag}
          active={tag !== "all"}
          className="tb-wide"
        />
        <FilterSelect
          id="kit-toolbar-status"
          label={t("kit.toolbar.status")}
          options={statusOptions}
          value={status}
          onValueChange={setStatus}
          active={status !== "all"}
          className="tb-more"
        />
        <span className="tb-more" title={t("kit.controls.checkboxLabel")}>
          <Checkbox
            id="kit-toolbar-hide-owned"
            label={t("kit.toolbar.hideOwnedShort")}
            checked={hideOwned}
            onCheckedChange={setHideOwned}
          />
        </span>
        <FiltersButton
          label={t("common.filters")}
          activeCount={activeCount}
          tiers={["wide", "compact", "mobile"]}
          onClick={() => setDrawerOpen(true)}
        />
        {canReset ? (
          <Button
            variant="tertiary"
            size="sm"
            className="tb-x"
            aria-label={t("common.resetFilters")}
            onClick={resetAll}
          >
            {t("common.reset")}
          </Button>
        ) : null}
        <span className="sp" />
        <FilterSelect
          id="kit-toolbar-group"
          ariaLabel={t("kit.toolbar.groupBy")}
          icon={<GroupIcon size={16} />}
          options={groupOptions}
          value={groupBy}
          onValueChange={setGroupBy}
          className="tb-wide"
        />
      </PanelHeader>
      <PanelBody pad>
        <p className="sm mu" data-filter-toolbar-summary="">
          {t("kit.toolbar.summary", { count: matchedCount, active: activeCount })}
        </p>
      </PanelBody>
      <FiltersDrawer
        open={drawerOpen}
        onOpenChange={setDrawerOpen}
        title={t("common.filters")}
        closeLabel={t("common.close")}
        applyLabel={t("common.showCount", { count: matchedCount })}
        resetLabel={t("common.resetFilters")}
        onReset={resetAll}
        canReset={canReset}
      >
        <SelectField
          id="kit-drawer-system"
          label={systemLabel}
          options={drawerSystemOptions}
          value={system}
          onValueChange={setSystem}
        />
        <SelectField
          id="kit-drawer-tags"
          label={t("kit.toolbar.tags")}
          options={tagOptions}
          value={tag}
          onValueChange={setTag}
        />
        <SelectField
          id="kit-drawer-status"
          label={t("kit.toolbar.status")}
          options={statusOptions}
          value={status}
          onValueChange={setStatus}
        />
        <Checkbox
          id="kit-drawer-hide-owned"
          label={t("kit.controls.checkboxLabel")}
          checked={hideOwned}
          onCheckedChange={setHideOwned}
        />
        <div className="col gap-ui-4">
          <span className="lab">{t("kit.toolbar.groupBy")}</span>
          <PillGroup
            label={t("kit.toolbar.groupBy")}
            options={groupOptions}
            value={groupBy}
            onValueChange={setGroupBy}
          />
        </div>
      </FiltersDrawer>
    </Panel>
  );
}

function SummaryShowcase() {
  const { t } = useI18n();
  const summaryLabel = t("kit.section.summary");
  const examples: SummaryProps[] = [
    { state: "loading", label: t("common.loadingMore") },
    {
      state: "ready",
      label: t("kit.summary.breakdown"),
      figure: 29,
      unit: t("requests.summaryGrantedUnitOther", { total: 49 }),
      segments: [
        { tone: "now", value: 7, label: t("requests.summarySegNeedsDecision") },
        { tone: "now-o", value: 5, label: t("requests.summarySegPending") },
        { tone: "err", value: 4, label: t("requests.summarySegFailed") },
        { tone: "warn", value: 3, label: t("requests.summarySegRejected") },
        { tone: "neutral", value: 1, label: t("requests.summarySegCancelled") },
        { tone: "ink", value: 29, label: t("requests.summarySegGranted") },
      ],
    },
    {
      state: "ready",
      label: t("kit.summary.note"),
      figure: 9,
      unit: t("kit.summary.unit"),
      note: t("kit.table.footerNote"),
    },
    {
      state: "ready",
      label: t("kit.summary.count"),
      figure: t("common.countPlus", { count: 50 }),
      unit: t("kit.summary.unit"),
    },
    { state: "unavailable", label: t("kit.state.emptyTitle") },
  ];

  return (
    <>
      <Panel>
        <PanelHeader title={summaryLabel} />
        <PanelBody>
          <div className="divide-y divide-line" data-summary-examples="">
            {examples.map((example) => (
              <div key={example.label}>
                <div className="ph-main">
                  <div className="ph-text">
                    <h3 className="h2">{example.label}</h3>
                  </div>
                  <Summary {...example} />
                </div>
              </div>
            ))}
          </div>
        </PanelBody>
      </Panel>
      <PageHeadSkeleton summaryLabel={summaryLabel} crumbs lead who actions tabs />
    </>
  );
}

function KitPage() {
  const { t, locale } = useI18n();
  const linkPerson = {
    id: 2,
    login: t("kit.mono.login"),
    fullName: t("kit.mono.sampleApprover"),
  };
  const { productName } = Route.useRouteContext();
  const search = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const toast = useToast();

  const [justification, setJustification] = useState("");
  const [expiryDate, setExpiryDate] = useState("2027-01-15");
  const [approverRule, setApproverRule] = useState<"ownerOrAdmin" | "ownerOnly" | "ownerThenAdmin">(
    "ownerOrAdmin",
  );
  const [hideOwned, setHideOwned] = useState(false);
  const [showOffboarded, setShowOffboarded] = useState(true);
  const [autoCancel, setAutoCancel] = useState(true);
  const [visibility, setVisibility] = useState<"all" | "owners">("all");
  const [filterPill, setFilterPill] = useState<"all" | "expiring" | "privileged">("all");
  const [destructiveOpen, setDestructiveOpen] = useState(false);
  const [approveOpen, setApproveOpen] = useState(false);
  const [samplePluralCount, setSamplePluralCount] = useState(3);

  if (!import.meta.env.DEV && import.meta.env.MODE !== "demo") {
    return (
      <Panel>
        <EmptyState
          art="notfound"
          title={t("kit.state.notfoundTitle")}
          description={t("kit.state.notfoundBody")}
          action={
            <Link to="/" className="btn s">
              {t("common.back")}
            </Link>
          }
        />
      </Panel>
    );
  }

  const maxDateFormatted = formatUtcDate(MAX_EXPIRY_DATE, locale, "long");

  const tableColumns: TableColumn<SampleGrantRow>[] = [
    {
      key: "resource",
      header: t("kit.table.colAccess"),
      render: (row) => (
        <div className="col">
          <span className="b cut" title={row.resource}>
            {row.resource}
          </span>
          <span className="sm mu mono cut" title={`${row.system} · ${row.group}`}>
            {row.system} · {row.group}
          </span>
        </div>
      ),
    },
    {
      key: "holder",
      header: t("kit.table.colHolder"),
      render: (row) => (
        <div className="row gap-ui-8">
          <Avatar seed={row.holderLogin} size={24} />
          <span className="cut" title={row.holder}>
            {row.holder}
          </span>
        </div>
      ),
    },
    {
      key: "duration",
      header: t("kit.table.colDuration"),
      render: (row) =>
        row.expiresAt && row.daysLeft !== null && row.totalDays !== null ? (
          <TermBar
            dateLabel={formatUtcDate(row.expiresAt, locale, "short")}
            remainingLabel={`${formatUnitDays(row.daysLeft, locale)} ${t("kit.table.remainingDays", { days: formatUnitDays(row.totalDays, locale) })}`}
            ratio={row.daysLeft / row.totalDays}
            tone={row.daysLeft <= 14 ? "warn" : "default"}
          />
        ) : null,
    },
    {
      key: "status",
      header: t("kit.table.colStatus"),
      render: (row) => {
        if (row.status === "expiring") {
          return <StatusBadge label={t("status.active")} tone="warn" shape="clock" />;
        }
        if (row.status === "granting") {
          return <StatusBadge label={t("status.granting")} tone="now" shape="progress" />;
        }
        if (row.status === "revoking") {
          return <StatusBadge label={t("status.revoking")} tone="err" shape="progress" />;
        }
        return <StatusBadge label={t("status.active")} tone="default" shape="check" />;
      },
    },
    {
      key: "actions",
      header: t("kit.table.colActions"),
      align: "right",
      isActions: true,
      render: () => (
        <Button variant="secondary" size="sm">
          {t("common.extend")}
        </Button>
      ),
    },
  ];

  const tableGroups: TableGroup<SampleGrantRow>[] = [
    {
      id: "expiring",
      title: t("kit.table.grpExpiring"),
      note: t("kit.table.grpExpiringNote"),
      rows: SAMPLE_ROWS.filter((r) => r.expiresAt !== null),
    },
    {
      id: "no-expiry",
      title: t("kit.table.grpNoExpiry"),
      note: t("kit.table.grpNoExpiryNote"),
      rows: SAMPLE_ROWS.filter((r) => r.expiresAt === null),
    },
  ];

  const longTags = [
    t("common.reconciliation"),
    t("common.duration"),
    t("common.forSomeoneElse"),
    t("common.alreadyGranted"),
    selectPlural(3, locale, {
      one: t("common.ofItemsOne", { count: 3 }),
      few: t("common.ofItemsFew", { count: 3 }),
      other: t("common.ofItemsOther", { count: 3 }),
    }),
    t("common.sendReminder"),
    t("common.requestProgress"),
    t("common.clearSelection"),
    t("common.awaitingAccount"),
    t("common.snapshotOlder"),
  ];

  const stateIllustrations = [
    {
      name: "empty" as const,
      title: t("kit.state.emptyTitle"),
      body: t("kit.state.emptyBody"),
      action: t("kit.state.emptyAction"),
    },
    {
      name: "search" as const,
      title: t("kit.state.searchTitle"),
      body: t("kit.state.searchBody"),
      action: t("kit.state.searchAction"),
    },
    {
      name: "forbidden" as const,
      title: t("kit.state.forbiddenTitle"),
      body: t("kit.state.forbiddenBody"),
      action: t("kit.state.forbiddenAction"),
    },
    {
      name: "notfound" as const,
      title: t("kit.state.notfoundTitle"),
      body: t("kit.state.notfoundBody"),
      action: t("kit.state.notfoundAction"),
    },
    {
      name: "done" as const,
      title: t("kit.state.doneTitle"),
      body: t("kit.state.doneBody"),
      action: t("kit.state.doneAction"),
    },
    { name: "clear" as const, title: t("kit.state.clearTitle"), body: t("kit.state.clearBody") },
  ];

  return (
    <div className="stack">
      <PageHead
        crumbs={
          <>
            <Link to="/">{t("kit.crumbs.root")}</Link>
            <span aria-hidden="true">/</span>
            <span>{t("kit.crumbs.kit")}</span>
          </>
        }
        title={t("kit.title")}
        lead={t("kit.lead", { name: productName })}
        summary={{
          state: "ready",
          label: t("kit.summary.unit"),
          figure: 9,
          unit: t("kit.summary.unit"),
          segments: [
            { tone: "ink", value: 6, label: t("kit.summary.noExpiry") },
            { tone: "warn", value: 3, label: t("kit.summary.withExpiry") },
          ],
        }}
        tabs={
          <Tabs
            ariaLabel={t("kit.tabs.aria")}
            value={search.tab}
            onValueChange={(nextTab) =>
              void navigate({ search: (prev) => ({ ...prev, tab: nextTab }) })
            }
            items={[
              { value: "all", label: t("kit.tabs.all"), count: 11 },
              { value: "long", label: t("kit.tabs.long"), count: longTags.length },
            ]}
          />
        }
      />

      {search.tab === "long" ? (
        <Panel>
          <PanelHeader title={t("kit.section.long")} subtitle={t("kit.section.longSub")} />
          <PanelBody pad>
            <div className="col gap-ui-16">
              <div className="acts">
                {longTags.map((label) => (
                  <Button key={label} variant="secondary" size="sm">
                    {label}
                  </Button>
                ))}
              </div>
              <div className="acts">
                {longTags.map((label) => (
                  <Tag key={label} tone="now">
                    {label}
                  </Tag>
                ))}
              </div>
            </div>
          </PanelBody>
        </Panel>
      ) : (
        <>
          <SummaryShowcase />

          <FilterToolbarShowcase />

          <Panel>
            <PanelHeader
              title={t("kit.section.typography")}
              subtitle={t("kit.section.typographySub")}
            />
            <PanelBody pad>
              <div className="col gap-ui-12">
                <p className="h1">{t("kit.title")}</p>
                <p className="lead">{t("kit.lead", { name: productName })}</p>
                <p className="h2">{t("kit.section.typography")}</p>
                <p>
                  <span className="nom">
                    №{"\u00a0"}
                    <span className="mono13">{t("kit.mono.requestNumber")}</span>
                  </span>{" "}
                  · <span className="mono">{t("kit.mono.login")}</span> ·{" "}
                  <span className="sm mu">{t("common.dataAsOf", { time: "12:40" })}</span>
                </p>
              </div>
            </PanelBody>
          </Panel>

          <Panel>
            <PanelHeader title={t("kit.section.buttons")} subtitle={t("kit.section.buttonsSub")} />
            <PanelBody pad>
              <div className="col gap-ui-16">
                <div className="acts">
                  <Button variant="primary">{t("kit.btn.primary")}</Button>
                  <Button variant="secondary">{t("kit.btn.secondary")}</Button>
                  <Button variant="tertiary">{t("kit.btn.tertiary")}</Button>
                  <Button variant="danger">{t("kit.btn.danger")}</Button>
                  <Button variant="dangerFilled">{t("kit.btn.dangerFilled")}</Button>
                  <Button variant="secondary" iconOnly aria-label={t("common.moreActions")}>
                    <MoreHorizontalIcon />
                  </Button>
                  <Button variant="secondary" disabled>
                    {t("kit.btn.disabled")}
                  </Button>
                  <Button variant="primary" busy busyLabel={t("kit.btn.busy")}>
                    {t("kit.btn.primary")}
                  </Button>
                </div>
                <div className="acts">
                  <Button variant="primary" size="md">
                    {t("kit.btn.primary")}
                  </Button>
                  <Button variant="primary" size="lg">
                    {t("kit.btn.primary")}
                  </Button>
                </div>
              </div>
            </PanelBody>
          </Panel>

          <div className="cols">
            <Panel>
              <PanelHeader title={t("kit.section.fields")} subtitle={t("kit.section.fieldsSub")} />
              <PanelBody pad>
                <div className="col gap-ui-16">
                  <TextField
                    id="kit-just-ok"
                    label={t("kit.field.justification")}
                    placeholder={t("kit.field.justificationPlaceholder")}
                    hint={t("kit.field.justificationHint")}
                    value={justification}
                    onChange={(e) => setJustification(e.target.value)}
                  />
                  <TextField
                    id="kit-just-err"
                    label={t("kit.field.justification")}
                    value={t("kit.mono.sampleResource")}
                    readOnly
                    error={t("kit.field.justificationError")}
                  />
                  <DateField
                    id="kit-expiry-date"
                    label={t("kit.field.expiryDate")}
                    min="2026-11-30"
                    max="2027-02-25"
                    value={expiryDate}
                    onChange={(e) => setExpiryDate(e.target.value)}
                    hint={t("kit.field.expiryHint", { date: maxDateFormatted })}
                  />
                  <TextField
                    id="kit-readonly"
                    label={t("kit.field.readonly")}
                    value={t("kit.field.readonlyValue")}
                    readOnly
                    hint={t("kit.field.readonlyHint")}
                  />
                  <SelectField
                    id="kit-select-approver"
                    label={t("kit.field.selectLabel")}
                    value={approverRule}
                    onValueChange={setApproverRule}
                    options={[
                      { value: "ownerOrAdmin", label: t("kit.field.selectOptOwnerOrAdmin") },
                      { value: "ownerOnly", label: t("kit.field.selectOptOwnerOnly") },
                      { value: "ownerThenAdmin", label: t("kit.field.selectOptOwnerThenAdmin") },
                    ]}
                  />
                </div>
              </PanelBody>
            </Panel>

            <Panel>
              <PanelHeader title={t("kit.section.controls")} />
              <PanelBody pad>
                <div className="col gap-ui-16">
                  <Checkbox
                    id="kit-cb-1"
                    label={t("kit.controls.checkboxLabel")}
                    checked={hideOwned}
                    onCheckedChange={setHideOwned}
                  />
                  <Checkbox
                    id="kit-cb-2"
                    label={t("kit.controls.checkboxCheckedLabel")}
                    checked={showOffboarded}
                    onCheckedChange={setShowOffboarded}
                  />
                  <Switch
                    id="kit-sw-1"
                    label={t("kit.controls.switchLabel")}
                    checked={autoCancel}
                    onCheckedChange={setAutoCancel}
                  />
                  <RadioGroup
                    label={t("kit.field.selectLabel")}
                    value={visibility}
                    onValueChange={setVisibility}
                    options={[
                      { value: "all", label: t("kit.controls.radioStandard") },
                      { value: "owners", label: t("kit.controls.radioOwners") },
                    ]}
                  />
                  <PillGroup
                    label={t("kit.section.controls")}
                    value={filterPill}
                    onValueChange={setFilterPill}
                    options={[
                      { value: "all", label: t("kit.controls.pillAll") },
                      { value: "expiring", label: t("kit.controls.pillExpiring") },
                      { value: "privileged", label: t("kit.controls.pillPrivileged") },
                    ]}
                  />
                </div>
              </PanelBody>
            </Panel>
          </div>

          <Panel>
            <PanelHeader title={t("kit.section.badges")} />
            <PanelBody pad>
              <div className="col gap-ui-16">
                <div className="acts">
                  <Tag>{t("common.privileged")}</Tag>
                  <Tag tone="now">{t("common.needsYourDecision")}</Tag>
                  <Tag tone="warn">{t("common.snapshotOlder")}</Tag>
                  <Tag tone="err">{t("status.notGranted")}</Tag>
                  <CountBadge count={4} tone="me" />
                  <CountBadge count={2} tone="warn" />
                  <TwoApprovals
                    ariaLabel={t("kit.stepper.twoApprovalsAria")}
                    steps={[{ approved: true, initials: "OK" }, { approved: false }]}
                  />
                </div>
                <div className="acts">
                  <StatusBadge label={t("status.pending")} tone="default" shape="clock" />
                  <StatusBadge label={t("status.awaitsYourDecision")} tone="now" shape="clock" />
                  <StatusBadge label={t("status.approved")} tone="default" shape="check" />
                  <StatusBadge label={t("status.granting")} tone="now" shape="progress" />
                  <StatusBadge label={t("status.granted")} tone="default" shape="check" />
                  <StatusBadge label={t("status.extensionPending")} tone="warn" shape="clock" />
                  <StatusBadge label={t("status.revoking")} tone="warn" shape="progress" />
                  <StatusBadge label={t("status.revoked")} tone="muted" shape="circle" />
                  <StatusBadge label={t("status.rejected")} tone="err" shape="cross" />
                  <StatusBadge label={t("status.cancelled")} tone="muted" shape="cross" />
                  <StatusBadge label={t("status.notGranted")} tone="err" shape="cross" />
                </div>
                <div className="row gap-ui-12">
                  <MiniProgress
                    ariaLabel={t("kit.stepper.stagesSummary")}
                    states={["done", "done", "current", "upcoming"]}
                  />
                  <span className="sm mu">{t("kit.stepper.stagesSummary")}</span>
                </div>
                <ProgressSteps
                  ariaLabel={t("kit.stepper.aria")}
                  steps={[
                    { id: "s1", label: t("kit.stepper.stepSent"), state: "done" },
                    { id: "s2", label: t("kit.stepper.stepApproval"), state: "current" },
                    { id: "s3", label: t("kit.stepper.stepGranting"), state: "upcoming" },
                    { id: "s4", label: t("kit.stepper.stepActive"), state: "upcoming" },
                  ]}
                />
              </div>
            </PanelBody>
          </Panel>

          <Panel>
            <PanelHeader
              title={t("kit.section.table")}
              subtitle={t("kit.section.tableSub")}
              actions={
                <div className="acts">
                  <Button
                    variant={search.tableMode === "rows" ? "secondary" : "tertiary"}
                    size="sm"
                    onClick={() =>
                      void navigate({ search: (prev) => ({ ...prev, tableMode: "rows" }) })
                    }
                  >
                    {t("kit.table.toggleRows")}
                  </Button>
                  <Button
                    variant={search.tableMode === "empty" ? "secondary" : "tertiary"}
                    size="sm"
                    onClick={() =>
                      void navigate({ search: (prev) => ({ ...prev, tableMode: "empty" }) })
                    }
                  >
                    {t("kit.table.toggleEmpty")}
                  </Button>
                  <Button
                    variant={search.tableMode === "skeleton" ? "secondary" : "tertiary"}
                    size="sm"
                    onClick={() =>
                      void navigate({ search: (prev) => ({ ...prev, tableMode: "skeleton" }) })
                    }
                  >
                    {t("kit.table.toggleSkeleton")}
                  </Button>
                </div>
              }
            />
            <PanelBody>
              <Table
                columns={tableColumns}
                rows={search.tableMode === "rows" ? SAMPLE_ROWS : []}
                groups={search.tableMode === "rows" ? tableGroups : undefined}
                getRowKey={(row) => row.id}
                loading={search.tableMode === "skeleton"}
                renderAnchor={(row) => <SystemMark name={row.system} mark={row.mark} size={32} />}
                empty={
                  <EmptyState
                    art="empty"
                    title={t("kit.state.emptyTitle")}
                    description={t("kit.state.emptyBody")}
                    action={
                      <Button variant="primary" size="sm">
                        {t("kit.state.emptyAction")}
                      </Button>
                    }
                  />
                }
              />
            </PanelBody>
            <PanelFooter count={t("kit.table.footerCount")} note={t("kit.table.footerNote")} />
          </Panel>

          <ResourceTilesShowcase />

          <Panel>
            <PanelHeader title={t("kit.section.overlays")} />
            <PanelBody pad>
              <div className="acts">
                <Button variant="danger" onClick={() => setDestructiveOpen(true)}>
                  {t("kit.btn.openConfirm")}
                </Button>
                <Button variant="secondary" onClick={() => setApproveOpen(true)}>
                  {t("kit.btn.openApproveConfirm")}
                </Button>
                <Button
                  variant="secondary"
                  onClick={() =>
                    toast.showSuccess(t("kit.toast.requestSent"), {
                      label: t("common.open"),
                      onClick: () => {},
                    })
                  }
                >
                  {t("kit.btn.showSuccessToast")}
                </Button>
                <Button
                  variant="secondary"
                  onClick={() => toast.showConflict(t("kit.toast.alreadyDecided"))}
                >
                  {t("kit.btn.showConflictToast")}
                </Button>
              </div>
              <ConfirmDialog
                open={destructiveOpen}
                onOpenChange={setDestructiveOpen}
                title={t("kit.dialog.revokeTitle")}
                description={t("kit.dialog.revokeBody")}
                confirmLabel={t("kit.dialog.revokeConfirm")}
                cancelLabel={t("common.keep")}
                intent="destructive"
                onConfirm={() => {
                  setDestructiveOpen(false);
                  toast.showSuccess(t("kit.toast.requestSent"));
                }}
              />
              <ConfirmDialog
                open={approveOpen}
                onOpenChange={setApproveOpen}
                title={t("kit.dialog.adminTitle")}
                description={t("kit.dialog.adminBody")}
                confirmLabel={t("kit.dialog.adminConfirm")}
                cancelLabel={t("common.back")}
                intent="default"
                onConfirm={() => {
                  setApproveOpen(false);
                  toast.showSuccess(t("kit.toast.requestSent"));
                }}
              />
            </PanelBody>
          </Panel>

          <Panel>
            <PanelHeader title={t("kit.section.states")} subtitle={t("kit.section.statesSub")} />
            <PanelBody>
              {stateIllustrations.map((item) => (
                <EmptyState
                  key={item.name}
                  art={item.name}
                  title={item.title}
                  description={item.body}
                  action={
                    item.action ? (
                      <Button variant="secondary" size="sm">
                        {item.action}
                      </Button>
                    ) : undefined
                  }
                />
              ))}
              <EmptyState
                art="empty"
                artSize="s"
                title={t("kit.state.searchTitle")}
                description={t("kit.state.searchBody")}
              />
              <EmptyState
                variant="inline"
                title={t("kit.state.inlineTitle")}
                description={t("kit.state.inlineBody")}
                action={
                  <Button variant="secondary" size="sm">
                    {t("common.resetFilters")}
                  </Button>
                }
              />
            </PanelBody>
          </Panel>

          <div className="cols">
            <Panel>
              <PanelHeader
                title={t("kit.section.avatars")}
                subtitle={t("kit.section.avatarsSub")}
              />
              <PanelBody pad>
                <div className="col gap-ui-16">
                  {(["person", "service", "external"] as const).map((kind) => {
                    const seed =
                      kind === "person"
                        ? t("kit.mono.login")
                        : kind === "service"
                          ? t("kit.mono.serviceLogin")
                          : t("kit.mono.guestLogin");
                    const label =
                      kind === "person"
                        ? t("kit.avatar.person")
                        : kind === "service"
                          ? t("kit.avatar.service")
                          : t("kit.avatar.external");
                    return (
                      <div key={kind} className="row justify-between gap-ui-12 flex-wrap">
                        <span className="sm mu">{label}</span>
                        <div className="row gap-ui-12">
                          <Avatar seed={seed} kind={kind} size={24} />
                          <Avatar seed={seed} kind={kind} size={32} />
                          <Avatar seed={seed} kind={kind} size={40} />
                          <Avatar seed={seed} kind={kind} size={56} />
                        </div>
                      </div>
                    );
                  })}
                </div>
                <div className="row gap-ui-16 flex-wrap">
                  <PersonLink
                    person={linkPerson}
                    viewer={linkViewer}
                    avatarSize={24}
                    variant="who"
                  />
                  <PersonLink
                    person={linkPerson}
                    viewer={{
                      ...linkViewer,
                      settings: { accessVisibility: "admins", requestVisibility: "participants" },
                    }}
                    avatarSize={24}
                    variant="who"
                  />
                </div>
              </PanelBody>
            </Panel>

            <Panel>
              <PanelHeader
                title={t("kit.section.systems")}
                subtitle={t("kit.section.systemsSub")}
              />
              <PanelBody pad>
                <EntityLink
                  target={{ kind: "resource", id: 10 }}
                  label={t("kit.mono.sampleResource")}
                  viewer={linkViewer}
                  variant="inline"
                />
                <div className="col gap-ui-16">
                  <div className="acts">
                    {Array.from({ length: SYSTEM_GLYPHS }, (_, glyph) => (
                      <SystemMark
                        key={glyph}
                        name={t("kit.system.glyphLabel", { index: glyph })}
                        mark={glyph}
                        size={32}
                      />
                    ))}
                  </div>
                  <div className="row gap-ui-12">
                    <SystemMark
                      name={t("kit.mono.sampleSystem")}
                      code="grafana"
                      mark={0}
                      iconAt="2026-11-27T12:00:00Z"
                      iconUrl={SAMPLE_FAVICON_DATA_URI}
                      size={32}
                      label={t("kit.system.withFavicon")}
                    />
                    <span className="sm">{t("kit.system.withFavicon")}</span>
                  </div>
                  <div className="row gap-ui-12">
                    <SystemMark
                      name={t("kit.mono.sampleSystem")}
                      code="broken"
                      mark={5}
                      iconAt="2026-11-27T12:00:00Z"
                      iconUrl="/__nonexistent_icon.png"
                      size={32}
                    />
                    <span className="sm">{t("kit.system.brokenFavicon")}</span>
                  </div>
                </div>
              </PanelBody>
            </Panel>
          </div>

          <Panel>
            <PanelHeader
              title={t("kit.section.intl")}
              subtitle={t("kit.section.intlSub")}
              actions={
                <div className="acts">
                  {[1, 3, 5].map((count) => (
                    <Button
                      key={count}
                      variant={samplePluralCount === count ? "secondary" : "tertiary"}
                      size="sm"
                      onClick={() => setSamplePluralCount(count)}
                    >
                      {String(count)}
                    </Button>
                  ))}
                </div>
              }
            />
            <PanelBody pad>
              <div className="col gap-ui-8">
                <div className="row justify-between gap-ui-16">
                  <span className="mu">{t("kit.intl.shortDate")}</span>
                  <span className="mono">{formatDate(SAMPLE_DATE, locale, "short")}</span>
                </div>
                <div className="row justify-between gap-ui-16">
                  <span className="mu">{t("kit.intl.longDate")}</span>
                  <span>{formatDate(SAMPLE_DATE, locale, "long")}</span>
                </div>
                <div className="row justify-between gap-ui-16">
                  <span className="mu">{t("kit.intl.dateTime")}</span>
                  <span className="mono">
                    {formatDateTime(SAMPLE_DATE, locale, { seconds: true })}
                  </span>
                </div>
                <div className="row justify-between gap-ui-16">
                  <span className="mu">{t("kit.intl.number")}</span>
                  <span className="mono">{formatNumber(12480.5, locale)}</span>
                </div>
                <div className="row justify-between gap-ui-16">
                  <span className="mu">{t("kit.intl.unitDays")}</span>
                  <span>{formatUnitDays(9, locale)}</span>
                </div>
                <div className="row justify-between gap-ui-16">
                  <span className="mu">{t("kit.intl.relative")}</span>
                  <span>{formatRelativeTime(2, "day", locale)}</span>
                </div>
                <div className="row justify-between gap-ui-16">
                  <span className="mu">{t("kit.intl.plural")}</span>
                  <span>
                    {selectPlural(samplePluralCount, locale, {
                      one: t("kit.intl.pluralOne", { count: samplePluralCount }),
                      few: t("kit.intl.pluralFew", { count: samplePluralCount }),
                      many: t("kit.intl.pluralOther", { count: samplePluralCount }),
                      other: t("kit.intl.pluralOther", { count: samplePluralCount }),
                    })}
                  </span>
                </div>
              </div>
            </PanelBody>
          </Panel>

          <Panel>
            <PanelHeader title={t("kit.section.sizes")} />
            <PanelBody pad>
              <dl className="col gap-ui-16 m-0">
                {SIZE_SAMPLES.map(({ label, samples }) => (
                  <div key={label} className="col gap-ui-8">
                    <dt className="b">{t(label)}</dt>
                    <dd className="row flex-wrap gap-ui-16 m-0">
                      {samples.map(([token, sampleClass]) => (
                        <div key={token} className="col gap-ui-4 max-w-full">
                          <span className={`${sampleClass} max-w-full`} aria-hidden="true" />
                          <code className="mono sm">{token}</code>
                        </div>
                      ))}
                    </dd>
                  </div>
                ))}
              </dl>
            </PanelBody>
          </Panel>

          {LazyDataLayerShowcase ? (
            <Suspense fallback={null}>
              <LazyDataLayerShowcase />
            </Suspense>
          ) : null}
        </>
      )}
    </div>
  );
}
