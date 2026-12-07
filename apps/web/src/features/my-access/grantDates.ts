import type { EffectiveSettingsResponse, MyGrant } from "@dopusk/contract";
import type { Locale } from "@dopusk/i18n";
import { formatUnitDays } from "@dopusk/i18n";

const EXPIRING_THRESHOLD_DAYS = 14;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export function parseServerTimeMs(serverTime?: string, fallbackUpdatedAt?: number): number {
  if (serverTime) {
    const parsed = new Date(serverTime).getTime();
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  if (typeof fallbackUpdatedAt === "number" && fallbackUpdatedAt > 0) {
    return fallbackUpdatedAt;
  }
  return Date.now();
}

function utcDayIndex(ms: number): number {
  return Math.floor(ms / MS_PER_DAY);
}

function toUtcDateString(ms: number): string {
  const d = new Date(ms);
  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function parseDateStringUtcMs(dateStr: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    return null;
  }
  const [yRaw, mRaw, dRaw] = dateStr.split("-");
  const y = Number(yRaw);
  const m = Number(mRaw);
  const d = Number(dRaw);
  const ms = Date.UTC(y, m - 1, d);
  const check = new Date(ms);
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) {
    return null;
  }
  return ms;
}

function addDaysToDateString(dateStr: string, days: number): string {
  const baseMs = parseDateStringUtcMs(dateStr);
  if (baseMs === null) {
    return dateStr;
  }
  return toUtcDateString(baseMs + days * MS_PER_DAY);
}

export function dateStringToEndOfDayIso(dateStr: string): string {
  return `${dateStr}T23:59:59Z`;
}

export function computeDaysLeft(expiresAtIso: string, serverTimeMs: number): number {
  const expiresMs = Date.parse(expiresAtIso);
  if (!Number.isFinite(expiresMs)) {
    return 0;
  }
  if (expiresMs < serverTimeMs) {
    return -1;
  }
  return Math.max(0, utcDayIndex(expiresMs) - utcDayIndex(serverTimeMs));
}

export function computeTotalDays(validFromIso: string, expiresAtIso: string): number {
  const fromMs = Date.parse(validFromIso);
  const expMs = Date.parse(expiresAtIso);
  if (!Number.isFinite(fromMs) || !Number.isFinite(expMs)) {
    return 1;
  }
  return Math.max(1, utcDayIndex(expMs) - utcDayIndex(fromMs));
}

export function isExpiringSoon(grant: { expiresAt?: string }, serverTimeMs: number): boolean {
  if (!grant.expiresAt) {
    return false;
  }
  const daysLeft = computeDaysLeft(grant.expiresAt, serverTimeMs);
  return daysLeft >= 0 && daysLeft < EXPIRING_THRESHOLD_DAYS;
}

export function isGrantEligibleForExtendButton(grant: MyGrant, serverTimeMs: number): boolean {
  return (
    grant.status === "active" &&
    Boolean(grant.expiresAt) &&
    grant.canExtend &&
    !grant.pendingExtensionItemId &&
    isExpiringSoon(grant, serverTimeMs)
  );
}

export function isGrantEligibleForEarlyExtend(grant: MyGrant, serverTimeMs: number): boolean {
  return (
    grant.status === "active" &&
    Boolean(grant.expiresAt) &&
    grant.canExtend &&
    !grant.pendingExtensionItemId &&
    !isExpiringSoon(grant, serverTimeMs)
  );
}

export interface DurationPresetOption {
  id: "30" | "90" | "max" | "custom";
  days?: number;
  dateStr?: string;
}

export interface ExtensionBounds {
  todayDateStr: string;
  baseDateStr: string;
  minDateStr: string;
  maxDateStr: string;
  maxDays: number;
  defaultDateStr: string;
  defaultPreset: DurationPresetOption["id"];
  presets: readonly DurationPresetOption[];
}

function clampDateString(value: string, min: string, max: string): string {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

export function resolveExtensionBounds(
  grants: readonly MyGrant[],
  serverTimeMs: number,
  effectiveSettings?: EffectiveSettingsResponse,
): ExtensionBounds {
  const todayDateStr = toUtcDateString(serverTimeMs);

  let maxDays = Number.POSITIVE_INFINITY;
  let defaultDays = Number.POSITIVE_INFINITY;
  let baseDateStr = todayDateStr;

  for (const grant of grants) {
    const classTerms = effectiveSettings?.terms[grant.entitlement.approvalClass];
    const grantMax = grant.entitlement.term.maxDays ?? classTerms?.maxDays;
    const grantDefault = grant.entitlement.term.defaultDays ?? classTerms?.defaultDays;
    if (grantMax !== undefined) {
      maxDays = Math.min(maxDays, grantMax);
    }
    if (grantDefault !== undefined) {
      defaultDays = Math.min(defaultDays, grantDefault);
    }

    if (grant.expiresAt) {
      const expMs = Date.parse(grant.expiresAt);
      if (Number.isFinite(expMs)) {
        const expDateStr = toUtcDateString(expMs);
        if (expDateStr > baseDateStr) {
          baseDateStr = expDateStr;
        }
      }
    }
  }

  if (!Number.isFinite(maxDays)) {
    maxDays = 180;
  }
  if (!Number.isFinite(defaultDays)) {
    defaultDays = 90;
  }

  defaultDays = Math.min(defaultDays, maxDays);
  const maxDateStr = addDaysToDateString(todayDateStr, maxDays);
  let minDateStr = addDaysToDateString(baseDateStr, 1);
  if (minDateStr > maxDateStr) {
    minDateStr = maxDateStr;
  }

  const presets: DurationPresetOption[] = [];
  for (const days of [30, 90]) {
    if (days < maxDays) {
      const target = clampDateString(
        addDaysToDateString(baseDateStr, days),
        minDateStr,
        maxDateStr,
      );
      presets.push({ id: days === 30 ? "30" : "90", days, dateStr: target });
    }
  }
  presets.push({ id: "max", days: maxDays, dateStr: maxDateStr });
  presets.push({ id: "custom" });

  const preferredId: DurationPresetOption["id"] =
    defaultDays <= 30 && presets.some((p) => p.id === "30")
      ? "30"
      : defaultDays <= 90 && presets.some((p) => p.id === "90")
        ? "90"
        : "max";

  const selectedPreset = presets.find((p) => p.id === preferredId) ?? presets[0];
  const defaultDateStr = selectedPreset?.dateStr ?? maxDateStr;

  return {
    todayDateStr,
    baseDateStr,
    minDateStr,
    maxDateStr,
    maxDays,
    defaultDateStr,
    defaultPreset: selectedPreset?.id ?? "custom",
    presets,
  };
}

export function formatPresetDaysLabel(days: number, locale: Locale): string {
  return formatUnitDays(days, locale);
}
