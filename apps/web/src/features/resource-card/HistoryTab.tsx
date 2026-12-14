import type { AuditEvent } from "@dopusk/contract";
import { formatDateTime, type Locale } from "@dopusk/i18n";
import { getReasonText } from "@dopusk/i18n/client";
import { EmptyState, Panel, PanelBody, PanelFooter, PanelHeader, SkeletonRows } from "@dopusk/ui";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { getErrorDisplay } from "../../lib/errors";
import { useI18n } from "../../lib/i18n";
import { auditListQueryOptions, meQueryOptions } from "../../services";
import { getAuditHolder } from "../audit/AuditExpandedDetails";
import { resolveAuditActionLabel } from "../audit/auditFormat";
import { PersonLink } from "../links";
import { BlockErrorState } from "../shell/StateScreens";

export interface HistoryTabProps {
  entitlementId: number;
}

function getMarkerClass(event: AuditEvent): string | undefined {
  if (
    event.action.includes("failed") ||
    (event.action === "request_item.decided" && event.details.decision === "rejected")
  ) {
    return "e";
  }
  if (event.actorKind === "user") {
    return "h";
  }
  return undefined;
}

function resolveDetailReason(reason: string, locale: Locale): string {
  if (
    reason === "expired" ||
    reason === "manual" ||
    reason === "given_up" ||
    reason === "offboarding"
  ) {
    return getReasonText(locale, "revoke", reason);
  }
  if (
    reason === "author_cancelled" ||
    reason === "retired" ||
    reason === "auto_cancel_timeout" ||
    reason === "term_passed" ||
    reason === "already_granted" ||
    reason === "grant_revoked"
  ) {
    return getReasonText(locale, "cancel", reason);
  }
  if (
    reason === "account_missing" ||
    reason === "group_missing" ||
    reason === "role_missing" ||
    reason === "level_not_allowed" ||
    reason === "system_denied" ||
    reason === "protected_account" ||
    reason === "email_missing" ||
    reason === "email_mismatch" ||
    reason === "mail_not_configured" ||
    reason === "system_unavailable" ||
    reason === "unknown"
  ) {
    return getReasonText(locale, "connector", reason);
  }
  return reason;
}

export function HistoryTab({ entitlementId }: HistoryTabProps) {
  const { t, locale } = useI18n();
  const viewer = { me: useQuery(meQueryOptions()).data };
  const auditQuery = useQuery(
    auditListQueryOptions({
      objectType: "entitlement",
      objectId: entitlementId,
    }),
  );

  const events = useMemo(() => {
    const raw = auditQuery.data?.items ?? [];
    return [...raw].sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt));
  }, [auditQuery.data?.items]);

  return (
    <Panel>
      <PanelHeader
        title={t("resourceCard.history.title")}
        subtitle={t("resourceCard.history.subtitle")}
      />
      <PanelBody>
        {auditQuery.isLoading ? (
          <SkeletonRows rows={4} />
        ) : auditQuery.isError ? (
          <BlockErrorState
            description={getErrorDisplay(auditQuery.error, locale).description}
            onRetry={() => void auditQuery.refetch()}
          />
        ) : events.length === 0 ? (
          <EmptyState variant="inline" title={t("resourceCard.history.empty")} />
        ) : (
          <div>
            {events.map((ev) => {
              const holder = getAuditHolder(ev.details, t);
              const targetLogin =
                typeof ev.details.targetLogin === "string" ? ev.details.targetLogin : undefined;
              const reasonRaw =
                typeof ev.details.reason === "string" ? ev.details.reason : undefined;
              const commentRaw =
                typeof ev.details.comment === "string" ? ev.details.comment : undefined;
              const beforeVal =
                typeof ev.details.before === "string" ? ev.details.before : undefined;
              const afterVal = typeof ev.details.after === "string" ? ev.details.after : undefined;

              const parts: string[] = [];
              if (reasonRaw) {
                parts.push(
                  t("resourceCard.history.reasonPrefix", {
                    reason: resolveDetailReason(reasonRaw, locale),
                  }),
                );
              }
              if (beforeVal && afterVal) {
                parts.push(
                  t("resourceCard.history.changePrefix", {
                    before: beforeVal,
                    after: afterVal,
                  }),
                );
              }
              if (commentRaw) {
                parts.push(commentRaw);
              }

              return (
                <div key={ev.id} className="jr">
                  <div className="tm">{formatDateTime(ev.occurredAt, locale)}</div>
                  <div className="mk">
                    <i className={getMarkerClass(ev)} />
                  </div>
                  <div className="tx">
                    <div className="row gap-ui-8 flex-wrap">
                      <span className="b">{resolveAuditActionLabel(ev.action, t)}</span>
                      {holder ? (
                        <PersonLink person={holder} viewer={viewer} variant="inline" />
                      ) : targetLogin ? (
                        <span className="mono">{targetLogin}</span>
                      ) : null}
                    </div>
                    <span className="sm mu">
                      <span className="m-inline mono">
                        {formatDateTime(ev.occurredAt, locale)}
                        {"\u00a0· "}
                      </span>
                      {ev.actorKind === "system" ? (
                        t("resourceCard.history.actorAuto")
                      ) : (
                        <PersonLink
                          person={{ id: ev.actorId, fullName: ev.actorLogin }}
                          viewer={viewer}
                          variant="inline"
                        />
                      )}
                      {parts.length > 0 ? `\u00a0· ${parts.join("\u00a0· ")}` : null}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </PanelBody>
      {events.length > 0 ? (
        <PanelFooter count={t("catalogAdmin.footerCount", { count: events.length })} />
      ) : null}
    </Panel>
  );
}
