import { type AuditEvent, positiveIdSchema } from "@dopusk/contract";
import { formatDateTime } from "@dopusk/i18n";
import { Button } from "@dopusk/ui";
import { Link } from "@tanstack/react-router";
import { useI18n } from "../../lib/i18n";
import { type EntityLinkViewer, linkInText, PersonLink } from "../links";
import {
  formatAuditFields,
  formatDetailValue,
  isExtensionAuditEvent,
  readNonEmptyString,
  resolveAuditObjectDisplay,
  resolveAuditObjectLink,
  resolveAuditReason,
} from "./auditFormat";

const HANDLED_DETAIL_KEYS = new Set([
  "reason",
  "comment",
  "before",
  "after",
  "previousExpiry",
  "newExpiry",
  "approvedBy",
  "personId",
  "personLogin",
  "personName",
  "requestId",
  "entitlementId",
  "entitlementName",
  "entitlementCode",
  "systemCode",
  "targetLogin",
]);

const SECRET_KEY_RE = /secret|token|password|credential|private|apikey|api_key/i;

export function getAuditHolder(details: AuditEvent["details"], t: ReturnType<typeof useI18n>["t"]) {
  const name = readNonEmptyString(details.personName);
  const login = readNonEmptyString(details.personLogin);
  const value = details.personId;
  const id = positiveIdSchema.safeParse(
    typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value,
  ).data;
  const label = name && login ? `${name} (${login})` : (name ?? login);
  const fullName = label ?? (id ? t("audit.object.numberPrefix", { id }) : undefined);
  return fullName ? { id, fullName } : undefined;
}

export interface AuditExpandedDetailsProps {
  event: AuditEvent;
  viewer: EntityLinkViewer;
  onShowRelated: (correlationId: string) => void;
}

export function AuditExpandedDetails({ event, viewer, onShowRelated }: AuditExpandedDetailsProps) {
  const { t, locale } = useI18n();
  const { details } = event;

  const objectDisplay = resolveAuditObjectDisplay(event, t);
  const objectLink = resolveAuditObjectLink(event);
  const reasonText = resolveAuditReason(details, locale);
  const commentText = readNonEmptyString(details.comment);
  const approvedBy = readNonEmptyString(details.approvedBy);
  const holder = getAuditHolder(details, t);
  const isAgent = event.actorKind === "agent";
  const actor = (
    <PersonLink
      person={{
        id: event.actorId,
        fullName: event.actorLogin,
        kind: isAgent ? "service" : undefined,
      }}
      viewer={viewer}
      variant="inline"
      avatarSize={24}
      className={isAgent ? undefined : "mono13"}
    />
  );

  const isExtension = isExtensionAuditEvent(event);
  const beforeVal = details.before !== undefined ? details.before : details.previousExpiry;
  const afterVal = details.after !== undefined ? details.after : details.newExpiry;
  const hasChange = beforeVal !== undefined || afterVal !== undefined;

  const extraEntries = Object.entries(details).filter(
    ([key, value]) =>
      !HANDLED_DETAIL_KEYS.has(key) &&
      !SECRET_KEY_RE.test(key) &&
      value !== undefined &&
      value !== null &&
      value !== "",
  );
  const changeLines = formatAuditFields(beforeVal, afterVal, locale, t);
  const extraLines = formatAuditFields(
    undefined,
    Object.fromEntries(extraEntries),
    locale,
    t,
    false,
  );
  const isObjectChange =
    (beforeVal !== null && typeof beforeVal === "object" && !Array.isArray(beforeVal)) ||
    (afterVal !== null && typeof afterVal === "object" && !Array.isArray(afterVal));

  return (
    <div className="sunk panel-b pad">
      <dl className="dl">
        <div>
          <dt>{t("audit.detail.occurredAt")}</dt>
          <dd className="mono13">{formatDateTime(event.occurredAt, locale, { seconds: true })}</dd>
        </div>

        <div>
          <dt>{t("audit.detail.performedBy")}</dt>
          <dd>
            {event.actorKind === "system" ? (
              <span>{t("audit.detail.performedByAuto", { login: event.actorLogin })}</span>
            ) : isAgent ? (
              linkInText(t("audit.detail.performedByAgent"), "login", actor)
            ) : (
              actor
            )}
          </dd>
        </div>

        <div>
          <dt>{t("audit.detail.object")}</dt>
          <dd>
            {objectLink ? (
              <Link to={objectLink as "/"} className="b">
                {objectDisplay.title}
              </Link>
            ) : (
              <span className="b">{objectDisplay.title}</span>
            )}
            {objectDisplay.subtitle ? (
              <span className="sm mu"> · {objectDisplay.subtitle}</span>
            ) : null}
          </dd>
        </div>

        {holder ? (
          <div>
            <dt>{t("audit.detail.holder")}</dt>
            <dd>
              <PersonLink person={holder} viewer={viewer} variant="inline" />
            </dd>
          </div>
        ) : null}

        {approvedBy ? (
          <div>
            <dt>{t("audit.detail.approvedBy")}</dt>
            <dd>{approvedBy}</dd>
          </div>
        ) : null}

        {isExtension && (beforeVal !== undefined || afterVal !== undefined) ? (
          <>
            {beforeVal !== undefined ? (
              <div>
                <dt>{t("audit.detail.previousExpiry")}</dt>
                <dd className="mono13">{formatDetailValue(beforeVal, locale)}</dd>
              </div>
            ) : null}
            {afterVal !== undefined ? (
              <div>
                <dt>{t("audit.detail.newExpiry")}</dt>
                <dd className="mono13">{formatDetailValue(afterVal, locale)}</dd>
              </div>
            ) : null}
          </>
        ) : hasChange ? (
          <div>
            <dt>{t("audit.detail.change")}</dt>
            <dd>
              {isObjectChange
                ? changeLines.map((line) => <div key={line}>{line}</div>)
                : beforeVal !== undefined && afterVal !== undefined
                  ? t("audit.detail.changeInline", {
                      before: formatDetailValue(beforeVal, locale),
                      after: formatDetailValue(afterVal, locale),
                    })
                  : beforeVal !== undefined
                    ? t("audit.detail.was", { value: formatDetailValue(beforeVal, locale) })
                    : t("audit.detail.now", { value: formatDetailValue(afterVal, locale) })}
            </dd>
          </div>
        ) : null}

        {reasonText ? (
          <div>
            <dt>{t("audit.detail.reason")}</dt>
            <dd>{reasonText}</dd>
          </div>
        ) : null}

        {commentText ? (
          <div>
            <dt>{t("audit.detail.comment")}</dt>
            <dd>{commentText}</dd>
          </div>
        ) : null}

        {extraEntries.length > 0 ? (
          <div>
            <dt>{t("audit.detail.extra")}</dt>
            <dd>
              {extraLines.map((line) => (
                <div key={line}>{line}</div>
              ))}
            </dd>
          </div>
        ) : null}

        <div>
          <dt>{t("audit.detail.eventId")}</dt>
          <dd>
            <span className="nom">
              {t("audit.object.numberMark")}
              <span className="mono">{event.id}</span>
            </span>
          </dd>
        </div>

        {event.correlationId ? (
          <div>
            <dt>{t("audit.detail.eventChain")}</dt>
            <dd className="row gap-ui-12 flex-wrap min-w-0">
              <span className="mono cut" title={event.correlationId}>
                {event.correlationId}
              </span>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  if (event.correlationId) {
                    onShowRelated(event.correlationId);
                  }
                }}
              >
                {t("audit.detail.showRelated")}
              </Button>
            </dd>
          </div>
        ) : null}
      </dl>
    </div>
  );
}
