import { githubExternalRefSchema } from "@dopusk/connector-github/schema";
import type { TranslationKey } from "@dopusk/i18n";

interface GitHubCatalogValues {
  externalObject: string;
  githubLevel: string;
  githubMaxLevel: string;
}

export function githubExternalRef(values: GitHubCatalogValues) {
  return {
    object: values.externalObject,
    level: values.githubLevel,
    maxLevel: values.githubMaxLevel || undefined,
  };
}

const refIssues: Record<string, [keyof GitHubCatalogValues, TranslationKey]> = {
  object: ["externalObject", "github.catalog.objectError"],
  level: ["githubLevel", "github.catalog.levelError"],
  maxLevel: ["githubMaxLevel", "github.catalog.maxLevelError"],
};

export function githubCatalogIssues(values: GitHubCatalogValues) {
  const parsed = githubExternalRefSchema.safeParse(githubExternalRef(values));
  return parsed.success
    ? []
    : parsed.error.issues.flatMap(({ path }) => {
        const issue = typeof path[0] === "string" ? refIssues[path[0]] : undefined;
        return issue ? [issue] : [];
      });
}
