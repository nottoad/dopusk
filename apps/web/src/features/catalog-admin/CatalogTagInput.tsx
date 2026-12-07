import { catalogTagsInputSchema } from "@dopusk/contract";
import { TextField } from "@dopusk/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { z } from "zod";
import { useI18n } from "../../lib/i18n";
import { adminCatalogTagsQueryOptions } from "../../services";
import { RemovableCatalogTags } from "../catalog/CatalogTagChips";
import { canonicalCatalogTags } from "../catalog/catalogTags";

export interface CatalogTagDraft {
  items: string[];
  input: string;
}

export function collectCatalogTags({ items, input }: CatalogTagDraft): string[] {
  return canonicalCatalogTags([...items, ...input.split(",").filter((tag) => tag.trim())]);
}

export const catalogTagDraftSchema = z
  .object({ items: z.array(z.string()), input: z.string() })
  .transform(collectCatalogTags)
  .pipe(catalogTagsInputSchema);

export function catalogTagErrorText(code: string, t: ReturnType<typeof useI18n>["t"]): string {
  return code === "too_many_catalog_tags"
    ? t("reason.auth.too_many_catalog_tags")
    : t("reason.auth.invalid_catalog_tag");
}

export function changedCatalogTags(value: CatalogTagDraft, previous: string[]) {
  const tags = collectCatalogTags(value);
  return tags.join(",") === previous.join(",") ? undefined : tags;
}

interface CatalogTagInputProps {
  id: string;
  value: CatalogTagDraft;
  error?: string;
  onChange: (value: CatalogTagDraft) => void;
  onBlur: () => void;
}

export function CatalogTagInput({ id, value, error, onChange, onBlur }: CatalogTagInputProps) {
  const { t } = useI18n();
  const tagsQuery = useQuery(adminCatalogTagsQueryOptions({}));
  const [invalidDraft, setInvalidDraft] = useState<CatalogTagDraft>();
  const localError =
    invalidDraft === value
      ? catalogTagDraftSchema.safeParse(value).error?.issues[0]?.message
      : null;
  const suggestions = (tagsQuery.data?.items ?? []).filter(({ tag }) => !value.items.includes(tag));
  const listId = `${id}-suggestions`;

  const commitTags = (draft: CatalogTagDraft) => {
    const parsed = catalogTagDraftSchema.safeParse(draft);
    if (parsed.success) {
      onChange({ items: parsed.data, input: "" });
    } else {
      setInvalidDraft(draft);
      onChange(draft);
    }
  };

  return (
    <div className="col gap-ui-4">
      <TextField
        id={id}
        label={t("catalog.tags.label")}
        hint={t("catalogAdmin.form.tagsHint")}
        error={localError ? catalogTagErrorText(localError, t) : error}
        value={value.input}
        list={suggestions.length ? listId : undefined}
        autoComplete="off"
        onChange={(event) => {
          const draft = { ...value, input: event.target.value };
          if (draft.input.endsWith(",")) commitTags(draft);
          else onChange(draft);
        }}
        onBlur={onBlur}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || !value.input.trim()) return;
          if (event.key === "Enter" || event.key === ",") {
            event.preventDefault();
            commitTags(value);
          }
        }}
      />
      {suggestions.length ? (
        <datalist id={listId}>
          {suggestions.map(({ tag }) => (
            <option key={tag} value={tag} />
          ))}
        </datalist>
      ) : null}
      <RemovableCatalogTags
        tags={value.items}
        onRemove={(tag) =>
          onChange({ ...value, items: value.items.filter((item) => item !== tag) })
        }
      />
    </div>
  );
}
