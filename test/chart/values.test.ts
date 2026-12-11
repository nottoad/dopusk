import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { z } from "zod";

// Renders the chart with the installed helm; run with `bun test test/chart`.
const CHART = new URL("../../deploy/chart", import.meta.url).pathname;
const PACKAGES = new URL("../../packages", import.meta.url).pathname;

type Values = Record<string, unknown>;

interface ConnectorSchema {
  readonly type: string;
  readonly connectionSchema: z.ZodType;
}

function isConnectorSchema(value: unknown): value is ConnectorSchema {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    "connectionSchema" in value &&
    typeof value.type === "string"
  );
}

// The root package does not depend on the connectors: each schema comes through the public
// `./schema` entry of its package.
async function loadConnectorSchemas(): Promise<ConnectorSchema[]> {
  const schemas: ConnectorSchema[] = [];
  for (const entry of readdirSync(PACKAGES).sort()) {
    if (!entry.startsWith("connector-") || entry === "connector-kit") continue;
    const directory = join(PACKAGES, entry);
    const manifest: { name: string } = JSON.parse(
      readFileSync(join(directory, "package.json"), "utf8"),
    );
    const module = (await import(Bun.resolveSync(`${manifest.name}/schema`, directory))) as Record<
      string,
      unknown
    >;
    for (const value of Object.values(module)) {
      if (isConnectorSchema(value)) schemas.push(value);
    }
  }
  return schemas;
}

const zod: typeof z = await import(Bun.resolveSync("zod", join(PACKAGES, "connector-kit")));
const connectors = await loadConnectorSchemas();

interface AppConfigLoader {
  loadConfig(
    env: Record<string, string | undefined>,
    options: { yaml: string; profile: "none" },
  ): { panelSystems?: Values; mcp: { allowedOrigins: string[] } };
}

const { loadConfig }: AppConfigLoader = await import(
  Bun.resolveSync("@dopusk/config", join(PACKAGES, "db"))
);

function connector(type: string): ConnectorSchema {
  const found = connectors.find((schema) => schema.type === type);
  if (!found) throw new Error(`No connector schema for ${type}`);
  return found;
}

type JsonSchema = {
  $ref?: string;
  type?: string | string[];
  const?: string;
  enum?: string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean | JsonSchema;
  propertyNames?: JsonSchema;
  items?: JsonSchema | JsonSchema[];
  allOf?: JsonSchema[];
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  if?: JsonSchema;
  then?: JsonSchema;
};

function isJsonSchema(value: unknown): value is JsonSchema {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function schemaOf(value: unknown, what: string): JsonSchema {
  if (!isJsonSchema(value)) throw new Error(`${what} is not a JSON schema`);
  return value;
}

const CHART_SCHEMA = schemaOf(
  JSON.parse(
    readFileSync(new URL("../../deploy/chart/values.schema.json", import.meta.url), "utf8"),
  ),
  "values.schema.json",
);

function systemItem(): JsonSchema {
  return resolveRef(CHART_SCHEMA, "#/properties/systems/items");
}

function resolveRef(root: JsonSchema, ref: string): JsonSchema {
  let node: JsonSchema = root;
  for (const segment of ref.replace(/^#\//, "").split("/")) {
    node = schemaOf((node as Record<string, unknown>)[segment], `$ref ${ref}`);
  }
  return node;
}

// The connection schema the chart applies to a system type, when it validates one.
function chartConnection(type: string): JsonSchema | undefined {
  for (const branch of systemItem().allOf ?? []) {
    if (branch.if?.properties?.type?.const !== type) continue;
    const connection = branch.then?.properties?.connection;
    return connection?.$ref === undefined ? connection : resolveRef(CHART_SCHEMA, connection.$ref);
  }
  return undefined;
}

// One entry per strict object (`additionalProperties: false`): its path, keys and required keys.
function strictObjects(root: JsonSchema, schema: JsonSchema, path: string): string[] {
  const entries: string[] = [];
  const walk = (node: JsonSchema, at: string): void => {
    if (node.$ref !== undefined) {
      walk(resolveRef(root, node.$ref), at);
      return;
    }
    for (const branch of [...(node.anyOf ?? []), ...(node.oneOf ?? []), ...(node.allOf ?? [])]) {
      walk(branch, at);
    }
    if (typeof node.additionalProperties === "object") walk(node.additionalProperties, `${at}.*`);
    if (node.items !== undefined && !Array.isArray(node.items)) walk(node.items, `${at}[]`);
    const properties = node.properties;
    if (properties === undefined) return;
    const keys = Object.keys(properties).sort();
    if (node.additionalProperties === false) {
      entries.push(
        `${at} keys=${keys.join(",")} required=${[...(node.required ?? [])].sort().join(",")}`,
      );
    }
    for (const key of keys) walk(properties[key] ?? {}, `${at}.${key}`);
  };
  walk(schema, path);
  return entries.sort();
}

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

interface NetworkRule {
  ports?: Array<{ protocol?: string; port: number }>;
  to?: Array<{ ipBlock?: { cidr: string } }>;
}

interface Manifest {
  kind: string;
  metadata: { name: string; annotations?: Record<string, string> };
  data?: Record<string, string>;
  automountServiceAccountToken?: boolean;
  spec?: { template?: { spec: PodSpec }; egress?: NetworkRule[] };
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

function renderedConfig(manifests: Manifest[]): { systems: Values[] } {
  const config = manifests.find((m) => m.kind === "ConfigMap" && m.metadata.name === "dopusk")
    ?.data?.["config.yaml"];
  if (!config) throw new Error("ConfigMap/dopusk has no config.yaml");
  return Bun.YAML.parse(config) as { systems: Values[] };
}

function envOf(manifests: Manifest[], name: string, kind = "Deployment"): EnvVar[] {
  return podOf(manifests, name, kind).containers.flatMap(({ env }) => env ?? []);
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

  it("renders Keycloak connection.personAttributes.yandexIamSubjectId into a connection its schema accepts", () => {
    const personAttributes = { yandexIamSubjectId: "iamSubjectId" };
    const config = renderedConfig(render({ systems: [keycloakSystem({}, { personAttributes })] }));
    expect(config).toMatchObject({ systems: [{ connection: { personAttributes } }] });
    expect(
      connector("keycloak").connectionSchema.safeParse(config.systems[0]?.connection),
    ).toMatchObject({ success: true, data: { personAttributes } });
  });

  it("rejects an empty Keycloak connection.personAttributes.yandexIamSubjectId", () => {
    const res = helm({
      systems: [keycloakSystem({}, { personAttributes: { yandexIamSubjectId: "" } })],
    });
    expect(res.code).not.toBe(0);
    expect(res.stderr).toContain("/connection/personAttributes/yandexIamSubjectId");
  });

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

  it("accepts connLimit for postgres yandex_mdb and rejects zero, negative, fractional, and foreign values", () => {
    const mdbSystem = (
      connection: Values,
      secrets: Values = {
        urlEnv: "DOPUSK_PG_MDB_URL",
        yandexSaKeyJsonEnv: "DOPUSK_PG_MDB_SA_KEY_JSON",
      },
    ): Values => ({ code: "pg-mdb", name: "Yandex MDB", type: "postgres", connection, secrets });
    const auth = { provider: "yandex_mdb", clusterId: "c9q1234567890abcdef0" };

    const config = renderedConfig(
      render({ systems: [mdbSystem({ roles: ["app_ro"], auth: { ...auth, connLimit: 25 } })] }),
    );
    expect(config).toMatchObject({ systems: [{ connection: { auth: { connLimit: 25 } } }] });
    expect(
      connector("postgres").connectionSchema.safeParse(config.systems[0]?.connection).success,
    ).toBe(true);

    const rejected = [
      [0, "/connection/auth/connLimit': minimum: got 0, want 1"],
      [-1, "/connection/auth/connLimit': minimum: got -1, want 1"],
      [1.5, "/connection/auth/connLimit': got number, want integer"],
    ] as const;
    for (const [connLimit, error] of rejected) {
      const res = helm({
        systems: [mdbSystem({ roles: ["app_ro"], auth: { ...auth, connLimit } })],
      });
      expect(res.code).not.toBe(0);
      expect(res.stderr).toContain(error);
    }

    const outsideAuth = helm({
      systems: [mdbSystem({ roles: ["app_ro"], auth, connLimit: 25 })],
    });
    expect(outsideAuth.code).not.toBe(0);
    expect(outsideAuth.stderr).toContain(
      "/connection': additional properties 'connLimit' not allowed",
    );

    const awsAuth = helm({
      systems: [
        mdbSystem(
          {
            roles: ["app_ro"],
            auth: { provider: "aws_rds_iam", region: "us-east-1", connLimit: 25 },
          },
          {
            urlEnv: "DOPUSK_PG_AWS_URL",
            awsAccessKeyIdEnv: "DOPUSK_PG_AWS_ACCESS_KEY_ID",
            awsSecretAccessKeyEnv: "DOPUSK_PG_AWS_SECRET_ACCESS_KEY",
          },
        ),
      ],
    });
    expect(awsAuth.code).not.toBe(0);
    expect(awsAuth.stderr).toContain(
      "/connection/auth': additional properties 'connLimit' not allowed",
    );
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

describe("chart: parity with connector schemas", () => {
  const validated = connectors.filter(
    ({ type }) => chartConnection(type)?.additionalProperties === false,
  );

  it("lists every connector type in systems[].type", () => {
    const listed = systemItem().properties?.type?.enum ?? [];
    expect([...listed].sort()).toEqual(connectors.map(({ type }) => type).sort());
  });

  it("validates the connection of every connector except the four without a strict schema", () => {
    const skipped = connectors
      .filter(({ type }) => !validated.some((schema) => schema.type === type))
      .map(({ type }) => type);
    expect(skipped.sort()).toEqual(["github", "headscale", "ssh-ca", "tailscale"]);
  });

  it.each(validated)(
    "validates the $type connection with the keys and required keys of its Zod schema",
    ({ type, connectionSchema }) => {
      const zodSchema = schemaOf(
        zod.toJSONSchema(connectionSchema, { io: "input", unrepresentable: "any" }),
        `${type} connection schema`,
      );
      const connection = chartConnection(type);
      if (!connection) throw new Error(`The chart does not validate the ${type} connection`);
      expect(strictObjects(CHART_SCHEMA, connection, "connection")).toEqual(
        strictObjects(zodSchema, zodSchema, "connection"),
      );
    },
  );
});

describe("chart: GitLab scope", () => {
  const trees = { groupTrees: ["eng/platform", "group:ops"], treeProjects: true };
  const gitlab = (scope: Values): Values => ({
    code: "gitlab",
    name: "GitLab",
    type: "gitlab",
    connection: { baseUrl: "https://git.example.com", scope },
    secrets: { tokenEnv: "DOPUSK_GITLAB_TOKEN" },
  });

  it("renders scope.groupTrees and scope.treeProjects into a connection the GitLab schema accepts", () => {
    const config = renderedConfig(render({ systems: [gitlab(trees)] }));
    expect(config).toMatchObject({
      systems: [{ connection: { baseUrl: "https://git.example.com", scope: trees } }],
    });
    expect(
      connector("gitlab").connectionSchema.safeParse(config.systems[0]?.connection).success,
    ).toBe(true);
  });

  it.each([
    [
      "a non-boolean treeProjects",
      { groupTrees: ["eng/platform"], treeProjects: "yes" },
      "/connection/scope/treeProjects': got string, want boolean",
    ],
    [
      "an empty group tree",
      { groupTrees: [""], treeProjects: true },
      "/connection/scope/groupTrees/0': minLength",
    ],
    [
      "an unknown scope key",
      { ...trees, unknownField: true },
      "/connection/scope': additional properties 'unknownField' not allowed",
    ],
  ])("rejects %s", (_case, scope, error) => {
    const res = helm({ systems: [gitlab(scope)] });
    expect(res.code).not.toBe(0);
    expect(res.stderr).toContain(error);
  });
});

describe("chart: GitLab oidcUidField", () => {
  const gitlab = (connection: Values): Values => ({
    code: "gitlab",
    name: "GitLab",
    type: "gitlab",
    connection,
    secrets: { tokenEnv: "DOPUSK_GITLAB_TOKEN" },
  });
  const withLogin = {
    baseUrl: "https://git.example.com",
    oidcProvider: "keycloak",
    createAccounts: true,
    oidcUidField: "login",
  };

  it("renders connection.oidcUidField into a connection the GitLab schema accepts", () => {
    const config = renderedConfig(render({ systems: [gitlab(withLogin)] }));
    expect(config).toMatchObject({ systems: [{ connection: withLogin }] });
    expect(
      connector("gitlab").connectionSchema.safeParse(config.systems[0]?.connection).success,
    ).toBe(true);
  });

  it.each([
    [
      "an unknown oidcUidField",
      { ...withLogin, oidcUidField: "email" },
      "/connection/oidcUidField",
    ],
    [
      "oidcUidField without oidcProvider",
      { baseUrl: "https://git.example.com", oidcUidField: "login" },
      "/connection': missing property 'oidcProvider'",
    ],
  ])("rejects %s", (_case, connection, error) => {
    const res = helm({ systems: [gitlab(connection)] });
    expect(res.code).not.toBe(0);
    expect(res.stderr).toContain(error);
  });
});

describe("chart: VPN and Kubernetes systems", () => {
  // Framed like a PEM certificate: the schemas check the frame, not the key.
  const certificate = `-----BEGIN CERTIFICATE-----\n${"A".repeat(64)}\n${"B".repeat(62)}==\n-----END CERTIFICATE-----`;
  const agentPeer = { ports: [443], ipBlock: { cidr: "203.0.113.0/24" } };
  const vpnSystem = {
    code: "vpn",
    name: "VPN",
    type: "vpn",
    connection: {
      agentUrl: "https://vpn-agent.example.com",
      agentServerCertificates: `${certificate}\n${certificate}`,
      agentClientCertificate: certificate,
      endpoints: {
        edge: {
          protocol: "openvpn",
          publicAddress: "vpn.example.com:1194",
          caCertificate: certificate,
        },
        tunnelWest: {
          protocol: "wireguard",
          addressPool: "192.0.2.0/24",
          publicAddress: "vpn.example.com:51820",
          routes: ["192.0.2.0/24"],
          dns: ["192.0.2.53"],
        },
        tunnelEast: {
          protocol: "amneziawg",
          addressPool: "198.51.100.0/24",
          publicAddress: "vpn.example.com:51821",
          routes: ["198.51.100.0/24"],
          keepalive: 25,
          maxDevicesPerPerson: 2,
        },
      },
    },
    secrets: {
      agentClientKeyEnv: "DOPUSK_VPN_CLIENT_KEY",
      openvpnCaKeyEnv: "DOPUSK_VPN_OPENVPN_CA_KEY",
      openvpnTlsCryptKeyEnv: "DOPUSK_VPN_OPENVPN_TLS_CRYPT_KEY",
      openvpnCaKeyPassphraseEnv: "DOPUSK_VPN_OPENVPN_CA_PASSPHRASE",
    },
  };
  const kubernetesSystem = {
    code: "cluster",
    name: "Cluster",
    type: "kubernetes",
    connection: {
      server: "https://cluster.example.com:6443",
      subject: { prefix: "u-" },
      levels: ["view", "edit", "admin"],
      clusterLevels: ["view"],
      scope: { namespaces: ["team-apps"], cluster: true },
      denyNamespaces: ["ops-tools"],
      protectedSubjects: ["u-break-glass"],
    },
    secrets: { tokenEnv: "DOPUSK_KUBERNETES_TOKEN" },
  };

  it("renders a VPN system, passes its four secret variables to the worker only and lets the worker reach the agent", () => {
    const manifests = render({
      systems: [vpnSystem],
      secrets: {
        worker: {
          connectorKeys: {
            DOPUSK_VPN_OPENVPN_CA_KEY: { existingSecret: "vpn-openvpn-ca", key: "ca-key" },
          },
        },
      },
      networkPolicy: {
        ...PEERS,
        worker: { database: PEERS.worker.database, egress: [agentPeer] },
      },
    });
    const config = renderedConfig(manifests);
    expect(config).toMatchObject({ systems: [vpnSystem] });
    expect(connector("vpn").connectionSchema.safeParse(config.systems[0]?.connection).success).toBe(
      true,
    );

    const worker = envOf(manifests, "dopusk-worker");
    const otherProcesses = [
      ...envOf(manifests, "dopusk-api"),
      ...envOf(manifests, "dopusk-migrate", "Job"),
    ];
    const references = [
      ["DOPUSK_VPN_CLIENT_KEY", "dopusk-worker-secrets", "DOPUSK_VPN_CLIENT_KEY"],
      ["DOPUSK_VPN_OPENVPN_CA_KEY", "vpn-openvpn-ca", "ca-key"],
      [
        "DOPUSK_VPN_OPENVPN_TLS_CRYPT_KEY",
        "dopusk-worker-secrets",
        "DOPUSK_VPN_OPENVPN_TLS_CRYPT_KEY",
      ],
      [
        "DOPUSK_VPN_OPENVPN_CA_PASSPHRASE",
        "dopusk-worker-secrets",
        "DOPUSK_VPN_OPENVPN_CA_PASSPHRASE",
      ],
    ] as const;
    for (const [name, secretName, key] of references) {
      expect(worker.filter((variable) => variable.name === name)).toEqual([
        { name, valueFrom: { secretKeyRef: { name: secretName, key } } },
      ]);
      expect(otherProcesses.some((variable) => variable.name === name)).toBe(false);
    }

    const egressOf = (name: string) =>
      manifests.find((m) => m.kind === "NetworkPolicy" && m.metadata.name === name)?.spec?.egress ??
      [];
    const agentRule = {
      to: [{ ipBlock: agentPeer.ipBlock }],
      ports: [{ protocol: "TCP", port: 443 }],
    };
    expect(egressOf("dopusk-worker")).toContainEqual(agentRule);
    expect(egressOf("dopusk-api")).not.toContainEqual(agentRule);
  });

  it("requires agentClientKeyEnv and refuses a secret key of another connector", () => {
    const missing = helm({
      systems: [{ ...vpnSystem, secrets: { openvpnCaKeyEnv: "DOPUSK_VPN_OPENVPN_CA_KEY" } }],
    });
    expect(missing.code).not.toBe(0);
    expect(missing.stderr).toContain("/secrets': missing property 'agentClientKeyEnv'");

    const extra = helm({
      systems: [
        { ...vpnSystem, secrets: { ...vpnSystem.secrets, tokenEnv: "DOPUSK_KUBERNETES_TOKEN" } },
      ],
    });
    expect(extra.code).not.toBe(0);
    expect(extra.stderr).toContain("/secrets': additional properties 'tokenEnv' not allowed");
  });

  it.each([
    [
      "missing agentClientCertificate",
      {
        agentUrl: vpnSystem.connection.agentUrl,
        agentServerCertificates: certificate,
        endpoints: vpnSystem.connection.endpoints,
      },
      "/connection': missing property 'agentClientCertificate'",
    ],
    [
      "a non-HTTPS agent URL",
      { ...vpnSystem.connection, agentUrl: "http://vpn-agent.example.com" },
      "/connection/agentUrl': 'http://vpn-agent.example.com' does not match pattern",
    ],
    [
      "an unknown connection key",
      { ...vpnSystem.connection, agentTimeout: "5s" },
      "/connection': additional properties 'agentTimeout' not allowed",
    ],
    [
      "an unknown endpoint key",
      {
        ...vpnSystem.connection,
        endpoints: {
          edge: {
            protocol: "wireguard",
            addressPool: "192.0.2.0/24",
            publicAddress: "vpn.example.com:51820",
            routes: ["192.0.2.0/24"],
            mtu: 1420,
          },
        },
      },
      "/connection/endpoints/edge': additional properties 'mtu' not allowed",
    ],
    [
      "a tunnel profile without routes",
      {
        ...vpnSystem.connection,
        endpoints: {
          edge: {
            protocol: "wireguard",
            addressPool: "192.0.2.0/24",
            publicAddress: "vpn.example.com:51820",
          },
        },
      },
      "/connection/endpoints/edge': missing property 'routes'",
    ],
  ])("rejects a VPN system with %s", (_case, connection, error) => {
    const res = helm({ systems: [{ ...vpnSystem, connection }] });
    expect(res.code).not.toBe(0);
    expect(res.stderr).toContain(error);
  });

  it("renders a Kubernetes system and passes tokenEnv to the worker only", () => {
    const manifests = render({ systems: [kubernetesSystem] });
    const config = renderedConfig(manifests);
    expect(config).toMatchObject({ systems: [kubernetesSystem] });
    expect(
      connector("kubernetes").connectionSchema.safeParse(config.systems[0]?.connection).success,
    ).toBe(true);

    const name = "DOPUSK_KUBERNETES_TOKEN";
    expect(envOf(manifests, "dopusk-worker").filter((variable) => variable.name === name)).toEqual([
      {
        name,
        valueFrom: { secretKeyRef: { name: "dopusk-worker-secrets", key: name } },
      },
    ]);
    for (const other of [
      envOf(manifests, "dopusk-api"),
      envOf(manifests, "dopusk-migrate", "Job"),
    ]) {
      expect(other.some((variable) => variable.name === name)).toBe(false);
    }
  });

  it("requires tokenEnv and refuses a secret key of another connector", () => {
    const missing = helm({ systems: [{ ...kubernetesSystem, secrets: {} }] });
    expect(missing.code).not.toBe(0);
    expect(missing.stderr).toContain("/secrets': missing property 'tokenEnv'");

    const extra = helm({
      systems: [
        {
          ...kubernetesSystem,
          secrets: {
            tokenEnv: "DOPUSK_KUBERNETES_TOKEN",
            agentClientKeyEnv: "DOPUSK_VPN_CLIENT_KEY",
          },
        },
      ],
    });
    expect(extra.code).not.toBe(0);
    expect(extra.stderr).toContain(
      "/secrets': additional properties 'agentClientKeyEnv' not allowed",
    );
  });

  it.each([
    [
      "a missing subject",
      { server: kubernetesSystem.connection.server, scope: kubernetesSystem.connection.scope },
      "/connection': missing property 'subject'",
    ],
    [
      "a plain HTTP server",
      { ...kubernetesSystem.connection, server: "http://cluster.example.com:6443" },
      "/connection/server': 'http://cluster.example.com:6443' does not match pattern",
    ],
    [
      "an empty namespace list",
      { ...kubernetesSystem.connection, scope: { namespaces: [] } },
      "/connection/scope/namespaces': minItems",
    ],
    [
      "an unknown connection key",
      { ...kubernetesSystem.connection, cluster: true },
      "/connection': additional properties 'cluster' not allowed",
    ],
  ])("rejects a Kubernetes system with %s", (_case, connection, error) => {
    const res = helm({ systems: [{ ...kubernetesSystem, connection }] });
    expect(res.code).not.toBe(0);
    expect(res.stderr).toContain(error);
  });
});

describe("chart: Sentry system", () => {
  const sentryPeer = { ports: [443], ipBlock: { cidr: "203.0.113.20/32" } };
  const sentrySystem = {
    code: "sentry",
    name: "Sentry",
    type: "sentry",
    connection: {
      baseUrl: "https://sentry.example.com",
      organizationSlug: "example-org",
      createAccounts: true,
      protectedAccounts: ["service-account@example.com"],
      import: { excludeGroups: ["team:backend-core"], excludeAccounts: ["ci-bot@example.com"] },
    },
    secrets: { tokenEnv: "DOPUSK_SENTRY_TOKEN" },
    secretExpiresAt: "2027-06-01",
    reconcileCeiling: "observe",
  };
  const egressOf = (manifests: Manifest[], policy: string) =>
    manifests.find((m) => m.kind === "NetworkPolicy" && m.metadata.name === policy)?.spec?.egress ??
    [];

  it("renders a Sentry system, passes tokenEnv to the worker only and lets the worker reach Sentry", () => {
    const manifests = render({
      systems: [sentrySystem],
      networkPolicy: {
        ...PEERS,
        worker: { database: PEERS.worker.database, egress: [sentryPeer] },
      },
    });
    const config = renderedConfig(manifests);
    expect(config).toMatchObject({ systems: [sentrySystem] });
    expect(
      connector("sentry").connectionSchema.safeParse(config.systems[0]?.connection).success,
    ).toBe(true);

    const name = "DOPUSK_SENTRY_TOKEN";
    expect(envOf(manifests, "dopusk-worker").filter((variable) => variable.name === name)).toEqual([
      {
        name,
        valueFrom: { secretKeyRef: { name: "dopusk-worker-secrets", key: name } },
      },
    ]);
    for (const other of [
      envOf(manifests, "dopusk-api"),
      envOf(manifests, "dopusk-migrate", "Job"),
    ]) {
      expect(other.some((variable) => variable.name === name)).toBe(false);
    }

    const sentryRule = {
      to: [{ ipBlock: sentryPeer.ipBlock }],
      ports: [{ protocol: "TCP", port: 443 }],
    };
    expect(egressOf(manifests, "dopusk-worker")).toContainEqual(sentryRule);
    expect(egressOf(manifests, "dopusk-api")).not.toContainEqual(sentryRule);
  });

  it("accepts a loopback address for a local check", () => {
    const connection = { ...sentrySystem.connection, baseUrl: "http://localhost:9000" };
    const config = renderedConfig(render({ systems: [{ ...sentrySystem, connection }] }));
    expect(config).toMatchObject({ systems: [{ connection }] });
    expect(connector("sentry").connectionSchema.safeParse(connection).success).toBe(true);
  });

  it("requires tokenEnv and refuses a secret key of another connector", () => {
    const missing = helm({ systems: [{ ...sentrySystem, secrets: {} }] });
    expect(missing.code).not.toBe(0);
    expect(missing.stderr).toContain("/secrets': missing property 'tokenEnv'");

    const extra = helm({
      systems: [
        {
          ...sentrySystem,
          secrets: { tokenEnv: "DOPUSK_SENTRY_TOKEN", apiKeyEnv: "DOPUSK_HEADSCALE_API_KEY" },
        },
      ],
    });
    expect(extra.code).not.toBe(0);
    expect(extra.stderr).toContain("/secrets': additional properties 'apiKeyEnv' not allowed");
  });

  it.each([
    [
      "a missing organization slug",
      { baseUrl: "https://sentry.example.com" },
      "/connection': missing property 'organizationSlug'",
    ],
    [
      "a plain HTTP address",
      { ...sentrySystem.connection, baseUrl: "http://sentry.example.com" },
      "/connection/baseUrl': 'http://sentry.example.com' does not match pattern",
    ],
    [
      "an address with credentials",
      { ...sentrySystem.connection, baseUrl: "http://token@localhost:9000" },
      "/connection/baseUrl'",
    ],
    [
      "an unknown connection key",
      { ...sentrySystem.connection, requestTimeout: "5s" },
      "/connection': additional properties 'requestTimeout' not allowed",
    ],
    [
      "an unknown import key",
      { ...sentrySystem.connection, import: { excludeTeams: ["backend-core"] } },
      "/connection/import': additional properties 'excludeTeams' not allowed",
    ],
  ])("rejects a Sentry system with %s", (_case, connection, error) => {
    const res = helm({ systems: [{ ...sentrySystem, connection }] });
    expect(res.code).not.toBe(0);
    expect(res.stderr).toContain(error);
  });
});

describe("chart: sign-in providers", () => {
  const oidcProvider = {
    id: "keycloak",
    name: "Keycloak",
    type: "oidc",
    issuer: "https://idp.example.com/realms/main",
    clientId: "dopusk-web",
    clientSecretEnv: "DOPUSK_OIDC_CLIENT_SECRET",
  };
  const githubProvider = {
    id: "github",
    name: "GitHub",
    type: "github",
    clientId: "github-sign-in-client",
    clientSecretEnv: "DOPUSK_GITHUB_OAUTH_SECRET",
    system: "github",
    require: { org: "example", teams: ["example/core", "sre"] },
  };
  const auth = (providers: Values[]): Values => ({
    auth: {
      providers,
      sessionSecretEnv: "DOPUSK_AUTH_SECRET",
      identitySystem: "keycloak",
      sessionLifetime: "12h",
    },
  });

  it("renders OIDC and GitHub providers, keeps their values in the config and gives their secrets to the api only", () => {
    const github = {
      ...githubProvider,
      baseUrl: "https://github.example.com",
      scopes: ["read:org"],
    };
    const manifests = render(auth([oidcProvider, github]));
    const rendered = manifests.find((m) => m.kind === "ConfigMap" && m.metadata.name === "dopusk")
      ?.data?.["config.yaml"];
    if (!rendered) throw new Error("ConfigMap/dopusk has no config.yaml");
    const config = Bun.YAML.parse(rendered) as { auth: Values };

    expect(config.auth).toEqual({
      providers: [oidcProvider, github],
      sessionSecretEnv: "DOPUSK_AUTH_SECRET",
      identitySystem: "keycloak",
      sessionLifetime: "12h",
    });
    for (const provider of [oidcProvider, github]) {
      expect(envOf(manifests, "dopusk-api")).toContainEqual({
        name: provider.clientSecretEnv,
        valueFrom: {
          secretKeyRef: { name: "dopusk-api-secrets", key: provider.clientSecretEnv },
        },
      });
      expect(envOf(manifests, "dopusk-worker").map((env) => env.name)).not.toContain(
        provider.clientSecretEnv,
      );
    }
  });

  it("accepts a GitHub provider with an organization, with teams, or without a requirement", () => {
    for (const require of [{ org: "example" }, { teams: ["example/core"] }, undefined]) {
      const providers = [{ ...githubProvider, require, system: undefined }];
      expect(render(auth(providers)).length).toBeGreaterThan(0);
    }
  });

  it.each([
    [
      "an email trust other than never",
      { emailTrust: "claim" },
      "/auth/providers/0/emailTrust': value must be 'never'",
    ],
    ["an OIDC issuer", { issuer: "https://idp.example.com" }, "'issuer' not allowed"],
    // Helm lists the extra properties of a require in no fixed order.
    [
      "an OIDC claim requirement",
      { require: { claim: "groups", anyOf: ["staff"] } },
      "/auth/providers/0/require': additional properties 'anyOf', 'claim' not allowed",
      /\/auth\/providers\/0\/require': additional properties 'claim', 'anyOf' not allowed/,
    ],
    ["an empty requirement", { require: {} }, "minProperties: got 0, want 1"],
    [
      "a team slug without an organization",
      { require: { teams: ["sre"] } },
      "'sre' does not match pattern",
    ],
    ["an empty team list", { require: { teams: [] } }, "minItems: got 0, want 1"],
    [
      "a malformed team",
      { require: { org: "example", teams: ["Example Core"] } },
      "'Example Core' does not match pattern",
    ],
    [
      "an unknown key",
      { discoveryUrl: "https://github.example.com" },
      "additional properties 'discoveryUrl' not allowed",
    ],
    [
      "a missing client secret variable",
      { clientSecretEnv: undefined },
      "/auth/providers/0': missing property 'clientSecretEnv'",
    ],
  ] as const)("rejects a GitHub provider with %s", (_case, provider, ...errors) => {
    const res = helm(auth([{ ...githubProvider, ...provider }]));
    expect(res.code).not.toBe(0);
    expect(
      errors.some((error) =>
        typeof error === "string" ? res.stderr.includes(error) : error.test(res.stderr),
      ),
    ).toBe(true);
  });

  it.each([
    [
      "a GitHub address",
      { ...oidcProvider, baseUrl: "https://api.github.com" },
      "additional properties 'baseUrl' not allowed",
    ],
    [
      "a GitHub organization requirement",
      { ...oidcProvider, require: { org: "example" } },
      "/auth/providers/0/require': additional properties 'org' not allowed",
    ],
    [
      "no issuer",
      { ...oidcProvider, issuer: undefined },
      "/auth/providers/0': missing property 'issuer'",
    ],
  ])("rejects an OIDC provider with %s", (_case, provider, error) => {
    const res = helm(auth([provider]));
    expect(res.code).not.toBe(0);
    expect(res.stderr).toContain(error);
  });
});

describe("chart: panelSystems and mcp", () => {
  const panelSystems = {
    enabled: true,
    secretsDir: "/run/dopusk/panel-secrets",
    allowedHosts: ["gitlab.example.com", "*.example.com"],
  };
  const mcp = { allowedOrigins: ["https://agent.example.com"] };

  // A configuration the chart renders without either block, to put a candidate block into.
  const baseConfig = (): Values => Bun.YAML.parse(configYaml({})) as Values;
  const chartAccepts = (values: Values): boolean => helm(values).code === 0;
  const configAccepts = (values: Values): boolean => {
    try {
      loadConfig({}, { yaml: JSON.stringify({ ...baseConfig(), ...values }), profile: "none" });
      return true;
    } catch {
      return false;
    }
  };

  it("renders neither block by default", () => {
    const config = baseConfig();
    expect(config).not.toHaveProperty("panelSystems");
    expect(config).not.toHaveProperty("mcp");
  });

  it("renders both blocks into the configuration that api and worker load", () => {
    const config = loadConfig({}, { yaml: configYaml({ panelSystems, mcp }), profile: "none" });
    expect(config.panelSystems).toEqual(panelSystems);
    expect(config.mcp).toEqual(mcp);
  });

  it("requires a directory and a host once panelSystems is enabled", () => {
    for (const missing of ["secretsDir", "allowedHosts"]) {
      const values = {
        panelSystems: { ...panelSystems, [missing]: missing === "secretsDir" ? "" : [] },
      };
      expect(chartAccepts(values)).toBe(false);
      expect(configAccepts(values)).toBe(false);
    }
  });

  it("rejects a relative secretsDir and an unknown key", () => {
    expect(chartAccepts({ panelSystems: { ...panelSystems, secretsDir: "panel-secrets" } })).toBe(
      false,
    );
    expect(chartAccepts({ panelSystems: { ...panelSystems, extra: true } })).toBe(false);
    expect(chartAccepts({ mcp: { extra: true } })).toBe(false);
  });

  it.each([
    ["gitlab.example.com", true],
    ["*.example.com", true],
    ["Gitlab.Example.com.", true],
    ["https://gitlab.example.com", false],
    ["gitlab.example.com:8443", false],
    ["gitlab.example.com/path", false],
    ["intranet", false],
    ["*.com", false],
    ["198.51.100.10", false],
    ["gitlab.localhost", false],
    ["-gitlab.example.com", false],
  ])("judges the allowed host %p like the configuration (accepted: %p)", (host, accepted) => {
    const values = { panelSystems: { ...panelSystems, allowedHosts: [host] } };
    expect(chartAccepts(values)).toBe(accepted);
    expect(configAccepts(values)).toBe(accepted);
  });

  it.each([
    ["https://agent.example.com", true],
    ["https://agent.example.com:8443", true],
    ["http://localhost:8080", true],
    ["http://[::1]:3000", true],
    ["https://agent.example.com/", false],
    ["https://agent.example.com/mcp", false],
    ["https://agent.example.com:443", false],
    ["http://agent.example.com:80", false],
    ["https://AGENT.example.com", false],
    ["ftp://agent.example.com", false],
    ["agent.example.com", false],
  ])("judges the allowed origin %p like the configuration (accepted: %p)", (origin, accepted) => {
    const values = { mcp: { allowedOrigins: [origin] } };
    expect(chartAccepts(values)).toBe(accepted);
    expect(configAccepts(values)).toBe(accepted);
  });
});
