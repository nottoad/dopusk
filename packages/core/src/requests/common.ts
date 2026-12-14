import type {
  OnboardingAccountStep,
  PersonKind,
  PersonStatus,
  PersonSummary,
} from "@dopusk/contract";
import type { DB, DopuskDatabase, Person, Request } from "@dopusk/db";
import type { Selectable, Transaction } from "kysely";
import type { Actor, UserRole } from "../actor";
import { requireAuth, type UserActor } from "../auth";
import { AppError } from "../errors";
import { resolveOnboardingAccountStep } from "../onboarding/status";

export type RequestsDb = DopuskDatabase | Transaction<DB>;
export type RequestRow = Selectable<Request>;

export const PERSON_COLUMNS = [
  "person.id",
  "person.login",
  "person.full_name",
  "person.kind",
  "person.status",
  "person.title",
  "person.team",
] as const;

export type PersonSummaryRow = Pick<
  Selectable<Person>,
  "id" | "login" | "full_name" | "kind" | "status" | "title" | "team"
>;

export interface Caller {
  personId: number;
  isAdmin: boolean;
}

type DelegatedAgent = Extract<Actor, { kind: "agent" }> & {
  personId: number;
  role: UserRole;
};

export type RequestPrincipal = UserActor | DelegatedAgent;

export function isDelegatedAgent(actor: Actor | null): actor is DelegatedAgent {
  return (
    actor?.kind === "agent" &&
    actor.personId !== undefined &&
    Number.isSafeInteger(actor.personId) &&
    actor.personId > 0 &&
    (actor.role === "user" || actor.role === "admin")
  );
}

export function requireUser(actor: Actor | null): UserActor {
  const authed = requireAuth(actor);
  if (authed.kind !== "user") {
    throw new AppError("forbidden", "User session required", { reason: "session_required" });
  }
  return authed;
}

export function requireRequestPrincipal(actor: Actor | null): RequestPrincipal {
  return isDelegatedAgent(actor) ? actor : requireUser(actor);
}

export function toCaller(principal: RequestPrincipal): Caller {
  return { personId: principal.personId, isAdmin: principal.role === "admin" };
}

export function callerOf(actor: Actor | null): Caller {
  return toCaller(requireUser(actor));
}

export function mayArchiveRequest(request: RequestRow, caller: Caller): boolean {
  return (
    caller.isAdmin ||
    request.author_id === String(caller.personId) ||
    request.beneficiary_id === String(caller.personId)
  );
}

const FINAL_ITEM_STATUSES: ReadonlySet<string> = new Set([
  "failed",
  "cancelled",
  "rejected",
  "provisioned",
]);

export interface RequestArchiveEvaluation {
  archivable: boolean;
  commentRequired: boolean;
}

export function evaluateRequestArchivability(
  request: Pick<RequestRow, "kind" | "status" | "closed_at" | "archived_at">,
  items: readonly Pick<{ status: string }, "status">[],
  accountStep: Pick<OnboardingAccountStep, "status"> | undefined,
): RequestArchiveEvaluation {
  if (request.archived_at !== null) {
    return { archivable: false, commentRequired: false };
  }
  if (request.kind === "offboarding") {
    return {
      archivable: request.status === "completed" && request.closed_at !== null,
      commentRequired: false,
    };
  }
  if (request.kind !== "access" && request.kind !== "onboarding") {
    return { archivable: false, commentRequired: false };
  }
  if (items.length === 0 || !items.every((item) => FINAL_ITEM_STATUSES.has(item.status))) {
    return { archivable: false, commentRequired: false };
  }
  if (request.kind === "onboarding") {
    if (accountStep === undefined || accountStep.status === "creating") {
      return { archivable: false, commentRequired: false };
    }
    if (
      accountStep.status === "awaiting_approval" &&
      items.some((item) => item.status === "provisioned")
    ) {
      return { archivable: false, commentRequired: false };
    }
  }
  const hasFailed =
    items.some((item) => item.status === "failed") || accountStep?.status === "failed";
  return { archivable: true, commentRequired: hasFailed };
}

export async function resolveRequestArchivability(
  db: RequestsDb,
  request: RequestRow,
  identitySystemCode: string | undefined,
): Promise<RequestArchiveEvaluation> {
  if (request.archived_at !== null) {
    return { archivable: false, commentRequired: false };
  }
  if (request.kind === "offboarding") {
    return evaluateRequestArchivability(request, [], undefined);
  }
  const [items, accountStep] = await Promise.all([
    db.selectFrom("request_item").select("status").where("request_id", "=", request.id).execute(),
    request.kind === "onboarding" && identitySystemCode !== undefined
      ? resolveOnboardingAccountStep(db, request, identitySystemCode)
      : undefined,
  ]);
  return evaluateRequestArchivability(request, items, accountStep);
}

export function toPersonSummary(row: PersonSummaryRow): PersonSummary {
  return {
    id: Number(row.id),
    login: row.login,
    fullName: row.full_name,
    kind: row.kind as PersonKind,
    status: row.status as PersonStatus,
    ...(row.title !== null ? { title: row.title } : {}),
    ...(row.team !== null ? { team: row.team } : {}),
  };
}

export async function loadRequestRow(db: RequestsDb, id: number): Promise<RequestRow> {
  const row = await db
    .selectFrom("request")
    .selectAll()
    .where("id", "=", String(id))
    .executeTakeFirst();
  if (!row) {
    throw new AppError("not_found", "Request not found");
  }
  return row;
}

export async function lockRequestRow(trx: Transaction<DB>, id: string): Promise<RequestRow> {
  const row = await trx
    .selectFrom("request")
    .selectAll()
    .where("id", "=", id)
    .forUpdate()
    .executeTakeFirst();
  if (!row) {
    throw new AppError("not_found", "Request not found");
  }
  return row;
}
