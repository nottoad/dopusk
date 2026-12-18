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
import {
  AppError,
  type Clock,
  getPanelSystem,
  type PanelSystemRecord,
  TaskError,
} from "@dopusk/core";
import type { DopuskDatabase } from "@dopusk/db";
import {
  createPanelSystemFetch,
  PanelSecretError,
  type PanelSecretFs,
  type PanelSecretStatus,
  panelSecretFs,
  resolvePanelSecretRef,
} from "./panel-secrets";

export interface ConnectorRegistryOptions {
  // Requests of panel systems go through this fetch: it refuses hosts outside the allowlist.
  readonly fetch?: typeof globalThis.fetch;
  readonly yandexMdbLockUrl?: string;
}

export function createDefaultConnectorRegistry(
  clock?: Clock,
  version?: string | null,
  options: ConnectorRegistryOptions = {},
): ConnectorRegistry {
  const request = options.fetch;
  const forClock = { ...(clock ? { now: () => clock.now().getTime() } : {}) };
  const forRequest = { ...(request ? { fetch: request } : {}) };
  return {
    [KEYCLOAK_CONNECTOR_TYPE]: (context: ConnectorContext) =>
      createKeycloakConnector(context, clock ? { clock } : undefined),
    [GITHUB_CONNECTOR_TYPE]: (context: ConnectorContext) =>
      createGitHubConnector(context, { ...forClock, ...forRequest }),
    [GITLAB_CONNECTOR_TYPE]: (context: ConnectorContext) =>
      createGitLabConnector(context, { ...forClock, ...forRequest }),
    [GOOGLE_WORKSPACE_CONNECTOR_TYPE]: (context: ConnectorContext) =>
      createGoogleWorkspaceConnector(context, { ...forClock, ...forRequest }),
    [KUBERNETES_CONNECTOR_TYPE]: createKubernetesConnector,
    [POSTGRES_CONNECTOR_TYPE]: (context: ConnectorContext) =>
      createPostgresConnector(context, {
        clock,
        yandexMdbLockUrl: options.yandexMdbLockUrl,
        clearPasswordPickup: async (client, accountId) => {
          await client.query(
            `DELETE FROM database_password_pickup
             WHERE order_id IN (SELECT id FROM database_password_order WHERE external_account_id = $1)`,
            [accountId],
          );
        },
      }),
    [SENTRY_CONNECTOR_TYPE]: (context: ConnectorContext) =>
      createSentryConnector(context, clock ? { now: () => clock.now().getTime() } : undefined),
    [HEADSCALE_CONNECTOR_TYPE]: (context: ConnectorContext) =>
      createHeadscaleConnector(context, { ...forClock, ...forRequest }),
    [SSH_CA_CONNECTOR_TYPE]: (context: ConnectorContext) =>
      createSshCaConnector(context, clock ?? systemClock),
    [TAILSCALE_CONNECTOR_TYPE]: (context: ConnectorContext) =>
      createTailscaleConnector(context, { ...forClock, ...forRequest }),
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

export interface PanelSystemConnector {
  readonly system: PanelSystemRecord;
  // By credential slot; the file contents stay in the worker.
  readonly secretStatus: Readonly<Record<string, PanelSecretStatus>>;
  // The contents of the files read, for masking them in a failure message; they go nowhere else.
  readonly secretValues: readonly string[];
  // null while a credential file is missing or cannot be read safely.
  readonly connector: Connector | null;
  // Addresses the connector asked for that the allowlist turned down.
  readonly refusedRequests: () => readonly string[];
}

export interface PanelSystemConnectorResolverDeps {
  readonly db: DopuskDatabase;
  readonly config: AppConfig;
  readonly clock?: Clock;
  readonly version?: string | null;
  readonly secretValues?: readonly string[];
  readonly io?: PanelSecretFs;
  // Replaced in tests; receives the fetch that guards the allowlist.
  readonly registry?: (options: ConnectorRegistryOptions) => ConnectorRegistry;
}

// Reads a panel system and its credential files for one job: nothing is cached, so a change or a
// disconnect in the panel reaches the next job.
export function createPanelSystemConnectorResolver(
  deps: PanelSystemConnectorResolverDeps,
): (systemId: string) => Promise<PanelSystemConnector> {
  const settings = deps.config.panelSystems;
  const secretsDir = settings?.enabled ? settings.secretsDir : undefined;
  const io = deps.io ?? panelSecretFs;

  return async (systemId) => {
    if (secretsDir === undefined) {
      throw new TaskError(
        "permanent",
        "Panel systems are disabled in the installation configuration",
        {
          code: "system_denied",
        },
      );
    }
    let system: PanelSystemRecord | undefined;
    try {
      system = await getPanelSystem(deps.db, Number(systemId));
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      throw new TaskError("permanent", error.message, { code: "unknown", cause: error });
    }
    if (!system) {
      throw new TaskError("permanent", `Panel system ${systemId} not found`, { code: "unknown" });
    }

    const secrets: Record<string, string> = {};
    const secretStatus: Record<string, PanelSecretStatus> = {};
    for (const [slot, name] of Object.entries(system.credentialRefs)) {
      try {
        secrets[slot] = await resolvePanelSecretRef(secretsDir, name, io);
        secretStatus[slot] = "found";
      } catch (error) {
        if (!(error instanceof PanelSecretError)) throw error;
        secretStatus[slot] = "missing";
      }
    }
    const refused: string[] = [];
    const resolved = {
      system,
      secretStatus,
      secretValues: Object.values(secrets),
      refusedRequests: () => [...refused],
    };
    const complete = Object.keys(secrets).length === Object.keys(system.credentialRefs).length;
    if (!complete) {
      return { ...resolved, connector: null };
    }
    const registry = (
      deps.registry ??
      ((options: ConnectorRegistryOptions) =>
        createDefaultConnectorRegistry(deps.clock, deps.version, options))
    )({
      fetch: createPanelSystemFetch(settings?.allowedHosts ?? [], (address) =>
        refused.push(address),
      ),
    });
    try {
      const connector = createConnector(registry, system.type, {
        connection:
          system.scope === null
            ? { ...system.connection }
            : { ...system.connection, scope: system.scope },
        secrets,
      });
      return { ...resolved, connector };
    } catch (error) {
      if (error instanceof Error) {
        error.message = redactSecrets(error.message, [
          ...(deps.secretValues ?? []),
          ...Object.values(secrets),
        ]);
      }
      throw error;
    }
  };
}
