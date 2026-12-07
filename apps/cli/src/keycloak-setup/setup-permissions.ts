import type { KeycloakAdminClient } from "./keycloak-http";

export interface SmtpConfig {
  host: string;
  port: number | string;
  from: string;
  fromDisplayName?: string;
}

export interface ForbiddenClientRole {
  client: string;
  role: string;
}

export interface SetupPermissionsOptions {
  serviceClientId: string;
  protectedUsernames: readonly string[];
  protectedGroups?: readonly string[];
  forbiddenRealmRoleNames: readonly string[];
  forbiddenClientRoles?: readonly ForbiddenClientRole[];
  smtp?: SmtpConfig;
}

export interface SetupRunOptions {
  // Reads everything, writes nothing: the steps tell what a real run would change.
  dryRun?: boolean;
  // Only re-syncs the protected accounts; the rest of the recipe is left as it is.
  protectOnly?: boolean;
}

// "refuse" appears only in a dry run: a real run stops on it before its first write.
type StepAction = "create" | "update" | "unchanged" | "refuse";

export interface SetupStep {
  name: string;
  action: StepAction;
  detail: string;
}

const ALLOW_POLICY = "dopusk-allow-service-account";
const DENY_POLICY = "dopusk-deny-service-account";
const USERS_ALLOW_PERMISSION = "dopusk-users-allow";
const PROTECTED_PERMISSION = "dopusk-users-deny-protected";
const PRIVILEGED_GROUP_PERMISSION = "dopusk-groups-deny-privileged";

// The realm is not in a state the recipe may take over; nothing was written.
export class RealmRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RealmRefusedError";
  }
}

export interface ClientRepresentation {
  id: string;
  clientId: string;
}

// The only realm-management role ADR-0002 allows the service account.
const ALLOWED_MANAGEMENT_ROLE = "view-realm";

interface RoleRepresentation {
  id: string;
  name: string;
  composite?: boolean;
}

export interface RoleCompositeNode {
  id: string;
  compositeIds: readonly string[];
}

export function computeForbiddenRoleClosure(
  roles: readonly RoleCompositeNode[],
  seedForbiddenRoleIds: readonly string[],
): string[] {
  const forbidden = new Set(seedForbiddenRoleIds);
  const parentsByChild = new Map<string, string[]>();

  for (const role of roles) {
    for (const childId of role.compositeIds) {
      let parents = parentsByChild.get(childId);
      if (!parents) {
        parents = [];
        parentsByChild.set(childId, parents);
      }
      parents.push(role.id);
    }
  }

  const queue = [...forbidden];
  while (queue.length > 0) {
    const childId = queue.pop();
    if (!childId) continue;
    const parents = parentsByChild.get(childId);
    if (!parents) continue;
    for (const parentId of parents) {
      if (!forbidden.has(parentId)) {
        forbidden.add(parentId);
        queue.push(parentId);
      }
    }
  }

  return [...forbidden];
}

export interface UserRepresentation {
  id: string;
  username: string;
}

interface ClientScopeRepresentation {
  id: string;
  name: string;
}

interface PolicyRepresentation {
  id: string;
  name: string;
  logic?: string;
  decisionStrategy?: string;
  resourceType?: string;
}

interface UserPolicyRepresentation extends PolicyRepresentation {
  users?: string[];
}

interface AuthzNamed {
  name: string;
}

interface UserProfileAttribute {
  name: string;
  permissions?: {
    view?: string[];
    edit?: string[];
  };
  [key: string]: unknown;
}

interface UserProfileConfig {
  attributes?: UserProfileAttribute[];
  [key: string]: unknown;
}

interface RealmRepresentation {
  adminPermissionsEnabled?: boolean;
  registrationAllowed?: boolean;
  smtpServer?: Record<string, string>;
  [key: string]: unknown;
}

interface Context {
  admin: KeycloakAdminClient;
  dryRun: boolean;
  steps: SetupStep[];
  // Undefined only in a dry run on a realm where admin permissions are still off.
  apClientId?: string;
  policyIds: Map<string, string>;
}

interface PermissionSpec {
  name: string;
  resourceType: string;
  resources?: readonly string[];
  scopes: readonly string[];
  policy: string;
}

const EMAIL_PERMISSIONS = { view: ["admin", "user"], edit: ["admin"] };

const PROTECTED_USER_SCOPES = [
  "manage",
  // Defense-in-depth; manage deny already blocks reset-password via fallback.
  "reset-password",
  "map-roles",
  "impersonate",
  "delegate",
];

interface GroupRepresentation {
  id: string;
}

function sameSet(a: Iterable<string>, b: Iterable<string>): boolean {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((item) => right.has(item));
}

function setDiff(label: string, current: Iterable<string>, desired: Iterable<string>): string[] {
  const have = new Set(current);
  const want = new Set(desired);
  const added = [...want].filter((item) => !have.has(item)).length;
  const removed = [...have].filter((item) => !want.has(item)).length;
  return added + removed === 0 ? [] : [`${label} +${added} -${removed}`];
}

async function record(
  ctx: Context,
  name: string,
  action: StepAction,
  detail: string,
  write: () => Promise<unknown>,
): Promise<void> {
  if (action !== "unchanged" && !ctx.dryRun) await write();
  ctx.steps.push({ name, action, detail });
}

// Only a write reaches this, and a write never runs without the admin-permissions client.
function authzPath(ctx: Context, rest: string): string {
  if (!ctx.apClientId) throw new Error("Built-in admin-permissions client not found");
  return `/clients/${ctx.apClientId}/authz/resource-server/${rest}`;
}

function policyId(ctx: Context, name: string): string {
  const id = ctx.policyIds.get(name);
  if (!id) throw new Error(`Policy ${name} is not known`);
  return id;
}

// Returns true when a dry run found admin permissions off: the built-in client does not exist yet.
async function ensureRealm(ctx: Context, smtp: SmtpConfig | undefined): Promise<boolean> {
  const realm = await ctx.admin.expectOk<RealmRepresentation>("");
  const changes: RealmRepresentation = {};
  if (realm.adminPermissionsEnabled !== true) changes.adminPermissionsEnabled = true;
  if (realm.registrationAllowed !== false) changes.registrationAllowed = false;
  if (smtp) {
    const desired = {
      host: smtp.host,
      port: String(smtp.port),
      from: smtp.from,
      fromDisplayName: smtp.fromDisplayName ?? "dopusk",
      ssl: "false",
      starttls: "false",
      auth: "false",
    };
    const current = realm.smtpServer ?? {};
    if (Object.entries(desired).some(([key, value]) => current[key] !== value)) {
      changes.smtpServer = desired;
    }
  }
  await record(
    ctx,
    "realm: admin permissions on, self-registration off",
    Object.keys(changes).length > 0 ? "update" : "unchanged",
    Object.keys(changes).join(", "),
    () => ctx.admin.expectOk("", { method: "PUT", body: JSON.stringify(changes) }),
  );
  return ctx.dryRun && realm.adminPermissionsEnabled !== true;
}

async function ensureUserProfile(ctx: Context): Promise<void> {
  const profile = await ctx.admin.expectOk<UserProfileConfig>("/users/profile");
  const email = profile.attributes?.find((attr) => attr.name === "email");
  if (!email) throw new Error("The user profile of the realm has no email attribute");
  const permissions = email.permissions;
  const same =
    sameSet(permissions?.view ?? [], EMAIL_PERMISSIONS.view) &&
    sameSet(permissions?.edit ?? [], EMAIL_PERMISSIONS.edit);
  await record(
    ctx,
    "user profile: email editable by administrators only",
    same ? "unchanged" : "update",
    "",
    () => {
      const attributes = (profile.attributes ?? []).map((attr) =>
        attr.name === "email" ? { ...attr, permissions: EMAIL_PERMISSIONS } : attr,
      );
      return ctx.admin.expectOk("/users/profile", {
        method: "PUT",
        body: JSON.stringify({ ...profile, attributes }),
      });
    },
  );
}

export interface RoleCatalog {
  clients: ClientRepresentation[];
  clientRoles: Map<string, RoleRepresentation[]>;
  realmRoles: RoleRepresentation[];
}

export async function loadRoleCatalog(admin: KeycloakAdminClient): Promise<RoleCatalog> {
  const clients = await admin.list<ClientRepresentation>("/clients");
  const roleLists = await Promise.all(
    clients.map((client) => admin.list<RoleRepresentation>(`/clients/${client.id}/roles`)),
  );
  const clientRoles = new Map(clients.map((client, index) => [client.id, roleLists[index] ?? []]));
  return { clients, clientRoles, realmRoles: await admin.list<RoleRepresentation>("/roles") };
}

export function findCatalogClient(
  catalog: RoleCatalog,
  clientId: string,
): ClientRepresentation | undefined {
  return catalog.clients.find((client) => client.clientId === clientId);
}

async function ensureServiceClient(
  ctx: Context,
  svcClient: ClientRepresentation,
  svcAccount: UserRepresentation,
  rmClient: ClientRepresentation,
  catalog: RoleCatalog,
): Promise<void> {
  const { admin } = ctx;

  // Built-in kc-admin-api client scope: without it the Admin REST API rejects the token audience.
  const allScopes = await admin.expectOk<ClientScopeRepresentation[]>("/client-scopes");
  const kcAdminApiScope = allScopes.find((scope) => scope.name === "kc-admin-api");
  if (!kcAdminApiScope) {
    throw new Error("Built-in client scope kc-admin-api not found (requires Keycloak 26.x)");
  }
  const defaultScopes = await admin.expectOk<ClientScopeRepresentation[]>(
    `/clients/${svcClient.id}/default-client-scopes`,
  );
  await record(
    ctx,
    "service client: default scope kc-admin-api",
    defaultScopes.some((scope) => scope.id === kcAdminApiScope.id) ? "unchanged" : "update",
    "",
    () =>
      admin.expectOk(`/clients/${svcClient.id}/default-client-scopes/${kcAdminApiScope.id}`, {
        method: "PUT",
      }),
  );

  // Roles in FGAP v2 has no view scope; the read-only realm-management:view-realm covers GET /roles and GET /realm.
  const viewRealm = catalog.clientRoles
    .get(rmClient.id)
    ?.find((role) => role.name === ALLOWED_MANAGEMENT_ROLE);
  if (!viewRealm) throw new Error("realm-management:view-realm role not found");
  const mapped = await admin.expectOk<RoleRepresentation[]>(
    `/users/${svcAccount.id}/role-mappings/clients/${rmClient.id}`,
  );
  const scopeMapped = await admin.expectOk<RoleRepresentation[]>(
    `/clients/${svcClient.id}/scope-mappings/clients/${rmClient.id}`,
  );
  const missing = [
    ...(mapped.some((role) => role.id === viewRealm.id) ? [] : ["role mapping"]),
    ...(scopeMapped.some((role) => role.id === viewRealm.id) ? [] : ["scope mapping"]),
  ];
  await record(
    ctx,
    "service account: realm-management:view-realm",
    missing.length > 0 ? "update" : "unchanged",
    missing.map((what) => `add ${what}`).join(", "),
    async () => {
      if (missing.includes("role mapping")) {
        await admin.expectOk(`/users/${svcAccount.id}/role-mappings/clients/${rmClient.id}`, {
          method: "POST",
          body: JSON.stringify([viewRealm]),
        });
      }
      if (missing.includes("scope mapping")) {
        await admin.expectOk(`/clients/${svcClient.id}/scope-mappings/clients/${rmClient.id}`, {
          method: "POST",
          body: JSON.stringify([viewRealm]),
        });
      }
    },
  );
}

function serviceAccountOf(
  admin: KeycloakAdminClient,
  client: ClientRepresentation,
): Promise<UserRepresentation> {
  return admin.expectOk<UserRepresentation>(`/clients/${client.id}/service-account-user`);
}

// A realm-management role is an admin grant that no deny permission overrides: with one, the
// protected accounts are not protected. Effective sets cover composites, groups and the default
// and optional client scopes.
async function checkServiceAccountRoles(
  ctx: Context,
  svcClient: ClientRepresentation,
  svcAccount: UserRepresentation,
  rmClient: ClientRepresentation,
): Promise<void> {
  const optional = await ctx.admin.expectOk<ClientScopeRepresentation[]>(
    `/clients/${svcClient.id}/optional-client-scopes`,
  );
  // Without the scope parameter the evaluation leaves out the optional scopes a token request may ask for.
  const requested =
    optional.length > 0
      ? `?scope=${encodeURIComponent(optional.map((scope) => scope.name).join(" "))}`
      : "";
  const [held, scoped] = await Promise.all([
    ctx.admin.expectOk<RoleRepresentation[]>(
      `/users/${svcAccount.id}/role-mappings/clients/${rmClient.id}/composite`,
    ),
    ctx.admin.expectOk<RoleRepresentation[]>(
      `/clients/${svcClient.id}/evaluate-scopes/scope-mappings/${rmClient.id}/granted${requested}`,
    ),
  ]);
  const excess = (roles: RoleRepresentation[]) =>
    roles
      .map((role) => role.name)
      .filter((name) => name !== ALLOWED_MANAGEMENT_ROLE)
      .sort();
  const found = [
    ["role mappings", excess(held)],
    ["token scope", excess(scoped)],
  ] as const;
  const detail = found
    .filter(([, names]) => names.length > 0)
    .map(([where, names]) => `${where}: ${names.join(", ")}`)
    .join("; ");
  const name = `service account: no realm-management role but ${ALLOWED_MANAGEMENT_ROLE}`;
  if (!detail) {
    ctx.steps.push({ name, action: "unchanged", detail: "" });
    return;
  }
  if (!ctx.dryRun) {
    throw new RealmRefusedError(
      `the service account of ${svcClient.clientId} holds realm-management roles beyond ${ALLOWED_MANAGEMENT_ROLE} (${detail}); they override the deny permissions, so remove them and run again`,
    );
  }
  ctx.steps.push({ name, action: "refuse", detail });
}

async function findByName(
  ctx: Context,
  kind: "policy" | "permission",
  name: string,
): Promise<PolicyRepresentation | undefined> {
  if (!ctx.apClientId) return undefined;
  const found = await ctx.admin.expectOk<PolicyRepresentation[]>(
    authzPath(ctx, `${kind}?name=${encodeURIComponent(name)}&first=0&max=100`),
  );
  return found.find((item) => item.name === name);
}

async function ensureUserPolicy(
  ctx: Context,
  spec: { name: string; logic: "POSITIVE" | "NEGATIVE"; users: string[] },
): Promise<void> {
  const existing = await findByName(ctx, "policy", spec.name);
  const current = existing
    ? await ctx.admin.expectOk<UserPolicyRepresentation>(
        authzPath(ctx, `policy/user/${existing.id}`),
      )
    : undefined;
  if (existing) ctx.policyIds.set(spec.name, existing.id);
  const same =
    current !== undefined &&
    current.logic === spec.logic &&
    sameSet(current.users ?? [], spec.users);
  await record(
    ctx,
    `policy ${spec.name}`,
    current === undefined ? "create" : same ? "unchanged" : "update",
    "",
    async () => {
      if (current) {
        await ctx.admin.expectOk(authzPath(ctx, `policy/user/${current.id}`), {
          method: "PUT",
          body: JSON.stringify({ ...spec, id: current.id }),
        });
        return;
      }
      const created = await ctx.admin.expectOk<PolicyRepresentation>(
        authzPath(ctx, "policy/user"),
        { method: "POST", body: JSON.stringify(spec) },
      );
      ctx.policyIds.set(spec.name, created.id);
    },
  );
}

async function ensureScopePermission(ctx: Context, spec: PermissionSpec): Promise<void> {
  const existing = await findByName(ctx, "permission", spec.name);
  const differences: string[] = [];
  if (existing) {
    const [policies, resources, scopes] = await Promise.all([
      ctx.admin.expectOk<AuthzNamed[]>(authzPath(ctx, `policy/${existing.id}/associatedPolicies`)),
      ctx.admin.expectOk<AuthzNamed[]>(authzPath(ctx, `policy/${existing.id}/resources`)),
      ctx.admin.expectOk<AuthzNamed[]>(authzPath(ctx, `policy/${existing.id}/scopes`)),
    ]);
    if (existing.resourceType !== spec.resourceType) differences.push("resource type");
    if (existing.decisionStrategy !== "UNANIMOUS") differences.push("decision strategy");
    differences.push(
      ...setDiff(
        "policies",
        policies.map((item) => item.name),
        [spec.policy],
      ),
      // Without listed resources Keycloak attaches the resource type itself.
      ...setDiff(
        "resources",
        resources.map((item) => item.name),
        spec.resources ?? [spec.resourceType],
      ),
      ...setDiff(
        "scopes",
        scopes.map((item) => item.name),
        spec.scopes,
      ),
    );
  }
  await record(
    ctx,
    `permission ${spec.name}`,
    !existing ? "create" : differences.length > 0 ? "update" : "unchanged",
    differences.join(", "),
    async () => {
      const body = {
        name: spec.name,
        resourceType: spec.resourceType,
        ...(spec.resources ? { resources: spec.resources } : {}),
        scopes: spec.scopes,
        policies: [policyId(ctx, spec.policy)],
        decisionStrategy: "UNANIMOUS",
      };
      const base = authzPath(ctx, "permission/scope");
      if (existing) {
        await ctx.admin.expectOk(`${base}/${existing.id}`, {
          method: "PUT",
          body: JSON.stringify({ ...body, id: existing.id }),
        });
        return;
      }
      await ctx.admin.expectOk(base, { method: "POST", body: JSON.stringify(body) });
    },
  );
}

export async function findProtectedUsers(
  admin: KeycloakAdminClient,
  usernames: readonly string[],
): Promise<UserRepresentation[]> {
  if (usernames.length === 0) {
    throw new Error("At least one protected username is required: an empty list would deny nobody");
  }
  const users = new Map<string, UserRepresentation>();
  const missing: string[] = [];
  for (const username of usernames) {
    const matches = await admin.expectOk<UserRepresentation[]>(
      `/users?username=${encodeURIComponent(username)}&exact=true`,
    );
    const user = matches[0];
    if (user) users.set(user.id, user);
    else missing.push(username);
  }
  if (missing.length > 0) {
    throw new Error(`Protected users not found in the realm: ${missing.join(", ")}`);
  }
  return [...users.values()];
}

async function resolveProtectedUserIds(
  admin: KeycloakAdminClient,
  usernames: readonly string[],
): Promise<string[]> {
  return (await findProtectedUsers(admin, usernames)).map((user) => user.id);
}

export async function computeForbiddenRoleIds(
  admin: KeycloakAdminClient,
  catalog: RoleCatalog,
  options: SetupPermissionsOptions,
): Promise<string[]> {
  const rmClient = catalog.clients.find((client) => client.clientId === "realm-management");
  const rmRoles = (rmClient && catalog.clientRoles.get(rmClient.id)) ?? [];

  const missingRealmRoles = options.forbiddenRealmRoleNames.filter(
    (name) => !catalog.realmRoles.some((role) => role.name === name),
  );
  const forbiddenClientRoleIds: string[] = [];
  const missingClientRoles: string[] = [];
  for (const { client, role } of options.forbiddenClientRoles ?? []) {
    const clientId = catalog.clients.find((item) => item.clientId === client)?.id;
    const found = clientId
      ? catalog.clientRoles.get(clientId)?.find((item) => item.name === role)
      : undefined;
    if (found) forbiddenClientRoleIds.push(found.id);
    else missingClientRoles.push(`${client}/${role}`);
  }
  const missing = [...missingRealmRoles, ...missingClientRoles];
  if (missing.length > 0) {
    throw new Error(`Forbidden roles not found in the realm: ${missing.join(", ")}`);
  }

  const allRoles = [...catalog.realmRoles, ...[...catalog.clientRoles.values()].flat()];
  const roleGraph: RoleCompositeNode[] = await Promise.all(
    allRoles.map(async (role) => {
      if (!role.composite) return { id: role.id, compositeIds: [] };
      const composites = await admin.expectOk<RoleRepresentation[]>(
        `/roles-by-id/${role.id}/composites`,
      );
      return { id: role.id, compositeIds: composites.map((composite) => composite.id) };
    }),
  );
  const forbiddenRealmRoleIds = catalog.realmRoles
    .filter((role) => options.forbiddenRealmRoleNames.includes(role.name))
    .map((role) => role.id);
  return computeForbiddenRoleClosure(roleGraph, [
    ...rmRoles.map((role) => role.id),
    ...forbiddenRealmRoleIds,
    ...forbiddenClientRoleIds,
  ]);
}

export async function findPrivilegedTargets(
  admin: KeycloakAdminClient,
  catalog: RoleCatalog,
  roleIds: readonly string[],
  protectedGroups: readonly string[],
  serviceAccountId: string,
): Promise<{ users: string[]; groups: string[] }> {
  const forbidden = new Set(roleIds);
  const rolePaths = [
    ...catalog.realmRoles
      .filter((role) => forbidden.has(role.id))
      .map((role) => `/roles/${encodeURIComponent(role.name)}`),
    ...catalog.clients.flatMap((client) =>
      (catalog.clientRoles.get(client.id) ?? [])
        .filter((role) => forbidden.has(role.id))
        .map((role) => `/clients/${client.id}/roles/${encodeURIComponent(role.name)}`),
    ),
  ];
  const users = new Set<string>();
  const groups = new Set<string>();
  for (const path of rolePaths) {
    const [roleUsers, roleGroups] = await Promise.all([
      admin.list<UserRepresentation>(`${path}/users`),
      admin.list<GroupRepresentation>(`${path}/groups`),
    ]);
    for (const user of roleUsers) users.add(user.id);
    for (const group of roleGroups) groups.add(group.id);
  }
  for (const path of protectedGroups) {
    const segments = path.split("/").filter((segment) => segment.length > 0);
    if (
      !path.startsWith("/") ||
      segments.length === 0 ||
      segments.some((segment) => segment === "." || segment === "..")
    ) {
      throw new Error(`Invalid protected group path: ${path}`);
    }
    const group = await admin.expectOk<GroupRepresentation>(
      `/group-by-path/${segments.map(encodeURIComponent).join("/")}`,
    );
    groups.add(group.id);
  }
  const queue = [...groups];
  for (let index = 0; index < queue.length; index++) {
    const id = queue[index];
    if (!id) continue;
    const [members, children] = await Promise.all([
      admin.list<UserRepresentation>(`/groups/${id}/members`),
      admin.list<GroupRepresentation>(`/groups/${id}/children`),
    ]);
    for (const member of members) users.add(member.id);
    for (const child of children) {
      if (!groups.has(child.id)) {
        groups.add(child.id);
        queue.push(child.id);
      }
    }
  }
  users.delete(serviceAccountId);
  return { users: [...users], groups: [...groups] };
}

async function ensurePrivilegedGroups(ctx: Context, groupIds: readonly string[]): Promise<void> {
  if (groupIds.length > 0) {
    await ensureScopePermission(ctx, {
      name: PRIVILEGED_GROUP_PERMISSION,
      resourceType: "Groups",
      resources: groupIds,
      scopes: ["manage", "manage-membership"],
      policy: DENY_POLICY,
    });
    return;
  }
  const existing = await findByName(ctx, "permission", PRIVILEGED_GROUP_PERMISSION);
  await record(
    ctx,
    `permission ${PRIVILEGED_GROUP_PERMISSION}`,
    existing ? "update" : "unchanged",
    existing ? "remove empty permission" : "",
    async () => {
      if (existing)
        await ctx.admin.expectOk(authzPath(ctx, `permission/scope/${existing.id}`), {
          method: "DELETE",
        });
    },
  );
}

async function findClient(
  admin: KeycloakAdminClient,
  clientId: string,
): Promise<ClientRepresentation | undefined> {
  const found = await admin.expectOk<ClientRepresentation[]>(
    `/clients?clientId=${encodeURIComponent(clientId)}`,
  );
  return found.find((client) => client.clientId === clientId);
}

async function findAdminPermissionsClientId(
  admin: KeycloakAdminClient,
): Promise<string | undefined> {
  return (await findClient(admin, "admin-permissions"))?.id;
}

export function serviceClientMissing(serviceClientId: string): Error {
  return new Error(
    `Service client ${serviceClientId} not found: create it first (ADR-0002, step 2)`,
  );
}

function protectedPermissionSpec(protectedUserIds: readonly string[]): PermissionSpec {
  return {
    name: PROTECTED_PERMISSION,
    resourceType: "Users",
    resources: protectedUserIds,
    scopes: PROTECTED_USER_SCOPES,
    policy: DENY_POLICY,
  };
}

async function resyncProtectedAccounts(
  ctx: Context,
  options: SetupPermissionsOptions,
): Promise<void> {
  const svcClient = await findClient(ctx.admin, options.serviceClientId);
  if (!svcClient) throw serviceClientMissing(options.serviceClientId);
  const rmClient = await findClient(ctx.admin, "realm-management");
  if (!rmClient) throw new Error("Built-in realm-management client not found");
  const svcAccount = await serviceAccountOf(ctx.admin, svcClient);

  ctx.apClientId = await findAdminPermissionsClientId(ctx.admin);
  const permission = await findByName(ctx, "permission", PROTECTED_PERMISSION);
  const denyPolicy = await findByName(ctx, "policy", DENY_POLICY);
  if (!permission || !denyPolicy) {
    throw new Error(
      `${PROTECTED_PERMISSION} or ${DENY_POLICY} is missing: run the setup without --protect-only first`,
    );
  }
  // Re-syncing another client's deny would leave the configured one unchecked and report it protected.
  const deny = await ctx.admin.expectOk<UserPolicyRepresentation>(
    authzPath(ctx, `policy/user/${denyPolicy.id}`),
  );
  if (!sameSet(deny.users ?? [], [svcAccount.id])) {
    throw new RealmRefusedError(
      `${DENY_POLICY} does not target the service account of ${svcClient.clientId}: run the setup without --protect-only for this client first`,
    );
  }
  if (deny.logic !== "NEGATIVE") {
    throw new RealmRefusedError(
      `${DENY_POLICY} has the logic ${deny.logic ?? "unset"} instead of NEGATIVE, so its permissions grant instead of deny: run the setup without --protect-only to restore it`,
    );
  }
  await checkServiceAccountRoles(ctx, svcClient, svcAccount, rmClient);
  ctx.policyIds.set(DENY_POLICY, denyPolicy.id);
  const catalog = await loadRoleCatalog(ctx.admin);
  const roleIds = await computeForbiddenRoleIds(ctx.admin, catalog, options);
  const targets = await findPrivilegedTargets(
    ctx.admin,
    catalog,
    roleIds,
    options.protectedGroups ?? [],
    svcAccount.id,
  );
  const protectedUserIds = await resolveProtectedUserIds(ctx.admin, options.protectedUsernames);
  await ensurePrivilegedGroups(ctx, targets.groups);
  await ensureScopePermission(
    ctx,
    protectedPermissionSpec([...new Set([...protectedUserIds, ...targets.users])]),
  );
}

// --protect-only leaves the allow permissions as the last full run, or the operator, wrote them.
export async function grantsUserRoleMapping(admin: KeycloakAdminClient): Promise<boolean> {
  const apClientId = await findAdminPermissionsClientId(admin);
  const ctx: Context = { admin, dryRun: true, steps: [], policyIds: new Map(), apClientId };
  const allow = await findByName(ctx, "permission", USERS_ALLOW_PERMISSION);
  if (!allow) return false;
  const scopes = await admin.expectOk<AuthzNamed[]>(authzPath(ctx, `policy/${allow.id}/scopes`));
  return scopes.some((scope) => scope.name === "map-roles");
}

// Applies the recipe of ADR-0002 to the realm and tells, step by step, what it changed. Every step
// reads the current state first and writes only when it differs, so a second run changes nothing.
export async function setupKeycloakPermissions(
  admin: KeycloakAdminClient,
  options: SetupPermissionsOptions,
  run: SetupRunOptions = {},
): Promise<SetupStep[]> {
  const ctx: Context = { admin, dryRun: run.dryRun === true, steps: [], policyIds: new Map() };

  if (run.protectOnly) {
    await resyncProtectedAccounts(ctx, options);
    return ctx.steps;
  }

  // Everything the configuration names is looked up, and the service account checked, before the first write.
  const catalog = await loadRoleCatalog(admin);
  const svcClient = findCatalogClient(catalog, options.serviceClientId);
  if (!svcClient) throw serviceClientMissing(options.serviceClientId);
  const rmClient = findCatalogClient(catalog, "realm-management");
  if (!rmClient) throw new Error("Built-in realm-management client not found");
  const protectedUserIds = await resolveProtectedUserIds(admin, options.protectedUsernames);
  const forbiddenRoleIds = await computeForbiddenRoleIds(admin, catalog, options);
  const svcAccount = await serviceAccountOf(admin, svcClient);
  const targets = await findPrivilegedTargets(
    admin,
    catalog,
    forbiddenRoleIds,
    options.protectedGroups ?? [],
    svcAccount.id,
  );
  await checkServiceAccountRoles(ctx, svcClient, svcAccount, rmClient);

  const permissionsPending = await ensureRealm(ctx, options.smtp);
  await ensureUserProfile(ctx);
  await ensureServiceClient(ctx, svcClient, svcAccount, rmClient, catalog);
  ctx.apClientId = await findAdminPermissionsClientId(admin);
  if (!ctx.apClientId && !permissionsPending) {
    throw new Error("Built-in admin-permissions client not found (FGAP v2 not enabled)");
  }

  await ensureUserPolicy(ctx, { name: ALLOW_POLICY, logic: "POSITIVE", users: [svcAccount.id] });
  await ensureUserPolicy(ctx, { name: DENY_POLICY, logic: "NEGATIVE", users: [svcAccount.id] });
  await ensurePrivilegedGroups(ctx, targets.groups);

  // Denies go first: a run that fails halfway must not leave a wider allow without them.
  const permissions: PermissionSpec[] = [
    protectedPermissionSpec([...new Set([...protectedUserIds, ...targets.users])]),
    {
      name: "dopusk-roles-deny-forbidden",
      resourceType: "Roles",
      resources: forbiddenRoleIds,
      scopes: ["map-role"],
      policy: DENY_POLICY,
    },
    {
      name: USERS_ALLOW_PERMISSION,
      resourceType: "Users",
      scopes: ["view", "manage", "manage-group-membership", "map-roles"],
      policy: ALLOW_POLICY,
    },
    {
      name: "dopusk-groups-allow",
      resourceType: "Groups",
      scopes: ["view", "manage", "view-members", "manage-membership"],
      policy: ALLOW_POLICY,
    },
    {
      name: "dopusk-roles-allow",
      resourceType: "Roles",
      scopes: ["map-role"],
      policy: ALLOW_POLICY,
    },
    {
      name: "dopusk-clients-view",
      resourceType: "Clients",
      scopes: ["view"],
      policy: ALLOW_POLICY,
    },
  ];
  for (const spec of permissions) {
    await ensureScopePermission(ctx, spec);
  }
  return ctx.steps;
}
