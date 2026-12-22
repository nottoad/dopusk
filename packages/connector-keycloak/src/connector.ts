import { type ClockLike, systemClock } from "@dopusk/config";
import {
  type AccountResult,
  type ConnectionCheck,
  type ConnectionCheckPermission,
  type ConnectionCheckWarning,
  type Connector,
  type ConnectorAccount,
  type ConnectorContext,
  ConnectorError,
  type ConnectorErrorKind,
  type ConnectorErrorReason,
  type ConnectorPerson,
  type ConnectorSchema,
  ConnectorSecretRejectedError,
  type DirectRoleRemovalRemaining,
  type DirectRoleRemovalResult,
  type ExternalMember,
  type ExternalObject,
  type GrantOptions,
  type MutationResult,
  type TargetedDirectRoleRemovalResult,
} from "@dopusk/connector-kit";
import { getAppLogger, scrubString } from "@dopusk/observability";
import {
  type GroupLinkAttrs,
  type KeycloakLinkClient,
  listClientLinks,
  resolveGroupLink,
} from "./links";
import {
  canonicalRoleName,
  createKeycloakConnectorSchema,
  DEFAULT_ACTION_LIFESPAN_SECONDS,
  DEFAULT_PERSON_ATTRIBUTES,
  IAM_SUBJECT_AMBIGUOUS_SNAPSHOT_KEY,
  IAM_SUBJECT_ID_SNAPSHOT_KEY,
  isKeycloakRoleForbidden,
  type KeycloakClientRoleRef,
  type KeycloakConnectionConfig,
  type KeycloakDirectRolesMode,
  type KeycloakExternalRef,
  type KeycloakNameFormat,
  type KeycloakRoleTarget,
  keycloakConnectionSchema,
  type ParsedKeycloakForbiddenRoles,
  type ParsedKeycloakPersonAttributes,
  parseDirectRoleId,
  parseFullName,
} from "./schema";

const DEFAULT_PAGE_SIZE = 100;
// Consecutive non-empty pages without new items before pagination is treated as stuck.
const MAX_STALE_PAGES = 3;
// How far the connection check looks for an account the service client may manage.
const USER_SAMPLE_SIZE = 20;
const USER_SCAN_LIMIT = 1000;
const DEFAULT_TIMEOUT_MS = 15_000;
const MIN_SUPPORTED_VERSION: readonly [number, number, number] = [26, 8, 2];

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface KeycloakConnectorOptions {
  readonly pageSize?: number;
  readonly timeoutMs?: number;
  readonly clock?: ClockLike;
  readonly fetch?: FetchLike;
  readonly protectedAccounts?: readonly string[];
}

export class KeycloakSecretRejectedError extends ConnectorSecretRejectedError {
  constructor(technical: string) {
    super(technical);
    this.name = "KeycloakSecretRejectedError";
  }
}

export type KeycloakRemainingDirectRole = DirectRoleRemovalRemaining;

export type KeycloakDirectRoleRemovalResult = DirectRoleRemovalResult;

interface TokenCacheEntry {
  readonly token: string;
  readonly refreshAtMs: number;
}

interface KeycloakTokenResponse {
  readonly access_token?: string;
  readonly expires_in?: number;
}

interface KeycloakRealmRep {
  readonly adminPermissionsEnabled?: boolean;
  readonly smtpServer?: Readonly<Record<string, string>>;
  readonly defaultRole?: KeycloakRoleRep;
}

interface KeycloakServerInfoRep {
  readonly systemInfo?: {
    readonly version?: string;
  };
  readonly features?: ReadonlyArray<{
    readonly name?: string;
    readonly enabled?: boolean;
  }>;
}

interface KeycloakGroupRep {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly parentId?: string;
  readonly subGroupCount?: number;
  readonly subGroups?: readonly KeycloakGroupRep[];
  readonly realmRoles?: readonly string[];
  readonly clientRoles?: Readonly<Record<string, readonly string[]>>;
  readonly access?: {
    readonly view?: boolean;
    readonly viewMembers?: boolean;
    readonly manageMembership?: boolean;
  };
}

interface ListedGroup {
  readonly group: KeycloakGroupRep;
  readonly parentPath: string | undefined;
}

interface KeycloakRoleRep {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly composite?: boolean;
  readonly clientRole?: boolean;
  readonly containerId?: string;
}

interface ListedRole {
  readonly rep: KeycloakRoleRep;
  readonly key: string;
  readonly target: KeycloakRoleTarget;
  readonly clientUuid?: string;
}

interface KeycloakClientRep extends KeycloakLinkClient {
  readonly id: string;
}

interface KeycloakClientMappingsRep {
  readonly id: string;
  readonly client: string;
  readonly mappings?: readonly KeycloakRoleRep[];
}

interface KeycloakRoleMappingsRep {
  readonly realmMappings?: readonly KeycloakRoleRep[];
  readonly clientMappings?: Readonly<Record<string, KeycloakClientMappingsRep>>;
}

interface DirectRoleRemovalPlan {
  readonly realmToRemove: readonly KeycloakRoleRep[];
  readonly clientsToRemove: ReadonlyArray<{
    readonly clientId: string;
    readonly clientUuid: string;
    readonly roles: readonly KeycloakRoleRep[];
  }>;
}

interface KeycloakUserRep {
  readonly id: string;
  readonly username: string;
  readonly email?: string;
  readonly emailVerified?: boolean;
  readonly enabled?: boolean;
  readonly firstName?: string;
  readonly lastName?: string;
  readonly attributes?: Readonly<Record<string, unknown>>;
  readonly requiredActions?: readonly string[];
  readonly access?: {
    readonly view?: boolean;
    readonly manage?: boolean;
    readonly mapRoles?: boolean;
  };
}

function parseVersionTuple(raw: string): readonly [number, number, number] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(raw.trim());
  if (!match) {
    return null;
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isVersionBelow(version: string, minimum: readonly [number, number, number]): boolean {
  const parsed = parseVersionTuple(version);
  if (!parsed) {
    return false;
  }
  for (let i = 0; i < 3; i += 1) {
    const actual = parsed[i] ?? 0;
    const min = minimum[i] ?? 0;
    if (actual < min) return true;
    if (actual > min) return false;
  }
  return false;
}

function roleKey(role: KeycloakRoleTarget): string {
  const name = canonicalRoleName(role.name);
  return role.kind === "realm"
    ? `realm:${name}`
    : `client:${canonicalRoleName(role.client)}:${name}`;
}

function encodeGroupPath(groupPath: string): string {
  const trimmed = groupPath.trim();
  if (!trimmed.startsWith("/") || trimmed.endsWith("/") || trimmed.length < 2) {
    throw new ConnectorError(
      "permanent",
      "group_missing",
      `Invalid Keycloak group path "${groupPath}"`,
    );
  }
  const segments = trimmed.slice(1).split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new ConnectorError(
      "permanent",
      "group_missing",
      `Invalid Keycloak group path "${groupPath}"`,
    );
  }
  return segments.map((segment) => encodeURIComponent(segment)).join("/");
}

function withPagination(path: string, first: number, max: number): string {
  const separator = path.includes("?") ? "&" : "?";
  return `${path}${separator}first=${first}&max=${max}`;
}

function paginationItemKey(item: unknown): string {
  if (typeof item === "object" && item !== null && "id" in item) {
    const id = (item as { id?: unknown }).id;
    if (typeof id === "string" && id.length > 0) {
      return `id:${id}`;
    }
  }
  return `json:${JSON.stringify(item)}`;
}

function normalizeGroupRealmRoles(realmRoles: readonly string[] | undefined): string[] {
  return [...new Set((realmRoles ?? []).map(canonicalRoleName))];
}

function normalizeGroupClientRoles(
  clientRoles: Readonly<Record<string, readonly string[]>> | undefined,
): KeycloakClientRoleRef[] {
  const rolesByClient = new Map<string, Set<string>>();
  for (const [client, roles] of Object.entries(clientRoles ?? {})) {
    const canonicalClient = canonicalRoleName(client);
    const names = rolesByClient.get(canonicalClient) ?? new Set<string>();
    for (const role of roles) {
      names.add(canonicalRoleName(role));
    }
    rolesByClient.set(canonicalClient, names);
  }
  const out: KeycloakClientRoleRef[] = [];
  for (const client of [...rolesByClient.keys()].sort()) {
    for (const role of [...(rolesByClient.get(client) ?? [])].sort()) {
      out.push({ client, role });
    }
  }
  return out;
}

function readUserAttribute(
  attributes: Readonly<Record<string, unknown>> | undefined,
  attrName: string,
): string | undefined {
  if (!attributes || !Object.hasOwn(attributes, attrName)) {
    return undefined;
  }
  const raw = attributes[attrName];
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string" && item.trim().length > 0) {
        return item.trim();
      }
    }
  }
  return undefined;
}

// An attribute is a list in Keycloak; it holds the value only when the list is exactly that value.
function holdsOnlyValue(
  attributes: Readonly<Record<string, unknown>> | undefined,
  attrName: string,
  value: string,
): boolean {
  const raw = attributes?.[attrName];
  return Array.isArray(raw) && raw.length === 1 && raw[0] === value;
}

// The value names a database account: it is exported exactly as stored, and only when it is the
// only one. Picking one of several would let the order of the list decide. Several values are kept
// under their own key, so an ID that is also among them still counts as held by this account.
function readIamSubjectAttrs(
  attributes: Readonly<Record<string, unknown>> | undefined,
  attrName: string,
): Record<string, unknown> {
  if (!attributes || !Object.hasOwn(attributes, attrName)) {
    return {};
  }
  const raw = attributes[attrName];
  const values: unknown[] = Array.isArray(raw) ? raw : [raw];
  if (values.length > 1) {
    return { [IAM_SUBJECT_AMBIGUOUS_SNAPSHOT_KEY]: values };
  }
  const [value] = values;
  return typeof value === "string" ? { [IAM_SUBJECT_ID_SNAPSHOT_KEY]: value } : {};
}

function extractClientSecret(secrets: Readonly<Record<string, string>>): string {
  const raw = secrets.clientSecretEnv ?? secrets.clientSecret;
  if (!raw || raw.trim() === "") {
    throw new ConnectorError(
      "permanent",
      "system_denied",
      "Keycloak connector client secret is missing",
    );
  }
  return raw;
}

export class KeycloakConnector implements Connector<KeycloakExternalRef> {
  private readonly baseUrl: string;
  private readonly realm: string;
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly forbiddenRoles: ParsedKeycloakForbiddenRoles;
  private readonly personAttributes: ParsedKeycloakPersonAttributes;
  private readonly protectedAccounts: ReadonlySet<string>;
  private readonly actionLifespanSeconds: number;
  private readonly nameFormat: KeycloakNameFormat;
  private readonly directRolesMode: KeycloakDirectRolesMode;
  private readonly directRolesKeep: ReadonlySet<string>;
  private readonly schema: ConnectorSchema<KeycloakExternalRef>;
  private readonly pageSize: number;
  private readonly timeoutMs: number;
  private readonly clock: ClockLike;
  private readonly fetchImpl: FetchLike;
  private readonly sensitiveSecrets: readonly string[];

  private currentToken: string | null = null;
  private cachedToken: TokenCacheEntry | null = null;
  private inFlightToken: Promise<string> | null = null;

  constructor(context: ConnectorContext, options: KeycloakConnectorOptions = {}) {
    this.clientSecret = extractClientSecret(context.secrets);
    const secrets = new Set<string>([this.clientSecret]);
    for (const value of Object.values(context.secrets)) {
      if (value.trim() !== "") {
        secrets.add(value);
      }
    }
    this.sensitiveSecrets = [...secrets];

    const parsedConn = keycloakConnectionSchema.safeParse(context.connection);
    if (!parsedConn.success) {
      const summary = parsedConn.error.issues
        .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
        .join("; ");
      throw new ConnectorError(
        "permanent",
        "unknown",
        this.scrub(`Invalid Keycloak connection configuration: ${summary}`),
      );
    }

    const conn: KeycloakConnectionConfig = parsedConn.data;
    this.baseUrl = conn.baseUrl;
    this.realm = conn.realm;
    this.clientId = conn.clientId;
    this.forbiddenRoles = conn.forbiddenRoles ?? { realm: [], clients: {} };
    this.personAttributes = conn.personAttributes ?? { ...DEFAULT_PERSON_ATTRIBUTES };
    const protectedSet = new Set<string>();
    for (const account of [
      ...(conn.protectedAccounts ?? []),
      ...(options.protectedAccounts ?? []),
    ]) {
      const normalized = account.trim().toLowerCase();
      if (normalized.length > 0) {
        protectedSet.add(normalized);
      }
    }
    this.protectedAccounts = protectedSet;
    this.actionLifespanSeconds = conn.actionLifespanSeconds ?? DEFAULT_ACTION_LIFESPAN_SECONDS;
    this.nameFormat = conn.nameFormat ?? "lastFirst";
    this.directRolesMode = conn.directRoles?.mode ?? "remove";
    this.directRolesKeep = new Set(conn.directRoles?.keep ?? []);
    this.schema = createKeycloakConnectorSchema(conn);
    this.pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.clock = options.clock ?? systemClock;
    this.fetchImpl = options.fetch ?? fetch;
  }

  describe(): ConnectorSchema<KeycloakExternalRef> {
    return this.schema;
  }

  async check(): Promise<ConnectionCheck> {
    const warnings: ConnectionCheckWarning[] = [];
    const missingPermissions: ConnectionCheckPermission[] = [];
    let version: string | undefined;
    let reachable = true;

    const handleProbeFailure = async (
      res: Response,
      permission?: ConnectionCheckPermission,
    ): Promise<ConnectionCheck | null> => {
      await res.body?.cancel().catch(() => {});
      if (res.status >= 500 || res.status === 429) {
        return {
          reachable: false,
          error: { code: "system_unavailable" },
          version,
          missingPermissions,
          warnings: [...warnings, "server_error"],
        };
      }
      if (res.status === 401 || res.status === 403) {
        if (res.status === 401) {
          reachable = false;
          warnings.push("response_forbidden");
        }
        if (permission) {
          missingPermissions.push(permission);
        } else if (res.status === 403) {
          warnings.push("response_forbidden");
        }
        return null;
      }
      warnings.push("unexpected_response");
      return null;
    };

    try {
      await this.getAccessToken();
      const serverInfoRes = await this.rawFetch(`${this.baseUrl}/admin/serverinfo`, {
        method: "GET",
      });
      if (serverInfoRes.ok) {
        const info = (await serverInfoRes.json()) as KeycloakServerInfoRep;
        // Keycloak 26 omits systemInfo.version for a client without view-system, the expected
        // minimal set of rights, so a missing version is not a warning.
        if (info.systemInfo?.version) {
          version = info.systemInfo.version;
          if (isVersionBelow(version, MIN_SUPPORTED_VERSION)) {
            warnings.push("version_unsupported");
          }
        }
        const fgapV2 = info.features?.find((f) => f.name === "ADMIN_FINE_GRAINED_AUTHZ_V2");
        if (fgapV2 && fgapV2.enabled === false) {
          warnings.push("fine_grained_permissions_disabled");
        }
      } else {
        const abort = await handleProbeFailure(serverInfoRes);
        if (abort) {
          return abort;
        }
      }

      const realmRes = await this.realmFetch("", { method: "GET" });
      if (realmRes.status === 404) {
        await realmRes.body?.cancel().catch(() => {});
        return {
          reachable: false,
          error: { code: "system_unavailable" },
          version,
          missingPermissions,
          warnings: [...warnings, "realm_not_found"],
        };
      }
      if (realmRes.ok) {
        const realmRep = (await realmRes.json()) as KeycloakRealmRep;
        if (realmRep.adminPermissionsEnabled !== true) {
          warnings.push("admin_permissions_disabled");
        }
      } else {
        const abort = await handleProbeFailure(realmRes, "realm_view");
        if (abort) {
          return abort;
        }
      }

      const groupsRes = await this.realmFetch("/groups?first=0&max=1", { method: "GET" });
      if (groupsRes.ok) {
        const groups = (await groupsRes.json()) as KeycloakGroupRep[];
        const sampleGroup = groups[0];
        if (sampleGroup) {
          if (sampleGroup.access?.viewMembers === false) {
            missingPermissions.push("groups_view_members");
          } else {
            const membersRes = await this.realmFetch(
              `/groups/${encodeURIComponent(sampleGroup.id)}/members?first=0&max=1`,
              { method: "GET" },
            );
            if (!membersRes.ok) {
              const abort = await handleProbeFailure(membersRes, "groups_view_members");
              if (abort) {
                return abort;
              }
            } else {
              await membersRes.body?.cancel().catch(() => {});
            }
          }
          if (sampleGroup.access?.manageMembership === false) {
            missingPermissions.push("groups_manage_memberships");
          }
        }
      } else {
        const abort = await handleProbeFailure(groupsRes, "groups_view");
        if (abort) {
          return abort;
        }
      }

      for (const probe of [
        { path: "/roles?first=0&max=1", permission: "roles_view" },
        { path: "/clients?first=0&max=1", permission: "clients_view" },
      ] as const) {
        const res = await this.realmFetch(probe.path, { method: "GET" });
        if (!res.ok) {
          const abort = await handleProbeFailure(res, probe.permission);
          if (abort) {
            return abort;
          }
        } else {
          await res.body?.cancel().catch(() => {});
        }
      }

      const usersRes = await this.realmFetch(
        withPagination("/users", 0, this.directRolesMode === "remove" ? USER_SAMPLE_SIZE : 1),
        { method: "GET" },
      );
      if (!usersRes.ok) {
        const abort = await handleProbeFailure(usersRes, "users_view");
        if (abort) {
          return abort;
        }
      } else if (this.directRolesMode === "remove") {
        const sample = (await usersRes.json()) as KeycloakUserRep[];
        let abort: ConnectionCheck | null = null;
        const read = async <T>(path: string): Promise<T | undefined> => {
          if (abort) {
            return undefined;
          }
          const res = await this.realmFetch(path, { method: "GET" });
          if (res.ok) {
            return (await res.json()) as T;
          }
          abort = await handleProbeFailure(res);
          return undefined;
        };
        const mayReadClients = reachable && !missingPermissions.includes("clients_view");
        const mapRoles = await this.probeUserRoleMapping(sample, read, mayReadClients);
        if (abort) {
          return abort;
        }
        if (mapRoles === false) {
          missingPermissions.push("users_map_roles");
        }
      } else {
        await usersRes.body?.cancel().catch(() => {});
      }
    } catch (error) {
      const credentialsRejected = error instanceof KeycloakSecretRejectedError;
      const denied = error instanceof ConnectorError && error.reason === "system_denied";
      return {
        reachable: false,
        error: { code: denied ? "system_denied" : "system_unavailable" },
        ...(credentialsRejected ? { credentialsRejected: true } : {}),
        ...(version !== undefined ? { version } : {}),
        missingPermissions,
        warnings: [
          ...warnings,
          credentialsRejected
            ? "credentials_rejected"
            : denied
              ? "response_forbidden"
              : "no_response",
        ],
      };
    }

    const details = { ...(version !== undefined ? { version } : {}), warnings };
    if (!reachable || missingPermissions.length > 0) {
      return { ...details, reachable, missingPermissions, error: { code: "system_denied" } };
    }
    return { ...details, reachable: true, missingPermissions: [] };
  }

  // Whether the client holds Users:map-roles; undefined when no account can tell.
  // dopusk-users-deny-protected denies manage together with map-roles, so only an account the
  // client may manage speaks for the realm-wide permission: a protected one, the client's own
  // service account included, proves nothing.
  private async probeUserRoleMapping(
    sample: readonly KeycloakUserRep[],
    read: <T>(path: string) => Promise<T | undefined>,
    mayReadClients: boolean,
  ): Promise<boolean | undefined> {
    const manageable = (user: KeycloakUserRep | undefined) => user?.access?.manage === true;
    const readUser = (id: string) => read<KeycloakUserRep>(`/users/${encodeURIComponent(id)}`);
    let account = sample.find(manageable);
    if (!account && mayReadClients) {
      // The user listing leaves service accounts out.
      const clients = await read<KeycloakClientRep[]>(
        `/clients?clientId=${encodeURIComponent(this.clientId)}`,
      );
      const client = Array.isArray(clients)
        ? clients.find((entry) => entry.clientId === this.clientId)
        : undefined;
      const own =
        client &&
        (await read<KeycloakUserRep>(
          `/clients/${encodeURIComponent(client.id)}/service-account-user`,
        ));
      const detail = own?.id ? await readUser(own.id) : undefined;
      account = manageable(detail) ? detail : undefined;
    }
    if (!account && sample.length === USER_SAMPLE_SIZE) {
      for (let first = sample.length; first < USER_SCAN_LIMIT; first += this.pageSize) {
        const page = await read<KeycloakUserRep[]>(withPagination("/users", first, this.pageSize));
        account = page?.find(manageable);
        if (account || !page || page.length < this.pageSize) {
          break;
        }
      }
    }
    if (!account) {
      return undefined;
    }
    // The listing carries only access.manage.
    return account.access?.mapRoles ?? (await readUser(account.id))?.access?.mapRoles;
  }

  async listObjects(): Promise<readonly ExternalObject[]> {
    const objects: ExternalObject[] = [];

    const groups = await this.listAllGroups();
    const { clients, listedRoles } = await this.listRoles();
    const clientLinks = listClientLinks(clients, this.clientId);
    const groupLinks = new Map<string, GroupLinkAttrs>();
    for (const { group, parentPath } of groups) {
      const link = resolveGroupLink(
        group.clientRoles,
        clientLinks,
        parentPath === undefined ? undefined : groupLinks.get(parentPath),
      );
      groupLinks.set(group.path, link);
      objects.push({
        kind: "group",
        externalId: group.path,
        name: group.name,
        attrs: {
          id: group.id,
          path: group.path,
          realmRoles: normalizeGroupRealmRoles(group.realmRoles),
          clientRoles: normalizeGroupClientRoles(group.clientRoles),
          ...link,
        },
      });
    }

    const { forbidden: forbiddenRoleKeys, compositeRoles: compositeRolesByKey } =
      await this.resolveRoleGraph(listedRoles, clients, {
        expandAllComposites: this.directRolesMode !== "ignore",
      });

    let defaultRoleId: string | undefined;
    let defaultRoleNameKey: string | undefined;
    const defaultRoleKeys = new Set<string>();
    if (this.directRolesMode !== "ignore") {
      const realm = await this.realmRequestJson<KeycloakRealmRep>("", { method: "GET" });
      defaultRoleId = realm?.defaultRole?.id;
      defaultRoleNameKey = realm?.defaultRole?.name
        ? roleKey({ kind: "realm", name: realm.defaultRole.name })
        : undefined;
    }
    const isDefaultListedRole = (listed: ListedRole): boolean => {
      if (this.directRolesMode === "ignore") {
        return false;
      }
      if (defaultRoleId !== undefined) {
        return listed.rep.id === defaultRoleId;
      }
      return defaultRoleNameKey !== undefined && listed.key === defaultRoleNameKey;
    };

    // Roles whose names differ only by surrounding spaces share one canonical key and become one
    // snapshot role, forbidden if any of them is; its details come from the role spelled exactly
    // like the canonical name, which is the one a grant of that name reaches.
    const rolesByKey = new Map<string, ListedRole[]>();
    for (const listed of listedRoles) {
      rolesByKey.set(listed.key, [...(rolesByKey.get(listed.key) ?? []), listed]);
      if (isDefaultListedRole(listed)) {
        defaultRoleKeys.add(listed.key);
      }
    }
    for (const [key, sameKey] of rolesByKey) {
      const listed =
        sameKey.find(({ rep }) => rep.name === canonicalRoleName(rep.name)) ?? sameKey[0];
      if (!listed) {
        continue;
      }
      const { rep: role, target } = listed;
      const roleName = canonicalRoleName(role.name);
      const client = target.kind === "client" ? canonicalRoleName(target.client) : undefined;
      const isDefaultRole =
        this.directRolesMode !== "ignore" && sameKey.some((entry) => isDefaultListedRole(entry));
      const compositeRoles =
        this.directRolesMode !== "ignore" ? compositeRolesByKey.get(key) : undefined;
      objects.push({
        kind: "role",
        externalId: key,
        name: client === undefined ? roleName : `${client}:${roleName}`,
        attrs: {
          id: role.id,
          ...(client === undefined ? { scope: "realm" } : { scope: "client", client }),
          role: roleName,
          composite: Boolean(role.composite),
          forbidden: forbiddenRoleKeys.has(key),
          ...(isDefaultRole ? { isDefaultRole: true } : {}),
          ...(compositeRoles && compositeRoles.length > 0 ? { compositeRoles } : {}),
          ...(role.description ? { description: role.description } : {}),
        },
      });
    }

    const directRolesByUserId = new Map<string, Set<string>>();
    if (this.directRolesMode !== "ignore") {
      for (const listed of listedRoles) {
        if (isDefaultListedRole(listed) || defaultRoleKeys.has(listed.key)) {
          continue;
        }
        const path =
          listed.target.kind === "realm"
            ? `/roles/${encodeURIComponent(listed.rep.name)}/users`
            : `/clients/${encodeURIComponent(listed.clientUuid ?? "")}/roles/${encodeURIComponent(listed.rep.name)}/users`;
        const holders = await this.paginate<KeycloakUserRep>(path);
        for (const holder of holders) {
          if (!holder?.id) {
            continue;
          }
          const roles = directRolesByUserId.get(holder.id) ?? new Set<string>();
          roles.add(listed.key);
          directRolesByUserId.set(holder.id, roles);
        }
      }
    }

    const tokenAccount = await this.getServiceAccountUser();
    const users = await this.paginate<KeycloakUserRep>("/users?briefRepresentation=false");
    if (!users.some((user) => user.id === tokenAccount.id)) {
      users.push(tokenAccount);
    }
    for (const user of users) {
      const title = readUserAttribute(user.attributes, this.personAttributes.title);
      const team = readUserAttribute(user.attributes, this.personAttributes.team);
      const iamSubjectAttr = this.personAttributes.yandexIamSubjectId;
      const iamSubject =
        iamSubjectAttr === undefined ? {} : readIamSubjectAttrs(user.attributes, iamSubjectAttr);
      const directRoles =
        this.directRolesMode !== "ignore"
          ? [...(directRolesByUserId.get(user.id) ?? [])]
              .filter((key) => !defaultRoleKeys.has(key))
              .sort()
          : undefined;
      objects.push({
        kind: "account",
        externalId: user.id,
        name: user.username,
        attrs: {
          login: user.username,
          ...(user.id === tokenAccount.id ? { tokenAccount: true } : {}),
          enabled: Boolean(user.enabled),
          emailVerified: Boolean(user.emailVerified),
          ...(user.email !== undefined ? { email: user.email } : {}),
          ...(user.firstName !== undefined ? { firstName: user.firstName } : {}),
          ...(user.lastName !== undefined ? { lastName: user.lastName } : {}),
          ...(title !== undefined ? { title } : {}),
          ...(team !== undefined ? { team } : {}),
          ...iamSubject,
          ...(directRoles && directRoles.length > 0 ? { directRoles } : {}),
        },
      });
    }

    return objects;
  }

  private async listRoles(): Promise<{ clients: KeycloakClientRep[]; listedRoles: ListedRole[] }> {
    const realmRoles = await this.paginate<KeycloakRoleRep>("/roles");
    const listedRoles: ListedRole[] = realmRoles.map((rep) => ({
      rep,
      key: roleKey({ kind: "realm", name: rep.name }),
      target: { kind: "realm", name: rep.name },
    }));
    const clients = await this.paginate<KeycloakClientRep>("/clients");
    for (const client of clients) {
      const roles = await this.paginate<KeycloakRoleRep>(
        `/clients/${encodeURIComponent(client.id)}/roles`,
      );
      for (const rep of roles) {
        const target: KeycloakRoleTarget = {
          kind: "client",
          client: client.clientId,
          name: rep.name,
        };
        listedRoles.push({ rep, key: roleKey(target), target, clientUuid: client.id });
      }
    }
    return { clients, listedRoles };
  }

  private async assertMembershipGroupAllowed(
    group: KeycloakGroupRep,
    groupPath: string,
  ): Promise<void> {
    const targets: KeycloakRoleTarget[] = [];
    const visited = new Set<string>();
    let current: KeycloakGroupRep | undefined = group;
    while (current) {
      if (visited.has(current.id)) {
        throw new ConnectorError(
          "retryable",
          "unknown",
          this.scrub(`Keycloak group "${groupPath}" has a cyclic parent chain`),
        );
      }
      visited.add(current.id);
      for (const name of normalizeGroupRealmRoles(current.realmRoles)) {
        targets.push({ kind: "realm", name });
      }
      for (const { client, role } of normalizeGroupClientRoles(current.clientRoles)) {
        targets.push({ kind: "client", client, name: role });
      }
      const parentId: string | undefined = current.parentId;
      if (parentId) {
        current = await this.realmRequestJson<KeycloakGroupRep>(
          `/groups/${encodeURIComponent(parentId)}?briefRepresentation=false`,
          { method: "GET", notFoundReason: "unknown", notFoundKind: "retryable" },
        );
      } else {
        // A group without parentId must be top-level; its path is its name, with slashes in the
        // name possibly escaped as "~/" by Keycloak.
        const rootPath = `/${current.name}`;
        const escapedRootPath = `/${current.name.replaceAll("/", "~/")}`;
        if (current.path !== rootPath && current.path !== escapedRootPath) {
          throw new ConnectorError(
            "retryable",
            "unknown",
            this.scrub(`Keycloak group "${groupPath}" is nested but reports no parentId`),
          );
        }
        current = undefined;
      }
    }
    if (targets.length === 0) return;
    const deny = () => {
      throw new ConnectorError(
        "permanent",
        "system_denied",
        `Keycloak group "${groupPath}" has privileged roles`,
      );
    };
    if (targets.some((target) => isKeycloakRoleForbidden(target, this.forbiddenRoles))) deny();
    const { clients, listedRoles } = await this.listRoles();
    const listedKeys = new Set(listedRoles.map((role) => role.key));
    if (targets.some((target) => !listedKeys.has(roleKey(target)))) {
      throw new ConnectorError(
        "retryable",
        "unknown",
        `Cannot verify roles of Keycloak group "${groupPath}"`,
      );
    }
    const forbidden = await this.resolveForbiddenRoleKeys(listedRoles, clients);
    if (targets.some((target) => forbidden.has(roleKey(target)))) deny();
  }

  // A composite role grants everything inside it, so a role containing a forbidden role,
  // however deep, is forbidden too. Children are read here because the API has no network.
  private async resolveRoleGraph(
    listedRoles: readonly ListedRole[],
    clients: readonly KeycloakClientRep[],
    options: { readonly expandAllComposites: boolean },
  ): Promise<{
    readonly forbidden: ReadonlySet<string>;
    readonly compositeRoles: ReadonlyMap<string, readonly string[]>;
  }> {
    const forbidden = new Set<string>();
    for (const { key, target } of listedRoles) {
      if (isKeycloakRoleForbidden(target, this.forbiddenRoles)) {
        forbidden.add(key);
      }
    }
    const clientIdByUuid = new Map(clients.map((client) => [client.id, client.clientId]));
    const childKeys = new Map<string, string[]>();
    for (const { rep, key } of listedRoles) {
      if (!rep.composite || (!options.expandAllComposites && forbidden.has(key))) {
        continue;
      }
      const children = await this.realmRequestJson<KeycloakRoleRep[]>(
        `/roles-by-id/${encodeURIComponent(rep.id)}/composites`,
        { method: "GET" },
      );
      if (!Array.isArray(children)) {
        throw new ConnectorError(
          "retryable",
          "unknown",
          this.scrub(`Unexpected non-array response from Keycloak for composites of ${key}`),
        );
      }
      childKeys.set(key, [
        ...(childKeys.get(key) ?? []),
        ...children.map((child) =>
          child.clientRole
            ? roleKey({
                kind: "client",
                client: clientIdByUuid.get(child.containerId ?? "") ?? child.containerId ?? "",
                name: child.name,
              })
            : roleKey({ kind: "realm", name: child.name }),
        ),
      ]);
    }
    for (let changed = true; changed; ) {
      changed = false;
      for (const [key, children] of childKeys) {
        if (!forbidden.has(key) && children.some((child) => forbidden.has(child))) {
          forbidden.add(key);
          changed = true;
        }
      }
    }
    const compositeRoles = new Map<string, readonly string[]>();
    if (options.expandAllComposites) {
      for (const rootKey of childKeys.keys()) {
        const visited = new Set<string>([rootKey]);
        const queue = [...(childKeys.get(rootKey) ?? [])];
        while (queue.length > 0) {
          const child = queue.shift();
          if (!child || visited.has(child)) {
            continue;
          }
          visited.add(child);
          for (const grandChild of childKeys.get(child) ?? []) {
            if (!visited.has(grandChild)) {
              queue.push(grandChild);
            }
          }
        }
        visited.delete(rootKey);
        if (visited.size > 0) {
          compositeRoles.set(rootKey, [...visited].sort());
        }
      }
    }
    return { forbidden, compositeRoles };
  }

  private async resolveForbiddenRoleKeys(
    listedRoles: readonly ListedRole[],
    clients: readonly KeycloakClientRep[],
  ): Promise<ReadonlySet<string>> {
    const { forbidden } = await this.resolveRoleGraph(listedRoles, clients, {
      expandAllComposites: false,
    });
    return forbidden;
  }

  private async getServiceAccountUser(): Promise<KeycloakUserRep> {
    const clients = await this.realmRequestJson<KeycloakClientRep[]>(
      `/clients?clientId=${encodeURIComponent(this.clientId)}`,
      { method: "GET" },
    );
    const client = Array.isArray(clients)
      ? clients.find((entry) => entry.clientId === this.clientId)
      : undefined;
    if (!client) {
      throw new ConnectorError("permanent", "system_denied", "Keycloak service client is missing");
    }
    const user = await this.realmRequestJson<KeycloakUserRep>(
      `/clients/${encodeURIComponent(client.id)}/service-account-user`,
      { method: "GET" },
    );
    if (!user?.id || !user.username) {
      throw new ConnectorError("retryable", "unknown", "Keycloak service account is missing");
    }
    return user;
  }

  async getTokenAccount(): Promise<
    ConnectorAccount & { readonly login: string; readonly email?: string }
  > {
    const user = await this.getServiceAccountUser();
    return {
      externalId: user.id,
      login: user.username,
      ...(user.email !== undefined ? { email: user.email } : {}),
    };
  }

  private async assertNotTokenAccount(account: ConnectorAccount): Promise<void> {
    const tokenAccount = await this.getTokenAccount();
    if (
      tokenAccount.externalId === account.externalId ||
      (account.login !== undefined &&
        account.login.trim().toLowerCase() === tokenAccount.login.trim().toLowerCase())
    ) {
      throw new ConnectorError(
        "permanent",
        "protected_account",
        "Keycloak service account is protected",
      );
    }
  }

  async listMembers(object: string): Promise<readonly ExternalMember[]> {
    const group = await this.resolveGroupByPath(object);
    const members = await this.paginate<KeycloakUserRep>(
      `/groups/${encodeURIComponent(group.id)}/members`,
    );
    return members.map((member) => ({
      account: {
        externalId: member.id,
        login: member.username,
      },
      attrs: {},
    }));
  }

  async grant(
    account: ConnectorAccount,
    ref: KeycloakExternalRef,
    _options?: GrantOptions,
  ): Promise<MutationResult> {
    if (!account.externalId || account.externalId.trim() === "") {
      throw new ConnectorError("permanent", "account_missing", "Keycloak user ID is required");
    }
    await this.assertNotTokenAccount(account);
    const group = await this.resolveGroupByPath(ref.object);
    await this.assertMembershipGroupAllowed(group, ref.object);
    const alreadyMember = await this.isUserMemberOfGroup(account.externalId, group.id);
    if (alreadyMember) {
      return { result: "already" };
    }
    await this.realmRequestVoid(
      `/users/${encodeURIComponent(account.externalId)}/groups/${encodeURIComponent(group.id)}`,
      { method: "PUT" },
    );
    return { result: "changed" };
  }

  async revoke(account: ConnectorAccount, ref: KeycloakExternalRef): Promise<MutationResult> {
    if (!account.externalId || account.externalId.trim() === "") {
      throw new ConnectorError("permanent", "account_missing", "Keycloak user ID is required");
    }
    await this.assertNotTokenAccount(account);
    let groupId: string | undefined;
    let isMember = false;
    let group: KeycloakGroupRep | undefined;
    try {
      group = await this.resolveGroupByPath(ref.object);
    } catch (error) {
      // A missing group holds no membership, but direct item roles may still remain on the account.
      if (!(error instanceof ConnectorError && error.reason === "group_missing")) {
        throw error;
      }
    }
    if (group) {
      await this.assertMembershipGroupAllowed(group, ref.object);
      try {
        isMember = await this.isUserMemberOfGroup(account.externalId, group.id);
      } catch (error) {
        // A missing account holds neither memberships nor direct roles.
        if (error instanceof ConnectorError && error.reason === "account_missing") {
          return { result: "already" };
        }
        throw error;
      }
      groupId = group.id;
    }

    // Read direct role mappings before mutating membership so a transient read failure leaves
    // membership intact and a retry reports `changed` rather than `already`.
    const directRolePlan = await this.planDirectRoleRemovals(account, ref);

    let membershipRemoved = false;
    if (groupId && isMember) {
      try {
        await this.realmRequestVoid(
          `/users/${encodeURIComponent(account.externalId)}/groups/${encodeURIComponent(groupId)}`,
          { method: "DELETE" },
        );
        membershipRemoved = true;
      } catch (error) {
        if (error instanceof ConnectorError && error.reason === "account_missing") {
          return { result: "already" };
        }
        if (!(error instanceof ConnectorError && error.reason === "group_missing")) {
          throw error;
        }
      }
    }

    const removedDirectRoles = await this.executeDirectRoleRemovals(account, ref, directRolePlan);
    if (removedDirectRoles.length > 0) {
      return {
        result: "changed",
        details: {
          removedDirectRoles,
        },
      };
    }
    return { result: membershipRemoved ? "changed" : "already" };
  }

  private collectTargetDirectRoleKeys(ref: KeycloakExternalRef): Set<string> {
    const keys = new Set<string>();
    for (const name of ref.realmRoles ?? []) {
      const key = roleKey({ kind: "realm", name });
      if (!this.directRolesKeep.has(key)) {
        keys.add(key);
      }
    }
    for (const entry of ref.clientRoles ?? []) {
      const key = roleKey({ kind: "client", client: entry.client, name: entry.role });
      if (!this.directRolesKeep.has(key)) {
        keys.add(key);
      }
    }
    return keys;
  }

  private collectTargetedDirectRoleKeys(roleKeys: readonly string[]): Set<string> {
    const keys = new Set<string>();
    for (const raw of roleKeys) {
      const key = parseDirectRoleId(raw);
      if (key && !this.directRolesKeep.has(key)) {
        keys.add(key);
      }
    }
    return keys;
  }

  private async resolveDefaultRoleIds(): Promise<ReadonlySet<string>> {
    const realm = await this.realmRequestJson<KeycloakRealmRep>("", { method: "GET" });
    const defaultRoleId = realm.defaultRole?.id;
    if (!defaultRoleId) {
      return new Set<string>();
    }
    const protectedIds = new Set<string>([defaultRoleId]);
    const queue: string[] = [defaultRoleId];
    while (queue.length > 0) {
      const roleId = queue.shift();
      if (!roleId) {
        continue;
      }
      const children = await this.realmRequestJson<KeycloakRoleRep[]>(
        `/roles-by-id/${encodeURIComponent(roleId)}/composites`,
        { method: "GET" },
      );
      if (!Array.isArray(children)) {
        throw new ConnectorError(
          "retryable",
          "unknown",
          this.scrub(
            `Unexpected non-array response from Keycloak for composites of default role ${roleId}`,
          ),
        );
      }
      for (const child of children) {
        if (!child?.id || protectedIds.has(child.id)) {
          continue;
        }
        protectedIds.add(child.id);
        if (child.composite) {
          queue.push(child.id);
        }
      }
    }
    return protectedIds;
  }

  private async sendDeleteUserRoleMappings(
    path: string,
    roles: readonly KeycloakRoleRep[],
  ): Promise<{ ok: true } | { ok: false; status: number; rawBody: string }> {
    const res = await this.realmFetch(path, {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(roles.map((role) => ({ id: role.id, name: role.name }))),
    });
    if (res.ok) {
      await res.body?.cancel().catch(() => {});
      return { ok: true };
    }
    const rawBody = await res.text().catch(() => "");
    return { ok: false, status: res.status, rawBody };
  }

  private async deleteUserDirectRoleMappings(
    path: string,
    roles: readonly KeycloakRoleRep[],
    keys: readonly string[],
    removed: string[],
    failed: string[],
  ): Promise<void> {
    const res = await this.sendDeleteUserRoleMappings(path, roles);
    if (res.ok) {
      removed.push(...keys);
      return;
    }
    if (res.status === 403 || res.status === 400) {
      failed.push(...keys);
      return;
    }
    this.throwForHttpError("DELETE", path, res.status, res.rawBody, "role_missing");
  }

  private async fetchUserRoleMappingsIfPresent(
    encodedUserId: string,
  ): Promise<KeycloakRoleMappingsRep | undefined> {
    try {
      return await this.realmRequestJson<KeycloakRoleMappingsRep>(
        `/users/${encodedUserId}/role-mappings`,
        { method: "GET", notFoundReason: "account_missing" },
      );
    } catch (error) {
      if (error instanceof ConnectorError && error.reason === "account_missing") {
        return undefined;
      }
      throw error;
    }
  }

  private collectMatchingRoleMappings(
    mappings: KeycloakRoleMappingsRep,
    targetRoleKeys?: ReadonlySet<string>,
  ): {
    realmRoles: KeycloakRoleRep[];
    clientRoles: Array<{ clientId: string; clientUuid: string; roles: KeycloakRoleRep[] }>;
  } {
    const matches = (key: string) =>
      !this.directRolesKeep.has(key) && (targetRoleKeys === undefined || targetRoleKeys.has(key));

    const realmRoles = (mappings.realmMappings ?? []).filter((role) =>
      matches(roleKey({ kind: "realm", name: role.name })),
    );
    const clientRoles: Array<{ clientId: string; clientUuid: string; roles: KeycloakRoleRep[] }> =
      [];
    for (const [clientKey, entry] of Object.entries(mappings.clientMappings ?? {})) {
      const clientId = entry?.client ?? clientKey;
      if (!entry?.id || !clientId) {
        continue;
      }
      const roles = (entry.mappings ?? []).filter((role) =>
        matches(roleKey({ kind: "client", client: clientId, name: role.name })),
      );
      if (roles.length > 0) {
        clientRoles.push({ clientId, clientUuid: entry.id, roles });
      }
    }
    clientRoles.sort((a, b) => a.clientId.localeCompare(b.clientId));
    return { realmRoles, clientRoles };
  }

  private async planDirectRoleRemovals(
    account: ConnectorAccount,
    ref: KeycloakExternalRef,
  ): Promise<DirectRoleRemovalPlan> {
    const emptyPlan: DirectRoleRemovalPlan = { realmToRemove: [], clientsToRemove: [] };
    if (this.directRolesMode === "ignore") {
      return emptyPlan;
    }
    const targetRoleKeys = this.collectTargetDirectRoleKeys(ref);
    if (targetRoleKeys.size === 0) {
      return emptyPlan;
    }

    const encodedUserId = encodeURIComponent(account.externalId);
    const mappings = await this.fetchUserRoleMappingsIfPresent(encodedUserId);
    if (!mappings) {
      return emptyPlan;
    }

    const { realmRoles, clientRoles } = this.collectMatchingRoleMappings(mappings, targetRoleKeys);
    if (realmRoles.length === 0 && clientRoles.length === 0) {
      return emptyPlan;
    }

    const defaultRoleIds = await this.resolveDefaultRoleIds();
    const realmToRemove = realmRoles.filter((role) => !defaultRoleIds.has(role.id));
    const clientsToRemove = clientRoles
      .map((entry) => ({
        ...entry,
        roles: entry.roles.filter((role) => !defaultRoleIds.has(role.id)),
      }))
      .filter((entry) => entry.roles.length > 0);

    return { realmToRemove, clientsToRemove };
  }

  private async executeDirectRoleRemovals(
    account: ConnectorAccount,
    ref: KeycloakExternalRef,
    plan: DirectRoleRemovalPlan,
  ): Promise<string[]> {
    if (plan.realmToRemove.length === 0 && plan.clientsToRemove.length === 0) {
      return [];
    }

    const encodedUserId = encodeURIComponent(account.externalId);
    const removed: string[] = [];
    const failed: string[] = [];
    let removedDirectRoles: string[] = [];

    try {
      if (plan.realmToRemove.length > 0) {
        await this.deleteUserDirectRoleMappings(
          `/users/${encodedUserId}/role-mappings/realm`,
          plan.realmToRemove,
          plan.realmToRemove.map((role) => roleKey({ kind: "realm", name: role.name })),
          removed,
          failed,
        );
      }

      for (const entry of plan.clientsToRemove) {
        await this.deleteUserDirectRoleMappings(
          `/users/${encodedUserId}/role-mappings/clients/${encodeURIComponent(entry.clientUuid)}`,
          entry.roles,
          entry.roles.map((role) =>
            roleKey({ kind: "client", client: entry.clientId, name: role.name }),
          ),
          removed,
          failed,
        );
      }
    } finally {
      removedDirectRoles = [...new Set(removed)].sort();
      if (removedDirectRoles.length > 0) {
        getAppLogger("connector-keycloak").info("Removed direct Keycloak roles on revoke", {
          realm: this.realm,
          userId: account.externalId,
          object: ref.object,
          removedDirectRoles,
        });
      }
    }

    if (failed.length > 0) {
      const remaining = [...new Set(failed)].sort();
      throw new ConnectorError(
        "permanent",
        "unmanaged_access",
        this.scrub(
          `Keycloak direct roles remain on user "${account.externalId}" after revoke: ${remaining.join(", ")}`,
        ),
      );
    }

    return removedDirectRoles;
  }

  private async removeProtectedUserDirectRoles(input: {
    readonly account: ConnectorAccount;
    readonly targetRoleKeys?: ReadonlySet<string>;
    readonly logMessage: string;
  }): Promise<KeycloakDirectRoleRemovalResult> {
    const nothingRemoved: KeycloakDirectRoleRemovalResult = {
      removedDirectRoles: [],
      remainingDirectRoles: [],
      hasRetryableFailure: false,
    };
    const { account, targetRoleKeys, logMessage } = input;
    if (!account.externalId || account.externalId.trim() === "") {
      throw new ConnectorError("permanent", "account_missing", "Keycloak user ID is required");
    }
    if (this.directRolesMode === "ignore") {
      return nothingRemoved;
    }
    await this.assertNotTokenAccount(account);
    this.assertNotProtected(
      [account.externalId, account.login],
      account.login ?? account.externalId,
    );

    const encodedUserId = encodeURIComponent(account.externalId);
    let user: KeycloakUserRep;
    try {
      user = await this.realmRequestJson<KeycloakUserRep>(`/users/${encodedUserId}`, {
        method: "GET",
        notFoundReason: "account_missing",
      });
    } catch (error) {
      // An account that is gone holds no direct roles.
      if (error instanceof ConnectorError && error.reason === "account_missing") {
        return nothingRemoved;
      }
      throw error;
    }
    this.assertNotProtected([user.id, user.username, user.email], user.username);
    await this.assertNotPrivileged(user);

    if (targetRoleKeys !== undefined && targetRoleKeys.size === 0) {
      return nothingRemoved;
    }

    const mappings = await this.fetchUserRoleMappingsIfPresent(encodedUserId);
    if (!mappings) {
      return nothingRemoved;
    }

    const { realmRoles, clientRoles } = this.collectMatchingRoleMappings(mappings, targetRoleKeys);
    if (realmRoles.length === 0 && clientRoles.length === 0) {
      return nothingRemoved;
    }

    const defaultRoleIds = await this.resolveDefaultRoleIds();
    // Without the default role's ID nothing tells it from an ordinary role, and removing it locks
    // the person out of their account console for good.
    if (defaultRoleIds.size === 0) {
      throw new ConnectorError(
        "permanent",
        "unknown",
        this.scrub(`Keycloak realm "${this.realm}" reports no default role`),
      );
    }

    const removals: Array<{ path: string; role: KeycloakRoleRep; key: string }> = [];
    for (const role of realmRoles) {
      if (!defaultRoleIds.has(role.id)) {
        removals.push({
          path: `/users/${encodedUserId}/role-mappings/realm`,
          role,
          key: roleKey({ kind: "realm", name: role.name }),
        });
      }
    }
    for (const entry of clientRoles) {
      const path = `/users/${encodedUserId}/role-mappings/clients/${encodeURIComponent(entry.clientUuid)}`;
      for (const role of entry.roles) {
        if (!defaultRoleIds.has(role.id)) {
          removals.push({
            path,
            role,
            key: roleKey({ kind: "client", client: entry.clientId, name: role.name }),
          });
        }
      }
    }

    const removed: string[] = [];
    const remaining: KeycloakRemainingDirectRole[] = [];
    let hasRetryableFailure = false;
    try {
      for (const { path, role, key } of removals) {
        try {
          const res = await this.sendDeleteUserRoleMappings(path, [role]);
          if (res.ok) {
            removed.push(key);
            continue;
          }
          if (res.status === 400) {
            // Keycloak returns 400 when an external user store (such as read-only LDAP) rejects removal.
            remaining.push({ role: key, reason: "unmanaged_access" });
            continue;
          }
          this.throwForHttpError("DELETE", path, res.status, res.rawBody);
        } catch (error) {
          if (error instanceof ConnectorSecretRejectedError) {
            throw error;
          }
          if (!(error instanceof ConnectorError) || error.kind === "retryable") {
            hasRetryableFailure = true;
          }
          remaining.push({
            role: key,
            reason: error instanceof ConnectorError ? error.reason : "unknown",
          });
        }
      }
    } finally {
      if (removed.length > 0) {
        const removedDirectRoles = [...new Set(removed)].sort();
        getAppLogger("connector-keycloak").info(logMessage, {
          realm: this.realm,
          userId: user.id,
          removedDirectRoles,
        });
      }
    }

    return {
      removedDirectRoles: [...new Set(removed)].sort(),
      remainingDirectRoles: remaining.sort((a, b) => a.role.localeCompare(b.role)),
      hasRetryableFailure,
    };
  }

  async ensureAccount(person: ConnectorPerson): Promise<AccountResult> {
    const login = person.login.trim();
    if (login.length === 0) {
      throw new ConnectorError("permanent", "unknown", "Person login is required");
    }

    const email = person.email?.trim();
    if (!email) {
      throw new ConnectorError(
        "permanent",
        "email_missing",
        `Person "${login}" has no email address`,
      );
    }

    const existing = await this.findUserByLogin(login);
    if (existing) {
      return this.adoptExistingAccount(existing, login, email);
    }

    await this.assertSmtpConfigured();

    const { firstName, lastName } = parseFullName(person.fullName, this.nameFormat);
    const createRes = await this.realmFetch("/users", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        username: login,
        email,
        emailVerified: true,
        enabled: true,
        ...(firstName ? { firstName } : {}),
        ...(lastName ? { lastName } : {}),
        requiredActions: ["UPDATE_PASSWORD"],
      }),
    });

    if (createRes.status === 409) {
      await createRes.body?.cancel().catch(() => {});
      const concurrent = await this.findUserByLogin(login);
      if (concurrent) {
        return this.adoptExistingAccount(concurrent, login, email);
      }
      throw new ConnectorError(
        "permanent",
        "email_mismatch",
        `Keycloak account "${login}" conflicts with an existing user or email`,
      );
    }

    if (!createRes.ok) {
      const rawBody = await createRes.text().catch(() => "");
      this.throwForHttpError("POST", "/users", createRes.status, rawBody);
    }

    const location = createRes.headers.get("location");
    await createRes.body?.cancel().catch(() => {});

    let userId = extractUserIdFromLocation(location);
    let createdLogin = login;
    if (!userId) {
      const created = await this.findUserByLogin(login);
      if (!created) {
        throw new ConnectorError(
          "retryable",
          "unknown",
          `Keycloak user "${login}" was created but could not be retrieved`,
        );
      }
      userId = created.id;
      createdLogin = created.username;
    }

    try {
      await this.sendUpdatePasswordActionsEmail(userId);
    } catch (error) {
      await this.rollbackCreatedUser(userId);
      throw error;
    }
    return {
      result: "changed",
      account: { externalId: userId, login: createdLogin },
    };
  }

  async resendUpdatePasswordEmail(account: ConnectorAccount): Promise<void> {
    if (!account.externalId || account.externalId.trim() === "") {
      throw new ConnectorError("permanent", "account_missing", "Keycloak user ID is required");
    }
    this.assertNotProtected(
      [account.externalId, account.login],
      account.login ?? account.externalId,
    );

    const user = await this.realmRequestJson<KeycloakUserRep>(
      `/users/${encodeURIComponent(account.externalId)}`,
      { method: "GET", notFoundReason: "account_missing" },
    );
    this.assertNotProtected([user.id, user.username, user.email], user.username);
    await this.assertNotPrivileged(user);
    await this.assertSmtpConfigured();
    if (!user.email?.trim()) {
      throw new ConnectorError(
        "permanent",
        "email_missing",
        `Keycloak user "${user.username}" has no email address`,
      );
    }

    await this.sendUpdatePasswordActionsEmail(user.id);
  }

  async disableAccount(account: ConnectorAccount): Promise<MutationResult> {
    if (!account.externalId || account.externalId.trim() === "") {
      throw new ConnectorError("permanent", "account_missing", "Keycloak user ID is required");
    }
    this.assertNotProtected(
      [account.externalId, account.login],
      account.login ?? account.externalId,
    );

    const user = await this.realmRequestJson<KeycloakUserRep>(
      `/users/${encodeURIComponent(account.externalId)}`,
      { method: "GET", notFoundReason: "account_missing" },
    );
    this.assertNotProtected([user.id, user.username, user.email], user.username);
    await this.assertNotPrivileged(user);
    const wasEnabled = user.enabled !== false;
    const encodedId = encodeURIComponent(user.id);
    if (wasEnabled) {
      await this.realmRequestVoid(`/users/${encodedId}`, {
        method: "PUT",
        body: { enabled: false },
        notFoundReason: "account_missing",
      });
    }
    await this.realmRequestVoid(`/users/${encodedId}/logout`, {
      method: "POST",
      notFoundReason: "account_missing",
    });
    return { result: wasEnabled ? "changed" : "already" };
  }

  // Offboarding calls it once the account is disabled. Every direct role goes except the realm
  // default role with its composition and `directRoles.keep`; each role is its own request, so
  // one refusal leaves the others removable.
  async removeAccountDirectRoles(
    account: ConnectorAccount,
  ): Promise<KeycloakDirectRoleRemovalResult> {
    return this.removeProtectedUserDirectRoles({
      account,
      logMessage: "Removed direct Keycloak roles on offboarding",
    });
  }

  // Removes only the targeted direct roles (`directRoles.roles` from drift_event.details),
  // leaving unrelated non-catalog direct roles, the realm default role, and `directRoles.keep`
  // untouched.
  async removeDirectRoles(
    account: ConnectorAccount,
    roleKeys: readonly string[],
  ): Promise<TargetedDirectRoleRemovalResult> {
    const targetRoleKeys = this.collectTargetedDirectRoleKeys(roleKeys);
    const outcome = await this.removeProtectedUserDirectRoles({
      account,
      targetRoleKeys,
      logMessage: "Removed direct Keycloak roles on drift enforce",
    });
    return {
      result: outcome.removedDirectRoles.length > 0 ? "changed" : "already",
      ...outcome,
    };
  }

  async enableAccount(account: ConnectorAccount): Promise<MutationResult> {
    if (!account.externalId || account.externalId.trim() === "") {
      throw new ConnectorError("permanent", "account_missing", "Keycloak user ID is required");
    }
    this.assertNotProtected(
      [account.externalId, account.login],
      account.login ?? account.externalId,
    );

    const user = await this.realmRequestJson<KeycloakUserRep>(
      `/users/${encodeURIComponent(account.externalId)}`,
      { method: "GET", notFoundReason: "account_missing" },
    );
    this.assertNotProtected([user.id, user.username, user.email], user.username);
    await this.assertNotPrivileged(user);
    if (user.enabled !== false) {
      return { result: "already" };
    }

    await this.realmRequestVoid(`/users/${encodeURIComponent(user.id)}`, {
      method: "PUT",
      body: { enabled: true },
      notFoundReason: "account_missing",
    });
    return { result: "changed" };
  }

  // The attribute holds the Keycloak user ID, which the SAML client sends as the federation NameID.
  async ensureFederationNameId(account: ConnectorAccount): Promise<MutationResult> {
    if (!account.externalId || account.externalId.trim() === "") {
      throw new ConnectorError("permanent", "account_missing", "Keycloak user ID is required");
    }
    const attrName = this.personAttributes.federationNameId;
    if (!attrName) {
      throw new ConnectorError(
        "permanent",
        "unknown",
        "Keycloak connection has no personAttributes.federationNameId, the name of the attribute that holds the federation NameID",
      );
    }

    const user = await this.realmRequestJson<KeycloakUserRep>(
      `/users/${encodeURIComponent(account.externalId)}`,
      { method: "GET", notFoundReason: "account_missing" },
    );
    if (holdsOnlyValue(user.attributes, attrName, account.externalId)) {
      return { result: "already" };
    }

    // A protected account gets the attribute from an administrator, once.
    const setByHand = "set the federation NameID attribute by hand";
    this.assertNotProtected(
      [account.externalId, account.login],
      account.login ?? account.externalId,
      setByHand,
    );
    this.assertNotProtected([user.id, user.username, user.email], user.username, setByHand);
    // Keycloak itself denies the service client this account, whatever the lists and roles say.
    if (user.access?.manage === false) {
      this.refuseProtected(user.username, setByHand);
    }
    await this.assertNotPrivileged(user, setByHand);

    // Keycloak takes the attribute map as the whole set and deletes what it omits, and it takes username, email and
    // the names only from the top-level fields: absent, the email and the names are emptied. The other fields stay
    // out: an echoed `enabled` would also end a temporary lockout.
    await this.realmRequestVoid(`/users/${encodeURIComponent(user.id)}`, {
      method: "PUT",
      body: {
        username: user.username,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        attributes: { ...user.attributes, [attrName]: [account.externalId] },
      },
      notFoundReason: "account_missing",
    });

    // Keycloak answers 204 and stores nothing for an attribute the realm user profile does not declare.
    const stored = await this.realmRequestJson<KeycloakUserRep>(
      `/users/${encodeURIComponent(user.id)}`,
      { method: "GET", notFoundReason: "account_missing" },
    );
    if (!holdsOnlyValue(stored.attributes, attrName, account.externalId)) {
      throw new ConnectorError(
        "permanent",
        "unknown",
        `Keycloak did not store attribute "${attrName}" on user "${user.username}"; declare it in the realm user profile`,
      );
    }
    return { result: "changed" };
  }

  async ensureEntitlement(ref: KeycloakExternalRef): Promise<MutationResult> {
    const validated = this.validateEntitlementRef(ref);
    const desired = await this.resolveDesiredRoles(validated);
    const { group, groupCreated, createdGroups } = await this.resolveOrCreateGroup(
      validated.object,
    );

    const mappings = await this.realmRequestJson<KeycloakRoleMappingsRep>(
      `/groups/${encodeURIComponent(group.id)}/role-mappings`,
      { method: "GET", notFoundReason: "group_missing" },
    );

    const currentRealm = mappings.realmMappings ?? [];
    const currentRealmNames = new Set(currentRealm.map((role) => role.name));
    const desiredRealmNames = new Set(desired.realmRoles.map((role) => role.name));
    const realmToAdd = desired.realmRoles.filter((role) => !currentRealmNames.has(role.name));
    const realmToRemove = currentRealm.filter((role) => !desiredRealmNames.has(role.name));

    if (realmToAdd.length > 0) {
      await this.realmRequestVoid(`/groups/${encodeURIComponent(group.id)}/role-mappings/realm`, {
        method: "POST",
        body: realmToAdd.map((role) => ({ id: role.id, name: role.name })),
        notFoundReason: "role_missing",
      });
    }
    if (realmToRemove.length > 0) {
      await this.realmRequestVoid(`/groups/${encodeURIComponent(group.id)}/role-mappings/realm`, {
        method: "DELETE",
        body: realmToRemove.map((role) => ({ id: role.id, name: role.name })),
        notFoundReason: "role_missing",
      });
    }

    const currentClientMappings = mappings.clientMappings ?? {};
    const allClientIds = [
      ...new Set([...desired.clientRoles.keys(), ...Object.keys(currentClientMappings)]),
    ].sort();
    const addedClientRoles: KeycloakClientRoleRef[] = [];
    const removedClientRoles: KeycloakClientRoleRef[] = [];

    for (const clientId of allClientIds) {
      const currentEntry = Object.hasOwn(currentClientMappings, clientId)
        ? currentClientMappings[clientId]
        : undefined;
      const currentRoles = currentEntry?.mappings ?? [];
      const desiredEntry = desired.clientRoles.get(clientId);
      const desiredRoles = desiredEntry?.roles ?? [];
      const clientUuid = desiredEntry?.clientUuid ?? currentEntry?.id;

      const currentRoleNames = new Set(currentRoles.map((role) => role.name));
      const desiredRoleNames = new Set(desiredRoles.map((role) => role.name));
      const toAdd = desiredRoles.filter((role) => !currentRoleNames.has(role.name));
      const toRemove = currentRoles.filter((role) => !desiredRoleNames.has(role.name));

      if ((toAdd.length > 0 || toRemove.length > 0) && !clientUuid) {
        throw new ConnectorError(
          "permanent",
          "role_missing",
          this.scrub(`Keycloak client "${clientId}" UUID not available for role mapping`),
        );
      }
      if (toAdd.length > 0 && clientUuid) {
        await this.realmRequestVoid(
          `/groups/${encodeURIComponent(group.id)}/role-mappings/clients/${encodeURIComponent(clientUuid)}`,
          {
            method: "POST",
            body: toAdd.map((role) => ({ id: role.id, name: role.name })),
            notFoundReason: "role_missing",
          },
        );
        for (const role of toAdd) {
          addedClientRoles.push({ client: clientId, role: role.name });
        }
      }
      if (toRemove.length > 0 && clientUuid) {
        await this.realmRequestVoid(
          `/groups/${encodeURIComponent(group.id)}/role-mappings/clients/${encodeURIComponent(clientUuid)}`,
          {
            method: "DELETE",
            body: toRemove.map((role) => ({ id: role.id, name: role.name })),
            notFoundReason: "role_missing",
          },
        );
        for (const role of toRemove) {
          removedClientRoles.push({ client: clientId, role: role.name });
        }
      }
    }

    const addedRealmRoles = realmToAdd.map((role) => role.name).sort();
    const removedRealmRoles = realmToRemove.map((role) => role.name).sort();

    if (
      !groupCreated &&
      addedRealmRoles.length === 0 &&
      removedRealmRoles.length === 0 &&
      addedClientRoles.length === 0 &&
      removedClientRoles.length === 0
    ) {
      return { result: "already" };
    }

    return {
      result: "changed",
      details: {
        object: validated.object,
        groupId: group.id,
        groupCreated,
        createdGroups,
        added: {
          realmRoles: addedRealmRoles,
          clientRoles: addedClientRoles,
        },
        removed: {
          realmRoles: removedRealmRoles,
          clientRoles: removedClientRoles,
        },
      },
    };
  }

  private validateEntitlementRef(ref: KeycloakExternalRef): KeycloakExternalRef {
    const parsed = this.schema.externalRef.safeParse(ref);
    if (!parsed.success) {
      const summary = parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
        .join("; ");
      const hasObjectIssue = parsed.error.issues.some((issue) => issue.path[0] === "object");
      const hasRoleIssue = parsed.error.issues.some(
        (issue) => issue.path[0] === "realmRoles" || issue.path[0] === "clientRoles",
      );
      const reason: ConnectorErrorReason = hasObjectIssue
        ? "group_missing"
        : hasRoleIssue
          ? "system_denied"
          : "unknown";
      throw new ConnectorError(
        "permanent",
        reason,
        this.scrub(`Invalid Keycloak entitlement reference: ${summary}`),
      );
    }
    return parsed.data;
  }

  private async resolveDesiredRoles(ref: KeycloakExternalRef): Promise<{
    realmRoles: KeycloakRoleRep[];
    clientRoles: Map<string, { clientUuid: string; roles: KeycloakRoleRep[] }>;
  }> {
    const uniqueRealmNames = [...new Set(ref.realmRoles ?? [])].sort();
    const realmRoles: KeycloakRoleRep[] = [];
    for (const roleName of uniqueRealmNames) {
      const role = await this.realmRequestJson<KeycloakRoleRep>(
        `/roles/${encodeURIComponent(roleName)}`,
        { method: "GET", notFoundReason: "role_missing" },
      );
      realmRoles.push(role);
    }

    const clientRoleNamesByClient = new Map<string, Set<string>>();
    for (const entry of ref.clientRoles ?? []) {
      const names = clientRoleNamesByClient.get(entry.client) ?? new Set<string>();
      names.add(entry.role);
      clientRoleNamesByClient.set(entry.client, names);
    }

    const clientRoles = new Map<string, { clientUuid: string; roles: KeycloakRoleRep[] }>();
    for (const clientId of [...clientRoleNamesByClient.keys()].sort()) {
      const clients = await this.realmRequestJson<KeycloakClientRep[]>(
        `/clients?clientId=${encodeURIComponent(clientId)}`,
        { method: "GET", notFoundReason: "role_missing" },
      );
      const client = Array.isArray(clients)
        ? clients.find((item) => item.clientId === clientId)
        : undefined;
      if (!client) {
        throw new ConnectorError(
          "permanent",
          "role_missing",
          this.scrub(`Keycloak client "${clientId}" not found`),
        );
      }

      const desiredNames = [...(clientRoleNamesByClient.get(clientId) ?? [])].sort();
      const resolvedRoles: KeycloakRoleRep[] = [];
      for (const roleName of desiredNames) {
        const role = await this.realmRequestJson<KeycloakRoleRep>(
          `/clients/${encodeURIComponent(client.id)}/roles/${encodeURIComponent(roleName)}`,
          { method: "GET", notFoundReason: "role_missing" },
        );
        resolvedRoles.push(role);
      }
      clientRoles.set(clientId, { clientUuid: client.id, roles: resolvedRoles });
    }

    return { realmRoles, clientRoles };
  }

  private async resolveOrCreateGroup(groupPath: string): Promise<{
    group: KeycloakGroupRep;
    groupCreated: boolean;
    createdGroups: string[];
  }> {
    const existingRes = await this.realmFetch(`/group-by-path/${encodeGroupPath(groupPath)}`, {
      method: "GET",
    });
    if (existingRes.ok) {
      const raw = await existingRes.text().catch(() => "");
      try {
        const group = JSON.parse(raw) as KeycloakGroupRep;
        return { group, groupCreated: false, createdGroups: [] };
      } catch {
        throw new ConnectorError(
          "retryable",
          "unknown",
          this.scrub(`Keycloak GET /group-by-path/${groupPath} returned malformed JSON`),
        );
      }
    }
    if (existingRes.status !== 404) {
      const rawBody = await existingRes.text().catch(() => "");
      this.throwForHttpError(
        "GET",
        `/group-by-path/${encodeGroupPath(groupPath)}`,
        existingRes.status,
        rawBody,
        "group_missing",
      );
    }
    await existingRes.body?.cancel().catch(() => {});

    const segments = groupPath.trim().slice(1).split("/");
    let parentId: string | undefined;
    let currentGroup: KeycloakGroupRep | undefined;
    let lastCreated = false;
    const createdGroups: string[] = [];

    for (let i = 0; i < segments.length; i += 1) {
      const segment = segments[i] ?? "";
      const currentPath = `/${segments.slice(0, i + 1).join("/")}`;
      const encodedCurrent = encodeGroupPath(currentPath);

      if (i < segments.length - 1) {
        const checkRes = await this.realmFetch(`/group-by-path/${encodedCurrent}`, {
          method: "GET",
        });
        if (checkRes.ok) {
          const raw = await checkRes.text().catch(() => "");
          try {
            currentGroup = JSON.parse(raw) as KeycloakGroupRep;
          } catch {
            throw new ConnectorError(
              "retryable",
              "unknown",
              this.scrub(`Keycloak GET /group-by-path/${currentPath} returned malformed JSON`),
            );
          }
          parentId = currentGroup.id;
          lastCreated = false;
          continue;
        }
        if (checkRes.status !== 404) {
          const rawBody = await checkRes.text().catch(() => "");
          this.throwForHttpError(
            "GET",
            `/group-by-path/${encodedCurrent}`,
            checkRes.status,
            rawBody,
            "group_missing",
          );
        }
        await checkRes.body?.cancel().catch(() => {});
      }

      const createPath = parentId ? `/groups/${encodeURIComponent(parentId)}/children` : "/groups";
      const createRes = await this.realmFetch(createPath, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: segment }),
      });

      if (createRes.status === 409) {
        await createRes.body?.cancel().catch(() => {});
        currentGroup = await this.resolveGroupByPath(currentPath);
        parentId = currentGroup.id;
        lastCreated = false;
        continue;
      }

      if (!createRes.ok) {
        const rawBody = await createRes.text().catch(() => "");
        this.throwForHttpError("POST", createPath, createRes.status, rawBody);
      }

      const location = createRes.headers.get("location");
      await createRes.body?.cancel().catch(() => {});
      const extractedId = extractGroupIdFromLocation(location);
      currentGroup = extractedId
        ? { id: extractedId, name: segment, path: currentPath }
        : await this.resolveGroupByPath(currentPath);
      parentId = currentGroup.id;
      createdGroups.push(currentPath);
      lastCreated = true;
    }

    if (!currentGroup) {
      throw new ConnectorError(
        "permanent",
        "group_missing",
        this.scrub(`Unable to resolve or create Keycloak group "${groupPath}"`),
      );
    }

    return { group: currentGroup, groupCreated: lastCreated, createdGroups };
  }

  private refuseProtected(accountLabel: string, hint?: string): never {
    throw new ConnectorError(
      "permanent",
      "protected_account",
      `Keycloak account "${accountLabel}" is protected${hint ? `; ${hint}` : ""}`,
    );
  }

  private assertNotProtected(
    identifiers: readonly (string | undefined)[],
    accountLabel: string,
    hint?: string,
  ): void {
    if (this.isProtectedAccount(identifiers)) {
      this.refuseProtected(accountLabel, hint);
    }
  }

  private async assertNotPrivileged(user: KeycloakUserRep, hint?: string): Promise<void> {
    const clients = await this.realmRequestJson<KeycloakClientRep[]>(
      "/clients?clientId=realm-management",
      { method: "GET" },
    );
    const management = Array.isArray(clients)
      ? clients.find((client) => client.clientId === "realm-management")
      : undefined;
    if (!management) {
      throw new ConnectorError(
        "permanent",
        "system_denied",
        "Keycloak realm-management client is missing",
      );
    }
    const roles = await this.realmRequestJson<KeycloakRoleRep[]>(
      `/users/${encodeURIComponent(user.id)}/role-mappings/clients/${encodeURIComponent(management.id)}/composite`,
      { method: "GET", notFoundReason: "account_missing" },
    );
    if (!Array.isArray(roles)) {
      throw new ConnectorError("retryable", "unknown", "Unexpected Keycloak user roles response");
    }
    if (roles.length > 0) {
      this.refuseProtected(user.username, hint);
    }
  }

  private isProtectedAccount(identifiers: readonly (string | undefined)[]): boolean {
    if (this.protectedAccounts.size === 0) {
      return false;
    }
    return identifiers.some((id) => {
      const normalized = id?.trim().toLowerCase();
      return normalized ? this.protectedAccounts.has(normalized) : false;
    });
  }

  // UPDATE_PASSWORD stays required until the user completes the setup the invitation asks for,
  // which tells a retry whether the first invitation still has to be delivered.
  private adoptExistingAccount(
    existing: KeycloakUserRep,
    login: string,
    email: string,
  ): AccountResult {
    const existingEmail = existing.email?.trim().toLowerCase();
    if (existingEmail !== email.toLowerCase()) {
      throw new ConnectorError(
        "permanent",
        "email_mismatch",
        `Keycloak account "${login}" already exists with a different email`,
      );
    }
    if (existing.emailVerified !== true) {
      throw new ConnectorError(
        "permanent",
        "email_mismatch",
        `Keycloak account "${login}" already exists with an unverified email`,
      );
    }
    return this.existingAccountResult(existing);
  }

  private existingAccountResult(user: KeycloakUserRep): AccountResult {
    return {
      result: "already",
      account: { externalId: user.id, login: user.username },
      ...(user.requiredActions?.includes("UPDATE_PASSWORD") ? { passwordSetupPending: true } : {}),
    };
  }

  private async findUserByLogin(login: string): Promise<KeycloakUserRep | undefined> {
    const users = await this.realmRequestJson<KeycloakUserRep[]>(
      `/users?username=${encodeURIComponent(login)}&exact=true`,
      { method: "GET" },
    );
    const lowerLogin = login.toLowerCase();
    return users.find((user) => user.username.toLowerCase() === lowerLogin);
  }

  private async assertSmtpConfigured(): Promise<void> {
    const realm = await this.realmRequestJson<KeycloakRealmRep>("", { method: "GET" });
    const host = realm.smtpServer?.host;
    if (!host || host.trim() === "") {
      throw new ConnectorError(
        "permanent",
        "mail_not_configured",
        `SMTP is not configured in Keycloak realm "${this.realm}"`,
      );
    }
  }

  private async sendUpdatePasswordActionsEmail(userId: string): Promise<void> {
    await this.realmRequestVoid(
      `/users/${encodeURIComponent(userId)}/execute-actions-email?lifespan=${this.actionLifespanSeconds}`,
      {
        method: "PUT",
        body: ["UPDATE_PASSWORD"],
        notFoundReason: "account_missing",
      },
    );
  }

  private async rollbackCreatedUser(userId: string): Promise<void> {
    try {
      await this.realmRequestVoid(`/users/${encodeURIComponent(userId)}`, {
        method: "DELETE",
        notFoundReason: "account_missing",
      });
    } catch (error) {
      getAppLogger("connector-keycloak").warn("Failed to roll back a new Keycloak account", {
        reason: error instanceof ConnectorError ? error.reason : "unknown",
      });
    }
  }

  private async listAllGroups(): Promise<ListedGroup[]> {
    const topGroups = await this.paginate<KeycloakGroupRep>("/groups?briefRepresentation=false");
    const out: ListedGroup[] = [];
    const seenPaths = new Set<string>();

    const visit = async (group: KeycloakGroupRep, parentPath?: string): Promise<void> => {
      if (!seenPaths.has(group.path)) {
        seenPaths.add(group.path);
        out.push({ group, parentPath });
      }
      const inlineChildren = group.subGroups ?? [];
      const expectedCount = group.subGroupCount ?? inlineChildren.length;
      if (expectedCount === 0 && inlineChildren.length === 0) {
        return;
      }
      // Keycloak 26 leaves `subGroups` empty on `/groups` even when `subGroupCount > 0`.
      const children =
        inlineChildren.length >= expectedCount && inlineChildren.length > 0
          ? inlineChildren
          : await this.paginate<KeycloakGroupRep>(
              `/groups/${encodeURIComponent(group.id)}/children?briefRepresentation=false`,
            );
      for (const child of children) {
        await visit(child, group.path);
      }
    };

    for (const group of topGroups) {
      await visit(group);
    }
    return out;
  }

  private async resolveGroupByPath(groupPath: string): Promise<KeycloakGroupRep> {
    const encodedPath = encodeGroupPath(groupPath);
    return this.realmRequestJson<KeycloakGroupRep>(`/group-by-path/${encodedPath}`, {
      method: "GET",
      notFoundReason: "group_missing",
    });
  }

  private async readPage<T>(
    path: string,
    options: {
      readonly notFoundReason?: ConnectorErrorReason;
      readonly errorMessage: string;
    },
  ): Promise<T[]> {
    const page = await this.realmRequestJson<T[]>(path, {
      method: "GET",
      ...(options.notFoundReason ? { notFoundReason: options.notFoundReason } : {}),
    });
    if (!Array.isArray(page)) {
      throw new ConnectorError("retryable", "unknown", this.scrub(options.errorMessage));
    }
    return page;
  }

  private async isUserMemberOfGroup(userId: string, groupId: string): Promise<boolean> {
    let first = 0;
    let consecutiveNoNewPages = 0;
    const encodedUserId = encodeURIComponent(userId);
    const seen = new Set<string>();
    const readPage = () =>
      this.readPage<KeycloakGroupRep>(
        `/users/${encodedUserId}/groups?briefRepresentation=true&first=${first}&max=${this.pageSize}`,
        {
          notFoundReason: "account_missing",
          errorMessage: "Unexpected non-array response from Keycloak user groups endpoint",
        },
      );
    while (true) {
      let page = await readPage();
      if (page.some((group) => group.id === groupId)) {
        return true;
      }
      if (page.length === 0) {
        // Keycloak may delete invalid rows while reading a page, shifting live ones into the same
        // offset; re-read it once before treating an empty page as the end.
        page = await readPage();
        if (page.some((group) => group.id === groupId)) {
          return true;
        }
        if (page.length === 0) {
          return false;
        }
      }
      let added = 0;
      for (const group of page) {
        const key = paginationItemKey(group);
        if (!seen.has(key)) {
          seen.add(key);
          added += 1;
        }
      }
      consecutiveNoNewPages = added === 0 ? consecutiveNoNewPages + 1 : 0;
      if (consecutiveNoNewPages > MAX_STALE_PAGES) {
        throw new ConnectorError(
          "retryable",
          "unknown",
          "Keycloak pagination returned repeated pages without progress",
        );
      }
      first += page.length;
    }
  }

  private async paginate<T>(path: string): Promise<T[]> {
    const all: T[] = [];
    const seen = new Set<string>();
    let first = 0;
    let consecutiveNoNewPages = 0;
    const readPage = () =>
      this.readPage<T>(withPagination(path, first, this.pageSize), {
        errorMessage: `Unexpected non-array response from Keycloak for ${path}`,
      });
    while (true) {
      let page = await readPage();
      if (page.length === 0) {
        // Keycloak may delete invalid rows while reading a page, shifting live ones into the same
        // offset; re-read it once before treating an empty page as the end.
        page = await readPage();
        if (page.length === 0) {
          return all;
        }
      }
      let added = 0;
      for (const item of page) {
        const key = paginationItemKey(item);
        if (!seen.has(key)) {
          seen.add(key);
          all.push(item);
          added += 1;
        }
      }
      consecutiveNoNewPages = added === 0 ? consecutiveNoNewPages + 1 : 0;
      if (consecutiveNoNewPages > MAX_STALE_PAGES) {
        throw new ConnectorError(
          "retryable",
          "unknown",
          "Keycloak pagination returned repeated pages without progress",
        );
      }
      first += page.length;
    }
  }

  private scrub(text: string): string {
    const secrets = this.currentToken
      ? [...this.sensitiveSecrets, this.currentToken]
      : this.sensitiveSecrets;
    return scrubString(text, secrets);
  }

  private async rejectIfRedirect(res: Response, context: string): Promise<void> {
    if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
      await res.body?.cancel().catch(() => {});
      throw new ConnectorError(
        "permanent",
        "system_unavailable",
        this.scrub(
          `${context} responded with redirect HTTP ${res.status}; redirects are not allowed`,
        ),
      );
    }
  }

  private async getAccessToken(forceRefresh = false): Promise<string> {
    if (!forceRefresh && this.cachedToken) {
      if (this.clock.now().getTime() < this.cachedToken.refreshAtMs) {
        return this.cachedToken.token;
      }
    }
    if (this.inFlightToken && !forceRefresh) {
      return this.inFlightToken;
    }

    const promise = this.fetchAccessToken().finally(() => {
      if (this.inFlightToken === promise) {
        this.inFlightToken = null;
      }
    });
    this.inFlightToken = promise;
    return promise;
  }

  private async fetchAccessToken(): Promise<string> {
    const tokenUrl = `${this.baseUrl}/realms/${encodeURIComponent(this.realm)}/protocol/openid-connect/token`;
    let res: Response;
    try {
      res = await this.fetchImpl(tokenUrl, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: this.clientId,
          client_secret: this.clientSecret,
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new ConnectorError(
        "retryable",
        "system_unavailable",
        this.scrub(`Keycloak token request failed: ${message}`),
      );
    }

    await this.rejectIfRedirect(res, "Keycloak token endpoint");
    const rawBody = await res.text().catch(() => "");
    if (!res.ok) {
      const safeBody = this.scrub(rawBody);
      if (res.status === 429 || res.status >= 500) {
        throw new ConnectorError(
          "retryable",
          "system_unavailable",
          `Keycloak token request failed with HTTP ${res.status}: ${safeBody}`,
        );
      }
      const technical = `Keycloak token request rejected with HTTP ${res.status}: ${safeBody}`;
      if (res.status === 401) {
        throw new KeycloakSecretRejectedError(technical);
      }
      throw new ConnectorError("permanent", "system_denied", technical);
    }

    let parsed: KeycloakTokenResponse;
    try {
      parsed = JSON.parse(rawBody) as KeycloakTokenResponse;
    } catch {
      throw new ConnectorError(
        "retryable",
        "unknown",
        "Keycloak token response was not valid JSON",
      );
    }

    if (!parsed.access_token || parsed.access_token.trim() === "") {
      throw new ConnectorError(
        "retryable",
        "unknown",
        "Keycloak token response did not contain access_token",
      );
    }

    this.currentToken = parsed.access_token;
    const expiresInMs =
      typeof parsed.expires_in === "number" && parsed.expires_in > 0
        ? parsed.expires_in * 1000
        : 60_000;
    const marginMs = Math.min(10_000, Math.floor(expiresInMs * 0.1));
    this.cachedToken = {
      token: parsed.access_token,
      refreshAtMs: this.clock.now().getTime() + Math.max(0, expiresInMs - marginMs),
    };
    return parsed.access_token;
  }

  private async rawFetch(url: string, init: RequestInit): Promise<Response> {
    const execute = async (forceRefresh: boolean): Promise<Response> => {
      const token = await this.getAccessToken(forceRefresh);
      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          ...init,
          redirect: "manual",
          headers: {
            accept: "application/json",
            ...(init.headers ?? {}),
            authorization: `Bearer ${token}`,
          },
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new ConnectorError(
          "retryable",
          "system_unavailable",
          this.scrub(`Keycloak request ${init.method ?? "GET"} ${url} failed: ${message}`),
        );
      }
      await this.rejectIfRedirect(res, `Keycloak request ${init.method ?? "GET"} ${url}`);
      return res;
    };

    const first = await execute(false);
    if (first.status === 401) {
      this.cachedToken = null;
      return execute(true);
    }
    return first;
  }

  private async realmFetch(path: string, init: RequestInit): Promise<Response> {
    const url = `${this.baseUrl}/admin/realms/${encodeURIComponent(this.realm)}${path}`;
    return this.rawFetch(url, init);
  }

  private async realmRequestRaw(
    path: string,
    options: {
      method: string;
      body?: unknown;
      notFoundReason?: ConnectorErrorReason;
      notFoundKind?: ConnectorErrorKind;
    },
  ): Promise<string> {
    const init: RequestInit = { method: options.method };
    if (options.body !== undefined) {
      init.headers = { "content-type": "application/json" };
      init.body = JSON.stringify(options.body);
    }
    const res = await this.realmFetch(path, init);
    const rawBody = await res.text().catch(() => "");
    if (res.ok) {
      return rawBody;
    }

    this.throwForHttpError(
      options.method,
      path,
      res.status,
      rawBody,
      options.notFoundReason,
      options.notFoundKind,
    );
  }

  private throwForHttpError(
    method: string,
    path: string,
    status: number,
    rawBody: string,
    notFoundReason?: ConnectorErrorReason,
    notFoundKind: ConnectorErrorKind = "permanent",
  ): never {
    const safeBody = this.scrub(rawBody);
    const technical = `Keycloak ${method} ${path} denied with HTTP ${status}: ${safeBody}`;
    // The Admin API can reject a token issued without the required audience.
    if (status === 401 || status === 403) {
      throw new ConnectorError("permanent", "system_denied", technical);
    }
    if (status === 404) {
      const reason = notFoundReason ?? inferNotFoundReason(safeBody);
      throw new ConnectorError(
        notFoundKind,
        reason,
        `Keycloak ${method} ${path} returned HTTP 404: ${safeBody}`,
      );
    }
    if (status === 429 || status >= 500) {
      throw new ConnectorError(
        "retryable",
        "system_unavailable",
        `Keycloak ${method} ${path} failed with HTTP ${status}: ${safeBody}`,
      );
    }
    throw new ConnectorError(
      "permanent",
      "unknown",
      `Keycloak ${method} ${path} failed with HTTP ${status}: ${safeBody}`,
    );
  }

  private async realmRequestJson<T>(
    path: string,
    options: {
      method: string;
      body?: unknown;
      notFoundReason?: ConnectorErrorReason;
      notFoundKind?: ConnectorErrorKind;
    },
  ): Promise<T> {
    const text = await this.realmRequestRaw(path, options);
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new ConnectorError(
        "retryable",
        "unknown",
        this.scrub(`Keycloak ${options.method} ${path} returned malformed JSON`),
      );
    }
  }

  private async realmRequestVoid(
    path: string,
    options: { method: string; body?: unknown; notFoundReason?: ConnectorErrorReason },
  ): Promise<void> {
    await this.realmRequestRaw(path, options);
  }
}

function extractUserIdFromLocation(location: string | null): string | undefined {
  if (!location) {
    return undefined;
  }
  const match = /\/users\/([^/?#]+)$/.exec(location.trim());
  return match?.[1] ? decodeURIComponent(match[1]) : undefined;
}

function extractGroupIdFromLocation(location: string | null): string | undefined {
  if (!location) {
    return undefined;
  }
  const match = /\/groups\/([^/?#]+)$/.exec(location.trim());
  return match?.[1] ? decodeURIComponent(match[1]) : undefined;
}

function inferNotFoundReason(body: string): ConnectorErrorReason {
  const lower = body.toLowerCase();
  if (lower.includes("group")) {
    return "group_missing";
  }
  if (lower.includes("user")) {
    return "account_missing";
  }
  return "unknown";
}

export function createKeycloakConnector(
  context: ConnectorContext,
  options?: KeycloakConnectorOptions,
): KeycloakConnector {
  return new KeycloakConnector(context, options);
}
