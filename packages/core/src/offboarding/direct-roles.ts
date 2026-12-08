import type {
  Connector,
  ConnectorAccount,
  TargetedDirectRoleRemovalResult,
} from "@dopusk/connector-kit";
import {
  type ConnectorErrorReason,
  connectorErrorReasonSchema,
  type OffboardingRemainingDirectRole,
} from "@dopusk/contract";
import type { Json } from "@dopusk/db";

export type { OffboardingRemainingDirectRole };

const CONNECTOR_ERROR_REASON_SET: ReadonlySet<string> = new Set(connectorErrorReasonSchema.options);

export interface OffboardingDirectRoleSummary {
  readonly removedDirectRoles: readonly string[];
  readonly remainingDirectRoles: readonly OffboardingRemainingDirectRole[];
}

// What a connector reports after removing the direct roles of an offboarded account.
export interface AccountDirectRoleRemoval extends OffboardingDirectRoleSummary {
  readonly hasRetryableFailure: boolean;
}

// Offboarding calls it once the account is disabled; a connector has it only when it can map
// user roles.
export interface DirectRoleRemovalConnector extends Connector {
  removeAccountDirectRoles(account: ConnectorAccount): Promise<AccountDirectRoleRemoval>;
}

export interface TargetedDirectRoleRemovalConnector extends Connector {
  removeDirectRoles(
    account: ConnectorAccount,
    roleKeys: readonly string[],
  ): Promise<TargetedDirectRoleRemovalResult>;
}

export function supportsDirectRoleRemoval(
  connector: Connector,
): connector is DirectRoleRemovalConnector {
  return (
    "removeAccountDirectRoles" in connector &&
    typeof (connector as { removeAccountDirectRoles?: unknown }).removeAccountDirectRoles ===
      "function"
  );
}

export function supportsTargetedDirectRoleRemoval(
  connector: Connector,
): connector is TargetedDirectRoleRemovalConnector {
  return (
    "removeDirectRoles" in connector &&
    typeof (connector as { removeDirectRoles?: unknown }).removeDirectRoles === "function"
  );
}

function isPlainRecord(value: Json | null | undefined): value is Record<string, Json | undefined> {
  return (
    value !== null && value !== undefined && typeof value === "object" && !Array.isArray(value)
  );
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function extractOffboardingDirectRoleResult(
  result: Json | null,
): OffboardingDirectRoleSummary {
  if (!isPlainRecord(result)) {
    return { removedDirectRoles: [], remainingDirectRoles: [] };
  }

  const removed = new Set<string>();
  if (Array.isArray(result.removedDirectRoles)) {
    for (const entry of result.removedDirectRoles) {
      const role = nonEmptyString(entry);
      if (role) {
        removed.add(role);
      }
    }
  }

  const remaining: OffboardingRemainingDirectRole[] = [];
  if (Array.isArray(result.remainingDirectRoles)) {
    for (const entry of result.remainingDirectRoles) {
      if (!isPlainRecord(entry)) continue;
      const role = nonEmptyString(entry.role);
      if (!role) continue;
      const reason: ConnectorErrorReason =
        typeof entry.reason === "string" && CONNECTOR_ERROR_REASON_SET.has(entry.reason)
          ? (entry.reason as ConnectorErrorReason)
          : "unknown";
      remaining.push({ role, reason });
    }
  }

  return {
    removedDirectRoles: [...removed].sort(),
    remainingDirectRoles: remaining.sort((a, b) => a.role.localeCompare(b.role)),
  };
}
