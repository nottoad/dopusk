import { z } from "zod";
import {
  connectorErrorReasonSchema,
  createListQuerySchema,
  isoDatetimeSchema,
  optionalQueryString,
  ownerPersonSchema,
  positiveIdSchema,
  reconcileModeSchema,
  systemMarkSchema,
} from "../common";

// Closed lists: docs/WRITING.md, section 4.4.
export const connectionCheckPermissionSchema = z.enum([
  "authentication",
  "api",
  "admin_mode",
  "admin",
  "realm_view",
  "groups_view",
  "groups_view_members",
  "groups_manage_memberships",
  "roles_view",
  "roles_bind",
  "clients_view",
  "users_view",
  "delegated_admin",
  "postgres_create_role",
  "postgres_signal_backend",
  "postgres_sql_role_management",
  "postgres_group_role",
  "postgres_role_admin_option",
  "postgres_role_isolation",
  "policy_view",
  "policy_manage",
  "users_manage",
  "users_map_roles",
]);
export type ConnectionCheckPermission = z.infer<typeof connectionCheckPermissionSchema>;

export const connectionCheckWarningSchema = z.enum([
  "server_error",
  "response_forbidden",
  "unexpected_response",
  "credentials_rejected",
  "no_response",
  "realm_not_found",
  "version_unsupported",
  "fine_grained_permissions_disabled",
  "admin_permissions_disabled",
  "token_details_unavailable",
  "delegated_admin_unsafe",
  "nested_groups",
  "permissions_excessive",
  "level_roles_missing",
  "postgres_provider_connector_required",
  "postgres_role_writable",
  "policy_read_only",
  "policy_externally_managed",
  "policy_group_missing",
  "vpn_endpoint_missing",
  "vpn_endpoint_read_only",
  "vpn_revocation_dir_missing",
  "vpn_management_unavailable",
  "vpn_agent_version_mismatch",
]);
export type ConnectionCheckWarning = z.infer<typeof connectionCheckWarningSchema>;

export const systemLastCheckSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    checkedAt: isoDatetimeSchema,
    warnings: z.array(connectionCheckWarningSchema),
  }),
  z.object({
    ok: z.literal(false),
    checkedAt: isoDatetimeSchema,
    error: z.object({ code: connectorErrorReasonSchema }),
    missingPermissions: z.array(connectionCheckPermissionSchema),
    warnings: z.array(connectionCheckWarningSchema),
  }),
]);
export type SystemLastCheck = z.infer<typeof systemLastCheckSchema>;

const adminSystemSummarySchema = z.object({
  id: positiveIdSchema.optional(),
  code: z.string().min(1),
  name: z.string().min(1),
  type: z.string().min(1),
  connection: z.record(z.string(), z.unknown()),
  reconcileCeiling: reconcileModeSchema,
  effectiveCeiling: reconcileModeSchema,
  snapshotAt: isoDatetimeSchema.nullable(),
  snapshotMissing: z.boolean(),
  lastCheck: systemLastCheckSchema.optional(),
  mark: systemMarkSchema,
  iconAt: isoDatetimeSchema.optional(),
  owners: z.array(ownerPersonSchema).optional(),
});
export type AdminSystemSummary = z.infer<typeof adminSystemSummarySchema>;

export const adminSystemsListResponseSchema = z.object({
  items: z.array(adminSystemSummarySchema),
});
export type AdminSystemsListResponse = z.infer<typeof adminSystemsListResponseSchema>;

export const systemObjectsQuerySchema = createListQuerySchema({
  filters: {
    kind: z.enum(["group", "role", "account"]).optional(),
    q: optionalQueryString,
  },
});
export type SystemObjectsQuery = z.infer<typeof systemObjectsQuerySchema>;

const snapshotObjectSchema = z.object({
  externalId: z.string().min(1),
  kind: z.enum(["group", "role", "account"]),
  name: z.string().optional(),
  parentExternalId: z.string().optional(),
  attrs: z.record(z.string(), z.unknown()),
  forbidden: z.boolean().optional(),
  seenAt: isoDatetimeSchema,
});
export type SnapshotObject = z.infer<typeof snapshotObjectSchema>;

export const systemObjectsResponseSchema = z.object({
  items: z.array(snapshotObjectSchema),
  nextCursor: z.string().nullable(),
  snapshotAt: isoDatetimeSchema.nullable(),
  snapshotMissing: z.boolean(),
});
export type SystemObjectsResponse = z.infer<typeof systemObjectsResponseSchema>;
