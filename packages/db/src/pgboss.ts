import { type ConstructorOptions, PgBoss } from "pg-boss";

export const OUTBOX_OPERATIONS = [
  "sync_grant",
  "issue_vpn_profile",
  "issue_credential",
  "issue_database_password",
  "ensure_account",
  "disable_account",
  "apply_entitlement",
  "refresh_snapshot",
  "check_connection",
  "notify",
  "resolve_drift",
  "issue_ssh_certificate",
  "enable_account",
  "remove_account_access",
] as const;

export type OutboxOperation = (typeof OUTBOX_OPERATIONS)[number];

// Delayed wake-ups of scheduled offboarding; the worker also runs a cron sweep on this queue.
export const OFFBOARDING_EXECUTE_QUEUE = "offboarding.execute";

export const PGBOSS_QUEUES: readonly string[] = [...OUTBOX_OPERATIONS, OFFBOARDING_EXECUTE_QUEUE];

export type ApiBossOptions = Omit<
  ConstructorOptions,
  "connectionString" | "migrate" | "createSchema" | "supervise" | "schedule" | "registerInstance"
>;

export type WorkerBossOptions = Omit<
  ConstructorOptions,
  "connectionString" | "migrate" | "createSchema" | "supervise" | "schedule"
>;

function createMigratorBoss(connectionString: string): PgBoss {
  return new PgBoss({
    connectionString,
    migrate: true,
    createSchema: true,
    supervise: false,
    schedule: false,
    registerInstance: false,
  });
}

export function createApiBoss(connectionString: string, options: ApiBossOptions = {}): PgBoss {
  return new PgBoss({
    ...options,
    connectionString,
    migrate: false,
    createSchema: false,
    supervise: false,
    schedule: false,
    registerInstance: false,
  });
}

export function createWorkerBoss(
  connectionString: string,
  options: WorkerBossOptions = {},
): PgBoss {
  return new PgBoss({
    ...options,
    connectionString,
    migrate: false,
    createSchema: false,
    supervise: true,
    schedule: true,
  });
}

export async function migratePgBoss(
  connectionString: string,
  queues: readonly string[] = PGBOSS_QUEUES,
): Promise<void> {
  const boss = createMigratorBoss(connectionString);
  boss.on("error", (error) => {
    console.error("[pg-boss:migrate] error:", error.message);
  });
  await boss.start();
  try {
    for (const queue of queues) {
      await boss.createQueue(queue);
    }
  } finally {
    await boss.stop();
  }
}
