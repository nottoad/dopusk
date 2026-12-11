import type { RequestOffboarding } from "@dopusk/contract";
import type { Json } from "@dopusk/db";
import { sql } from "kysely";
import { AUDIT_ACTION, AUDIT_OBJECT_TYPE } from "../audit";
import {
  PERSON_COLUMNS,
  type RequestRow,
  type RequestsDb,
  toPersonSummary,
} from "../requests/common";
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

function auditedIds(details: Json | null, key: string): string[] {
  const value = isPlainRecord(details) ? details[key] : undefined;
  return Array.isArray(value) ? value.filter((id) => typeof id === "number").map(String) : [];
}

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

// Reads only. A step is listed when the request's own audit records, a task naming the request or
// a revocation inside its time window ties it to this request; nothing of a later offboarding of
// the same person counts.
export async function loadRequestOffboarding(
  db: RequestsDb,
  request: Pick<RequestRow, "id" | "beneficiary_id" | "created_at">,
): Promise<RequestOffboarding | undefined> {
  const personId = request.beneficiary_id;
  const [person, offboardings, events] = await Promise.all([
    db.selectFrom("person").select("status").where("id", "=", personId).executeTakeFirstOrThrow(),
    db
      .selectFrom("request")
      .select(["id", "created_at"])
      .where("beneficiary_id", "=", personId)
      .where("kind", "=", "offboarding")
      .orderBy("created_at", "asc")
      .orderBy("id", "asc")
      .execute(),
    db
      .selectFrom("audit_event")
      .select(["occurred_at", "actor_id", "details"])
      .where("object_type", "=", AUDIT_OBJECT_TYPE.PERSON)
      .where("object_id", "=", personId)
      .where("action", "=", AUDIT_ACTION.PERSON_OFFBOARDED)
      .where(sql<string>`details->>'requestId'`, "=", request.id)
      .orderBy("id", "asc")
      .execute(),
  ]);

  const next = offboardings[offboardings.findIndex((row) => row.id === request.id) + 1];
  // The offboarding whose steps still decide the request status and can be retried.
  const current = next === undefined && person.status === "disabled";
  const inWindow = (at: Date | null): boolean =>
    at === null
      ? next === undefined
      : at >= request.created_at && (next === undefined || at < next.created_at);

  const isRetry = (details: Json | null) => isPlainRecord(details) && details.retry === true;
  const start = events.find((event) => !isRetry(event.details));
  const retries = events.filter((event) => isRetry(event.details));
  const retryTaskIds = retries.flatMap((event) => auditedIds(event.details, "taskIds"));
  const listedTaskIds = new Set([
    ...auditedIds(start?.details ?? null, "disableAccountTaskIds"),
    ...retryTaskIds,
  ]);

  const accounts: AccountStep[] = [];
  let accountRetryable = false;
  const disableTasks = (
    await db
      .selectFrom("outbox_task")
      .select(["id", "system_id", "status", "result", "payload", "finished_at"])
      .where("operation", "=", "disable_account")
      .where("person_id", "=", personId)
      .orderBy("id", "asc")
      .execute()
  ).filter((task): task is typeof task & { system_id: string } => {
    if (task.system_id === null) return false;
    const named = extractTaskRequestId(task.payload);
    if (named === request.id || listedTaskIds.has(task.id)) return true;
    // Drift enforcement names no request, yet the running offboarding counts its tasks.
    return current && named === null && (task.status !== "done" || inWindow(task.finished_at));
  });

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
      const named = extractTaskRequestId(latest.payload);
      accountRetryable ||= status === "failed" && (named === null || named === request.id);
      for (const account of own) {
        accounts.push({
          accountId: Number(account.id),
          ...(account.login !== null ? { login: account.login } : {}),
          ...step,
        });
      }
    }
  }

  const retriedGrantIds =
    retryTaskIds.length === 0
      ? []
      : (
          await db
            .selectFrom("outbox_task")
            .select("grant_id")
            .where("id", "in", retryTaskIds)
            .where("operation", "=", "sync_grant")
            .execute()
        ).flatMap((task) => (task.grant_id === null ? [] : [task.grant_id]));
  const listedGrantIds = [
    ...new Set([...auditedIds(start?.details ?? null, "revokedGrantIds"), ...retriedGrantIds]),
  ];

  const grantRows = await db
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
    .where("access_grant.person_id", "=", personId)
    .where((eb) => {
      const revokedInWindow = eb.and([
        eb("access_grant.status", "=", "revoked"),
        eb("access_grant.revoke_reason", "=", "offboarding"),
        eb("access_grant.revoked_at", ">=", request.created_at),
        ...(next ? [eb("access_grant.revoked_at", "<", next.created_at)] : []),
      ]);
      return eb.or([
        revokedInWindow,
        ...(listedGrantIds.length > 0 ? [eb("access_grant.id", "in", listedGrantIds)] : []),
        ...(current ? [eb("access_grant.status", "=", "revoking")] : []),
      ]);
    })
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
        inWindow(task.finished_at)
      );
    });

    const open = current && row.status === "revoking";
    // An open revocation is judged by its newest task of any kind, like the request status.
    const latest = open ? tasks[tasks.length - 1] : attempts[attempts.length - 1];
    let status: GrantStep["status"];
    let doneAt: Date | null = null;
    if (!open && row.status === "revoked" && row.revoked_at && inWindow(row.revoked_at)) {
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

  if (!start && accounts.length === 0 && grants.length === 0) {
    return undefined;
  }

  const actorIds = retries.flatMap((event) => (event.actor_id === null ? [] : [event.actor_id]));
  const actors =
    actorIds.length === 0
      ? []
      : await db.selectFrom("person").select(PERSON_COLUMNS).where("id", "in", actorIds).execute();

  return {
    canRetry: current && (accountRetryable || grantRetryable),
    accounts,
    grants,
    retries: retries.map((event) => {
      const actor = actors.find((row) => row.id === event.actor_id);
      return {
        at: event.occurred_at.toISOString(),
        ...(actor ? { actor: toPersonSummary(actor) } : {}),
      };
    }),
  };
}
