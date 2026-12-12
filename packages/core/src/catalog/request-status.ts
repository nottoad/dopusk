import type { RequestStatus } from "@dopusk/contract";
import type { DB } from "@dopusk/db";
import { sql, type Transaction } from "kysely";

const CLOSED_STATUSES: ReadonlySet<RequestStatus> = new Set(["completed", "rejected", "cancelled"]);

// Items an access package closed follow the item that closed it: they count only when nothing
// else is left, so a rejected item leaves the request rejected, not cancelled.
export function countedItemStatuses(
  items: readonly { status: string; cancel_reason: string | null }[],
): string[] {
  const counted = items.filter(
    (item) => !(item.status === "cancelled" && item.cancel_reason === "bundle_closed"),
  );
  return (counted.length > 0 ? counted : items).map((item) => item.status);
}

// State machine of docs/ARCHITECTURE.md section 3 for requests with items (access, onboarding).
export function deriveRequestStatus(itemStatuses: readonly string[]): RequestStatus | undefined {
  if (itemStatuses.length === 0) {
    return undefined;
  }
  if (itemStatuses.includes("pending")) {
    return "pending";
  }
  if (itemStatuses.includes("approved")) {
    return "in_progress";
  }
  if (itemStatuses.includes("failed")) {
    return "failed";
  }
  if (itemStatuses.includes("provisioned")) {
    return "completed";
  }
  return itemStatuses.includes("cancelled") ? "cancelled" : "rejected";
}

async function adjustOnboardingRequestStatus(
  trx: Transaction<DB>,
  requestId: string,
  beneficiaryId: string,
  baseStatus: RequestStatus,
): Promise<RequestStatus> {
  const [person, latestTask] = await Promise.all([
    trx.selectFrom("person").select("status").where("id", "=", beneficiaryId).executeTakeFirst(),
    trx
      .selectFrom("outbox_task")
      .select(["status", "system_id"])
      .where("operation", "=", "ensure_account")
      .where("person_id", "=", beneficiaryId)
      .where(sql<boolean>`${sql.ref("payload")}->>'onboardingRequestId' = ${requestId}`)
      .where("idempotency_key", "not like", "%:invite")
      .orderBy("id", "desc")
      .limit(1)
      .executeTakeFirst(),
  ]);

  if (person?.status === "active") {
    return baseStatus;
  }

  const account = latestTask
    ? await trx
        .selectFrom("external_account")
        .select("id")
        .where("system_id", "=", latestTask.system_id)
        .where("person_id", "=", beneficiaryId)
        .executeTakeFirst()
    : undefined;

  if (account) {
    return baseStatus;
  }

  if (latestTask?.status === "failed") {
    return "failed";
  }
  if (baseStatus === "completed") {
    return "in_progress";
  }
  return baseStatus;
}

export async function recalculateRequestStatuses(
  trx: Transaction<DB>,
  requestIds: Iterable<string>,
  now: Date,
): Promise<void> {
  for (const requestId of new Set(requestIds)) {
    const request = await trx
      .selectFrom("request")
      .select(["id", "kind", "beneficiary_id", "status"])
      .where("id", "=", requestId)
      .forUpdate()
      .executeTakeFirst();
    if (!request || request.kind === "offboarding") {
      continue;
    }
    const items = await trx
      .selectFrom("request_item")
      .select(["status", "cancel_reason"])
      .where("request_id", "=", requestId)
      .execute();
    let next = deriveRequestStatus(countedItemStatuses(items));
    if (next !== undefined && request.kind === "onboarding") {
      next = await adjustOnboardingRequestStatus(trx, request.id, request.beneficiary_id, next);
    }
    if (next === undefined || next === request.status) {
      continue;
    }
    await trx
      .updateTable("request")
      .set({ status: next, closed_at: CLOSED_STATUSES.has(next) ? now : null })
      .where("id", "=", requestId)
      .execute();
  }
}
