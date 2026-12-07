import type { ConnectorSchema, ExternalRef, ObjectDiff } from "@dopusk/connector-kit";
import type { DB, Json } from "@dopusk/db";
import type { Transaction } from "kysely";
import { loadForbiddenSnapshotRoles } from "../catalog/external-ref";

export interface ObjectDriftDetails {
  readonly group_missing?: true;
  readonly roles?: Pick<ObjectDiff, "missing" | "extra">;
}

interface ObjectObservation {
  readonly details: ObjectDriftDetails;
  readonly lastError: "system_denied" | "role_missing" | null;
}

export type ObjectObservations = ReadonlyMap<string, ObjectObservation | null>;

export async function observeObjectDrift(
  trx: Transaction<DB>,
  input: {
    systemId: string;
    snapshotAt: Date;
    schema: ConnectorSchema;
    targets: ReadonlyMap<string, ExternalRef>;
    groups: ReadonlyMap<string, Json>;
  },
): Promise<ObjectObservations> {
  const applies = await trx
    .selectFrom("outbox_task")
    .select("entitlement_id")
    .distinct()
    .where("entitlement_id", "in", [...input.targets.keys()])
    .where("operation", "=", "apply_entitlement")
    .where((eb) => eb.or([eb("status", "=", "queued"), eb("finished_at", ">", input.snapshotAt)]))
    .execute();
  const skipped = new Set(applies.map((row) => row.entitlement_id));

  const observed = [...input.targets]
    .filter(([id]) => !skipped.has(id))
    .map(([id, ref]) => {
      const group = input.groups.get(ref.object);
      const attrs =
        group !== undefined && group !== null && typeof group === "object" && !Array.isArray(group)
          ? group
          : undefined;
      const diff = input.schema.diffObject?.(ref, attrs);
      const details: ObjectDriftDetails | null = !input.groups.has(ref.object)
        ? { group_missing: true }
        : diff && (diff.missing.length > 0 || diff.extra.length > 0)
          ? { roles: { missing: diff.missing, extra: diff.extra } }
          : null;
      return { id, details, diff };
    });

  const roleDiffs = observed.flatMap(({ details, diff }) =>
    details !== null && diff ? [diff] : [],
  );
  const missingRoleIds = [...new Set(roleDiffs.flatMap((diff) => diff.missing))];
  const [present, forbidden] = await Promise.all([
    missingRoleIds.length > 0
      ? trx
          .selectFrom("external_object")
          .select("external_id")
          .where("system_id", "=", input.systemId)
          .where("kind", "=", "role")
          .where("external_id", "in", missingRoleIds)
          .execute()
      : [],
    roleDiffs.some((diff) => diff.expectedRoles.length > 0)
      ? loadForbiddenSnapshotRoles(trx, input.systemId)
      : new Set<string>(),
  ]);
  const presentRoleIds = new Set(present.map((row) => row.external_id));
  return new Map(
    observed.map(({ id, details, diff }) => {
      if (details === null) {
        return [id, null];
      }
      const lastError = diff?.expectedRoles.some((role) => forbidden.has(role))
        ? "system_denied"
        : diff?.missing.some((role) => !presentRoleIds.has(role))
          ? "role_missing"
          : null;
      return [id, { details, lastError }];
    }),
  );
}
