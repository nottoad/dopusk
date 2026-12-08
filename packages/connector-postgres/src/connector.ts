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
  type MutationResult,
} from "@dopusk/connector-kit";
import { Client, escapeIdentifier, Pool, type PoolClient, type PoolConfig } from "pg";
import {
  type AccountMembership,
  findWritableRoles,
  MANAGED_ROLE_COMMENT,
  type Role,
  readAccountMemberships,
  readMembers,
  readObjects,
  readRoles,
  readServer,
  type Server,
} from "./catalog";
import {
  createRdsIamTokenProvider,
  MissingAwsIamCredentialsError,
  type RdsIamTokenProvider,
} from "./rds-iam";
import {
  createPostgresConnectorSchema,
  type PostgresConnectionConfig,
  parseRdsEndpoint,
  postgresConnectionSchema,
  postgresRoleName,
} from "./schema";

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

const ACCOUNT_LOCK_KEY = "hashtextextended('dopusk:postgres:' || $1, 0)";

type MissingReason = "role_missing" | "account_missing";

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

function postgresError(
  error: unknown,
  missing: MissingReason,
  scrub: (text: string) => string,
  tokenProvider?: RdsIamTokenProvider,
): ConnectorError {
  if (error instanceof MissingAwsIamCredentialsError) return error;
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
    return new ConnectorSecretRejectedError(
      `PostgreSQL rejected the connection credentials (${code})`,
    );
  }
  if (
    (code && (/^08[A-Z0-9]{3}$/.test(code) || RETRYABLE_CODES.has(code))) ||
    (error instanceof Error &&
      [
        "timeout exceeded when trying to connect",
        "Connection terminated due to connection timeout",
        "Connection terminated unexpectedly",
      ].includes(error.message))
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

function createPool(
  config: PostgresConnectionConfig,
  secrets: Readonly<Record<string, string>>,
  clock: ClockLike,
): {
  readonly pool: Pool;
  readonly tokenProvider?: RdsIamTokenProvider;
  readonly staticSecrets: readonly string[];
} {
  const connectionString = secrets.urlEnv;
  const url = parsePostgresUrl(connectionString);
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
    const applicationName = url.searchParams.get("application_name") ?? undefined;
    const pgOptions = url.searchParams.get("options") ?? undefined;
    const clientEncoding = url.searchParams.get("client_encoding") ?? undefined;
    const sslNegotiationParam = url.searchParams.get("sslnegotiation");
    const sslnegotiation =
      sslNegotiationParam === "postgres" || sslNegotiationParam === "direct"
        ? sslNegotiationParam
        : undefined;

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
    // Pass parsed connection parameters without `connectionString` so `pg` keeps the async `password` callback.
    pool = new Pool({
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
      password: () => provider.getToken(),
    });
  } else {
    pool = new Pool({
      ...sharedPoolOptions,
      connectionString,
    });
  }

  // The pool removes failed idle clients. Operations report errors through the connector contract.
  pool.on("error", () => {});
  return { pool, tokenProvider, staticSecrets };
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

function unsafeGroup(role: Role): boolean {
  return role.canLogin || role.privileged || role.tokenAccount || role.managed;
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
}

class PostgresConnector implements Connector {
  private readonly config: PostgresConnectionConfig;
  private readonly pool: Pool;
  private readonly tokenProvider?: RdsIamTokenProvider;
  private readonly staticSecrets: readonly string[];
  private readonly groups: ReadonlySet<string>;
  private readonly accountRoles: readonly string[];
  private readonly protectedAccounts: ReadonlySet<string>;
  private readonly schema;

  constructor(config: PostgresConnectionConfig, context: ConnectorContext, clock: ClockLike) {
    this.config = config;
    const { pool, tokenProvider, staticSecrets } = createPool(config, context.secrets, clock);
    this.pool = pool;
    this.tokenProvider = tokenProvider;
    this.staticSecrets = staticSecrets;
    this.groups = new Set(config.roles);
    this.accountRoles = [...new Set(config.accountRoles)];
    this.protectedAccounts = new Set(config.protectedAccounts.map((name) => name.toLowerCase()));
    this.schema = createPostgresConnectorSchema(context.connection);
  }

  private scrub(text: string): string {
    const dynamicSecrets = this.tokenProvider?.scrubbedSecrets() ?? [];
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
      client = await this.pool.connect();
      return await action(client);
    } catch (error) {
      failed = true;
      throw postgresError(error, missing, (text) => this.scrub(text), this.tokenProvider);
    } finally {
      client?.release(failed);
    }
  }

  async check(): Promise<ConnectionCheck> {
    try {
      return await this.withClient<ConnectionCheck>(async (client) => {
        const server = await readServer(client);
        const missingPermissions = new Set<ConnectionCheckPermission>();
        const warnings: ConnectionCheckWarning[] = [];
        if (!server.supported) warnings.push("version_unsupported");
        if (!server.canCreateRoles) missingPermissions.add("postgres_create_role");
        if (!server.canTerminateSessions) missingPermissions.add("postgres_signal_backend");
        if (server.yandexManaged) {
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
          if (!role.canAdminister) {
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
        const result = {
          reachable: true as const,
          version: this.scrub(server.version),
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
        this.config.auth?.provider === "aws_rds_iam" &&
        error instanceof ConnectorSecretRejectedError
      ) {
        return {
          reachable: !(error instanceof MissingAwsIamCredentialsError),
          missingPermissions: ["authentication"],
          warnings: ["credentials_rejected"],
          error: { code: "system_denied" },
          credentialsRejected: true,
        };
      }
      throw error;
    }
  }

  listObjects(): Promise<readonly ExternalObject[]> {
    return this.withClient((client) => readObjects(client, [...this.groups]));
  }

  async listMembers(object: string): Promise<readonly ExternalMember[]> {
    const group = this.groupName(object);
    return this.withClient((client) => readMembers(client, group));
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
    const name = postgresRoleName.safeParse(raw);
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

  async ensureAccount(person: ConnectorPerson): Promise<AccountResult> {
    const name = this.accountName(person.login).toLowerCase();
    this.requireUnprotectedAccount(name);
    const account = { externalId: name, login: name };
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

  async grant(account: ConnectorAccount, ref: ExternalRef): Promise<MutationResult> {
    const group = this.groupName(ref.object);
    const name = this.accountName(account.externalId);
    this.requireUnprotectedAccount(name);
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

  async revoke(account: ConnectorAccount, ref: ExternalRef): Promise<MutationResult> {
    const group = this.groupName(ref.object);
    const name = this.accountName(account.externalId);
    this.requireAccountTarget(name);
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
}

export function createPostgresConnector(
  context: ConnectorContext,
  options?: PostgresConnectorOptions,
): PostgresConnector {
  return new PostgresConnector(
    postgresConnectionSchema.parse(context.connection),
    context,
    options?.clock ?? systemClock,
  );
}
