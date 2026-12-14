import type {
  DriftAccountState,
  DriftItem,
  DriftKind,
  DriftResolution,
  ManagedBy,
  ReconcileCeilingOverride,
  ReconcileMode,
  ReconcileRun,
  ReconcileSummaryResponse,
} from "@dopusk/contract";
import type { Locale, TranslationKey } from "@dopusk/i18n";
import { getCatalog, getReasonText } from "@dopusk/i18n/client";

import type { useI18n } from "../../lib/i18n";
import { accessLevelLabel } from "../request-form/accessLevel";

export type DriftTab = "drift" | "closed" | "runs";
export type DriftKindFilter = "all" | DriftKind;

export interface DriftFilters {
  tab: DriftTab;
  system?: string;
  kind?: DriftKind;
  managedBy?: ManagedBy;
  entitlement?: number;
  q?: string;
}

export function toIsoStringOrNull(value: string | Date | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  return value;
}

export function getModeLabelKey(mode: ReconcileMode): TranslationKey {
  switch (mode) {
    case "off":
      return "systems.mode.off";
    case "observe":
      return "systems.mode.observe";
    case "enforce":
      return "systems.mode.enforce";
  }
}

export function getEffectiveSystemCeiling(
  systemCeiling: ReconcileMode,
  globalCeiling?: ReconcileCeilingOverride,
): ReconcileMode {
  if (globalCeiling === "off") return "off";
  if (globalCeiling === "observe" && systemCeiling === "enforce") return "observe";
  return systemCeiling;
}

export function shouldShowNextRunLabel(
  item: DriftItem,
  summary: ReconcileSummaryResponse | undefined,
  isInProgress: boolean,
): boolean {
  if (item.resolution || isInProgress) return false;
  if (item.kind === "account" && item.accountState?.supported === false) return false;
  if (summary?.globalCeiling) return false;
  const sysSummary = summary?.systems.find((s) => s.system.code === item.system.code);
  if (sysSummary && sysSummary.ceiling !== "enforce") return false;
  if (item.effectiveMode !== "enforce") return false;
  if (item.kind !== "extra" && item.lastError) return false;
  return true;
}

export function getAccountLabel(item: DriftItem): string {
  return (
    item.account?.login ??
    item.account?.email ??
    item.account?.externalId ??
    item.person?.login ??
    "—"
  );
}

export function getAccountStateTagTone(state: DriftAccountState): "default" | "warn" | "err" {
  switch (state) {
    case "disabled_in_source":
      return "warn";
    case "disabled_by_dopusk":
      return "default";
    case "not_in_system":
      return "err";
  }
}

export function getAccountStateLabel(
  item: DriftItem,
  t: ReturnType<typeof useI18n>["t"],
): string | undefined {
  const state = item.account?.sourceState;
  if (!state) return undefined;
  switch (state) {
    case "disabled_in_source":
      return t("drift.accountState.disabledInSource", { system: item.system.name });
    case "disabled_by_dopusk":
      return t("drift.accountState.disabledByDopusk");
    case "not_in_system":
      return t("drift.accountState.notInSystem");
  }
}

export function isDisabledUnlinkedAccount(item: DriftItem): boolean {
  return (
    (item.kind === "extra" || item.kind === "direct_role") &&
    !item.person &&
    item.account !== undefined &&
    item.account.personId === undefined &&
    (item.account.sourceState === "disabled_in_source" ||
      item.account.sourceState === "disabled_by_dopusk")
  );
}

export function getOpenExtraCountForAccount(item: DriftItem, items: readonly DriftItem[]): number {
  if (item.account?.openExtraCount !== undefined) {
    return item.account.openExtraCount;
  }
  const accountId = item.account?.id;
  if (accountId === undefined) {
    return 1;
  }
  const visible = items.filter(
    (entry) =>
      (entry.kind === "extra" || entry.kind === "direct_role") &&
      !entry.resolution &&
      entry.account?.id === accountId,
  ).length;
  return Math.max(1, visible);
}

export function getTargetDisplayName(item: DriftItem): string {
  return item.person?.fullName ?? getAccountLabel(item);
}

export function getAccountStateNote(
  item: DriftItem,
  t: ReturnType<typeof useI18n>["t"],
): string | undefined {
  if (item.kind !== "account" || !item.accountState) return undefined;
  if (item.accountState.expectedEnabled && !item.accountState.actualEnabled) {
    return t("drift.note.accountDisabledInSystem", { system: item.system.name });
  }
  if (!item.accountState.expectedEnabled && item.accountState.actualEnabled) {
    return t("drift.note.accountEnabledOutside");
  }
  return undefined;
}

export function getAccountDriftActionKey(item: DriftItem): TranslationKey {
  return item.accountState?.expectedEnabled === false
    ? "drift.action.disableAccount"
    : "drift.action.enableAccount";
}

export function canAcceptLevelMismatch(item: DriftItem): boolean {
  return (
    item.kind === "missing" &&
    item.level !== undefined &&
    item.grantId !== undefined &&
    item.person !== undefined &&
    item.person.status !== "disabled"
  );
}

export function getOwnAccountActionKey(item: DriftItem): TranslationKey {
  if (item.kind === "missing") return "drift.action.grantAgain";
  if (item.kind === "account") return getAccountDriftActionKey(item);
  if (item.kind === "direct_role") return "drift.action.enforce";
  return "drift.action.accept";
}

export function matchesDriftQuery(item: DriftItem, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true;
  const haystacks = [
    item.entitlement?.name,
    item.entitlement?.code,
    item.system.name,
    item.system.code,
    item.account?.login,
    item.account?.email,
    item.account?.externalId,
    item.person?.fullName,
    item.person?.login,
    ...(item.directRoles
      ? [
          ...item.directRoles.roles,
          ...item.directRoles.catalogRoles,
          ...(item.directRoles.viaComposite?.flatMap((entry) => [
            entry.directRole,
            ...entry.catalogRoles,
          ]) ?? []),
        ]
      : []),
  ];
  return haystacks.some((val) => val?.toLowerCase().includes(normalizedQuery));
}

export function matchesRunQuery(run: ReconcileRun, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true;
  const haystacks = [run.system.name, run.system.code, run.error];
  return haystacks.some((val) => val?.toLowerCase().includes(normalizedQuery));
}

const NEXT_RUN_REASONS = {
  extra: "will_remove",
  missing: "will_grant",
  object: "will_restore",
  account: "account",
  direct_role: "will_remove",
} as const satisfies Record<DriftKind, string>;

export function getAccountNextRunKey(item: DriftItem): TranslationKey {
  if (item.accountState?.expectedEnabled === true) return "drift.nextRun.enableAccount";
  if (item.accountState?.expectedEnabled === false) return "drift.nextRun.disableAccount";
  return "drift.nextRun.account";
}

export function getNextRunText(kind: DriftKind, locale: Locale): string {
  return getReasonText(locale, "drift", NEXT_RUN_REASONS[kind]);
}

export interface DirectRoleDriftBreakdown {
  readonly catalogRoles: readonly string[];
  readonly viaComposite: readonly { directRole: string; catalogRoles: readonly string[] }[];
}

export function getDirectRoleDriftBreakdown(item: DriftItem): DirectRoleDriftBreakdown | null {
  if (item.kind !== "direct_role" || !item.directRoles) {
    return null;
  }
  return {
    catalogRoles: item.directRoles.catalogRoles,
    viaComposite: item.directRoles.viaComposite ?? [],
  };
}

export function getObjectDriftText(item: DriftItem, locale: Locale): string | undefined {
  if (!item.object) return undefined;
  if (item.object.groupMissing) return getReasonText(locale, "drift", "group_missing");
  const missing = item.object.missingRoles?.join(", ");
  const extra = item.object.extraRoles?.join(", ");
  if (!missing && !extra) return undefined;
  return getReasonText(locale, "drift", "roles_differ", {
    missing: missing || "—",
    extra: extra || "—",
  });
}

export function getDriftLevelText(
  item: DriftItem,
  locale: Locale,
  t: ReturnType<typeof useI18n>["t"],
): string | undefined {
  if (item.level) {
    return getReasonText(locale, "drift", "level_differs", {
      actual: accessLevelLabel(item.level.actual, t),
      expected: accessLevelLabel(item.level.expected, t),
    });
  }
  if (item.actualLevel !== undefined) {
    return t("common.accessLevelValue", { level: accessLevelLabel(item.actualLevel, t) });
  }
  return undefined;
}

export function getClosedResolutionText(
  item: DriftItem,
  locale: Locale,
  resolution: Exclude<DriftResolution, "disappeared">,
  t: ReturnType<typeof useI18n>["t"],
): string {
  if (resolution === "accepted") {
    if (item.kind === "missing" && item.level) {
      return getReasonText(locale, "drift", "level_accepted", {
        level: accessLevelLabel(item.level.actual, t),
      });
    }
    return getReasonText(locale, "drift", "accepted");
  }
  if (item.kind === "extra") {
    return getReasonText(locale, "drift", "reconcile_enforced");
  }
  if (item.kind === "object") {
    return getReasonText(locale, "drift", "settings_restored");
  }
  if (item.kind === "account") {
    if (item.accountState?.expectedEnabled === false) {
      return t("drift.resolution.accountDisabled");
    }
    if (item.accountState?.expectedEnabled === true) {
      return t("drift.resolution.accountEnabled");
    }
    return t("drift.resolution.accountEnforced");
  }
  if (item.kind === "direct_role") {
    return t("drift.resolution.directRoleRemoved");
  }
  if (item.level) {
    return getReasonText(locale, "drift", "level_restored", {
      expected: accessLevelLabel(item.level.expected, t),
    });
  }
  return getReasonText(locale, "drift", "reconcile_regranted");
}

export function getConnectorActionHint(locale: Locale, code: string): string | null {
  const catalog = getCatalog(locale);
  const key = `reason.connector.${code}.action`;
  if (Object.hasOwn(catalog, key)) {
    return catalog[key as TranslationKey] ?? null;
  }
  return null;
}
