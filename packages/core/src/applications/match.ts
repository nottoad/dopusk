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

// An imported group belongs to an application when its name and its own path segment agree on
// the slug or the name of exactly one known application, or agree on the application part of an
// `<application>-<role>` name with a role from the dictionary, or when the parent segment of its
// path is that slug or name.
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
  // One application resolves the level, none leaves it open and more than one is ambiguous.
  const matches = (...keys: ReadonlyArray<string | undefined>): string | null | undefined => {
    const ids = new Set(keys.map(unique).filter((id): id is string => id !== null));
    const [only] = ids;
    return ids.size === 1 ? only : ids.size > 1 ? null : undefined;
  };

  const segments = path.split("/").filter((segment) => segment !== "");
  const leaf = segments.at(-1);
  const parent = segments.at(-2);
  const exact = matches(
    normalizeNaming(name),
    leaf === undefined ? undefined : normalizeNaming(leaf),
  );
  if (exact !== undefined) return exact;
  const template = matches(applicationPart(leaf), applicationPart(name));
  if (template !== undefined) return template;
  return unique(parent === undefined ? undefined : normalizeNaming(parent));
}
