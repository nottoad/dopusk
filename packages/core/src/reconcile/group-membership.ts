import type { ConnectorSchema } from "@dopusk/connector-kit";
import type { DB, DopuskDatabase } from "@dopusk/db";
import type { Transaction } from "kysely";

type EnforceBlock = "nested_groups" | "group_membership_unverified";

function asAttributes(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function hasIndirectGroupMembers(value: unknown): boolean {
  const { nestedGroups, hasCustomerMembership } = asAttributes(value);
  return hasCustomerMembership === true || (Array.isArray(nestedGroups) && nestedGroups.length > 0);
}

export function groupEnforceBlock(
  schema: ConnectorSchema | undefined,
  value: unknown,
): EnforceBlock | undefined {
  if (!schema?.requiresDirectMembershipForEnforce) return undefined;
  if (hasIndirectGroupMembers(value)) return "nested_groups";
  const { nestedGroups, hasCustomerMembership } = asAttributes(value);
  if (!Array.isArray(nestedGroups) || hasCustomerMembership !== false) {
    return "group_membership_unverified";
  }
  return undefined;
}

export async function snapshotGroupEnforceBlock(
  db: DopuskDatabase | Transaction<DB>,
  schema: ConnectorSchema | undefined,
  systemId: string,
  ref: unknown,
): Promise<EnforceBlock | undefined> {
  if (!schema?.requiresDirectMembershipForEnforce) return undefined;
  const { object } = asAttributes(ref);
  const group =
    typeof object !== "string"
      ? undefined
      : await db
          .selectFrom("external_object")
          .select("attrs")
          .where("system_id", "=", systemId)
          .where("kind", "=", "group")
          .where("parent_external_id", "=", "")
          .where("external_id", "=", object)
          .executeTakeFirst();
  return groupEnforceBlock(schema, group?.attrs);
}
