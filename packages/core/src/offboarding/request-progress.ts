import type { RequestOffboarding } from "@dopusk/contract";
import type { Json } from "@dopusk/db";
import { sql } from "kysely";
import {
  PERSON_COLUMNS,
  type RequestRow,
  type RequestsDb,
  toPersonSummary,
} from "../requests/common";
import {
  isWithinOffboarding,
  loadOffboardingDisableTasks,
  loadOffboardingGrantIds,
  loadOffboardingScope,
} from "./scope";
import {
  accountStepResults,
  extractTaskErrorReason,
  extractTaskRequestId,
  isPlainRecord,
  toStepSystem,
} from "./steps";

type AccountStep = RequestOffboarding["accounts"][number];
type GrantStep = RequestOffboarding["grants"][number];

interface StepTask {
  id: string;
  status: string;
  result: Json | null;
  payload: Json;
  finished_at: Date | null;
}

const SYSTEM_COLUMNS = [
  "target_system.code as system_code",
  "target_system.name as system_name",
  "target_system.mark as system_mark",
  "target_system.icon_at as system_icon_at",
] as const;

function groupBy<T>(rows: readonly T[], keyOf: (row: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const group = groups.get(key);
    if (group) {
      group.push(row);
    } else {
      groups.set(key, [row]);
    }
  }
  return groups;
}

function outcomeOfFailures(failed: StepTask | undefined, attempts: readonly StepTask[]) {
  const failures = attempts.flatMap((task) =>
    task.status === "failed" && task.finished_at !== null
      ? [{ at: task.finished_at.toISOString(), error: extractTaskErrorReason(task.result) }]
      : [],
  );
  return {
    ...(failed ? { error: extractTaskErrorReason(failed.result) } : {}),
    ...(failed?.finished_at ? { at: failed.finished_at.toISOString() } : {}),
    ...(failures.length > 0 ? { failures } : {}),
  };
}

// Reads only. Which tasks and grants are this request's is decided in ./scope.
export async function loadRequestOffboarding(
  db: RequestsDb,
  request: Pick<RequestRow, "id" | "beneficiary_id" | "created_at">,
): Promise<RequestOffboarding | undefined> {
  const personId = request.beneficiary_id;
  const [person, scope] = await Promise.all([
    db.selectFrom("person").select("status").where("id", "=", personId).executeTakeFirstOrThrow(),
    loadOffboardingScope(db, request),
  ]);
  // The offboarding whose steps still decide the request status and can be retried.
  const current = scope.endedAt === undefined && person.status === "disabled";

  const accounts: AccountStep[] = [];
  let accountRetryable = false;
  const disableTasks = await loadOffboardingDisableTasks(db, scope);

  if (disableTasks.length > 0) {
    const tasksBySystem = groupBy(disableTasks, (task) => task.system_id);
    const systemIds = [...tasksBySystem.keys()];
    const [systems, externalAccounts] = await Promise.all([
      db
        .selectFrom("target_system")
        .select(["target_system.id", ...SYSTEM_COLUMNS])
        .where("target_system.id", "in", systemIds)
        .orderBy("target_system.code", "asc")
        .execute(),
      db
        .selectFrom("external_account")
        .select(["id", "system_id", "login"])
        .where("person_id", "=", personId)
        .where("system_id", "in", systemIds)
        .orderBy("id", "asc")
        .execute(),
    ]);
    for (const system of systems) {
      const attempts = tasksBySystem.get(system.id) ?? [];
      const latest = attempts[attempts.length - 1];
      if (!latest) continue;
      const status =
        latest.status === "done" ? "done" : latest.status === "failed" ? "failed" : "queued";
      const step: AccountStep = {
        system: toStepSystem(system),
        status,
        ...outcomeOfFailures(status === "failed" ? latest : undefined, attempts),
        ...(status === "done" && latest.finished_at !== null
          ? { at: latest.finished_at.toISOString() }
          : {}),
        ...accountStepResults(status, attempts, latest.result),
      };
      const own = externalAccounts.filter((account) => account.system_id === system.id);
      if (own.length === 0) {
        accounts.push(step);
        continue;
      }
      accountRetryable ||= status === "failed";
      for (const account of own) {
        accounts.push({
          accountId: Number(account.id),
          ...(account.login !== null ? { login: account.login } : {}),
          ...step,
        });
      }
    }
  }

  const grantIds = await loadOffboardingGrantIds(db, scope, current);
  const grantRows =
    grantIds.length === 0
      ? []
      : await db
          .selectFrom("access_grant")
          .innerJoin("entitlement", "entitlement.id", "access_grant.entitlement_id")
          .innerJoin("target_system", "target_system.id", "entitlement.system_id")
          .select([
            "access_grant.id",
            "access_grant.status",
            "access_grant.revoked_at",
            "entitlement.id as entitlement_id",
            "entitlement.name as entitlement_name",
            sql<string | null>`entitlement.external_ref ->> 'object'`.as("object"),
            "target_system.id as system_id",
            "target_system.connector_type",
            ...SYSTEM_COLUMNS,
          ])
          .where("access_grant.id", "in", grantIds)
          .orderBy("target_system.code", "asc")
          .orderBy("access_grant.id", "asc")
          .execute();

  const syncTasks =
    grantRows.length === 0
      ? []
      : await db
          .selectFrom("outbox_task")
          .select([
            "id",
            "grant_id",
            "status",
            "result",
            "payload",
            "finished_at",
            "idempotency_key",
          ])
          .where("operation", "=", "sync_grant")
          .where(
            "grant_id",
            "in",
            grantRows.map((row) => row.id),
          )
          .orderBy("id", "asc")
          .execute();
  const syncTasksByGrant = groupBy(syncTasks, (task) => task.grant_id ?? "");

  let grantRetryable = false;
  const unexplained: { step: GrantStep; systemId: string; object: string }[] = [];
  const grants = grantRows.map((row): GrantStep => {
    const tasks = syncTasksByGrant.get(row.id) ?? [];
    // Tasks queued before requests were named are tied by the revocation key and their time.
    const attempts = tasks.filter((task) => {
      const named = extractTaskRequestId(task.payload);
      if (named !== null) return named === request.id;
      return (
        task.idempotency_key.startsWith(`sync_grant:${row.id}:revoking:`) &&
        isWithinOffboarding(scope, task.finished_at)
      );
    });

    const open = current && row.status === "revoking";
    // An open revocation is judged by its newest task of any kind, like the request status.
    const latest = open ? tasks[tasks.length - 1] : attempts[attempts.length - 1];
    let status: GrantStep["status"];
    let doneAt: Date | null = null;
    if (
      !open &&
      row.status === "revoked" &&
      row.revoked_at &&
      isWithinOffboarding(scope, row.revoked_at)
    ) {
      status = "revoked";
      doneAt = row.revoked_at;
    } else if (latest?.status === "failed") {
      status = "failed";
    } else if (open || latest?.status === "queued") {
      status = "revoking";
    } else if (latest?.status === "done" && row.status === "revoked") {
      status = "revoked";
      doneAt = latest.finished_at;
    } else {
      status = "unknown";
    }
    grantRetryable ||= open && (latest === undefined || latest.status === "failed");

    const failed = status === "failed" ? latest : undefined;
    const step: GrantStep = {
      grantId: Number(row.id),
      entitlementId: Number(row.entitlement_id),
      entitlementName: row.entitlement_name,
      system: toStepSystem(row),
      status,
      ...outcomeOfFailures(
        failed,
        failed && !attempts.includes(failed) ? [...attempts, failed] : attempts,
      ),
      ...(doneAt ? { at: doneAt.toISOString() } : {}),
    };

    if (failed && step.error === "system_denied") {
      const detail = isPlainRecord(failed.result) ? failed.result.connectorDetail : undefined;
      if (detail === "read_only") {
        step.errorDetail = { code: "vpn_endpoint_read_only", source: "attempt" };
      } else if (detail === undefined && row.connector_type === "vpn" && row.object !== null) {
        unexplained.push({ step, systemId: row.system_id, object: row.object });
      }
    }
    return step;
  });

  // A refusal stored without a detail can only be compared with the endpoint as last seen.
  if (unexplained.length > 0) {
    const readOnly = await db
      .selectFrom("external_object")
      .select(["system_id", "external_id"])
      .where("kind", "=", "group")
      .where(
        "system_id",
        "in",
        unexplained.map((entry) => entry.systemId),
      )
      .where(sql<string>`attrs->>'mode'`, "=", "readOnly")
      .execute();
    for (const entry of unexplained) {
      if (readOnly.some((o) => o.system_id === entry.systemId && o.external_id === entry.object)) {
        entry.step.errorDetail = { code: "vpn_endpoint_read_only", source: "snapshot" };
      }
    }
  }

  if (!scope.recorded && accounts.length === 0 && grants.length === 0) {
    return undefined;
  }

  // A retry by person also records an event when it queued nothing.
  const retries = scope.retries.filter((retry) => retry.taskIds.length > 0);
  const actorIds = retries.flatMap((retry) => (retry.actorId === null ? [] : [retry.actorId]));
  const actors =
    actorIds.length === 0
      ? []
      : await db.selectFrom("person").select(PERSON_COLUMNS).where("id", "in", actorIds).execute();

  return {
    canRetry: current && (accountRetryable || grantRetryable),
    accounts,
    grants,
    retries: retries.map((retry) => {
      const actor = actors.find((row) => row.id === retry.actorId);
      return {
        at: retry.occurredAt.toISOString(),
        ...(actor ? { actor: toPersonSummary(actor) } : {}),
      };
    }),
  };
}
