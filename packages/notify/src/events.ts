import type { DbId, VisibilitySubject } from "@dopusk/core";
import { z } from "zod";

export const NOTIFICATION_EVENTS = [
  "request.awaiting_approval",
  "item.approved",
  "item.rejected",
  "grant.active",
  "grant.level_change_failed",
  "grant.failed",
  "revoke.failed",
  "grant.expiry_reminder",
  "grant.revoked",
  "request.auto_cancelled",
  "offboarding.completed",
  "drift.detected",
  "drift.extra_removed",
  "drift.regrant_failed",
  "drift.account_enabled",
  "drift.account_disabled",
  "drift.account_failed",
  "secret.expiring",
  "secret.rejected",
  "vpn.device_created",
  "database_password.issued",
  "vpn.profile_failed",
  "role.granted",
  "role.removed",
  "role.first_admin",
  "cli.role_changed",
  "cli.person_reactivated",
  "account.linked",
  "account.failed",
  "drift.accepted",
  "entitlement.apply_failed",
  "entitlement.roles_changed",
  "settings.changed",
  "request.for_recipient",
  "item.cancelled_by_requester",
  "item.cancelled_retired",
  "extension.cancelled_retired",
  "extension.cancelled_grant_revoked",
  "item.cancelled_grant_revoked",
  "request.submitted",
] as const;

export type NotificationEventName = (typeof NOTIFICATION_EVENTS)[number];

// Events that reach people only by email: they get no row for a notify channel.
export const EMAIL_ONLY_EVENTS: readonly NotificationEventName[] = [
  "request.submitted",
  "vpn.device_created",
  "database_password.issued",
];

const nonEmptyString = z.string().trim().min(1);
const idString = z.union([z.string().trim().min(1), z.number().int().positive()]);
const isoString = z.string().trim().min(1);

export const notificationPayloadSchemas = {
  "request.awaiting_approval": z.object({
    requestId: idString,
    resource: nonEmptyString,
    requesterName: nonEmptyString,
    expiresAt: isoString.nullable().optional(),
    step: z.number().int().positive(),
    totalSteps: z.number().int().positive(),
  }),
  "item.approved": z.object({
    requestId: idString,
    resource: nonEmptyString,
    approverName: nonEmptyString,
    decidedAt: isoString,
  }),
  "item.rejected": z.object({
    requestId: idString,
    resource: nonEmptyString,
    approverName: nonEmptyString,
    decidedAt: isoString,
    comment: nonEmptyString,
  }),
  "grant.active": z.object({
    grantId: idString,
    resource: nonEmptyString,
    recipientName: nonEmptyString,
    connectorType: nonEmptyString.optional(),
    expiresAt: isoString.nullable().optional(),
  }),
  "grant.level_change_failed": z.object({
    requestId: idString,
    resource: nonEmptyString,
    reasonCode: nonEmptyString,
  }),
  "grant.failed": z.object({
    requestId: idString,
    resource: nonEmptyString,
    recipientName: nonEmptyString,
    occurredAt: isoString,
    reasonCode: nonEmptyString,
  }),
  "revoke.failed": z.object({
    personId: idString,
    resource: nonEmptyString,
    holderName: nonEmptyString,
    occurredAt: isoString,
    reasonCode: nonEmptyString,
  }),
  "grant.expiry_reminder": z.object({
    grantId: idString,
    resource: nonEmptyString,
    holderName: nonEmptyString,
    daysRemaining: z.number().int().nonnegative(),
    expiresAt: isoString,
  }),
  "grant.revoked": z.object({
    grantId: idString,
    resource: nonEmptyString,
    holderName: nonEmptyString,
    revokedAt: isoString,
    reasonCode: nonEmptyString,
  }),
  "request.auto_cancelled": z.object({
    requestId: idString,
    requesterName: nonEmptyString,
    cancelledAt: isoString,
    days: z.number().int().positive(),
  }),
  "offboarding.completed": z.object({
    personId: idString,
    personName: nonEmptyString,
    completedAt: isoString,
    revokedCount: z.number().int().nonnegative(),
    failedCount: z.number().int().nonnegative(),
  }),
  "drift.detected": z.object({
    systemName: nonEmptyString,
    detectedAt: isoString,
    extraCount: z.number().int().nonnegative(),
    missingCount: z.number().int().nonnegative(),
    objectCount: z.number().int().nonnegative().optional(),
    accountCount: z.number().int().nonnegative().optional(),
  }),
  "drift.extra_removed": z.object({
    resource: nonEmptyString,
    personName: nonEmptyString,
    systemName: nonEmptyString,
    resolvedAt: isoString,
  }),
  "drift.regrant_failed": z.object({
    driftEventId: idString.optional(),
    resource: nonEmptyString,
    systemName: nonEmptyString,
    occurredAt: isoString,
    reasonCode: nonEmptyString,
  }),
  "drift.account_enabled": z.object({
    personName: nonEmptyString,
    systemName: nonEmptyString,
    resolvedAt: isoString,
  }),
  "drift.account_disabled": z.object({
    personName: nonEmptyString,
    systemName: nonEmptyString,
    resolvedAt: isoString,
  }),
  "drift.account_failed": z.object({
    driftEventId: idString.optional(),
    personName: nonEmptyString,
    systemName: nonEmptyString,
    occurredAt: isoString,
    reasonCode: nonEmptyString,
  }),
  "secret.expiring": z.object({
    systemName: nonEmptyString,
    credentialName: nonEmptyString,
    daysRemaining: z.number().int().nonnegative(),
    expiresAt: isoString,
    linkPath: z.string().trim().min(1).optional(),
  }),
  "secret.rejected": z.object({
    systemName: nonEmptyString,
    credentialName: nonEmptyString,
    occurredAt: isoString,
  }),
  "vpn.device_created": z.object({
    grantId: idString,
    deviceId: idString,
    deviceName: nonEmptyString,
    resource: nonEmptyString,
    occurredAt: isoString,
  }),
  "database_password.issued": z.object({
    credentialId: idString,
    grantId: idString,
    systemName: nonEmptyString,
    username: nonEmptyString,
    occurredAt: isoString,
  }),
  "vpn.profile_failed": z.object({
    entitlementId: idString,
    resource: nonEmptyString,
    occurredAt: isoString,
    reasonCode: nonEmptyString,
  }),
  "role.granted": z.object({
    personName: nonEmptyString,
    actorName: nonEmptyString,
    occurredAt: isoString,
  }),
  "role.removed": z.object({
    personName: nonEmptyString,
    actorName: nonEmptyString,
    occurredAt: isoString,
  }),
  "role.first_admin": z.object({
    personName: nonEmptyString,
    occurredAt: isoString,
  }),
  "cli.role_changed": z.object({
    personName: nonEmptyString,
    role: nonEmptyString,
    occurredAt: isoString,
  }),
  "cli.person_reactivated": z.object({
    personId: idString,
    personName: nonEmptyString,
    occurredAt: isoString,
  }),
  "account.linked": z.object({
    personId: idString,
    personName: nonEmptyString,
    actorName: nonEmptyString,
    accountLogin: nonEmptyString,
    systemName: nonEmptyString,
    occurredAt: isoString,
  }),
  "account.failed": z.object({
    personId: idString,
    personName: nonEmptyString,
    systemName: nonEmptyString,
    occurredAt: isoString,
    reasonCode: nonEmptyString,
  }),
  "drift.accepted": z.object({
    resource: nonEmptyString,
    personName: nonEmptyString,
    actorName: nonEmptyString,
    acceptedAt: isoString,
  }),
  "entitlement.apply_failed": z.object({
    entitlementId: idString,
    resource: nonEmptyString,
    systemName: nonEmptyString,
    occurredAt: isoString,
    reasonCode: nonEmptyString,
  }),
  "entitlement.roles_changed": z.object({
    resource: nonEmptyString,
    systemName: nonEmptyString,
    actorName: nonEmptyString,
    changedAt: isoString,
  }),
  "settings.changed": z.object({
    actorName: nonEmptyString,
    changedAt: isoString,
    changedCount: z.number().int().positive(),
  }),
  "request.for_recipient": z.object({
    requestId: idString,
    resource: nonEmptyString,
    requesterName: nonEmptyString,
    expiresAt: isoString.nullable().optional(),
    requestedAt: isoString,
  }),
  "item.cancelled_by_requester": z.object({
    requestId: idString,
    resource: nonEmptyString,
    requesterName: nonEmptyString,
    cancelledAt: isoString,
  }),
  "item.cancelled_retired": z.object({
    requestId: idString,
    resource: nonEmptyString,
    retiredAt: isoString,
  }),
  "extension.cancelled_retired": z.object({
    requestId: idString,
    resource: nonEmptyString,
    retiredAt: isoString,
    expiresAt: isoString,
  }),
  "item.cancelled_grant_revoked": z.object({
    requestId: idString,
    resource: nonEmptyString,
    cancelledAt: isoString,
  }),
  "extension.cancelled_grant_revoked": z.object({
    requestId: idString,
    resource: nonEmptyString,
    cancelledAt: isoString,
  }),
  "request.submitted": z.object({
    requestId: idString,
    resources: z.array(nonEmptyString).min(1),
    beneficiaryName: nonEmptyString,
    requestedAt: isoString,
  }),
} as const satisfies Record<NotificationEventName, z.ZodType>;

export type NotificationPayloadMap = {
  [K in NotificationEventName]: z.infer<(typeof notificationPayloadSchemas)[K]>;
};

export type NotifyEventInput = {
  [K in NotificationEventName]: {
    event: K;
    dedupeKey: string;
    channel?: string;
    recipientId?: DbId | null;
    // People who get this event by email (when email is enabled); not the channel row's recipient.
    recipients?: readonly DbId[];
    payload: NotificationPayloadMap[K];
  };
}[NotificationEventName];

export function isNotificationEventName(value: string): value is NotificationEventName {
  return (NOTIFICATION_EVENTS as readonly string[]).includes(value);
}

export function parseNotificationPayload<K extends NotificationEventName>(
  event: K,
  rawPayload: unknown,
): NotificationPayloadMap[K] {
  const schema: z.ZodType = notificationPayloadSchemas[event];
  return schema.parse(rawPayload) as NotificationPayloadMap[K];
}

// What the person must still be able to see in the panel to get this event by email.
export function visibilitySubjectOf(
  event: string,
  rawPayload: unknown,
): VisibilitySubject | undefined {
  if (!isNotificationEventName(event)) {
    return undefined;
  }
  const payload = parseNotificationPayload(event, rawPayload);
  if ("grantId" in payload) {
    return { grantId: payload.grantId };
  }
  if ("requestId" in payload) {
    return { requestId: payload.requestId };
  }
  return undefined;
}
