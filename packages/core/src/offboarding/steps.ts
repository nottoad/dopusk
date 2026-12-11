import {
  type ConnectorErrorReason,
  connectorErrorReasonSchema,
  type SystemSummaryRef,
} from "@dopusk/contract";
import type { Json } from "@dopusk/db";
import { extractOffboardingDirectRoleResult } from "./direct-roles";
import { extractOffboardingMembershipResult, mergeRemovedMemberships } from "./memberships";

const CONNECTOR_ERROR_REASON_SET: ReadonlySet<string> = new Set(connectorErrorReasonSchema.options);

export function isPlainRecord(value: Json | null): value is Record<string, Json | undefined> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function extractTaskErrorReason(result: Json | null): ConnectorErrorReason {
  if (isPlainRecord(result) && typeof result.code === "string") {
    if (CONNECTOR_ERROR_REASON_SET.has(result.code)) {
      return result.code as ConnectorErrorReason;
    }
  }
  return "unknown";
}

export function extractTaskRequestId(payload: Json): string | null {
  if (
    isPlainRecord(payload) &&
    (typeof payload.requestId === "number" || typeof payload.requestId === "string")
  ) {
    return String(payload.requestId);
  }
  return null;
}

export function selectLatestTasksByKey<T extends { id: string }>(
  rows: readonly T[],
  keyOf: (row: T) => string,
): Map<string, T> {
  const latest = new Map<string, T>();
  for (const row of rows) {
    const key = keyOf(row);
    const prev = latest.get(key);
    if (!prev || BigInt(row.id) > BigInt(prev.id)) {
      latest.set(key, row);
    }
  }
  return latest;
}

export function toStepSystem(row: {
  system_code: string;
  system_name: string;
  system_mark: number;
  system_icon_at: Date | null;
}): SystemSummaryRef {
  return {
    code: row.system_code,
    name: row.system_name,
    mark: row.system_mark,
    ...(row.system_icon_at !== null ? { iconAt: row.system_icon_at.toISOString() } : {}),
  };
}

// What the attempts of one account step removed, and what the last failed one left behind.
export function accountStepResults(
  status: "queued" | "done" | "failed",
  attempts: readonly { result: Json | null }[],
  latestResult: Json | null,
) {
  const removedMemberships = mergeRemovedMemberships(
    ...attempts.map((entry) => extractOffboardingMembershipResult(entry.result).removedMemberships),
  );
  const remainingMemberships =
    status === "failed"
      ? extractOffboardingMembershipResult(latestResult).remainingMemberships
      : [];
  const removedDirectRoles = mergeRemovedMemberships(
    ...attempts.map((entry) => extractOffboardingDirectRoleResult(entry.result).removedDirectRoles),
  );
  const remainingDirectRoles =
    status === "failed"
      ? extractOffboardingDirectRoleResult(latestResult).remainingDirectRoles
      : [];

  return {
    ...(removedMemberships.length > 0 ? { removedMemberships } : {}),
    ...(remainingMemberships.length > 0 ? { remainingMemberships: [...remainingMemberships] } : {}),
    ...(removedDirectRoles.length > 0 ? { removedDirectRoles } : {}),
    ...(remainingDirectRoles.length > 0 ? { remainingDirectRoles: [...remainingDirectRoles] } : {}),
  };
}
