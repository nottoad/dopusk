import { ConfigError, createClock, loadConfig } from "@dopusk/config";
import { closePasswordOrdersForOtherMethods } from "@dopusk/core";
import { createKysely, createServicePool } from "@dopusk/db";
import { initObservability, type ObservabilityRuntime } from "@dopusk/observability";
import { createWorker } from "./index";

const DEFAULT_PORT = 3001;

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_PORT;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new ConfigError(`Invalid worker port: ${raw}`, [
      { path: "PORT", message: "Expected an integer between 0 and 65535" },
    ]);
  }
  return parsed;
}

async function main(): Promise<void> {
  let observability: ObservabilityRuntime | undefined;
  try {
    const config = loadConfig(process.env, { profile: "worker" });
    observability = await initObservability({ component: "worker", config });
    const clock = createClock(config);
    const dbUrl = config.secrets.dbUrl;
    if (!dbUrl) {
      throw new ConfigError("Missing required database URL", [
        { path: "db.urlEnv", message: "Missing required database URL" },
      ]);
    }

    const port = parsePort(
      process.env.DOPUSK_WORKER_PORT ?? process.env.DOPUSK_PORT ?? process.env.PORT,
    );
    const hostname = process.env.DOPUSK_HOST ?? process.env.HOST ?? "0.0.0.0";

    const pool = observability.instrumentPool(
      createServicePool({
        connectionString: dbUrl,
        max: config.db.maxConnections,
        connectionTimeoutMillis: 5000,
      }),
    );
    pool.on("error", (err) => {
      observability?.logger.error("Database pool error", err);
    });
    const db = createKysely(pool);
    await closePasswordOrdersForOtherMethods(db, config.systems, clock);

    const worker = createWorker({
      config,
      db,
      clock,
      port,
      hostname,
      logger: observability.logger,
      observability,
    });

    let stopping = false;
    const shutdown = async (): Promise<void> => {
      if (stopping) return;
      stopping = true;
      process.off("SIGTERM", onSigterm);
      process.off("SIGINT", onSigint);
      let exitCode = 0;
      try {
        await worker.stop();
      } catch (error) {
        observability?.logger.error("Worker shutdown error", error);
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

    await worker.start();
    observability.logger.info(
      `dopusk worker listening on http://${hostname}:${worker.port ?? port}`,
      {
        port: worker.port ?? port,
        metrics_port: observability.metricsPort,
      },
    );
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
