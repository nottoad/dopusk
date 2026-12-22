import type { SystemConfig } from "@dopusk/config";
import {
  type Connector,
  type ConnectorAccount,
  ConnectorError,
  type ConnectorSchema,
  type ExternalRef,
} from "@dopusk/connector-kit";
import {
  type ConnectorErrorReason,
  connectorErrorReasonSchema,
  type OffboardingRemainingMembership,
} from "@dopusk/contract";

export type { OffboardingRemainingMembership };

import type { DB, DopuskDatabase, Json } from "@dopusk/db";
import type { Transaction } from "kysely";

const CONNECTOR_ERROR_REASON_SET: ReadonlySet<string> = new Set(connectorErrorReasonSchema.options);

export interface SnapshotAccountMembership {
  readonly object: string;
  readonly name?: string;
  readonly attrs: Json;
}

export interface OffboardingMembershipSummary {
  readonly removedMemberships: readonly string[];
  readonly remainingMemberships: readonly OffboardingRemainingMembership[];
}

export interface RemoveAccountSnapshotMembershipsInput {
  readonly memberships: readonly SnapshotAccountMembership[];
  readonly account: ConnectorAccount;
  readonly connection: SystemConfig["connection"] | undefined;
  readonly schema: ConnectorSchema | undefined;
  readonly connector: Pick<Connector, "revoke">;
  readonly signal?: AbortSignal;
  readonly onError?: (error: unknown) => Promise<void>;
}

export interface RemoveAccountSnapshotMembershipsResult extends OffboardingMembershipSummary {
  readonly hasRetryableFailure: boolean;
  // The system no longer has the account; the memberships not listed as removed went with it.
  readonly accountMissing: boolean;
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

function normalizeConnectorErrorReason(error: unknown): ConnectorErrorReason {
  if (error instanceof ConnectorError && CONNECTOR_ERROR_REASON_SET.has(error.reason)) {
    return error.reason;
  }
  return "unknown";
}

export async function loadAccountSnapshotMemberships(
  db: DopuskDatabase | Transaction<DB>,
  systemId: string,
  accountExternalId: string,
): Promise<SnapshotAccountMembership[]> {
  const rows = await db
    .selectFrom("external_object as m")
    .leftJoin("external_object as g", (join) =>
      join
        .onRef("g.system_id", "=", "m.system_id")
        .on("g.kind", "=", "group")
        .on("g.parent_external_id", "=", "")
        .onRef("g.external_id", "=", "m.parent_external_id"),
    )
    .select(["m.parent_external_id as object", "m.attrs as attrs", "g.name as group_name"])
    .where("m.system_id", "=", systemId)
    .where("m.kind", "=", "membership")
    .where("m.external_id", "=", accountExternalId)
    .orderBy("m.parent_external_id", "asc")
    .execute();

  const memberships: SnapshotAccountMembership[] = [];
  for (const row of rows) {
    const object = nonEmptyString(row.object);
    if (!object) continue;
    const name = nonEmptyString(row.group_name);
    memberships.push({
      object,
      ...(name !== undefined ? { name } : {}),
      attrs: row.attrs,
    });
  }
  return memberships;
}

export function buildMembershipRevokeRef(
  object: string,
  attrs: Json,
  schema: ConnectorSchema | undefined,
): ExternalRef {
  const levels = schema?.levels?.(object);
  if (levels && levels.length > 0) {
    const rawLevel = isPlainRecord(attrs) ? nonEmptyString(attrs.level) : undefined;
    const level = rawLevel !== undefined && levels.includes(rawLevel) ? rawLevel : levels[0];
    const ref: ExternalRef & { readonly level?: string } = { object, level };
    return ref;
  }
  return { object };
}

export function isSnapshotMembershipInScope(
  object: string,
  ref: ExternalRef,
  connection: SystemConfig["connection"] | undefined,
  schema: ConnectorSchema | undefined,
): boolean {
  if (!schema) {
    return false;
  }
  if (schema.inScope) {
    return schema.inScope(connection, object);
  }
  return schema.externalRef.safeParse(ref).success;
}

export function filterInScopeSnapshotMemberships(
  memberships: readonly SnapshotAccountMembership[],
  connection: SystemConfig["connection"] | undefined,
  schema: ConnectorSchema | undefined,
): Array<{ readonly membership: SnapshotAccountMembership; readonly ref: ExternalRef }> {
  const result: Array<{
    readonly membership: SnapshotAccountMembership;
    readonly ref: ExternalRef;
  }> = [];
  for (const membership of memberships) {
    const ref = buildMembershipRevokeRef(membership.object, membership.attrs, schema);
    if (isSnapshotMembershipInScope(membership.object, ref, connection, schema)) {
      result.push({ membership, ref });
    }
  }
  return result;
}

export async function removeAccountSnapshotMemberships(
  input: RemoveAccountSnapshotMembershipsInput,
): Promise<RemoveAccountSnapshotMembershipsResult> {
  const targets = filterInScopeSnapshotMemberships(
    input.memberships,
    input.connection,
    input.schema,
  );
  const removed = new Set<string>();
  const remaining: OffboardingRemainingMembership[] = [];
  let hasRetryableFailure = false;

  const { signal } = input;
  for (const { membership, ref } of targets) {
    try {
      if (signal?.aborted) {
        throw new ConnectorError(
          "retryable",
          "system_unavailable",
          "The attempt was cancelled before the revocation",
        );
      }
      const outcome = await input.connector.revoke(input.account, ref, signal && { signal });
      if (outcome.result === "changed") {
        removed.add(membership.object);
      } else if (outcome.accountMissing) {
        return {
          removedMemberships: [...removed].sort(),
          remainingMemberships: [],
          hasRetryableFailure: false,
          accountMissing: true,
        };
      }
    } catch (error) {
      await input.onError?.(error);
      const reason = normalizeConnectorErrorReason(error);
      if (!(error instanceof ConnectorError) || error.kind === "retryable") {
        hasRetryableFailure = true;
      }
      remaining.push({
        object: membership.object,
        ...(membership.name !== undefined ? { name: membership.name } : {}),
        reason,
      });
    }
  }

  return {
    removedMemberships: [...removed].sort(),
    remainingMemberships: remaining.sort((a, b) => a.object.localeCompare(b.object)),
    hasRetryableFailure,
    accountMissing: false,
  };
}

export function extractOffboardingMembershipResult(
  result: Json | null,
): OffboardingMembershipSummary {
  if (!isPlainRecord(result)) {
    return { removedMemberships: [], remainingMemberships: [] };
  }

  const removed = new Set<string>();
  if (Array.isArray(result.removedMemberships)) {
    for (const entry of result.removedMemberships) {
      const object = nonEmptyString(entry);
      if (object) {
        removed.add(object);
      }
    }
  }

  const remaining: OffboardingRemainingMembership[] = [];
  if (Array.isArray(result.remainingMemberships)) {
    for (const entry of result.remainingMemberships) {
      if (!isPlainRecord(entry)) continue;
      const object = nonEmptyString(entry.object);
      if (!object) continue;
      const name = nonEmptyString(entry.name);
      const reason: ConnectorErrorReason =
        typeof entry.reason === "string" && CONNECTOR_ERROR_REASON_SET.has(entry.reason)
          ? (entry.reason as ConnectorErrorReason)
          : "unknown";
      remaining.push({
        object,
        ...(name !== undefined ? { name } : {}),
        reason,
      });
    }
  }

  return {
    removedMemberships: [...removed].sort(),
    remainingMemberships: remaining.sort((a, b) => a.object.localeCompare(b.object)),
  };
}

// Unites what earlier attempts removed: group paths or role keys, sorted and without repeats.
export function mergeRemovedMemberships(...lists: ReadonlyArray<readonly string[]>): string[] {
  const merged = new Set<string>();
  for (const list of lists) {
    for (const item of list) {
      const object = nonEmptyString(item);
      if (object) {
        merged.add(object);
      }
    }
  }
  return [...merged].sort();
}
