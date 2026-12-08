import { type AppConfig, getConfigSecretValues, systemClock } from "@dopusk/config";
import {
  ADMIN_LOGIN_LINK_DEFAULT_TTL_MINUTES,
  ADMIN_LOGIN_LINK_MAX_TTL_MINUTES,
  ADMIN_LOGIN_LINK_MIN_TTL_MINUTES,
  AppError,
  type CliNotifier,
  type Clock,
  cliListUsers,
  cliReactivatePerson,
  cliSetUserRole,
  getConnectorSchema,
  issueAdminLoginLink,
  type OutboxService,
  type UserRole,
} from "@dopusk/core";
import type { DopuskDatabase } from "@dopusk/db";

const ADMIN_USAGE =
  "Usage: dopusk admin <list | set-role <email> <admin|user> | reactivate <login> | login-link <email-or-login> [--ttl <minutes>] [--origin <url>]>";

const LOGIN_LINK_USAGE =
  "Usage: dopusk admin login-link <email-or-login> [--ttl <minutes>] [--origin <url>]";

function normalizeLoginLinkOrigin(rawOrigin: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawOrigin);
  } catch {
    return null;
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0
  ) {
    return null;
  }
  const basePath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${basePath}`;
}

function parseLoginLinkArgs(
  args: readonly string[],
): { target: string; ttlMinutes: number; origin?: string } | { error: string } {
  let target: string | undefined;
  let ttlMinutes = ADMIN_LOGIN_LINK_DEFAULT_TTL_MINUTES;
  let origin: string | undefined;

  for (let i = 1; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--ttl" || arg.startsWith("--ttl=")) {
      const raw = arg === "--ttl" ? args[++i] : arg.slice("--ttl=".length);
      if (!raw || !/^\d+$/.test(raw)) {
        return {
          error: `Invalid --ttl value: must be an integer between ${ADMIN_LOGIN_LINK_MIN_TTL_MINUTES} and ${ADMIN_LOGIN_LINK_MAX_TTL_MINUTES} minutes.`,
        };
      }
      const parsed = Number(raw);
      if (
        !Number.isInteger(parsed) ||
        parsed < ADMIN_LOGIN_LINK_MIN_TTL_MINUTES ||
        parsed > ADMIN_LOGIN_LINK_MAX_TTL_MINUTES
      ) {
        return {
          error: `Invalid --ttl value: must be between ${ADMIN_LOGIN_LINK_MIN_TTL_MINUTES} and ${ADMIN_LOGIN_LINK_MAX_TTL_MINUTES} minutes.`,
        };
      }
      ttlMinutes = parsed;
      continue;
    }

    if (arg === "--origin" || arg.startsWith("--origin=")) {
      const raw = arg === "--origin" ? args[++i] : arg.slice("--origin=".length);
      if (!raw || raw.trim().length === 0) {
        return { error: "Missing value for --origin." };
      }
      origin = raw.trim();
      continue;
    }

    if (arg.startsWith("-")) {
      return { error: LOGIN_LINK_USAGE };
    }

    if (target !== undefined) {
      return { error: LOGIN_LINK_USAGE };
    }
    target = arg;
  }

  if (!target || target.trim().length === 0) {
    return { error: LOGIN_LINK_USAGE };
  }

  return { target, ttlMinutes, origin };
}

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

    if (subcommand === "login-link") {
      const parsed = parseLoginLinkArgs(args);
      if ("error" in parsed) {
        console.error(parsed.error);
        return 1;
      }
      const baseOrigin = normalizeLoginLinkOrigin(parsed.origin ?? config.app.baseUrl);
      if (!baseOrigin) {
        console.error(
          "Invalid --origin URL: expected an http(s) URL without credentials, query parameters, or fragment.",
        );
        return 1;
      }

      const issued = await issueAdminLoginLink(db, {
        target: parsed.target,
        ttlMinutes: parsed.ttlMinutes,
        createdBy: "cli",
        clock,
        secretValues,
      });

      const loginUrl = `${baseOrigin}/login#login-link=${encodeURIComponent(issued.token)}`;
      console.log(`One-time admin sign-in link for ${issued.email} (${issued.login}):`);
      console.log(loginUrl);
      console.log(
        `Expires at: ${issued.expiresAt.toISOString()} (${issued.ttlMinutes} min, single-use)`,
      );
      console.log("Keep this link secret; it grants administrator access and works once.");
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
