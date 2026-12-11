// Closed list: docs/WRITING.md, section 4.4.
export const CONNECTOR_ERROR_REASONS = [
  "account_missing",
  "group_missing",
  "role_missing",
  "level_not_allowed",
  "system_denied",
  "last_group_owner",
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
  "system_unavailable",
  "unknown",
] as const;

export type ConnectorErrorReason = (typeof CONNECTOR_ERROR_REASONS)[number];

export type ConnectorErrorKind = "retryable" | "permanent";

// What a connector can prove about a refusal beyond its reason; stored with the failed task.
export const CONNECTOR_ERROR_DETAILS = ["read_only", "other_refusal"] as const;

export type ConnectorErrorDetail = (typeof CONNECTOR_ERROR_DETAILS)[number];

// The message is technical text: it goes to logs and outbox_task.last_error, never to the panel.
export class ConnectorError extends Error {
  readonly kind: ConnectorErrorKind;
  readonly reason: ConnectorErrorReason;
  // Minimum delay before the next attempt when the external system asked for one (Retry-After).
  readonly retryAfterMs?: number;
  readonly detail?: ConnectorErrorDetail;

  constructor(
    kind: ConnectorErrorKind,
    reason: ConnectorErrorReason,
    technical: string,
    options?: ErrorOptions & { retryAfterMs?: number; detail?: ConnectorErrorDetail },
  ) {
    super(technical, options);
    this.name = "ConnectorError";
    this.kind = kind;
    this.reason = reason;
    this.retryAfterMs = options?.retryAfterMs;
    this.detail = options?.detail;
  }
}

export class ConnectorSecretRejectedError extends ConnectorError {
  constructor(technical: string, detail?: ConnectorErrorDetail) {
    super("permanent", "system_denied", technical, { detail });
    this.name = "ConnectorSecretRejectedError";
  }
}

// TEMP(own credential_inactive reason code in contract/i18n, #74 R5, remove when R5 adds credential error codes)
export class ConnectorCredentialInactiveError extends ConnectorError {
  readonly credentialReason = "credential_inactive" as const;

  constructor(technical: string) {
    super("permanent", "account_missing", technical);
    this.name = "ConnectorCredentialInactiveError";
  }
}
