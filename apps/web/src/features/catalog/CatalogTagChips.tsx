import type { CatalogTagsResponse } from "@dopusk/contract";
import { CheckIcon, PopoverMenu, Tag, XIcon } from "@dopusk/ui";
import { useI18n } from "../../lib/i18n";
import { canSelectCatalogTag } from "./catalogTags";

interface CatalogTagSelection {
  selected: readonly string[];
  onToggle: (tag: string) => void;
}

export function CatalogRowTags({
  tags,
  selected,
  onToggle,
}: CatalogTagSelection & { tags: string[] }) {
  const { t } = useI18n();
  if (!tags.length) return null;

  return (
    <div className="catalog-tags">
      {tags.slice(0, 3).map((tag) => (
        <button
          key={tag}
          type="button"
          className="tag catalog-tag-action"
          title={tag}
          aria-pressed={selected.includes(tag)}
          disabled={!canSelectCatalogTag(selected, tag)}
          onClick={() => onToggle(tag)}
        >
          <span className="cut">{tag}</span>
        </button>
      ))}
      {tags.length > 3 ? (
        <Tag>
          <span title={tags.join(", ")}>{t("catalog.tags.more", { count: tags.length - 3 })}</span>
        </Tag>
      ) : null}
    </div>
  );
}

export function RemovableCatalogTags({
  tags,
  onRemove,
}: {
  tags: readonly string[];
  onRemove: (tag: string) => void;
}) {
  const { t } = useI18n();
  if (!tags.length) return null;

  return (
    <div className="catalog-tags">
      {tags.map((tag) => (
        <button
          key={tag}
          type="button"
          className="tag catalog-tag-action"
          aria-label={t("catalog.tags.remove", { tag })}
          title={tag}
          onClick={() => onRemove(tag)}
        >
          <span className="cut">{tag}</span>
          <XIcon />
        </button>
      ))}
    </div>
  );
}

export function CatalogTagFilter({
  options,
  selected,
  onToggle,
}: CatalogTagSelection & { options?: CatalogTagsResponse["items"] }) {
  const { t } = useI18n();
  if (!options?.length && !selected.length) return null;

  return (
    <div className="catalog-tags">
      {options?.length ? (
        <PopoverMenu
          align="start"
          triggerClassName="btn s c"
          trigger={t("catalog.tags.filter")}
          items={options.map(({ tag, count }) => ({
            id: tag,
            label: t("catalog.tags.option", { tag, count }),
            icon: selected.includes(tag) ? <CheckIcon /> : undefined,
            disabled: !canSelectCatalogTag(selected, tag),
            onSelect: () => onToggle(tag),
          }))}
        />
      ) : null}
      <RemovableCatalogTags tags={selected} onRemove={onToggle} />
    </div>
  );
}
