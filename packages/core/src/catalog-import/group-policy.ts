export function forbiddenGroupNames(
  connection: Readonly<Record<string, unknown>> | undefined,
): Set<string> {
  const values = connection?.forbiddenGroups;
  return new Set(
    (Array.isArray(values) ? values : [])
      .filter((name): name is string => typeof name === "string")
      .map(normalizeGroupName),
  );
}

function normalizeGroupName(name: string): string {
  return name
    .trim()
    .replace(/^group:/, "")
    .toLowerCase();
}

export function isForbiddenGroup(
  forbidden: ReadonlySet<string>,
  object: string,
  attrs: unknown,
): boolean {
  if (forbidden.size === 0) return false;
  const aliases =
    typeof attrs === "object" && attrs !== null && "aliases" in attrs ? attrs.aliases : undefined;
  return (
    forbidden.has(normalizeGroupName(object)) ||
    (Array.isArray(aliases) &&
      aliases.some(
        (alias) => typeof alias === "string" && forbidden.has(normalizeGroupName(alias)),
      ))
  );
}
