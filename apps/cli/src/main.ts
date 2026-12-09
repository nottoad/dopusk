import { resolve } from "node:path";
import {
  type AppConfig,
  ConfigError,
  createClock,
  createSanitizer,
  getConfigSecretValues,
  loadConfig,
} from "@dopusk/config";
import { bootstrapFirstAdmin, createOutbox, type OutboxService } from "@dopusk/core";
import { createApiBoss, migrateDatabase } from "@dopusk/db";
import { createNotifier, type Notifier } from "@dopusk/notify";
import { executeAgentTokenCommand } from "./agent-token";
import { verifyAuditChain } from "./audit";
import { withDatabase } from "./database";
import { createCli, executeAdminCommand } from "./index";
import { keycloakSetup } from "./keycloak-setup/command";
import { sensitiveValues } from "./keycloak-setup/config";
import { runVpnCa } from "./vpn-ca";

async function withCliServices<T>(
  config: AppConfig,
  fn: (services: { notify: Notifier["notify"]; outbox: OutboxService }) => Promise<T>,
): Promise<T> {
  const dbUrl = config.secrets.dbUrl;
  if (!dbUrl) {
    throw new ConfigError("Missing required database URL", [
      { path: "db.urlEnv", message: "Missing required database URL" },
    ]);
  }
  const boss = createApiBoss(dbUrl);
  boss.on("error", (error) => {
    console.error(`pg-boss error: ${error.message}`);
  });
  let starting: Promise<void> | undefined;
  const ensureBossStarted = async (): Promise<void> => {
    starting ??= boss.start({ attempts: 3 }).then(
      () => undefined,
      (error) => {
        starting = undefined;
        throw error;
      },
    );
    await starting;
  };
  const notifier = createNotifier({ boss, config, outboxConfig: config.outbox });
  const outbox = createOutbox({ boss, outboxConfig: config.outbox });
  try {
    return await fn({
      notify: async (trx, event) => {
        await ensureBossStarted();
        return notifier.notify(trx, event);
      },
      outbox: {
        enqueue: async (trx, task) => {
          await ensureBossStarted();
          return outbox.enqueue(trx, task);
        },
      },
    });
  } finally {
    if (starting) {
      await boss.stop().catch(() => {});
    }
  }
}

async function spawnEntryProcess(entryPath: string, args: readonly string[]): Promise<number> {
  const child = Bun.spawn([process.execPath, "run", entryPath, ...args], {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
    env: process.env,
  });

  const forwardSignal = (signal: NodeJS.Signals): void => {
    child.kill(signal);
  };
  const onSigterm = (): void => forwardSignal("SIGTERM");
  const onSigint = (): void => forwardSignal("SIGINT");

  process.on("SIGTERM", onSigterm);
  process.on("SIGINT", onSigint);
  try {
    return await child.exited;
  } finally {
    process.off("SIGTERM", onSigterm);
    process.off("SIGINT", onSigint);
  }
}

async function runKeycloakSetup(args: readonly string[]): Promise<number> {
  try {
    const outcome = await keycloakSetup(args, process.env);
    for (const line of outcome.lines) console.log(line);
    return outcome.exitCode;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(createSanitizer(sensitiveValues(process.env))(message));
    return 1;
  }
}

async function main(): Promise<void> {
  const argv = Bun.argv.slice(2);
  if (argv[0] === "vpn-ca") {
    process.exitCode = await runVpnCa(argv.slice(1));
    return;
  }
  // Talks to Keycloak only, with its own file and variables: the configuration of dopusk is not read.
  if (argv[0] === "keycloak-setup") {
    process.exitCode = await runKeycloakSetup(argv.slice(1));
    return;
  }
  const profile =
    argv[0] === "migrate" || argv[0] === "admin" || argv[0] === "agent-token" || argv[0] === "audit"
      ? "migrate"
      : "none";

  try {
    const config = loadConfig(process.env, { profile });
    const clock = createClock(config);
    const cli = createCli({
      config,
      runMigrate: async () => {
        await withDatabase(config, async (db) => {
          await migrateDatabase(db, config.systems, {
            connectionString: config.secrets.dbUrl ?? "",
          });
          if (config.bootstrapAdmin) {
            await withCliServices(config, ({ notify }) =>
              bootstrapFirstAdmin(db, {
                bootstrapAdmin: config.bootstrapAdmin,
                clock,
                secretValues: getConfigSecretValues(config),
                source: "migrate",
                notify,
              }),
            );
          }
        });
      },
      runApi: (args) => spawnEntryProcess(resolve(import.meta.dir, "../../api/src/main.ts"), args),
      runWorker: (args) =>
        spawnEntryProcess(resolve(import.meta.dir, "../../worker/src/main.ts"), args),
      runAdmin: async (args) =>
        withDatabase(config, (db) =>
          withCliServices(config, (services) =>
            executeAdminCommand(db, config, args, services, clock),
          ),
        ),
      runAgentToken: async (args) =>
        withDatabase(config, (db) => executeAgentTokenCommand(db, args, process.env, clock)),
      runAuditVerify: async () => {
        try {
          return await withDatabase(config, verifyAuditChain);
        } catch (error) {
          const sanitize = createSanitizer(getConfigSecretValues(config));
          const message = error instanceof Error ? error.message : String(error);
          console.error(`Audit verification failed: ${sanitize(message)}`);
          return 1;
        }
      },
    });
    const exitCode = await cli.run(argv);
    if (exitCode !== 0) {
      process.exitCode = exitCode;
    }
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.message);
      process.exitCode = 1;
      return;
    }
    throw error;
  }
}

if (import.meta.main) {
  await main();
}
