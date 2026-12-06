import { type AppConfig, getConfigSecretValues, systemClock } from "@dopusk/config";
import {
  AppError,
  type CliNotifier,
  type Clock,
  cliListUsers,
  cliReactivatePerson,
  cliSetUserRole,
  getConnectorSchema,
  type OutboxService,
  type UserRole,
} from "@dopusk/core";
import type { DopuskDatabase } from "@dopusk/db";

const ADMIN_USAGE =
  "Usage: dopusk admin <list | set-role <email> <admin|user> | reactivate <login>>";

export interface AdminCommandServices {
  outbox: OutboxService;
  notify?: CliNotifier;
}

export async function executeAdminCommand(
  db: DopuskDatabase,
  config: AppConfig,
  args: readonly string[],
  { outbox, notify }: AdminCommandServices,
  clock: Clock = systemClock,
): Promise<number> {
  const subcommand = args[0];
  const secretValues = getConfigSecretValues(config);

  try {
    if (subcommand === "list") {
      if (args.length !== 1) {
        console.error("Usage: dopusk admin list");
        return 1;
      }
      const users = await cliListUsers(db, clock, { secretValues });
      if (users.length === 0) {
        console.log("No users found.");
        return 0;
      }
      for (const user of users) {
        const login = user.person?.login ?? "-";
        const state = user.banned ? "banned" : "active";
        console.log(`${user.role}\t${user.email}\t${login}\t${state}`);
      }
      return 0;
    }

    if (subcommand === "set-role") {
      const email = args[1];
      const role = args[2];
      if (args.length !== 3 || !email || (role !== "admin" && role !== "user")) {
        console.error("Usage: dopusk admin set-role <email> <admin|user>");
        return 1;
      }
      const res = await cliSetUserRole(db, {
        email,
        role: role as UserRole,
        clock,
        secretValues,
        notify,
      });
      console.log(`Updated ${res.user.email} role: ${res.previousRole} -> ${res.user.role}.`);
      return 0;
    }

    if (subcommand === "reactivate") {
      const login = args[1];
      if (args.length !== 2 || !login || login.trim().length === 0) {
        console.error("Usage: dopusk admin reactivate <login>");
        return 1;
      }
      const connectorSchemas = Object.fromEntries(
        config.systems.flatMap((system) => {
          const schema = getConnectorSchema(system.type, system.connection);
          return schema ? [[system.code, schema]] : [];
        }),
      );
      const res = await cliReactivatePerson(db, {
        login,
        clock,
        secretValues,
        notify,
        outbox,
        connectorSchemas,
      });
      console.log(
        `Reactivated ${res.login} (status: ${res.previousStatus} -> active, user unblocked: ${res.userUnblocked}, accounts re-enabled: ${res.accountsReenabled}).`,
      );
      return 0;
    }

    console.error(ADMIN_USAGE);
    return 1;
  } catch (error) {
    if (error instanceof AppError) {
      console.error(error.message);
      return 1;
    }
    throw error;
  }
}
