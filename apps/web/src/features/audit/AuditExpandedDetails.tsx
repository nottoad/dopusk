import { type AuditEvent, positiveIdSchema } from "@dopusk/contract";
import { formatDateTime } from "@dopusk/i18n";
import { Button } from "@dopusk/ui";
import { Link } from "@tanstack/react-router";
import { useI18n } from "../../lib/i18n";
import { type EntityLinkViewer, linkInText, PersonLink, ResourceLink, SystemLink } from "../links";
import {
  formatAuditFields,
  formatChangeDetailValue,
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
  "previousExpiresAt",
  "expiresAt",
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
  "transferredSystemOwnerships",
  "transferredEntitlementOwnerships",
  "transferredServiceIdentities",
]);

interface SystemOwnershipTransferDetail {
  systemId?: number;
  systemCode?: string;
  systemName?: string;
  toPersonId?: number;
  toPersonLogin?: string;
  toPersonName?: string;
}

interface EntitlementOwnershipTransferDetail {
  entitlementId?: number;
  entitlementCode?: string;
  entitlementName?: string;
  toPersonId?: number;
  toPersonLogin?: string;
  toPersonName?: string;
}

interface ServiceIdentityOwnershipTransferDetail {
  personId?: number;
  personLogin?: string;
  personName?: string;
  toPersonId?: number;
  toPersonLogin?: string;
  toPersonName?: string;
}

function readOptionalPositiveId(value: unknown): number | undefined {
  return positiveIdSchema.safeParse(
    typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value,
  ).data;
}

function readSystemOwnershipTransfers(value: unknown): SystemOwnershipTransferDetail[] {
  if (!Array.isArray(value)) return [];
  const items: SystemOwnershipTransferDetail[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const systemId = readOptionalPositiveId(record.systemId);
    const systemCode = readNonEmptyString(record.systemCode);
    const systemName = readNonEmptyString(record.systemName);
    const toPersonId = readOptionalPositiveId(record.toPersonId);
    const toPersonLogin = readNonEmptyString(record.toPersonLogin);
    const toPersonName = readNonEmptyString(record.toPersonName);
    if (!systemCode && !systemName && systemId === undefined) continue;
    if (toPersonId === undefined && !toPersonLogin && !toPersonName) continue;
    items.push({ systemId, systemCode, systemName, toPersonId, toPersonLogin, toPersonName });
  }
  return items;
}

function readEntitlementOwnershipTransfers(value: unknown): EntitlementOwnershipTransferDetail[] {
  if (!Array.isArray(value)) return [];
  const items: EntitlementOwnershipTransferDetail[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const entitlementId = readOptionalPositiveId(record.entitlementId);
    const entitlementCode = readNonEmptyString(record.entitlementCode);
    const entitlementName = readNonEmptyString(record.entitlementName);
    const toPersonId = readOptionalPositiveId(record.toPersonId);
    const toPersonLogin = readNonEmptyString(record.toPersonLogin);
    const toPersonName = readNonEmptyString(record.toPersonName);
    if (entitlementId === undefined && !entitlementName && !entitlementCode) continue;
    if (toPersonId === undefined && !toPersonLogin && !toPersonName) continue;
    items.push({
      entitlementId,
      entitlementCode,
      entitlementName,
      toPersonId,
      toPersonLogin,
      toPersonName,
    });
  }
  return items;
}

function readServiceIdentityOwnershipTransfers(
  value: unknown,
): ServiceIdentityOwnershipTransferDetail[] {
  if (!Array.isArray(value)) return [];
  const items: ServiceIdentityOwnershipTransferDetail[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const personId = readOptionalPositiveId(record.personId);
    const personLogin = readNonEmptyString(record.personLogin);
    const personName = readNonEmptyString(record.personName);
    const toPersonId = readOptionalPositiveId(record.toPersonId);
    const toPersonLogin = readNonEmptyString(record.toPersonLogin);
    const toPersonName = readNonEmptyString(record.toPersonName);
    if (personId === undefined && !personName && !personLogin) continue;
    if (toPersonId === undefined && !toPersonLogin && !toPersonName) continue;
    items.push({
      personId,
      personLogin,
      personName,
      toPersonId,
      toPersonLogin,
      toPersonName,
    });
  }
  return items;
}

function formatTransferRecipient(
  item: { toPersonId?: number; toPersonLogin?: string; toPersonName?: string },
  t: ReturnType<typeof useI18n>["t"],
): string {
  if (item.toPersonName && item.toPersonLogin) {
    return `${item.toPersonName} (${item.toPersonLogin})`;
  }
  return (
    item.toPersonName ??
    item.toPersonLogin ??
    (item.toPersonId !== undefined ? t("audit.object.numberPrefix", { id: item.toPersonId }) : "")
  );
}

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
  const beforeIsExpiry = details.before === undefined;
  const afterIsExpiry = details.after === undefined;
  const beforeVal = beforeIsExpiry
    ? (details.previousExpiresAt ?? details.previousExpiry)
    : details.before;
  const afterVal = afterIsExpiry ? (details.expiresAt ?? details.newExpiry) : details.after;
  const hasChange = beforeVal !== undefined || afterVal !== undefined;
  const systemOwnershipTransfers = readSystemOwnershipTransfers(
    details.transferredSystemOwnerships,
  );
  const entitlementOwnershipTransfers = readEntitlementOwnershipTransfers(
    details.transferredEntitlementOwnerships,
  );
  const serviceIdentityOwnershipTransfers = readServiceIdentityOwnershipTransfers(
    details.transferredServiceIdentities,
  );
  const hasOwnershipTransfers =
    systemOwnershipTransfers.length > 0 ||
    entitlementOwnershipTransfers.length > 0 ||
    serviceIdentityOwnershipTransfers.length > 0;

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
                <dd className="mono13">
                  {formatChangeDetailValue(beforeVal, beforeIsExpiry, locale, t)}
                </dd>
              </div>
            ) : null}
            {afterVal !== undefined ? (
              <div>
                <dt>{t("audit.detail.newExpiry")}</dt>
                <dd className="mono13">
                  {formatChangeDetailValue(afterVal, afterIsExpiry, locale, t)}
                </dd>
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
                      before: formatChangeDetailValue(beforeVal, beforeIsExpiry, locale, t),
                      after: formatChangeDetailValue(afterVal, afterIsExpiry, locale, t),
                    })
                  : beforeVal !== undefined
                    ? t("audit.detail.was", {
                        value: formatChangeDetailValue(beforeVal, beforeIsExpiry, locale, t),
                      })
                    : t("audit.detail.now", {
                        value: formatChangeDetailValue(afterVal, afterIsExpiry, locale, t),
                      })}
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

        {hasOwnershipTransfers ? (
          <div>
            <dt>{t("offboarding.audit.ownershipTransferred")}</dt>
            <dd className="col gap-ui-4">
              {systemOwnershipTransfers.map((item) => {
                const systemLabel =
                  item.systemName ??
                  item.systemCode ??
                  (item.systemId !== undefined
                    ? t("audit.object.numberPrefix", { id: item.systemId })
                    : "");
                const recipientLabel = formatTransferRecipient(item, t);
                return (
                  <div
                    key={`sys-${item.systemCode ?? item.systemId ?? systemLabel}-${item.toPersonId ?? recipientLabel}`}
                    className="row gap-ui-4 flex-wrap"
                  >
                    <span className="sm mu">{t("offboarding.audit.systemLabel")}</span>
                    <SystemLink
                      system={{ code: item.systemCode, name: systemLabel }}
                      viewer={viewer}
                      variant="inline"
                    />
                    <span>→</span>
                    <PersonLink
                      person={{ id: item.toPersonId, fullName: recipientLabel }}
                      viewer={viewer}
                      variant="inline"
                    />
                  </div>
                );
              })}
              {entitlementOwnershipTransfers.map((item) => {
                const resourceLabel =
                  item.entitlementName ??
                  item.entitlementCode ??
                  (item.entitlementId !== undefined
                    ? t("audit.object.numberPrefix", { id: item.entitlementId })
                    : "");
                const recipientLabel = formatTransferRecipient(item, t);
                return (
                  <div
                    key={`ent-${item.entitlementId ?? resourceLabel}-${item.toPersonId ?? recipientLabel}`}
                    className="row gap-ui-4 flex-wrap"
                  >
                    <span className="sm mu">{t("offboarding.audit.entitlementLabel")}</span>
                    <ResourceLink
                      resource={{ id: item.entitlementId, name: resourceLabel }}
                      viewer={viewer}
                      variant="inline"
                    />
                    <span>→</span>
                    <PersonLink
                      person={{ id: item.toPersonId, fullName: recipientLabel }}
                      viewer={viewer}
                      variant="inline"
                    />
                  </div>
                );
              })}
              {serviceIdentityOwnershipTransfers.map((item) => {
                const identityLabel =
                  item.personName && item.personLogin
                    ? `${item.personName} (${item.personLogin})`
                    : (item.personName ??
                      item.personLogin ??
                      (item.personId !== undefined
                        ? t("audit.object.numberPrefix", { id: item.personId })
                        : ""));
                const recipientLabel = formatTransferRecipient(item, t);
                return (
                  <div
                    key={`si-${item.personId ?? identityLabel}-${item.toPersonId ?? recipientLabel}`}
                    className="row gap-ui-4 flex-wrap"
                  >
                    <span className="sm mu">{t("offboarding.audit.serviceIdentityLabel")}</span>
                    <PersonLink
                      person={{ id: item.personId, fullName: identityLabel, kind: "service" }}
                      viewer={viewer}
                      variant="inline"
                    />
                    <span>→</span>
                    <PersonLink
                      person={{ id: item.toPersonId, fullName: recipientLabel }}
                      viewer={viewer}
                      variant="inline"
                    />
                  </div>
                );
              })}
            </dd>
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
