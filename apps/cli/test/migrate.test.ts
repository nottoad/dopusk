import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DB_APP_ROLE } from "@dopusk/config";
import { createApiBoss, createKysely, createServicePool, PGBOSS_QUEUES } from "@dopusk/db";
import { type StartedPostgres, startPostgres } from "@dopusk/testing";
import { sql } from "kysely";

const REPO_ROOT = join(import.meta.dir, "../../..");
const CLI_MAIN = join(REPO_ROOT, "apps/cli/src/main.ts");
const CONFIG_PATH = join(REPO_ROOT, "config.example.yaml");

function runCliMigrateWithOutput(
  configPath: string,
  dbUrl: string,
): { exitCode: number | null; stdout: string; stderr: string } {
  const proc = Bun.spawnSync(
    [
      "/usr/bin/env",
      "DOPUSK_ENV=test",
      `DOPUSK_CONFIG=${configPath}`,
      `DOPUSK_DATABASE_URL=${dbUrl}`,
      process.execPath,
      "run",
      CLI_MAIN,
      "migrate",
    ],
    {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

function runCliMigrate(configPath: string, dbUrl: string): number | null {
  const res = runCliMigrateWithOutput(configPath, dbUrl);
  if (res.exitCode !== 0) {
    console.error(res.stderr);
  }
  return res.exitCode;
}

function runCliMigrateYaml(
  yamlText: string,
  dbUrl: string,
): { exitCode: number | null; stdout: string; stderr: string } {
  const tempDir = mkdtempSync(join(tmpdir(), "dopusk-cli-migrate-"));
  try {
    const tempConfigPath = join(tempDir, "config.yaml");
    writeFileSync(tempConfigPath, yamlText, "utf8");
    return runCliMigrateWithOutput(tempConfigPath, dbUrl);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

const VALID_SYSTEMS_YAML = [
  "app:",
  "  baseUrl: https://dopusk.example.com",
  "auth:",
  "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
  "  identitySystem: keycloak",
  "systems:",
  "  - code: keycloak",
  "    name: Primary IdP",
  "    type: keycloak",
  "    connection:",
  "      baseUrl: https://idp.example.com",
  "      realm: main",
  "      clientId: dopusk-service",
  "  - code: gitlab",
  "    name: GitLab",
  "    type: gitlab",
  "    connection:",
  "      baseUrl: https://git.example.com",
  "",
].join("\n");

describe("dopusk migrate CLI", () => {
  let pg: StartedPostgres;

  beforeAll(async () => {
    pg = await startPostgres();
    const pool = createServicePool({ connectionString: pg.url });
    const db = createKysely(pool);
    try {
      await sql.raw(`CREATE ROLE "${DB_APP_ROLE}" LOGIN PASSWORD 'dopusk_test_app'`).execute(db);
    } finally {
      await db.destroy();
    }
  }, 120_000);

  afterAll(async () => {
    await pg?.stop();
  }, 60_000);

  it("refuses an unknown key in systems[].connection before running migrations", async () => {
    const invalidYaml = [
      "app:",
      "  baseUrl: https://dopusk.example.com",
      "auth:",
      "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
      "  identitySystem: gitlab",
      "systems:",
      "  - code: gitlab",
      "    name: GitLab",
      "    type: gitlab",
      "    connection:",
      "      baseUrl: https://git.example.com",
      "      scope:",
      "        group:",
      "          - example/tooling",
      "",
    ].join("\n");

    const res = runCliMigrateYaml(invalidYaml, pg.url);
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain("systems.0.connection.scope");
    expect(res.stderr).toContain("group");

    const ownerPool = createServicePool({ connectionString: pg.url });
    const ownerDb = createKysely(ownerPool);
    try {
      const tables = await sql<{ tablename: string }>`
        SELECT tablename FROM pg_tables WHERE schemaname = 'public'
      `.execute(ownerDb);
      expect(tables.rows).toEqual([]);
    } finally {
      await ownerDb.destroy();
    }
  }, 60_000);

  it("applies migrations, syncs systems idempotently, and grants privileges to dopusk_app", async () => {
    expect(runCliMigrate(CONFIG_PATH, pg.url)).toBe(0);
    expect(runCliMigrateYaml(VALID_SYSTEMS_YAML, pg.url).exitCode).toBe(0);

    const ownerPool = createServicePool({ connectionString: pg.url });
    const ownerDb = createKysely(ownerPool);
    try {
      const systems = await ownerDb
        .selectFrom("target_system")
        .select(["code", "name", "connector_type"])
        .orderBy("code", "asc")
        .execute();

      expect(systems).toEqual([
        { code: "gitlab", name: "GitLab", connector_type: "gitlab" },
        { code: "keycloak", name: "Primary IdP", connector_type: "keycloak" },
      ]);

      const queues = await sql<{ name: string }>`
        SELECT name FROM pgboss.queue ORDER BY name
      `.execute(ownerDb);
      expect(queues.rows.map((row) => row.name)).toEqual([...PGBOSS_QUEUES].sort());
    } finally {
      await ownerDb.destroy();
    }

    const appUrl = new URL(pg.url);
    appUrl.username = DB_APP_ROLE;
    appUrl.password = "dopusk_test_app";
    const appPool = createServicePool({ connectionString: appUrl.toString() });
    const appDb = createKysely(appPool);
    const apiBoss = createApiBoss(appUrl.toString());
    apiBoss.on("error", () => {});
    try {
      const rows = await appDb.selectFrom("target_system").select(["code"]).execute();
      expect(rows).toHaveLength(2);

      await apiBoss.start();
      const jobId = await apiBoss.send("sync_grant", { probe: true });
      expect(jobId).toBeTruthy();
    } finally {
      await apiBoss.stop().catch(() => {});
      await appDb.destroy();
    }
  }, 60_000);

  it("leaves target_system untouched when an upgrade config is refused due to an unknown connection key", async () => {
    expect(runCliMigrateYaml(VALID_SYSTEMS_YAML, pg.url).exitCode).toBe(0);

    const brokenUpgradeYaml = [
      "app:",
      "  baseUrl: https://dopusk.example.com",
      "auth:",
      "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
      "  identitySystem: keycloak",
      "systems:",
      "  - code: keycloak",
      "    name: Broken Upgrade",
      "    type: keycloak",
      "    connection:",
      "      baseUrl: https://idp.example.com",
      "      realm: main",
      "      clientId: dopusk-service",
      "      protectedAcounts:",
      "        - bot",
      "",
    ].join("\n");

    const res = runCliMigrateYaml(brokenUpgradeYaml, pg.url);
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toContain("systems.0.connection");
    expect(res.stderr).toContain("protectedAcounts");

    const ownerPool = createServicePool({ connectionString: pg.url });
    const ownerDb = createKysely(ownerPool);
    try {
      const systems = await ownerDb
        .selectFrom("target_system")
        .select(["code", "name", "connector_type"])
        .orderBy("code", "asc")
        .execute();

      expect(systems).toEqual([
        { code: "gitlab", name: "GitLab", connector_type: "gitlab" },
        { code: "keycloak", name: "Primary IdP", connector_type: "keycloak" },
      ]);
    } finally {
      await ownerDb.destroy();
    }
  }, 60_000);
});
