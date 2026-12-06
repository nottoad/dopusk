import { type EmailTrust, systemClock } from "@dopusk/config";
import type { DB, DopuskDatabase } from "@dopusk/db";
import { sql, type Transaction } from "kysely";
import {
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  type AuditLogger,
  audit,
  discardTransactionAuditLogs,
  flushTransactionAuditLogs,
} from "../audit";
import {
  type EvaluateOidcSignInParams,
  evaluateOidcSignIn,
  isUserBanned,
  type OidcSignInDecision,
  resolveTrustedEmailVerified,
  type SignInMatchStep,
} from "../auth";
import type { Clock } from "../clock";

interface FirstAdminNotifyEvent {
  event: "role.first_admin";
  dedupeKey: string;
  payload: {
    personName: string;
    occurredAt: string;
  };
}

export type BootstrapNotifier = (
  trx: Transaction<DB>,
  event: FirstAdminNotifyEvent,
) => Promise<unknown>;

export interface BootstrapFirstAdminParams {
  bootstrapAdmin?: string;
  userId?: string;
  email?: string;
  emailTrust?: EmailTrust;
  clock?: Clock;
  correlationId?: string;
  logger?: AuditLogger;
  secretValues?: readonly string[];
  source?: "sign_in" | "migrate";
  notify?: BootstrapNotifier;
}

export interface BootstrapFirstAdminResult {
  bootstrapped: boolean;
  userId?: string;
}

export type BootstrapSignInDecision =
  | Exclude<OidcSignInDecision, { allowed: true }>
  | {
      allowed: true;
      matchedStep: SignInMatchStep | "bootstrap_admin";
      personId?: string;
    };

export interface EvaluateBootstrapSignInParams extends EvaluateOidcSignInParams {
  bootstrapAdmin?: string;
}

async function hasAnyAdmin(db: DopuskDatabase | Transaction<DB>): Promise<boolean> {
  const row = await db
    .selectFrom("auth_user")
    .select(["id"])
    .where("role", "=", "admin")
    .limit(1)
    .executeTakeFirst();
  return Boolean(row);
}

export async function evaluateOidcSignInWithBootstrap(
  db: DopuskDatabase,
  params: EvaluateBootstrapSignInParams,
): Promise<BootstrapSignInDecision> {
  const baseDecision = await evaluateOidcSignIn(db, params);
  if (baseDecision.allowed) {
    return baseDecision;
  }

  const emailVerified = resolveTrustedEmailVerified(params.emailTrust, params.emailVerified);
  if (
    params.action !== "create-user" ||
    !emailVerified ||
    (baseDecision.reason !== "registration_closed" && baseDecision.reason !== "domain_not_allowed")
  ) {
    return baseDecision;
  }

  const bootstrapEmail = params.bootstrapAdmin?.trim().toLowerCase() || null;
  const normalizedEmail = params.email?.trim().toLowerCase() || null;
  if (!bootstrapEmail || normalizedEmail !== bootstrapEmail) {
    return baseDecision;
  }

  if (await hasAnyAdmin(db)) {
    return baseDecision;
  }

  // Ensure an existing person/user with this email does not already own an auth_user.
  const existingPersonWithAuth = await db
    .selectFrom("person")
    .innerJoin("auth_user", "auth_user.person_id", "person.id")
    .select(["person.id"])
    .where(sql`lower(${sql.ref("person.email")})`, "=", normalizedEmail)
    .where("person.kind", "in", ["employee", "guest"])
    .executeTakeFirst();
  if (existingPersonWithAuth) {
    return baseDecision;
  }

  return { allowed: true, matchedStep: "bootstrap_admin" };
}

export async function bootstrapFirstAdmin(
  db: DopuskDatabase,
  params: BootstrapFirstAdminParams,
): Promise<BootstrapFirstAdminResult> {
  if (params.emailTrust === "never") {
    return { bootstrapped: false };
  }
  const bootstrapEmail = params.bootstrapAdmin?.trim().toLowerCase() || null;
  if (!bootstrapEmail) {
    return { bootstrapped: false };
  }
  if (params.email && params.email.trim().toLowerCase() !== bootstrapEmail) {
    return { bootstrapped: false };
  }

  const clock = params.clock ?? systemClock;
  const now = clock.now();
  let capturedTrx: Transaction<DB> | undefined;

  let outcome: BootstrapFirstAdminResult;
  try {
    outcome = await db.transaction().execute(async (trx) => {
      capturedTrx = trx;
      await sql`SELECT pg_advisory_xact_lock(hashtext('dopusk_bootstrap_admin'))`.execute(trx);

      if (await hasAnyAdmin(trx)) {
        return { bootstrapped: false } as const;
      }

      let query = trx
        .selectFrom("auth_user")
        .select([
          "id",
          "name",
          "email",
          "email_verified",
          "role",
          "banned",
          "ban_expires",
          "person_id",
        ])
        .forUpdate();

      if (params.userId) {
        query = query.where("id", "=", params.userId);
      } else {
        query = query.where(sql`lower(${sql.ref("email")})`, "=", bootstrapEmail);
      }

      const user = await query.executeTakeFirst();
      if (
        !user?.email_verified ||
        user.email.trim().toLowerCase() !== bootstrapEmail ||
        user.role === "admin" ||
        isUserBanned(user.banned, user.ban_expires, now)
      ) {
        return { bootstrapped: false } as const;
      }

      let personFullName: string | undefined;
      if (user.person_id !== null) {
        const person = await trx
          .selectFrom("person")
          .select(["status", "full_name"])
          .where("id", "=", user.person_id)
          .executeTakeFirst();
        if (person?.status === "disabled") {
          return { bootstrapped: false } as const;
        }
        const trimmed = person?.full_name.trim();
        if (trimmed && trimmed.length > 0) {
          personFullName = trimmed;
        }
      }

      await trx
        .updateTable("auth_user")
        .set({ role: "admin", updated_at: now })
        .where("id", "=", user.id)
        .execute();

      const receipt = await audit(
        trx,
        { kind: "system", login: "system" },
        {
          action: AUDIT_ACTION.FIRST_ADMIN_BOOTSTRAPPED,
          objectType: AUDIT_OBJECT_TYPE.AUTH_USER,
          correlationId: params.correlationId,
          details: {
            userId: user.id,
            ...(user.person_id !== null ? { personId: Number(user.person_id) } : {}),
            email: user.email,
            source: params.source ?? "sign_in",
            before: { role: user.role },
            after: { role: "admin" },
          },
        },
        {
          clock,
          correlationId: params.correlationId,
          secretValues: params.secretValues,
        },
      );

      if (params.notify) {
        await params.notify(trx, {
          event: "role.first_admin",
          dedupeKey: `role.first_admin:${receipt.event.id}`,
          payload: {
            personName: personFullName ?? (user.name.trim() || user.email),
            occurredAt: now.toISOString(),
          },
        });
      }

      return { bootstrapped: true, userId: user.id } as const;
    });
  } catch (error) {
    if (capturedTrx) {
      discardTransactionAuditLogs(capturedTrx);
    }
    throw error;
  }

  if (outcome.bootstrapped && capturedTrx) {
    flushTransactionAuditLogs(capturedTrx, params.logger);
  }

  return outcome;
}
