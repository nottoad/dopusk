import { type CatalogTagsResponse, normalizeCatalogTag } from "@dopusk/contract";
import { HttpResponse } from "msw";
import type { ZodError } from "zod";

export function tagCounts(items: readonly { tags: string[] }[]): CatalogTagsResponse {
  const counts = new Map<string, number>();
  for (const item of items) {
    for (const tag of item.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  }
  return {
    items: [...counts]
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag)),
  };
}

export function readTagFilter(search: URLSearchParams): string[] {
  return search.getAll("tag").map(normalizeCatalogTag);
}

export function tagValidationError(error: ZodError, field: "tag" | "tags") {
  return HttpResponse.json(
    {
      code: "validation",
      message: "Validation failed",
      details: {
        issues: error.issues.map((issue) => ({
          path: [field, ...issue.path].join("."),
          message: issue.message,
        })),
      },
    },
    { status: 422 },
  );
}
