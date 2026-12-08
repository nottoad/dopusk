import { z } from "zod";
import { isoDatetimeSchema } from "../common";
import { settingsUpdatedBySchema } from "./settings";

const countSchema = z.number().int().nonnegative();

export const setupStateResponseSchema = z.object({
  completedAt: isoDatetimeSchema.optional(),
  completedBy: settingsUpdatedBySchema.optional(),
  openSteps: z.number().int().min(0).max(3),
  systems: z.object({
    total: countSchema,
    ready: countSchema,
  }),
  catalog: z.object({
    entitlements: countSchema,
    notRequestable: countSchema,
    withoutOwners: countSchema,
    bySystem: z.array(
      z.object({
        system: z.string().min(1),
        entitlements: countSchema,
      }),
    ),
  }),
  admins: countSchema,
});
export type SetupStateResponse = z.infer<typeof setupStateResponseSchema>;

export const completeSetupResponseSchema = z.object({
  completedAt: isoDatetimeSchema,
  completedBy: settingsUpdatedBySchema,
});
export type CompleteSetupResponse = z.infer<typeof completeSetupResponseSchema>;
