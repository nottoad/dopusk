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

// The message is technical text: it goes to logs and outbox_task.last_error, never to the panel.
export class ConnectorError extends Error {
  readonly kind: ConnectorErrorKind;
  readonly reason: ConnectorErrorReason;
  // Minimum delay before the next attempt when the external system asked for one (Retry-After).
  readonly retryAfterMs?: number;

  constructor(
    kind: ConnectorErrorKind,
    reason: ConnectorErrorReason,
    technical: string,
    options?: ErrorOptions & { retryAfterMs?: number },
  ) {
    super(technical, options);
    this.name = "ConnectorError";
    this.kind = kind;
    this.reason = reason;
    this.retryAfterMs = options?.retryAfterMs;
  }
}

export class ConnectorSecretRejectedError extends ConnectorError {
  constructor(technical: string) {
    super("permanent", "system_denied", technical);
    this.name = "ConnectorSecretRejectedError";
  }
}
