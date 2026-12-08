import type { CatalogLocation, CatalogLocationKind } from "@dopusk/contract";
import type { TranslationKey } from "@dopusk/i18n";
import { Tag } from "@dopusk/ui";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { useI18n } from "../../lib/i18n";
import { CatalogRowTags } from "./CatalogTagChips";
import type { CatalogGroupableItem } from "./grouping";

export type CatalogRowHeader = "app" | "system" | "none";

type LocationKindLabelKey =
  | "catalog.locationKind.group"
  | "catalog.locationKind.project"
  | "catalog.locationKind.team"
  | "catalog.locationKind.repo"
  | "catalog.locationKind.role"
  | "catalog.locationKind.database";

const LOCATION_KIND_KEY: Partial<Record<CatalogLocationKind, LocationKindLabelKey>> = {
  group: "catalog.locationKind.group",
  project: "catalog.locationKind.project",
  team: "catalog.locationKind.team",
  repo: "catalog.locationKind.repo",
  role: "catalog.locationKind.role",
  database: "catalog.locationKind.database",
};

export function formatCatalogLocation(
  location: CatalogLocation | undefined,
  t: (key: TranslationKey) => string,
): string | undefined {
  const path = location?.path.trim();
  if (!path) return undefined;
  const kindKey = location?.kind ? LOCATION_KIND_KEY[location.kind] : undefined;
  return kindKey ? `${t(kindKey)} · ${path}` : path;
}

interface CatalogItemSummaryItem extends CatalogGroupableItem {
  id: number;
  description?: string;
  tags: string[];
  location?: CatalogLocation;
}

export interface CatalogItemSummaryProps {
  item: CatalogItemSummaryItem;
  header: CatalogRowHeader;
  // The application named by the group header of this row; the row does not repeat it.
  groupApplicationId?: string;
  selectedTags: readonly string[];
  onToggleTag: (tag: string) => void;
  badges?: ReactNode;
  children?: ReactNode;
  className?: string;
  subtitleClassName?: string;
}

const WORD_SPLIT_RE = /[^\p{L}\p{N}]+/u;

function words(value: string): string[] {
  return value.toLowerCase().split(WORD_SPLIT_RE).filter(Boolean);
}

function showCatalogCode(
  item: CatalogGroupableItem & { description?: string },
  header: CatalogRowHeader,
  headerApplication?: string,
): boolean {
  const name = item.name.trim();
  const parts = item.nameParts;
  if (name && name !== item.code && item.description?.trim() && parts?.role) {
    return false;
  }
  const codeWords = words(item.code);
  if (codeWords.length === 0) return false;
  const seen = new Set([
    ...words(name),
    ...words(parts?.role ?? ""),
    ...(header === "app" && parts
      ? [parts.app, parts.env ?? "", parts.team ?? ""].flatMap(words)
      : []),
    ...(headerApplication ? words(headerApplication) : []),
  ]);
  return !codeWords.every((word) => seen.has(word));
}

function showCatalogSystem(header: CatalogRowHeader): boolean {
  return header !== "system";
}

export function CatalogItemSummary({
  item,
  header,
  groupApplicationId,
  selectedTags,
  onToggleTag,
  badges,
  children,
  className = "col min-w-0 gap-ui-4",
  subtitleClassName = "sm mu mono cut",
}: CatalogItemSummaryProps) {
  const { t } = useI18n();
  const role = item.nameParts?.role?.trim();
  const showRole = Boolean(role && role.toLowerCase() !== item.name.trim().toLowerCase());
  const locationText = formatCatalogLocation(item.location, t);
  const subtitleParts: string[] = [];
  if (showCatalogSystem(header)) {
    subtitleParts.push(item.system.name);
  }
  // Under its own application header the row leaves the application out.
  const underApplication =
    groupApplicationId !== undefined && groupApplicationId === item.application?.id;
  if (item.application && !underApplication) {
    subtitleParts.push(item.application.name);
  }
  if (locationText) {
    subtitleParts.push(locationText);
  } else if (
    showCatalogCode(
      item,
      underApplication ? "app" : header,
      underApplication ? item.application?.name : undefined,
    )
  ) {
    subtitleParts.push(item.code);
  }
  const subtitle = subtitleParts.join(" · ");
  const subtitleTitle =
    locationText && item.code !== locationText && item.code !== subtitle
      ? `${subtitle} · ${item.code}`
      : subtitle;
  const description = item.description?.trim();

  return (
    <div className={className}>
      <div className="row flex-wrap gap-2">
        <Link to="/catalog/$id" params={{ id: String(item.id) }} className="b cut row-link">
          {item.name}
        </Link>
        {showRole && role ? (
          <Tag>
            <span className="mono" title={role}>
              {role}
            </span>
          </Tag>
        ) : null}
        {badges}
      </div>
      {subtitle ? (
        <span className={subtitleClassName} title={subtitleTitle}>
          {subtitle}
        </span>
      ) : null}
      {description ? (
        <span className="sm mu cut" title={description}>
          {description}
        </span>
      ) : null}
      <CatalogRowTags tags={item.tags} selected={selectedTags} onToggle={onToggleTag} />
      {children}
    </div>
  );
}
