import { ConfigError, createClock, loadConfig } from "@dopusk/config";
import { closePasswordOrdersForOtherMethods } from "@dopusk/core";
import { createApiBoss, createKysely, createServicePool } from "@dopusk/db";
import { initObservability, type ObservabilityRuntime } from "@dopusk/observability";
import { createApiAuth, createApp } from "./index";

const DEFAULT_PORT = 3000;

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_PORT;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new ConfigError(`Invalid API port: ${raw}`, [
      { path: "PORT", message: "Expected an integer between 0 and 65535" },
    ]);
  }
  return parsed;
}

async function main(): Promise<void> {
  let observability: ObservabilityRuntime | undefined;
  try {
    const startupWarnings: string[] = [];
    const config = loadConfig(process.env, {
      profile: "api",
      warn: (message) => startupWarnings.push(message),
    });
    observability = await initObservability({ component: "api", config });
    for (const warning of startupWarnings) {
      observability.logger.warn(warning);
    }

    const clock = createClock(config);
    const dbUrl = config.secrets.dbUrl;
    if (!dbUrl) {
      throw new ConfigError("Missing required database URL", [
        { path: "db.urlEnv", message: "Missing required database URL" },
      ]);
    }

    const port = parsePort(process.env.DOPUSK_PORT ?? process.env.PORT);
    const hostname = process.env.DOPUSK_HOST ?? process.env.HOST ?? "0.0.0.0";
    const staticDir = process.env.DOPUSK_STATIC_DIR;

    const pool = observability.instrumentPool(
      createServicePool({
        connectionString: dbUrl,
        max: config.db.maxConnections,
        connectionTimeoutMillis: 5000,
      }),
    );
    pool.on("error", (err) => {
      observability?.logger.error("PostgreSQL pool error", err);
    });
    const db = createKysely(pool);
    await closePasswordOrdersForOtherMethods(db, config.systems, clock);
    const boss = createApiBoss(dbUrl);
    const auth = createApiAuth({ config, db, clock, boss, logger: observability.logger });

    const app = createApp({
      config,
      db,
      clock,
      auth,
      boss,
      port,
      hostname,
      observability,
      ...(staticDir ? { staticDir } : {}),
    });

    let stopping = false;
    const shutdown = async (): Promise<void> => {
      if (stopping) return;
      stopping = true;
      process.off("SIGTERM", onSigterm);
      process.off("SIGINT", onSigint);
      let exitCode = 0;
      try {
        await app.stop();
      } catch (error) {
        observability?.logger.error("API shutdown error", error);
        exitCode = 1;
      } finally {
        await db.destroy().catch(() => {});
        await observability?.shutdown();
        process.exit(exitCode);
      }
    };

    const onSigterm = (): void => {
      void shutdown();
    };
    const onSigint = (): void => {
      void shutdown();
    };

    process.on("SIGTERM", onSigterm);
    process.on("SIGINT", onSigint);

    await app.start();
    observability.logger.info(`dopusk api listening on http://${hostname}:${app.port ?? port}`, {
      port: app.port ?? port,
      metrics_port: observability.metricsPort,
    });
  } catch (error) {
    await observability?.shutdown();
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
