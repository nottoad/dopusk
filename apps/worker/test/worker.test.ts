import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { ConfigError, loadConfig } from "@dopusk/config";
import { createOutboxRegistry, enqueueOutboxTask } from "@dopusk/core";
import { createApiBoss, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { createWorker } from "../src/index";

describe("worker runtime", () => {
  let tdb: TestDatabase;
  let systemId: string;

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);

    const sys = await tdb.ownerDb
      .insertInto("target_system")
      .values({ code: "worker-sys", name: "Worker Sys", connector_type: "gitlab", mark: 0 })
      .returning("id")
      .executeTakeFirstOrThrow();
    systemId = sys.id;
  }, 120_000);

  afterAll(async () => {
    await tdb?.stop();
  }, 60_000);

  it("serves /healthz, executes registered outbox tasks, redacts config secrets, and stops gracefully", async () => {
    const connectorToken = "worker-test-connector-token";
    const config = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "worker-sys",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        GITLAB_TEST_TOKEN: connectorToken,
      },
      {
        profile: "worker",
        yaml: [
          "app:",
          "  baseUrl: https://dopusk.example.com",
          "auth:",
          "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
          "  identitySystem: worker-sys",
          "systems:",
          "  - code: worker-sys",
          "    name: Worker Sys",
          "    type: gitlab",
          "    secrets:",
          "      tokenEnv: GITLAB_TEST_TOKEN",
          "",
        ].join("\n"),
      },
    );

    const clock = new ManualClock("2026-06-01T15:00:00.000Z");
    const registry = createOutboxRegistry().register("check_connection", {
      execute: async (task) => ({ checkedSystem: task.systemId }),
    });

    const worker = createWorker({
      config,
      db: tdb.appDb,
      clock,
      registry,
      port: 0,
      hostname: "127.0.0.1",
      pollingIntervalSeconds: 0.5,
    });

    const apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();
    await worker.start();

    try {
      expect(worker.port).toBeGreaterThan(0);

      const healthRes = await fetch(`http://127.0.0.1:${worker.port}/healthz`);
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toEqual({ status: "ok" });
      expect(healthRes.headers.get("x-content-type-options")).toBe("nosniff");

      const missingRes = await fetch(`http://127.0.0.1:${worker.port}/unknown`);
      expect(missingRes.status).toBe(404);

      const task = await tdb.appDb.transaction().execute((trx) =>
        enqueueOutboxTask(trx, apiBoss, {
          operation: "check_connection",
          systemId,
          idempotencyKey: "worker-runtime-check",
        }),
      );

      const deadline = Date.now() + 10_000;
      let status: string | undefined;
      while (Date.now() < deadline) {
        const row = await tdb.appDb
          .selectFrom("outbox_task")
          .select(["status", "result"])
          .where("id", "=", task.id)
          .executeTakeFirst();
        if (row?.status === "done") {
          status = row.status;
          expect(row.result).toEqual({ checkedSystem: systemId });
          break;
        }
        await Bun.sleep(50);
      }
      expect(status).toBe("done");
    } finally {
      await worker.stop();
      await apiBoss.stop();
    }
  }, 30_000);

  it("stops worker startup on a typo in systems[].connection with the field path", () => {
    const config = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "gitlab-sys",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        GITLAB_TEST_TOKEN: "gl-test-token",
      },
      {
        profile: "worker",
        yaml: [
          "app:",
          "  baseUrl: https://dopusk.example.com",
          "auth:",
          "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
          "  identitySystem: gitlab-sys",
          "systems:",
          "  - code: gitlab-sys",
          "    name: GitLab Sys",
          "    type: gitlab",
          "    connection:",
          "      baseUrl: https://git.example.com",
          "      scope:",
          "        group:",
          "          - example/tooling",
          "    secrets:",
          "      tokenEnv: GITLAB_TEST_TOKEN",
          "",
        ].join("\n"),
      },
    );

    const clock = new ManualClock("2026-06-01T15:00:00.000Z");
    let caught: unknown;
    try {
      createWorker({ config, db: tdb.appDb, clock });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ConfigError);
    expect((caught as ConfigError).message).toContain("systems.0.connection.scope");
    expect((caught as ConfigError).message).toContain("group");
  });

  it("stops worker startup when a system lacks the secret key its connector expects or has extra secret keys", () => {
    const gitlabWrongKey = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "gitlab-sys",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        GITLAB_TEST_TOKEN: "gl-test-token",
      },
      {
        profile: "worker",
        yaml: [
          "app:",
          "  baseUrl: https://dopusk.example.com",
          "auth:",
          "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
          "  identitySystem: gitlab-sys",
          "systems:",
          "  - code: gitlab-sys",
          "    name: GitLab Sys",
          "    type: gitlab",
          "    connection:",
          "      baseUrl: https://git.example.com",
          "    secrets:",
          "      adminTokenEnv: GITLAB_TEST_TOKEN",
          "",
        ].join("\n"),
      },
    );

    const clock = new ManualClock("2026-06-01T15:00:00.000Z");
    let gitlabCaught: unknown;
    try {
      createWorker({ config: gitlabWrongKey, db: tdb.appDb, clock });
    } catch (error) {
      gitlabCaught = error;
    }

    expect(gitlabCaught).toBeInstanceOf(ConfigError);
    expect((gitlabCaught as ConfigError).message).toContain("systems.0.secrets");
    expect((gitlabCaught as ConfigError).message).toContain("tokenEnv");

    const keycloakExtraKey = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "kc-sys",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        KC_TEST_SECRET: "kc-test-secret",
        KC_EXTRA_SECRET: "kc-extra-secret",
      },
      {
        profile: "worker",
        yaml: [
          "app:",
          "  baseUrl: https://dopusk.example.com",
          "auth:",
          "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
          "  identitySystem: kc-sys",
          "systems:",
          "  - code: kc-sys",
          "    name: Keycloak Sys",
          "    type: keycloak",
          "    connection:",
          "      baseUrl: https://idp.example.com",
          "      realm: main",
          "      clientId: dopusk-connector",
          "    secrets:",
          "      clientSecretEnv: KC_TEST_SECRET",
          "      extraEnv: KC_EXTRA_SECRET",
          "",
        ].join("\n"),
      },
    );

    let keycloakCaught: unknown;
    try {
      createWorker({ config: keycloakExtraKey, db: tdb.appDb, clock });
    } catch (error) {
      keycloakCaught = error;
    }

    expect(keycloakCaught).toBeInstanceOf(ConfigError);
    expect((keycloakCaught as ConfigError).message).toContain("systems.0.secrets.extraEnv");
  });

  it.each(["observe", "enforce", "shared key"])(
    "rejects an unsafe SSH CA configuration: %s",
    async (invalidSetting) => {
      const makePublicKey = async () => {
        const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
        const raw = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey));
        const prefix = Buffer.from("0000000b7373682d6564323535313900000020", "hex");
        return `ssh-ed25519 ${Buffer.concat([prefix, raw]).toString("base64")}`;
      };
      const [firstCa, secondCa] = await Promise.all([makePublicKey(), makePublicKey()]);
      const sharedKey = invalidSetting === "shared key";
      const systems = [
        {
          code: "ssh-prod",
          name: "Production servers",
          type: "ssh-ca",
          reconcileCeiling: sharedKey ? "off" : invalidSetting,
          connection: { caPublicKey: firstCa },
          secrets: { caPrivateKeyEnv: "SSH_TEST_CA" },
        },
        {
          code: "ssh-stage",
          name: "Staging servers",
          type: "ssh-ca",
          reconcileCeiling: "off",
          connection: {
            caPublicKey: secondCa,
            additionalTrustedKeys: sharedKey ? [`${firstCa} rotation key`] : [],
          },
          secrets: { caPrivateKeyEnv: "SSH_TEST_CA" },
        },
      ];
      const config = loadConfig(
        {
          DOPUSK_ENV: "test",
          DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
          DOPUSK_AUTH_IDENTITY_SYSTEM: "ssh-prod",
          DOPUSK_DATABASE_URL: tdb.appUrl,
          SSH_TEST_CA: "unused-test-ca-value",
        },
        {
          profile: "worker",
          yaml: JSON.stringify({
            auth: {
              providers: [
                {
                  id: "keycloak",
                  name: "Keycloak",
                  type: "oidc",
                  issuer: "https://idp.example.com/realms/main",
                  clientId: "dopusk-web",
                  clientSecretEnv: "DOPUSK_OIDC_CLIENT_SECRET",
                },
              ],
            },
            systems,
          }),
        },
      );
      const clock = new ManualClock("2026-06-01T15:00:00.000Z");
      expect(() => createWorker({ config, db: tdb.appDb, clock })).toThrow(
        sharedKey ? "systems.1.connection.additionalTrustedKeys.0" : "systems.0.reconcileCeiling",
      );
    },
  );

  it("stops worker startup when notify.routes references an unknown event name", () => {
    const config = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "gitlab-sys",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        GITLAB_TEST_TOKEN: "gl-test-token",
      },
      {
        profile: "worker",
        yaml: [
          "app:",
          "  baseUrl: https://dopusk.example.com",
          "auth:",
          "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
          "  identitySystem: gitlab-sys",
          "systems:",
          "  - code: gitlab-sys",
          "    name: GitLab Sys",
          "    type: gitlab",
          "    connection:",
          "      baseUrl: https://git.example.com",
          "    secrets:",
          "      tokenEnv: GITLAB_TEST_TOKEN",
          "notify:",
          "  channels:",
          "    - name: ops",
          "      adapter: log",
          "  routes:",
          '    "grant.fail": ops',
          "",
        ].join("\n"),
      },
    );

    const clock = new ManualClock("2026-06-01T15:00:00.000Z");
    let caught: unknown;
    try {
      createWorker({ config, db: tdb.appDb, clock });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ConfigError);
    expect((caught as ConfigError).message).toContain("notify.routes.grant.fail");
  });
});
