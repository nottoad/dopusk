import { describe, expect, it } from "bun:test";

// Renders the chart with the installed helm; run with `bun test test/chart`.
const CHART = new URL("../../deploy/chart", import.meta.url).pathname;

type Values = Record<string, unknown>;

interface EnvVar {
  name: string;
  valueFrom?: { secretKeyRef?: { name: string; key: string } };
}

interface PodSpec {
  serviceAccountName: string;
  automountServiceAccountToken: boolean;
  volumes: Array<{
    name: string;
    projected?: { sources: Array<{ serviceAccountToken?: unknown }> };
  }>;
  containers: Array<{
    env?: EnvVar[];
    volumeMounts: Array<{ name: string; mountPath: string; readOnly?: boolean }>;
  }>;
}

interface Manifest {
  kind: string;
  metadata: { name: string; annotations?: Record<string, string> };
  data?: Record<string, string>;
  automountServiceAccountToken?: boolean;
  spec?: { template?: { spec: PodSpec } };
}

const PEERS = {
  api: {
    database: { podSelector: { matchLabels: { "app.kubernetes.io/name": "postgres" } } },
    idp: { ipBlock: { cidr: "198.51.100.10/32" } },
  },
  worker: {
    database: { podSelector: { matchLabels: { "app.kubernetes.io/name": "postgres" } } },
  },
  migrate: {
    database: { podSelector: { matchLabels: { "app.kubernetes.io/name": "postgres" } } },
  },
};

const CONNECTOR_SYSTEMS = [
  {
    code: "github",
    name: "GitHub",
    type: "github",
    connection: { org: "example", appId: 1 },
    secrets: { privateKeyEnv: "DOPUSK_GITHUB_PRIVATE_KEY" },
  },
  {
    code: "postgres",
    name: "PostgreSQL",
    type: "postgres",
    connection: { roles: ["app_ro"] },
    secrets: { urlEnv: "DOPUSK_PG_DEV_URL" },
  },
  {
    code: "tailscale",
    name: "Tailscale",
    type: "tailscale",
    connection: { tailnet: "-", oauthClientId: "example-client", scope: { groups: ["staff"] } },
    secrets: { oauthClientSecretEnv: "DOPUSK_TAILSCALE_OAUTH_CLIENT_SECRET" },
  },
  {
    code: "headscale",
    name: "Headscale",
    type: "headscale",
    connection: { baseUrl: "https://headscale.example.com", scope: { groups: ["staff"] } },
    secrets: { apiKeyEnv: "DOPUSK_HEADSCALE_API_KEY" },
  },
];

function keycloakSystem(values: Values = {}, connection: Values = {}): Values {
  return {
    code: "keycloak",
    name: "Keycloak",
    type: "keycloak",
    connection: {
      baseUrl: "https://idp.example.com",
      realm: "main",
      clientId: "dopusk",
      ...connection,
    },
    secrets: { clientSecretEnv: "DOPUSK_KEYCLOAK_CLIENT_SECRET" },
    ...values,
  };
}

function helm(values: Values) {
  const res = Bun.spawnSync(["helm", "template", "dopusk", CHART, "-f", "-"], {
    stdin: new TextEncoder().encode(JSON.stringify({ networkPolicy: PEERS, ...values })),
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: res.exitCode, stdout: res.stdout.toString(), stderr: res.stderr.toString() };
}

function render(values: Values): Manifest[] {
  const res = helm(values);
  if (res.code !== 0) throw new Error(`helm template failed: ${res.stderr}`);
  return res.stdout
    .split(/^---$/m)
    .map((part) => part.trim())
    .filter((part) => part !== "")
    .map((part) => Bun.YAML.parse(part) as Manifest);
}

function podOf(manifests: Manifest[], name: string, kind = "Deployment"): PodSpec {
  const pod = manifests.find((m) => m.kind === kind && m.metadata.name === name)?.spec?.template
    ?.spec;
  if (!pod) throw new Error(`${kind}/${name} has no pod spec`);
  return pod;
}

function configYaml(values: Values): string {
  const config = render(values).find((m) => m.kind === "ConfigMap" && m.metadata.name === "dopusk")
    ?.data?.["config.yaml"];
  if (!config) throw new Error("ConfigMap/dopusk has no config.yaml");
  return config;
}

describe("chart: values schema config wiring", () => {
  it("rejects outbox.retryWindow", () => {
    const res = helm({ outbox: { retryWindow: "1h" } });
    expect(res.code).not.toBe(0);
  });

  it("rejects systems lacking their connector's expected secret key or using unknown secret keys", () => {
    const keycloakMissing = helm({
      systems: [
        {
          code: "keycloak",
          name: "Keycloak",
          type: "keycloak",
          connection: { baseUrl: "https://idp.example.com", realm: "main", clientId: "dopusk" },
          secrets: {},
        },
      ],
    });
    expect(keycloakMissing.code).not.toBe(0);

    const keycloakWrongKey = helm({
      systems: [
        {
          code: "keycloak",
          name: "Keycloak",
          type: "keycloak",
          connection: { baseUrl: "https://idp.example.com", realm: "main", clientId: "dopusk" },
          secrets: { tokenEnv: "KC_SECRET" },
        },
      ],
    });
    expect(keycloakWrongKey.code).not.toBe(0);

    const gitlabWrongKey = helm({
      systems: [
        {
          code: "gitlab",
          name: "GitLab",
          type: "gitlab",
          connection: { baseUrl: "https://git.example.com" },
          secrets: { adminTokenEnv: "GITLAB_ADMIN_TOKEN" },
        },
      ],
    });
    expect(gitlabWrongKey.code).not.toBe(0);
  });

  it("renders connector systems and passes their secret references only to the worker", () => {
    const manifests = render({
      systems: CONNECTOR_SYSTEMS,
      secrets: {
        worker: {
          connectorKeys: {
            DOPUSK_HEADSCALE_API_KEY: { existingSecret: "headscale-credentials", key: "api-key" },
          },
        },
      },
    });
    const config = manifests.find((m) => m.kind === "ConfigMap" && m.metadata.name === "dopusk")
      ?.data?.["config.yaml"];
    if (!config) throw new Error("ConfigMap/dopusk has no config.yaml");
    expect(Bun.YAML.parse(config)).toMatchObject({ systems: CONNECTOR_SYSTEMS });

    const worker = podOf(manifests, "dopusk-worker").containers.flatMap(({ env }) => env ?? []);
    const otherProcesses = [
      ...podOf(manifests, "dopusk-api").containers,
      ...podOf(manifests, "dopusk-migrate", "Job").containers,
    ].flatMap(({ env }) => env ?? []);
    const references = [
      ["DOPUSK_GITHUB_PRIVATE_KEY", "dopusk-worker-secrets", "DOPUSK_GITHUB_PRIVATE_KEY"],
      ["DOPUSK_PG_DEV_URL", "dopusk-worker-secrets", "DOPUSK_PG_DEV_URL"],
      [
        "DOPUSK_TAILSCALE_OAUTH_CLIENT_SECRET",
        "dopusk-worker-secrets",
        "DOPUSK_TAILSCALE_OAUTH_CLIENT_SECRET",
      ],
      ["DOPUSK_HEADSCALE_API_KEY", "headscale-credentials", "api-key"],
    ] as const;
    for (const [name, secretName, key] of references) {
      expect(worker.filter((variable) => variable.name === name)).toEqual([
        { name, valueFrom: { secretKeyRef: { name: secretName, key } } },
      ]);
      expect(otherProcesses.some((variable) => variable.name === name)).toBe(false);
    }
  });

  it.each(CONNECTOR_SYSTEMS)(
    "requires the connector secret key for $type",
    ({ secrets, ...system }) => {
      const missing = helm({ systems: [system] });
      expect(missing.code).not.toBe(0);
      expect(missing.stderr).toContain("missing property 'secrets'");

      const wrong = helm({
        systems: [{ ...system, secrets: { tokenEnv: "WRONG_CONNECTOR_KEY" } }],
      });
      expect(wrong.code).not.toBe(0);
      expect(wrong.stderr).toContain(`missing property '${Object.keys(secrets)[0]}'`);
    },
  );

  it("renders Keycloak connection.directRoles", () => {
    const directRoles = {
      mode: "ignore",
      keep: ["realm:offline_access", "client:account:view-profile"],
    };
    const config = configYaml({ systems: [keycloakSystem({}, { directRoles })] });
    expect(Bun.YAML.parse(config)).toMatchObject({ systems: [{ connection: { directRoles } }] });
  });

  it("rejects an unknown mode or an unknown field of connection.directRoles", () => {
    const mode = helm({ systems: [keycloakSystem({}, { directRoles: { mode: "keep" } })] });
    expect(mode.code).not.toBe(0);
    expect(mode.stderr).toContain("/connection/directRoles/mode");

    const field = helm({
      systems: [keycloakSystem({}, { directRoles: { mode: "ignore", extraField: true } })],
    });
    expect(field.code).not.toBe(0);
    expect(field.stderr).toContain("/connection/directRoles");
    expect(field.stderr).toContain("extraField");
  });

  it.each(["plain-role", "realm: ", "client::role", "client:app:"])(
    "rejects the connection.directRoles.keep identifier %j",
    (identifier) => {
      const res = helm({ systems: [keycloakSystem({}, { directRoles: { keep: [identifier] } })] });
      expect(res.code).not.toBe(0);
      expect(res.stderr).toContain("/connection/directRoles/keep/0");
    },
  );

  it.each([false, true])(
    "renders systems[].reconcileRestoreDeletedAccounts: %j as written",
    (reconcileRestoreDeletedAccounts) => {
      const config = configYaml({ systems: [keycloakSystem({ reconcileRestoreDeletedAccounts })] });
      expect(config).toContain(
        `reconcileRestoreDeletedAccounts: ${reconcileRestoreDeletedAccounts}`,
      );
      expect(Bun.YAML.parse(config)).toMatchObject({
        systems: [{ reconcileRestoreDeletedAccounts }],
      });
    },
  );

  it("leaves systems[].reconcileRestoreDeletedAccounts unset when omitted", () => {
    expect(configYaml({ systems: [keycloakSystem()] })).not.toContain(
      "reconcileRestoreDeletedAccounts",
    );
  });

  it("rejects a non-boolean systems[].reconcileRestoreDeletedAccounts", () => {
    const res = helm({ systems: [keycloakSystem({ reconcileRestoreDeletedAccounts: "false" })] });
    expect(res.code).not.toBe(0);
    expect(res.stderr).toContain("/reconcileRestoreDeletedAccounts");
  });

  it("renders postgres aws_rds_iam systems and exposes AWS credential env vars only to the worker", () => {
    const pgProd = {
      code: "pg-prod",
      name: "Production database",
      type: "postgres",
      connection: {
        accounts: "jit",
        roles: ["app_ro"],
        accountRoles: ["rds_iam"],
        auth: {
          provider: "aws_rds_iam",
          region: "us-east-1",
          endpoint: "pg-prod.123456789012.us-east-1.rds.amazonaws.com:5432",
        },
      },
      secrets: {
        urlEnv: "DOPUSK_PG_PROD_URL",
        awsAccessKeyIdEnv: "DOPUSK_PG_PROD_AWS_ACCESS_KEY_ID",
        awsSecretAccessKeyEnv: "DOPUSK_PG_PROD_AWS_SECRET_ACCESS_KEY",
        awsSessionTokenEnv: "DOPUSK_PG_PROD_AWS_SESSION_TOKEN",
      },
      reconcileCeiling: "observe",
    };

    const manifests = render({ systems: [pgProd] });
    const config = manifests.find((m) => m.kind === "ConfigMap" && m.metadata.name === "dopusk")
      ?.data?.["config.yaml"];
    if (!config) throw new Error("ConfigMap/dopusk has no config.yaml");
    expect(Bun.YAML.parse(config)).toMatchObject({ systems: [pgProd] });

    const worker = podOf(manifests, "dopusk-worker").containers.flatMap(({ env }) => env ?? []);
    const otherProcesses = [
      ...podOf(manifests, "dopusk-api").containers,
      ...podOf(manifests, "dopusk-migrate", "Job").containers,
    ].flatMap(({ env }) => env ?? []);
    for (const envName of [
      "DOPUSK_PG_PROD_URL",
      "DOPUSK_PG_PROD_AWS_ACCESS_KEY_ID",
      "DOPUSK_PG_PROD_AWS_SECRET_ACCESS_KEY",
      "DOPUSK_PG_PROD_AWS_SESSION_TOKEN",
    ]) {
      expect(worker.filter((variable) => variable.name === envName)).toEqual([
        {
          name: envName,
          valueFrom: { secretKeyRef: { name: "dopusk-worker-secrets", key: envName } },
        },
      ]);
      expect(otherProcesses.some((variable) => variable.name === envName)).toBe(false);
    }

    const withoutOptional = render({
      systems: [
        {
          code: "pg-prod-minimal",
          name: "Production database minimal",
          type: "postgres",
          connection: {
            roles: ["app_ro"],
            auth: { provider: "aws_rds_iam", region: "us-east-1" },
          },
          secrets: {
            urlEnv: "DOPUSK_PG_PROD_URL",
            awsAccessKeyIdEnv: "DOPUSK_PG_PROD_AWS_ACCESS_KEY_ID",
            awsSecretAccessKeyEnv: "DOPUSK_PG_PROD_AWS_SECRET_ACCESS_KEY",
          },
        },
      ],
    });
    expect(withoutOptional.length).toBeGreaterThan(0);
  });

  it("enforces fail-closed validation on postgres connection.auth and secrets", () => {
    const missingIamSecrets = helm({
      systems: [
        {
          code: "pg-prod",
          name: "Production database",
          type: "postgres",
          connection: {
            roles: ["app_ro"],
            auth: { provider: "aws_rds_iam", region: "us-east-1" },
          },
          secrets: { urlEnv: "DOPUSK_PG_PROD_URL" },
        },
      ],
    });
    expect(missingIamSecrets.code).not.toBe(0);
    expect(missingIamSecrets.stderr).toContain("awsAccessKeyIdEnv");

    const plainWithIamSecrets = helm({
      systems: [
        {
          code: "pg-dev",
          name: "Dev database",
          type: "postgres",
          connection: { roles: ["app_ro"] },
          secrets: {
            urlEnv: "DOPUSK_PG_DEV_URL",
            awsAccessKeyIdEnv: "DOPUSK_PG_DEV_AWS_ACCESS_KEY_ID",
          },
        },
      ],
    });
    expect(plainWithIamSecrets.code).not.toBe(0);

    const inlineSecretInAuth = helm({
      systems: [
        {
          code: "pg-prod",
          name: "Production database",
          type: "postgres",
          connection: {
            roles: ["app_ro"],
            auth: {
              provider: "aws_rds_iam",
              region: "us-east-1",
              secretAccessKey: "inline-secret-forbidden",
            },
          },
          secrets: {
            urlEnv: "DOPUSK_PG_PROD_URL",
            awsAccessKeyIdEnv: "DOPUSK_PG_PROD_AWS_ACCESS_KEY_ID",
            awsSecretAccessKeyEnv: "DOPUSK_PG_PROD_AWS_SECRET_ACCESS_KEY",
          },
        },
      ],
    });
    expect(inlineSecretInAuth.code).not.toBe(0);
    expect(inlineSecretInAuth.stderr).toContain("secretAccessKey");
  });

  it("renders postgres yandex_mdb systems and exposes Yandex SA key env var only to the worker", () => {
    const pgMdb = {
      code: "pg-mdb",
      name: "Yandex Managed PostgreSQL",
      type: "postgres",
      connection: {
        accounts: "jit",
        roles: ["app_ro"],
        auth: {
          provider: "yandex_mdb",
          clusterId: "c9q1234567890abcdef0",
          iamEndpoint: "https://iam.api.cloud.yandex.net",
          mdbEndpoint: "https://mdb.api.cloud.yandex.net",
          operationEndpoint: "https://operation.api.cloud.yandex.net",
        },
      },
      secrets: {
        urlEnv: "DOPUSK_PG_MDB_URL",
        yandexSaKeyJsonEnv: "DOPUSK_PG_MDB_SA_KEY_JSON",
      },
      reconcileCeiling: "observe",
    };

    const manifests = render({ systems: [pgMdb] });
    const config = manifests.find((m) => m.kind === "ConfigMap" && m.metadata.name === "dopusk")
      ?.data?.["config.yaml"];
    if (!config) throw new Error("ConfigMap/dopusk has no config.yaml");
    expect(Bun.YAML.parse(config)).toMatchObject({ systems: [pgMdb] });

    const worker = podOf(manifests, "dopusk-worker").containers.flatMap(({ env }) => env ?? []);
    const otherProcesses = [
      ...podOf(manifests, "dopusk-api").containers,
      ...podOf(manifests, "dopusk-migrate", "Job").containers,
    ].flatMap(({ env }) => env ?? []);
    for (const envName of ["DOPUSK_PG_MDB_URL", "DOPUSK_PG_MDB_SA_KEY_JSON"]) {
      expect(worker.filter((variable) => variable.name === envName)).toEqual([
        {
          name: envName,
          valueFrom: { secretKeyRef: { name: "dopusk-worker-secrets", key: envName } },
        },
      ]);
      expect(otherProcesses.some((variable) => variable.name === envName)).toBe(false);
    }

    const minimalMdb = render({
      systems: [
        {
          code: "pg-mdb-minimal",
          name: "Yandex MDB minimal",
          type: "postgres",
          connection: {
            roles: ["app_ro"],
            auth: { provider: "yandex_mdb", clusterId: "c9q1234567890abcdef0" },
          },
          secrets: {
            urlEnv: "DOPUSK_PG_MDB_URL",
            yandexSaKeyJsonEnv: "DOPUSK_PG_MDB_SA_KEY_JSON",
          },
        },
      ],
    });
    expect(minimalMdb.length).toBeGreaterThan(0);
  });

  it("enforces fail-closed validation on postgres yandex_mdb auth and secrets", () => {
    const missingSaKeySecret = helm({
      systems: [
        {
          code: "pg-mdb",
          name: "Yandex MDB",
          type: "postgres",
          connection: {
            roles: ["app_ro"],
            auth: { provider: "yandex_mdb", clusterId: "c9q1234567890abcdef0" },
          },
          secrets: { urlEnv: "DOPUSK_PG_MDB_URL" },
        },
      ],
    });
    expect(missingSaKeySecret.code).not.toBe(0);
    expect(missingSaKeySecret.stderr).toContain("yandexSaKeyJsonEnv");

    const plainWithYandexSecret = helm({
      systems: [
        {
          code: "pg-dev",
          name: "Dev database",
          type: "postgres",
          connection: { roles: ["app_ro"] },
          secrets: {
            urlEnv: "DOPUSK_PG_DEV_URL",
            yandexSaKeyJsonEnv: "DOPUSK_PG_MDB_SA_KEY_JSON",
          },
        },
      ],
    });
    expect(plainWithYandexSecret.code).not.toBe(0);

    const yandexWithAwsSecret = helm({
      systems: [
        {
          code: "pg-mdb",
          name: "Yandex MDB",
          type: "postgres",
          connection: {
            roles: ["app_ro"],
            auth: { provider: "yandex_mdb", clusterId: "c9q1234567890abcdef0" },
          },
          secrets: {
            urlEnv: "DOPUSK_PG_MDB_URL",
            yandexSaKeyJsonEnv: "DOPUSK_PG_MDB_SA_KEY_JSON",
            awsAccessKeyIdEnv: "DOPUSK_PG_AWS_KEY_ID",
          },
        },
      ],
    });
    expect(yandexWithAwsSecret.code).not.toBe(0);

    const httpEndpointRejected = helm({
      systems: [
        {
          code: "pg-mdb",
          name: "Yandex MDB",
          type: "postgres",
          connection: {
            roles: ["app_ro"],
            auth: {
              provider: "yandex_mdb",
              clusterId: "c9q1234567890abcdef0",
              mdbEndpoint: "http://mdb.api.cloud.yandex.net",
            },
          },
          secrets: {
            urlEnv: "DOPUSK_PG_MDB_URL",
            yandexSaKeyJsonEnv: "DOPUSK_PG_MDB_SA_KEY_JSON",
          },
        },
      ],
    });
    expect(httpEndpointRejected.code).not.toBe(0);

    const inlineSecretRejected = helm({
      systems: [
        {
          code: "pg-mdb",
          name: "Yandex MDB",
          type: "postgres",
          connection: {
            roles: ["app_ro"],
            auth: {
              provider: "yandex_mdb",
              clusterId: "c9q1234567890abcdef0",
              privateKey: "inline-secret-forbidden",
            },
          },
          secrets: {
            urlEnv: "DOPUSK_PG_MDB_URL",
            yandexSaKeyJsonEnv: "DOPUSK_PG_MDB_SA_KEY_JSON",
          },
        },
      ],
    });
    expect(inlineSecretRejected.code).not.toBe(0);
  });
});

describe("chart: worker workload identity", () => {
  it("uses a separate worker ServiceAccount without projecting a token by default", () => {
    const manifests = render({});
    const api = podOf(manifests, "dopusk-api");
    const worker = podOf(manifests, "dopusk-worker");

    expect(api.serviceAccountName).toBe("dopusk");
    expect(worker.serviceAccountName).not.toBe(api.serviceAccountName);
    for (const pod of [api, worker]) {
      expect(pod.automountServiceAccountToken).toBe(false);
      expect(pod.volumes.some((volume) => volume.projected)).toBe(false);
      const account = manifests.find(
        (m) => m.kind === "ServiceAccount" && m.metadata.name === pod.serviceAccountName,
      );
      expect(account?.automountServiceAccountToken).toBe(false);
    }
  });

  it("adds the cloud annotation and read-only token mount only to the worker", () => {
    const annotation = "eks.amazonaws.com/role-arn";
    const roleArn = "arn:aws:iam::111122223333:role/example-worker";
    const audience = "sts.amazonaws.com";
    const manifests = render({
      worker: {
        serviceAccount: {
          annotations: { [annotation]: roleArn },
          projectedToken: { enabled: true, audience, path: "/var/run/identity/cloud.jwt" },
        },
      },
    });
    const api = podOf(manifests, "dopusk-api");
    const worker = podOf(manifests, "dopusk-worker");
    const annotated = manifests.filter((m) => m.metadata.annotations?.[annotation] !== undefined);
    expect(annotated).toHaveLength(1);
    expect(annotated[0]).toMatchObject({
      kind: "ServiceAccount",
      metadata: { name: worker.serviceAccountName, annotations: { [annotation]: roleArn } },
      automountServiceAccountToken: false,
    });
    expect(api.serviceAccountName).toBe("dopusk");
    expect(api.automountServiceAccountToken).toBe(false);
    expect(worker.automountServiceAccountToken).toBe(false);
    expect(api.volumes.some((volume) => volume.projected)).toBe(false);

    const tokenVolume = worker.volumes.find((volume) =>
      volume.projected?.sources.some((source) => source.serviceAccountToken),
    );
    if (!tokenVolume) throw new Error("Worker has no projected service account token");
    expect(tokenVolume.projected?.sources).toEqual([
      { serviceAccountToken: { audience, path: "cloud.jwt" } },
    ]);
    expect(worker.containers[0]?.volumeMounts).toContainEqual({
      name: tokenVolume.name,
      mountPath: "/var/run/identity",
      readOnly: true,
    });
    expect(api.containers[0]?.volumeMounts.some((mount) => mount.name === tokenVolume.name)).toBe(
      false,
    );
  });

  it("requires a cloud audience when token projection is enabled", () => {
    const res = helm({ worker: { serviceAccount: { projectedToken: { enabled: true } } } });
    expect(res.code).not.toBe(0);
    expect(res.stderr).toContain("/worker/serviceAccount/projectedToken/audience");
  });

  it("rejects a name that would give the API the worker ServiceAccount", () => {
    const res = helm({ serviceAccount: { name: "dopusk-worker" } });
    expect(res.code).not.toBe(0);
    expect(res.stderr).toContain("serviceAccount.name must differ");
  });
});

describe("chart: migration failure diagnostics", () => {
  it("renders a migration Job that uses a separate Pod for each attempt", () => {
    const res = helm({ migrate: { backoffLimit: 1, ttlSecondsAfterFinished: 600 } });
    expect(res.code).toBe(0);
    const job = res.stdout
      .split(/^---$/m)
      .map(
        (part) =>
          Bun.YAML.parse(part.trim()) as {
            kind: string;
            metadata: { annotations?: Record<string, string> };
            spec: {
              backoffLimit: number;
              ttlSecondsAfterFinished: number;
              template: { spec: { restartPolicy: string } };
            };
          } | null,
      )
      .find((doc) => doc?.kind === "Job");
    expect(job?.spec.template.spec.restartPolicy).toBe("Never");
    expect(job?.spec.backoffLimit).toBe(1);
    expect(job?.spec.ttlSecondsAfterFinished).toBe(600);
    expect(job?.metadata.annotations?.["helm.sh/hook-delete-policy"]).toBe("before-hook-creation");
  });
});
