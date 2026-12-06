import { describe, expect, test } from "bun:test";
import { KeycloakAdminClient as SetupAdminClient } from "../../apps/cli/src/keycloak-setup/keycloak-http";
import { setupKeycloakPermissions } from "../../apps/cli/src/keycloak-setup/setup-permissions";
import {
  KeycloakAdminClient as FixtureAdminClient,
  setupKeycloakFixturePermissions,
} from "../../packages/connector-keycloak/testing/index";

interface ClientRep {
  id: string;
  clientId: string;
}

interface RoleRep {
  id: string;
  name: string;
  composite?: boolean;
}

interface UserRep {
  id: string;
  username: string;
}

interface PolicyRep {
  id: string;
  name: string;
  logic?: string;
  users?: string[];
}

interface PermissionRep {
  id: string;
  name: string;
  resourceType: string;
  resources?: string[];
  scopes: string[];
  policies: string[];
  decisionStrategy: string;
}

interface RealmState {
  realm: {
    adminPermissionsEnabled: boolean;
    registrationAllowed: boolean;
    smtpServer?: Record<string, string>;
  };
  userProfile: {
    attributes: Array<{
      name: string;
      permissions?: { view?: string[]; edit?: string[] };
    }>;
  };
  clients: ClientRep[];
  clientScopes: Array<{ id: string; name: string }>;
  defaultClientScopes: Map<string, string[]>;
  optionalClientScopes: Map<string, string[]>;
  serviceAccountUsers: Map<string, UserRep>;
  users: UserRep[];
  realmRoles: RoleRep[];
  clientRoles: Map<string, RoleRep[]>;
  composites: Map<string, RoleRep[]>;
  userClientRoleMappings: Map<string, RoleRep[]>;
  clientScopeMappings: Map<string, RoleRep[]>;
  policies: PolicyRep[];
  permissions: PermissionRep[];
}

function createInitialState(): RealmState {
  const clients: ClientRep[] = [
    { id: "client-rm", clientId: "realm-management" },
    { id: "client-ap", clientId: "admin-permissions" },
    { id: "client-svc", clientId: "dopusk-connector" },
  ];
  for (let i = 0; i < 105; i += 1) {
    clients.push({ id: `client-extra-${i}`, clientId: `extra-app-${i}` });
  }

  const rmRoles: RoleRep[] = [
    { id: "role-rm-view-realm", name: "view-realm" },
    { id: "role-rm-manage-users", name: "manage-users" },
  ];

  const realmRoles: RoleRep[] = [];
  for (let i = 0; i < 105; i += 1) {
    realmRoles.push({ id: `role-filler-${i}`, name: `filler-role-${i}` });
  }
  realmRoles.push(
    { id: "role-custom-admin", name: "realm-admin-custom" },
    { id: "role-composite-forbidden", name: "composite-forbidden", composite: true },
    { id: "role-composite-nested", name: "composite-forbidden-nested", composite: true },
    { id: "role-benign", name: "app-viewer" },
  );

  const clientRoles = new Map<string, RoleRep[]>([
    ["client-rm", rmRoles],
    ["client-ap", []],
    ["client-svc", []],
    [
      "client-extra-104",
      [
        { id: "role-extra-composite", name: "extra-composite", composite: true },
        { id: "role-extra-forbidden", name: "custom-admin" },
      ],
    ],
  ]);

  const composites = new Map<string, RoleRep[]>([
    ["role-composite-forbidden", [{ id: "role-custom-admin", name: "realm-admin-custom" }]],
    [
      "role-composite-nested",
      [{ id: "role-composite-forbidden", name: "composite-forbidden", composite: true }],
    ],
    ["role-extra-composite", [{ id: "role-rm-manage-users", name: "manage-users" }]],
  ]);

  return {
    realm: {
      adminPermissionsEnabled: false,
      registrationAllowed: true,
    },
    userProfile: {
      attributes: [
        { name: "username", permissions: { view: ["admin", "user"], edit: ["admin"] } },
        { name: "email", permissions: { view: ["admin", "user"], edit: ["admin", "user"] } },
      ],
    },
    clients,
    clientScopes: [{ id: "scope-kc-admin", name: "kc-admin-api" }],
    defaultClientScopes: new Map([["client-svc", []]]),
    optionalClientScopes: new Map([["client-svc", []]]),
    serviceAccountUsers: new Map([
      ["client-svc", { id: "user-svc-acct", username: "service-account-dopusk-connector" }],
    ]),
    users: [
      { id: "user-admin", username: "dopusk-admin" },
      { id: "user-break-glass", username: "break-glass" },
      { id: "user-alice", username: "alice" },
    ],
    realmRoles,
    clientRoles,
    composites,
    userClientRoleMappings: new Map(),
    clientScopeMappings: new Map(),
    policies: [],
    permissions: [],
  };
}

function paginate<T>(items: readonly T[], url: URL): T[] {
  const firstParam = url.searchParams.get("first");
  const maxParam = url.searchParams.get("max");
  const first = firstParam ? Number(firstParam) : 0;
  // Keycloak defaults max to 100 when omitted.
  const max = maxParam ? Number(maxParam) : 100;
  return items.slice(first, first + max);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new Error(`Expected string for ${field}`);
  }
  return value;
}

function readOptionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  return readString(value, field);
}

function readOptionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new Error(`Expected boolean for ${field}`);
  }
  return value;
}

function readStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value)) {
    throw new Error(`Expected array for ${field}`);
  }
  return value.map((item, idx) => readString(item, `${field}[${idx}]`));
}

function readOptionalStringArray(value: unknown, field: string): string[] | undefined {
  if (value === undefined) return undefined;
  return readStringArray(value, field);
}

function readStringRecord(value: unknown, field: string): Record<string, string> {
  if (!isRecord(value)) {
    throw new Error(`Expected object for ${field}`);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = readString(v, `${field}.${k}`);
  }
  return out;
}

function parseRealmPatch(body: unknown): Partial<RealmState["realm"]> {
  if (!isRecord(body)) throw new Error("Expected realm patch object");
  const patch: Partial<RealmState["realm"]> = {};
  const adminPermissionsEnabled = readOptionalBoolean(
    body.adminPermissionsEnabled,
    "adminPermissionsEnabled",
  );
  if (adminPermissionsEnabled !== undefined) {
    patch.adminPermissionsEnabled = adminPermissionsEnabled;
  }
  const registrationAllowed = readOptionalBoolean(body.registrationAllowed, "registrationAllowed");
  if (registrationAllowed !== undefined) {
    patch.registrationAllowed = registrationAllowed;
  }
  if (body.smtpServer !== undefined) {
    patch.smtpServer = readStringRecord(body.smtpServer, "smtpServer");
  }
  return patch;
}

function parseUserProfile(body: unknown): RealmState["userProfile"] {
  if (!isRecord(body) || !Array.isArray(body.attributes)) {
    throw new Error("Expected userProfile object with attributes array");
  }
  const attributes = body.attributes.map((attr, idx) => {
    if (!isRecord(attr)) {
      throw new Error(`Expected userProfile attribute object at [${idx}]`);
    }
    const name = readString(attr.name, `attributes[${idx}].name`);
    if (attr.permissions === undefined) {
      return { name };
    }
    if (!isRecord(attr.permissions)) {
      throw new Error(`Expected permissions object at attributes[${idx}].permissions`);
    }
    const view = readOptionalStringArray(
      attr.permissions.view,
      `attributes[${idx}].permissions.view`,
    );
    const edit = readOptionalStringArray(
      attr.permissions.edit,
      `attributes[${idx}].permissions.edit`,
    );
    return {
      name,
      permissions: {
        ...(view !== undefined ? { view } : {}),
        ...(edit !== undefined ? { edit } : {}),
      },
    };
  });
  return { attributes };
}

function parseRoles(body: unknown): RoleRep[] {
  if (!Array.isArray(body)) {
    throw new Error("Expected role array");
  }
  return body.map((item, idx) => {
    if (!isRecord(item)) {
      throw new Error(`Expected role object at [${idx}]`);
    }
    const composite = readOptionalBoolean(item.composite, `roles[${idx}].composite`);
    return {
      id: readString(item.id, `roles[${idx}].id`),
      name: readString(item.name, `roles[${idx}].name`),
      ...(composite !== undefined ? { composite } : {}),
    };
  });
}

function parsePolicyPatch(body: unknown): Partial<PolicyRep> {
  if (!isRecord(body)) throw new Error("Expected policy object");
  const patch: Partial<PolicyRep> = {};
  const id = readOptionalString(body.id, "policy.id");
  if (id !== undefined) patch.id = id;
  const name = readOptionalString(body.name, "policy.name");
  if (name !== undefined) patch.name = name;
  const logic = readOptionalString(body.logic, "policy.logic");
  if (logic !== undefined) patch.logic = logic;
  const users = readOptionalStringArray(body.users, "policy.users");
  if (users !== undefined) patch.users = users;
  return patch;
}

function parsePolicyCreate(body: unknown): Omit<PolicyRep, "id"> {
  if (!isRecord(body)) throw new Error("Expected policy object");
  const logic = readOptionalString(body.logic, "policy.logic");
  const users = readOptionalStringArray(body.users, "policy.users");
  return {
    name: readString(body.name, "policy.name"),
    ...(logic !== undefined ? { logic } : {}),
    ...(users !== undefined ? { users } : {}),
  };
}

function parsePermissionCreate(body: unknown): Omit<PermissionRep, "id"> {
  if (!isRecord(body)) throw new Error("Expected permission object");
  const resources = readOptionalStringArray(body.resources, "permission.resources");
  return {
    name: readString(body.name, "permission.name"),
    resourceType: readString(body.resourceType, "permission.resourceType"),
    ...(resources !== undefined ? { resources } : {}),
    scopes: readStringArray(body.scopes, "permission.scopes"),
    policies: readStringArray(body.policies, "permission.policies"),
    decisionStrategy: readString(body.decisionStrategy, "permission.decisionStrategy"),
  };
}

function startFakeKeycloakServer(
  state: RealmState,
  failPermissionCreate: (name: string) => boolean = () => false,
) {
  let seq = 1;
  return Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const prefix = "/admin/realms/dopusk-test";
      if (!url.pathname.startsWith(prefix)) {
        return new Response("Not found", { status: 404 });
      }
      const path = url.pathname.slice(prefix.length);
      const method = req.method.toUpperCase();
      const bodyText = method === "GET" || method === "HEAD" ? "" : await req.text();
      const body: unknown = bodyText ? JSON.parse(bodyText) : undefined;

      const json = (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), {
          status,
          headers: { "content-type": "application/json" },
        });
      const noContent = () => new Response(null, { status: 204 });

      if (path === "" && method === "GET") return json(state.realm);
      if (path === "" && method === "PUT") {
        state.realm = { ...state.realm, ...parseRealmPatch(body) };
        return noContent();
      }

      if (path === "/users/profile" && method === "GET") return json(state.userProfile);
      if (path === "/users/profile" && method === "PUT") {
        state.userProfile = parseUserProfile(body);
        return noContent();
      }

      if (path === "/client-scopes" && method === "GET") return json(state.clientScopes);

      if (path === "/clients" && method === "GET") {
        const clientId = url.searchParams.get("clientId");
        const filtered = clientId
          ? state.clients.filter((c) => c.clientId === clientId)
          : state.clients;
        return json(paginate(filtered, url));
      }

      const defaultScopesMatch = path.match(/^\/clients\/([^/]+)\/default-client-scopes$/);
      if (defaultScopesMatch && method === "GET") {
        const clientId = defaultScopesMatch[1] ?? "";
        const ids = state.defaultClientScopes.get(clientId) ?? [];
        return json(state.clientScopes.filter((s) => ids.includes(s.id)));
      }
      const addDefaultScopeMatch = path.match(
        /^\/clients\/([^/]+)\/default-client-scopes\/([^/]+)$/,
      );
      if (addDefaultScopeMatch && method === "PUT") {
        const clientId = addDefaultScopeMatch[1] ?? "";
        const scopeId = addDefaultScopeMatch[2] ?? "";
        const current = state.defaultClientScopes.get(clientId) ?? [];
        if (!current.includes(scopeId))
          state.defaultClientScopes.set(clientId, [...current, scopeId]);
        return noContent();
      }

      const optionalScopesMatch = path.match(/^\/clients\/([^/]+)\/optional-client-scopes$/);
      if (optionalScopesMatch && method === "GET") {
        const clientId = optionalScopesMatch[1] ?? "";
        const ids = state.optionalClientScopes.get(clientId) ?? [];
        return json(state.clientScopes.filter((s) => ids.includes(s.id)));
      }

      const svcAcctMatch = path.match(/^\/clients\/([^/]+)\/service-account-user$/);
      if (svcAcctMatch && method === "GET") {
        const user = state.serviceAccountUsers.get(svcAcctMatch[1] ?? "");
        return user ? json(user) : new Response("Not found", { status: 404 });
      }

      const clientRolesMatch = path.match(/^\/clients\/([^/]+)\/roles$/);
      if (clientRolesMatch && method === "GET") {
        return json(paginate(state.clientRoles.get(clientRolesMatch[1] ?? "") ?? [], url));
      }

      if (path === "/roles" && method === "GET") {
        return json(paginate(state.realmRoles, url));
      }

      const roleHolders = path.match(/^\/(?:clients\/[^/]+\/)?roles\/([^/]+)\/(users|groups)$/);
      if (roleHolders && method === "GET") {
        const role = decodeURIComponent(roleHolders[1] ?? "");
        const kind = roleHolders[2];
        if (role === "realm-admin-custom" && kind === "users") {
          return json(paginate([state.users[2]], url));
        }
        if (role === "manage-users" && kind === "groups") {
          return json(paginate([{ id: "group-admin" }], url));
        }
        return json([]);
      }
      if (path === "/groups/group-admin/members" && method === "GET") {
        return json(paginate([state.users[1]], url));
      }
      if (path === "/groups/group-admin/children" && method === "GET") {
        return json([{ id: "group-child" }]);
      }
      if (path === "/group-by-path/fixture-explicit" && method === "GET") {
        return json({ id: "group-explicit" });
      }
      if (
        [
          "/groups/group-child/members",
          "/groups/group-child/children",
          "/groups/group-explicit/members",
          "/groups/group-explicit/children",
        ].includes(path) &&
        method === "GET"
      ) {
        return json([]);
      }

      const compositesMatch = path.match(/^\/roles-by-id\/([^/]+)\/composites$/);
      if (compositesMatch && method === "GET") {
        return json(state.composites.get(compositesMatch[1] ?? "") ?? []);
      }

      if (path === "/users" && method === "GET") {
        const username = url.searchParams.get("username");
        const exact = url.searchParams.get("exact") === "true";
        const matches = username
          ? state.users.filter((u) =>
              exact ? u.username === username : u.username.includes(username),
            )
          : state.users;
        return json(paginate(matches, url));
      }

      const userRoleMapMatch = path.match(
        /^\/users\/([^/]+)\/role-mappings\/clients\/([^/]+)(?:\/composite)?$/,
      );
      if (userRoleMapMatch) {
        const key = `${userRoleMapMatch[1]}:${userRoleMapMatch[2]}`;
        if (method === "GET") return json(state.userClientRoleMappings.get(key) ?? []);
        if (method === "POST") {
          const roles = parseRoles(body);
          const current = state.userClientRoleMappings.get(key) ?? [];
          state.userClientRoleMappings.set(key, [...current, ...roles]);
          return noContent();
        }
      }

      const clientScopeMapMatch = path.match(
        /^\/clients\/([^/]+)\/(?:scope-mappings\/clients\/([^/]+)|evaluate-scopes\/scope-mappings\/([^/]+)\/granted)$/,
      );
      if (clientScopeMapMatch) {
        const clientId = clientScopeMapMatch[1] ?? "";
        const targetId = clientScopeMapMatch[2] ?? clientScopeMapMatch[3] ?? "";
        const key = `${clientId}:${targetId}`;
        if (method === "GET") return json(state.clientScopeMappings.get(key) ?? []);
        if (method === "POST") {
          const roles = parseRoles(body);
          const current = state.clientScopeMappings.get(key) ?? [];
          state.clientScopeMappings.set(key, [...current, ...roles]);
          return noContent();
        }
      }

      const authzPrefix = "/clients/client-ap/authz/resource-server";
      if (path === `${authzPrefix}/policy` && method === "GET") {
        const name = url.searchParams.get("name");
        return json(name ? state.policies.filter((p) => p.name === name) : state.policies);
      }
      if (path === `${authzPrefix}/policy/user` && method === "POST") {
        const created: PolicyRep = {
          ...parsePolicyCreate(body),
          id: `pol-${seq++}`,
        };
        state.policies.push(created);
        return json(created, 201);
      }
      const policyUserMatch = path.match(
        /^\/clients\/client-ap\/authz\/resource-server\/policy\/user\/([^/]+)$/,
      );
      if (policyUserMatch) {
        const id = policyUserMatch[1] ?? "";
        if (method === "GET") {
          const found = state.policies.find((p) => p.id === id);
          return found ? json(found) : new Response("Not found", { status: 404 });
        }
        if (method === "PUT") {
          const patch = parsePolicyPatch(body);
          state.policies = state.policies.map((p) => (p.id === id ? { ...p, ...patch } : p));
          return noContent();
        }
      }

      if (path === `${authzPrefix}/permission` && method === "GET") {
        const name = url.searchParams.get("name");
        return json(name ? state.permissions.filter((p) => p.name === name) : state.permissions);
      }
      if (path === `${authzPrefix}/permission/scope` && method === "POST") {
        const created: PermissionRep = {
          ...parsePermissionCreate(body),
          id: `perm-${seq++}`,
        };
        if (failPermissionCreate(created.name)) return json({}, 503);
        state.permissions.push(created);
        return json(created, 201);
      }
      const permissionPart = path.match(
        /^\/clients\/client-ap\/authz\/resource-server\/policy\/([^/]+)\/(associatedPolicies|resources|scopes)$/,
      );
      const permission = state.permissions.find((p) => p.id === permissionPart?.[1]);
      if (permission && method === "GET") {
        const names = {
          associatedPolicies: permission.policies.map(
            (id) => state.policies.find((p) => p.id === id)?.name ?? id,
          ),
          resources: permission.resources ?? [permission.resourceType],
          scopes: permission.scopes,
        }[permissionPart?.[2] as "associatedPolicies" | "resources" | "scopes"];
        return json(names.map((name) => ({ name })));
      }
      const permissionUpdate = path.match(
        /^\/clients\/client-ap\/authz\/resource-server\/permission\/scope\/([^/]+)$/,
      );
      if (permissionUpdate && method === "PUT") {
        const id = permissionUpdate[1] ?? "";
        state.permissions = state.permissions.map((p) =>
          p.id === id ? { ...parsePermissionCreate(body), id } : p,
        );
        return noContent();
      }

      return new Response(`Unhandled ${method} ${path}`, { status: 404 });
    },
  });
}

function snapshotResult(state: RealmState) {
  const policyNameById = new Map(state.policies.map((p) => [p.id, p.name]));
  return {
    realm: state.realm,
    emailPermissions: state.userProfile.attributes.find((a) => a.name === "email")?.permissions,
    defaultScopes: [...state.defaultClientScopes.entries()].map(([k, v]) => [k, [...v].sort()]),
    userClientRoleMappings: [...state.userClientRoleMappings.entries()].map(([k, v]) => [
      k,
      v.map((r) => r.name).sort(),
    ]),
    clientScopeMappings: [...state.clientScopeMappings.entries()].map(([k, v]) => [
      k,
      v.map((r) => r.name).sort(),
    ]),
    policies: state.policies
      .map((p) => ({ name: p.name, logic: p.logic, users: [...(p.users ?? [])].sort() }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    permissions: state.permissions
      .map((p) => ({
        name: p.name,
        resourceType: p.resourceType,
        resources: [...(p.resources ?? [])].sort(),
        scopes: [...p.scopes].sort(),
        policies: p.policies.map((id) => policyNameById.get(id) ?? id).sort(),
        decisionStrategy: p.decisionStrategy,
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
}

describe("Keycloak permission setup interrupted", () => {
  test("a failed write of the forbidden-role deny leaves Users:map-roles ungranted, and the next run completes", async () => {
    const state = createInitialState();
    let failing = true;
    const server = startFakeKeycloakServer(
      state,
      (name) => failing && name === "dopusk-roles-deny-forbidden",
    );
    const scopesOf = (name: string) => state.permissions.find((p) => p.name === name)?.scopes ?? [];

    try {
      const admin = new SetupAdminClient(
        `http://127.0.0.1:${server.port}`,
        "dopusk-test",
        async () => "admin-token",
      );
      const options = {
        serviceClientId: "dopusk-connector",
        protectedUsernames: ["dopusk-admin"],
        forbiddenRealmRoleNames: ["realm-admin-custom"],
      };

      await expect(setupKeycloakPermissions(admin, options)).rejects.toThrow("HTTP 503");
      expect(scopesOf("dopusk-users-allow")).not.toContain("map-roles");

      failing = false;
      await setupKeycloakPermissions(admin, options);
      expect(scopesOf("dopusk-users-allow")).toContain("map-roles");
      expect(scopesOf("dopusk-roles-deny-forbidden")).toEqual(["map-role"]);
    } finally {
      await server.stop(true);
    }
  });
});

describe("Keycloak permission setup parity", () => {
  test("setupKeycloakFixturePermissions produces the exact same realm, policies, and permission sets as setupKeycloakPermissions (including paginated roles/clients)", async () => {
    const cliState = createInitialState();
    const fixtureState = createInitialState();

    const cliServer = startFakeKeycloakServer(cliState);
    const fixtureServer = startFakeKeycloakServer(fixtureState);

    try {
      const options = {
        serviceClientId: "dopusk-connector",
        protectedUsernames: ["dopusk-admin", "break-glass"],
        protectedGroups: ["/fixture-explicit"],
        forbiddenRealmRoleNames: ["realm-admin-custom"],
        forbiddenClientRoles: [{ client: "extra-app-104", role: "custom-admin" }],
        smtp: { host: "mailpit", port: 1025, from: "noreply@example.com" },
      };

      const cliAdmin = new SetupAdminClient(
        `http://127.0.0.1:${cliServer.port}`,
        "dopusk-test",
        async () => "admin-token",
      );
      await setupKeycloakPermissions(cliAdmin, options);

      const fixtureAdmin = new FixtureAdminClient(
        `http://127.0.0.1:${fixtureServer.port}`,
        "dopusk-test",
        async () => "admin-token",
      );
      await setupKeycloakFixturePermissions(fixtureAdmin, options);

      const cliSnapshot = snapshotResult(cliState);
      expect(snapshotResult(fixtureState)).toEqual(cliSnapshot);
      const usersAllow = cliSnapshot.permissions.find((p) => p.name === "dopusk-users-allow");
      expect(usersAllow?.scopes).toContain("map-roles");
    } finally {
      await cliServer.stop(true);
      await fixtureServer.stop(true);
    }
  });
});
