import type { AppConfig } from "@dopusk/config";
import { type Connector, type ConnectorAccount, ConnectorError } from "@dopusk/connector-kit";
import {
  type Actor,
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  type AuditDetails,
  audit,
  flushTransactionAuditLogs,
  isProtectedAccount,
  normalizeProtectedAccounts,
  type OutboxHandlerContext,
  type OutboxRegistry,
  type OutboxTaskFor,
  TaskError,
  type WorkerLogger,
} from "@dopusk/core";
import type { DopuskDatabase, Json } from "@dopusk/db";
import { resolveSystemAndConnector, toTaskError } from "./common";
import { loadDefaultProtectedAccounts } from "./reconcile";

type DbTransaction = Parameters<
  Parameters<ReturnType<DopuskDatabase["transaction"]>["execute"]>[0]
>[0];

const SYSTEM_ACTOR: Actor = { kind: "system", login: "system" };

export interface ResendEmailConnector extends Connector {
  resendUpdatePasswordEmail(account: ConnectorAccount): Promise<void>;
}

export interface AccountHandlerDeps {
  config: AppConfig;
  resolveConnector: (systemCode: string) => Connector;
  secretValues?: readonly string[];
  logger?: WorkerLogger;
  onSecretRejected: (systemCode: string, error: unknown) => Promise<void>;
}

function isPlainRecord(value: Json): value is Record<string, Json | undefined> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isResendEmailTask(task: OutboxTaskFor<"ensure_account">): boolean {
  if (isPlainRecord(task.payload) && typeof task.payload.resendEmail === "boolean") {
    return task.payload.resendEmail;
  }
  return task.idempotencyKey.endsWith(":invite");
}

function hasResendMethod(connector: Connector): connector is ResendEmailConnector {
  return (
    "resendUpdatePasswordEmail" in connector &&
    typeof (connector as { resendUpdatePasswordEmail?: unknown }).resendUpdatePasswordEmail ===
      "function"
  );
}

async function isAccountProtected(
  trx: DbTransaction,
  deps: AccountHandlerDeps,
  ctx: OutboxHandlerContext,
  systemId: string,
  personId: string,
  account: { external_id: string; login: string | null },
): Promise<boolean> {
  const [personRow, defaults] = await Promise.all([
    trx.selectFrom("person").select(["email"]).where("id", "=", personId).executeTakeFirst(),
    loadDefaultProtectedAccounts(trx, deps.config, systemId, ctx.clock),
  ]);
  const personEmail = personRow?.email?.trim();
  const normalizedEmail = personEmail?.toLowerCase();
  return (
    defaults.adminPersonIds.has(personId) ||
    defaults.tokenAccountExternalIds.has(account.external_id) ||
    (normalizedEmail !== undefined &&
      normalizedEmail.length > 0 &&
      defaults.adminEmails.has(normalizedEmail)) ||
    isProtectedAccount(account, personEmail, normalizeProtectedAccounts(defaults.identifiers))
  );
}

export function registerAccountHandlers(
  registry: OutboxRegistry,
  deps: AccountHandlerDeps,
): OutboxRegistry {
  const secretValues = deps.secretValues ?? [];

  registry.register("ensure_account", {
    execute: async (task, ctx) => {
      const { systemId, systemCode, connector } = await resolveSystemAndConnector(
        ctx,
        task.systemId,
        deps,
      );
      const resendEmail = isResendEmailTask(task);

      let committedTrx: DbTransaction | undefined;
      const outcome = await ctx.db.transaction().execute(async (trx) => {
        committedTrx = trx;
        const person = await trx
          .selectFrom("person")
          .select(["id", "login", "full_name", "email", "status"])
          .where("id", "=", task.personId)
          .forUpdate()
          .executeTakeFirst();

        if (!person) {
          throw new TaskError("permanent", `Person ${task.personId} not found`, {
            code: "unknown",
          });
        }

        if (person.status === "disabled") {
          return { result: "skipped" as const };
        }

        if (resendEmail) {
          if (isPlainRecord(task.payload) && task.payload.onlyBeforeFirstLogin === true) {
            const user = await trx
              .selectFrom("auth_user")
              .select("id")
              .where("person_id", "=", person.id)
              .executeTakeFirst();
            if (user) return { result: "skipped" as const };
          }
          const existingAccount = await trx
            .selectFrom("external_account")
            .select(["id", "external_id", "login", "disabled_at"])
            .where("system_id", "=", systemId)
            .where("person_id", "=", person.id)
            .forUpdate()
            .executeTakeFirst();

          if (!existingAccount || existingAccount.disabled_at !== null) {
            throw new TaskError(
              "permanent",
              `No active external account for person ${person.id} in system "${systemCode}"`,
              { code: "account_missing" },
            );
          }

          if (!person.email || person.email.trim() === "") {
            throw new TaskError("permanent", `Person "${person.login}" has no email address`, {
              code: "email_missing",
            });
          }

          if (!hasResendMethod(connector)) {
            throw new TaskError(
              "permanent",
              `Connector for system "${systemCode}" does not support resending invites`,
              { code: "unknown" },
            );
          }

          try {
            await connector.resendUpdatePasswordEmail({
              externalId: existingAccount.external_id,
              login: existingAccount.login ?? person.login,
            });
          } catch (error) {
            await deps.onSecretRejected(systemCode, error);
            toTaskError(error, secretValues, systemCode);
          }

          const details: AuditDetails = {
            operation: "resend_invite",
            systemCode,
            personId: person.id,
            externalId: existingAccount.external_id,
          };
          await audit(
            trx,
            SYSTEM_ACTOR,
            {
              action: AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP,
              objectType: AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT,
              objectId: Number(existingAccount.id),
              details,
            },
            { clock: ctx.clock, secretValues },
          );

          return {
            result: "resent" as const,
            externalId: existingAccount.external_id,
          };
        }

        if (!connector.ensureAccount) {
          throw new TaskError(
            "permanent",
            `Connector for system "${systemCode}" does not support account creation`,
            { code: "unknown" },
          );
        }

        const existingForPerson = await trx
          .selectFrom("external_account")
          .select(["id", "external_id", "login", "created_by_dopusk"])
          .where("system_id", "=", systemId)
          .where("person_id", "=", person.id)
          .forUpdate()
          .executeTakeFirst();

        let externUid: string | undefined;
        if (systemCode !== deps.config.auth.identitySystem) {
          const identityAccount = await trx
            .selectFrom("external_account")
            .innerJoin("target_system", "target_system.id", "external_account.system_id")
            .select(["external_account.external_id"])
            .where("target_system.code", "=", deps.config.auth.identitySystem)
            .where("external_account.person_id", "=", person.id)
            .where("external_account.disabled_at", "is", null)
            .executeTakeFirst();
          externUid = identityAccount?.external_id;
        }

        let ensured: Awaited<ReturnType<NonNullable<Connector["ensureAccount"]>>>;
        try {
          ensured = await connector.ensureAccount({
            login: person.login,
            ...(person.email !== null ? { email: person.email } : {}),
            fullName: person.full_name,
            ...(externUid !== undefined ? { externUid } : {}),
          });
        } catch (error) {
          await deps.onSecretRejected(systemCode, error);
          toTaskError(error, secretValues, systemCode);
        }

        let accountId: string;
        let createdByDopusk: boolean;

        if (existingForPerson) {
          if (existingForPerson.external_id !== ensured.account.externalId) {
            throw new TaskError(
              "permanent",
              `Person ${person.id} is already linked to another external account in "${systemCode}"`,
              { code: "unknown" },
            );
          }
          accountId = existingForPerson.id;
          createdByDopusk = existingForPerson.created_by_dopusk;
        } else {
          const existingByExternal = await trx
            .selectFrom("external_account")
            .select(["id", "person_id", "created_by_dopusk"])
            .where("system_id", "=", systemId)
            .where("external_id", "=", ensured.account.externalId)
            .forUpdate()
            .executeTakeFirst();

          if (existingByExternal) {
            if (existingByExternal.person_id !== null) {
              throw new TaskError(
                "permanent",
                `External account "${ensured.account.externalId}" in "${systemCode}" is already linked to another person`,
                { code: "unknown" },
              );
            }
            createdByDopusk = existingByExternal.created_by_dopusk || ensured.result === "changed";
            await trx
              .updateTable("external_account")
              .set({
                person_id: person.id,
                login: ensured.account.login ?? person.login,
                created_by_dopusk: createdByDopusk,
              })
              .where("id", "=", existingByExternal.id)
              .execute();
            accountId = existingByExternal.id;
          } else {
            createdByDopusk = ensured.result === "changed";
            const inserted = await trx
              .insertInto("external_account")
              .values({
                system_id: systemId,
                external_id: ensured.account.externalId,
                login: ensured.account.login ?? person.login,
                person_id: person.id,
                created_by_dopusk: createdByDopusk,
              })
              .returning("id")
              .executeTakeFirstOrThrow();
            accountId = inserted.id;
          }
        }

        let inviteSent = false;
        if (ensured.passwordSetupPending && !existingForPerson && hasResendMethod(connector)) {
          // The account exists but its password setup is still pending and dopusk has never
          // completed ensure_account for this person: the first invitation has not reached them.
          try {
            await connector.resendUpdatePasswordEmail(ensured.account);
          } catch (error) {
            await deps.onSecretRejected(systemCode, error);
            toTaskError(error, secretValues, systemCode);
          }
          inviteSent = true;
        }

        if (person.status === "pending" && systemCode === deps.config.auth.identitySystem) {
          await trx
            .updateTable("person")
            .set({ status: "active" })
            .where("id", "=", person.id)
            .where("status", "=", "pending")
            .execute();
        }

        const details: AuditDetails = {
          operation: "ensure_account",
          result: ensured.result,
          systemCode,
          personId: person.id,
          externalId: ensured.account.externalId,
          createdByDopusk,
          ...(inviteSent ? { inviteSent: true } : {}),
        };
        await audit(
          trx,
          SYSTEM_ACTOR,
          {
            action: AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP,
            objectType: AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT,
            objectId: Number(accountId),
            details,
          },
          { clock: ctx.clock, secretValues },
        );

        return {
          result: ensured.result,
          externalId: ensured.account.externalId,
        };
      });

      if (committedTrx) {
        flushTransactionAuditLogs(committedTrx, deps.logger);
      }

      return "externalId" in outcome && outcome.externalId !== undefined
        ? { result: outcome.result, externalId: outcome.externalId }
        : { result: outcome.result };
    },
  });

  registry.register("disable_account", {
    execute: async (task, ctx) => {
      const { systemId, systemCode, connector } = await resolveSystemAndConnector(
        ctx,
        task.systemId,
        deps,
      );

      if (!connector.disableAccount) {
        throw new TaskError(
          "permanent",
          `Connector for system "${systemCode}" does not support disabling accounts`,
          { code: "unknown" },
        );
      }
      const disableAccount = connector.disableAccount.bind(connector);

      let committedTrx: DbTransaction | undefined;
      const outcome = await ctx.db.transaction().execute(async (trx) => {
        committedTrx = trx;
        const account = await trx
          .selectFrom("external_account")
          .select(["id", "external_id", "login", "disabled_at"])
          .where("system_id", "=", systemId)
          .where("person_id", "=", task.personId)
          .forUpdate()
          .executeTakeFirst();

        if (!account) {
          throw new TaskError(
            "permanent",
            `External account for person ${task.personId} in system "${systemCode}" not found`,
            { code: "account_missing" },
          );
        }

        if (account.disabled_at !== null) {
          return {
            result: "already" as const,
            externalId: account.external_id,
          };
        }

        if (await isAccountProtected(trx, deps, ctx, systemId, task.personId, account)) {
          throw new TaskError(
            "permanent",
            `Account "${account.login ?? account.external_id}" is protected`,
            { code: "protected_account" },
          );
        }

        let disabled: Awaited<ReturnType<NonNullable<Connector["disableAccount"]>>>;
        let accountMissing = false;
        try {
          disabled = await disableAccount({
            externalId: account.external_id,
            ...(account.login !== null ? { login: account.login } : {}),
          });
        } catch (error) {
          if (
            error instanceof ConnectorError &&
            error.kind === "permanent" &&
            error.reason === "account_missing"
          ) {
            // An account that is gone cannot sign in: the goal of the step is met.
            disabled = { result: "already" };
            accountMissing = true;
          } else {
            await deps.onSecretRejected(systemCode, error);
            toTaskError(error, secretValues, systemCode);
          }
        }

        await trx
          .updateTable("external_account")
          .set({ disabled_at: ctx.clock.now() })
          .where("id", "=", account.id)
          .execute();

        const details: AuditDetails = {
          operation: "disable_account",
          result: disabled.result,
          systemCode,
          personId: task.personId,
          externalId: account.external_id,
          ...(accountMissing ? { accountMissing: true } : {}),
        };
        await audit(
          trx,
          SYSTEM_ACTOR,
          {
            action: AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP,
            objectType: AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT,
            objectId: Number(account.id),
            details,
          },
          { clock: ctx.clock, secretValues },
        );

        return {
          result: disabled.result,
          externalId: account.external_id,
          ...(accountMissing ? { accountMissing: true } : {}),
        };
      });

      if (committedTrx) {
        flushTransactionAuditLogs(committedTrx, deps.logger);
      }

      return {
        result: outcome.result,
        externalId: outcome.externalId,
        ...("accountMissing" in outcome && outcome.accountMissing ? { accountMissing: true } : {}),
      };
    },
  });

  registry.register("enable_account", {
    execute: async (task, ctx) => {
      const { systemId, systemCode, connector } = await resolveSystemAndConnector(
        ctx,
        task.systemId,
        deps,
      );

      if (!connector.enableAccount) {
        throw new TaskError(
          "permanent",
          `Connector for system "${systemCode}" does not support enabling accounts`,
          { code: "unknown" },
        );
      }
      const enableAccount = connector.enableAccount.bind(connector);

      let committedTrx: DbTransaction | undefined;
      const outcome = await ctx.db.transaction().execute(async (trx) => {
        committedTrx = trx;
        const person = await trx
          .selectFrom("person")
          .select(["id", "status"])
          .where("id", "=", task.personId)
          .forUpdate()
          .executeTakeFirst();
        if (!person) {
          throw new TaskError("permanent", `Person ${task.personId} not found`, {
            code: "unknown",
          });
        }
        // Offboarded again before the task ran: the account must stay disabled.
        if (person.status === "disabled") {
          return { result: "skipped" as const };
        }

        const account = await trx
          .selectFrom("external_account")
          .select(["id", "external_id", "login"])
          .where("system_id", "=", systemId)
          .where("person_id", "=", task.personId)
          .forUpdate()
          .executeTakeFirst();
        if (!account) {
          throw new TaskError(
            "permanent",
            `External account for person ${task.personId} in system "${systemCode}" not found`,
            { code: "account_missing" },
          );
        }

        if (await isAccountProtected(trx, deps, ctx, systemId, task.personId, account)) {
          throw new TaskError(
            "permanent",
            `Account "${account.login ?? account.external_id}" is protected`,
            { code: "protected_account" },
          );
        }

        let enabled: Awaited<ReturnType<NonNullable<Connector["enableAccount"]>>>;
        try {
          enabled = await enableAccount({
            externalId: account.external_id,
            ...(account.login !== null ? { login: account.login } : {}),
          });
        } catch (error) {
          await deps.onSecretRejected(systemCode, error);
          toTaskError(error, secretValues, systemCode);
        }

        await trx
          .updateTable("external_account")
          .set({ disabled_at: null })
          .where("id", "=", account.id)
          .execute();

        const details: AuditDetails = {
          operation: "enable_account",
          result: enabled.result,
          systemCode,
          personId: task.personId,
          externalId: account.external_id,
        };
        await audit(
          trx,
          SYSTEM_ACTOR,
          {
            action: AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP,
            objectType: AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT,
            objectId: Number(account.id),
            details,
          },
          { clock: ctx.clock, secretValues },
        );

        return { result: enabled.result, externalId: account.external_id };
      });

      if (committedTrx) {
        flushTransactionAuditLogs(committedTrx, deps.logger);
      }

      return outcome;
    },
  });

  return registry;
}
