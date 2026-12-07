import type { ConnectorSchema } from "@dopusk/connector-kit";
import {
  compileNamingPattern,
  type HierarchyGroup,
  type HierarchyGroupKey,
  type HierarchyPair,
  type HierarchyPreviewPosition,
  matchNamingPattern,
} from "@dopusk/contract";
import { externalObject } from "./external-ref";

type CatalogPosition = { id: string; code: string; name: string; external_ref: unknown };
type RankedPosition = Extract<HierarchyPreviewPosition, { match: unknown }>;

export function inferNamingHierarchy(
  entitlements: readonly CatalogPosition[],
  connector: ConnectorSchema | undefined,
  patterns: readonly string[],
  levels: readonly (readonly string[])[],
): {
  positions: HierarchyPreviewPosition[];
  groups: HierarchyGroup[];
  pairs: Map<string, HierarchyPair>;
} {
  const compiled = patterns.flatMap((pattern, index) => {
    const result = compileNamingPattern(pattern);
    return "segments" in result ? [{ segments: result.segments, index }] : [];
  });
  const ranks = new Map(
    levels.flatMap((words, index) => words.map((word) => [word, index + 1] as const)),
  );
  const positions: HierarchyPreviewPosition[] = [];
  const grouped = new Map<string, { key: HierarchyGroupKey; positions: RankedPosition[] }>();

  for (const { id, code, name, external_ref } of entitlements) {
    const position = { id: Number(id), code, name };
    const object = externalObject(external_ref);
    if (object !== null && connector?.levels?.(object) != null) {
      positions.push({ ...position, skip: "has_levels" });
      continue;
    }
    const path = object === null ? null : connector?.namingPath?.(object);
    if (path == null) {
      positions.push({ ...position, skip: "no_naming" });
      continue;
    }

    let recognized = false;
    for (const { segments, index } of compiled) {
      const parts = matchNamingPattern(segments, path);
      if (!parts) continue;

      recognized = true;
      const { context, role, ...nameParts } = parts;
      const rank =
        ranks.get(role) ?? (role.endsWith("s") ? ranks.get(role.slice(0, -1)) : undefined);
      if (rank === undefined) {
        positions.push({ ...position, skip: "unknown_role" });
        break;
      }

      const match = { ...nameParts, role, rank, pattern: index };
      const matched = { ...position, match };
      positions.push(matched);
      const key = { pattern: index, context, ...nameParts };
      const encoded = JSON.stringify([index, context, key.app, key.env, key.team]);
      const group = grouped.get(encoded);
      if (group) {
        group.positions.push(matched);
      } else {
        grouped.set(encoded, { key, positions: [matched] });
      }
      break;
    }
    if (!recognized) {
      positions.push({ ...position, skip: "no_match" });
    }
  }

  const groups: HierarchyGroup[] = [];
  const pairs = new Map<string, HierarchyPair>();
  for (const { key, positions: ranked } of grouped.values()) {
    ranked.sort((a, b) => b.match.rank - a.match.rank || a.id - b.id);
    groups.push({ key, positions: ranked.map(({ id }) => id) });
    let lowerStart = 0;
    for (const covering of ranked) {
      while ((ranked[lowerStart]?.match.rank ?? 0) >= covering.match.rank) {
        lowerStart++;
      }
      for (let index = lowerStart; index < ranked.length; index++) {
        const covered = ranked[index];
        if (covered) {
          pairs.set(`${covering.id}:${covered.id}`, {
            entitlementId: covering.id,
            coveredId: covered.id,
          });
        }
      }
    }
  }
  return { positions, groups, pairs };
}
