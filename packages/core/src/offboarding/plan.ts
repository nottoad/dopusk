import { systemClock } from "@dopusk/config";
import {
  type OffboardApproveBody,
  type OffboardBody,
  type OffboardDecisionBody,
  type OffboardingPlan,
  type OffboardingPlanBlockedReason,
  type OffboardOwnershipTransfer,
  type OffboardRescheduleBody,
  type OffboardResponse,
  offboardOwnershipTransferSchema,
} from "@dopusk/contract";
import {
  type DB,
  type DopuskDatabase,
  OFFBOARDING_EXECUTE_QUEUE,
  type OffboardingPlan as OffboardingPlanRow,
} from "@dopusk/db";
import { getAppLogger } from "@dopusk/observability";
import { type Selectable, sql, type Transaction } from "kysely";
import { fromKysely, type PgBoss } from "pg-boss";
import type { Actor } from "../actor";
import {
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  type AuditedTransactionContext,
  type AuditReceipt,
  auditedTransaction,
} from "../audit";
import { requireAdmin } from "../auth";
import { AppError } from "../errors";
import { readOffboardingRequiresApproval } from "../settings/read-key";
import {
  findOpenOffboardingPlanId,
  lockAndValidateOffboardingTarget,
  lockPersonAndRecipients,
  type NormalizedOwnershipTransfer,
  normalizeJustification,
  normalizeOwnershipTransfer,
  normalizePersonId,
  type OffboardingTarget,
  type OffboardOptions,
  offboardPerson,
  runOffboarding,
  validateLockedOffboardingTarget,
  withDeadlockRetry,
} from "./service";

export interface OffboardPlanOptions extends OffboardOptions {
  boss: PgBoss;
  // The API starts its queue lazily; this runs before a delayed job is queued.
  ensureQueue?: () => Promise<void>;
}

export type ScheduledOffboardingOutcome = "executed" | "skipped" | "blocked" | "cancelled";

export interface OffboardingSweepResult {
  readonly executed: number;
  readonly blocked: number;
  readonly cancelled: number;
}

type PlanRow = Selectable<OffboardingPlanRow>;
type DbOrTrx = DopuskDatabase | Transaction<DB>;
type AuditRecorder = AuditedTransactionContext["audit"];

const OPEN_PLAN_STATUSES = ["pending_approval", "scheduled"] as const;
const SWEEP_BATCH_SIZE = 50;
const SYSTEM_ACTOR: Actor = { kind: "system", login: "system" };

// Rolls the transaction back when a run finds the plan already settled by someone else.
class PlanSettledElsewhere extends Error {}

function storedTransfer(plan: PlanRow): OffboardOwnershipTransfer | undefined {
  const parsed = offboardOwnershipTransferSchema.safeParse(plan.ownership_transfer);
  return parsed.success ? parsed.data : undefined;
}

// A run or a reschedule must not drop a handoff it cannot read back: it fails as an invalid
// transfer, which holds a scheduled plan instead of offboarding without the handoff.
function requireStoredTransfer(plan: PlanRow): OffboardOwnershipTransfer | undefined {
  if (plan.ownership_transfer === null) {
    return undefined;
  }
  const transfer = storedTransfer(plan);
  if (transfer === undefined) {
    throw new AppError("validation", "The planned ownership handoff is not valid", {
      issues: [{ path: "ownershipTransfer", message: "The stored handoff cannot be read" }],
    });
  }
  return transfer;
}

async function toPlanDto(db: DbOrTrx, plan: PlanRow): Promise<OffboardingPlan> {
  const ids = [plan.initiated_by, plan.approved_by, plan.blocked_person_id].filter(
    (id): id is string => id !== null,
  );
  const people = await db
    .selectFrom("person")
    .select(["id", "login", "full_name"])
    .where("id", "in", ids)
    .execute();
  const refOf = (id: string) => {
    const row = people.find((person) => person.id === id);
    if (!row) {
      throw new AppError("internal", "Offboarding plan references a missing person");
    }
    return { id: Number(row.id), login: row.login, fullName: row.full_name };
  };
  const transfer = storedTransfer(plan);
  return {
    id: Number(plan.id),
    personId: Number(plan.person_id),
    status: plan.status as OffboardingPlan["status"],
    justification: plan.justification,
    ...(plan.effective_at !== null ? { effectiveAt: plan.effective_at.toISOString() } : {}),
    ...(transfer !== undefined ? { ownershipTransfer: transfer } : {}),
    initiatedBy: refOf(plan.initiated_by),
    ...(plan.approved_by !== null ? { approvedBy: refOf(plan.approved_by) } : {}),
    ...(plan.approved_at !== null ? { approvedAt: plan.approved_at.toISOString() } : {}),
    createdAt: plan.created_at.toISOString(),
    ...(plan.blocked_reason !== null
      ? { blockedReason: plan.blocked_reason as OffboardingPlanBlockedReason }
      : {}),
    ...(plan.blocked_person_id !== null ? { blockedPerson: refOf(plan.blocked_person_id) } : {}),
    ...(plan.request_id !== null ? { requestId: Number(plan.request_id) } : {}),
  };
}

export async function loadOpenOffboardingPlan(
  db: DbOrTrx,
  personId: string,
): Promise<OffboardingPlan | undefined> {
  const plan = await db
    .selectFrom("offboarding_plan")
    .selectAll()
    .where("person_id", "=", personId)
    .where("status", "in", [...OPEN_PLAN_STATUSES])
    .executeTakeFirst();
  return plan ? toPlanDto(db, plan) : undefined;
}

async function findOpenPlan(trx: Transaction<DB>, personId: string): Promise<PlanRow | undefined> {
  return trx
    .selectFrom("offboarding_plan")
    .selectAll()
    .where("person_id", "=", personId)
    .where("status", "in", [...OPEN_PLAN_STATUSES])
    .executeTakeFirst();
}

async function lockPlan(trx: Transaction<DB>, planId: string): Promise<PlanRow> {
  const plan = await trx
    .selectFrom("offboarding_plan")
    .selectAll()
    .where("id", "=", planId)
    .forUpdate()
    .executeTakeFirst();
  if (!plan) {
    throw new AppError("internal", "Offboarding plan disappeared");
  }
  return plan;
}

function assertStatus(plan: PlanRow, expected: "pending_approval" | "scheduled"): void {
  if (plan.status === expected) {
    return;
  }
  if (plan.status !== "pending_approval" && plan.status !== "scheduled") {
    throw new AppError("conflict", "No offboarding of this person is open", {
      reason: "offboarding_not_open",
    });
  }
  throw new AppError(
    "conflict",
    expected === "pending_approval"
      ? "The offboarding is already approved"
      : "The offboarding is not approved yet",
    {
      reason:
        expected === "pending_approval" ? "offboarding_not_pending" : "offboarding_not_scheduled",
    },
  );
}

function notOpen(): AppError {
  return new AppError("conflict", "No offboarding of this person is open", {
    reason: "offboarding_not_open",
  });
}

async function lockPersonRow(trx: Transaction<DB>, personId: string) {
  const person = await trx
    .selectFrom("person")
    .select(["id", "login", "full_name"])
    .where("id", "=", personId)
    .forUpdate()
    .executeTakeFirst();
  if (!person) {
    throw new AppError("not_found", "Person not found");
  }
  return person;
}

function planAuditDetails(
  plan: PlanRow,
  person: { id: string; login: string; full_name: string },
): Record<string, unknown> {
  return {
    planId: Number(plan.id),
    personId: Number(person.id),
    personLogin: person.login,
    personName: person.full_name,
    ...(plan.effective_at !== null ? { effectiveAt: plan.effective_at.toISOString() } : {}),
  };
}

// The delayed job wakes the worker at the effective date. The plan row stays the source of truth:
// a job left over from an earlier date or a cancelled plan finds nothing due and does nothing.
async function enqueueExecution(
  trx: Transaction<DB>,
  options: OffboardPlanOptions,
  planId: string,
  effectiveAt: Date,
): Promise<void> {
  await options.ensureQueue?.();
  const jobId = await options.boss.send(
    OFFBOARDING_EXECUTE_QUEUE,
    { planId: Number(planId), effectiveAt: effectiveAt.toISOString() },
    {
      db: fromKysely(trx),
      startAfter: effectiveAt,
      retryLimit: 5,
      retryDelay: 30,
      retryBackoff: true,
      retryDelayMax: 600,
      expireInSeconds: 900,
    },
  );
  if (jobId === null) {
    throw new AppError("conflict", "Could not queue the scheduled offboarding", {
      reason: "enqueue_failed",
    });
  }
}

// Runs the offboarding a plan stands for and closes the plan with the new request.
async function completePlan(
  trx: Transaction<DB>,
  record: AuditRecorder,
  plan: PlanRow,
  target: OffboardingTarget,
  transfer: NormalizedOwnershipTransfer | undefined,
  now: Date,
  options: OffboardOptions,
  approval?: { approvedBy: string },
): Promise<AuditReceipt> {
  const run = await runOffboarding(
    trx,
    record,
    {
      target,
      authorPersonId: Number(plan.initiated_by),
      justification: plan.justification,
      ownershipTransfer: transfer,
      now,
      planId: plan.id,
    },
    options,
  );
  await trx
    .updateTable("offboarding_plan")
    .set({
      status: "completed",
      request_id: run.request.id,
      closed_at: now,
      updated_at: now,
      ...(approval ? { approved_by: approval.approvedBy, approved_at: now } : {}),
    })
    .where("id", "=", plan.id)
    .execute();
  return run.receipt;
}

export async function requestOffboarding(
  db: DopuskDatabase,
  actor: Actor | null,
  personId: number,
  body: OffboardBody,
  options: OffboardPlanOptions,
): Promise<OffboardResponse> {
  const admin = requireAdmin(actor);
  const targetPersonId = normalizePersonId(personId);
  const justification = normalizeJustification(body.justification);
  if (Number(targetPersonId) === admin.personId) {
    throw new AppError("forbidden", "Cannot offboard yourself", { reason: "own_account" });
  }
  const transfer = normalizeOwnershipTransfer(body.ownershipTransfer, targetPersonId);
  const clock = options.clock ?? systemClock;
  const effectiveAt = body.effectiveAt !== undefined ? new Date(body.effectiveAt) : undefined;
  const requiresApproval = await readOffboardingRequiresApproval(db);

  if (!requiresApproval && (effectiveAt === undefined || effectiveAt <= clock.now())) {
    return offboardPerson(db, actor, personId, body, options);
  }

  return withDeadlockRetry(() =>
    auditedTransaction(
      db,
      {
        actor: admin,
        clock,
        correlationId: options.correlationId,
        logger: options.logger,
        secretValues: options.secretValues,
      },
      async ({ trx, audit: record }) => {
        const now = clock.now();
        const target = await lockAndValidateOffboardingTarget(trx, targetPersonId, transfer, now);
        if ((await findOpenOffboardingPlanId(trx, target.person.id)) !== undefined) {
          throw new AppError("conflict", "An offboarding of this person is already open", {
            reason: "offboarding_already_open",
          });
        }

        const { plan, audits } = await openOffboardingPlan(
          trx,
          record,
          {
            target,
            initiatedBy: admin.personId,
            justification,
            effectiveAt,
            ownershipTransfer: transfer !== undefined ? body.ownershipTransfer : undefined,
            requiresApproval,
            now,
          },
          options,
        );
        return { result: await toPlanDto(trx, plan), audits };
      },
    ),
  );
}

// A plan a second admin approves, or, when no approval is needed, one waiting for its date.
export async function openOffboardingPlan(
  trx: Transaction<DB>,
  record: AuditRecorder,
  input: {
    target: OffboardingTarget;
    initiatedBy: number;
    justification: string;
    effectiveAt: Date | undefined;
    ownershipTransfer: OffboardOwnershipTransfer | undefined;
    requiresApproval: boolean;
    now: Date;
    auditDetails?: Readonly<Record<string, unknown>>;
  },
  options: OffboardPlanOptions,
): Promise<{ plan: PlanRow; audits: [AuditReceipt, ...AuditReceipt[]] }> {
  const { target, justification, effectiveAt, requiresApproval, now } = input;
  const scheduled = !requiresApproval;
  const plan = await trx
    .insertInto("offboarding_plan")
    .values({
      person_id: target.person.id,
      status: scheduled ? "scheduled" : "pending_approval",
      justification,
      effective_at: effectiveAt ?? null,
      ownership_transfer: input.ownershipTransfer ?? null,
      initiated_by: String(input.initiatedBy),
      created_at: now,
      updated_at: now,
    })
    .returningAll()
    .executeTakeFirstOrThrow();

  const details = planAuditDetails(plan, target.person);
  const requested = await record({
    action: AUDIT_ACTION.PERSON_OFFBOARDING_REQUESTED,
    objectType: AUDIT_OBJECT_TYPE.PERSON,
    objectId: Number(target.person.id),
    details: { ...details, ...input.auditDetails, comment: justification, requiresApproval },
  });
  const audits: [AuditReceipt, ...AuditReceipt[]] = [requested];
  if (scheduled && effectiveAt !== undefined) {
    await enqueueExecution(trx, options, plan.id, effectiveAt);
    audits.push(
      await record({
        action: AUDIT_ACTION.PERSON_OFFBOARDING_SCHEDULED,
        objectType: AUDIT_OBJECT_TYPE.PERSON,
        objectId: Number(target.person.id),
        details,
      }),
    );
  }
  return { plan, audits };
}

export async function approveOffboarding(
  db: DopuskDatabase,
  actor: Actor | null,
  personId: number,
  body: OffboardApproveBody,
  options: OffboardPlanOptions,
): Promise<OffboardingPlan> {
  const admin = requireAdmin(actor);
  const targetPersonId = normalizePersonId(personId);
  if (Number(targetPersonId) === admin.personId) {
    throw new AppError("forbidden", "Cannot approve your own offboarding", {
      reason: "own_account",
    });
  }
  const clock = options.clock ?? systemClock;

  return withDeadlockRetry(() =>
    auditedTransaction(
      db,
      {
        actor: admin,
        clock,
        correlationId: options.correlationId,
        logger: options.logger,
        secretValues: options.secretValues,
      },
      async ({ trx, audit: record }) => {
        const now = clock.now();
        const peek = await findOpenPlan(trx, targetPersonId);
        if (!peek) {
          throw notOpen();
        }
        assertStatus(peek, "pending_approval");
        const transfer = normalizeOwnershipTransfer(storedTransfer(peek), targetPersonId);
        const locked = await lockPersonAndRecipients(
          trx,
          targetPersonId,
          transfer?.uniqueRecipientIds ?? [],
        );
        const plan = await lockPlan(trx, peek.id);
        assertStatus(plan, "pending_approval");
        const sameTransfer = await trx
          .selectFrom("offboarding_plan")
          .select(
            sql<boolean>`ownership_transfer IS NOT DISTINCT FROM ${body.ownershipTransfer === null ? null : JSON.stringify(body.ownershipTransfer)}::jsonb`.as(
              "same",
            ),
          )
          .where("id", "=", plan.id)
          .executeTakeFirstOrThrow();
        if (
          Number(plan.id) !== body.planId ||
          (plan.effective_at?.getTime() ?? null) !==
            (body.effectiveAt === null ? null : new Date(body.effectiveAt).getTime()) ||
          !sameTransfer.same ||
          plan.effective_at?.getTime() !== peek.effective_at?.getTime() ||
          JSON.stringify(plan.ownership_transfer) !== JSON.stringify(peek.ownership_transfer)
        ) {
          throw new AppError(
            "conflict",
            "The offboarding plan changed; review it before approving",
            { reason: "stale_revision" },
          );
        }
        const rescheduledByAdmin = await trx
          .selectFrom("audit_event")
          .select("id")
          .where("object_type", "=", AUDIT_OBJECT_TYPE.PERSON)
          .where("object_id", "=", targetPersonId)
          .where("action", "=", AUDIT_ACTION.PERSON_OFFBOARDING_SCHEDULED)
          .where("actor_kind", "in", ["user", "agent"])
          .where("actor_id", "=", String(admin.personId))
          .where(sql<string>`details->>'planId'`, "=", plan.id)
          .where(sql<string | null>`details->>'previousEffectiveAt'`, "is not", null)
          .executeTakeFirst();
        if (String(admin.personId) === plan.initiated_by || rescheduledByAdmin) {
          throw new AppError("forbidden", "Cannot approve your own offboarding request", {
            reason: "own_request",
          });
        }
        const target = await validateLockedOffboardingTarget(trx, locked, transfer, now);

        const approvedBy = String(admin.personId);
        const approved = await record({
          action: AUDIT_ACTION.PERSON_OFFBOARDING_APPROVED,
          objectType: AUDIT_OBJECT_TYPE.PERSON,
          objectId: Number(target.person.id),
          details: {
            ...planAuditDetails(plan, target.person),
            initiatedBy: Number(plan.initiated_by),
          },
        });
        const audits: [AuditReceipt, ...AuditReceipt[]] = [approved];

        if (plan.effective_at === null || plan.effective_at <= now) {
          audits.push(
            await completePlan(trx, record, plan, target, transfer, now, options, { approvedBy }),
          );
        } else {
          await trx
            .updateTable("offboarding_plan")
            .set({
              status: "scheduled",
              approved_by: approvedBy,
              approved_at: now,
              updated_at: now,
            })
            .where("id", "=", plan.id)
            .execute();
          await enqueueExecution(trx, options, plan.id, plan.effective_at);
          audits.push(
            await record({
              action: AUDIT_ACTION.PERSON_OFFBOARDING_SCHEDULED,
              objectType: AUDIT_OBJECT_TYPE.PERSON,
              objectId: Number(target.person.id),
              details: planAuditDetails(plan, target.person),
            }),
          );
        }
        return { result: await toPlanDto(trx, await lockPlan(trx, plan.id)), audits };
      },
    ),
  );
}

async function closeOpenPlan(
  db: DopuskDatabase,
  actor: Actor | null,
  personId: number,
  body: OffboardDecisionBody,
  kind: "rejected" | "cancelled",
  options: OffboardOptions,
): Promise<OffboardingPlan> {
  const admin = requireAdmin(actor);
  const targetPersonId = normalizePersonId(personId);
  if (Number(targetPersonId) === admin.personId) {
    throw new AppError(
      "forbidden",
      `Cannot ${kind === "rejected" ? "reject" : "cancel"} your own offboarding`,
      {
        reason: "own_account",
      },
    );
  }
  const clock = options.clock ?? systemClock;

  return withDeadlockRetry(() =>
    auditedTransaction(
      db,
      {
        actor: admin,
        clock,
        correlationId: options.correlationId,
        logger: options.logger,
        secretValues: options.secretValues,
      },
      async ({ trx, audit: record }) => {
        const now = clock.now();
        const person = await lockPersonRow(trx, targetPersonId);
        const open = await findOpenPlan(trx, person.id);
        if (!open) {
          throw notOpen();
        }
        const plan = await lockPlan(trx, open.id);
        if (kind === "rejected") {
          assertStatus(plan, "pending_approval");
          if (String(admin.personId) === plan.initiated_by) {
            throw new AppError("forbidden", "Cannot reject your own offboarding request", {
              reason: "own_request",
            });
          }
        } else if (plan.status !== "pending_approval" && plan.status !== "scheduled") {
          throw notOpen();
        }

        const closed = await trx
          .updateTable("offboarding_plan")
          .set({
            status: kind,
            closed_by: String(admin.personId),
            closed_at: now,
            closing_note: body.note ?? null,
            blocked_reason: null,
            blocked_person_id: null,
            blocked_at: null,
            updated_at: now,
          })
          .where("id", "=", plan.id)
          .returningAll()
          .executeTakeFirstOrThrow();
        const receipt = await record({
          action:
            kind === "rejected"
              ? AUDIT_ACTION.PERSON_OFFBOARDING_REJECTED
              : AUDIT_ACTION.PERSON_OFFBOARDING_CANCELLED,
          objectType: AUDIT_OBJECT_TYPE.PERSON,
          objectId: Number(person.id),
          details: {
            ...planAuditDetails(plan, person),
            previousStatus: plan.status,
            ...(body.note !== undefined ? { comment: body.note } : {}),
          },
        });
        return { result: await toPlanDto(trx, closed), audit: receipt };
      },
    ),
  );
}

export function rejectOffboarding(
  db: DopuskDatabase,
  actor: Actor | null,
  personId: number,
  body: OffboardDecisionBody,
  options: OffboardOptions,
): Promise<OffboardingPlan> {
  return closeOpenPlan(db, actor, personId, body, "rejected", options);
}

export function cancelOffboarding(
  db: DopuskDatabase,
  actor: Actor | null,
  personId: number,
  body: OffboardDecisionBody,
  options: OffboardOptions,
): Promise<OffboardingPlan> {
  return closeOpenPlan(db, actor, personId, body, "cancelled", options);
}

export async function rescheduleOffboarding(
  db: DopuskDatabase,
  actor: Actor | null,
  personId: number,
  body: OffboardRescheduleBody,
  options: OffboardPlanOptions,
): Promise<OffboardingPlan> {
  const admin = requireAdmin(actor);
  const targetPersonId = normalizePersonId(personId);
  if (Number(targetPersonId) === admin.personId) {
    throw new AppError("forbidden", "Cannot reschedule your own offboarding", {
      reason: "own_account",
    });
  }
  const clock = options.clock ?? systemClock;
  const effectiveAt = new Date(body.effectiveAt);

  return withDeadlockRetry(() =>
    auditedTransaction(
      db,
      {
        actor: admin,
        clock,
        correlationId: options.correlationId,
        logger: options.logger,
        secretValues: options.secretValues,
      },
      async ({ trx, audit: record }) => {
        const now = clock.now();
        const peek = await findOpenPlan(trx, targetPersonId);
        if (!peek) {
          throw notOpen();
        }
        const rawTransfer =
          body.ownershipTransfer !== undefined
            ? body.ownershipTransfer
            : requireStoredTransfer(peek);
        const transfer = normalizeOwnershipTransfer(rawTransfer, targetPersonId);
        const target = await lockAndValidateOffboardingTarget(trx, targetPersonId, transfer, now);
        const plan = await lockPlan(trx, peek.id);
        assertStatus(plan, "scheduled");
        const pending = await readOffboardingRequiresApproval(trx);
        const approvalReset = plan.approved_at !== null && pending;

        const next = {
          ...plan,
          effective_at: effectiveAt,
          ownership_transfer: transfer !== undefined ? (rawTransfer ?? null) : null,
        };
        await trx
          .updateTable("offboarding_plan")
          .set({
            status: pending ? "pending_approval" : "scheduled",
            ...(pending ? { approved_by: null, approved_at: null } : {}),
            effective_at: effectiveAt,
            ownership_transfer: next.ownership_transfer,
            blocked_reason: null,
            blocked_person_id: null,
            blocked_at: null,
            updated_at: now,
          })
          .where("id", "=", plan.id)
          .execute();

        const details = {
          ...planAuditDetails(next, target.person),
          ...(plan.effective_at !== null
            ? { previousEffectiveAt: plan.effective_at.toISOString() }
            : {}),
          approvalReset,
        };
        const scheduled = await record({
          action: AUDIT_ACTION.PERSON_OFFBOARDING_SCHEDULED,
          objectType: AUDIT_OBJECT_TYPE.PERSON,
          objectId: Number(target.person.id),
          details,
        });
        const audits: [AuditReceipt, ...AuditReceipt[]] = [scheduled];
        if (!pending && effectiveAt <= now) {
          audits.push(await completePlan(trx, record, next, target, transfer, now, options));
        } else if (!pending) {
          await enqueueExecution(trx, options, plan.id, effectiveAt);
        }
        return { result: await toPlanDto(trx, await lockPlan(trx, plan.id)), audits };
      },
    ),
  );
}

type FailureOutcome =
  | { kind: "blocked"; reason: OffboardingPlanBlockedReason; personId?: string }
  | { kind: "cancelled" };

// A refusal the admin can act on blocks the plan; a target that is already gone ends it. Anything
// else is a fault of this run and is retried.
function classifyExecutionFailure(
  error: unknown,
  targetPersonId: string,
): FailureOutcome | undefined {
  if (!(error instanceof AppError)) {
    return undefined;
  }
  const reason = error.details?.reason;
  if (error.code === "validation") {
    return { kind: "blocked", reason: "transfer_invalid" };
  }
  if (error.code === "not_found") {
    return { kind: "cancelled" };
  }
  if (error.code !== "conflict") {
    return undefined;
  }
  if (reason === "last_admin") {
    return { kind: "blocked", reason: "last_admin" };
  }
  if (reason === "person_disabled" || reason === "person_merged") {
    const successorId = error.details?.personId;
    if (typeof successorId === "number" && String(successorId) !== targetPersonId) {
      return {
        kind: "blocked",
        reason: reason === "person_disabled" ? "successor_disabled" : "successor_merged",
        personId: String(successorId),
      };
    }
    return { kind: "cancelled" };
  }
  return undefined;
}

async function settleFailedExecution(
  db: DopuskDatabase,
  planId: string,
  scheduledFor: Date,
  outcome: FailureOutcome,
  options: OffboardOptions,
): Promise<ScheduledOffboardingOutcome> {
  const clock = options.clock ?? systemClock;
  try {
    return await auditedTransaction(
      db,
      {
        actor: SYSTEM_ACTOR,
        clock,
        correlationId: options.correlationId,
        logger: options.logger,
        secretValues: options.secretValues,
      },
      async ({ trx, audit: record }) => {
        const now = clock.now();
        const plan = await lockPlan(trx, planId);
        if (
          plan.status !== "scheduled" ||
          plan.blocked_reason !== null ||
          plan.effective_at?.getTime() !== scheduledFor.getTime()
        ) {
          throw new PlanSettledElsewhere();
        }
        const person = await trx
          .selectFrom("person")
          .select(["id", "login", "full_name", "merged_into"])
          .where("id", "=", plan.person_id)
          .executeTakeFirstOrThrow();
        if (outcome.kind === "cancelled") {
          await trx
            .updateTable("offboarding_plan")
            .set({ status: "cancelled", closed_at: now, updated_at: now })
            .where("id", "=", plan.id)
            .execute();
          const receipt = await record({
            action: AUDIT_ACTION.PERSON_OFFBOARDING_CANCELLED,
            objectType: AUDIT_OBJECT_TYPE.PERSON,
            objectId: Number(person.id),
            details: {
              ...planAuditDetails(plan, person),
              previousStatus: plan.status,
              reason: person.merged_into !== null ? "person_merged" : "person_disabled",
            },
          });
          return { result: "cancelled" as const, audit: receipt };
        }
        await trx
          .updateTable("offboarding_plan")
          .set({
            blocked_reason: outcome.reason,
            blocked_person_id: outcome.personId ?? null,
            blocked_at: now,
            updated_at: now,
          })
          .where("id", "=", plan.id)
          .execute();
        const receipt = await record({
          action: AUDIT_ACTION.PERSON_OFFBOARDING_BLOCKED,
          objectType: AUDIT_OBJECT_TYPE.PERSON,
          objectId: Number(person.id),
          details: {
            ...planAuditDetails(plan, person),
            blockedReason: outcome.reason,
            ...(outcome.personId !== undefined
              ? { blockedPersonId: Number(outcome.personId) }
              : {}),
          },
        });
        return { result: "blocked" as const, audit: receipt };
      },
    );
  } catch (error) {
    if (error instanceof PlanSettledElsewhere) {
      return "skipped";
    }
    throw error;
  }
}

// Runs one scheduled offboarding once the clock reaches its date. Calling it for a plan that is
// not due, that was moved to another date, cancelled, blocked or already run is a no-op.
export async function executeScheduledOffboarding(
  db: DopuskDatabase,
  planId: number | string,
  options: OffboardOptions,
  expectedEffectiveAt?: Date,
): Promise<ScheduledOffboardingOutcome> {
  const clock = options.clock ?? systemClock;
  const id = String(planId);
  const peek = await db
    .selectFrom("offboarding_plan")
    .selectAll()
    .where("id", "=", id)
    .executeTakeFirst();
  const due = (row: PlanRow | undefined): row is PlanRow & { effective_at: Date } =>
    row !== undefined &&
    row.status === "scheduled" &&
    row.blocked_reason === null &&
    row.effective_at !== null &&
    row.effective_at <= clock.now() &&
    (expectedEffectiveAt === undefined ||
      row.effective_at.getTime() === expectedEffectiveAt.getTime());
  if (!due(peek)) {
    return "skipped";
  }
  const scheduledFor = peek.effective_at;

  try {
    const transfer = normalizeOwnershipTransfer(requireStoredTransfer(peek), peek.person_id);
    return await withDeadlockRetry(() =>
      auditedTransaction(
        db,
        {
          actor: SYSTEM_ACTOR,
          clock,
          correlationId: options.correlationId,
          logger: options.logger,
          secretValues: options.secretValues,
        },
        async ({ trx, audit: record }) => {
          const now = clock.now();
          const target = await lockAndValidateOffboardingTarget(trx, peek.person_id, transfer, now);
          const plan = await lockPlan(trx, id);
          if (!due({ ...plan }) || plan.effective_at?.getTime() !== scheduledFor.getTime()) {
            throw new PlanSettledElsewhere();
          }
          const receipt = await completePlan(trx, record, plan, target, transfer, now, options);
          return { result: "executed" as const, audit: receipt };
        },
      ),
    );
  } catch (error) {
    if (error instanceof PlanSettledElsewhere) {
      return "skipped";
    }
    const outcome = classifyExecutionFailure(error, peek.person_id);
    if (!outcome) {
      throw error;
    }
    return settleFailedExecution(db, id, scheduledFor, outcome, options);
  }
}

// Safety net behind the delayed jobs: runs every scheduled offboarding whose date has passed, so
// one missed while the worker was down still happens after it restarts.
export async function runOffboardingSweep(
  db: DopuskDatabase,
  options: OffboardOptions,
): Promise<OffboardingSweepResult> {
  const clock = options.clock ?? systemClock;
  const due = await db
    .selectFrom("offboarding_plan")
    .select("id")
    .where("status", "=", "scheduled")
    .where("blocked_reason", "is", null)
    .where("effective_at", "<=", clock.now())
    .orderBy("effective_at", "asc")
    .orderBy("id", "asc")
    .limit(SWEEP_BATCH_SIZE)
    .execute();

  let executed = 0;
  let blocked = 0;
  let cancelled = 0;
  for (const { id } of due) {
    try {
      const outcome = await executeScheduledOffboarding(db, id, options);
      if (outcome === "executed") executed += 1;
      if (outcome === "blocked") blocked += 1;
      if (outcome === "cancelled") cancelled += 1;
    } catch (error) {
      try {
        getAppLogger("offboarding").error("offboarding.scheduled_failed", {
          planId: Number(id),
          error: error instanceof Error ? error.name : "unknown",
        });
      } catch {
        // Logging failure must not stop the rest of the sweep.
      }
    }
  }
  return { executed, blocked, cancelled };
}
