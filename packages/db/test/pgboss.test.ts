import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  createTestDatabase,
  type StartedPostgres,
  startPostgres,
  type TestDatabase,
} from "@dopusk/testing";
import { sql } from "kysely";
import {
  createApiBoss,
  createKysely,
  createServicePool,
  createWorkerBoss,
  grantAppRolePrivileges,
  migratePgBoss,
  PGBOSS_QUEUES,
} from "../src/index";

describe("pg-boss schema migration and role grants", () => {
  let tdb: TestDatabase;

  beforeAll(async () => {
    tdb = await createTestDatabase();
  }, 120_000);

  afterAll(async () => {
    await tdb?.stop();
  }, 60_000);

  it("installs pgboss schema, creates all outbox queues idempotently, and grants dopusk_app privileges", async () => {
    await migratePgBoss(tdb.url);
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);

    const schemaRow = await sql<{ name: string | null }>`
      SELECT to_regnamespace('pgboss')::text AS name
    `.execute(tdb.ownerDb);
    expect(schemaRow.rows[0]?.name).toBe("pgboss");

    const queues = await sql<{ name: string }>`
      SELECT name FROM pgboss.queue ORDER BY name
    `.execute(tdb.ownerDb);
    expect(queues.rows.map((r) => r.name)).toEqual([...PGBOSS_QUEUES].sort());

    const apiErrors: Error[] = [];
    const apiBoss = createApiBoss(tdb.appUrl);
    expect(apiBoss.listenerCount("error")).toBe(0);
    apiBoss.on("error", (err) => apiErrors.push(err));
    expect(apiBoss.listenerCount("error")).toBe(1);
    await apiBoss.start();
    try {
      expect(apiBoss.isMaintaining()).toBe(false);
      expect(apiBoss.isTimekeeping()).toBe(false);
      expect(apiErrors).toEqual([]);
    } finally {
      await apiBoss.stop();
    }

    const workerBoss = createWorkerBoss(tdb.appUrl);
    workerBoss.on("error", () => {});
    await workerBoss.start();
    try {
      const instances = await workerBoss.getInstances();
      expect(instances).toHaveLength(1);
      expect(instances[0]?.supervise).toBe(true);
      expect(instances[0]?.schedule).toBe(true);
      expect(instances[0]?.migrate).toBe(false);
    } finally {
      await workerBoss.stop();
    }
  }, 60_000);

  it("does not create pgboss schema when apiBoss starts against an unmigrated database", async () => {
    const emptyPg: StartedPostgres = await startPostgres();
    try {
      const apiBoss = createApiBoss(emptyPg.url);
      apiBoss.on("error", () => {});
      await expect(apiBoss.start()).rejects.toThrow("pg-boss is not installed");
      await apiBoss.stop().catch(() => {});
      const db = createKysely(createServicePool({ connectionString: emptyPg.url }));
      try {
        const result = await sql<{
          name: string | null;
        }>`SELECT to_regnamespace('pgboss')::text AS name`.execute(db);
        expect(result.rows[0]?.name).toBeNull();
      } finally {
        await db.destroy();
      }
    } finally {
      await emptyPg.stop();
    }
  }, 60_000);
});

it("passes every disabled API option to the pg-boss constructor", async () => {
  const script = `
      import { mock } from "bun:test";
      mock.module("pg-boss", () => ({ PgBoss: class {
        constructor(options) { console.log(JSON.stringify(options)); }
      }}));
      const { createApiBoss } = await import("./src/pgboss.ts");
      createApiBoss("postgres://test", {
        supervise: true, schedule: true, migrate: true, createSchema: true, registerInstance: true,
      });
    `;
  const child = Bun.spawn([process.execPath, "-e", script], {
    cwd: new URL("..", import.meta.url).pathname,
    stdout: "pipe",
    stderr: "pipe",
  });
  const output = await new Response(child.stdout).text();
  const errors = await new Response(child.stderr).text();
  expect({ exit: await child.exited, errors }).toEqual({ exit: 0, errors: "" });
  expect(JSON.parse(output)).toEqual({
    connectionString: "postgres://test",
    migrate: false,
    createSchema: false,
    supervise: false,
    schedule: false,
    registerInstance: false,
  });
});
