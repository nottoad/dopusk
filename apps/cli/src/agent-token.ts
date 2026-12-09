import { systemClock } from "@dopusk/config";
import {
  AGENT_SCOPES,
  AppError,
  type Clock,
  getActorForSession,
  registerAgentCredential,
  revokeAgentCredential,
} from "@dopusk/core";
import { checkSchemaVersion, type DopuskDatabase } from "@dopusk/db";
import { createPgAgentCredentials } from "@dopusk/mcp";
import { z } from "zod";

// TEMP(panel-issued agent credentials replace CLI token commands, issue M3, when M3 merges):
// remove this file, its test, the `agent-token` branch of `createCli` and the `@dopusk/mcp`
// and `zod` dependencies of `@dopusk/cli` together with the panel route that issues credentials.
const AGENT_TOKEN_USAGE =
  "Usage: dopusk agent-token <register [<comma-separated-scopes>] [<ttl-days>] | revoke <credential-id>>";

async function requireSessionActor(db: DopuskDatabase, clock: Clock, token: string | undefined) {
  if (!token) {
    throw new AppError(
      "unauthenticated",
      "Set DOPUSK_MCP_SESSION_TOKEN in the process environment",
    );
  }
  const session = await db
    .selectFrom("auth_session")
    .select(["id", "user_id", "expires_at"])
    .where("token", "=", token)
    .where("impersonated_by", "is", null)
    .executeTakeFirst();
  if (
    !session ||
    !(session.expires_at instanceof Date && session.expires_at.getTime() > clock.now().getTime())
  ) {
    throw new AppError("unauthenticated", "An active dopusk user session is required");
  }
  const actor = await getActorForSession(db, session.user_id, clock);
  if (!actor) {
    throw new AppError("unauthenticated", "An active dopusk user session is required");
  }
  return { ...actor, sessionId: session.id };
}

export async function executeAgentTokenCommand(
  db: DopuskDatabase,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  clock: Clock = systemClock,
): Promise<number> {
  const [subcommand, ...rest] = args;
  try {
    if (subcommand !== "register" && subcommand !== "revoke") {
      console.error(AGENT_TOKEN_USAGE);
      return 1;
    }
    if (
      (subcommand === "register" && rest.length > 2) ||
      (subcommand === "revoke" && rest.length !== 1)
    ) {
      console.error(AGENT_TOKEN_USAGE);
      return 1;
    }
    if (!(await checkSchemaVersion(db)).ok) {
      throw new AppError("validation", "Apply the dopusk migrations before managing agent tokens");
    }
    const store = createPgAgentCredentials(db);

    if (subcommand === "register") {
      const scopes = z.array(z.enum(AGENT_SCOPES)).safeParse((rest[0] ?? "mcp:read").split(","));
      if (!scopes.success) {
        throw new AppError("validation", "Expected a comma-separated list of MCP scopes");
      }
      const actor = await requireSessionActor(db, clock, env.DOPUSK_MCP_SESSION_TOKEN);
      const token = env.DOPUSK_MCP_TOKEN;
      if (!token) {
        throw new AppError("validation", "Set DOPUSK_MCP_TOKEN in the process environment");
      }
      const credential = await registerAgentCredential(
        db,
        actor,
        {
          personId: actor.personId,
          token,
          scopes: scopes.data,
          ttlDays: Number(rest[1] ?? "30"),
        },
        { clock, store },
      );
      console.log(JSON.stringify(credential));
      return 0;
    }

    const id = z.uuid().safeParse(rest[0]);
    if (!id.success) {
      throw new AppError("validation", "Expected a credential ID");
    }
    const actor = await requireSessionActor(db, clock, env.DOPUSK_MCP_SESSION_TOKEN);
    await revokeAgentCredential(db, actor, id.data, { clock, store });
    return 0;
  } catch (error) {
    if (error instanceof AppError) {
      console.error(error.message);
      return 1;
    }
    throw error;
  }
}
