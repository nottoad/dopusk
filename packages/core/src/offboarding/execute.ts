import { systemClock } from "@dopusk/config";
import {
  type McpOffboardBody,
  type McpOffboardResponse,
  mcpOffboardBodySchema,
  mcpOffboardResponseSchema,
  type OffboardPreviewBlocker,
} from "@dopusk/contract";
import type { DB, DopuskDatabase } from "@dopusk/db";
import type { Transaction } from "kysely";
import type { Actor } from "../actor";
import { auditedTransaction } from "../audit";
import { AppError } from "../errors";
import { requireOffboardAdmin } from "./access";
import { type OffboardPlanOptions, openOffboardingPlan } from "./plan";
import {
  computeOffboardPlan,
  normalizeOffboardPlanInput,
  type OffboardPlanContext,
  offboardPlanParams,
  sha256Hex,
} from "./preview";
import {
  lockAndValidateOffboardingTarget,
  normalizeJustification,
  runOffboarding,
  warnUnconfiguredAccountSystems,
  withDeadlockRetry,
} from "./service";

const TOOL_NAME = "execute_offboarding";
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

const BLOCKER_MESSAGES: Record<Exclude<OffboardPreviewBlocker, "own_account">, string> = {
  person_disabled: "Person is already offboarded",
  last_admin: "Cannot offboard the last admin",
  admin_target: "An admin is offboarded only in the panel",
  service_identity_target: "A service identity is retired, not offboarded",
  protected_account: "The person has a protected account; offboard them in the panel",
  offboarding_already_open: "An offboarding of this person is already open",
  confirmation_required: "Retiring the person's service identities needs confirmation",
};

// Rolls back the claim of a key that an earlier call already settled and carries its answer out.
class SettledCall extends Error {
  readonly response: McpOffboardResponse;

  constructor(response: McpOffboardResponse) {
    super("The call with this idempotency key is already settled");
    this.response = response;
  }
}

// Claims the key for this call. A key an earlier call settled with the same values returns that
// call's answer; with other values it is refused. A concurrent call with the same key waits on
// the claim until the first one commits or rolls back.
async function claimIdempotencyKey(
  trx: Transaction<DB>,
  credentialId: string,
  idempotencyKey: string,
  requestHash: string,
  now: Date,
): Promise<void> {
  await trx
    .deleteFrom("mcp_idempotency")
    .where("credential_id", "=", credentialId)
    .where("expires_at", "<=", now)
    .execute();
  const claimed = await trx
    .insertInto("mcp_idempotency")
    .values({
      credential_id: credentialId,
      tool_name: TOOL_NAME,
      idempotency_key: idempotencyKey,
      request_hash: requestHash,
      response_json: "{}",
      created_at: now,
      expires_at: new Date(now.getTime() + IDEMPOTENCY_TTL_MS),
    })
    .onConflict((oc) => oc.columns(["credential_id", "tool_name", "idempotency_key"]).doNothing())
    .returning("credential_id")
    .executeTakeFirst();
  if (claimed) {
    return;
  }
  const settled = await trx
    .selectFrom("mcp_idempotency")
    .select(["request_hash", "response_json"])
    .where("credential_id", "=", credentialId)
    .where("tool_name", "=", TOOL_NAME)
    .where("idempotency_key", "=", idempotencyKey)
    .executeTakeFirst();
  if (!settled || settled.request_hash !== requestHash) {
    throw new AppError("conflict", "This idempotency key was already used with other values", {
      reason: "idempotency_conflict",
    });
  }
  const response = mcpOffboardResponseSchema.safeParse(settled.response_json);
  if (!response.success) {
    throw new AppError("internal", "The stored answer of an offboarding cannot be read");
  }
  throw new SettledCall(response.data);
}

// Offboards a person on behalf of an administrator's agent: the plan the agent previewed runs only
// if nothing it depends on changed since, and never for an admin, a service identity, a person
// with a protected account or one whose service identities would be retired unconfirmed.
export async function executeMcpOffboarding(
  db: DopuskDatabase,
  actor: Actor | null,
  body: McpOffboardBody,
  options: OffboardPlanOptions & OffboardPlanContext,
): Promise<McpOffboardResponse> {
  const admin = requireOffboardAdmin(actor);
  if (admin.kind !== "agent") {
    throw new AppError("forbidden", "Offboarding through MCP needs an agent credential");
  }
  const parsed = mcpOffboardBodySchema.safeParse(body);
  if (!parsed.success) {
    throw new AppError("validation", "Invalid offboarding", {
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.join("."),
        message: issue.message,
      })),
    });
  }
  const input = normalizeOffboardPlanInput(parsed.data);
  if (Number(input.targetPersonId) === admin.personId) {
    throw new AppError("forbidden", "Cannot offboard yourself", { reason: "own_account" });
  }
  const justification = normalizeJustification(parsed.data.justification);
  const { planDigest, idempotencyKey } = parsed.data;
  const requestHash = await sha256Hex(
    JSON.stringify({ ...offboardPlanParams(input), justification, planDigest }),
  );
  const clock = options.clock ?? systemClock;
  let unconfiguredAccountSystemCodes: readonly string[] = [];

  try {
    const response = await withDeadlockRetry(() =>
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
          await claimIdempotencyKey(trx, admin.agentId, idempotencyKey, requestHash, now);

          const target = await lockAndValidateOffboardingTarget(
            trx,
            input.targetPersonId,
            input.transfer,
            now,
          );
          const plan = await computeOffboardPlan(trx, admin.personId, input, options, now);
          const blocker = plan.blockers.find((code) => code !== "own_account");
          if (blocker !== undefined) {
            throw new AppError("conflict", BLOCKER_MESSAGES[blocker], { reason: blocker });
          }
          if (plan.planDigest !== planDigest) {
            throw new AppError(
              "conflict",
              "The offboarding plan changed; preview it again before running it",
              { reason: "stale_revision" },
            );
          }

          const auditDetails = { planDigest, idempotencyKey };
          let result: McpOffboardResponse;
          let audits: Awaited<ReturnType<typeof openOffboardingPlan>>["audits"];
          if (plan.outcome === "offboarded") {
            const run = await runOffboarding(
              trx,
              record,
              {
                target,
                authorPersonId: admin.personId,
                justification,
                ownershipTransfer: input.transfer,
                now,
                auditDetails,
              },
              options,
            );
            unconfiguredAccountSystemCodes = run.unconfiguredAccountSystemCodes;
            result = {
              personId: Number(target.person.id),
              status: "offboarded",
              planDigest,
              requestId: Number(run.request.id),
            };
            audits = [run.receipt];
          } else {
            const opened = await openOffboardingPlan(
              trx,
              record,
              {
                target,
                initiatedBy: admin.personId,
                justification,
                effectiveAt: input.effectiveAt,
                ownershipTransfer: parsed.data.ownershipTransfer,
                requiresApproval: plan.requiresApproval,
                now,
                auditDetails,
              },
              options,
            );
            result = {
              personId: Number(target.person.id),
              status: plan.outcome,
              planDigest,
              planId: Number(opened.plan.id),
              ...(input.effectiveAt !== undefined
                ? { effectiveAt: input.effectiveAt.toISOString() }
                : {}),
            };
            audits = opened.audits;
          }

          await trx
            .updateTable("mcp_idempotency")
            .set({ response_json: JSON.stringify(result) })
            .where("credential_id", "=", admin.agentId)
            .where("tool_name", "=", TOOL_NAME)
            .where("idempotency_key", "=", idempotencyKey)
            .execute();
          return { result, audits };
        },
      ),
    );
    warnUnconfiguredAccountSystems(input.targetPersonId, unconfiguredAccountSystemCodes);
    return response;
  } catch (error) {
    if (error instanceof SettledCall) {
      return error.response;
    }
    throw error;
  }
}
