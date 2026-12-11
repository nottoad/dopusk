import { z } from "zod";
import { isoDatetimeSchema, paramIdSchema, positiveIdSchema } from "../common";

// Closed lists and the lifecycle: docs/adr/0016-panel-systems.md.
export const PANEL_SYSTEM_TYPES = [
  "gitlab",
  "github",
  "google-workspace",
  "tailscale",
  "headscale",
] as const;
export const panelSystemTypeSchema = z.enum(PANEL_SYSTEM_TYPES);
export type PanelSystemType = z.infer<typeof panelSystemTypeSchema>;

export const PANEL_SYSTEM_STATUSES = ["draft", "enabled", "disabled"] as const;
export const panelSystemStatusSchema = z.enum(PANEL_SYSTEM_STATUSES);
export type PanelSystemStatus = z.infer<typeof panelSystemStatusSchema>;

// `enforce` stays configuration-only (ADR 0016).
export const panelSystemCeilingSchema = z.enum(["off", "observe"]);
export type PanelSystemCeiling = z.infer<typeof panelSystemCeilingSchema>;

export const PANEL_SYSTEM_CODE_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const panelSystemCodeSchema = z.string().regex(PANEL_SYSTEM_CODE_RE);

// A reference is a file name in the worker panel secrets directory, never a secret value.
export const PANEL_SECRET_FILE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const panelSecretFileNameSchema = z.string().regex(PANEL_SECRET_FILE_NAME_RE);

const credentialKeySchema = z.string().regex(/^[A-Za-z][A-Za-z0-9]*$/);
export const panelSecretRefsSchema = z.record(credentialKeySchema, panelSecretFileNameSchema);
export type PanelSecretRefs = z.infer<typeof panelSecretRefsSchema>;

// Validated against the connector schema of the selected type in core.
export const panelConnectionSchema = z.record(z.string(), z.unknown());
export const panelScopeSchema = z.record(z.string(), z.unknown());

export const createPanelSystemBodySchema = z.strictObject({
  code: panelSystemCodeSchema,
  name: z.string().trim().min(1).max(200),
  type: panelSystemTypeSchema,
  connection: panelConnectionSchema,
  scope: panelScopeSchema.optional(),
  secretRefs: panelSecretRefsSchema,
  reconcileCeiling: panelSystemCeilingSchema,
});
export type CreatePanelSystemBody = z.infer<typeof createPanelSystemBodySchema>;

export const updatePanelSystemBodySchema = z.strictObject({
  revision: z.number().int().positive(),
  name: z.string().trim().min(1).max(200).optional(),
  connection: panelConnectionSchema.optional(),
  scope: panelScopeSchema.nullable().optional(),
  secretRefs: panelSecretRefsSchema.optional(),
  reconcileCeiling: panelSystemCeilingSchema.optional(),
});
export type UpdatePanelSystemBody = z.infer<typeof updatePanelSystemBodySchema>;

// The worker answers a credential file reference only with "found" or "missing".
export const panelSecretStatusSchema = z.enum(["found", "missing"]);
export type PanelSecretStatus = z.infer<typeof panelSecretStatusSchema>;

export const panelSecretStatusesSchema = z.record(credentialKeySchema, panelSecretStatusSchema);
export type PanelSecretStatuses = z.infer<typeof panelSecretStatusesSchema>;

export const panelSystemSchema = z.strictObject({
  id: positiveIdSchema,
  code: panelSystemCodeSchema,
  name: z.string().min(1),
  type: panelSystemTypeSchema,
  status: panelSystemStatusSchema,
  reconcileCeiling: panelSystemCeilingSchema,
  connection: panelConnectionSchema,
  scope: panelScopeSchema.nullable(),
  credentialRefs: panelSecretRefsSchema,
  lastCheckedAt: isoDatetimeSchema.nullable(),
  lastCheckOk: z.boolean().nullable(),
  // By credential slot, from the latest connection check; empty until the worker has run one.
  secretStatus: panelSecretStatusesSchema,
  revision: z.number().int().positive(),
});
export type PanelSystem = z.infer<typeof panelSystemSchema>;

export const panelSystemIdParamsSchema = z.object({ id: paramIdSchema });
export type PanelSystemIdParams = z.infer<typeof panelSystemIdParamsSchema>;

export const panelSystemsListResponseSchema = z.object({
  items: z.array(panelSystemSchema),
});
export type PanelSystemsListResponse = z.infer<typeof panelSystemsListResponseSchema>;
