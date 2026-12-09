import { z } from "zod";
import {
  actorKindSchema,
  createListQuerySchema,
  createListResponseSchema,
  isoDatetimeSchema,
  optionalQueryPositiveId,
  optionalQueryString,
  positiveIdSchema,
  queryDateOrDatetimeSchema,
} from "../common";

export const AUDIT_ACTION = {
  REQUEST_SENT: "request.sent",
  REQUEST_CANCELLED: "request.cancelled",
  REQUEST_ITEM_CANCELLED: "request_item.cancelled",
  REQUEST_AUTO_CANCELLED: "request.auto_cancelled",
  DECISION_RECORDED: "request_item.decided",
  GRANT_ACTIVATED: "grant.granted",
  GRANT_CLOSED: "grant.closed",
  GRANT_EXTENDED: "grant.extended",
  GRANT_LEVEL_CHANGED: "grant.level_changed",
  GRANT_FAILED: "grant.failed",
  GRANT_RETRIED: "grant.retried",
  GRANT_REVOKED: "grant.revoked",
  PERSON_ONBOARDED: "person.onboarded",
  PERSON_OFFBOARDED: "person.offboarded",
  CATALOG_CHANGED: "catalog.changed",
  SETTINGS_CHANGED: "settings.changed",
  SETUP_COMPLETED: "setup.completed",
  GROUP_CREATED: "group.created",
  GROUP_ROLES_CHANGED: "group.roles_changed",
  ROLE_GRANTED: "role.granted",
  ROLE_REVOKED: "role.revoked",
  USER_BLOCKED: "user.blocked",
  USER_UNBLOCKED: "user.unblocked",
  USER_SESSIONS_REVOKED: "user.sessions_revoked",
  FIRST_ADMIN_BOOTSTRAPPED: "admin.bootstrapped",
  CLI_COMMAND_EXECUTED: "cli.command",
  ADMIN_SIGNED_IN: "admin.sign_in",
  ADMIN_LOGIN_LINK_ISSUED: "admin.login_link_issued",
  ADMIN_LOGIN_LINK_USED: "admin.login_link_used",
  ADMIN_LOGIN_LINK_FAILED: "admin.login_link_failed",
  AUTH_ACCOUNT_LINKED: "auth_account.linked",
  AUTH_ACCOUNT_UNLINKED: "auth_account.unlinked",
  IMPORT_APPLIED: "import.applied",
  EXTERNAL_ACCOUNT_LINKED: "external_account.linked",
  EXTERNAL_ACCOUNT_UNLINKED: "external_account.unlinked",
  PERSON_REACTIVATED: "person.reactivated",
  PERSON_UPDATED: "person.updated",
  PERSON_MERGED: "person.merged",
  DRIFT_ENFORCE_ENQUEUED: "drift.enforce_enqueued",
  DRIFT_ENFORCE_SKIPPED: "drift.enforce_skipped",
  DRIFT_RESOLVED: "drift.resolved",
  CONNECTOR_SERVICE_ACCOUNT_OP: "connector.service_account",
  SSH_CERTIFICATE_ISSUED: "ssh_certificate.issued",
  VPN_PROFILE_ISSUED: "vpn_profile.issued",
  APPLICATION_CREATED: "application.created",
  APPLICATION_UPDATED: "application.updated",
  APPLICATION_DELETED: "application.deleted",
  APPLICATION_ASSIGNED: "application.assigned",
  PANEL_SYSTEM_CREATED: "panel_system.created",
  PANEL_SYSTEM_CHANGED: "panel_system.changed",
  PANEL_SYSTEM_ENABLED: "panel_system.enabled",
  PANEL_SYSTEM_DISABLED: "panel_system.disabled",
  RECERTIFICATION_CAMPAIGN_CREATED: "recertification.campaign_created",
  RECERTIFICATION_CAMPAIGN_COMPLETED: "recertification.campaign_completed",
  RECERTIFICATION_CAMPAIGN_CANCELLED: "recertification.campaign_cancelled",
  RECERTIFICATION_ITEM_DECIDED: "recertification.item_decided",
  AGENT_CREDENTIAL_ISSUED: "agent_credential.issued",
  AGENT_CREDENTIAL_REVOKED: "agent_credential.revoked",
} as const;

export type AuditAction = (typeof AUDIT_ACTION)[keyof typeof AUDIT_ACTION];

export const AUDIT_ACTIONS = [
  AUDIT_ACTION.REQUEST_SENT,
  AUDIT_ACTION.REQUEST_CANCELLED,
  AUDIT_ACTION.REQUEST_ITEM_CANCELLED,
  AUDIT_ACTION.REQUEST_AUTO_CANCELLED,
  AUDIT_ACTION.DECISION_RECORDED,
  AUDIT_ACTION.GRANT_ACTIVATED,
  AUDIT_ACTION.GRANT_CLOSED,
  AUDIT_ACTION.GRANT_EXTENDED,
  AUDIT_ACTION.GRANT_LEVEL_CHANGED,
  AUDIT_ACTION.GRANT_FAILED,
  AUDIT_ACTION.GRANT_RETRIED,
  AUDIT_ACTION.GRANT_REVOKED,
  AUDIT_ACTION.PERSON_ONBOARDED,
  AUDIT_ACTION.PERSON_OFFBOARDED,
  AUDIT_ACTION.CATALOG_CHANGED,
  AUDIT_ACTION.SETTINGS_CHANGED,
  AUDIT_ACTION.SETUP_COMPLETED,
  AUDIT_ACTION.GROUP_CREATED,
  AUDIT_ACTION.GROUP_ROLES_CHANGED,
  AUDIT_ACTION.ROLE_GRANTED,
  AUDIT_ACTION.ROLE_REVOKED,
  AUDIT_ACTION.USER_BLOCKED,
  AUDIT_ACTION.USER_UNBLOCKED,
  AUDIT_ACTION.USER_SESSIONS_REVOKED,
  AUDIT_ACTION.FIRST_ADMIN_BOOTSTRAPPED,
  AUDIT_ACTION.CLI_COMMAND_EXECUTED,
  AUDIT_ACTION.ADMIN_SIGNED_IN,
  AUDIT_ACTION.ADMIN_LOGIN_LINK_ISSUED,
  AUDIT_ACTION.ADMIN_LOGIN_LINK_USED,
  AUDIT_ACTION.ADMIN_LOGIN_LINK_FAILED,
  AUDIT_ACTION.AUTH_ACCOUNT_LINKED,
  AUDIT_ACTION.AUTH_ACCOUNT_UNLINKED,
  AUDIT_ACTION.IMPORT_APPLIED,
  AUDIT_ACTION.EXTERNAL_ACCOUNT_LINKED,
  AUDIT_ACTION.EXTERNAL_ACCOUNT_UNLINKED,
  AUDIT_ACTION.PERSON_REACTIVATED,
  AUDIT_ACTION.PERSON_UPDATED,
  AUDIT_ACTION.PERSON_MERGED,
  AUDIT_ACTION.DRIFT_ENFORCE_ENQUEUED,
  AUDIT_ACTION.DRIFT_ENFORCE_SKIPPED,
  AUDIT_ACTION.DRIFT_RESOLVED,
  AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP,
  AUDIT_ACTION.SSH_CERTIFICATE_ISSUED,
  AUDIT_ACTION.VPN_PROFILE_ISSUED,
  AUDIT_ACTION.APPLICATION_CREATED,
  AUDIT_ACTION.APPLICATION_UPDATED,
  AUDIT_ACTION.APPLICATION_DELETED,
  AUDIT_ACTION.APPLICATION_ASSIGNED,
  AUDIT_ACTION.PANEL_SYSTEM_CREATED,
  AUDIT_ACTION.PANEL_SYSTEM_CHANGED,
  AUDIT_ACTION.PANEL_SYSTEM_ENABLED,
  AUDIT_ACTION.PANEL_SYSTEM_DISABLED,
  AUDIT_ACTION.RECERTIFICATION_CAMPAIGN_CREATED,
  AUDIT_ACTION.RECERTIFICATION_CAMPAIGN_COMPLETED,
  AUDIT_ACTION.RECERTIFICATION_CAMPAIGN_CANCELLED,
  AUDIT_ACTION.RECERTIFICATION_ITEM_DECIDED,
  AUDIT_ACTION.AGENT_CREDENTIAL_ISSUED,
  AUDIT_ACTION.AGENT_CREDENTIAL_REVOKED,
] as const;

export const auditActionSchema = z.enum(AUDIT_ACTIONS);

export const AUDIT_OBJECT_TYPE = {
  PERSON: "person",
  TARGET_SYSTEM: "target_system",
  EXTERNAL_ACCOUNT: "external_account",
  ENTITLEMENT: "entitlement",
  AUTH_USER: "auth_user",
  REQUEST: "request",
  REQUEST_ITEM: "request_item",
  ACCESS_GRANT: "access_grant",
  DRIFT_EVENT: "drift_event",
  SETTING: "setting",
  CLI: "cli",
  SSH_CERTIFICATE: "ssh_certificate",
  VPN_DEVICE: "vpn_device",
  APPLICATION: "application",
  RECERTIFICATION_CAMPAIGN: "recertification_campaign",
  RECERTIFICATION_ITEM: "recertification_item",
  AGENT_CREDENTIAL: "agent_credential",
} as const;

export type AuditObjectType = (typeof AUDIT_OBJECT_TYPE)[keyof typeof AUDIT_OBJECT_TYPE];

export const AUDIT_OBJECT_TYPES = [
  AUDIT_OBJECT_TYPE.PERSON,
  AUDIT_OBJECT_TYPE.TARGET_SYSTEM,
  AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT,
  AUDIT_OBJECT_TYPE.ENTITLEMENT,
  AUDIT_OBJECT_TYPE.AUTH_USER,
  AUDIT_OBJECT_TYPE.REQUEST,
  AUDIT_OBJECT_TYPE.REQUEST_ITEM,
  AUDIT_OBJECT_TYPE.ACCESS_GRANT,
  AUDIT_OBJECT_TYPE.DRIFT_EVENT,
  AUDIT_OBJECT_TYPE.SETTING,
  AUDIT_OBJECT_TYPE.CLI,
  AUDIT_OBJECT_TYPE.SSH_CERTIFICATE,
  AUDIT_OBJECT_TYPE.VPN_DEVICE,
  AUDIT_OBJECT_TYPE.APPLICATION,
  AUDIT_OBJECT_TYPE.RECERTIFICATION_CAMPAIGN,
  AUDIT_OBJECT_TYPE.RECERTIFICATION_ITEM,
  AUDIT_OBJECT_TYPE.AGENT_CREDENTIAL,
] as const;

export const auditObjectTypeSchema = z.enum(AUDIT_OBJECT_TYPES);

export const auditListQuerySchema = createListQuerySchema({
  filters: {
    from: queryDateOrDatetimeSchema,
    to: queryDateOrDatetimeSchema,
    actor: optionalQueryString,
    actorKind: actorKindSchema.optional(),
    action: auditActionSchema.optional(),
    objectType: auditObjectTypeSchema.optional(),
    objectId: optionalQueryPositiveId,
    correlationId: z.uuid().optional(),
  },
});
export type AuditListQuery = z.infer<typeof auditListQuerySchema>;

export const auditEventSchema = z.object({
  id: positiveIdSchema,
  occurredAt: isoDatetimeSchema,
  actorKind: actorKindSchema,
  actorId: positiveIdSchema.optional(),
  actorLogin: z.string().min(1),
  action: auditActionSchema,
  objectType: auditObjectTypeSchema,
  objectId: positiveIdSchema.optional(),
  correlationId: z.uuid().optional(),
  details: z.record(z.string(), z.unknown()),
});
export type AuditEvent = z.infer<typeof auditEventSchema>;

export const auditListResponseSchema = createListResponseSchema(auditEventSchema);
export type AuditListResponse = z.infer<typeof auditListResponseSchema>;

export const metricsReportQuerySchema = z.object({
  from: queryDateOrDatetimeSchema,
  to: queryDateOrDatetimeSchema,
  format: z.enum(["json", "csv"]).optional(),
});
export type MetricsReportQuery = z.infer<typeof metricsReportQuerySchema>;

const durationStatsSchema = z.object({
  medianMs: z.number().nonnegative().nullable(),
  p90Ms: z.number().nonnegative().nullable(),
  maxMs: z.number().nonnegative().nullable(),
});
export type DurationStats = z.infer<typeof durationStatsSchema>;

export const metricsReportResponseSchema = z.object({
  period: z.object({
    from: isoDatetimeSchema.nullable(),
    to: isoDatetimeSchema.nullable(),
  }),
  requestToGrantDuration: durationStatsSchema,
  approvalToGrantDuration: durationStatsSchema,
  activeGrants: z.object({
    total: z.number().int().nonnegative(),
    withExpiry: z.number().int().nonnegative(),
    perpetual: z.number().int().nonnegative(),
  }),
  approverCoverage: z.object({
    requestTotal: z.number().int().nonnegative(),
    requestWithApprover: z.number().int().nonnegative(),
    importedTotal: z.number().int().nonnegative(),
  }),
  revocationDuration: z.object({
    expiryMedianMs: z.number().nonnegative().nullable(),
    offboardingMedianMs: z.number().nonnegative().nullable(),
  }),
  driftByWeek: z.array(
    z.object({
      weekStart: z.string().min(1),
      extra: z.number().int().nonnegative(),
      missing: z.number().int().nonnegative(),
      object: z.number().int().nonnegative(),
    }),
  ),
  catalogChangesCount: z.number().int().nonnegative(),
  importCounts: z.object({
    orphans: z.number().int().nonnegative(),
    extra: z.number().int().nonnegative(),
  }),
  manualStepsPerRequest: z.number().nonnegative(),
  baseline: z.record(z.string(), z.number().nonnegative()).optional(),
});
export type MetricsReportResponse = z.infer<typeof metricsReportResponseSchema>;
