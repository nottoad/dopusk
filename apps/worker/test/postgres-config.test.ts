import { expect, test } from "bun:test";
import { loadConfig, systemClock } from "@dopusk/config";
import { createKysely, createServicePool } from "@dopusk/db";
import { createWorker } from "../src";

function buildYaml(connection: Record<string, unknown>, secrets: Record<string, string>): string {
  return JSON.stringify({
    app: { baseUrl: "https://dopusk.example.com" },
    auth: {
      providers: [
        {
          id: "keycloak",
          name: "Keycloak",
          type: "oidc",
          issuer: "https://idp.example.com/realms/main",
          clientId: "dopusk",
          clientSecretEnv: "DOPUSK_OIDC_CLIENT_SECRET",
        },
      ],
      identitySystem: "identity",
    },
    systems: [
      {
        code: "identity",
        name: "Identity",
        type: "keycloak",
        connection: { baseUrl: "https://idp.example.com", realm: "main", clientId: "worker" },
        secrets: { clientSecretEnv: "KC_SECRET" },
      },
      {
        code: "pg-prod",
        name: "PostgreSQL",
        type: "postgres",
        connection,
        secrets,
      },
    ],
  });
}

test("validates PostgreSQL AWS RDS IAM secrets fail-closed while preserving plain PostgreSQL", async () => {
  const dbUrl = "postgres://localhost/dopusk";
  const env = {
    DOPUSK_DATABASE_URL: dbUrl,
    KC_SECRET: "kc-secret",
    PG_URL: "postgresql://dopusk_conn@example.com:5432/app",
    AWS_KEY_ID: "AKIAIOSFODNN7EXAMPLE",
    AWS_SECRET: "aws-secret-value",
    AWS_SESSION: "aws-session-value",
  };
  const db = createKysely(createServicePool({ connectionString: dbUrl }));

  try {
    const missingRegion = loadConfig(env, {
      profile: "worker",
      yaml: buildYaml(
        { roles: ["app_ro"], auth: { provider: "aws_rds_iam" } },
        { urlEnv: "PG_URL", awsAccessKeyIdEnv: "AWS_KEY_ID", awsSecretAccessKeyEnv: "AWS_SECRET" },
      ),
    });
    expect(() => createWorker({ config: missingRegion, db, clock: systemClock })).toThrow(
      /systems\.1\.connection\.auth\.region/,
    );

    const missingAwsSecrets = loadConfig(env, {
      profile: "worker",
      yaml: buildYaml(
        { roles: ["app_ro"], auth: { provider: "aws_rds_iam", region: "us-east-1" } },
        { urlEnv: "PG_URL" },
      ),
    });
    expect(() => createWorker({ config: missingAwsSecrets, db, clock: systemClock })).toThrow(
      'systems.1.secrets: Missing required secret key "awsAccessKeyIdEnv"',
    );

    const unexpectedAwsSecrets = loadConfig(env, {
      profile: "worker",
      yaml: buildYaml({ roles: ["app_ro"] }, { urlEnv: "PG_URL", awsAccessKeyIdEnv: "AWS_KEY_ID" }),
    });
    expect(() => createWorker({ config: unexpectedAwsSecrets, db, clock: systemClock })).toThrow(
      'systems.1.secrets.awsAccessKeyIdEnv: Unexpected secret key "awsAccessKeyIdEnv"',
    );

    const validWithoutSession = loadConfig(env, {
      profile: "worker",
      yaml: buildYaml(
        {
          accounts: "jit",
          roles: ["app_ro"],
          accountRoles: ["rds_iam"],
          auth: { provider: "aws_rds_iam", region: "us-east-1" },
        },
        { urlEnv: "PG_URL", awsAccessKeyIdEnv: "AWS_KEY_ID", awsSecretAccessKeyEnv: "AWS_SECRET" },
      ),
    });
    expect(() =>
      createWorker({ config: validWithoutSession, db, clock: systemClock }),
    ).not.toThrow();

    const validWithSession = loadConfig(env, {
      profile: "worker",
      yaml: buildYaml(
        {
          accounts: "jit",
          roles: ["app_ro"],
          accountRoles: ["rds_iam"],
          auth: { provider: "aws_rds_iam", region: "us-east-1" },
        },
        {
          urlEnv: "PG_URL",
          awsAccessKeyIdEnv: "AWS_KEY_ID",
          awsSecretAccessKeyEnv: "AWS_SECRET",
          awsSessionTokenEnv: "AWS_SESSION",
        },
      ),
    });
    expect(() => createWorker({ config: validWithSession, db, clock: systemClock })).not.toThrow();
  } finally {
    await db.destroy();
  }
});

test("validates PostgreSQL Yandex MDB secrets and auth fields fail-closed", async () => {
  const dbUrl = "postgres://localhost/dopusk";
  const env = {
    DOPUSK_DATABASE_URL: dbUrl,
    KC_SECRET: "kc-secret",
    PG_URL: "postgresql://dopusk_conn:pass@example.com:6432/app",
    YANDEX_SA_KEY_JSON: '{"id":"k","service_account_id":"sa","private_key":"pem"}',
    AWS_KEY_ID: "AKIAIOSFODNN7EXAMPLE",
    AWS_SECRET: "aws-secret-value",
  };
  const db = createKysely(createServicePool({ connectionString: dbUrl }));

  try {
    const missingClusterId = loadConfig(env, {
      profile: "worker",
      yaml: buildYaml(
        { roles: ["app_ro"], auth: { provider: "yandex_mdb" } },
        { urlEnv: "PG_URL", yandexSaKeyJsonEnv: "YANDEX_SA_KEY_JSON" },
      ),
    });
    expect(() => createWorker({ config: missingClusterId, db, clock: systemClock })).toThrow(
      /systems\.1\.connection\.auth\.clusterId/,
    );

    const missingSaKeySecret = loadConfig(env, {
      profile: "worker",
      yaml: buildYaml(
        { roles: ["app_ro"], auth: { provider: "yandex_mdb", clusterId: "c9q1234567890abcdef0" } },
        { urlEnv: "PG_URL" },
      ),
    });
    expect(() => createWorker({ config: missingSaKeySecret, db, clock: systemClock })).toThrow(
      'systems.1.secrets: Missing required secret key "yandexSaKeyJsonEnv"',
    );

    const unexpectedYandexSecretOnPlain = loadConfig(env, {
      profile: "worker",
      yaml: buildYaml(
        { roles: ["app_ro"] },
        { urlEnv: "PG_URL", yandexSaKeyJsonEnv: "YANDEX_SA_KEY_JSON" },
      ),
    });
    expect(() =>
      createWorker({ config: unexpectedYandexSecretOnPlain, db, clock: systemClock }),
    ).toThrow('systems.1.secrets.yandexSaKeyJsonEnv: Unexpected secret key "yandexSaKeyJsonEnv"');

    const unexpectedAwsSecretOnYandex = loadConfig(env, {
      profile: "worker",
      yaml: buildYaml(
        { roles: ["app_ro"], auth: { provider: "yandex_mdb", clusterId: "c9q1234567890abcdef0" } },
        {
          urlEnv: "PG_URL",
          yandexSaKeyJsonEnv: "YANDEX_SA_KEY_JSON",
          awsAccessKeyIdEnv: "AWS_KEY_ID",
        },
      ),
    });
    expect(() =>
      createWorker({ config: unexpectedAwsSecretOnYandex, db, clock: systemClock }),
    ).toThrow('systems.1.secrets.awsAccessKeyIdEnv: Unexpected secret key "awsAccessKeyIdEnv"');

    const validYandexMdb = loadConfig(env, {
      profile: "worker",
      yaml: buildYaml(
        {
          accounts: "jit",
          roles: ["app_ro"],
          auth: { provider: "yandex_mdb", clusterId: "c9q1234567890abcdef0" },
        },
        { urlEnv: "PG_URL", yandexSaKeyJsonEnv: "YANDEX_SA_KEY_JSON" },
      ),
    });
    expect(() => createWorker({ config: validYandexMdb, db, clock: systemClock })).not.toThrow();
  } finally {
    await db.destroy();
  }
});
