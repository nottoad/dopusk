import { z } from "zod";
import { isoDatetimeSchema, paramCodeSchema, positiveIdSchema } from "../common";
import { compileNamingPattern, NAMING_PATTERN_ERRORS, normalizeNaming } from "../naming";
import { settingsUpdatedBySchema } from "./settings";

export const HIERARCHY_VALIDATION_CODES = [
  ...NAMING_PATTERN_ERRORS,
  "too_few",
  "too_many",
  "duplicate",
  "invalid_word",
  "unknown_system",
  "no_naming",
] as const;
export type HierarchyValidationCode = (typeof HIERARCHY_VALIDATION_CODES)[number];

export const HIERARCHY_SKIP_REASONS = [
  "no_match",
  "unknown_role",
  "has_levels",
  "no_naming",
] as const;

const patternsInputSchema = z.array(z.string());
const levelsInputSchema = z.array(z.array(z.string()));
const systemsInputSchema = z.record(
  paramCodeSchema,
  z.strictObject({ patterns: patternsInputSchema }),
);
export const hierarchyPatchSchema = z.strictObject({
  levels: levelsInputSchema.optional(),
  systems: systemsInputSchema.optional(),
});
export type HierarchyPatch = z.infer<typeof hierarchyPatchSchema>;

const revisionSchema = z.number().int().positive();
export const updateHierarchyBodySchema = hierarchyPatchSchema.extend({ revision: revisionSchema });
export type UpdateHierarchyBody = z.infer<typeof updateHierarchyBodySchema>;

const patternsSchema = patternsInputSchema.max(3, "too_many").superRefine((patterns, ctx) => {
  const seen = new Set<string>();
  for (const [index, pattern] of patterns.entries()) {
    const result = compileNamingPattern(pattern);
    if ("error" in result) {
      ctx.addIssue({ code: "custom", path: [index], message: result.error });
      continue;
    }
    const canonical = normalizeNaming(pattern);
    if (seen.has(canonical)) {
      ctx.addIssue({ code: "custom", path: [index], message: "duplicate" });
    }
    seen.add(canonical);
  }
});

const roleWordSchema = z
  .string()
  .regex(/^[\p{L}\p{N}]{1,32}$/u, "invalid_word")
  .transform(normalizeNaming);
const levelsSchema = z
  .array(z.array(roleWordSchema).min(1, "too_few"))
  .min(2, "too_few")
  .max(12, "too_many")
  .superRefine((levels, ctx) => {
    if (levels.reduce((total, words) => total + words.length, 0) > 200) {
      ctx.addIssue({ code: "custom", message: "too_many" });
    }
    const ranks = new Map<string, number>();
    for (const [rank, words] of levels.entries()) {
      for (const [index, word] of words.entries()) {
        if (ranks.has(word) && ranks.get(word) !== rank) {
          ctx.addIssue({ code: "custom", path: [rank, index], message: "duplicate" });
        }
        ranks.set(word, rank);
      }
    }
  });

export const hierarchySettingsSchema = z.strictObject({
  levels: levelsSchema,
  systems: z.record(paramCodeSchema, z.strictObject({ patterns: patternsSchema })),
});
export type HierarchySettings = z.infer<typeof hierarchySettingsSchema>;
export const validatedHierarchyPatchSchema = hierarchySettingsSchema.partial();

export const hierarchyResponseSchema = z.object({
  levels: levelsInputSchema,
  systems: z.array(
    z.object({
      code: paramCodeSchema,
      patterns: patternsInputSchema,
      supportsNaming: z.boolean(),
    }),
  ),
  presets: z.array(z.string()),
  revision: revisionSchema,
  updatedAt: isoDatetimeSchema.optional(),
  updatedBy: settingsUpdatedBySchema.optional(),
});
export type HierarchyResponse = z.infer<typeof hierarchyResponseSchema>;

const groupKeySchema = z.object({
  pattern: z.number().int().nonnegative(),
  context: z.array(z.string()),
  app: z.string(),
  env: z.string().optional(),
  team: z.string().optional(),
});
export type HierarchyGroupKey = z.infer<typeof groupKeySchema>;

const positionSchema = z.object({ id: positiveIdSchema, code: paramCodeSchema, name: z.string() });
const positionMatchSchema = groupKeySchema.omit({ context: true }).extend({
  role: z.string(),
  rank: z.number().int().positive(),
});
export type HierarchyPositionMatch = z.infer<typeof positionMatchSchema>;

const previewPositionSchema = z.union([
  positionSchema.extend({ match: positionMatchSchema }),
  positionSchema.extend({ skip: z.enum(HIERARCHY_SKIP_REASONS) }),
]);
export type HierarchyPreviewPosition = z.infer<typeof previewPositionSchema>;

const groupSchema = z.object({ key: groupKeySchema, positions: z.array(positiveIdSchema) });
export type HierarchyGroup = z.infer<typeof groupSchema>;

const pairSchema = z.object({
  entitlementId: positiveIdSchema,
  coveredId: positiveIdSchema,
  removedManually: z.literal(true).optional(),
});
export type HierarchyPair = z.infer<typeof pairSchema>;

const previewSystemSchema = z.object({
  code: paramCodeSchema,
  positions: z.array(previewPositionSchema),
  groups: z.array(groupSchema),
  diff: z.object({ added: z.array(pairSchema), removed: z.array(pairSchema) }),
  affectedPeople: z.number().int().nonnegative(),
});
export type HierarchyPreviewSystem = z.infer<typeof previewSystemSchema>;
export const hierarchyPreviewResponseSchema = z.object({ systems: z.array(previewSystemSchema) });
export type HierarchyPreviewResponse = z.infer<typeof hierarchyPreviewResponseSchema>;
