import { NOTIFY_EMAIL_CHANNEL } from "@dopusk/config";
import {
  formatDate,
  formatNumber,
  formatUnitDays,
  getCatalog,
  getReasonText,
  type Locale,
  type ReasonGroup,
  type TranslationKey,
  translate,
} from "@dopusk/i18n";
import {
  isNotificationEventName,
  type NotificationEventName,
  type NotificationPayloadMap,
  parseNotificationPayload,
} from "./events";

export interface RenderedNotification {
  readonly event: NotificationEventName;
  readonly channel: string;
  readonly locale: Locale;
  readonly title: string;
  readonly body: string;
  readonly linkLabel: string;
  readonly link: string;
  readonly message: string;
  readonly occurredAt: string;
}

export interface RenderNotificationInput {
  readonly event: string;
  readonly payload: unknown;
  readonly channel: string;
  readonly baseUrl: string;
  readonly locale: Locale;
  readonly occurredAt: Date;
}

function buildUiLink(baseUrl: string, relativePath: string): string {
  const normalizedBase = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  const normalizedPath = relativePath.startsWith("/") ? relativePath.slice(1) : relativePath;
  return new URL(normalizedPath, normalizedBase).toString();
}

function formatTerm(expiresAt: string | null | undefined, locale: Locale): string {
  if (!expiresAt) {
    return translate(locale, "notify.term.perpetual");
  }
  return translate(locale, "notify.term.until", {
    date: formatDate(expiresAt, locale, "long"),
  });
}

function resolveReasonAction(locale: Locale, group: ReasonGroup, code: string): string | undefined {
  const catalog = getCatalog(locale);
  const reasonKey = `reason.${group}.${code}` as TranslationKey;
  if (!(reasonKey in catalog)) {
    return catalog["reason.connector.unknown.action"];
  }
  const actionKey = `reason.${group}.${code}.action` as TranslationKey;
  return actionKey in catalog ? catalog[actionKey] : undefined;
}

const SYSTEM_PERIOD_PARAMS = new Set(["date", "expires", "term", "action"]);

function renderBody(
  locale: Locale,
  key: TranslationKey,
  params: Record<string, string | number | undefined>,
): string {
  let template: string = getCatalog(locale)[key];
  if ("action" in params && params.action === undefined) {
    template = template.replace(/\s*\{action\}[.。]?/g, "");
  }
  return template.replace(/\{([A-Za-z0-9_]+)\}([.。]?)/g, (full, name: string, dot: string) => {
    const val = params[name];
    if (val === undefined) {
      return full;
    }
    const text = String(val);
    if (dot && SYSTEM_PERIOD_PARAMS.has(name) && text.endsWith(dot)) {
      return text;
    }
    return `${text}${dot}`;
  });
}

function renderByEvent<K extends NotificationEventName>(
  event: K,
  payload: NotificationPayloadMap[K],
  locale: Locale,
  baseUrl: string,
  channel: string,
): { title: string; body: string; linkLabel: string; link: string } {
  switch (event) {
    case "request.awaiting_approval": {
      const p = payload as NotificationPayloadMap["request.awaiting_approval"];
      return {
        title: translate(locale, "notify.request.awaiting_approval.title", {
          resource: p.resource,
        }),
        body: renderBody(locale, "notify.request.awaiting_approval.body", {
          person: p.requesterName,
          term: formatTerm(p.expiresAt, locale),
          step: formatNumber(p.step, locale),
          total: formatNumber(p.totalSteps, locale),
        }),
        linkLabel: translate(locale, "notify.link.openRequest"),
        link: buildUiLink(baseUrl, `/requests/${p.requestId}`),
      };
    }
    case "item.approved": {
      const p = payload as NotificationPayloadMap["item.approved"];
      return {
        title: translate(locale, "notify.item.approved.title", { resource: p.resource }),
        body: renderBody(locale, "notify.item.approved.body", {
          person: p.approverName,
          date: formatDate(p.decidedAt, locale, "long"),
        }),
        linkLabel: translate(locale, "notify.link.openRequest"),
        link: buildUiLink(baseUrl, `/requests/${p.requestId}`),
      };
    }
    case "item.rejected": {
      const p = payload as NotificationPayloadMap["item.rejected"];
      return {
        title: translate(locale, "notify.item.rejected.title", { resource: p.resource }),
        body: renderBody(locale, "notify.item.rejected.body", {
          person: p.approverName,
          date: formatDate(p.decidedAt, locale, "long"),
          comment: p.comment,
        }),
        linkLabel: translate(locale, "notify.link.openRequest"),
        link: buildUiLink(baseUrl, `/requests/${p.requestId}`),
      };
    }
    case "grant.active": {
      const p = payload as NotificationPayloadMap["grant.active"];
      const body = renderBody(locale, "notify.grant.active.body", {
        person: p.recipientName,
        term: formatTerm(p.expiresAt, locale),
      });
      return {
        title: translate(locale, "notify.grant.active.title", { resource: p.resource }),
        body:
          p.connectorType === "github" && channel === NOTIFY_EMAIL_CHANNEL
            ? `${body} ${translate(locale, "github.invitation.email")}`
            : body,
        linkLabel: translate(locale, "notify.link.openMyAccess"),
        link: buildUiLink(baseUrl, "/access"),
      };
    }
    case "grant.level_change_failed": {
      const p = payload as NotificationPayloadMap["grant.level_change_failed"];
      return {
        title: translate(locale, "notify.grant.level_change_failed.title", {
          resource: p.resource,
        }),
        body: renderBody(locale, "notify.grant.level_change_failed.body", {
          reason: getReasonText(locale, "connector", p.reasonCode),
        }),
        linkLabel: translate(locale, "notify.link.openRequest"),
        link: buildUiLink(baseUrl, `/requests/${p.requestId}`),
      };
    }
    case "grant.failed": {
      const p = payload as NotificationPayloadMap["grant.failed"];
      return {
        title: translate(locale, "notify.grant.failed.title", { resource: p.resource }),
        body: renderBody(locale, "notify.grant.failed.body", {
          person: p.recipientName,
          date: formatDate(p.occurredAt, locale, "long"),
          reason: getReasonText(locale, "connector", p.reasonCode),
          action: resolveReasonAction(locale, "connector", p.reasonCode),
        }),
        linkLabel: translate(locale, "notify.link.openRequest"),
        link: buildUiLink(baseUrl, `/requests/${p.requestId}`),
      };
    }
    case "revoke.failed": {
      const p = payload as NotificationPayloadMap["revoke.failed"];
      return {
        title: translate(locale, "notify.revoke.failed.title", { resource: p.resource }),
        body: renderBody(locale, "notify.revoke.failed.body", {
          person: p.holderName,
          date: formatDate(p.occurredAt, locale, "long"),
          reason: getReasonText(locale, "connector", p.reasonCode),
          action: resolveReasonAction(locale, "connector", p.reasonCode),
        }),
        linkLabel: translate(locale, "notify.link.openPerson"),
        link: buildUiLink(baseUrl, `/people/${p.personId}`),
      };
    }
    case "grant.expiry_reminder": {
      const p = payload as NotificationPayloadMap["grant.expiry_reminder"];
      return {
        title: translate(locale, "notify.grant.expiry_reminder.title", {
          days: formatUnitDays(p.daysRemaining, locale),
          resource: p.resource,
        }),
        body: renderBody(locale, "notify.grant.expiry_reminder.body", {
          person: p.holderName,
          date: formatDate(p.expiresAt, locale, "long"),
        }),
        linkLabel: translate(locale, "notify.link.openMyAccess"),
        link: buildUiLink(baseUrl, `/access?extend=${p.grantId}`),
      };
    }
    case "grant.revoked": {
      const p = payload as NotificationPayloadMap["grant.revoked"];
      return {
        title: translate(locale, "notify.grant.revoked.title", { resource: p.resource }),
        body: renderBody(locale, "notify.grant.revoked.body", {
          person: p.holderName,
          date: formatDate(p.revokedAt, locale, "long"),
          reason: getReasonText(locale, "revoke", p.reasonCode),
        }),
        linkLabel: translate(locale, "notify.link.openMyAccess"),
        link: buildUiLink(baseUrl, "/access"),
      };
    }
    case "request.auto_cancelled": {
      const p = payload as NotificationPayloadMap["request.auto_cancelled"];
      const daysText = formatUnitDays(p.days, locale);
      return {
        title: translate(locale, "notify.request.auto_cancelled.title", {
          request: String(p.requestId),
        }),
        body: renderBody(locale, "notify.request.auto_cancelled.body", {
          person: p.requesterName,
          date: formatDate(p.cancelledAt, locale, "long"),
          reason: getReasonText(locale, "cancel", "auto_cancel_timeout", { days: daysText }),
          action: resolveReasonAction(locale, "cancel", "auto_cancel_timeout"),
        }),
        linkLabel: translate(locale, "notify.link.openRequest"),
        link: buildUiLink(baseUrl, `/requests/${p.requestId}`),
      };
    }
    case "offboarding.completed": {
      const p = payload as NotificationPayloadMap["offboarding.completed"];
      return {
        title: translate(locale, "notify.offboarding.completed.title", { person: p.personName }),
        body: renderBody(locale, "notify.offboarding.completed.body", {
          date: formatDate(p.completedAt, locale, "long"),
          revokedCount: formatNumber(p.revokedCount, locale),
          failedCount: formatNumber(p.failedCount, locale),
        }),
        linkLabel: translate(locale, "notify.link.openPerson"),
        link: buildUiLink(baseUrl, `/people/${p.personId}?tab=offboarding`),
      };
    }
    case "drift.detected": {
      const p = payload as NotificationPayloadMap["drift.detected"];
      return {
        title: translate(locale, "notify.drift.detected.title", { system: p.systemName }),
        body: renderBody(locale, "notify.drift.detected.body", {
          date: formatDate(p.detectedAt, locale, "long"),
          extraCount: formatNumber(p.extraCount, locale),
          missingCount: formatNumber(p.missingCount, locale),
          objectCount: formatNumber(p.objectCount ?? 0, locale),
          accountCount: formatNumber(p.accountCount ?? 0, locale),
        }),
        linkLabel: translate(locale, "notify.link.openReconciliation"),
        link: buildUiLink(baseUrl, "/drift"),
      };
    }
    case "drift.extra_removed": {
      const p = payload as NotificationPayloadMap["drift.extra_removed"];
      return {
        title: translate(locale, "notify.drift.extra_removed.title", { resource: p.resource }),
        body: renderBody(locale, "notify.drift.extra_removed.body", {
          date: formatDate(p.resolvedAt, locale, "long"),
          person: p.personName,
          system: p.systemName,
        }),
        linkLabel: translate(locale, "notify.link.openReconciliation"),
        link: buildUiLink(baseUrl, "/drift"),
      };
    }
    case "drift.regrant_failed": {
      const p = payload as NotificationPayloadMap["drift.regrant_failed"];
      return {
        title: translate(locale, "notify.drift.regrant_failed.title", { resource: p.resource }),
        body: renderBody(locale, "notify.drift.regrant_failed.body", {
          date: formatDate(p.occurredAt, locale, "long"),
          reason: getReasonText(locale, "connector", p.reasonCode),
          system: p.systemName,
          action: resolveReasonAction(locale, "connector", p.reasonCode),
        }),
        linkLabel: translate(locale, "notify.link.openDrift"),
        link: buildUiLink(baseUrl, p.driftEventId ? `/drift?item=${p.driftEventId}` : "/drift"),
      };
    }
    case "drift.account_enabled": {
      const p = payload as NotificationPayloadMap["drift.account_enabled"];
      return {
        title: translate(locale, "notify.drift.account_enabled.title", { person: p.personName }),
        body: renderBody(locale, "notify.drift.account_enabled.body", {
          date: formatDate(p.resolvedAt, locale, "long"),
          system: p.systemName,
        }),
        linkLabel: translate(locale, "notify.link.openReconciliation"),
        link: buildUiLink(baseUrl, "/drift"),
      };
    }
    case "drift.account_disabled": {
      const p = payload as NotificationPayloadMap["drift.account_disabled"];
      return {
        title: translate(locale, "notify.drift.account_disabled.title", { person: p.personName }),
        body: renderBody(locale, "notify.drift.account_disabled.body", {
          date: formatDate(p.resolvedAt, locale, "long"),
          system: p.systemName,
        }),
        linkLabel: translate(locale, "notify.link.openReconciliation"),
        link: buildUiLink(baseUrl, "/drift"),
      };
    }
    case "drift.account_failed": {
      const p = payload as NotificationPayloadMap["drift.account_failed"];
      return {
        title: translate(locale, "notify.drift.account_failed.title", { person: p.personName }),
        body: renderBody(locale, "notify.drift.account_failed.body", {
          date: formatDate(p.occurredAt, locale, "long"),
          reason: getReasonText(locale, "connector", p.reasonCode),
          system: p.systemName,
          action: resolveReasonAction(locale, "connector", p.reasonCode),
        }),
        linkLabel: translate(locale, "notify.link.openDrift"),
        link: buildUiLink(baseUrl, p.driftEventId ? `/drift?item=${p.driftEventId}` : "/drift"),
      };
    }
    case "secret.expiring": {
      const p = payload as NotificationPayloadMap["secret.expiring"];
      return {
        title: translate(locale, "notify.secret.expiring.title", {
          days: formatUnitDays(p.daysRemaining, locale),
          system: p.systemName,
        }),
        body: renderBody(locale, "notify.secret.expiring.body", {
          credentialName: p.credentialName,
          date: formatDate(p.expiresAt, locale, "long"),
        }),
        linkLabel: translate(locale, "notify.link.openSecretRunbook"),
        link: buildUiLink(baseUrl, p.linkPath ?? "/admin/systems"),
      };
    }
    case "secret.rejected": {
      const p = payload as NotificationPayloadMap["secret.rejected"];
      return {
        title: translate(locale, "notify.secret.rejected.title", { system: p.systemName }),
        body: renderBody(locale, "notify.secret.rejected.body", {
          system: p.systemName,
          credentialName: p.credentialName,
          date: formatDate(p.occurredAt, locale, "long"),
        }),
        linkLabel: translate(locale, "notify.link.openSystems"),
        link: buildUiLink(baseUrl, "/admin/systems"),
      };
    }
    case "database_password.issued": {
      const p = payload as NotificationPayloadMap["database_password.issued"];
      return {
        title: translate(locale, "notify.database_password.issued.title", { system: p.systemName }),
        body: renderBody(locale, "notify.database_password.issued.body", {
          username: p.username,
          date: formatDate(p.occurredAt, locale, "long"),
        }),
        linkLabel: translate(locale, "notify.link.openMyAccess"),
        link: buildUiLink(baseUrl, "/access"),
      };
    }
    case "vpn.device_created": {
      const p = payload as NotificationPayloadMap["vpn.device_created"];
      return {
        title: translate(locale, "notify.vpn.device_created.title", { resource: p.resource }),
        body: renderBody(locale, "notify.vpn.device_created.body", {
          deviceName: p.deviceName,
          date: formatDate(p.occurredAt, locale, "long"),
        }),
        linkLabel: translate(locale, "notify.link.openMyAccess"),
        link: buildUiLink(baseUrl, "/access"),
      };
    }
    case "vpn.profile_failed": {
      const p = payload as NotificationPayloadMap["vpn.profile_failed"];
      return {
        title: translate(locale, "notify.vpn.profile_failed.title", { resource: p.resource }),
        body: renderBody(locale, "notify.vpn.profile_failed.body", {
          date: formatDate(p.occurredAt, locale, "long"),
          reason: getReasonText(locale, "connector", p.reasonCode),
          action: resolveReasonAction(locale, "connector", p.reasonCode),
        }),
        linkLabel: translate(locale, "notify.link.openCatalog"),
        link: buildUiLink(baseUrl, `/admin/catalog/${p.entitlementId}`),
      };
    }
    case "role.granted": {
      const p = payload as NotificationPayloadMap["role.granted"];
      return {
        title: translate(locale, "notify.role.granted.title", { person: p.personName }),
        body: renderBody(locale, "notify.role.granted.body", {
          actor: p.actorName,
          date: formatDate(p.occurredAt, locale, "long"),
        }),
        linkLabel: translate(locale, "notify.link.openUsers"),
        link: buildUiLink(baseUrl, "/admin/users"),
      };
    }
    case "role.removed": {
      const p = payload as NotificationPayloadMap["role.removed"];
      return {
        title: translate(locale, "notify.role.removed.title", { person: p.personName }),
        body: renderBody(locale, "notify.role.removed.body", {
          actor: p.actorName,
          date: formatDate(p.occurredAt, locale, "long"),
        }),
        linkLabel: translate(locale, "notify.link.openUsers"),
        link: buildUiLink(baseUrl, "/admin/users"),
      };
    }
    case "role.first_admin": {
      const p = payload as NotificationPayloadMap["role.first_admin"];
      return {
        title: translate(locale, "notify.role.first_admin.title", { person: p.personName }),
        body: renderBody(locale, "notify.role.first_admin.body", {
          date: formatDate(p.occurredAt, locale, "long"),
        }),
        linkLabel: translate(locale, "notify.link.openUsers"),
        link: buildUiLink(baseUrl, "/admin/users"),
      };
    }
    case "cli.role_changed": {
      const p = payload as NotificationPayloadMap["cli.role_changed"];
      return {
        title: translate(locale, "notify.cli.role_changed.title", { person: p.personName }),
        body: renderBody(locale, "notify.cli.role_changed.body", {
          role: p.role,
          date: formatDate(p.occurredAt, locale, "long"),
        }),
        linkLabel: translate(locale, "notify.link.openUsers"),
        link: buildUiLink(baseUrl, "/admin/users"),
      };
    }
    case "cli.person_reactivated": {
      const p = payload as NotificationPayloadMap["cli.person_reactivated"];
      return {
        title: translate(locale, "notify.cli.person_reactivated.title", { person: p.personName }),
        body: renderBody(locale, "notify.cli.person_reactivated.body", {
          date: formatDate(p.occurredAt, locale, "long"),
        }),
        linkLabel: translate(locale, "notify.link.openPerson"),
        link: buildUiLink(baseUrl, `/people/${p.personId}`),
      };
    }
    case "account.linked": {
      const p = payload as NotificationPayloadMap["account.linked"];
      return {
        title: translate(locale, "notify.account.linked.title", { person: p.personName }),
        body: renderBody(locale, "notify.account.linked.body", {
          actor: p.actorName,
          account: p.accountLogin,
          system: p.systemName,
          date: formatDate(p.occurredAt, locale, "long"),
        }),
        linkLabel: translate(locale, "notify.link.openPerson"),
        link: buildUiLink(baseUrl, `/people/${p.personId}`),
      };
    }
    case "account.failed": {
      const p = payload as NotificationPayloadMap["account.failed"];
      return {
        title: translate(locale, "notify.account.failed.title", { person: p.personName }),
        body: renderBody(locale, "notify.account.failed.body", {
          system: p.systemName,
          date: formatDate(p.occurredAt, locale, "long"),
          reason: getReasonText(locale, "connector", p.reasonCode),
          action: resolveReasonAction(locale, "connector", p.reasonCode),
        }),
        linkLabel: translate(locale, "notify.link.openPerson"),
        link: buildUiLink(baseUrl, `/people/${p.personId}`),
      };
    }
    case "drift.accepted": {
      const p = payload as NotificationPayloadMap["drift.accepted"];
      return {
        title: translate(locale, "notify.drift.accepted.title", { resource: p.resource }),
        body: renderBody(locale, "notify.drift.accepted.body", {
          actor: p.actorName,
          person: p.personName,
          date: formatDate(p.acceptedAt, locale, "long"),
        }),
        linkLabel: translate(locale, "notify.link.openReconciliation"),
        link: buildUiLink(baseUrl, "/drift"),
      };
    }
    case "entitlement.apply_failed": {
      const p = payload as NotificationPayloadMap["entitlement.apply_failed"];
      return {
        title: translate(locale, "notify.entitlement.apply_failed.title", {
          resource: p.resource,
        }),
        body: renderBody(locale, "notify.entitlement.apply_failed.body", {
          system: p.systemName,
          date: formatDate(p.occurredAt, locale, "long"),
          reason: getReasonText(locale, "connector", p.reasonCode),
          action: resolveReasonAction(locale, "connector", p.reasonCode),
        }),
        linkLabel: translate(locale, "notify.link.openCatalog"),
        link: buildUiLink(baseUrl, `/admin/catalog/${p.entitlementId}`),
      };
    }
    case "entitlement.roles_changed": {
      const p = payload as NotificationPayloadMap["entitlement.roles_changed"];
      return {
        title: translate(locale, "notify.entitlement.roles_changed.title", {
          resource: p.resource,
        }),
        body: renderBody(locale, "notify.entitlement.roles_changed.body", {
          actor: p.actorName,
          system: p.systemName,
          date: formatDate(p.changedAt, locale, "long"),
        }),
        linkLabel: translate(locale, "notify.link.openCatalog"),
        link: buildUiLink(baseUrl, "/catalog?tab=manage"),
      };
    }
    case "settings.changed": {
      const p = payload as NotificationPayloadMap["settings.changed"];
      return {
        title: translate(locale, "notify.settings.changed.title", { actor: p.actorName }),
        body: renderBody(locale, "notify.settings.changed.body", {
          date: formatDate(p.changedAt, locale, "long"),
          count: formatNumber(p.changedCount, locale),
        }),
        linkLabel: translate(locale, "notify.link.openSettings"),
        link: buildUiLink(baseUrl, "/admin/settings"),
      };
    }
    case "request.for_recipient": {
      const p = payload as NotificationPayloadMap["request.for_recipient"];
      return {
        title: translate(locale, "notify.request.for_recipient.title", { resource: p.resource }),
        body: renderBody(locale, "notify.request.for_recipient.body", {
          person: p.requesterName,
          term: formatTerm(p.expiresAt, locale),
          date: formatDate(p.requestedAt, locale, "long"),
        }),
        linkLabel: translate(locale, "notify.link.openRequest"),
        link: buildUiLink(baseUrl, `/requests/${p.requestId}`),
      };
    }
    case "item.cancelled_by_requester": {
      const p = payload as NotificationPayloadMap["item.cancelled_by_requester"];
      return {
        title: translate(locale, "notify.item.cancelled_by_requester.title", {
          resource: p.resource,
        }),
        body: renderBody(locale, "notify.item.cancelled_by_requester.body", {
          request: String(p.requestId),
          person: p.requesterName,
          date: formatDate(p.cancelledAt, locale, "long"),
        }),
        linkLabel: translate(locale, "notify.link.openRequest"),
        link: buildUiLink(baseUrl, `/requests/${p.requestId}`),
      };
    }
    case "item.cancelled_retired": {
      const p = payload as NotificationPayloadMap["item.cancelled_retired"];
      return {
        title: translate(locale, "notify.item.cancelled_retired.title", { resource: p.resource }),
        body: renderBody(locale, "notify.item.cancelled_retired.body", {
          date: formatDate(p.retiredAt, locale, "long"),
          request: String(p.requestId),
        }),
        linkLabel: translate(locale, "notify.link.openRequest"),
        link: buildUiLink(baseUrl, `/requests/${p.requestId}`),
      };
    }
    case "extension.cancelled_retired": {
      const p = payload as NotificationPayloadMap["extension.cancelled_retired"];
      return {
        title: translate(locale, "notify.extension.cancelled_retired.title", {
          resource: p.resource,
        }),
        body: renderBody(locale, "notify.extension.cancelled_retired.body", {
          date: formatDate(p.retiredAt, locale, "long"),
          expires: formatDate(p.expiresAt, locale, "long"),
        }),
        linkLabel: translate(locale, "notify.link.openRequest"),
        link: buildUiLink(baseUrl, `/requests/${p.requestId}`),
      };
    }
    case "item.cancelled_grant_revoked": {
      const p = payload as NotificationPayloadMap["item.cancelled_grant_revoked"];
      return {
        title: translate(locale, "notify.item.cancelled_grant_revoked.title", {
          resource: p.resource,
        }),
        body: renderBody(locale, "notify.item.cancelled_grant_revoked.body", {
          reason: getReasonText(locale, "cancel", "grant_revoked"),
        }),
        linkLabel: translate(locale, "notify.link.openRequest"),
        link: buildUiLink(baseUrl, `/requests/${p.requestId}`),
      };
    }
    case "extension.cancelled_grant_revoked": {
      const p = payload as NotificationPayloadMap["extension.cancelled_grant_revoked"];
      return {
        title: translate(locale, "notify.extension.cancelled_grant_revoked.title", {
          resource: p.resource,
        }),
        body: renderBody(locale, "notify.extension.cancelled_grant_revoked.body", {
          request: String(p.requestId),
          date: formatDate(p.cancelledAt, locale, "long"),
          reason: getReasonText(locale, "cancel", "grant_revoked"),
          action: resolveReasonAction(locale, "cancel", "grant_revoked"),
        }),
        linkLabel: translate(locale, "notify.link.openRequest"),
        link: buildUiLink(baseUrl, `/requests/${p.requestId}`),
      };
    }
    case "request.submitted": {
      const p = payload as NotificationPayloadMap["request.submitted"];
      return {
        title: translate(locale, "notify.request.submitted.title", {
          request: String(p.requestId),
        }),
        body: renderBody(locale, "notify.request.submitted.body", {
          person: p.beneficiaryName,
          date: formatDate(p.requestedAt, locale, "long"),
          resources: p.resources.join(", "),
        }),
        linkLabel: translate(locale, "notify.link.openRequest"),
        link: buildUiLink(baseUrl, `/requests/${p.requestId}`),
      };
    }
  }
}

export function renderNotification(input: RenderNotificationInput): RenderedNotification {
  if (!isNotificationEventName(input.event)) {
    throw new Error(`Unknown notification event: ${input.event}`);
  }
  const parsedPayload = parseNotificationPayload(input.event, input.payload);
  const { title, body, linkLabel, link } = renderByEvent(
    input.event,
    parsedPayload,
    input.locale,
    input.baseUrl,
    input.channel,
  );
  const message = `${title}\n${body}\n${linkLabel}: ${link}`;
  return {
    event: input.event,
    channel: input.channel,
    locale: input.locale,
    title,
    body,
    linkLabel,
    link,
    message,
    occurredAt: input.occurredAt.toISOString(),
  };
}
