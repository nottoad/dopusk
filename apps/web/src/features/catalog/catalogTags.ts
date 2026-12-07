import { catalogTagsInputSchema, normalizeCatalogTag } from "@dopusk/contract";
import { z } from "zod";

export function canonicalCatalogTags(tags: string[]): string[] {
  return [...new Set(tags.map(normalizeCatalogTag))].sort();
}

export const catalogTagSearchSchema = z
  .preprocess((value) => {
    if (value === undefined) return undefined;
    return (Array.isArray(value) ? value : [value]).map((tag) =>
      tag === null || typeof tag === "number" || typeof tag === "boolean" ? String(tag) : tag,
    );
  }, catalogTagsInputSchema.optional())
  .transform((tags) => catalogTagSearchValue(canonicalCatalogTags(tags ?? [])))
  .catch(undefined);

function catalogTagSearchValue(tags: string[]) {
  if (!tags.length) return undefined;
  return tags.length === 1 ? tags[0] : tags;
}

export function selectedCatalogTags(tag: string | string[] | undefined): string[] {
  return typeof tag === "string" ? [tag] : (tag ?? []);
}

export function canSelectCatalogTag(selected: readonly string[], tag: string) {
  return selected.includes(tag) || catalogTagsInputSchema.safeParse([...selected, tag]).success;
}

export function toggleCatalogTag(selected: readonly string[], tag: string) {
  const next = selected.includes(tag)
    ? selected.filter((item) => item !== tag)
    : canonicalCatalogTags([...selected, tag]);
  return catalogTagSearchValue(next);
}
