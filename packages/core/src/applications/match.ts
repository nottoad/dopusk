import {
  compileNamingPattern,
  DEFAULT_ROLE_LEVELS,
  matchNamingPattern,
  normalizeNaming,
} from "@dopusk/contract";

export interface ImportApplicationCandidate {
  id: string;
  slug: string;
  name: string;
}

export interface ImportApplicationInput {
  name: string;
  path: string;
  existingApplications: readonly ImportApplicationCandidate[];
}

type NamingSegments = Extract<
  ReturnType<typeof compileNamingPattern>,
  { segments: unknown }
>["segments"];

const ROLE_WORDS = new Set(DEFAULT_ROLE_LEVELS.flat());
const ROLE_TEMPLATES: readonly NamingSegments[] = [
  "{app}-{role}",
  "{app}_{role}",
  "{app}:{role}",
].map((pattern) => {
  const result = compileNamingPattern(pattern);
  if (!("segments" in result)) {
    throw new Error(`Unsupported naming pattern "${pattern}"`);
  }
  return result.segments;
});

// Same rule as the name-based hierarchy: a plural counts as its singular.
function isRole(role: string): boolean {
  return ROLE_WORDS.has(role) || (role.endsWith("s") && ROLE_WORDS.has(role.slice(0, -1)));
}

function applicationPart(value: string | undefined): string | undefined {
  for (const segments of ROLE_TEMPLATES) {
    const parts = value === undefined ? null : matchNamingPattern(segments, value);
    if (parts && isRole(parts.role)) return parts.app;
  }
  return undefined;
}

// An imported group belongs to an application when its name or own path segment, the
// application part of an `<application>-<role>` name with a role from the dictionary, or the
// parent segment of its path is the slug or the name of exactly one known application.
export function resolveImportApplication({
  name,
  path,
  existingApplications,
}: ImportApplicationInput): string | null {
  const known = new Map<string, Set<string>>();
  for (const application of existingApplications) {
    for (const key of [application.slug, application.name]) {
      const normalized = normalizeNaming(key);
      const ids = known.get(normalized) ?? new Set<string>();
      ids.add(application.id);
      known.set(normalized, ids);
    }
  }
  const unique = (key: string | undefined): string | null => {
    const ids = key === undefined ? undefined : known.get(key);
    return ids?.size === 1 ? ([...ids][0] ?? null) : null;
  };

  const segments = path.split("/").filter((segment) => segment !== "");
  const leaf = segments.at(-1);
  const parent = segments.at(-2);
  for (const key of [name, leaf]) {
    const found = unique(key === undefined ? undefined : normalizeNaming(key));
    if (found !== null) return found;
  }
  for (const value of [leaf, name]) {
    const found = unique(applicationPart(value));
    if (found !== null) return found;
  }
  return unique(parent === undefined ? undefined : normalizeNaming(parent));
}
