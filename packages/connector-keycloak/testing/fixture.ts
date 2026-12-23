import { join } from "node:path";
import {
  GenericContainer,
  type StartedNetwork,
  type StartedTestContainer,
  Wait,
} from "testcontainers";
import {
  KeycloakAdminClient,
  requestClientCredentialsToken,
  requestPasswordToken,
} from "./keycloak-http";
import { type SmtpConfig, setupKeycloakFixturePermissions } from "./setup-permissions";

const KEYCLOAK_IMAGE =
  "quay.io/keycloak/keycloak:26.8.4-1@sha256:2fb894a2f22d48cecaf538fa7c552e6cbd8958dbd4f39f5c2718fbdf37778b17";

export const FIXTURE_REALM = "dopusk-test";
export const FIXTURE_SERVICE_CLIENT_ID = "dopusk-connector";
const FIXTURE_SERVICE_CLIENT_SECRET = "test-dopusk-connector-secret";
const FIXTURE_SIGNIN_CLIENT_ID = "dopusk-web";
const FIXTURE_SIGNIN_CLIENT_SECRET = "test-dopusk-web-secret";
export const FIXTURE_PROTECTED_USERS = ["dopusk-admin", "break-glass"] as const;
const FIXTURE_UNPROTECTED_USERS = ["alice", "bob", "carol"] as const;
const FIXTURE_FORBIDDEN_REALM_ROLES = ["realm-admin-custom"] as const;

export interface StartKeycloakFixtureOptions {
  smtp?: SmtpConfig;
  startupTimeoutMs?: number;
  labels?: Record<string, string>;
  network?: StartedNetwork;
  networkAliases?: string[];
}

export interface KeycloakFixture {
  baseUrl: string;
  realm: string;
  serviceClient: {
    clientId: string;
    clientSecret: string;
    getToken: () => Promise<string>;
    api: KeycloakAdminClient;
  };
  signInClient: {
    clientId: string;
    clientSecret: string;
  };
  protectedUsers: readonly string[];
  unprotectedUsers: readonly string[];
  adminApi: KeycloakAdminClient;
  stop: () => Promise<void>;
}

export async function startKeycloakFixture(
  options: StartKeycloakFixtureOptions = {},
): Promise<KeycloakFixture> {
  const bootstrapUsername = "admin";
  const bootstrapPassword = "test-bootstrap-admin-password";
  const realmFixturePath = join(import.meta.dir, "realm-fixture.json");

  let builder = new GenericContainer(KEYCLOAK_IMAGE)
    .withCommand(["start-dev", "--import-realm"])
    .withEnvironment({
      KC_BOOTSTRAP_ADMIN_USERNAME: bootstrapUsername,
      KC_BOOTSTRAP_ADMIN_PASSWORD: bootstrapPassword,
      KC_HEALTH_ENABLED: "true",
    })
    .withCopyFilesToContainer([
      {
        source: realmFixturePath,
        target: "/opt/keycloak/data/import/realm-fixture.json",
      },
    ])
    .withExposedPorts(8080, 9000)
    .withWaitStrategy(Wait.forHttp("/health/ready", 9000).forStatusCode(200))
    .withStartupTimeout(options.startupTimeoutMs ?? 90_000);

  if (options.labels && Object.keys(options.labels).length > 0) {
    builder = builder.withLabels(options.labels);
  }
  if (options.network) {
    builder = builder.withNetwork(options.network);
  }
  if (options.networkAliases && options.networkAliases.length > 0) {
    builder = builder.withNetworkAliases(...options.networkAliases);
  }

  const container: StartedTestContainer = await builder.start();
  const baseUrl = `http://${container.getHost()}:${container.getMappedPort(8080)}`;

  const adminApi = new KeycloakAdminClient(baseUrl, FIXTURE_REALM, () =>
    requestPasswordToken({
      baseUrl,
      realm: "master",
      clientId: "admin-cli",
      username: bootstrapUsername,
      password: bootstrapPassword,
    }),
  );

  try {
    await setupKeycloakFixturePermissions(adminApi, {
      serviceClientId: FIXTURE_SERVICE_CLIENT_ID,
      protectedUsernames: FIXTURE_PROTECTED_USERS,
      forbiddenRealmRoleNames: FIXTURE_FORBIDDEN_REALM_ROLES,
      smtp: options.smtp,
    });
  } catch (error) {
    await container.stop();
    throw error;
  }

  const getServiceToken = () =>
    requestClientCredentialsToken({
      baseUrl,
      realm: FIXTURE_REALM,
      clientId: FIXTURE_SERVICE_CLIENT_ID,
      clientSecret: FIXTURE_SERVICE_CLIENT_SECRET,
    });

  const serviceApi = new KeycloakAdminClient(baseUrl, FIXTURE_REALM, getServiceToken);

  return {
    baseUrl,
    realm: FIXTURE_REALM,
    serviceClient: {
      clientId: FIXTURE_SERVICE_CLIENT_ID,
      clientSecret: FIXTURE_SERVICE_CLIENT_SECRET,
      getToken: getServiceToken,
      api: serviceApi,
    },
    signInClient: {
      clientId: FIXTURE_SIGNIN_CLIENT_ID,
      clientSecret: FIXTURE_SIGNIN_CLIENT_SECRET,
    },
    protectedUsers: FIXTURE_PROTECTED_USERS,
    unprotectedUsers: FIXTURE_UNPROTECTED_USERS,
    adminApi,
    stop: async () => {
      await container.stop();
    },
  };
}
