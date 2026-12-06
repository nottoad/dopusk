import type { KeycloakAdminClient } from "./keycloak-http";

export interface SmtpConfig {
  host: string;
  port: number | string;
  from: string;
  fromDisplayName?: string;
}

export interface SetupPermissionsOptions {
  serviceClientId: string;
  protectedUsernames: readonly string[];
  protectedGroups?: readonly string[];
  forbiddenRealmRoleNames: readonly string[];
  forbiddenClientRoles?: readonly { client: string; role: string }[];
  smtp?: SmtpConfig;
}

interface ClientRepresentation {
  id: string;
  clientId: string;
}

interface RoleRepresentation {
  id: string;
  name: string;
  composite?: boolean;
}

interface RoleCompositeNode {
  id: string;
  compositeIds: readonly string[];
}

function computeForbiddenRoleClosure(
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

interface UserRepresentation {
  id: string;
  username: string;
}

interface GroupRepresentation {
  id: string;
}

interface ClientScopeRepresentation {
  id: string;
  name: string;
}

interface PolicyRepresentation {
  id: string;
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

async function ensureScopePermission(
  admin: KeycloakAdminClient,
  apClientId: string,
  existingPermissions: readonly PolicyRepresentation[],
  spec: {
    name: string;
    resourceType: string;
    resources?: string[];
    scopes: string[];
    policies: string[];
  },
): Promise<void> {
  const existing = existingPermissions.find((p) => p.name === spec.name);
  const body = {
    name: spec.name,
    resourceType: spec.resourceType,
    ...(spec.resources ? { resources: spec.resources } : {}),
    scopes: spec.scopes,
    policies: spec.policies,
    decisionStrategy: "UNANIMOUS",
  };
  if (existing) {
    await admin.expectOk(
      `/clients/${apClientId}/authz/resource-server/permission/scope/${existing.id}`,
      {
        method: "PUT",
        body: JSON.stringify({ ...body, id: existing.id }),
      },
    );
    return;
  }
  await admin.expectOk(`/clients/${apClientId}/authz/resource-server/permission/scope`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

async function ensureUserPolicy(
  admin: KeycloakAdminClient,
  apClientId: string,
  existingPolicies: readonly PolicyRepresentation[],
  spec: { name: string; logic: "POSITIVE" | "NEGATIVE"; users: string[] },
): Promise<string> {
  const existing = existingPolicies.find((p) => p.name === spec.name);
  if (existing) {
    await admin.expectOk(
      `/clients/${apClientId}/authz/resource-server/policy/user/${existing.id}`,
      {
        method: "PUT",
        body: JSON.stringify({ ...spec, id: existing.id }),
      },
    );
    return existing.id;
  }
  const created = await admin.expectOk<PolicyRepresentation>(
    `/clients/${apClientId}/authz/resource-server/policy/user`,
    {
      method: "POST",
      body: JSON.stringify(spec),
    },
  );
  return created.id;
}

export async function setupKeycloakFixturePermissions(
  admin: KeycloakAdminClient,
  options: SetupPermissionsOptions,
): Promise<void> {
  const realm = await admin.expectOk<RealmRepresentation>("");
  const realmUpdates: RealmRepresentation = {
    ...realm,
    adminPermissionsEnabled: true,
    registrationAllowed: false,
  };
  if (options.smtp) {
    realmUpdates.smtpServer = {
      host: options.smtp.host,
      port: String(options.smtp.port),
      from: options.smtp.from,
      fromDisplayName: options.smtp.fromDisplayName ?? "dopusk",
      ssl: "false",
      starttls: "false",
      auth: "false",
    };
  }
  await admin.expectOk("", {
    method: "PUT",
    body: JSON.stringify(realmUpdates),
  });

  const userProfile = await admin.expectOk<UserProfileConfig>("/users/profile");
  if (Array.isArray(userProfile.attributes)) {
    const updatedAttributes = userProfile.attributes.map((attr) => {
      if (attr.name !== "email") return attr;
      return {
        ...attr,
        permissions: {
          view: ["admin", "user"],
          edit: ["admin"],
        },
      };
    });
    await admin.expectOk("/users/profile", {
      method: "PUT",
      body: JSON.stringify({ ...userProfile, attributes: updatedAttributes }),
    });
  }

  const svcClients = await admin.expectOk<ClientRepresentation[]>(
    `/clients?clientId=${encodeURIComponent(options.serviceClientId)}`,
  );
  const svcClient = svcClients.find((c) => c.clientId === options.serviceClientId);
  if (!svcClient) {
    throw new Error(`Service client ${options.serviceClientId} not found`);
  }

  // Ensure built-in kc-admin-api client scope is attached so Admin REST API accepts the token audience.
  const allScopes = await admin.expectOk<ClientScopeRepresentation[]>("/client-scopes");
  const kcAdminApiScope = allScopes.find((s) => s.name === "kc-admin-api");
  if (!kcAdminApiScope) {
    throw new Error("Built-in client scope kc-admin-api not found (requires Keycloak 26.x)");
  }
  const currentDefaultScopes = await admin.expectOk<ClientScopeRepresentation[]>(
    `/clients/${svcClient.id}/default-client-scopes`,
  );
  if (!currentDefaultScopes.some((s) => s.id === kcAdminApiScope.id)) {
    await admin.expectOk(`/clients/${svcClient.id}/default-client-scopes/${kcAdminApiScope.id}`, {
      method: "PUT",
    });
  }

  const svcAccountUser = await admin.expectOk<UserRepresentation>(
    `/clients/${svcClient.id}/service-account-user`,
  );

  // Roles in FGAP v2 has no view scope; grant only read-only realm-management:view-realm for GET /roles & GET /realm.
  const allClients = await admin.list<ClientRepresentation>("/clients");
  const rmClient = allClients.find((c) => c.clientId === "realm-management");
  if (!rmClient) {
    throw new Error("Built-in realm-management client not found");
  }
  const clientRolesList = await Promise.all(
    allClients.map((c) => admin.list<RoleRepresentation>(`/clients/${c.id}/roles`)),
  );
  const rmClientIndex = allClients.findIndex((c) => c.id === rmClient.id);
  const rmRoles = clientRolesList[rmClientIndex] ?? [];
  const viewRealmRole = rmRoles.find((r) => r.name === "view-realm");
  if (!viewRealmRole) {
    throw new Error("realm-management:view-realm role not found");
  }
  await admin.expectOk(`/users/${svcAccountUser.id}/role-mappings/clients/${rmClient.id}`, {
    method: "POST",
    body: JSON.stringify([viewRealmRole]),
  });
  await admin.expectOk(`/clients/${svcClient.id}/scope-mappings/clients/${rmClient.id}`, {
    method: "POST",
    body: JSON.stringify([viewRealmRole]),
  });

  const apClients = await admin.expectOk<ClientRepresentation[]>(
    "/clients?clientId=admin-permissions",
  );
  const apClient = apClients.find((c) => c.clientId === "admin-permissions");
  if (!apClient) {
    throw new Error("Built-in admin-permissions client not found (FGAP v2 not enabled)");
  }

  const existingPolicies = await admin.expectOk<PolicyRepresentation[]>(
    `/clients/${apClient.id}/authz/resource-server/policy`,
  );
  const existingPermissions = await admin.expectOk<PolicyRepresentation[]>(
    `/clients/${apClient.id}/authz/resource-server/permission`,
  );

  const allowPolicyId = await ensureUserPolicy(admin, apClient.id, existingPolicies, {
    name: "dopusk-allow-service-account",
    logic: "POSITIVE",
    users: [svcAccountUser.id],
  });
  const denyPolicyId = await ensureUserPolicy(admin, apClient.id, existingPolicies, {
    name: "dopusk-deny-service-account",
    logic: "NEGATIVE",
    users: [svcAccountUser.id],
  });

  const protectedUserIds: string[] = [];
  for (const username of options.protectedUsernames) {
    const matches = await admin.expectOk<UserRepresentation[]>(
      `/users?username=${encodeURIComponent(username)}&exact=true`,
    );
    const user = matches[0];
    if (!user) {
      throw new Error(`Protected user ${username} not found`);
    }
    protectedUserIds.push(user.id);
  }

  const realmRoles = await admin.list<RoleRepresentation>("/roles");
  const allRoles = [...realmRoles, ...clientRolesList.flat()];
  const roleGraph: RoleCompositeNode[] = await Promise.all(
    allRoles.map(async (role) => {
      if (!role.composite) {
        return { id: role.id, compositeIds: [] };
      }
      const composites = await admin.expectOk<RoleRepresentation[]>(
        `/roles-by-id/${role.id}/composites`,
      );
      return {
        id: role.id,
        compositeIds: composites.map((c) => c.id),
      };
    }),
  );

  const forbiddenRealmRoleIds = realmRoles
    .filter((r) => options.forbiddenRealmRoleNames.includes(r.name))
    .map((r) => r.id);
  const forbiddenClientRoleIds = (options.forbiddenClientRoles ?? []).map(({ client, role }) => {
    const index = allClients.findIndex((entry) => entry.clientId === client);
    const match = clientRolesList[index]?.find((entry) => entry.name === role);
    if (!match) throw new Error(`Forbidden role ${client}/${role} not found`);
    return match.id;
  });
  const seedForbiddenRoleIds = [
    ...rmRoles.map((r) => r.id),
    ...forbiddenRealmRoleIds,
    ...forbiddenClientRoleIds,
  ];
  const forbiddenRoleIds = computeForbiddenRoleClosure(roleGraph, seedForbiddenRoleIds);
  const forbidden = new Set(forbiddenRoleIds);
  const rolePaths = [
    ...realmRoles
      .filter((role) => forbidden.has(role.id))
      .map((role) => `/roles/${encodeURIComponent(role.name)}`),
    ...allClients.flatMap((client, index) =>
      (clientRolesList[index] ?? [])
        .filter((role) => forbidden.has(role.id))
        .map((role) => `/clients/${client.id}/roles/${encodeURIComponent(role.name)}`),
    ),
  ];
  const groups = new Set<string>();
  for (const path of rolePaths) {
    const [users, roleGroups] = await Promise.all([
      admin.list<UserRepresentation>(`${path}/users`),
      admin.list<GroupRepresentation>(`${path}/groups`),
    ]);
    for (const user of users) {
      if (user.id !== svcAccountUser.id) protectedUserIds.push(user.id);
    }
    for (const group of roleGroups) groups.add(group.id);
  }
  for (const path of options.protectedGroups ?? []) {
    const group = await admin.expectOk<GroupRepresentation>(
      `/group-by-path/${path.split("/").filter(Boolean).map(encodeURIComponent).join("/")}`,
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
    for (const member of members) {
      if (member.id !== svcAccountUser.id) protectedUserIds.push(member.id);
    }
    for (const child of children) {
      if (!groups.has(child.id)) {
        groups.add(child.id);
        queue.push(child.id);
      }
    }
  }
  if (groups.size > 0) {
    await ensureScopePermission(admin, apClient.id, existingPermissions, {
      name: "dopusk-groups-deny-privileged",
      resourceType: "Groups",
      resources: [...groups],
      scopes: ["manage", "manage-membership"],
      policies: [denyPolicyId],
    });
  }

  await ensureScopePermission(admin, apClient.id, existingPermissions, {
    name: "dopusk-users-allow",
    resourceType: "Users",
    scopes: ["view", "manage", "manage-group-membership", "map-roles"],
    policies: [allowPolicyId],
  });

  if (protectedUserIds.length > 0) {
    await ensureScopePermission(admin, apClient.id, existingPermissions, {
      name: "dopusk-users-deny-protected",
      resourceType: "Users",
      resources: [...new Set(protectedUserIds)],
      scopes: [
        "manage",
        // Defense-in-depth; manage deny already blocks reset-password via fallback.
        "reset-password",
        "map-roles",
        "impersonate",
        "delegate",
      ],
      policies: [denyPolicyId],
    });
  }

  await ensureScopePermission(admin, apClient.id, existingPermissions, {
    name: "dopusk-groups-allow",
    resourceType: "Groups",
    scopes: ["view", "manage", "view-members", "manage-membership"],
    policies: [allowPolicyId],
  });

  await ensureScopePermission(admin, apClient.id, existingPermissions, {
    name: "dopusk-roles-allow",
    resourceType: "Roles",
    scopes: ["map-role"],
    policies: [allowPolicyId],
  });

  if (forbiddenRoleIds.length > 0) {
    await ensureScopePermission(admin, apClient.id, existingPermissions, {
      name: "dopusk-roles-deny-forbidden",
      resourceType: "Roles",
      resources: forbiddenRoleIds,
      scopes: ["map-role"],
      policies: [denyPolicyId],
    });
  }

  await ensureScopePermission(admin, apClient.id, existingPermissions, {
    name: "dopusk-clients-view",
    resourceType: "Clients",
    scopes: ["view"],
    policies: [allowPolicyId],
  });
}
