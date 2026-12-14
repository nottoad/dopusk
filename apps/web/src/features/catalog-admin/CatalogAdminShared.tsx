import type {
  AdminCatalogItem,
  ApplyState,
  ApprovalClass,
  CatalogDetail,
  ExternalRef,
  ReconcileMode,
} from "@dopusk/contract";
import { formatDate, formatUnitDays, type Locale, type TranslationKey } from "@dopusk/i18n";
import { getReasonText } from "@dopusk/i18n/client";
import { StatusBadge, Tag } from "@dopusk/ui";
import type { useI18n } from "../../lib/i18n";

type TranslateFn = ReturnType<typeof useI18n>["t"];

interface MembershipFields {
  title: TranslationKey;
  label: TranslationKey;
  placeholder: TranslationKey;
  hint: TranslationKey;
  roles: readonly ["MEMBER", "MANAGER"];
  externalRef: (object: string, role: string) => ExternalRef;
}

const MEMBERSHIP_FIELDS = new Map<string, MembershipFields>([
  [
    "google-workspace",
    {
      title: "catalogAdmin.form.sectionGoogleWorkspace",
      label: "catalogAdmin.form.googleGroupEmail",
      placeholder: "catalogAdmin.form.googleGroupPlaceholder",
      hint: "catalogAdmin.form.googleGroupHint",
      roles: ["MEMBER", "MANAGER"],
      externalRef: (object, role) => ({
        object:
          "group:" +
          object
            .trim()
            .replace(/^group:/, "")
            .toLowerCase(),
        memberRole: role,
      }),
    },
  ],
]);

export function getMembershipFields(systemType: string): MembershipFields | undefined {
  return MEMBERSHIP_FIELDS.get(systemType);
}

export function getModeLabel(mode: ReconcileMode, t: TranslateFn): string {
  switch (mode) {
    case "off":
      return t("catalogAdmin.mode.off");
    case "observe":
      return t("catalogAdmin.mode.observe");
    case "enforce":
      return t("catalogAdmin.mode.enforce");
  }
}

export function getApprovalClassLabel(approvalClass: ApprovalClass, t: TranslateFn): string {
  return approvalClass === "privileged" ? t("common.privileged") : t("common.standard");
}

export function formatTermSummary(
  term: { perpetual: boolean; defaultDays?: number; maxDays?: number },
  locale: Locale,
  t: TranslateFn,
): string {
  if (term.perpetual) {
    return t("common.noExpiry");
  }
  if (term.defaultDays && term.maxDays) {
    return `${formatUnitDays(term.defaultDays, locale)} / ${formatUnitDays(term.maxDays, locale)}`;
  }
  if (term.defaultDays) {
    return formatUnitDays(term.defaultDays, locale);
  }
  if (term.maxDays) {
    return formatUnitDays(term.maxDays, locale);
  }
  return t("common.noExpiry");
}

export function renderEntitlementState(
  item: Pick<AdminCatalogItem, "retired" | "retiredAt" | "draft" | "applyState" | "lastApplyError">,
  locale: Locale,
  t: TranslateFn,
) {
  if (item.retired) {
    const label = item.retiredAt
      ? t("catalogAdmin.state.retired", {
          date: formatDate(item.retiredAt, locale, "shortMonth"),
        })
      : t("catalogAdmin.state.retiredNoDate");
    return <StatusBadge label={label} tone="muted" shape="circle" />;
  }

  if (item.draft && item.applyState === "imported") {
    return <StatusBadge label={t("catalogAdmin.state.draft")} tone="warn" shape="clock" />;
  }

  return renderApplyState(item.applyState, item.lastApplyError, locale, t);
}

export function renderApplyState(
  applyState: ApplyState,
  lastApplyError: AdminCatalogItem["lastApplyError"],
  locale: Locale,
  t: TranslateFn,
) {
  switch (applyState) {
    case "imported":
      return <StatusBadge label={t("catalogAdmin.state.imported")} tone="muted" shape="circle" />;
    case "pending":
      return <StatusBadge label={t("catalogAdmin.state.pending")} shape="clock" />;
    case "retrying":
      return (
        <StatusBadge
          label={t("catalogAdmin.state.retrying")}
          reason={getReasonText(locale, "connector", lastApplyError ?? "unknown")}
          tone="now"
          shape="progress"
        />
      );
    case "applied":
      return <StatusBadge label={t("catalogAdmin.state.applied")} shape="check" />;
    case "not_needed":
      return <StatusBadge label={t("catalogAdmin.state.notNeeded")} tone="muted" shape="circle" />;
    case "failed":
      return (
        <StatusBadge
          label={t("catalogAdmin.state.failed")}
          reason={getReasonText(locale, "connector", lastApplyError ?? "unknown")}
          tone="err"
          shape="cross"
        />
      );
  }
}

export function isApplyPending(state: ApplyState | undefined): boolean {
  return state === "pending" || state === "retrying";
}

export const ENTITLEMENT_APPLY_WAIT_LIMITS = {
  maxPolls: 30,
  maxDurationMs: 2 * 60 * 1000,
};

export function isEntitlementApplyPending(
  item: Pick<CatalogDetail, "retired" | "applyState"> | undefined,
): boolean {
  return item !== undefined && !item.retired && isApplyPending(item.applyState);
}

export function getApplyStateHint(
  state: ApplyState,
  system: string,
  t: TranslateFn,
): string | undefined {
  switch (state) {
    case "imported":
      return t("catalogAdmin.stateHint.imported");
    case "pending":
      return t("catalogAdmin.stateHint.pending", { system });
    case "retrying":
      return t("catalogAdmin.stateHint.retrying");
    case "applied":
      return t("catalogAdmin.stateHint.applied", { system });
    case "not_needed":
      return t("catalogAdmin.stateHint.notNeeded", { system });
    case "failed":
      return undefined;
  }
}

export interface KeycloakRolesSelection {
  realmRoles: string[];
  clientRoles: Record<string, string[]>;
}

export function extractKeycloakRoles(ref: ExternalRef | undefined): KeycloakRolesSelection {
  const realmRoles = Array.isArray(ref?.realmRoles)
    ? ref.realmRoles.filter((v): v is string => typeof v === "string")
    : [];
  const clientRoles: Record<string, string[]> = {};
  if (ref?.clientRoles && typeof ref.clientRoles === "object" && !Array.isArray(ref.clientRoles)) {
    for (const [clientId, roles] of Object.entries(ref.clientRoles)) {
      if (Array.isArray(roles)) {
        const clean = roles.filter((v): v is string => typeof v === "string");
        if (clean.length > 0) {
          clientRoles[clientId] = clean;
        }
      }
    }
  }
  return { realmRoles, clientRoles };
}

export function countRemovedKeycloakRoles(
  prev: KeycloakRolesSelection,
  next: KeycloakRolesSelection,
): number {
  let removed = 0;
  const nextRealm = new Set(next.realmRoles);
  for (const role of prev.realmRoles) {
    if (!nextRealm.has(role)) removed += 1;
  }
  for (const [clientId, roles] of Object.entries(prev.clientRoles)) {
    const nextClientSet = new Set(next.clientRoles[clientId] ?? []);
    for (const role of roles) {
      if (!nextClientSet.has(role)) removed += 1;
    }
  }
  return removed;
}

export function ApprovalClassBadge({
  approvalClass,
  t,
}: {
  approvalClass: ApprovalClass;
  t: TranslateFn;
}) {
  if (approvalClass === "privileged") {
    return <Tag>{t("common.privileged")}</Tag>;
  }
  return <span className="sm mu">{t("common.standard")}</span>;
}
