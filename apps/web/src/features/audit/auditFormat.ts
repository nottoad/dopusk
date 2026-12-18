import {
  type ActorKind,
  AUDIT_ACTION,
  AUDIT_ACTIONS,
  AUDIT_OBJECT_TYPE,
  AUDIT_OBJECT_TYPES,
  type AuditAction,
  type AuditEvent,
  type AuditListQuery,
  type AuditListResponse,
  type AuditObjectType,
} from "@dopusk/contract";
import {
  formatDate,
  formatDateTime,
  type Locale,
  SUPPORTED_LOCALES,
  type TranslationKey,
  type TranslationParams,
} from "@dopusk/i18n";
import { getCatalog } from "@dopusk/i18n/client";
import { LANGUAGE_LABEL_KEY } from "../../lib/language";

export const AUDIT_PAGE_LIMIT = 50;

export type AuditPeriod = "24h" | "7d" | "30d" | "all" | "custom";

export interface AuditSearch {
  period?: AuditPeriod;
  from?: string;
  to?: string;
  actor?: string;
  actorKind?: ActorKind;
  action?: AuditAction;
  objectType?: AuditObjectType;
  objectId?: number;
  correlationId?: string;
}

const REASON_GROUPS = ["revoke", "cancel", "connector", "drift", "auth", "approval"] as const;
const UNRESOLVED_PLACEHOLDER_RE = /\{[A-Za-z0-9_]+\}/;
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export const AUDIT_ACTION_KEYS: Readonly<Record<AuditAction, TranslationKey>> = {
  [AUDIT_ACTION.REQUEST_SENT]: "audit.action.requestSent",
  [AUDIT_ACTION.REQUEST_CANCELLED]: "audit.action.requestCancelled",
  [AUDIT_ACTION.REQUEST_ARCHIVED]: "audit.action.requestArchived",
  [AUDIT_ACTION.REQUEST_ITEM_CANCELLED]: "audit.action.requestItemCancelled",
  [AUDIT_ACTION.REQUEST_AUTO_CANCELLED]: "audit.action.requestAutoCancelled",
  [AUDIT_ACTION.DECISION_RECORDED]: "audit.action.decisionRecorded",
  [AUDIT_ACTION.GRANT_ACTIVATED]: "audit.action.grantActivated",
  [AUDIT_ACTION.GRANT_CLOSED]: "audit.action.grantClosed",
  [AUDIT_ACTION.GRANT_EXTENDED]: "audit.action.grantExtended",
  [AUDIT_ACTION.GRANT_LEVEL_CHANGED]: "audit.action.grantLevelChanged",
  [AUDIT_ACTION.GRANT_FAILED]: "audit.action.grantFailed",
  [AUDIT_ACTION.GRANT_RETRIED]: "audit.action.grantRetried",
  [AUDIT_ACTION.GRANT_REVOKED]: "audit.action.grantRevoked",
  [AUDIT_ACTION.GRANT_SOURCE_ADDED]: "audit.action.grantSourceAdded",
  [AUDIT_ACTION.GRANT_SOURCE_RELEASED]: "audit.action.grantSourceReleased",
  [AUDIT_ACTION.PERSON_ONBOARDED]: "audit.action.personOnboarded",
  [AUDIT_ACTION.PERSON_IMPORTED]: "audit.action.personImported",
  [AUDIT_ACTION.PERSON_OFFBOARDED]: "audit.action.personOffboarded",
  [AUDIT_ACTION.PERSON_OFFBOARDING_REQUESTED]: "audit.action.personOffboardingRequested",
  [AUDIT_ACTION.PERSON_OFFBOARDING_APPROVED]: "audit.action.personOffboardingApproved",
  [AUDIT_ACTION.PERSON_OFFBOARDING_REJECTED]: "audit.action.personOffboardingRejected",
  [AUDIT_ACTION.PERSON_OFFBOARDING_SCHEDULED]: "audit.action.personOffboardingScheduled",
  [AUDIT_ACTION.PERSON_OFFBOARDING_CANCELLED]: "audit.action.personOffboardingCancelled",
  [AUDIT_ACTION.PERSON_OFFBOARDING_BLOCKED]: "audit.action.personOffboardingBlocked",
  [AUDIT_ACTION.GOVERNANCE_REQUESTED]: "audit.action.governanceRequested",
  [AUDIT_ACTION.GOVERNANCE_APPROVED]: "audit.action.governanceApproved",
  [AUDIT_ACTION.GOVERNANCE_REJECTED]: "audit.action.governanceRejected",
  [AUDIT_ACTION.GOVERNANCE_CANCELLED]: "audit.action.governanceCancelled",
  [AUDIT_ACTION.CATALOG_CHANGED]: "audit.action.catalogChanged",
  [AUDIT_ACTION.SETTINGS_CHANGED]: "audit.action.settingsChanged",
  [AUDIT_ACTION.SETUP_COMPLETED]: "audit.action.setupCompleted",
  [AUDIT_ACTION.GROUP_CREATED]: "audit.action.groupCreated",
  [AUDIT_ACTION.GROUP_ROLES_CHANGED]: "audit.action.groupRolesChanged",
  [AUDIT_ACTION.ROLE_GRANTED]: "audit.action.roleGranted",
  [AUDIT_ACTION.ROLE_REVOKED]: "audit.action.roleRevoked",
  [AUDIT_ACTION.USER_BLOCKED]: "audit.action.userBlocked",
  [AUDIT_ACTION.USER_UNBLOCKED]: "audit.action.userUnblocked",
  [AUDIT_ACTION.USER_SESSIONS_REVOKED]: "audit.action.userSessionsRevoked",
  [AUDIT_ACTION.FIRST_ADMIN_BOOTSTRAPPED]: "audit.action.firstAdminBootstrapped",
  [AUDIT_ACTION.CLI_COMMAND_EXECUTED]: "audit.action.cliCommandExecuted",
  [AUDIT_ACTION.ADMIN_SIGNED_IN]: "audit.action.adminSignedIn",
  [AUDIT_ACTION.ADMIN_LOGIN_LINK_ISSUED]: "audit.action.adminLoginLinkIssued",
  [AUDIT_ACTION.ADMIN_LOGIN_LINK_USED]: "audit.action.adminLoginLinkUsed",
  [AUDIT_ACTION.ADMIN_LOGIN_LINK_FAILED]: "audit.action.adminLoginLinkFailed",
  [AUDIT_ACTION.AUTH_ACCOUNT_LINKED]: "audit.action.authAccountLinked",
  [AUDIT_ACTION.AUTH_ACCOUNT_UNLINKED]: "audit.action.authAccountUnlinked",
  [AUDIT_ACTION.IMPORT_APPLIED]: "audit.action.importApplied",
  [AUDIT_ACTION.EXTERNAL_ACCOUNT_LINKED]: "audit.action.externalAccountLinked",
  [AUDIT_ACTION.EXTERNAL_ACCOUNT_UNLINKED]: "audit.action.externalAccountUnlinked",
  [AUDIT_ACTION.PERSON_REACTIVATED]: "audit.action.personReactivated",
  [AUDIT_ACTION.PERSON_UPDATED]: "audit.action.personUpdated",
  [AUDIT_ACTION.PERSON_MERGED]: "audit.action.personMerged",
  [AUDIT_ACTION.DRIFT_ENFORCE_ENQUEUED]: "audit.action.driftEnforceEnqueued",
  [AUDIT_ACTION.DRIFT_ENFORCE_SKIPPED]: "audit.action.driftEnforceSkipped",
  [AUDIT_ACTION.DRIFT_RESOLVED]: "audit.action.driftResolved",
  [AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP]: "audit.action.connectorServiceAccountOp",
  [AUDIT_ACTION.SSH_CERTIFICATE_ISSUED]: "audit.action.sshCertificateIssued",
  [AUDIT_ACTION.VPN_PROFILE_ISSUED]: "audit.action.vpnProfileIssued",
  [AUDIT_ACTION.APPLICATION_CREATED]: "audit.action.applicationCreated",
  [AUDIT_ACTION.APPLICATION_UPDATED]: "audit.action.applicationUpdated",
  [AUDIT_ACTION.APPLICATION_DELETED]: "audit.action.applicationDeleted",
  [AUDIT_ACTION.APPLICATION_ASSIGNED]: "audit.action.applicationAssigned",
  [AUDIT_ACTION.BUNDLE_CREATED]: "audit.action.bundleCreated",
  [AUDIT_ACTION.BUNDLE_CHANGED]: "audit.action.bundleChanged",
  [AUDIT_ACTION.BUNDLE_RETIRED]: "audit.action.bundleRetired",
  [AUDIT_ACTION.BUNDLE_RESTORED]: "audit.action.bundleRestored",
  [AUDIT_ACTION.BUNDLE_DELETED]: "audit.action.bundleDeleted",
  [AUDIT_ACTION.BUNDLE_GRANT_GRANTED]: "audit.action.bundleGrantGranted",
  [AUDIT_ACTION.BUNDLE_GRANT_REVOKED]: "audit.action.bundleGrantRevoked",
  [AUDIT_ACTION.BUNDLE_GRANT_EXTENDED]: "audit.action.bundleGrantExtended",
  [AUDIT_ACTION.PANEL_SYSTEM_CREATED]: "audit.action.panelSystemCreated",
  [AUDIT_ACTION.PANEL_SYSTEM_CHANGED]: "audit.action.panelSystemChanged",
  [AUDIT_ACTION.PANEL_SYSTEM_ENABLED]: "audit.action.panelSystemEnabled",
  [AUDIT_ACTION.PANEL_SYSTEM_DISABLED]: "audit.action.panelSystemDisabled",
  [AUDIT_ACTION.RECERTIFICATION_CAMPAIGN_CREATED]: "audit.action.recertificationCampaignCreated",
  [AUDIT_ACTION.RECERTIFICATION_CAMPAIGN_COMPLETED]:
    "audit.action.recertificationCampaignCompleted",
  [AUDIT_ACTION.RECERTIFICATION_CAMPAIGN_CANCELLED]:
    "audit.action.recertificationCampaignCancelled",
  [AUDIT_ACTION.RECERTIFICATION_ITEM_DECIDED]: "audit.action.recertificationItemDecided",
  [AUDIT_ACTION.AGENT_CREDENTIAL_ISSUED]: "audit.action.agentCredentialIssued",
  [AUDIT_ACTION.AGENT_CREDENTIAL_REVOKED]: "audit.action.agentCredentialRevoked",
  [AUDIT_ACTION.SERVICE_IDENTITY_CREATED]: "audit.action.serviceIdentityCreated",
  [AUDIT_ACTION.SERVICE_IDENTITY_OWNER_CHANGED]: "audit.action.serviceIdentityOwnerChanged",
  [AUDIT_ACTION.SERVICE_IDENTITY_RETIRED]: "audit.action.serviceIdentityRetired",
  [AUDIT_ACTION.SERVICE_CREDENTIAL_ISSUED]: "audit.action.serviceCredentialIssued",
  [AUDIT_ACTION.SERVICE_CREDENTIAL_DELIVERED]: "audit.action.serviceCredentialDelivered",
  [AUDIT_ACTION.DATABASE_PASSWORD_ISSUED]: "audit.action.databasePasswordIssued",
  [AUDIT_ACTION.DATABASE_PASSWORD_DELIVERED]: "audit.action.databasePasswordDelivered",
  [AUDIT_ACTION.DATABASE_PASSWORD_REFUSED]: "audit.action.databasePasswordRefused",
};

export const FILTERABLE_AUDIT_ACTIONS: readonly AuditAction[] = AUDIT_ACTIONS;

export const AUDIT_OBJECT_TYPE_KEYS: Readonly<Record<AuditObjectType, TranslationKey>> = {
  [AUDIT_OBJECT_TYPE.PERSON]: "audit.object.person",
  [AUDIT_OBJECT_TYPE.TARGET_SYSTEM]: "audit.object.targetSystem",
  [AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT]: "audit.object.externalAccount",
  [AUDIT_OBJECT_TYPE.ENTITLEMENT]: "audit.object.entitlement",
  [AUDIT_OBJECT_TYPE.AUTH_USER]: "audit.object.authUser",
  [AUDIT_OBJECT_TYPE.REQUEST]: "audit.object.request",
  [AUDIT_OBJECT_TYPE.REQUEST_ITEM]: "audit.object.requestItem",
  [AUDIT_OBJECT_TYPE.ACCESS_GRANT]: "audit.object.accessGrant",
  [AUDIT_OBJECT_TYPE.DRIFT_EVENT]: "audit.object.driftEvent",
  [AUDIT_OBJECT_TYPE.SETTING]: "audit.object.setting",
  [AUDIT_OBJECT_TYPE.GOVERNANCE_REQUEST]: "audit.object.governanceRequest",
  [AUDIT_OBJECT_TYPE.CLI]: "audit.object.cli",
  [AUDIT_OBJECT_TYPE.SSH_CERTIFICATE]: "audit.object.sshCertificate",
  [AUDIT_OBJECT_TYPE.VPN_DEVICE]: "audit.object.vpnDevice",
  [AUDIT_OBJECT_TYPE.APPLICATION]: "audit.object.application",
  [AUDIT_OBJECT_TYPE.RECERTIFICATION_CAMPAIGN]: "audit.object.recertificationCampaign",
  [AUDIT_OBJECT_TYPE.RECERTIFICATION_ITEM]: "audit.object.recertificationItem",
  [AUDIT_OBJECT_TYPE.AGENT_CREDENTIAL]: "audit.object.agentCredential",
  [AUDIT_OBJECT_TYPE.SERVICE_CREDENTIAL]: "audit.object.serviceCredential",
  [AUDIT_OBJECT_TYPE.ACCESS_BUNDLE]: "audit.object.accessBundle",
  [AUDIT_OBJECT_TYPE.BUNDLE_GRANT]: "audit.object.bundleGrant",
};

export const FILTERABLE_OBJECT_TYPES: readonly AuditObjectType[] = AUDIT_OBJECT_TYPES;

export function findMissingAuditLabels(
  actions: readonly string[] = AUDIT_ACTIONS,
  objectTypes: readonly string[] = AUDIT_OBJECT_TYPES,
  actionKeys: Readonly<Record<string, TranslationKey>> = AUDIT_ACTION_KEYS,
  objectTypeKeys: Readonly<Record<string, TranslationKey>> = AUDIT_OBJECT_TYPE_KEYS,
): string[] {
  const missing: string[] = [];
  const locales = SUPPORTED_LOCALES;

  for (const action of actions) {
    const key = actionKeys[action];
    if (!key) {
      missing.push(`action:${action}:missing_key`);
      continue;
    }
    for (const locale of locales) {
      const catalog: Readonly<Record<string, string | undefined>> = getCatalog(locale);
      const value = catalog[key];
      if (typeof value !== "string" || value.trim().length === 0) {
        missing.push(`action:${action}:${locale}:${key}`);
      }
    }
  }

  for (const objectType of objectTypes) {
    const key = objectTypeKeys[objectType];
    if (!key) {
      missing.push(`objectType:${objectType}:missing_key`);
      continue;
    }
    for (const locale of locales) {
      const catalog: Readonly<Record<string, string | undefined>> = getCatalog(locale);
      const value = catalog[key];
      if (typeof value !== "string" || value.trim().length === 0) {
        missing.push(`objectType:${objectType}:${locale}:${key}`);
      }
    }
  }

  return missing;
}

export function resolveEffectivePeriod(search: AuditSearch): AuditPeriod {
  if (search.period) return search.period;
  if (search.from || search.to) return "custom";
  if (search.correlationId) return "all";
  return "7d";
}

function toUtcDateStr(ms: number): string {
  const d = new Date(ms);
  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function buildAuditQueryParams(search: AuditSearch, anchorHourMs: number): AuditListQuery {
  const period = resolveEffectivePeriod(search);
  let from: string | undefined;
  let to: string | undefined;

  if (period === "24h") {
    from = new Date(anchorHourMs - MS_PER_DAY).toISOString();
  } else if (period === "7d") {
    from = toUtcDateStr(anchorHourMs - 7 * MS_PER_DAY);
  } else if (period === "30d") {
    from = toUtcDateStr(anchorHourMs - 30 * MS_PER_DAY);
  } else if (period === "custom") {
    from = search.from || undefined;
    to = search.to || undefined;
  }

  return {
    limit: AUDIT_PAGE_LIMIT,
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
    ...(search.actor?.trim() ? { actor: search.actor.trim() } : {}),
    ...(search.actorKind ? { actorKind: search.actorKind } : {}),
    ...(search.action ? { action: search.action } : {}),
    ...(search.objectType ? { objectType: search.objectType } : {}),
    ...(search.objectId !== undefined ? { objectId: search.objectId } : {}),
    ...(search.correlationId ? { correlationId: search.correlationId } : {}),
  };
}

export function hasNonPeriodAuditFilters(search: AuditSearch): boolean {
  const period = resolveEffectivePeriod(search);
  return (
    period === "custom" ||
    Boolean(search.from) ||
    Boolean(search.to) ||
    Boolean(search.actor?.trim()) ||
    Boolean(search.actorKind) ||
    Boolean(search.action) ||
    Boolean(search.objectType) ||
    search.objectId !== undefined ||
    Boolean(search.correlationId)
  );
}

export function hasNonDefaultAuditFilters(search: AuditSearch): boolean {
  return resolveEffectivePeriod(search) !== "7d" || hasNonPeriodAuditFilters(search);
}

export function countActiveSheetFilters(search: AuditSearch): number {
  const period = resolveEffectivePeriod(search);
  let count = 0;
  if (period !== "7d") count += 1;
  if (search.actorKind) count += 1;
  if (search.action) count += 1;
  if (search.objectType) count += 1;
  if (search.objectId !== undefined) count += 1;
  return count;
}

export function mergeAuditPages(pages: readonly (AuditListResponse | undefined)[]): AuditEvent[] {
  const seen = new Set<number>();
  const merged: AuditEvent[] = [];
  for (const page of pages) {
    if (!page) continue;
    for (const item of page.items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      merged.push(item);
    }
  }
  return merged;
}

function readPositiveInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    return value;
  }
  if (typeof value === "string" && /^\d+$/.test(value)) {
    const parsed = Number(value);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

export function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

// An application event keeps the application itself in its before and after snapshots.
function snapshotName(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  return readNonEmptyString((value as { name?: unknown }).name);
}

export function resolveAuditActionLabel(
  action: string,
  t: (key: TranslationKey, params?: TranslationParams) => string,
): string {
  const key = (AUDIT_ACTION_KEYS as Readonly<Record<string, TranslationKey | undefined>>)[action];
  return key ? t(key) : action;
}

export function resolveAuditObjectTypeLabel(
  objectType: string,
  t: (key: TranslationKey, params?: TranslationParams) => string,
): string {
  const key = (AUDIT_OBJECT_TYPE_KEYS as Readonly<Record<string, TranslationKey | undefined>>)[
    objectType
  ];
  return key ? t(key) : objectType;
}

export function resolveAuditObjectLink(event: AuditEvent): string | null {
  const { objectType, objectId, details } = event;

  if (objectType === AUDIT_OBJECT_TYPE.REQUEST) {
    return objectId ? `/requests/${objectId}` : "/requests";
  }
  if (objectType === AUDIT_OBJECT_TYPE.REQUEST_ITEM) {
    const reqId = readPositiveInt(details.requestId);
    return reqId ? `/requests/${reqId}` : "/requests";
  }
  if (objectType === AUDIT_OBJECT_TYPE.ACCESS_GRANT) {
    const reqId = readPositiveInt(details.requestId);
    if (reqId) return `/requests/${reqId}`;
    const entId = readPositiveInt(details.entitlementId);
    if (entId) return `/catalog/${entId}`;
    const personId = readPositiveInt(details.personId);
    if (personId) return `/people/${personId}`;
    return "/catalog";
  }
  if (objectType === AUDIT_OBJECT_TYPE.PERSON) {
    return objectId ? `/people/${objectId}` : "/people";
  }
  if (objectType === AUDIT_OBJECT_TYPE.ENTITLEMENT) {
    return objectId ? `/catalog/${objectId}` : "/catalog";
  }
  if (objectType === AUDIT_OBJECT_TYPE.TARGET_SYSTEM) {
    const sysCode = readNonEmptyString(details.systemCode);
    return sysCode ? `/systems/${encodeURIComponent(sysCode)}` : "/admin/systems";
  }
  if (objectType === AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT) {
    const personId = readPositiveInt(details.personId);
    return personId ? `/people/${personId}` : "/drift";
  }
  if (objectType === AUDIT_OBJECT_TYPE.SETTING) {
    return "/admin/settings";
  }
  if (objectType === AUDIT_OBJECT_TYPE.AUTH_USER) {
    return "/admin/users";
  }
  if (objectType === AUDIT_OBJECT_TYPE.DRIFT_EVENT) {
    return "/drift";
  }
  if (objectType === AUDIT_OBJECT_TYPE.APPLICATION) {
    return "/catalog?tab=applications";
  }
  if (objectType === AUDIT_OBJECT_TYPE.ACCESS_BUNDLE) {
    return "/catalog?tab=bundles";
  }
  if (objectType === AUDIT_OBJECT_TYPE.BUNDLE_GRANT) {
    const reqId = readPositiveInt(details.requestId);
    if (reqId) return `/requests/${reqId}`;
    const personId = readPositiveInt(details.personId);
    if (personId) return `/people/${personId}`;
    return null;
  }
  if (objectType === AUDIT_OBJECT_TYPE.RECERTIFICATION_CAMPAIGN) {
    return "/admin/recertification";
  }
  if (objectType === AUDIT_OBJECT_TYPE.RECERTIFICATION_ITEM) {
    return "/recertification";
  }
  return null;
}

function formatNumberedObject(
  typeLabel: string,
  objectId: number | null | undefined,
  t: (key: TranslationKey, params?: TranslationParams) => string,
): string {
  return objectId ? `${typeLabel} ${t("audit.object.numberPrefix", { id: objectId })}` : typeLabel;
}

export function resolveAuditObjectDisplay(
  event: AuditEvent,
  t: (key: TranslationKey, params?: TranslationParams) => string,
): { title: string; subtitle?: string } {
  const { objectType, objectId, details } = event;
  const typeLabel = resolveAuditObjectTypeLabel(objectType, t);
  const entName = readNonEmptyString(details.entitlementName);
  const personName = readNonEmptyString(details.personName);
  const targetLogin = readNonEmptyString(details.targetLogin);
  const settingName = readNonEmptyString(details.setting);
  const reqId = readPositiveInt(details.requestId);

  if (objectType === AUDIT_OBJECT_TYPE.REQUEST) {
    return {
      title: formatNumberedObject(typeLabel, objectId, t),
      subtitle: personName ?? entName,
    };
  }
  if (objectType === AUDIT_OBJECT_TYPE.REQUEST_ITEM) {
    const title = entName ?? formatNumberedObject(typeLabel, objectId, t);
    const subtitle = reqId ? formatNumberedObject(t("audit.object.request"), reqId, t) : undefined;
    return { title, subtitle };
  }
  if (objectType === AUDIT_OBJECT_TYPE.ACCESS_GRANT) {
    const title = entName ?? formatNumberedObject(typeLabel, objectId, t);
    return {
      title,
      subtitle: personName ?? readNonEmptyString(details.entitlementCode),
    };
  }
  if (objectType === AUDIT_OBJECT_TYPE.PERSON) {
    return {
      title: personName ?? formatNumberedObject(typeLabel, objectId, t),
      subtitle: readNonEmptyString(details.personLogin),
    };
  }
  if (objectType === AUDIT_OBJECT_TYPE.ENTITLEMENT) {
    return {
      title: entName ?? formatNumberedObject(typeLabel, objectId, t),
      subtitle: readNonEmptyString(details.entitlementCode),
    };
  }
  if (objectType === AUDIT_OBJECT_TYPE.TARGET_SYSTEM) {
    return {
      title:
        readNonEmptyString(details.systemName) ??
        readNonEmptyString(details.systemCode) ??
        formatNumberedObject(typeLabel, objectId, t),
    };
  }
  if (objectType === AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT) {
    return {
      title:
        readNonEmptyString(details.accountLogin) ??
        readNonEmptyString(details.externalId) ??
        formatNumberedObject(typeLabel, objectId, t),
      subtitle:
        personName ??
        readNonEmptyString(details.systemName) ??
        readNonEmptyString(details.systemCode),
    };
  }
  if (objectType === AUDIT_OBJECT_TYPE.AUTH_USER) {
    return {
      title:
        targetLogin ??
        readNonEmptyString(details.userEmail) ??
        (event.action === AUDIT_ACTION.ADMIN_SIGNED_IN ? event.actorLogin : undefined) ??
        readNonEmptyString(details.userId) ??
        formatNumberedObject(typeLabel, objectId, t),
      subtitle: personName,
    };
  }
  if (objectType === AUDIT_OBJECT_TYPE.SETTING) {
    return {
      title: typeLabel,
      subtitle: settingName,
    };
  }
  if (objectType === AUDIT_OBJECT_TYPE.APPLICATION) {
    return {
      title: snapshotName(details.after) ?? snapshotName(details.before) ?? typeLabel,
    };
  }
  if (objectType === AUDIT_OBJECT_TYPE.ACCESS_BUNDLE) {
    return {
      title: snapshotName(details.after) ?? snapshotName(details.before) ?? typeLabel,
    };
  }
  if (objectType === AUDIT_OBJECT_TYPE.BUNDLE_GRANT) {
    return {
      title: readNonEmptyString(details.bundleName) ?? formatNumberedObject(typeLabel, objectId, t),
      subtitle: personName ?? readNonEmptyString(details.bundleCode),
    };
  }
  if (objectType === AUDIT_OBJECT_TYPE.RECERTIFICATION_CAMPAIGN) {
    return {
      title: readNonEmptyString(details.title) ?? formatNumberedObject(typeLabel, objectId, t),
    };
  }

  return {
    title: formatNumberedObject(typeLabel, objectId, t),
    subtitle: entName ?? personName,
  };
}

export function resolveAuditReason(
  details: Record<string, unknown>,
  locale: Locale,
): string | null {
  const code = readNonEmptyString(details.reason);
  if (!code) return null;

  const params: TranslationParams = {};
  for (const [k, v] of Object.entries(details)) {
    if (k === "reason") continue;
    if (typeof v === "string" || (typeof v === "number" && Number.isFinite(v))) {
      params[k] = v;
    }
  }

  const catalog = getCatalog(locale);
  for (const group of REASON_GROUPS) {
    const key = `reason.${group}.${code}`;
    const template = catalog[key as TranslationKey];
    if (template !== undefined) {
      let result = template;
      for (const [paramKey, paramValue] of Object.entries(params)) {
        result = result.replaceAll(`{${paramKey}}`, String(paramValue));
      }
      if (!UNRESOLVED_PLACEHOLDER_RE.test(result)) {
        return result;
      }
    }
  }

  return code;
}

export function formatDetailValue(value: unknown, locale: Locale, withSeconds = false): string {
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) return "";
    return formatDateTime(value, locale, { seconds: withSeconds });
  }
  if (typeof value === "string") {
    if (ISO_DATETIME_RE.test(value) && Number.isFinite(Date.parse(value))) {
      return formatDateTime(value, locale, { seconds: withSeconds });
    }
    if (ISO_DATE_RE.test(value) && Number.isFinite(Date.parse(`${value}T00:00:00Z`))) {
      return formatDate(value, locale, "short");
    }
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (value === null || value === undefined) {
    return "";
  }
  return JSON.stringify(value);
}

type AuditTranslate = (key: TranslationKey, params?: TranslationParams) => string;
const SECRET_DETAIL_KEY = /secret|token|password|credential|private|apikey|api_key/i;
const FIELD_LABELS: Readonly<Record<string, TranslationKey>> = {
  accessVisibility: "settings.accessVisibility.label",
  requestVisibility: "settings.requestVisibility.label",
  justification: "settings.justification.label",
  requestForOthers: "settings.requestForOthers.label",
  leadsManagementEnabled: "settings.leadsManagement.label",
  agentsEnabled: "settings.agents.label",
  serviceIdentitiesEnabled: "settings.serviceIdentities.label",
  recertificationEnabled: "settings.recertification.label",
  recertificationPeriodDays: "settings.recertification.period.label",
  recertificationDueDays: "settings.recertification.due.label",
  autoCancelDays: "settings.autoCancel.label",
  extensionWindowDays: "settings.extensionWindow.label",
  defaultLanguage: "settings.language.label",
  "telemetry.enabled": "settings.telemetry.title",
  "registration.mode": "settings.registration.mode.label",
  "registration.allowedDomains": "settings.registration.domains.label",
  "approvals.standardMode": "settings.approvals.standardMode.label",
  "approvals.privilegedRequired": "settings.approvals.privilegedCount.label",
  "approvals.autoApproveOwnerRequests": "settings.approvals.ownerAutoApproval.label",
  perpetualDefault: "settings.terms.perpetualDefault",
  defaultDays: "settings.terms.colDefault",
  maxDays: "settings.terms.colMax",
  reminderDays: "settings.terms.colReminders",
  email: "audit.field.email",
  fullName: "audit.field.fullName",
  title: "audit.field.title",
  team: "audit.field.team",
  isRequestable: "bundles.form.requestable",
};

function detailRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    !(value instanceof Date)
    ? Object.fromEntries(Object.entries(value))
    : undefined;
}

function detailLabel(path: readonly string[], t: AuditTranslate): string {
  const field = path[path.length - 1] ?? "";
  const labelKey = FIELD_LABELS[path.join(".")] ?? FIELD_LABELS[field];
  const label = labelKey ? t(labelKey) : path.join(".");
  if (path[0] === "terms" && (path[1] === "standard" || path[1] === "privileged")) {
    return `${t(path[1] === "standard" ? "common.standard" : "common.privileged")}: ${label}`;
  }
  return label;
}

function detailText(
  value: unknown,
  path: readonly string[],
  locale: Locale,
  t: AuditTranslate,
): string {
  if (value === undefined || value === null) return t("audit.field.empty");
  if (typeof value === "boolean") return t(value ? "audit.field.yes" : "audit.field.no");
  if (path.join(".") === "justification" && (value === "always" || value === "privileged")) {
    return t(
      value === "always" ? "settings.justification.always" : "settings.justification.privileged",
    );
  }
  const enumKeys: Readonly<Record<string, Readonly<Record<string, TranslationKey>>>> = {
    accessVisibility: {
      all: "settings.scope.all",
      owners_admins: "settings.scope.ownersAdmins",
      admins: "settings.scope.admins",
    },
    requestVisibility: {
      all: "settings.scope.all",
      participants: "settings.scope.participants",
      admins: "settings.scope.admins",
    },
    requestForOthers: {
      all: "settings.scope.all",
      owners_admins: "settings.scope.ownersAdmins",
      admins: "settings.scope.admins",
    },
    "registration.mode": {
      closed: "settings.registration.mode.closed",
      domain: "settings.registration.mode.domain",
      open: "settings.registration.mode.open",
    },
    "approvals.standardMode": {
      owner_or_admin: "settings.approvals.mode.ownerOrAdmin",
      owner_only: "settings.approvals.mode.ownerOnly",
      owner_then_admin: "settings.approvals.mode.ownerThenAdmin",
    },
    defaultLanguage: LANGUAGE_LABEL_KEY,
  };
  const enumKey = typeof value === "string" ? enumKeys[path.join(".")]?.[value] : undefined;
  if (enumKey) return t(enumKey);
  if (Array.isArray(value)) return value.map((item) => formatDetailValue(item, locale)).join(", ");
  return formatDetailValue(value, locale);
}

export function formatAuditFields(
  before: unknown,
  after: unknown,
  locale: Locale,
  t: AuditTranslate,
  changes = true,
): string[] {
  const lines: string[] = [];
  const visit = (oldValue: unknown, newValue: unknown, path: string[]) => {
    if (path.some((part) => SECRET_DETAIL_KEY.test(part))) return;
    const oldComplex =
      Array.isArray(oldValue) && oldValue.some((item) => typeof item === "object" && item !== null);
    const newComplex =
      Array.isArray(newValue) && newValue.some((item) => typeof item === "object" && item !== null);
    if (oldComplex || newComplex) {
      const oldArray = Array.isArray(oldValue) ? oldValue : [];
      const newArray = Array.isArray(newValue) ? newValue : [];
      for (let i = 0; i < Math.max(oldArray.length, newArray.length); i++) {
        visit(oldArray[i], newArray[i], [...path, String(i + 1)]);
      }
      return;
    }
    const oldRecord = detailRecord(oldValue);
    const newRecord = detailRecord(newValue);
    if (oldRecord || newRecord) {
      const keys = new Set([...Object.keys(oldRecord ?? {}), ...Object.keys(newRecord ?? {})]);
      for (const key of keys) visit(oldRecord?.[key], newRecord?.[key], [...path, key]);
      return;
    }
    if (changes && JSON.stringify(oldValue) === JSON.stringify(newValue)) return;
    const field = path[path.length - 1] ?? "";
    const suffix = /Days$/.test(field) ? ` ${t("audit.field.days")}` : "";
    const value = changes
      ? `${detailText(oldValue, path, locale, t)} → ${detailText(newValue, path, locale, t)}`
      : detailText(newValue, path, locale, t);
    lines.push(`${detailLabel(path, t)}: ${value}${suffix}`);
  };
  visit(before, after, []);
  return lines;
}

export function formatChangeDetailValue(
  value: unknown,
  isExpiry: boolean,
  locale: Locale,
  t: AuditTranslate,
): string {
  if (isExpiry && value === null) return t("common.noExpiry");
  return formatDetailValue(value, locale);
}

export function formatAuditRowBriefDetails(
  event: AuditEvent,
  locale: Locale,
  t: (key: TranslationKey, params?: TranslationParams) => string,
): string {
  const parts: string[] = [];
  const { details } = event;

  const reason = resolveAuditReason(details, locale);
  if (reason) {
    parts.push(t("audit.detail.reasonInline", { reason }));
  }

  const isLevelChange = event.action === AUDIT_ACTION.GRANT_LEVEL_CHANGED;
  const beforeIsExpiry = !isLevelChange && details.before === undefined;
  const afterIsExpiry = !isLevelChange && details.after === undefined;
  const beforeVal = isLevelChange
    ? details.previousLevel
    : details.before !== undefined
      ? details.before
      : (details.previousExpiresAt ?? details.previousExpiry);
  const afterVal = isLevelChange
    ? details.level
    : details.after !== undefined
      ? details.after
      : (details.expiresAt ?? details.newExpiry);
  if (beforeVal !== undefined && afterVal !== undefined) {
    if (detailRecord(beforeVal) || detailRecord(afterVal)) {
      parts.push(...formatAuditFields(beforeVal, afterVal, locale, t));
    } else {
      parts.push(
        t("audit.detail.changeInline", {
          before: formatChangeDetailValue(beforeVal, beforeIsExpiry, locale, t),
          after: formatChangeDetailValue(afterVal, afterIsExpiry, locale, t),
        }),
      );
    }
  } else if (afterVal !== undefined && event.action === AUDIT_ACTION.BUNDLE_GRANT_GRANTED) {
    parts.push(
      t("bundles.audit.newExpiresAt", {
        date: formatChangeDetailValue(afterVal, afterIsExpiry, locale, t),
      }),
    );
  }

  if (
    event.action === AUDIT_ACTION.GRANT_SOURCE_ADDED ||
    event.action === AUDIT_ACTION.GRANT_SOURCE_RELEASED
  ) {
    const sourceKind = readNonEmptyString(details.sourceKind);
    const bundleName = readNonEmptyString(details.bundleName);
    const bundleGrantId = readPositiveInt(details.bundleGrantId);
    if (sourceKind === "bundle") {
      const label =
        bundleName ??
        (bundleGrantId ? t("bundles.audit.bundleGrantObject", { id: bundleGrantId }) : "");
      if (label) parts.push(t("bundles.audit.viaBundle", { bundle: label }));
    } else if (sourceKind === "direct") {
      parts.push(t("bundles.audit.sourceKindDirect"));
    }
  }

  if (Array.isArray(details.components)) {
    parts.push(t("bundles.audit.componentsCount", { count: details.components.length }));
  }

  if (typeof details.cancelledItems === "number" && details.cancelledItems > 0) {
    parts.push(t("bundles.audit.cancelledRequests", { count: details.cancelledItems }));
  }

  const comment = readNonEmptyString(details.comment);
  if (comment) {
    parts.push(comment);
  }

  return parts.join(" · ");
}

export function isExtensionAuditEvent(event: AuditEvent): boolean {
  return (
    event.action === AUDIT_ACTION.GRANT_EXTENDED ||
    event.action === AUDIT_ACTION.BUNDLE_GRANT_EXTENDED ||
    (event.details.previousExpiry !== undefined && event.details.newExpiry !== undefined) ||
    (event.details.previousExpiresAt !== undefined && event.details.expiresAt !== undefined)
  );
}
