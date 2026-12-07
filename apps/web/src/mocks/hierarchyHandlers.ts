import {
  compileNamingPattern,
  DEFAULT_ROLE_LEVELS,
  type HierarchyGroup,
  type HierarchyPair,
  type HierarchyPatch,
  type HierarchyPreviewPosition,
  type HierarchyPreviewResponse,
  type HierarchyResponse,
  matchNamingPattern,
  NAMING_PATTERN_PRESETS,
  updateHierarchyBodySchema,
  validatedHierarchyPatchSchema,
} from "@dopusk/contract";
import { createAdminSettingsResponse, createErrorEnvelope } from "@dopusk/contract/testing";
import { HttpResponse, http } from "msw";
import { getMockScenario } from "./controller";

const route = "*/api/admin/hierarchy";
const items = [
  "reports-admin",
  "reports-editor",
  "reports-viewer",
  "reports-oncall",
  "archives",
].map((name, index) => ({ id: index + 1, code: name, name }));
let settings: HierarchyResponse = {
  levels: DEFAULT_ROLE_LEVELS.map((words) => [...words]),
  systems: createAdminSettingsResponse().config.systems.map(({ code, type }) => ({
    code,
    patterns: [],
    supportsNaming: ["keycloak", "google-workspace", "postgres"].includes(type),
  })),
  presets: [...NAMING_PATTERN_PRESETS],
  revision: 1,
};

function proposedSettings(patch: HierarchyPatch): HierarchyResponse {
  return {
    ...settings,
    levels: patch.levels ?? settings.levels,
    systems: settings.systems.map((system) => ({
      ...system,
      patterns: patch.systems?.[system.code]?.patterns ?? system.patterns,
    })),
  };
}

function previewSystem(code: string, patterns: string[], levels: string[][]) {
  const compiled = patterns.map(compileNamingPattern);
  const groups = new Map<string, HierarchyGroup>();
  const ranks = new Map(levels.flatMap((words, index) => words.map((word) => [word, index + 1])));
  const positions = (code === "keycloak" ? items : []).map((item): HierarchyPreviewPosition => {
    for (const [pattern, result] of compiled.entries()) {
      if (!("segments" in result)) continue;
      const parts = matchNamingPattern(result.segments, item.name);
      if (!parts) continue;
      const { role, context, ...name } = parts;
      const rank = ranks.get(role) ?? ranks.get(role.replace(/s$/, ""));
      if (rank === undefined) return { ...item, skip: "unknown_role" };
      const key = { ...name, context, pattern };
      const encoded = JSON.stringify(key);
      const group = groups.get(encoded) ?? { key, positions: [] };
      group.positions.push(item.id);
      groups.set(encoded, group);
      return { ...item, match: { ...name, role, rank, pattern } };
    }
    return { ...item, skip: "no_match" };
  });
  const byId = new Map(
    positions.flatMap((item) => ("match" in item ? [[item.id, item.match.rank]] : [])),
  );
  const pairs = new Map<string, HierarchyPair>();
  for (const group of groups.values()) {
    group.positions.sort((a, b) => (byId.get(b) ?? 0) - (byId.get(a) ?? 0));
    for (const entitlementId of group.positions) {
      for (const coveredId of group.positions) {
        if ((byId.get(entitlementId) ?? 0) > (byId.get(coveredId) ?? 0)) {
          pairs.set(`${entitlementId}:${coveredId}`, { entitlementId, coveredId });
        }
      }
    }
  }
  return { positions, groups: [...groups.values()], pairs };
}

function validate(patch: unknown) {
  const parsed = validatedHierarchyPatchSchema.safeParse(patch);
  return parsed.success
    ? parsed.data
    : HttpResponse.json(
        createErrorEnvelope("validation", {
          details: {
            issues: parsed.error.issues.map(({ path, message }) => ({
              path: path.map(String).join(".") || "root",
              message,
            })),
          },
        }),
        { status: 422 },
      );
}

export const hierarchyMockHandlers = [
  http.get(route, () => {
    if (getMockScenario() !== "default") return undefined;
    return HttpResponse.json(settings);
  }),
  http.post(`${route}/preview`, async ({ request }) => {
    if (getMockScenario() !== "default") return undefined;
    const patch = validate(await request.json());
    if (patch instanceof Response) return patch;
    const proposed = proposedSettings(patch);
    const systems = proposed.systems.flatMap(({ code, patterns, supportsNaming }) => {
      if (
        !Object.hasOwn(patch.systems ?? {}, code) &&
        (patch.levels === undefined || !supportsNaming || patterns.length === 0)
      ) {
        return [];
      }
      const savedPatterns = settings.systems.find((system) => system.code === code)?.patterns ?? [];
      const before = previewSystem(code, savedPatterns, settings.levels);
      const { pairs, ...preview } = previewSystem(code, patterns, proposed.levels);
      const added = [...pairs].filter(([key]) => !before.pairs.has(key)).map(([, pair]) => pair);
      const removed = [...before.pairs].filter(([key]) => !pairs.has(key)).map(([, pair]) => pair);
      return [
        {
          code,
          ...preview,
          diff: { added, removed },
          affectedPeople: added.some(({ entitlementId }) => entitlementId === items[0]?.id) ? 1 : 0,
        },
      ];
    });
    return HttpResponse.json<HierarchyPreviewResponse>({ systems });
  }),
  http.put(route, async ({ request }) => {
    if (getMockScenario() !== "default") return undefined;
    const parsed = updateHierarchyBodySchema.safeParse(await request.json());
    if (!parsed.success)
      return HttpResponse.json(createErrorEnvelope("validation"), { status: 422 });
    const { revision, ...input } = parsed.data;
    const patch = validate(input);
    if (patch instanceof Response) return patch;
    if (revision !== settings.revision) {
      return HttpResponse.json(createErrorEnvelope("conflict", {}, "stale_revision"), {
        status: 409,
      });
    }
    settings = { ...proposedSettings(patch), revision: revision + 1 };
    return HttpResponse.json(settings);
  }),
];
