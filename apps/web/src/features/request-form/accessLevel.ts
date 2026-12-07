import { type CatalogItem, gitlabImportAccessLevelSchema } from "@dopusk/contract";
import type { useI18n } from "../../lib/i18n";

export function accessLevelLabel(level: string, t: ReturnType<typeof useI18n>["t"]): string {
  const known = gitlabImportAccessLevelSchema.safeParse(level.toLowerCase());
  return known.success ? t(`catalogImport.accessLevel.${known.data}`) : level;
}

export function allowedRequestLevels(item: CatalogItem): readonly string[] | undefined {
  const inherited = item.covered?.level;
  const levels = item.levels;
  if (!inherited || !levels) return levels;
  const gitlabLevels: readonly string[] = gitlabImportAccessLevelSchema.options;
  const inheritedRank = gitlabLevels.indexOf(inherited);
  if (inheritedRank < 0) return levels;
  return levels.filter((level) => gitlabLevels.indexOf(level) >= inheritedRank);
}

export function resolveRequestLevel(
  item: CatalogItem | undefined,
  selected?: string,
): string | undefined {
  if (!item) return selected;
  const preferred = selected ?? item.defaultLevel;
  const allowed = allowedRequestLevels(item);
  if (!preferred || !allowed || allowed.includes(preferred)) return preferred;
  return item.levels?.includes(preferred) ? allowed[0] : preferred;
}
