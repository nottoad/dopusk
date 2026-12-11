import type { Json } from "@dopusk/db";
import { sql } from "kysely";
import { AUDIT_ACTION, AUDIT_OBJECT_TYPE } from "../audit";
import type { RequestRow, RequestsDb } from "../requests/common";
import { extractTaskRequestId, isPlainRecord } from "./steps";

// What ties outbox tasks and grants to one offboarding of a person. The status, the retry and both
// cards select through this module, so they cannot disagree.
export interface OffboardingScope {
  readonly requestId: string;
  readonly personId: string;
  readonly startedAt: Date;
  // When the person's next offboarding began; absent for the latest one.
  readonly endedAt: Date | undefined;
  readonly recorded: boolean;
  readonly retries: readonly OffboardingRetry[];
  readonly listedTaskIds: ReadonlySet<string>;
  readonly listedGrantIds: readonly string[];
}

export interface OffboardingRetry {
  readonly occurredAt: Date;
  readonly actorId: string | null;
  readonly taskIds: readonly string[];
}

export interface DisableTask {
  readonly id: string;
  readonly system_id: string;
  readonly status: string;
  readonly result: Json | null;
  readonly payload: Json;
  readonly finished_at: Date | null;
}

function auditedIds(details: Json | null, key: string): string[] {
  const value = isPlainRecord(details) ? details[key] : undefined;
  return Array.isArray(value) ? value.filter((id) => typeof id === "number").map(String) : [];
}

export async function loadOffboardingScope(
  db: RequestsDb,
  request: Pick<RequestRow, "id" | "beneficiary_id" | "created_at">,
): Promise<OffboardingScope> {
  const personId = request.beneficiary_id;
  const [offboardings, events] = await Promise.all([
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

  const isRetry = (details: Json | null) => isPlainRecord(details) && details.retry === true;
  const start = events.find((event) => !isRetry(event.details));
  const retries = events
    .filter((event) => isRetry(event.details))
    .map((event) => ({
      occurredAt: event.occurred_at,
      actorId: event.actor_id,
      taskIds: auditedIds(event.details, "taskIds"),
    }));
  const startDetails = start?.details ?? null;

  return {
    requestId: request.id,
    personId,
    startedAt: request.created_at,
    endedAt: offboardings[offboardings.findIndex((row) => row.id === request.id) + 1]?.created_at,
    recorded: start !== undefined,
    retries,
    listedTaskIds: new Set([
      ...auditedIds(startDetails, "disableAccountTaskIds"),
      ...retries.flatMap((retry) => retry.taskIds),
    ]),
    listedGrantIds: [
      ...auditedIds(startDetails, "revokedGrantIds"),
      ...auditedIds(startDetails, "alreadyRevokingGrantIds"),
    ],
  };
}

// No time means still running, which only the latest offboarding can be waiting for.
export function isWithinOffboarding(scope: OffboardingScope, at: Date | null): boolean {
  if (at === null) return scope.endedAt === undefined;
  return at >= scope.startedAt && (scope.endedAt === undefined || at < scope.endedAt);
}

// An account step is a task that names the request, one its audit records list (a task still queued
// from an earlier offboarding is reused and keeps that name), or one naming no request, as the
// reconcile queues them, that falls within the request's time. Oldest first.
export async function loadOffboardingDisableTasks(
  db: RequestsDb,
  scope: OffboardingScope,
): Promise<DisableTask[]> {
  const rows = await db
    .selectFrom("outbox_task")
    .select(["id", "system_id", "status", "result", "payload", "finished_at"])
    .where("operation", "=", "disable_account")
    .where("person_id", "=", scope.personId)
    .orderBy("id", "asc")
    .execute();

  return rows.filter((task): task is typeof task & { system_id: string } => {
    if (task.system_id === null) return false;
    if (scope.listedTaskIds.has(task.id)) return true;
    const named = extractTaskRequestId(task.payload);
    return named === null
      ? isWithinOffboarding(scope, task.finished_at)
      : named === scope.requestId;
  });
}

// The grants an offboarding answers for: those its audit records list, those revoked for offboarding
// within its time and, while it is the current one, whatever is still revoking.
export async function loadOffboardingGrantIds(
  db: RequestsDb,
  scope: OffboardingScope,
  current: boolean,
): Promise<string[]> {
  const retryTaskIds = scope.retries.flatMap((retry) => retry.taskIds);
  const retried =
    retryTaskIds.length === 0
      ? []
      : await db
          .selectFrom("outbox_task")
          .select("grant_id")
          .where("id", "in", retryTaskIds)
          .where("operation", "=", "sync_grant")
          .execute();
  const listed = [
    ...new Set([
      ...scope.listedGrantIds,
      ...retried.flatMap((task) => (task.grant_id === null ? [] : [task.grant_id])),
    ]),
  ];

  const rows = await db
    .selectFrom("access_grant")
    .select("id")
    .where("person_id", "=", scope.personId)
    .where((eb) =>
      eb.or([
        eb.and([
          eb("status", "=", "revoked"),
          eb("revoke_reason", "=", "offboarding"),
          eb("revoked_at", ">=", scope.startedAt),
          ...(scope.endedAt ? [eb("revoked_at", "<", scope.endedAt)] : []),
        ]),
        ...(listed.length > 0 ? [eb("id", "in", listed)] : []),
        ...(current ? [eb("status", "=", "revoking")] : []),
      ]),
    )
    .execute();
  return rows.map((row) => row.id);
}
