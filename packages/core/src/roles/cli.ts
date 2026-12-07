import { systemClock } from "@dopusk/config";
import type { ConnectorSchemaMap } from "@dopusk/connector-kit";
import type { AdminUser, UserRole } from "@dopusk/contract";
import type { DB, DopuskDatabase } from "@dopusk/db";
import type { Transaction } from "kysely";
import type { Actor } from "../actor";
import { AUDIT_ACTION, AUDIT_OBJECT_TYPE, type AuditLogger, auditedTransaction } from "../audit";
import { findEmailIdentity, isUserBanned, normalizeEmail, requireAdmin } from "../auth";
import type { Clock } from "../clock";
import { AppError } from "../errors";
import type { OutboxService } from "../outbox";
import { loadAdminUserById, queryAllUsers } from "./users";

type CliNotifierEvent =
  | {
      event: "cli.role_changed";
      dedupeKey: string;
      payload: {
        personName: string;
        role: UserRole;
        occurredAt: string;
      };
    }
  | {
      event: "cli.person_reactivated";
      dedupeKey: string;
      payload: {
        personId: number;
        personName: string;
        occurredAt: string;
      };
    };

export type CliNotifier = (trx: Transaction<DB>, event: CliNotifierEvent) => Promise<unknown>;

export interface CliRoleOptions {
  clock?: Clock;
  correlationId?: string;
  logger?: AuditLogger;
  secretValues?: readonly string[];
  notify?: CliNotifier;
}

export interface CliSetUserRoleParams extends CliRoleOptions {
  email: string;
  role: UserRole;
}

export interface CliSetUserRoleResult {
  user: AdminUser;
  previousRole: UserRole;
}

// Accounts that dopusk disabled are enabled again by tasks of the connectors that can do it.
export interface ReactivateOptions extends CliRoleOptions {
  outbox: OutboxService;
  connectorSchemas: ConnectorSchemaMap;
}

export interface CliReactivatePersonParams extends ReactivateOptions {
  login: string;
}

export interface CliReactivatePersonResult {
  personId: number;
  login: string;
  previousStatus: string;
  userUnblocked: boolean;
  accountsReenabled: number;
}

const CLI_SYSTEM_ACTOR: Actor = { kind: "system", login: "cli" };

export async function cliListUsers(
  db: DopuskDatabase,
  clock: Clock = systemClock,
  options: CliRoleOptions = {},
): Promise<AdminUser[]> {
  return auditedTransaction(
    db,
    {
      actor: CLI_SYSTEM_ACTOR,
      clock,
      correlationId: options.correlationId,
      logger: options.logger,
      secretValues: options.secretValues,
    },
    async ({ trx, audit: record }) => {
      const items: AdminUser[] = [];
      let cursor: string | undefined;
      while (true) {
        const page = await queryAllUsers(trx, { limit: 100, cursor }, clock);
        items.push(...page.items);
        if (!page.nextCursor) {
          break;
        }
        cursor = page.nextCursor;
      }

      const cliReceipt = await record({
        action: AUDIT_ACTION.CLI_COMMAND_EXECUTED,
        objectType: AUDIT_OBJECT_TYPE.CLI,
        details: {
          command: "admin list",
          count: items.length,
        },
      });

      return {
        result: items,
        audit: cliReceipt,
      };
    },
  );
}

export async function cliSetUserRole(
  db: DopuskDatabase,
  params: CliSetUserRoleParams,
): Promise<CliSetUserRoleResult> {
  const normalizedEmail = normalizeEmail(params.email);
  if (normalizedEmail.length === 0 || normalizedEmail.includes("\0")) {
    throw new AppError("validation", "Email is required", {
      issues: [{ path: "email", message: "Valid email is required" }],
    });
  }

  const clock = params.clock ?? systemClock;
  const now = clock.now();

  return auditedTransaction(
    db,
    {
      actor: CLI_SYSTEM_ACTOR,
      clock,
      correlationId: params.correlationId,
      logger: params.logger,
      secretValues: params.secretValues,
    },
    async ({ trx, audit: record }) => {
      const identity = await findEmailIdentity(trx, normalizedEmail);
      const target = identity.user
        ? await trx
            .selectFrom("auth_user")
            .select(["id", "email", "role", "person_id"])
            .where("id", "=", identity.user.id)
            .forUpdate()
            .executeTakeFirst()
        : undefined;

      if (!target) {
        throw new AppError("not_found", `User "${params.email.trim()}" not found`);
      }

      const previousRole: UserRole = target.role === "admin" ? "admin" : "user";
      const changed = previousRole !== params.role;
      let roleReceipt: Awaited<ReturnType<typeof record>> | undefined;

      if (changed) {
        await trx
          .updateTable("auth_user")
          .set({ role: params.role, updated_at: now })
          .where("id", "=", target.id)
          .execute();

        roleReceipt = await record({
          action: params.role === "admin" ? AUDIT_ACTION.ROLE_GRANTED : AUDIT_ACTION.ROLE_REVOKED,
          objectType: AUDIT_OBJECT_TYPE.AUTH_USER,
          details: {
            userId: target.id,
            ...(target.person_id !== null ? { personId: Number(target.person_id) } : {}),
            email: target.email,
            source: "cli",
            before: { role: previousRole },
            after: { role: params.role },
          },
        });
      }

      const cliReceipt = await record({
        action: AUDIT_ACTION.CLI_COMMAND_EXECUTED,
        objectType: AUDIT_OBJECT_TYPE.CLI,
        details: {
          command: "admin set-role",
          email: target.email,
          userId: target.id,
          before: { role: previousRole },
          after: { role: params.role },
        },
      });

      const updated = await loadAdminUserById(trx, target.id, now);
      if (changed && roleReceipt && params.notify) {
        const personName = updated.person?.fullName.trim() || updated.name.trim() || updated.email;
        await params.notify(trx, {
          event: "cli.role_changed",
          dedupeKey: `cli.role_changed:${roleReceipt.event.id}`,
          payload: {
            personName,
            role: params.role,
            occurredAt: now.toISOString(),
          },
        });
      }
      return {
        result: { user: updated, previousRole },
        audits: roleReceipt ? ([roleReceipt, cliReceipt] as const) : ([cliReceipt] as const),
      };
    },
  );
}

export async function cliReactivatePerson(
  db: DopuskDatabase,
  params: CliReactivatePersonParams,
): Promise<CliReactivatePersonResult> {
  const login = params.login.trim();
  if (login.length === 0 || login.includes("\0")) {
    throw new AppError("validation", "Login is required", {
      issues: [{ path: "login", message: "Person login is required" }],
    });
  }

  return reactivate(db, CLI_SYSTEM_ACTOR, { login }, params, true);
}

export async function reactivatePerson(
  db: DopuskDatabase,
  actor: Actor | null,
  personId: number,
  options: ReactivateOptions,
): Promise<CliReactivatePersonResult> {
  const admin = requireAdmin(actor);
  if (admin.personId === personId) {
    throw new AppError("forbidden", "Cannot reactivate your own account", {
      reason: "own_account",
    });
  }
  return reactivate(db, admin, { personId }, options, false);
}

async function reactivate(
  db: DopuskDatabase,
  actor: Actor,
  target: { login: string } | { personId: number },
  params: ReactivateOptions,
  cli: boolean,
): Promise<CliReactivatePersonResult> {
  const clock = params.clock ?? systemClock;
  const now = clock.now();

  return auditedTransaction(
    db,
    {
      actor,
      clock,
      correlationId: params.correlationId,
      logger: params.logger,
      secretValues: params.secretValues,
    },
    async ({ trx, audit: record }) => {
      let personQuery = trx
        .selectFrom("person")
        .select(["id", "login", "full_name", "status", "disabled_at", "merged_into"])
        .forUpdate();
      personQuery =
        "login" in target
          ? personQuery.where("login", "=", target.login)
          : personQuery.where("id", "=", String(target.personId));
      const person = await personQuery.executeTakeFirst();

      if (!person) {
        throw new AppError(
          "not_found",
          "login" in target ? `Person "${target.login}" not found` : "Person not found",
        );
      }
      if (person.merged_into !== null) {
        throw new AppError("conflict", "Person is merged into another person", {
          reason: "person_merged",
        });
      }

      if (!cli && person.status !== "disabled") {
        throw new AppError("conflict", "Person is not disabled");
      }

      const previousStatus = person.status;
      const previousDisabledAt =
        person.disabled_at instanceof Date
          ? person.disabled_at.toISOString()
          : person.disabled_at
            ? new Date(person.disabled_at).toISOString()
            : null;

      await trx
        .updateTable("person")
        .set({ status: "active", disabled_at: null })
        .where("id", "=", person.id)
        .execute();

      const authUser = await trx
        .selectFrom("auth_user")
        .select(["id", "banned", "ban_expires", "ban_reason"])
        .where("person_id", "=", person.id)
        .forUpdate()
        .executeTakeFirst();

      let userUnblocked = false;
      if (authUser) {
        userUnblocked = isUserBanned(authUser.banned, authUser.ban_expires, now) || authUser.banned;
        if (authUser.banned || authUser.ban_reason !== null || authUser.ban_expires !== null) {
          await trx
            .updateTable("auth_user")
            .set({
              banned: false,
              ban_reason: null,
              ban_expires: null,
              updated_at: now,
            })
            .where("id", "=", authUser.id)
            .execute();
        }
      }

      const disabledAccounts = await trx
        .selectFrom("external_account")
        .innerJoin("target_system", "target_system.id", "external_account.system_id")
        .select(["external_account.id", "external_account.system_id", "target_system.code"])
        .where("external_account.person_id", "=", person.id)
        .where("external_account.disabled_at", "is not", null)
        .orderBy("external_account.id", "asc")
        .forUpdate("external_account")
        .execute();

      // `disabled_at` stays until the enable task succeeds, so that a new offboarding
      // before the task runs does not leave the account half-restored.
      const accountsToClear: string[] = [];
      let enableTasks = 0;
      for (const account of disabledAccounts) {
        const schema = Object.hasOwn(params.connectorSchemas, account.code)
          ? params.connectorSchemas[account.code]
          : undefined;
        if (schema?.capabilities.includes("enableAccount")) {
          await params.outbox.enqueue(trx, {
            operation: "enable_account",
            personId: person.id,
            systemId: account.system_id,
            requestedBy: actor.kind === "user" ? actor.personId : null,
          });
          enableTasks += 1;
        } else {
          accountsToClear.push(account.id);
        }
      }
      if (accountsToClear.length > 0) {
        await trx
          .updateTable("external_account")
          .set({ disabled_at: null })
          .where("id", "in", accountsToClear)
          .execute();
      }

      const accountsReenabled = disabledAccounts.length;
      const personId = Number(person.id);

      const reactivateReceipt = await record({
        action: AUDIT_ACTION.PERSON_REACTIVATED,
        objectType: AUDIT_OBJECT_TYPE.PERSON,
        objectId: personId,
        details: {
          login: person.login,
          before: {
            status: previousStatus,
            disabledAt: previousDisabledAt,
            userBanned: userUnblocked,
            disabledAccounts: accountsReenabled,
          },
          after: {
            status: "active",
            disabledAt: null,
            userBanned: false,
            disabledAccounts: enableTasks,
          },
        },
      });

      const cliReceipt = cli
        ? await record({
            action: AUDIT_ACTION.CLI_COMMAND_EXECUTED,
            objectType: AUDIT_OBJECT_TYPE.CLI,
            details: {
              command: "admin reactivate",
              login: person.login,
              personId,
              userUnblocked,
              accountsReenabled,
            },
          })
        : undefined;

      const changed =
        previousStatus !== "active" ||
        previousDisabledAt !== null ||
        userUnblocked ||
        accountsReenabled > 0;
      if (changed && params.notify) {
        await params.notify(trx, {
          event: "cli.person_reactivated",
          dedupeKey: `cli.person_reactivated:${reactivateReceipt.event.id}`,
          payload: {
            personId,
            personName: person.full_name.trim() || person.login,
            occurredAt: now.toISOString(),
          },
        });
      }

      return {
        result: {
          personId,
          login: person.login,
          previousStatus,
          userUnblocked,
          accountsReenabled,
        },
        audits: cliReceipt
          ? ([reactivateReceipt, cliReceipt] as const)
          : ([reactivateReceipt] as const),
      };
    },
  );
}
