import {
  AUDIT_ACTION,
  AUDIT_ACTIONS,
  AUDIT_OBJECT_TYPE,
  AUDIT_OBJECT_TYPES,
  type AuditAction,
  type AuditObjectType,
} from "@dopusk/contract";

export {
  AUDIT_ACTION,
  AUDIT_ACTIONS,
  AUDIT_OBJECT_TYPE,
  AUDIT_OBJECT_TYPES,
  type AuditAction,
  type AuditObjectType,
};

export const AUDIT_ACTION_SET: ReadonlySet<string> = new Set(AUDIT_ACTIONS);
export const AUDIT_OBJECT_TYPE_SET: ReadonlySet<string> = new Set(AUDIT_OBJECT_TYPES);

// Closed catalog of system reason codes from docs/WRITING.md section 4.
const AUDIT_REASON_CODES = [
  "author_cancelled",
  "retired",
  "auto_cancel_timeout",
  "offboarding",
  "term_passed",
  "already_granted",
  "grant_revoked",
  "owner_request_auto_approved",
  "expired",
  "manual",
  "given_up",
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
  "system_unavailable",
  "vpn_endpoint_unknown",
  "vpn_address_pool_exhausted",
  "vpn_device_limit",
  "vpn_key_in_use",
  "vpn_account_unsupported",
  "ssh_grant_inactive",
  "ssh_key_unsupported",
  "ssh_ca_algorithm_unavailable",
  "unknown",
  "extra",
  "missing",
  "level_differs",
  "will_remove",
  "will_grant",
  "reconcile_enforced",
  "reconcile_regranted",
  "level_restored",
  "accepted",
  "disappeared",
  "person_disabled",
  "sign_in_blocked",
  "registration_closed",
  "domain_not_allowed",
  "account_not_linked",
  "own_request",
  "own_role",
  "last_admin",
  "own_account",
  "author_only",
  "already_decided",
  "stale_revision",
  "visibility",
] as const;

export type AuditReasonCode = (typeof AUDIT_REASON_CODES)[number];

export const AUDIT_REASON_CODE_SET: ReadonlySet<string> = new Set(AUDIT_REASON_CODES);
