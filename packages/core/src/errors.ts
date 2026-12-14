export const ERROR_CODES = [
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

export interface ValidationIssue {
  path: string;
  message: string;
}

export interface ErrorDetails {
  reason?: RejectionReason;
  issues?: readonly ValidationIssue[];
  [key: string]: unknown;
}

export interface ErrorEnvelope {
  code: ErrorCode;
  message: string;
  details?: ErrorDetails;
}

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly details?: ErrorDetails;

  constructor(code: ErrorCode, message: string, details?: ErrorDetails) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.details = details;
  }
}
