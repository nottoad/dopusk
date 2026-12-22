import { type ClockLike, redactSecrets, systemClock } from "@dopusk/config";
import {
  type AccountResult,
  type ConnectionCheck,
  type ConnectionCheckPermission,
  type ConnectionCheckWarning,
  type Connector,
  type ConnectorAccount,
  type ConnectorContext,
  ConnectorError,
  type ConnectorPerson,
  ConnectorSecretRejectedError,
  type ExternalMember,
  type ExternalObject,
  type ExternalRef,
  type FederatedUserResult,
  type MutationResult,
} from "@dopusk/connector-kit";
import { Client, escapeIdentifier, Pool, type PoolClient, type PoolConfig } from "pg";
import { z } from "zod";
import {
  type AccountMembership,
  findWritableRoles,
  MANAGED_ROLE_COMMENT,
  PRIVILEGED_ROLE_SET,
  type Role,
  readAccountMemberships,
  readMembers,
  readObjects,
  readRoles,
  readServer,
  type Server,
} from "./catalog";
import { generatePassword } from "./password";
import {
  createRdsIamTokenProvider,
  MissingAwsIamCredentialsError,
  type RdsIamTokenProvider,
} from "./rds-iam";
import {
  createPostgresConnectorSchema,
  IAM_SUBJECT_ID_PATTERN,
  type PostgresConnectionConfig,
  parseRdsEndpoint,
  postgresConnectionSchema,
  postgresRoleName,
  yandexMdbPasswordUserName,
} from "./schema";
import {
  createYandexFederationClient,
  type YandexFederatedUser,
  YandexFederatedUserAlreadyExistsError,
  type YandexFederationClient,
} from "./yandex-federation";
import {
  createYandexIamTokenProvider,
  createYandexMdbClient,
  InvalidYandexMdbCredentialsError,
  type YandexFetch,
  type YandexMdbClient,
  type YandexMdbOperation,
  YandexMdbOperationNotFoundError,
  type YandexMdbUser,
  YandexMdbUserAlreadyExistsError,
} from "./yandex-mdb";

const YANDEX_MDB_LOCK_TIMEOUT_MS = 150_000;

const RETRYABLE_CODES = new Set([
  "53300",
  "57P01",
  "57P02",
  "57P03",
  "40001",
  "40P01",
  "55P03",
  "57014",
  "ECONNREFUSED",
  "ECONNRESET",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ETIMEDOUT",
  "EPIPE",
]);

const RETRYABLE_DRIVER_MESSAGES = new Set([
  "timeout exceeded when trying to connect",
  "Connection terminated due to connection timeout",
  "Connection terminated unexpectedly",
  "Connection terminated",
  "Query read timeout",
  "timeout expired",
  "Client has encountered a connection error and is not queryable",
  "Client was closed and is not queryable",
]);

const ACCOUNT_LOCK_KEY = "hashtextextended('dopusk:postgres:' || $1, 0)";
// An IAM user name keeps its exact case.
const yandexUserName = z.string().regex(IAM_SUBJECT_ID_PATTERN);

type MissingReason = "role_missing" | "account_missing";

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

function isRetryableDriverError(error: unknown): boolean {
  return (
    !errorCode(error) && error instanceof Error && RETRYABLE_DRIVER_MESSAGES.has(error.message)
  );
}

function postgresError(
  error: unknown,
  missing: MissingReason,
  scrub: (text: string) => string,
  tokenProvider?: RdsIamTokenProvider,
  yandexMdbClient?: YandexMdbClient,
): ConnectorError {
  if (error instanceof MissingAwsIamCredentialsError) return error;
  if (error instanceof InvalidYandexMdbCredentialsError) return error;
  if (error instanceof ConnectorSecretRejectedError) {
    return new ConnectorSecretRejectedError(scrub(error.message));
  }
  if (error instanceof ConnectorError) {
    return new ConnectorError(
      error.kind,
      error.reason,
      scrub(error.message),
      error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : undefined,
    );
  }
  const code = errorCode(error);
  if (code === "28P01" || code === "28000") {
    tokenProvider?.invalidate();
    yandexMdbClient?.invalidateIamToken();
    return new ConnectorSecretRejectedError(
      `PostgreSQL rejected the connection credentials (${code})`,
    );
  }
  if (
    (code && (/^08[A-Z0-9]{3}$/.test(code) || RETRYABLE_CODES.has(code))) ||
    isRetryableDriverError(error)
  ) {
    return new ConnectorError(
      "retryable",
      "system_unavailable",
      "PostgreSQL is unavailable or the operation timed out",
    );
  }
  if (code === "42501") {
    return new ConnectorError(
      "permanent",
      "system_denied",
      "PostgreSQL denied the operation (42501)",
    );
  }
  if (code === "42704") {
    return new ConnectorError("permanent", missing, "PostgreSQL role does not exist (42704)");
  }
  const detail = code && /^[0-9][0-9A-Z]{4}$/.test(code) ? ` (${code})` : "";
  return new ConnectorError(
    "permanent",
    "unknown",
    scrub(`PostgreSQL connection or operation failed${detail}`),
  );
}

const DEFAULT_POSTGRES_PORT = 5432;

function parsePostgresUrl(connectionString: string | undefined): URL {
  try {
    const url = new URL(connectionString ?? "");
    if (
      !["postgres:", "postgresql:"].includes(url.protocol) ||
      !url.hostname ||
      !url.username ||
      url.pathname.length <= 1
    ) {
      throw new Error();
    }
    return url;
  } catch {
    throw new ConnectorError(
      "permanent",
      "unknown",
      "Invalid PostgreSQL connection URL in secrets.urlEnv",
    );
  }
}

function collectStaticSecrets(
  secrets: Readonly<Record<string, string>>,
  url: URL,
): readonly string[] {
  const values = new Set<string>();
  for (const val of Object.values(secrets)) {
    if (val.trim() !== "") values.add(val);
  }
  if (url.password) {
    values.add(url.password);
    try {
      values.add(decodeURIComponent(url.password));
    } catch {
      // Ignore malformed percent sequences when collecting extra redaction candidates.
    }
  }
  return [...values].sort((a, b) => b.length - a.length);
}

function buildDynamicPasswordPoolConfig(
  connectionString: string | undefined,
  url: URL,
  sharedPoolOptions: PoolConfig,
  password: () => Promise<string>,
): {
  readonly poolConfig: PoolConfig;
  readonly parsedClient: Client;
  readonly defaultPort: number;
  readonly username: string;
} {
  let parsedClient: Client;
  try {
    parsedClient = new Client({ connectionString });
  } catch {
    throw new ConnectorError(
      "permanent",
      "unknown",
      "Invalid PostgreSQL connection URL in secrets.urlEnv",
    );
  }
  const defaultPort =
    Number.isInteger(parsedClient.port) && parsedClient.port > 0
      ? parsedClient.port
      : DEFAULT_POSTGRES_PORT;
  const username = parsedClient.user || decodeURIComponent(url.username);
  const applicationName = url.searchParams.get("application_name") ?? undefined;
  const pgOptions = url.searchParams.get("options") ?? undefined;
  const clientEncoding = url.searchParams.get("client_encoding") ?? undefined;
  const sslNegotiationParam = url.searchParams.get("sslnegotiation");
  const sslnegotiation =
    sslNegotiationParam === "postgres" || sslNegotiationParam === "direct"
      ? sslNegotiationParam
      : undefined;

  // Pass parsed connection parameters without `connectionString` so `pg` keeps the async `password` callback.
  const poolConfig: PoolConfig = {
    ...sharedPoolOptions,
    host: parsedClient.host,
    port: defaultPort,
    user: username,
    database: parsedClient.database,
    ssl: parsedClient.ssl,
    ...(sslnegotiation ? { sslnegotiation } : {}),
    ...(applicationName ? { application_name: applicationName } : {}),
    ...(pgOptions ? { options: pgOptions } : {}),
    ...(clientEncoding ? { client_encoding: clientEncoding } : {}),
    password,
  };
  return { poolConfig, parsedClient, defaultPort, username };
}

function createPool(
  config: PostgresConnectionConfig,
  secrets: Readonly<Record<string, string>>,
  clock: ClockLike,
  options?: PostgresConnectorOptions,
): {
  readonly pool: Pool;
  readonly tokenProvider?: RdsIamTokenProvider;
  readonly yandexMdbClient?: YandexMdbClient;
  readonly yandexFederationClient?: YandexFederationClient;
  readonly usesYandexIamSqlPassword: boolean;
  readonly databaseName: string;
  readonly staticSecrets: readonly string[];
} {
  const connectionString = secrets.urlEnv;
  const url = parsePostgresUrl(connectionString);
  const databaseName = decodeURIComponent(url.pathname.slice(1));
  const staticSecrets = collectStaticSecrets(secrets, url);

  const sharedPoolOptions: PoolConfig = {
    max: 2,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 5_000,
    allowExitOnIdle: true,
    onConnect: async (client) => {
      await client.query(
        "SET search_path = pg_catalog; SET lock_timeout = '5s'; SET statement_timeout = '30s'",
      );
    },
  };

  let tokenProvider: RdsIamTokenProvider | undefined;
  let yandexMdbClient: YandexMdbClient | undefined;
  let yandexFederationClient: YandexFederationClient | undefined;
  let usesYandexIamSqlPassword = false;
  let pool: Pool;

  if (config.auth?.provider === "aws_rds_iam") {
    let parsedClient: Client;
    try {
      parsedClient = new Client({ connectionString });
    } catch {
      throw new ConnectorError(
        "permanent",
        "unknown",
        "Invalid PostgreSQL connection URL in secrets.urlEnv",
      );
    }
    const endpoint = config.auth.endpoint ? parseRdsEndpoint(config.auth.endpoint) : null;
    const defaultPort =
      Number.isInteger(parsedClient.port) && parsedClient.port > 0
        ? parsedClient.port
        : DEFAULT_POSTGRES_PORT;
    const tokenHost = endpoint ? endpoint.hostname : url.hostname.toLowerCase();
    const tokenPort = endpoint ? (endpoint.port ?? DEFAULT_POSTGRES_PORT) : defaultPort;
    const username = parsedClient.user || decodeURIComponent(url.username);

    tokenProvider = createRdsIamTokenProvider({
      hostname: tokenHost,
      port: tokenPort,
      region: config.auth.region,
      username,
      accessKeyId: secrets.awsAccessKeyIdEnv,
      secretAccessKey: secrets.awsSecretAccessKeyEnv,
      sessionToken: secrets.awsSessionTokenEnv,
      clock,
    });

    const provider = tokenProvider;
    const { poolConfig } = buildDynamicPasswordPoolConfig(
      connectionString,
      url,
      sharedPoolOptions,
      () => provider.getToken(),
    );
    pool = new Pool(poolConfig);
  } else if (config.auth?.provider === "yandex_mdb") {
    const yandexTokenProvider = createYandexIamTokenProvider({
      saKeyJson: secrets.yandexSaKeyJsonEnv,
      iamEndpoint: config.auth.iamEndpoint,
      clock,
      fetch: options?.fetch,
      requestTimeoutMs: options?.yandexMdb?.requestTimeoutMs,
    });
    yandexMdbClient = createYandexMdbClient({
      clusterId: config.auth.clusterId,
      connLimit: config.auth.connLimit,
      mdbEndpoint: config.auth.mdbEndpoint,
      operationEndpoint: config.auth.operationEndpoint,
      clock,
      fetch: options?.fetch,
      ...options?.yandexMdb,
      tokenProvider: yandexTokenProvider,
    });
    if (config.auth.federationId) {
      yandexFederationClient = createYandexFederationClient({
        federationId: config.auth.federationId,
        organizationEndpoint: config.auth.organizationEndpoint,
        operationEndpoint: config.auth.operationEndpoint,
        tokenProvider: yandexTokenProvider,
        clock,
        fetch: options?.fetch,
        ...options?.yandexMdb,
      });
    }

    if (url.password === "") {
      usesYandexIamSqlPassword = true;
      const client = yandexMdbClient;
      const { poolConfig } = buildDynamicPasswordPoolConfig(
        connectionString,
        url,
        sharedPoolOptions,
        () => client.getIamToken(),
      );
      pool = new Pool(poolConfig);
    } else {
      pool = new Pool({
        ...sharedPoolOptions,
        connectionString,
      });
    }
  } else {
    pool = new Pool({
      ...sharedPoolOptions,
      connectionString,
    });
  }

  // The pool removes failed idle clients. Operations report errors through the connector contract.
  pool.on("error", () => {});
  return {
    pool,
    tokenProvider,
    yandexMdbClient,
    yandexFederationClient,
    usesYandexIamSqlPassword,
    databaseName,
    staticSecrets,
  };
}

function requireSupportedServer(server: Server): void {
  if (!server.supported || !server.canCreateRoles || server.yandexManaged) {
    throw new ConnectorError(
      "permanent",
      "system_denied",
      "PostgreSQL target must be version 16 or newer, support SQL role management, and use a dedicated non-superuser role with CREATEROLE",
    );
  }
}

function requireSupportedYandexServer(server: Server): void {
  if (!server.supported) {
    throw new ConnectorError(
      "permanent",
      "system_denied",
      "PostgreSQL target must be version 16 or newer",
    );
  }
}

function unsafeGroup(role: Role): boolean {
  return role.canLogin || role.privileged || role.tokenAccount || role.managed;
}

function isPrivilegedMdbUser(user: YandexMdbUser | null | undefined): boolean {
  return user ? user.grants.some((grant) => PRIVILEGED_ROLE_SET.has(grant)) : false;
}

function requireIamUser(user: YandexMdbUser): void {
  if (user.authMethod !== "AUTH_METHOD_IAM") {
    throw new ConnectorError(
      "permanent",
      "yandex_mdb_iam_subject_conflict",
      "Yandex Managed PostgreSQL user of this name does not use IAM authentication",
    );
  }
}

function requireAssignableGroup(role: Role | undefined, allowConnectorAccess = false): void {
  if (!role) {
    throw new ConnectorError("permanent", "role_missing", "PostgreSQL group role does not exist");
  }
  if (
    unsafeGroup(role) ||
    !role.canAdminister ||
    (!allowConnectorAccess && role.connectorHasAccess)
  ) {
    throw new ConnectorError(
      "permanent",
      "system_denied",
      "PostgreSQL group role is unsafe or cannot be administered",
    );
  }
}

function requireAssignableYandexGroup(role: Role | undefined): void {
  if (!role) {
    throw new ConnectorError("permanent", "role_missing", "PostgreSQL group role does not exist");
  }
  if (unsafeGroup(role) || role.connectorHasAccess) {
    throw new ConnectorError(
      "permanent",
      "system_denied",
      "PostgreSQL group role is unsafe or accessible to the connector",
    );
  }
}

async function grantMembership(
  client: PoolClient,
  roles: readonly string[],
  name: string,
): Promise<void> {
  await client.query(
    `GRANT ${roles.map(escapeIdentifier).join(", ")} TO ${escapeIdentifier(name)} WITH INHERIT TRUE, SET FALSE GRANTED BY CURRENT_USER`,
  );
}

async function endAccountSessions(client: PoolClient, name: string): Promise<void> {
  const { rows } = await client.query<{ terminated: boolean }>(
    `SELECT pg_terminate_backend(pid, 5000) AS terminated
     FROM pg_stat_activity
     WHERE usename = $1`,
    [name],
  );
  if (rows.some(({ terminated }) => !terminated)) {
    throw new ConnectorError(
      "retryable",
      "system_unavailable",
      "PostgreSQL account still has active sessions",
    );
  }
}

async function withAccountLock<T>(
  client: PoolClient,
  name: string,
  action: () => Promise<T>,
  afterCommit?: (result: T) => Promise<void>,
): Promise<T> {
  // Hold a session lock across COMMIT when concurrent grants must wait for session termination.
  if (afterCommit) await client.query(`SELECT pg_advisory_lock(${ACCOUNT_LOCK_KEY})`, [name]);
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    let result: T;
    try {
      if (!afterCommit)
        await client.query(`SELECT pg_advisory_xact_lock(${ACCOUNT_LOCK_KEY})`, [name]);
      result = await action();
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
    await afterCommit?.(result);
    return result;
  } finally {
    if (afterCommit) await client.query(`SELECT pg_advisory_unlock(${ACCOUNT_LOCK_KEY})`, [name]);
  }
}

interface Revocation {
  result: MutationResult["result"];
  endSessions?: true;
  error?: ConnectorError;
}

function outsideMembershipError(memberships: readonly AccountMembership[]): ConnectorError {
  const detail = memberships.map(({ grantor, group }) => `${grantor} (${group})`).join(", ");
  return new ConnectorError(
    "permanent",
    "system_denied",
    `PostgreSQL membership granted outside dopusk by ${detail}`,
  );
}

export interface PostgresConnectorOptions {
  readonly clock?: ClockLike;
  readonly fetch?: YandexFetch;
  readonly yandexMdbLockUrl?: string;
  readonly yandexMdbLockTimeoutMs?: number;
  readonly clearPasswordPickup?: (client: Client, accountId: string) => Promise<void>;
  readonly yandexMdb?: {
    readonly pollIntervalMs?: number;
    readonly maxPollAttempts?: number;
    readonly operationTimeoutMs?: number;
    readonly requestTimeoutMs?: number;
    readonly sleep?: (ms: number) => Promise<void>;
  };
}

export interface PasswordAccountCreation {
  readonly systemId: string;
  readonly personId: string;
  readonly name: string;
  readonly claimKey: string;
}

export interface PasswordAccountCreationResult {
  readonly claimKey: string;
  readonly roleOid: number;
}

interface PasswordState {
  readonly external_account_id: string;
  readonly role_oid: string | null;
  readonly access_period: string;
  readonly deferred_entitlement_ids: readonly string[];
  readonly write_key: string | null;
  readonly operation_id: string | null;
  readonly write_kind: string | null;
  readonly write_login: boolean | null;
  readonly write_outcome: string | null;
  readonly sessions_ended: boolean;
  readonly end_requested: boolean;
  readonly end_role: string | null;
}

export interface PasswordAccountConnector extends Connector {
  ensurePasswordAccount(input: PasswordAccountCreation): Promise<PasswordAccountCreationResult>;
}

export interface PasswordRecoveryQueryClient {
  query(
    text: string,
    values?: readonly unknown[],
  ): Promise<{ readonly rows: readonly Record<string, unknown>[] }>;
}

export interface PasswordRecoveryConnector extends Connector {
  recoverPasswordEnd(
    account: ConnectorAccount,
    ref: ExternalRef,
    shouldRecover?: (client: PasswordRecoveryQueryClient) => Promise<boolean>,
  ): Promise<MutationResult>;
}

export interface PasswordIssuanceConnector extends PasswordAccountConnector {
  issuePassword(input: {
    account: ConnectorAccount;
    beforeWrite: () => Promise<
      | "grant_not_active"
      | "yandex_mdb_auth_method_mismatch"
      | "mail_not_configured"
      | "email_missing"
      | undefined
    >;
    onPasswordGenerated: (password: string) => void;
  }): Promise<
    | { password: string; writeKey: string }
    | {
        refused:
          | "grant_not_active"
          | "yandex_mdb_auth_method_mismatch"
          | "mail_not_configured"
          | "email_missing";
      }
  >;
}

export function isPasswordAccountConnector(
  connector: Connector,
): connector is PasswordAccountConnector {
  return (
    "ensurePasswordAccount" in connector && typeof connector.ensurePasswordAccount === "function"
  );
}

export function isPasswordIssuanceConnector(
  connector: Connector,
): connector is PasswordIssuanceConnector {
  return (
    isPasswordAccountConnector(connector) &&
    "issuePassword" in connector &&
    typeof connector.issuePassword === "function"
  );
}

export function isPasswordRecoveryConnector(
  connector: Connector,
): connector is PasswordRecoveryConnector {
  return "recoverPasswordEnd" in connector && typeof connector.recoverPasswordEnd === "function";
}

class PostgresConnector implements Connector {
  private readonly config: PostgresConnectionConfig;
  private readonly clock: ClockLike;
  private readonly pool: Pool;
  private readonly tokenProvider?: RdsIamTokenProvider;
  private readonly yandexMdbClient?: YandexMdbClient;
  private readonly yandexFederationClient?: YandexFederationClient;
  private readonly yandexMdbLock?: {
    connectionString: string;
    clusterId: string;
    timeoutMs: number;
  };
  private readonly usesYandexIamSqlPassword: boolean;
  private readonly mdbPermissions: YandexMdbUser["permissions"];
  private readonly staticSecrets: readonly string[];
  private readonly groups: ReadonlySet<string>;
  private readonly accountRoles: readonly string[];
  private readonly clearPasswordPickup?: PostgresConnectorOptions["clearPasswordPickup"];
  private readonly protectedAccounts: ReadonlySet<string>;
  private readonly schema;
  readonly enableAccount?: (account: ConnectorAccount) => Promise<MutationResult>;

  constructor(
    config: PostgresConnectionConfig,
    context: ConnectorContext,
    clock: ClockLike,
    options?: PostgresConnectorOptions,
  ) {
    this.config = config;
    this.clock = clock;
    this.clearPasswordPickup = options?.clearPasswordPickup;
    if (config.auth?.provider === "yandex_mdb") {
      if (!options?.yandexMdbLockUrl) {
        throw new ConnectorError(
          "permanent",
          "system_unavailable",
          "Yandex Managed PostgreSQL requires the dopusk database URL for account locks",
        );
      }
      this.yandexMdbLock = {
        connectionString: options.yandexMdbLockUrl,
        clusterId: config.auth.clusterId,
        timeoutMs: options.yandexMdbLockTimeoutMs ?? YANDEX_MDB_LOCK_TIMEOUT_MS,
      };
    }
    const {
      pool,
      tokenProvider,
      yandexMdbClient,
      yandexFederationClient,
      usesYandexIamSqlPassword,
      databaseName,
      staticSecrets,
    } = createPool(config, context.secrets, clock, options);
    this.pool = pool;
    this.tokenProvider = tokenProvider;
    this.yandexMdbClient = yandexMdbClient;
    this.yandexFederationClient = yandexFederationClient;
    this.usesYandexIamSqlPassword = usesYandexIamSqlPassword;
    this.mdbPermissions =
      config.auth?.provider === "yandex_mdb"
        ? (config.auth.databases ?? [databaseName]).map((name) => ({ databaseName: name }))
        : [];
    this.staticSecrets = staticSecrets;
    this.groups = new Set(config.roles);
    this.accountRoles = [...new Set(config.accountRoles)];
    this.protectedAccounts = new Set(config.protectedAccounts.map((name) => name.toLowerCase()));
    this.schema = createPostgresConnectorSchema(context.connection);
    if (this.yandexMdbClient && config.accounts === "personal") {
      this.enableAccount = (account: ConnectorAccount) => this.enableAccountYandexMdb(account);
    }
  }

  private scrub(text: string): string {
    const dynamicSecrets = [
      ...(this.tokenProvider?.scrubbedSecrets() ?? []),
      ...(this.yandexMdbClient?.scrubbedSecrets() ?? []),
    ];
    if (dynamicSecrets.length === 0) {
      return redactSecrets(text, this.staticSecrets);
    }
    const all = [...new Set([...this.staticSecrets, ...dynamicSecrets])].sort(
      (a, b) => b.length - a.length,
    );
    return redactSecrets(text, all);
  }

  describe() {
    return this.schema;
  }

  private async withClient<T>(
    action: (client: PoolClient) => Promise<T>,
    missing: MissingReason = "role_missing",
  ): Promise<T> {
    let client: PoolClient | undefined;
    let failed = false;
    try {
      await this.tokenProvider?.getToken();
      if (this.usesYandexIamSqlPassword) {
        await this.yandexMdbClient?.getIamToken();
      }
      client = await this.pool.connect();
      return await action(client);
    } catch (error) {
      failed = true;
      throw postgresError(
        error,
        missing,
        (text) => this.scrub(text),
        this.tokenProvider,
        this.yandexMdbClient,
      );
    } finally {
      client?.release(failed);
    }
  }

  private async withYandexMdbAccountLock<T>(
    name: string,
    action: (
      client: PoolClient,
      requireLock: () => void,
      lockClient: Client,
      abandonLock: () => void,
    ) => Promise<T>,
    missing: MissingReason = "role_missing",
  ): Promise<T> {
    if (!this.yandexMdbLock) {
      throw new Error("Yandex Managed PostgreSQL account lock is required");
    }

    const { connectionString, clusterId, timeoutMs } = this.yandexMdbLock;
    const key = `dopusk:yandex_mdb:${clusterId}:${name}`;
    // The job can already hold a connection from the application's pool.
    const lockClient = new Client({
      connectionString,
      connectionTimeoutMillis: 5_000,
      keepAlive: true,
      query_timeout: timeoutMs + 5_000,
    });
    let lost = false;
    let closePromise: Promise<void> | undefined;
    const closeLockClient = () => {
      closePromise ??= lockClient.end().catch(() => {});
      return closePromise;
    };
    const markLost = () => {
      lost = true;
    };
    const abandonLock = () => {
      markLost();
      void closeLockClient();
    };
    lockClient.on("error", markLost);
    lockClient.on("end", markLost);
    const unavailable = (): never => {
      throw new ConnectorError(
        "retryable",
        "system_unavailable",
        "Yandex Managed PostgreSQL account lock is unavailable",
      );
    };
    const requireLock = () => {
      if (lost) unavailable();
    };

    try {
      await lockClient.connect().catch(unavailable);
      await lockClient
        .query("SELECT set_config('lock_timeout', $1, false)", [`${timeoutMs}ms`])
        .catch(unavailable);
      await lockClient
        .query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [key])
        .catch(unavailable);
      const result = await this.withClient((client) => {
        requireLock();
        return action(client, requireLock, lockClient, abandonLock);
      }, missing);
      requireLock();
      const { rows } = await lockClient
        .query<{ unlocked: boolean }>(
          "SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS unlocked",
          [key],
        )
        .catch(unavailable);
      if (!rows[0]?.unlocked) unavailable();
      return result;
    } finally {
      await closeLockClient();
    }
  }

  private async passwordState(
    lockClient: Client,
    name: string,
  ): Promise<PasswordState | undefined> {
    if (this.config.auth?.provider !== "yandex_mdb") return undefined;
    const result = await lockClient.query<PasswordState>(
      `SELECT external_account_id, role_oid, access_period, deferred_entitlement_ids, write_key, operation_id, write_kind, write_login, write_outcome, sessions_ended, end_requested, end_role
         FROM yandex_mdb_password_state WHERE cluster_id = $1 AND name = $2`,
      [this.config.auth.clusterId, name],
    );
    return result.rows[0];
  }

  private async hasPasswordInstance(
    client: PoolClient,
    name: string,
    state: PasswordState | undefined,
  ): Promise<boolean> {
    if (!state?.role_oid) return false;
    const result = await client.query<{ oid: string }>(
      "SELECT oid::bigint AS oid FROM pg_roles WHERE rolname = $1",
      [name],
    );
    return result.rows[0]?.oid === state.role_oid;
  }

  private async recordPasswordOperation(
    lockClient: Client,
    accountId: string,
    key: string,
    operation: YandexMdbOperation,
    terminal: boolean,
    requireLock: () => void,
  ): Promise<void> {
    requireLock();
    const result = terminal
      ? await lockClient.query(
          `UPDATE yandex_mdb_password_state
             SET operation_id = $2,
                 access_period = access_period + CASE WHEN write_kind = 'enable' AND $3 = 'succeeded' THEN 1 ELSE 0 END,
                 write_outcome = $3
           WHERE write_key = $1 AND write_outcome = 'pending' AND external_account_id = $4
             AND (operation_id IS NULL OR operation_id = $2)`,
          [key, operation.id, operation.error ? "failed" : "succeeded", accountId],
        )
      : await lockClient.query(
          "UPDATE yandex_mdb_password_state SET operation_id = $2 WHERE write_key = $1 AND write_outcome = 'pending' AND external_account_id = $3 AND (operation_id IS NULL OR operation_id = $2)",
          [key, operation.id, accountId],
        );
    if (result.rowCount !== 1)
      throw new ConnectorError(
        "retryable",
        "system_unavailable",
        "The password write state changed",
      );
  }

  private async settlePasswordWrite(
    yandexMdb: YandexMdbClient,
    lockClient: Client,
    name: string,
    state: PasswordState,
    requireLock: () => void,
  ): Promise<void> {
    if (state.write_outcome !== "pending" || !state.write_key) return;
    const key = state.write_key;
    if (state.operation_id) {
      const terminal = await yandexMdb.waitPasswordOperation({
        id: state.operation_id,
        done: false,
      });
      await this.recordPasswordOperation(
        lockClient,
        state.external_account_id,
        key,
        terminal,
        true,
        requireLock,
      );
      if (terminal.error) {
        const retryable = [4, 8, 10, 13, 14].includes(terminal.error.code);
        throw new ConnectorError(
          retryable ? "retryable" : "permanent",
          retryable ? "system_unavailable" : "system_denied",
          `Yandex Managed PostgreSQL password operation failed (code ${terminal.error.code})`,
        );
      }
      return;
    }
    // The answer was lost. A used key is refused with another password, so the write starts over.
    const nextKey = crypto.randomUUID();
    requireLock();
    const rekeyed = await lockClient.query(
      "UPDATE yandex_mdb_password_state SET write_key = $1 WHERE write_key = $2 AND write_outcome = 'pending' AND operation_id IS NULL AND external_account_id = $3",
      [nextKey, key, state.external_account_id],
    );
    if (rekeyed.rowCount !== 1)
      throw new ConnectorError(
        "retryable",
        "system_unavailable",
        "The password write state changed",
      );
    requireLock();
    await yandexMdb.updateUser(
      name,
      {
        password: generatePassword(),
        ...(state.write_login !== null ? { login: state.write_login } : {}),
      },
      {
        idempotencyKey: nextKey,
        onOperation: (operation) =>
          this.recordPasswordOperation(
            lockClient,
            state.external_account_id,
            nextKey,
            operation,
            false,
            requireLock,
          ),
        onTerminal: (operation) =>
          this.recordPasswordOperation(
            lockClient,
            state.external_account_id,
            nextKey,
            operation,
            true,
            requireLock,
          ),
      },
    );
  }

  // A recorded creation that cannot have left a user must not block the next attempt.
  // Returns the user that keeps the operation recorded, or null once it is released.
  private async releaseCreationOperation(
    yandexMdb: YandexMdbClient,
    lockClient: Client,
    input: PasswordAccountCreation,
    operationId: string,
    requireLock: () => void,
  ): Promise<YandexMdbUser | null> {
    const user = await yandexMdb.getUser(input.name);
    if (user) return user;
    requireLock();
    await lockClient.query(
      "UPDATE yandex_mdb_creation_claim SET operation_id = NULL WHERE system_id = $1 AND person_id = $2 AND name = $3 AND operation_id = $4",
      [input.systemId, input.personId, input.name, operationId],
    );
    return null;
  }

  private async writePassword(
    yandexMdb: YandexMdbClient,
    client: PoolClient,
    lockClient: Client,
    name: string,
    state: PasswordState | undefined,
    kind: "enable" | "end" | "issue",
    requireLock: () => void,
    abandonLock: () => void,
    onPasswordGenerated?: (password: string) => void,
  ): Promise<{ password: string; writeKey: string }> {
    if (!(await this.hasPasswordInstance(client, name, state)) || !state) {
      throw new ConnectorError(
        "permanent",
        "yandex_mdb_user_conflict",
        "The cluster user instance is not confirmed",
      );
    }
    const key = crypto.randomUUID();
    if (!this.clearPasswordPickup) {
      throw new ConnectorError(
        "retryable",
        "system_unavailable",
        "Password pickup cleanup is unavailable",
      );
    }
    requireLock();
    await lockClient.query("BEGIN");
    try {
      const started = await lockClient.query(
        `UPDATE yandex_mdb_password_state
         SET write_key = $2, operation_id = NULL, write_kind = $3, write_login = $4, write_outcome = 'pending', sessions_ended = false,
             deferred_entitlement_ids = CASE WHEN $3 = 'enable' THEN '{}'::bigint[] ELSE deferred_entitlement_ids END,
             end_requested = CASE WHEN $3 = 'enable' THEN false ELSE end_requested END,
             end_role = CASE WHEN $3 = 'enable' THEN NULL ELSE end_role END
       WHERE external_account_id = $1 AND role_oid = $5 AND (write_outcome IS NULL OR write_outcome <> 'pending')`,
        [
          state.external_account_id,
          key,
          kind,
          kind === "issue" ? null : kind === "enable",
          state.role_oid,
        ],
      );
      if (started.rowCount !== 1)
        throw new ConnectorError(
          "retryable",
          "system_unavailable",
          "The password write state changed",
        );
      await this.clearPasswordPickup(lockClient, state.external_account_id);
      requireLock();
      await lockClient.query("COMMIT");
    } catch (error) {
      if (isRetryableDriverError(error)) {
        abandonLock();
      } else {
        await lockClient.query("ROLLBACK").catch(() => {});
      }
      throw error;
    }
    requireLock();
    const password = generatePassword();
    onPasswordGenerated?.(password);
    await yandexMdb.updateUser(
      name,
      { password, ...(kind === "issue" ? {} : { login: kind === "enable" }) },
      {
        idempotencyKey: key,
        onOperation: (operation) =>
          this.recordPasswordOperation(
            lockClient,
            state.external_account_id,
            key,
            operation,
            false,
            requireLock,
          ),
        onTerminal: (operation) =>
          this.recordPasswordOperation(
            lockClient,
            state.external_account_id,
            key,
            operation,
            true,
            requireLock,
          ),
      },
    );
    return { password, writeKey: key };
  }

  private async endPasswordAccess(
    yandexMdb: YandexMdbClient,
    client: PoolClient,
    lockClient: Client,
    name: string,
    state: PasswordState | undefined,
    requireLock: () => void,
    abandonLock: () => void,
  ): Promise<boolean> {
    if (!(await this.hasPasswordInstance(client, name, state))) {
      throw new ConnectorError(
        "permanent",
        "yandex_mdb_user_conflict",
        "The cluster user instance is not confirmed",
      );
    }
    const needsWrite = state?.write_kind !== "end" || state.write_outcome !== "succeeded";
    if (needsWrite)
      await this.writePassword(
        yandexMdb,
        client,
        lockClient,
        name,
        state,
        "end",
        requireLock,
        abandonLock,
      );
    requireLock();
    const finished = await this.passwordState(lockClient, name);
    if (
      !(await this.hasPasswordInstance(client, name, finished)) ||
      !finished?.write_key ||
      finished.write_kind !== "end" ||
      finished.write_outcome !== "succeeded"
    ) {
      throw new ConnectorError(
        "permanent",
        "yandex_mdb_user_conflict",
        "The cluster user instance is not confirmed",
      );
    }
    try {
      await endAccountSessions(client, name);
    } catch {
      throw new ConnectorError(
        "retryable",
        "system_unavailable",
        "PostgreSQL account sessions could not be terminated",
      );
    }
    requireLock();
    const marked = await lockClient.query(
      `UPDATE yandex_mdb_password_state SET sessions_ended = true, deferred_entitlement_ids = '{}'::bigint[], end_requested = false, end_role = NULL
        WHERE external_account_id = $1 AND role_oid = $2 AND write_key = $3 AND write_kind = 'end' AND write_outcome = 'succeeded'`,
      [finished.external_account_id, finished.role_oid, finished.write_key],
    );
    if (marked.rowCount !== 1)
      throw new ConnectorError(
        "retryable",
        "system_unavailable",
        "The password write state changed",
      );
    return needsWrite;
  }

  private async markPasswordEnd(
    lockClient: Client,
    state: PasswordState | undefined,
    role: string | null,
    requireLock: () => void,
  ): Promise<boolean> {
    if (!state?.role_oid) return false;
    requireLock();
    const result = await lockClient.query(
      "UPDATE yandex_mdb_password_state SET end_requested = true, end_role = $3 WHERE external_account_id = $1 AND role_oid = $2",
      [state.external_account_id, state.role_oid, role],
    );
    return result.rowCount === 1;
  }

  private async clearPasswordEnd(
    lockClient: Client,
    state: PasswordState | undefined,
    group: string,
    requireLock: () => void,
  ): Promise<void> {
    if (!state?.role_oid || (!state.end_requested && state.deferred_entitlement_ids.length === 0)) {
      return;
    }
    requireLock();
    const result = await lockClient.query(
      `UPDATE yandex_mdb_password_state AS state
          SET end_requested = false,
              end_role = NULL,
              deferred_entitlement_ids = ARRAY(
                SELECT id FROM unnest(state.deferred_entitlement_ids) AS id
                 WHERE id NOT IN (
                   SELECT target.id
                     FROM entitlement AS target
                     JOIN external_account AS account ON account.system_id = target.system_id
                    WHERE account.id = state.external_account_id
                      AND target.external_ref->>'object' = $3
                 )
              )
        WHERE state.external_account_id = $1 AND state.role_oid = $2`,
      [state.external_account_id, state.role_oid, group],
    );
    if (result.rowCount !== 1)
      throw new ConnectorError(
        "permanent",
        "yandex_mdb_user_conflict",
        "The cluster user instance is not confirmed",
      );
  }

  private async canRecoverPasswordEnd(
    lockClient: Client,
    state: PasswordState,
    group: string,
  ): Promise<boolean> {
    const { rows } = await lockClient.query<{ eligible: boolean }>(
      `SELECT (
         account.person_id IS NOT NULL
         AND NOT EXISTS (
           SELECT 1
             FROM access_grant AS g
             JOIN entitlement AS e ON e.id = g.entitlement_id
            WHERE g.person_id = account.person_id
              AND e.system_id = account.system_id
              AND g.status IN ('pending', 'active', 'revoking')
              AND (
                g.status <> 'active'
                OR (g.valid_from <= $4 AND (g.expires_at IS NULL OR g.expires_at > $4))
              )
         )
         AND (
           (state.end_requested AND state.end_role IS NOT NULL AND state.end_role = $3)
           OR (
             (NOT state.end_requested OR state.end_role IS NULL OR state.end_role = '')
             AND cardinality(state.deferred_entitlement_ids) > 0
             AND NOT EXISTS (
               SELECT 1
                 FROM unnest(state.deferred_entitlement_ids) AS deferred(id)
                 LEFT JOIN entitlement AS target
                   ON target.id = deferred.id AND target.system_id = account.system_id
                WHERE target.id IS NULL
                   OR target.retired_at IS NOT NULL
                   OR target.reconcile_mode <> 'enforce'
                   OR jsonb_typeof(target.external_ref) <> 'object'
                   OR jsonb_typeof(target.external_ref->'object') <> 'string'
                   OR btrim(target.external_ref->>'object') = ''
             )
             AND EXISTS (
               SELECT 1
                 FROM unnest(state.deferred_entitlement_ids) AS deferred(id)
                 JOIN entitlement AS target
                   ON target.id = deferred.id AND target.system_id = account.system_id
                WHERE target.external_ref->>'object' = $3
             )
           )
         )
       ) AS eligible
         FROM yandex_mdb_password_state AS state
         JOIN external_account AS account ON account.id = state.external_account_id
        WHERE state.external_account_id = $1
          AND state.role_oid = $2`,
      [state.external_account_id, state.role_oid, group, this.clock.now()],
    );
    return rows[0]?.eligible === true;
  }

  async check(): Promise<ConnectionCheck> {
    try {
      if (this.yandexMdbClient) {
        await this.yandexMdbClient.getIamToken();
      }
      return await this.withClient<ConnectionCheck>(async (client) => {
        const server = await readServer(client);
        const yandexMdb = this.yandexMdbClient;
        const missingPermissions = new Set<ConnectionCheckPermission>();
        const warnings: ConnectionCheckWarning[] = [];
        if (!server.supported) warnings.push("version_unsupported");
        if (!yandexMdb && !server.canCreateRoles) missingPermissions.add("postgres_create_role");
        if (!server.canTerminateSessions) missingPermissions.add("postgres_signal_backend");
        if (server.yandexManaged && !yandexMdb) {
          missingPermissions.add("postgres_sql_role_management");
          warnings.push("postgres_provider_connector_required");
        }
        const names = [...this.groups, ...this.accountRoles];
        const roles = new Map((await readRoles(client, names)).map((role) => [role.name, role]));
        for (const name of names) {
          const role = roles.get(name);
          if (!role || unsafeGroup(role)) {
            missingPermissions.add("postgres_group_role");
            continue;
          }
          if (!yandexMdb && !role.canAdminister) {
            missingPermissions.add("postgres_role_admin_option");
          }
          const allowRdsIamConnectorMembership =
            this.config.auth?.provider === "aws_rds_iam" &&
            name === "rds_iam" &&
            this.accountRoles.includes(name);
          if (role.connectorHasAccess && !allowRdsIamConnectorMembership) {
            missingPermissions.add("postgres_role_isolation");
          }
        }
        const writable = await findWritableRoles(client, names);
        if (writable.length > 0) warnings.push("postgres_role_writable");
        const version = this.scrub(server.version);

        if (yandexMdb) {
          try {
            await yandexMdb.getCluster();
            await yandexMdb.listUsers();
          } catch (error) {
            if (error instanceof InvalidYandexMdbCredentialsError) {
              throw error;
            }
            if (error instanceof ConnectorSecretRejectedError) {
              return {
                reachable: true,
                version,
                missingPermissions: ["authentication"],
                warnings: ["credentials_rejected"],
                error: { code: "system_denied" },
                credentialsRejected: true,
              };
            }
            if (error instanceof ConnectorError && error.kind === "retryable") {
              throw error;
            }
            if (error instanceof ConnectorError && error.reason === "system_unavailable") {
              return {
                reachable: false,
                version,
                missingPermissions: ["api"],
                warnings: ["unexpected_response"],
                error: { code: "system_unavailable" },
              };
            }
            if (error instanceof ConnectorError && error.reason === "system_denied") {
              missingPermissions.add("users_manage");
              warnings.push("response_forbidden");
            } else {
              throw error;
            }
          }
        }

        const result = {
          reachable: true as const,
          version,
          warnings,
        };
        return server.supported && missingPermissions.size === 0
          ? { ...result, missingPermissions: [] }
          : {
              ...result,
              missingPermissions: [...missingPermissions],
              error: { code: "system_denied" },
            };
      });
    } catch (error) {
      if (error instanceof ConnectorError && error.kind === "retryable") {
        return {
          reachable: false,
          missingPermissions: [],
          warnings: ["no_response"],
          error: { code: "system_unavailable" },
        };
      }
      if (
        (this.config.auth?.provider === "aws_rds_iam" ||
          this.config.auth?.provider === "yandex_mdb") &&
        error instanceof ConnectorSecretRejectedError
      ) {
        return {
          reachable: !(
            error instanceof MissingAwsIamCredentialsError ||
            error instanceof InvalidYandexMdbCredentialsError
          ),
          missingPermissions: ["authentication"],
          warnings: ["credentials_rejected"],
          error: { code: "system_denied" },
          credentialsRejected: true,
        };
      }
      throw postgresError(
        error,
        "role_missing",
        (text) => this.scrub(text),
        this.tokenProvider,
        this.yandexMdbClient,
      );
    }
  }

  listObjects(): Promise<readonly ExternalObject[]> {
    const yandexMdb = this.yandexMdbClient;
    if (!yandexMdb) {
      return this.withClient((client) => readObjects(client, [...this.groups]));
    }
    return this.withClient(async (client) => {
      const [sqlObjects, mdbUsers] = await Promise.all([
        readObjects(client, [...this.groups]),
        yandexMdb.listUsers(),
      ]);
      const groups: ExternalObject[] = [];
      const accountsByName = new Map<string, ExternalObject>();
      for (const object of sqlObjects) {
        if (object.kind === "group") {
          groups.push(object);
        } else {
          accountsByName.set(object.externalId, object);
        }
      }
      for (const mdbUser of mdbUsers) {
        const existing = accountsByName.get(mdbUser.name);
        const hasManagedGrant = mdbUser.grants.some((grant) => this.groups.has(grant));
        const isPureNonLoginRole =
          (this.groups.has(mdbUser.name) || this.accountRoles.includes(mdbUser.name)) &&
          !mdbUser.login &&
          !hasManagedGrant &&
          existing?.attrs.tokenAccount !== true;
        if (isPureNonLoginRole) continue;
        accountsByName.set(mdbUser.name, {
          kind: "account",
          externalId: mdbUser.name,
          name: mdbUser.name,
          attrs: {
            login: mdbUser.name,
            canLogin: mdbUser.login,
            managed: existing?.attrs.managed === true || mdbUser.authMethod === "AUTH_METHOD_IAM",
            ...(existing?.attrs.tokenAccount === true ? { tokenAccount: true } : {}),
          },
        });
      }
      return [...groups, ...accountsByName.values()].sort((a, b) =>
        a.name === b.name
          ? (a.kind === "group" ? 0 : 1) - (b.kind === "group" ? 0 : 1)
          : a.name.localeCompare(b.name),
      );
    });
  }

  async listMembers(object: string): Promise<readonly ExternalMember[]> {
    const group = this.groupName(object);
    const yandexMdb = this.yandexMdbClient;
    if (!yandexMdb) {
      return this.withClient((client) => readMembers(client, group));
    }
    return this.withClient(async (client) => {
      const [sqlMembers, mdbUsers] = await Promise.all([
        readMembers(client, group),
        yandexMdb.listUsers(),
      ]);
      const membersByName = new Map<string, ExternalMember>();
      for (const member of sqlMembers) {
        membersByName.set(member.account.externalId, member);
      }
      for (const mdbUser of mdbUsers) {
        if (!mdbUser.grants.includes(group)) continue;
        membersByName.set(mdbUser.name, {
          account: { externalId: mdbUser.name, login: mdbUser.name },
          attrs: { grantor: "yandex_mdb", canLogin: mdbUser.login },
        });
      }
      return [...membersByName.values()].sort((a, b) =>
        a.account.externalId.localeCompare(b.account.externalId),
      );
    });
  }

  private groupName(name: string): string {
    if (!this.groups.has(name)) {
      throw new ConnectorError(
        "permanent",
        "role_missing",
        "PostgreSQL role is outside the configured role list",
      );
    }
    return name;
  }

  private accountName(raw: string): string {
    const name = (this.yandexMdbClient ? yandexUserName : postgresRoleName).safeParse(raw);
    if (!name.success) {
      throw new ConnectorError("permanent", "unknown", "Invalid PostgreSQL account name");
    }
    return name.data;
  }

  private requireAccountTarget(name: string, role?: Role): void {
    if (
      name.toLowerCase().startsWith("pg_") ||
      this.groups.has(name) ||
      this.accountRoles.includes(name) ||
      role?.tokenAccount
    ) {
      throw new ConnectorError("permanent", "protected_account", "PostgreSQL role is reserved");
    }
  }

  private requireUnprotectedAccount(name: string, role?: Role): void {
    this.requireAccountTarget(name, role);
    if (this.isProtectedAccount(name, role)) {
      throw new ConnectorError(
        "permanent",
        "protected_account",
        "PostgreSQL account is protected or privileged",
      );
    }
  }

  private isProtectedAccount(name: string, role?: Role): boolean {
    return this.protectedAccounts.has(name.toLowerCase()) || role?.privileged === true;
  }

  private requireUnprotectedMdbAccount(
    name: string,
    role?: Role,
    mdbUser?: YandexMdbUser | null,
  ): void {
    this.requireUnprotectedAccount(name, role);
    if (isPrivilegedMdbUser(mdbUser)) {
      throw new ConnectorError(
        "permanent",
        "protected_account",
        "PostgreSQL account is protected or privileged",
      );
    }
  }

  private isManagedMdbAccount(mdbUser: YandexMdbUser, sqlRole?: Role): boolean {
    return sqlRole?.managed === true || mdbUser.authMethod === "AUTH_METHOD_IAM";
  }

  private mergedMdbPermissions(user: YandexMdbUser): YandexMdbUser["permissions"] | undefined {
    if (this.config.auth?.provider !== "yandex_mdb" || !this.config.auth.databases)
      return undefined;
    const current = new Set(user.permissions.map(({ databaseName }) => databaseName));
    const missing = this.mdbPermissions.filter(({ databaseName }) => !current.has(databaseName));
    return missing.length > 0 ? [...user.permissions, ...missing] : undefined;
  }

  private iamSubjectName(person: ConnectorPerson): string {
    const name = yandexUserName.safeParse(person.iamSubjectId);
    if (!name.success) {
      throw new ConnectorError(
        "permanent",
        "yandex_mdb_iam_subject_missing",
        "No usable IAM subject ID for the Yandex Managed PostgreSQL user",
      );
    }
    return name.data;
  }

  async issuePassword(input: {
    account: ConnectorAccount;
    beforeWrite: () => Promise<
      | "grant_not_active"
      | "yandex_mdb_auth_method_mismatch"
      | "mail_not_configured"
      | "email_missing"
      | undefined
    >;
    onPasswordGenerated: (password: string) => void;
  }): Promise<
    | { password: string; writeKey: string }
    | {
        refused:
          | "grant_not_active"
          | "yandex_mdb_auth_method_mismatch"
          | "mail_not_configured"
          | "email_missing";
      }
  > {
    const name = this.accountName(input.account.externalId);
    this.requireAccountTarget(name);
    const yandexMdb = this.yandexMdbClient;
    if (
      !yandexMdb ||
      this.config.auth?.provider !== "yandex_mdb" ||
      this.config.auth.method !== "password"
    ) {
      throw new ConnectorError(
        "permanent",
        "yandex_mdb_auth_method_mismatch",
        "Password issuance requires the password method",
      );
    }
    return this.withYandexMdbAccountLock(
      name,
      async (client, requireLock, lockClient, abandonLock) => {
        let state = await this.passwordState(lockClient, name);
        if (state?.write_outcome === "pending") {
          if (!(await this.hasPasswordInstance(client, name, state))) {
            throw new ConnectorError(
              "permanent",
              "yandex_mdb_user_conflict",
              "The cluster user instance is not confirmed",
            );
          }
          await this.settlePasswordWrite(yandexMdb, lockClient, name, state, requireLock);
          state = await this.passwordState(lockClient, name);
        }
        requireSupportedYandexServer(await readServer(client));
        if (!(await this.hasPasswordInstance(client, name, state))) {
          throw new ConnectorError(
            "permanent",
            "yandex_mdb_user_conflict",
            "The cluster user instance is not confirmed",
          );
        }
        const user = await yandexMdb.getUser(name);
        if (!user)
          throw new ConnectorError(
            "permanent",
            "account_missing",
            "The cluster user does not exist",
          );
        if (user.authMethod !== "AUTH_METHOD_PASSWORD") {
          throw new ConnectorError(
            "permanent",
            "yandex_mdb_auth_method_mismatch",
            "The cluster user has a different authentication method",
          );
        }
        const refused = await input.beforeWrite();
        if (refused) return { refused };
        return this.writePassword(
          yandexMdb,
          client,
          lockClient,
          name,
          state,
          "issue",
          requireLock,
          abandonLock,
          input.onPasswordGenerated,
        );
      },
      "account_missing",
    );
  }

  async ensurePasswordAccount(
    input: PasswordAccountCreation,
  ): Promise<PasswordAccountCreationResult> {
    if (
      !input.name.startsWith("dopusk_") ||
      yandexMdbPasswordUserName(input.name.slice(7)) !== input.name
    ) {
      throw new ConnectorError(
        "permanent",
        "yandex_mdb_user_name_invalid",
        "Invalid Yandex Managed PostgreSQL password user name",
      );
    }
    const yandexMdb = this.yandexMdbClient;
    if (
      !yandexMdb ||
      this.config.auth?.provider !== "yandex_mdb" ||
      this.config.auth.method !== "password"
    ) {
      throw new ConnectorError(
        "permanent",
        "yandex_mdb_auth_method_mismatch",
        "Password account creation requires the password method",
      );
    }
    return this.withYandexMdbAccountLock(
      input.name,
      async (client, requireLock, lockClient) => {
        const state = await this.passwordState(lockClient, input.name);
        if (state?.write_outcome === "pending") {
          if (!state.operation_id && !(await this.hasPasswordInstance(client, input.name, state))) {
            throw new ConnectorError(
              "permanent",
              "yandex_mdb_user_conflict",
              "The cluster user instance is not confirmed",
            );
          }
          await this.settlePasswordWrite(yandexMdb, lockClient, input.name, state, requireLock);
        }
        requireSupportedYandexServer(await readServer(client));
        const claimChanged = () =>
          new ConnectorError(
            "retryable",
            "system_unavailable",
            "The password account creation claim changed",
          );
        const unconfirmed = () =>
          new ConnectorError(
            "permanent",
            "yandex_mdb_user_conflict",
            "The cluster user creation cannot be confirmed",
          );
        const claim = (
          await lockClient.query<{ attempt_key: string; operation_id: string | null }>(
            "SELECT attempt_key, operation_id FROM yandex_mdb_creation_claim WHERE system_id = $1 AND person_id = $2 AND name = $3",
            [input.systemId, input.personId, input.name],
          )
        ).rows[0];
        if (claim?.attempt_key !== input.claimKey) throw claimChanged();
        const release = (operationId: string) =>
          this.releaseCreationOperation(yandexMdb, lockClient, input, operationId, requireLock);
        const retryCreation = () =>
          new ConnectorError(
            "retryable",
            "system_unavailable",
            "The cluster user creation left no user",
          );
        const onTerminal = async (operation: YandexMdbOperation) => {
          // A failed operation confirms nothing about a user of that name.
          if (operation.error && (await release(operation.id))) throw unconfirmed();
        };
        let claimKey = input.claimKey;
        let recordedId = claim.operation_id;
        let confirmedUser: YandexMdbUser | null = null;
        try {
          if (claim.operation_id !== null) {
            await yandexMdb.waitCreateUserOperation(claim.operation_id, { onTerminal });
            // This attempt sends no request: the next one creates the user under a new key.
            confirmedUser = await release(claim.operation_id);
            if (!confirmedUser) throw retryCreation();
          } else {
            // Without a recorded operation nothing shows that dopusk created this user.
            if (await yandexMdb.getUser(input.name)) throw unconfirmed();
            const roles = await readRoles(client, [input.name, ...this.accountRoles]);
            const existingRole = roles.find((role) => role.name === input.name);
            if (existingRole) {
              throw new ConnectorError(
                "permanent",
                "yandex_mdb_user_conflict",
                "A PostgreSQL role already holds the account name",
              );
            }
            for (const role of this.accountRoles)
              requireAssignableYandexGroup(roles.find((candidate) => candidate.name === role));
            claimKey = crypto.randomUUID();
            requireLock();
            const updated = await lockClient.query(
              `UPDATE yandex_mdb_creation_claim SET attempt_key = $1
               WHERE system_id = $2 AND person_id = $3 AND name = $4 AND attempt_key = $5
                 AND operation_id IS NULL`,
              [claimKey, input.systemId, input.personId, input.name, input.claimKey],
            );
            if (updated.rowCount !== 1) throw claimChanged();
            requireLock();
            await yandexMdb.createUser(
              {
                name: input.name,
                login: false,
                authMethod: "AUTH_METHOD_PASSWORD",
                password: generatePassword(),
                idempotencyKey: claimKey,
                grants: this.accountRoles,
                permissions: this.mdbPermissions,
              },
              {
                onOperation: async (operation) => {
                  requireLock();
                  const saved = await lockClient.query(
                    `UPDATE yandex_mdb_creation_claim SET operation_id = $1
                     WHERE system_id = $2 AND person_id = $3 AND name = $4 AND attempt_key = $5
                       AND (operation_id IS NULL OR operation_id = $1)`,
                    [operation.id, input.systemId, input.personId, input.name, claimKey],
                  );
                  if (saved.rowCount !== 1) throw claimChanged();
                  recordedId = operation.id;
                },
                onTerminal,
              },
            );
          }
        } catch (error) {
          if (error instanceof YandexMdbUserAlreadyExistsError) throw unconfirmed();
          if (error instanceof YandexMdbOperationNotFoundError && recordedId !== null) {
            throw (await release(recordedId)) ? unconfirmed() : retryCreation();
          }
          throw error;
        }
        requireLock();
        const user = confirmedUser ?? (await yandexMdb.getUser(input.name));
        const allowedRoles = new Set(this.accountRoles);
        const allowedDatabases = new Set(
          this.mdbPermissions.map((permission) => permission.databaseName),
        );
        if (
          user?.authMethod !== "AUTH_METHOD_PASSWORD" ||
          user.login ||
          user.grants.some((role) => !allowedRoles.has(role)) ||
          user.permissions.some((permission) => !allowedDatabases.has(permission.databaseName))
        ) {
          throw new ConnectorError(
            "permanent",
            "yandex_mdb_user_conflict",
            "The cluster user is not in the expected initial state",
          );
        }
        const instance = await client.query<{ oid: string; valid: boolean }>(
          `SELECT r.oid::bigint AS oid,
          NOT r.rolcanlogin
          AND NOT EXISTS (
            SELECT FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid
            WHERE m.member = r.oid AND NOT (g.rolname = ANY($2::name[]))
          )
          AND NOT EXISTS (
            SELECT FROM pg_shdepend d
            WHERE d.refclassid = 'pg_authid'::regclass AND d.refobjid = r.oid
              AND NOT (
                d.classid = 'pg_database'::regclass AND d.deptype = 'a' AND EXISTS (
                  SELECT FROM pg_database db WHERE db.oid = d.objid AND db.datname = ANY($3::name[])
                    AND NOT EXISTS (
                      SELECT FROM aclexplode(COALESCE(db.datacl, acldefault('d', db.datdba))) acl
                      WHERE acl.grantee = r.oid AND acl.privilege_type <> 'CONNECT'
                    )
                )
              )
          ) AS valid
         FROM pg_roles r WHERE r.rolname = $1`,
          [input.name, this.accountRoles, [...allowedDatabases]],
        );
        const row = instance.rows[0];
        if (!row?.valid) {
          throw new ConnectorError(
            "permanent",
            "yandex_mdb_user_conflict",
            "The PostgreSQL role instance is not in the expected initial state",
          );
        }
        requireLock();
        return { claimKey, roleOid: Number(row.oid) };
      },
      "account_missing",
    );
  }

  async ensureAccount(person: ConnectorPerson): Promise<AccountResult> {
    const name = this.yandexMdbClient
      ? this.iamSubjectName(person)
      : this.accountName(person.login).toLowerCase();
    this.requireUnprotectedAccount(name);
    const account = { externalId: name, login: name };
    if (this.yandexMdbClient) {
      return this.ensureAccountYandexMdb(this.yandexMdbClient, name, account);
    }
    return this.withClient(async (client) => {
      const ensure = () =>
        withAccountLock<AccountResult>(client, name, async () => {
          requireSupportedServer(await readServer(client));
          const roles = new Map(
            (await readRoles(client, [name, ...this.accountRoles])).map((role) => [
              role.name,
              role,
            ]),
          );
          const role = roles.get(name);
          this.requireUnprotectedAccount(name, role);
          if (role) {
            if (!role.managed && !(await this.canAdoptAccount(client, role))) {
              throw new ConnectorError(
                "permanent",
                "protected_account",
                "PostgreSQL role already exists without the dopusk marker",
              );
            }
            return { result: "already", account };
          }

          for (const accountRole of this.accountRoles) {
            const allowRdsIamConnectorMembership =
              this.config.auth?.provider === "aws_rds_iam" && accountRole === "rds_iam";
            requireAssignableGroup(roles.get(accountRole), allowRdsIamConnectorMembership);
          }
          const identifier = escapeIdentifier(name);
          const login = this.config.accounts === "jit" ? "NOLOGIN" : "LOGIN";
          await client.query(`CREATE ROLE ${identifier} ${login} PASSWORD NULL`);
          await client.query(`COMMENT ON ROLE ${identifier} IS '${MANAGED_ROLE_COMMENT}'`);
          if (this.accountRoles.length > 0) await grantMembership(client, this.accountRoles, name);
          return { result: "changed", account };
        });

      try {
        return await ensure();
      } catch (error) {
        if (errorCode(error) !== "42710") throw error;
        // A role created outside dopusk must pass the same adoption guards after a collision.
        return ensure();
      }
    }, "account_missing");
  }

  private async ensureAccountYandexMdb(
    yandexMdb: YandexMdbClient,
    name: string,
    account: ConnectorAccount,
  ): Promise<AccountResult> {
    return this.withYandexMdbAccountLock<AccountResult>(
      name,
      async (client, requireLock) => {
        const ensure = async (): Promise<AccountResult> => {
          requireLock();
          requireSupportedYandexServer(await readServer(client));
          const [sqlRolesList, mdbUser] = await Promise.all([
            readRoles(client, [name, ...this.accountRoles]),
            yandexMdb.getUser(name),
          ]);
          const roles = new Map(sqlRolesList.map((role) => [role.name, role]));
          const sqlRole = roles.get(name);
          this.requireUnprotectedMdbAccount(name, sqlRole, mdbUser);

          if (mdbUser) {
            requireIamUser(mdbUser);
            return { result: "already", account };
          }

          if (sqlRole) {
            throw new ConnectorError(
              "permanent",
              "yandex_mdb_iam_subject_conflict",
              "PostgreSQL role already exists outside Yandex Managed PostgreSQL user management",
            );
          }

          for (const accountRole of this.accountRoles) {
            requireAssignableYandexGroup(roles.get(accountRole));
          }

          requireLock();
          await yandexMdb.createUser({
            name,
            login: this.config.accounts !== "jit",
            authMethod: "AUTH_METHOD_IAM",
            grants: this.accountRoles,
            permissions: this.mdbPermissions,
          });
          return { result: "changed", account };
        };

        try {
          return await ensure();
        } catch (error) {
          if (!(error instanceof YandexMdbUserAlreadyExistsError)) throw error;
          return ensure();
        }
      },
      "account_missing",
    );
  }

  private async canAdoptAccount(client: PoolClient, role: Role): Promise<boolean> {
    if (!this.config.adoptExisting) return false;
    if (this.config.accounts === "personal") return role.canLogin;
    return (
      role.canAdminister &&
      !role.hasOtherMembers &&
      (!role.canLogin ||
        (await readAccountMemberships(client, role.name, this.config.roles)).length > 0)
    );
  }

  private requireFederation(): YandexFederationClient {
    if (!this.yandexFederationClient) {
      throw new ConnectorError(
        "permanent",
        "system_denied",
        "PostgreSQL connector does not manage federated users without a Yandex MDB federationId",
      );
    }
    return this.yandexFederationClient;
  }

  async ensureFederatedUser(nameId: string): Promise<FederatedUserResult> {
    const federation = this.requireFederation();
    const existing = await federation.findUserAccountByNameId(nameId);
    if (existing) return { result: "already", subjectId: existing.subjectId };

    let added = true;
    let created: readonly YandexFederatedUser[] | undefined;
    try {
      created = await federation.addUserAccounts([nameId]);
    } catch (error) {
      if (!(error instanceof YandexFederatedUserAlreadyExistsError)) throw error;
      added = false;
    }
    const user =
      created?.find((candidate) => candidate.nameId === nameId) ??
      (await federation.findUserAccountByNameId(nameId));
    if (!user) {
      throw new ConnectorError(
        "retryable",
        "system_unavailable",
        "Yandex Cloud did not return the federated user after adding it",
      );
    }
    return { result: added ? "changed" : "already", subjectId: user.subjectId };
  }

  async suspendFederatedUser(subjectId: string): Promise<MutationResult> {
    const suspended = await this.requireFederation().suspendUserAccounts([subjectId]);
    return { result: suspended?.includes(subjectId) === false ? "already" : "changed" };
  }

  async reactivateFederatedUser(subjectId: string): Promise<MutationResult> {
    const federation = this.requireFederation();
    const reactivated = await federation.reactivateUserAccounts([subjectId]);
    if (reactivated?.includes(subjectId)) return { result: "changed" };
    // The provider skips a subject that is not a user of the federation; only a listed one is active.
    if (!(await federation.findUserAccountBySubjectId(subjectId))) {
      throw new ConnectorError(
        "permanent",
        "yandex_mdb_iam_subject_conflict",
        "Yandex Cloud federation has no federated user with this ID",
      );
    }
    return { result: reactivated === undefined ? "changed" : "already" };
  }

  async grant(account: ConnectorAccount, ref: ExternalRef): Promise<MutationResult> {
    const group = this.groupName(ref.object);
    const name = this.accountName(account.externalId);
    this.requireUnprotectedAccount(name);
    if (this.yandexMdbClient) {
      return this.grantYandexMdb(this.yandexMdbClient, name, group);
    }
    return this.withClient(async (client) => {
      return withAccountLock(client, name, async () => {
        const server = await readServer(client);
        requireSupportedServer(server);
        const roles = await readRoles(client, [group, name]);
        const target = roles.find((role) => role.name === group);
        const member = roles.find((role) => role.name === name);
        this.requireUnprotectedAccount(name, member);
        requireAssignableGroup(target);
        if (!member) {
          throw new ConnectorError(
            "permanent",
            "account_missing",
            "PostgreSQL account does not exist",
          );
        }
        const jit = this.config.accounts === "jit";
        const eligible =
          member.managed || (jit ? await this.canAdoptAccount(client, member) : member.canLogin);
        if (!eligible) {
          throw new ConnectorError(
            "permanent",
            "protected_account",
            "PostgreSQL member is not an eligible personal account",
          );
        }
        if (jit && (!member.canAdminister || !server.canTerminateSessions)) {
          throw new ConnectorError(
            "permanent",
            "system_denied",
            "PostgreSQL connector cannot manage JIT sign-in",
          );
        }
        const needsMembership = (await readAccountMemberships(client, name, [group])).length === 0;
        const needsLogin = jit && !member.canLogin;
        if (needsMembership) await grantMembership(client, [group], name);
        if (needsLogin) await client.query(`ALTER ROLE ${escapeIdentifier(name)} LOGIN`);
        return { result: needsMembership || needsLogin ? "changed" : "already" };
      });
    });
  }

  private async grantYandexMdb(
    yandexMdb: YandexMdbClient,
    name: string,
    group: string,
  ): Promise<MutationResult> {
    return this.withYandexMdbAccountLock<MutationResult>(
      name,
      async (client, requireLock, lockClient, abandonLock) => {
        const passwordMethod =
          this.config.auth?.provider === "yandex_mdb" && this.config.auth.method === "password";
        let state =
          passwordMethod || name.startsWith("dopusk_")
            ? await this.passwordState(lockClient, name)
            : undefined;
        if (state?.write_outcome === "pending") {
          if (!(await this.hasPasswordInstance(client, name, state))) {
            throw new ConnectorError(
              "permanent",
              "yandex_mdb_user_conflict",
              "The cluster user instance is not confirmed",
            );
          }
          await this.settlePasswordWrite(yandexMdb, lockClient, name, state, requireLock);
          state = await this.passwordState(lockClient, name);
        }
        const server = await readServer(client);
        requireSupportedYandexServer(server);
        const [roles, mdbUser] = await Promise.all([
          readRoles(client, [group, name]),
          yandexMdb.getUser(name),
        ]);
        const target = roles.find((role) => role.name === group);
        const sqlMember = roles.find((role) => role.name === name);
        this.requireUnprotectedMdbAccount(name, sqlMember, mdbUser);
        requireAssignableYandexGroup(target);
        if (!mdbUser) {
          throw new ConnectorError(
            "permanent",
            "account_missing",
            "Yandex Managed PostgreSQL user does not exist",
          );
        }
        if (mdbUser.authMethod !== (passwordMethod ? "AUTH_METHOD_PASSWORD" : "AUTH_METHOD_IAM")) {
          throw new ConnectorError(
            "permanent",
            "yandex_mdb_auth_method_mismatch",
            "The cluster user has a different authentication method",
          );
        }
        if (passwordMethod && !(await this.hasPasswordInstance(client, name, state))) {
          throw new ConnectorError(
            "permanent",
            "yandex_mdb_user_conflict",
            "The cluster user instance is not confirmed",
          );
        }
        const jit = this.config.accounts === "jit";
        if (jit && !server.canTerminateSessions) {
          throw new ConnectorError(
            "permanent",
            "system_denied",
            "PostgreSQL connector cannot manage JIT sign-in",
          );
        }
        const needsGrant = !mdbUser.grants.includes(group);
        const needsLogin = jit && !mdbUser.login;
        const permissions = this.mergedMdbPermissions(mdbUser);
        if (!needsGrant && !needsLogin && !permissions) {
          if (passwordMethod) await this.clearPasswordEnd(lockClient, state, group, requireLock);
          return { result: "already" };
        }
        if (this.yandexFederationClient && (needsGrant || needsLogin)) {
          requireLock();
          await this.reactivateFederatedUser(name);
        }
        if (passwordMethod) {
          if (needsGrant || permissions) {
            requireLock();
            await yandexMdb.updateUser(name, {
              ...(needsGrant ? { grants: [...mdbUser.grants, group] } : {}),
              ...(permissions ? { permissions } : {}),
            });
          }
          if (needsLogin)
            await this.writePassword(
              yandexMdb,
              client,
              lockClient,
              name,
              state,
              "enable",
              requireLock,
              abandonLock,
            );
          else await this.clearPasswordEnd(lockClient, state, group, requireLock);
          return { result: "changed" };
        }
        requireLock();
        await yandexMdb.updateUser(name, {
          ...(needsGrant ? { grants: [...mdbUser.grants, group] } : {}),
          ...(needsLogin ? { login: true } : {}),
          ...(permissions ? { permissions } : {}),
        });
        return { result: "changed" };
      },
    );
  }

  async revoke(account: ConnectorAccount, ref: ExternalRef): Promise<MutationResult> {
    const group = this.groupName(ref.object);
    const name = this.accountName(account.externalId);
    this.requireAccountTarget(name);
    if (this.yandexMdbClient) {
      return this.revokeYandexMdb(this.yandexMdbClient, name, group);
    }
    return this.withClient(async (client) => {
      const jit = this.config.accounts === "jit";
      const groups = jit ? this.config.roles : [group];
      const { result, error } = await withAccountLock<Revocation>(
        client,
        name,
        async () => {
          const server = await readServer(client);
          requireSupportedServer(server);
          const [member] = await readRoles(client, [name]);
          this.requireAccountTarget(name, member);
          let memberships = await readAccountMemberships(client, name, groups);
          const ownGrant = memberships.some(
            (membership) => membership.group === group && membership.grantor === server.roleName,
          );
          if (ownGrant) {
            await client.query(
              `REVOKE ${escapeIdentifier(group)} FROM ${escapeIdentifier(name)} GRANTED BY CURRENT_USER`,
            );
            memberships = await readAccountMemberships(client, name, groups);
          }
          const revocation: Revocation = {
            result: ownGrant ? "changed" : "already",
          };
          const remainingInGroup = memberships.filter((membership) => membership.group === group);
          if (remainingInGroup.length > 0) {
            return { ...revocation, error: outsideMembershipError(remainingInGroup) };
          }
          if (
            !jit ||
            !member ||
            (!member.managed && !this.config.adoptExisting) ||
            memberships.some(({ grantor }) => grantor === server.roleName)
          ) {
            return revocation;
          }
          if (memberships.length > 0) {
            return { ...revocation, error: outsideMembershipError(memberships) };
          }
          return this.endJitSignIn(client, member, revocation);
        },
        jit
          ? async ({ endSessions }) => {
              if (endSessions) await endAccountSessions(client, name);
            }
          : undefined,
      );
      if (error) throw error;
      return { result };
    });
  }

  async revokePasswordAfterDecision(
    account: ConnectorAccount,
    ref: ExternalRef,
  ): Promise<MutationResult> {
    const group = this.groupName(ref.object);
    const name = this.accountName(account.externalId);
    this.requireAccountTarget(name);
    if (!this.yandexMdbClient) return this.revoke(account, ref);
    return this.revokeYandexMdb(this.yandexMdbClient, name, group, { endAlreadyDecided: true });
  }

  async recoverPasswordEnd(
    account: ConnectorAccount,
    ref: ExternalRef,
    shouldRecover?: (client: PasswordRecoveryQueryClient) => Promise<boolean>,
  ): Promise<MutationResult> {
    const group = this.groupName(ref.object);
    const name = this.accountName(account.externalId);
    this.requireAccountTarget(name);
    if (!this.yandexMdbClient) return this.revoke(account, ref);
    return this.revokeYandexMdb(this.yandexMdbClient, name, group, {
      recovery: { shouldRecover },
    });
  }

  private async revokeYandexMdb(
    yandexMdb: YandexMdbClient,
    name: string,
    group: string,
    options: {
      endAlreadyDecided?: boolean;
      recovery?: { shouldRecover?: (client: PasswordRecoveryQueryClient) => Promise<boolean> };
    } = {},
  ): Promise<MutationResult> {
    const endAlreadyDecided = options.endAlreadyDecided === true;
    return this.withYandexMdbAccountLock<MutationResult>(
      name,
      async (client, requireLock, lockClient, abandonLock) => {
        const passwordMethod =
          this.config.auth?.provider === "yandex_mdb" && this.config.auth.method === "password";
        let state =
          passwordMethod || name.startsWith("dopusk_")
            ? await this.passwordState(lockClient, name)
            : undefined;
        const confirmed = await this.hasPasswordInstance(client, name, state);
        if (state?.write_outcome === "pending" && confirmed) {
          await this.settlePasswordWrite(yandexMdb, lockClient, name, state, requireLock);
          state = await this.passwordState(lockClient, name);
        }
        if (options.recovery) {
          if (!confirmed || !state?.role_oid) return { result: "already" };
          if (
            state.write_kind === "end" &&
            state.write_outcome === "succeeded" &&
            state.sessions_ended
          ) {
            return { result: "already" };
          }
          if (Number(state.access_period) === 0 && !state.end_requested) {
            return { result: "already" };
          }
          if (!state.end_requested && state.deferred_entitlement_ids.length === 0) {
            return { result: "already" };
          }
          if (!(await this.canRecoverPasswordEnd(lockClient, state, group))) {
            return { result: "already" };
          }
          if (options.recovery.shouldRecover) {
            const recoveryClient: PasswordRecoveryQueryClient = {
              query: async (text, values) => {
                requireLock();
                try {
                  const result = await lockClient.query<Record<string, unknown>>(
                    text,
                    values ? [...values] : undefined,
                  );
                  requireLock();
                  return { rows: result.rows };
                } catch (error) {
                  if (isRetryableDriverError(error)) {
                    abandonLock();
                  }
                  throw error;
                }
              },
            };
            if (!(await options.recovery.shouldRecover(recoveryClient))) {
              return { result: "already" };
            }
            requireLock();
          }
        }
        const server = await readServer(client);
        requireSupportedYandexServer(server);
        const [[sqlMember], mdbUser] = await Promise.all([
          readRoles(client, [name]),
          yandexMdb.getUser(name),
        ]);
        this.requireAccountTarget(name, sqlMember);
        if (!mdbUser) {
          return { result: "already" };
        }
        if (options.recovery && mdbUser.authMethod !== "AUTH_METHOD_PASSWORD") {
          return { result: "already" };
        }
        const hasGrant = mdbUser.grants.includes(group);
        const nextGrants = hasGrant
          ? mdbUser.grants.filter((existing) => existing !== group)
          : mdbUser.grants;
        const jit = this.config.accounts === "jit";
        const remainingManagedGrants = nextGrants.filter((existing) => this.groups.has(existing));
        if (
          mdbUser.authMethod === "AUTH_METHOD_PASSWORD" &&
          confirmed &&
          state?.end_requested &&
          remainingManagedGrants.length > 0
        ) {
          requireLock();
          await lockClient.query(
            "UPDATE yandex_mdb_password_state SET end_requested = false, end_role = NULL WHERE external_account_id = $1 AND role_oid = $2",
            [state.external_account_id, state.role_oid],
          );
        }
        if (
          jit &&
          mdbUser.authMethod === "AUTH_METHOD_PASSWORD" &&
          confirmed &&
          remainingManagedGrants.length === 0
        ) {
          if (state && !state.end_requested && !endAlreadyDecided) {
            const deferred = await lockClient.query<{ blocked: boolean }>(
              `SELECT EXISTS (
                 SELECT FROM unnest(state.deferred_entitlement_ids) AS deferred(id)
                 LEFT JOIN entitlement AS target ON target.id = deferred.id AND target.system_id = account.system_id
                 WHERE target.id IS NULL OR target.retired_at IS NOT NULL OR target.reconcile_mode <> 'enforce'
               ) AS blocked
               FROM yandex_mdb_password_state AS state
               JOIN external_account AS account ON account.id = state.external_account_id
               WHERE state.external_account_id = $1 AND state.role_oid = $2`,
              [state.external_account_id, state.role_oid],
            );
            if (deferred.rows[0]?.blocked) {
              requireLock();
              await lockClient.query(
                `UPDATE yandex_mdb_password_state AS state
                    SET deferred_entitlement_ids = ARRAY(
                      SELECT DISTINCT item FROM unnest(state.deferred_entitlement_ids || ARRAY(
                        SELECT target.id FROM entitlement AS target
                        JOIN external_account AS account ON account.system_id = target.system_id
                        WHERE account.id = state.external_account_id AND target.external_ref->>'object' = $3
                      )) AS item ORDER BY item)
                  WHERE state.external_account_id = $1 AND state.role_oid = $2`,
                [state.external_account_id, state.role_oid, group],
              );
              if (hasGrant) {
                requireLock();
                await yandexMdb.updateUser(name, { grants: nextGrants });
              }
              return { result: hasGrant ? "changed" : "already" };
            }
          }
          const protectedAccount =
            this.isProtectedAccount(name, sqlMember) || isPrivilegedMdbUser(mdbUser);
          const marked = protectedAccount
            ? false
            : await this.markPasswordEnd(lockClient, state, group, requireLock);
          if (hasGrant) {
            requireLock();
            await yandexMdb.updateUser(name, { grants: nextGrants });
          }
          if (protectedAccount) {
            throw new ConnectorError(
              "permanent",
              "protected_account",
              "PostgreSQL account requires manual disablement",
            );
          }
          if (!marked) return { result: hasGrant ? "changed" : "already" };
          const wrote = await this.endPasswordAccess(
            yandexMdb,
            client,
            lockClient,
            name,
            state,
            requireLock,
            abandonLock,
          );
          return { result: hasGrant || wrote ? "changed" : "already" };
        }
        const shouldEndJit =
          jit &&
          mdbUser.authMethod !== "AUTH_METHOD_PASSWORD" &&
          !(state?.write_outcome === "pending" && !confirmed) &&
          remainingManagedGrants.length === 0 &&
          (this.isManagedMdbAccount(mdbUser, sqlMember) || this.config.adoptExisting);

        if (shouldEndJit) {
          if (this.isProtectedAccount(name, sqlMember) || isPrivilegedMdbUser(mdbUser)) {
            if (hasGrant) {
              requireLock();
              await yandexMdb.updateUser(name, { grants: nextGrants });
            }
            if (!mdbUser.login) {
              const { rows } = await client.query<{ active: boolean }>(
                "SELECT EXISTS (SELECT FROM pg_stat_activity WHERE usename = $1) AS active",
                [name],
              );
              if (rows[0]?.active === false) {
                return { result: hasGrant ? "changed" : "already" };
              }
            }
            throw new ConnectorError(
              "permanent",
              "protected_account",
              "PostgreSQL JIT sign-in requires manual disablement and session termination for a protected account",
            );
          }

          const needsDisableLogin = mdbUser.login;
          if (hasGrant || needsDisableLogin) {
            requireLock();
            await yandexMdb.updateUser(name, {
              ...(hasGrant ? { grants: nextGrants } : {}),
              ...(needsDisableLogin ? { login: false } : {}),
            });
          }
          requireLock();
          await endAccountSessions(client, name);
          return { result: hasGrant || needsDisableLogin ? "changed" : "already" };
        }

        if (!hasGrant) {
          return { result: "already" };
        }
        requireLock();
        await yandexMdb.updateUser(name, { grants: nextGrants });
        return { result: "changed" };
      },
    );
  }

  private async endJitSignIn(
    client: PoolClient,
    role: Role,
    revocation: Revocation,
  ): Promise<Revocation> {
    if (this.isProtectedAccount(role.name, role)) {
      if (!role.canLogin) {
        const { rows } = await client.query<{ active: boolean }>(
          "SELECT EXISTS (SELECT FROM pg_stat_activity WHERE usename = $1) AS active",
          [role.name],
        );
        if (rows[0]?.active === false) return revocation;
      }
      return {
        ...revocation,
        error: new ConnectorError(
          "permanent",
          "protected_account",
          "PostgreSQL JIT sign-in requires manual disablement and session termination for a protected account",
        ),
      };
    }
    if (!role.canLogin) return { ...revocation, endSessions: true };
    if (!role.canAdminister) {
      return {
        ...revocation,
        error: new ConnectorError(
          "permanent",
          "system_denied",
          "PostgreSQL connector lacks ADMIN OPTION to disable JIT sign-in",
        ),
      };
    }
    await client.query(`ALTER ROLE ${escapeIdentifier(role.name)} NOLOGIN`);
    return { ...revocation, result: "changed", endSessions: true };
  }

  async disableAccount(account: ConnectorAccount): Promise<MutationResult> {
    const name = this.accountName(account.externalId);
    this.requireUnprotectedAccount(name);
    if (this.yandexMdbClient) {
      return this.disableAccountYandexMdb(this.yandexMdbClient, name);
    }
    return this.withClient(async (client) => {
      return withAccountLock<MutationResult>(
        client,
        name,
        async () => {
          const server = await readServer(client);
          requireSupportedServer(server);
          const [role] = await readRoles(client, [name]);
          this.requireUnprotectedAccount(name, role);
          if (!role) return { result: "already" };
          if (!server.canTerminateSessions) {
            throw new ConnectorError(
              "permanent",
              "system_denied",
              "PostgreSQL connector cannot terminate sessions",
            );
          }
          if (!role.canLogin) return { result: "already" };
          await client.query(`ALTER ROLE ${escapeIdentifier(name)} NOLOGIN`);
          return { result: "changed" };
        },
        () => endAccountSessions(client, name),
      );
    }, "account_missing");
  }

  private async disableAccountYandexMdb(
    yandexMdb: YandexMdbClient,
    name: string,
  ): Promise<MutationResult> {
    return this.withYandexMdbAccountLock<MutationResult>(
      name,
      async (client, requireLock, lockClient, abandonLock) => {
        const passwordMethod =
          this.config.auth?.provider === "yandex_mdb" && this.config.auth.method === "password";
        let state =
          passwordMethod || name.startsWith("dopusk_")
            ? await this.passwordState(lockClient, name)
            : undefined;
        const confirmed = await this.hasPasswordInstance(client, name, state);
        if (state?.write_outcome === "pending" && confirmed) {
          await this.settlePasswordWrite(yandexMdb, lockClient, name, state, requireLock);
          state = await this.passwordState(lockClient, name);
        }
        const server = await readServer(client);
        requireSupportedYandexServer(server);
        const [[sqlRole], mdbUser] = await Promise.all([
          readRoles(client, [name]),
          yandexMdb.getUser(name),
        ]);
        this.requireUnprotectedMdbAccount(name, sqlRole, mdbUser);
        if (!mdbUser) return { result: "already" };
        if (
          !confirmed &&
          (mdbUser.authMethod === "AUTH_METHOD_PASSWORD" || state?.write_outcome === "pending")
        ) {
          const grants = mdbUser.grants.filter((role) => !this.groups.has(role));
          if (grants.length === mdbUser.grants.length) return { result: "already" };
          requireLock();
          await yandexMdb.updateUser(name, { grants });
          return { result: "changed" };
        }
        if (mdbUser.authMethod === "AUTH_METHOD_PASSWORD") {
          const marked = await this.markPasswordEnd(lockClient, state, null, requireLock);
          const grants = mdbUser.grants.filter((role) => !this.groups.has(role));
          const removed = grants.length !== mdbUser.grants.length;
          if (removed) {
            requireLock();
            await yandexMdb.updateUser(name, { grants });
          }
          if (!marked) return { result: removed ? "changed" : "already" };
          const wrote = await this.endPasswordAccess(
            yandexMdb,
            client,
            lockClient,
            name,
            state,
            requireLock,
            abandonLock,
          );
          return { result: removed || wrote ? "changed" : "already" };
        }
        if (!server.canTerminateSessions) {
          throw new ConnectorError(
            "permanent",
            "system_denied",
            "PostgreSQL connector cannot terminate sessions",
          );
        }
        const changed = mdbUser.login;
        if (changed) {
          requireLock();
          await yandexMdb.updateUser(name, { login: false });
        }
        requireLock();
        await endAccountSessions(client, name);
        return { result: changed ? "changed" : "already" };
      },
      "account_missing",
    );
  }

  private async enableAccountYandexMdb(account: ConnectorAccount): Promise<MutationResult> {
    const yandexMdb = this.yandexMdbClient;
    if (!yandexMdb) {
      throw new ConnectorError(
        "permanent",
        "system_denied",
        "PostgreSQL connector does not support enabling accounts without Yandex MDB",
      );
    }
    const name = this.accountName(account.externalId);
    this.requireUnprotectedAccount(name);
    return this.withYandexMdbAccountLock<MutationResult>(
      name,
      async (client, requireLock, lockClient) => {
        const state = name.startsWith("dopusk_")
          ? await this.passwordState(lockClient, name)
          : undefined;
        if (state?.write_outcome === "pending") {
          if (!(await this.hasPasswordInstance(client, name, state))) {
            throw new ConnectorError(
              "permanent",
              "yandex_mdb_user_conflict",
              "The cluster user instance is not confirmed",
            );
          }
          await this.settlePasswordWrite(yandexMdb, lockClient, name, state, requireLock);
        }
        const server = await readServer(client);
        requireSupportedYandexServer(server);
        const [[sqlRole], mdbUser] = await Promise.all([
          readRoles(client, [name]),
          yandexMdb.getUser(name),
        ]);
        this.requireUnprotectedMdbAccount(name, sqlRole, mdbUser);
        if (!mdbUser) {
          throw new ConnectorError(
            "permanent",
            "account_missing",
            "Yandex Managed PostgreSQL user does not exist",
          );
        }
        if (mdbUser.authMethod !== "AUTH_METHOD_IAM") {
          throw new ConnectorError(
            "permanent",
            "yandex_mdb_auth_method_mismatch",
            "The cluster user has a different authentication method",
          );
        }
        if (mdbUser.login) return { result: "already" };
        requireLock();
        await yandexMdb.updateUser(name, { login: true });
        return { result: "changed" };
      },
      "account_missing",
    );
  }
}

export function createPostgresConnector(
  context: ConnectorContext,
  options?: PostgresConnectorOptions,
): PostgresConnector {
  return new PostgresConnector(
    postgresConnectionSchema.parse(context.connection),
    context,
    options?.clock ?? systemClock,
    options,
  );
}
