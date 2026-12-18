/// <reference lib="es2024.string" />

import { SUPPORTED_LOCALES } from "@dopusk/i18n";
import { z } from "zod";

const MAX_RESOURCE_LINK_LENGTH = 2048;

export const pgTextSchema = z
  .string()
  .refine((value) => value.isWellFormed() && !value.includes("\0"), "Invalid PostgreSQL text");

export function parseResourceLink(value: string): URL | undefined {
  if (
    value.length > MAX_RESOURCE_LINK_LENGTH ||
    /[\s\p{Cc}*]/u.test(value) ||
    value.includes("${") ||
    !/^https?:\/\//i.test(value)
  ) {
    return undefined;
  }
  try {
    const url = new URL(value);
    if (
      (url.protocol === "http:" || url.protocol === "https:") &&
      !url.username &&
      !url.password &&
      url.href.length <= MAX_RESOURCE_LINK_LENGTH
    ) {
      return url;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export const resourceLinkUrlSchema = z
  .string({ error: "invalid_link" })
  .refine((value) => parseResourceLink(value) !== undefined, { error: "invalid_link" })
  .meta({ format: "uri", maxLength: MAX_RESOURCE_LINK_LENGTH });

export const resourceLinkSchema = z.object({
  url: resourceLinkUrlSchema,
  source: z.enum(["manual", "snapshot"]),
  label: z.string().min(1).optional(),
});
export type ResourceLink = z.infer<typeof resourceLinkSchema>;

const ERROR_CODES = [
  "unauthenticated",
  "forbidden",
  "not_found",
  "conflict",
  "validation",
  "internal",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export const REJECTION_REASONS = [
  "account_missing",
  "person_disabled",
  "sign_in_blocked",
  "registration_closed",
  "domain_not_allowed",
  "account_not_linked",
  "membership_required",
  "login_link_invalid",
  "rate_limited",
  "own_request",
  "own_role",
  "last_admin",
  "last_group_owner",
  "own_account",
  "author_only",
  "archive_not_allowed",
  "not_archivable",
  "already_decided",
  "stale_revision",
  "visibility",
  "admin_required",
  "owner_required",
  "owner_or_admin_required",
  "session_required",
  "current_session",
  "session_user_changed",
  "previous_step_approver",
  "not_eligible",
  "holder_only",
  "vpn_download_holder_only",
  "revoke_not_allowed",
  "give_up_only",
  "request_for_others_off",
  "request_for_others_closed",
  "task_requester_only",
  "item_not_pending",
  "no_pending_step",
  "snapshot_missing",
  "group_membership_unverified",
  "managed_by_leads",
  "leads_management_disabled",
  "leads_management_in_use",
  "nested_groups",
  "external_object_taken",
  "external_object_locked",
  "confirmation_required",
  "already_retired",
  "not_retired",
  "has_history",
  "governance_pending",
  "governance_separate_change",
  "apply_running",
  "already_resolved",
  "missing_not_acceptable",
  "object_not_acceptable",
  "account_not_acceptable",
  "direct_role_not_acceptable",
  "apply_not_supported",
  "account_action_not_supported",
  "level_not_allowed",
  "level_changed",
  "level_below_inherited",
  "cover_self",
  "cover_other_system",
  "cover_has_levels",
  "cover_reverse_link",
  "open_grant_exists",
  "protected_account",
  "no_external_account",
  "grant_not_active",
  "password_reissue_off",
  "password_order_pending",
  "mail_not_configured",
  "email_missing",
  "yandex_mdb_user_conflict",
  "yandex_mdb_auth_method_mismatch",
  "vpn_endpoint_unknown",
  "vpn_device_limit",
  "account_linked",
  "account_not_disabled",
  "account_login_ambiguous",
  "account_link_not_manual",
  "identity_system_manual_link",
  "email_mismatch",
  "person_has_account",
  "extension_pending",
  "level_change_pending",
  "bundle_managed",
  "bundle_component_busy",
  "bundle_already_granted",
  "bundle_grant_not_active",
  "bundle_has_history",
  "bundle_level_conflict",
  "bundle_not_requestable",
  "bundle_request_item",
  "entitlement_in_bundle",
  "level_unchanged",
  "not_retryable",
  "not_failed",
  "not_offboarded",
  "offboarding_already_open",
  "offboarding_not_open",
  "offboarding_not_pending",
  "offboarding_not_scheduled",
  "admin_target",
  "service_identity_target",
  "idempotency_conflict",
  "account_exists",
  "no_approved_item",
  "account_not_failed",
  "already_requested",
  "nothing_to_cancel",
  "login_taken",
  "email_taken",
  "enqueue_failed",
  "request_unavailable",
  "cross_origin_request",
  "merge_blocked",
  "merge_same_system_account",
  "merge_open_grant_conflict",
  "merge_open_bundle_conflict",
  "merge_source_has_sign_in",
  "merge_in_progress",
  "merge_open_request",
  "merge_open_offboarding",
  "merge_same_item_decision",
  "merge_derived_account_grant",
  "merge_derived_account_row",
  "merge_owner_request_conflict",
  "merge_identity_link_untrusted",
  "merge_person_disabled",
  "merge_service_identity",
  "person_merged",
  "sign_in_method_in_use",
  "last_sign_in_method",
  "panel_systems_disabled",
  "panel_system_unchecked",
  "system_code_taken",
  "recertification_disabled",
  "recertification_own_access",
  "recertification_campaign_not_open",
  "recertification_peer_approval_required",
  "agents_disabled",
  "scope_beyond_role",
  "service_identities_disabled",
  "service_identity_has_sign_in",
  "owner_not_eligible",
  "service_account_missing",
  "service_identity",
  "credential_inactive",
  "service_credential_exists",
  "yandex_mdb_iam_subject_missing",
  "yandex_mdb_iam_subject_conflict",
] as const;

export type RejectionReason = (typeof REJECTION_REASONS)[number];

const errorCodeSchema = z.enum(ERROR_CODES);
const rejectionReasonSchema = z.enum(REJECTION_REASONS);

export const validationIssueSchema = z.object({
  path: z.string(),
  message: z.string(),
});

export const errorEnvelopeSchema = z.object({
  code: errorCodeSchema,
  message: z.string(),
  details: z.looseObject({ reason: rejectionReasonSchema.optional() }).optional(),
});

export type ErrorEnvelope = z.infer<typeof errorEnvelopeSchema>;

export const DEFAULT_LIST_LIMIT = 50;
export const MAX_LIST_LIMIT = 100;

const emptyToUndefined = (value: unknown): unknown => (value === "" ? undefined : value);

export const optionalQueryString = z.preprocess(emptyToUndefined, z.string().min(1).optional());

export const optionalQueryBoolean = z.preprocess((value: unknown) => {
  if (value === "" || value === undefined) return undefined;
  if (value === "true" || value === true) return true;
  if (value === "false" || value === false) return false;
  return value;
}, z.boolean().optional());

export const optionalQueryPositiveId = z.preprocess(
  emptyToUndefined,
  z.coerce.number().int().positive().optional(),
);

export const isoDatetimeSchema = z.iso.datetime({ offset: true });

export const queryDateOrDatetimeSchema = z.preprocess(
  emptyToUndefined,
  z.union([z.iso.datetime({ offset: true }), z.iso.date()]).optional(),
);

export const positiveIdSchema = z.number().int().positive();
export const paramIdSchema = z.coerce.number().int().positive();
export const paramCodeSchema = z.string().min(1);
export const paramUserIdSchema = z.string().min(1);

const listLimitSchema = z.preprocess(
  emptyToUndefined,
  z.coerce.number().int().min(1).max(MAX_LIST_LIMIT).optional(),
);

const listCursorSchema = optionalQueryString;

export const listQuerySchema = z.object({
  limit: listLimitSchema,
  cursor: listCursorSchema,
});

export type ListQuery = z.infer<typeof listQuerySchema>;

export function createListQuerySchema<TFilters extends z.ZodRawShape>(options: {
  filters: TFilters;
}) {
  return z.object({
    limit: listLimitSchema,
    cursor: listCursorSchema,
    ...options.filters,
  });
}

export function createListResponseSchema<TItem extends z.ZodType>(itemSchema: TItem) {
  return z.object({
    items: z.array(itemSchema),
    nextCursor: z.string().nullable(),
  });
}

export const taskAcceptedSchema = z.object({
  taskId: positiveIdSchema,
});

export type TaskAccepted = z.infer<typeof taskAcceptedSchema>;

export const localeSchema = z.enum(SUPPORTED_LOCALES);
export type Locale = z.infer<typeof localeSchema>;

export const userRoleSchema = z.enum(["admin", "user"]);
export type UserRole = z.infer<typeof userRoleSchema>;

export const actorKindSchema = z.enum(["user", "system", "agent"]);
export type ActorKind = z.infer<typeof actorKindSchema>;

export const personKindSchema = z.enum(["employee", "guest", "legacy", "service"]);
export type PersonKind = z.infer<typeof personKindSchema>;

export const personStatusSchema = z.enum(["pending", "active", "disabled"]);
export type PersonStatus = z.infer<typeof personStatusSchema>;

export const approvalClassSchema = z.enum(["standard", "privileged"]);
export type ApprovalClass = z.infer<typeof approvalClassSchema>;

export const coverSourceSchema = z.enum(["structure", "name", "admin"]);

export const termPolicySchema = z.enum(["class", "fixed", "perpetual"]);
export type TermPolicy = z.infer<typeof termPolicySchema>;

export const reconcileModeSchema = z.enum(["off", "observe", "enforce"]);
export type ReconcileMode = z.infer<typeof reconcileModeSchema>;

export const reconcileCeilingOverrideSchema = z.enum(["off", "observe"]);
export type ReconcileCeilingOverride = z.infer<typeof reconcileCeilingOverrideSchema>;

export const applyStateSchema = z.enum([
  "imported",
  "pending",
  "retrying",
  "applied",
  "not_needed",
  "failed",
]);
export type ApplyState = z.infer<typeof applyStateSchema>;

export const requestKindSchema = z.enum(["access", "onboarding", "offboarding"]);
export type RequestKind = z.infer<typeof requestKindSchema>;

export const requestStatusSchema = z.enum([
  "pending",
  "in_progress",
  "completed",
  "rejected",
  "cancelled",
  "failed",
]);
export type RequestStatus = z.infer<typeof requestStatusSchema>;

export const requestItemKindSchema = z.enum(["grant", "extension", "level", "revocation"]);

export const requestItemStatusSchema = z.enum([
  "pending",
  "approved",
  "rejected",
  "cancelled",
  "provisioned",
  "failed",
]);
export type RequestItemStatus = z.infer<typeof requestItemStatusSchema>;

export const approvalDecisionSchema = z.enum(["approved", "rejected"]);

export const cancelReasonSchema = z.enum([
  "author_cancelled",
  "retired",
  "auto_cancel_timeout",
  "offboarding",
  "term_passed",
  "already_granted",
  "grant_revoked",
  "bundle_closed",
]);
export type CancelReason = z.infer<typeof cancelReasonSchema>;

export const grantOriginSchema = z.enum(["request", "import", "bootstrap"]);
export type GrantOrigin = z.infer<typeof grantOriginSchema>;

export const grantStatusSchema = z.enum(["pending", "active", "revoking", "revoked", "failed"]);
export type GrantStatus = z.infer<typeof grantStatusSchema>;

export const revokeReasonSchema = z.enum(["expired", "manual", "given_up", "offboarding"]);
export type RevokeReason = z.infer<typeof revokeReasonSchema>;

export const connectorErrorReasonSchema = z.enum([
  "grant_not_active",
  "last_group_owner",
  "account_missing",
  "group_missing",
  "role_missing",
  "level_not_allowed",
  "system_denied",
  "protected_account",
  "unmanaged_access",
  "email_missing",
  "email_mismatch",
  "mail_not_configured",
  "account_ldap_blocked",
  "account_banned",
  "yandex_mdb_connection_budget_exceeded",
  "yandex_mdb_iam_subject_missing",
  "yandex_mdb_iam_subject_conflict",
  "yandex_mdb_user_conflict",
  "yandex_mdb_auth_method_mismatch",
  "yandex_mdb_user_name_invalid",
  "system_unavailable",
  "vpn_endpoint_unknown",
  "vpn_address_pool_exhausted",
  "vpn_device_limit",
  "vpn_key_in_use",
  "vpn_account_unsupported",
  "ssh_grant_inactive",
  "ssh_key_unsupported",
  "ssh_ca_algorithm_unavailable",
  "credential_inactive",
  "service_credential_exists",
  "owner_changed",
  "unknown",
]);
export type ConnectorErrorReason = z.infer<typeof connectorErrorReasonSchema>;

export const outboxOperationSchema = z.enum([
  "sync_grant",
  "issue_vpn_profile",
  "issue_credential",
  "issue_database_password",
  "ensure_account",
  "disable_account",
  "apply_entitlement",
  "refresh_snapshot",
  "check_connection",
  "notify",
  "resolve_drift",
  "issue_ssh_certificate",
  "enable_account",
  "remove_account_access",
]);
export type OutboxOperation = z.infer<typeof outboxOperationSchema>;

export const outboxStatusSchema = z.enum(["queued", "done", "failed"]);
export type OutboxStatus = z.infer<typeof outboxStatusSchema>;

export const reconcileRunStatusSchema = z.enum(["running", "done", "failed"]);
export type ReconcileRunStatus = z.infer<typeof reconcileRunStatusSchema>;

export const driftKindSchema = z.enum(["extra", "missing", "object", "account", "direct_role"]);
export type DriftKind = z.infer<typeof driftKindSchema>;

export const driftResolutionSchema = z.enum(["enforced", "accepted", "disappeared"]);
export type DriftResolution = z.infer<typeof driftResolutionSchema>;

export const accessVisibilitySchema = z.enum(["all", "owners_admins", "admins"]);
export type AccessVisibility = z.infer<typeof accessVisibilitySchema>;

export const requestVisibilitySchema = z.enum(["all", "participants"]);
export type RequestVisibility = z.infer<typeof requestVisibilitySchema>;

export const standardApproverModeSchema = z.enum([
  "owner_or_admin",
  "owner_only",
  "owner_then_admin",
]);
export type StandardApproverMode = z.infer<typeof standardApproverModeSchema>;

export const justificationPolicySchema = z.enum(["always", "privileged"]);
export type JustificationPolicy = z.infer<typeof justificationPolicySchema>;

export const requestForOthersPolicySchema = z.enum(["all", "owners_admins", "admins"]);
export type RequestForOthersPolicy = z.infer<typeof requestForOthersPolicySchema>;

export const registrationModeSchema = z.enum(["domain", "closed", "open"]);
export type RegistrationMode = z.infer<typeof registrationModeSchema>;

export const systemMarkSchema = z.number().int().min(0).max(11);

export const systemSummaryRefSchema = z.object({
  code: z.string().min(1),
  name: z.string().min(1),
  mark: systemMarkSchema,
  iconAt: isoDatetimeSchema.optional(),
});
export type SystemSummaryRef = z.infer<typeof systemSummaryRefSchema>;

export const personSummarySchema = z.object({
  id: positiveIdSchema,
  login: z.string().min(1),
  fullName: z.string().min(1),
  kind: personKindSchema,
  status: personStatusSchema,
  title: z.string().optional(),
  team: z.string().optional(),
});
export type PersonSummary = z.infer<typeof personSummarySchema>;

export const ownerPersonSchema = z.object({
  id: positiveIdSchema,
  login: z.string().min(1),
  fullName: z.string().min(1),
  inherited: z.boolean().optional(),
  direct: z.boolean().optional(),
});
export type OwnerPerson = z.infer<typeof ownerPersonSchema>;

export const accessLevelSchema = z.string().min(1);

export type CoverSource = z.infer<typeof coverSourceSchema>;

const coverPositionSchema = z.object({ id: positiveIdSchema, name: z.string().min(1) });
export const coverageSchema = z.object({
  by: coverPositionSchema,
  source: coverSourceSchema,
  until: isoDatetimeSchema.optional(),
  level: accessLevelSchema.optional(),
});
export type Coverage = z.infer<typeof coverageSchema>;

export const coverLinkSchema = coverPositionSchema.extend({ source: coverSourceSchema });

export const externalRefSchema = z
  .object({
    object: z.string().min(1),
    realmRoles: z.array(z.string()).optional(),
    clientRoles: z.record(z.string(), z.array(z.string())).optional(),
    level: accessLevelSchema.optional(),
    maxLevel: accessLevelSchema.optional(),
  })
  .catchall(z.unknown());
export type ExternalRef = z.infer<typeof externalRefSchema>;
