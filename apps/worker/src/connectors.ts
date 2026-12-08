import { type AppConfig, redactSecrets, systemClock } from "@dopusk/config";
import { createGitHubConnector, GITHUB_CONNECTOR_TYPE } from "@dopusk/connector-github";
import { createGitLabConnector, GITLAB_CONNECTOR_TYPE } from "@dopusk/connector-gitlab";
import {
  createGoogleWorkspaceConnector,
  GOOGLE_WORKSPACE_CONNECTOR_TYPE,
} from "@dopusk/connector-google-workspace";
import { createKeycloakConnector, KEYCLOAK_CONNECTOR_TYPE } from "@dopusk/connector-keycloak";
import {
  type Connector,
  type ConnectorContext,
  type ConnectorRegistry,
  createConnector,
  UnknownConnectorTypeError,
} from "@dopusk/connector-kit";
import { createKubernetesConnector } from "@dopusk/connector-kubernetes";
import { KUBERNETES_CONNECTOR_TYPE } from "@dopusk/connector-kubernetes/schema";
import { createPostgresConnector, POSTGRES_CONNECTOR_TYPE } from "@dopusk/connector-postgres";
import { createSentryConnector, SENTRY_CONNECTOR_TYPE } from "@dopusk/connector-sentry";
import { createSshCaConnector, SSH_CA_CONNECTOR_TYPE } from "@dopusk/connector-ssh-ca";
import {
  createHeadscaleConnector,
  createTailscaleConnector,
  HEADSCALE_CONNECTOR_TYPE,
  TAILSCALE_CONNECTOR_TYPE,
} from "@dopusk/connector-tailscale";
import { createVpnConnector, VPN_CONNECTOR_TYPE } from "@dopusk/connector-vpn";
import type { Clock } from "@dopusk/core";

export function createDefaultConnectorRegistry(
  clock?: Clock,
  version?: string | null,
): ConnectorRegistry {
  return {
    [KEYCLOAK_CONNECTOR_TYPE]: (context: ConnectorContext) =>
      createKeycloakConnector(context, clock ? { clock } : undefined),
    [GITHUB_CONNECTOR_TYPE]: (context: ConnectorContext) =>
      createGitHubConnector(context, clock ? { now: () => clock.now().getTime() } : undefined),
    [GITLAB_CONNECTOR_TYPE]: (context: ConnectorContext) => createGitLabConnector(context),
    [GOOGLE_WORKSPACE_CONNECTOR_TYPE]: (context: ConnectorContext) =>
      createGoogleWorkspaceConnector(
        context,
        clock ? { now: () => clock.now().getTime() } : undefined,
      ),
    [KUBERNETES_CONNECTOR_TYPE]: createKubernetesConnector,
    [POSTGRES_CONNECTOR_TYPE]: (context: ConnectorContext) =>
      createPostgresConnector(context, clock ? { clock } : undefined),
    [SENTRY_CONNECTOR_TYPE]: (context: ConnectorContext) =>
      createSentryConnector(context, clock ? { now: () => clock.now().getTime() } : undefined),
    [HEADSCALE_CONNECTOR_TYPE]: (context: ConnectorContext) =>
      createHeadscaleConnector(context, clock ? { now: () => clock.now().getTime() } : undefined),
    [SSH_CA_CONNECTOR_TYPE]: (context: ConnectorContext) =>
      createSshCaConnector(context, clock ?? systemClock),
    [TAILSCALE_CONNECTOR_TYPE]: (context: ConnectorContext) =>
      createTailscaleConnector(context, clock ? { now: () => clock.now().getTime() } : undefined),
    [VPN_CONNECTOR_TYPE]: (context: ConnectorContext) => createVpnConnector(context, version),
  };
}

export function validateConfiguredConnectorTypes(
  config: AppConfig,
  registry: ConnectorRegistry,
): void {
  for (const system of config.systems) {
    if (!Object.hasOwn(registry, system.type)) {
      throw new UnknownConnectorTypeError(system.type);
    }
  }
}

export function createSystemConnectorResolver(
  config: AppConfig,
  registry: ConnectorRegistry,
  secretValues: readonly string[] = [],
): (systemCode: string) => Connector {
  const systemsByCode = new Map(config.systems.map((system) => [system.code, system]));
  const cache = new Map<string, Connector>();

  return (systemCode: string): Connector => {
    const cached = cache.get(systemCode);
    if (cached) {
      return cached;
    }

    const system = systemsByCode.get(systemCode);
    if (!system) {
      throw new Error(`System "${systemCode}" is not configured`);
    }

    const secrets = config.secrets.connectors[system.code] ?? {};
    try {
      const connector = createConnector(registry, system.type, {
        connection: system.connection,
        secrets,
      });
      cache.set(systemCode, connector);
      return connector;
    } catch (error) {
      if (error instanceof Error) {
        error.message = redactSecrets(error.message, secretValues);
      }
      throw error;
    }
  };
}
