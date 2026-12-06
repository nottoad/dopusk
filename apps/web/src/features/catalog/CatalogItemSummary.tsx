import { Tag } from "@dopusk/ui";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { CatalogRowTags } from "./CatalogTagChips";
import type { CatalogGroupableItem } from "./grouping";

export type CatalogRowHeader = "app" | "system" | "none";

export interface CatalogItemSummaryItem extends CatalogGroupableItem {
  id: number;
  description?: string;
  tags: string[];
}

export interface CatalogItemSummaryProps {
  item: CatalogItemSummaryItem;
  header: CatalogRowHeader;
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

export function showCatalogCode(
  item: CatalogGroupableItem & { description?: string },
  header: CatalogRowHeader,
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
  ]);
  return !codeWords.every((word) => seen.has(word));
}

export function showCatalogSystem(header: CatalogRowHeader): boolean {
  return header !== "system";
}

export function CatalogItemSummary({
  item,
  header,
  selectedTags,
  onToggleTag,
  badges,
  children,
  className = "col min-w-0 gap-ui-4",
  subtitleClassName = "sm mu mono cut",
}: CatalogItemSummaryProps) {
  const role = item.nameParts?.role?.trim();
  const showRole = Boolean(role && role.toLowerCase() !== item.name.trim().toLowerCase());
  const subtitleParts: string[] = [];
  if (showCatalogSystem(header)) {
    subtitleParts.push(item.system.name);
  }
  if (showCatalogCode(item, header)) {
    subtitleParts.push(item.code);
  }
  const subtitle = subtitleParts.join(" · ");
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
      {subtitle ? <span className={subtitleClassName}>{subtitle}</span> : null}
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
