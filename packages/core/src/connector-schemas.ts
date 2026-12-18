import { ConfigError, type ConfigIssue, redactSecrets, type SystemConfig } from "@dopusk/config";
import {
  createGitHubConnectorSchema,
  GITHUB_CONNECTOR_SCHEMA,
} from "@dopusk/connector-github/schema";
import {
  createGitLabConnectorSchema,
  GITLAB_CONNECTOR_SCHEMA,
} from "@dopusk/connector-gitlab/schema";
import { GOOGLE_WORKSPACE_CONNECTOR_SCHEMA } from "@dopusk/connector-google-workspace/schema";
import {
  createKeycloakConnectorSchema,
  KEYCLOAK_CONNECTOR_SCHEMA,
} from "@dopusk/connector-keycloak/schema";
import type { ConnectorSchema } from "@dopusk/connector-kit";
import {
  createKubernetesConnectorSchema,
  KUBERNETES_CONNECTOR_SCHEMA,
} from "@dopusk/connector-kubernetes/schema";
import {
  createPostgresConnectorSchema,
  POSTGRES_CONNECTOR_SCHEMA,
  type PostgresConnectionConfig,
  postgresConnectionSchema,
} from "@dopusk/connector-postgres/schema";
import {
  createSentryConnectorSchema,
  SENTRY_CONNECTOR_SCHEMA,
} from "@dopusk/connector-sentry/schema";
import {
  createSshCaConnectorSchema,
  SSH_CA_CONNECTOR_SCHEMA,
  SSH_CA_CONNECTOR_TYPE,
  type SshCaConnectionConfig,
  sshCaConnectionSchema,
} from "@dopusk/connector-ssh-ca/schema";
import {
  createHeadscaleConnectorSchema,
  createTailscaleConnectorSchema,
  HEADSCALE_CONNECTOR_SCHEMA,
  TAILSCALE_CONNECTOR_SCHEMA,
} from "@dopusk/connector-tailscale/schema";
import { createVpnConnectorSchema, VPN_CONNECTOR_SCHEMA } from "@dopusk/connector-vpn/schema";

interface SchemaRegistration {
  readonly schema: ConnectorSchema;
  readonly forConnection?: (connection: SystemConfig["connection"]) => ConnectorSchema;
}

const registrations = new Map<string, SchemaRegistration>([
  [
    KEYCLOAK_CONNECTOR_SCHEMA.type,
    { schema: KEYCLOAK_CONNECTOR_SCHEMA, forConnection: createKeycloakConnectorSchema },
  ],
  [
    GITHUB_CONNECTOR_SCHEMA.type,
    { schema: GITHUB_CONNECTOR_SCHEMA, forConnection: createGitHubConnectorSchema },
  ],
  [
    GITLAB_CONNECTOR_SCHEMA.type,
    { schema: GITLAB_CONNECTOR_SCHEMA, forConnection: createGitLabConnectorSchema },
  ],
  [GOOGLE_WORKSPACE_CONNECTOR_SCHEMA.type, { schema: GOOGLE_WORKSPACE_CONNECTOR_SCHEMA }],
  [
    KUBERNETES_CONNECTOR_SCHEMA.type,
    { schema: KUBERNETES_CONNECTOR_SCHEMA, forConnection: createKubernetesConnectorSchema },
  ],
  [
    POSTGRES_CONNECTOR_SCHEMA.type,
    { schema: POSTGRES_CONNECTOR_SCHEMA, forConnection: createPostgresConnectorSchema },
  ],
  [
    SENTRY_CONNECTOR_SCHEMA.type,
    { schema: SENTRY_CONNECTOR_SCHEMA, forConnection: createSentryConnectorSchema },
  ],
  [
    SSH_CA_CONNECTOR_SCHEMA.type,
    { schema: SSH_CA_CONNECTOR_SCHEMA, forConnection: createSshCaConnectorSchema },
  ],
  [
    TAILSCALE_CONNECTOR_SCHEMA.type,
    { schema: TAILSCALE_CONNECTOR_SCHEMA, forConnection: createTailscaleConnectorSchema },
  ],
  [
    HEADSCALE_CONNECTOR_SCHEMA.type,
    { schema: HEADSCALE_CONNECTOR_SCHEMA, forConnection: createHeadscaleConnectorSchema },
  ],
  [
    VPN_CONNECTOR_SCHEMA.type,
    { schema: VPN_CONNECTOR_SCHEMA, forConnection: createVpnConnectorSchema },
  ],
]);

export function getConnectorSchema(
  type: string,
  connection?: SystemConfig["connection"],
): ConnectorSchema | undefined {
  const registration = registrations.get(type);
  if (connection !== undefined && registration?.forConnection) {
    return registration.forConnection(connection);
  }
  return registration?.schema;
}

export function findSystemConnection(
  systems: readonly SystemConfig[] | undefined,
  code: string,
  type: string,
): SystemConfig["connection"] | undefined {
  return systems?.find((system) => system.code === code && system.type === type)?.connection;
}

function registerSshCaTrustedKeys(
  config: SshCaConnectionConfig,
  systemIndex: number,
  zonesByKey: Map<string, number>,
  issues: ConfigIssue[],
): void {
  const keys = [
    { key: config.caPublicKey, field: "caPublicKey" },
    ...config.additionalTrustedKeys.map((key, index) => ({
      key,
      field: `additionalTrustedKeys.${index}`,
    })),
  ];
  for (const { key, field } of keys) {
    const zone = zonesByKey.get(key);
    if (zone === undefined) {
      zonesByKey.set(key, systemIndex);
    } else if (zone !== systemIndex) {
      issues.push({
        path: `systems.${systemIndex}.connection.${field}`,
        message: `SSH CA key is also trusted by systems.${zone}`,
      });
    }
  }
}

export function validateConfiguredConnections(
  systems: readonly SystemConfig[],
  secretValues: readonly string[],
): void {
  const issues: ConfigIssue[] = [];
  const sshCaZonesByKey = new Map<string, number>();
  const yandexSystems: { index: number; connection: PostgresConnectionConfig }[] = [];
  for (const [index, system] of systems.entries()) {
    const sshCa = system.type === SSH_CA_CONNECTOR_TYPE;
    const sshConnection = sshCa ? sshCaConnectionSchema.safeParse(system.connection) : undefined;
    const parsed =
      sshConnection ??
      getConnectorSchema(system.type)?.connectionSchema?.safeParse(system.connection);
    if (parsed && !parsed.success) {
      for (const issue of parsed.error.issues) {
        issues.push({
          path: ["systems", index, "connection", ...issue.path].map(String).join("."),
          message: redactSecrets(issue.message, secretValues),
        });
      }
    }
    if (sshCa && system.reconcileCeiling !== "off") {
      issues.push({
        path: `systems.${index}.reconcileCeiling`,
        message: 'SSH CA requires reconcileCeiling "off"',
      });
    }
    if (sshConnection?.success) {
      registerSshCaTrustedKeys(sshConnection.data, index, sshCaZonesByKey, issues);
    }
    if (system.type === POSTGRES_CONNECTOR_SCHEMA.type) {
      const postgres = postgresConnectionSchema.safeParse(system.connection);
      if (postgres.success && postgres.data.auth?.provider === "yandex_mdb") {
        yandexSystems.push({ index, connection: postgres.data });
        if (postgres.data.auth.method === "password" && postgres.data.accounts !== "jit") {
          issues.push({
            path: `systems.${index}.connection.accounts`,
            message: "Password authentication requires JIT accounts",
          });
        }
      }
    }
  }
  for (const [position, first] of yandexSystems.entries()) {
    const auth = first.connection.auth;
    if (auth?.provider !== "yandex_mdb") continue;
    for (const second of yandexSystems.slice(position + 1)) {
      const other = second.connection.auth;
      if (other?.provider !== "yandex_mdb" || auth.clusterId !== other.clusterId) continue;
      if (auth.method !== "password" && other.method !== "password") continue;
      if (auth.method === "password" && other.method === "password") {
        issues.push({
          path: `systems.${second.index}.connection.auth`,
          message: "Only one password system is allowed per Yandex MDB cluster",
        });
      }
      const firstRoles = new Set(first.connection.roles);
      const secondRoles = new Set(second.connection.roles);
      if (
        second.connection.roles.some((role) => firstRoles.has(role)) ||
        second.connection.accountRoles.some((role) => firstRoles.has(role)) ||
        first.connection.accountRoles.some((role) => secondRoles.has(role))
      ) {
        issues.push({
          path: `systems.${second.index}.connection.roles`,
          message: "Yandex MDB system roles overlap",
        });
      }
    }
  }
  // TEMP(the password cannot be delivered yet, #633, remove when the web dialog lands)
  if (issues.length === 0) {
    for (const { index, connection } of yandexSystems) {
      if (connection.auth?.provider === "yandex_mdb" && connection.auth.method === "password") {
        issues.push({
          path: `systems.${index}.connection.auth.method`,
          message:
            "Password authentication is not available until password delivery is implemented",
        });
      }
    }
  }
  if (issues.length > 0) {
    const summary = issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ");
    throw new ConfigError(redactSecrets(`Invalid configuration: ${summary}`, secretValues), issues);
  }
}
