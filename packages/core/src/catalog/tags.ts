import { catalogTagsInputSchema, normalizeCatalogTag } from "@dopusk/contract";
import { AppError } from "../errors";

export function normalizeTags(tags: string[], field: "tag" | "tags"): string[] {
  const result = catalogTagsInputSchema.safeParse(tags);
  if (!result.success) {
    throw new AppError("validation", "Validation failed", {
      issues: result.error.issues.map((issue) => ({
        path: [field, ...issue.path].join("."),
        message: issue.message,
      })),
    });
  }
  return [...new Set(result.data.map(normalizeCatalogTag))].sort();
}
