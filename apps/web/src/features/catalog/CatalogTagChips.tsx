import type { CatalogTagsResponse } from "@dopusk/contract";
import { Checkbox, CheckIcon, ChevronDownIcon, PopoverMenu, Tag, XIcon } from "@dopusk/ui";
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
  className,
}: CatalogTagSelection & { options?: CatalogTagsResponse["items"]; className?: string }) {
  const { t } = useI18n();
  const choices = catalogTagChoices(options, selected, t);
  if (!choices.length) return null;

  const label = t("catalog.tags.label");
  return (
    <PopoverMenu
      align="start"
      // The trigger shows a count; a screen reader hears which tags are selected.
      triggerLabel={selected.length ? `${label}: ${selected.join(", ")}` : undefined}
      triggerClassName={["fld c fsel", selected.length ? "on" : "", className ?? ""]
        .filter(Boolean)
        .join(" ")}
      trigger={
        <>
          <span className="fsel-t" title={selected.join(", ") || undefined}>
            <span className="fsel-l">{label}</span>
            <span className="fsel-v">
              {selected.length ? `· ${selected.length}` : t("common.all")}
            </span>
          </span>
          <span className="fsel-i">
            <ChevronDownIcon />
          </span>
        </>
      }
      items={choices.map((choice) => ({
        id: choice.tag,
        label: choice.label,
        icon: selected.includes(choice.tag) ? <CheckIcon /> : undefined,
        disabled: !canSelectCatalogTag(selected, choice.tag),
        onSelect: () => onToggle(choice.tag),
      }))}
    />
  );
}

// The same choices as labelled checkboxes, for the filters drawer.
export function CatalogTagFieldset({
  idPrefix,
  options,
  selected,
  onToggle,
}: CatalogTagSelection & { idPrefix: string; options?: CatalogTagsResponse["items"] }) {
  const { t } = useI18n();
  const choices = catalogTagChoices(options, selected, t);
  if (!choices.length) return null;

  return (
    <fieldset className="col m-0 min-w-0 gap-ui-8 border-0 p-0">
      <legend className="lab">{t("catalog.tags.label")}</legend>
      {choices.map(({ tag, label }) => (
        <Checkbox
          key={tag}
          id={`${idPrefix}-${tag}`}
          label={label}
          checked={selected.includes(tag)}
          disabled={!canSelectCatalogTag(selected, tag)}
          onCheckedChange={() => onToggle(tag)}
        />
      ))}
    </fieldset>
  );
}

// A selected tag missing from the options of the chosen system stays listed, so it can be cleared.
function catalogTagChoices(
  options: CatalogTagsResponse["items"] | undefined,
  selected: readonly string[],
  t: ReturnType<typeof useI18n>["t"],
) {
  const listed = new Set(options?.map((option) => option.tag));
  return [
    ...(options ?? []).map(({ tag, count }) => ({
      tag,
      label: t("catalog.tags.option", { tag, count }),
    })),
    ...selected.filter((tag) => !listed.has(tag)).map((tag) => ({ tag, label: tag })),
  ];
}
