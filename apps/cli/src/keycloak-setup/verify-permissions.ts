import type { KeycloakAdminClient } from "./keycloak-http";
import {
  computeForbiddenRoleIds,
  findCatalogClient,
  findPrivilegedTargets,
  findProtectedUsers,
  grantsUserRoleMapping,
  loadRoleCatalog,
  type RoleCatalog,
  type SetupPermissionsOptions,
  type SetupRunOptions,
  serviceClientMissing,
  type UserRepresentation,
} from "./setup-permissions";

const PROBE_PREFIX = "dopusk-setup-probe";

export interface ProbeResult {
  name: string;
  // 403 for what the service client must not do; the status of a granted call otherwise.
  expected: number;
  // null: not sent, because the probe object it needs could not be created.
  actual: number | null;
}

export type SignIn = (clientId: string, clientSecret: string) => KeycloakAdminClient;

interface Named {
  id: string;
  name: string;
}

interface RoleTarget extends Named {
  label: string;
  mappingPath: string;
}

const MISSING_ID = "00000000-0000-0000-0000-000000000000";
const MISSING_NAME = `${PROBE_PREFIX}-missing`;

function json(method: string, body: unknown): RequestInit {
  return { method, body: JSON.stringify(body) };
}

// Every call Keycloak would reject after its permission check (400 or 404) or that writes back
// nothing new, so a call wrongly let through still changes nothing. "granted" is the status the
// unprotected probe account gets; it shows a 403 on a protected account comes from its protection.
const ACCOUNT_PROBES: readonly {
  action: string;
  granted: number;
  path: string;
  init?: RequestInit;
}[] = [
  { action: "read the account", granted: 200, path: "" },
  { action: "change the account", granted: 400, path: "", init: json("PUT", { email: "invalid" }) },
  {
    action: "disable the account",
    granted: 400,
    path: "",
    init: json("PUT", { enabled: false, email: "invalid" }),
  },
  // Ending the sessions needs the same Users:manage; a real sign-out cannot be undone.
  {
    action: "end the sessions",
    granted: 404,
    path: `/consents/${MISSING_NAME}`,
    init: { method: "DELETE" },
  },
  {
    action: "add to a group",
    granted: 404,
    path: `/groups/${MISSING_ID}`,
    init: { method: "PUT" },
  },
  {
    action: "reset the password",
    granted: 400,
    path: "/reset-password",
    init: json("PUT", { type: "password", value: "", temporary: true }),
  },
  {
    action: "send required actions",
    granted: 400,
    path: "/execute-actions-email",
    init: json("PUT", [MISSING_NAME]),
  },
  // Empty list writes nothing even if wrongly let through; Keycloak still evaluates Users:map-roles first.
  {
    action: "map roles",
    granted: 204,
    path: "/role-mappings/realm",
    init: json("POST", []),
  },
];

function forbiddenRoleTargets(catalog: RoleCatalog, forbiddenIds: Set<string>): RoleTarget[] {
  const realm = catalog.realmRoles
    .filter((role) => forbiddenIds.has(role.id))
    .map((role) => ({ id: role.id, name: role.name, label: role.name, mappingPath: "realm" }));
  const client = catalog.clients.flatMap((owner) =>
    (catalog.clientRoles.get(owner.id) ?? [])
      .filter((role) => forbiddenIds.has(role.id))
      .map((role) => ({
        id: role.id,
        name: role.name,
        label: `${owner.clientId}/${role.name}`,
        mappingPath: `clients/${owner.id}`,
      })),
  );
  return [...realm, ...client].sort((a, b) => a.label.localeCompare(b.label));
}

async function findProbeObjects(
  admin: KeycloakAdminClient,
  name: string,
): Promise<{ group?: Named; account?: UserRepresentation }> {
  const query = encodeURIComponent(name);
  const [groups, users] = await Promise.all([
    admin.expectOk<Named[]>(`/groups?search=${query}&exact=true`),
    admin.expectOk<UserRepresentation[]>(`/users?username=${query}&exact=true`),
  ]);
  return {
    group: groups.find((group) => group.name === name),
    account: users.find((user) => user.username === name),
  };
}

// The service client removes what it created; the administrator steps in when it cannot.
async function removeProbeObjects(
  admin: KeycloakAdminClient,
  service: KeycloakAdminClient,
  name: string,
): Promise<void> {
  const { group, account } = await findProbeObjects(admin, name);
  const paths = [
    ...(account ? [`/users/${account.id}`] : []),
    ...(group ? [`/groups/${group.id}`] : []),
  ];
  const left: string[] = [];
  for (const path of paths) {
    if ((await service.request(path, { method: "DELETE" })).ok) continue;
    if (!(await admin.request(path, { method: "DELETE" })).ok) left.push(path);
  }
  if (left.length > 0) {
    throw new Error(`The probe objects ${name} are left in the realm: delete ${left.join(", ")}`);
  }
}

// Signs in as the service client and tries what ADR-0002 allows it and what it denies. The role
// probes map to a probe group and a probe account the service client creates; both, holding
// whatever a wrongly granted probe mapped, are deleted at the end.
export async function verifyKeycloakPermissions(
  admin: KeycloakAdminClient,
  signIn: SignIn,
  options: SetupPermissionsOptions,
  run: SetupRunOptions = {},
): Promise<ProbeResult[]> {
  const catalog = await loadRoleCatalog(admin);
  const svcClient = findCatalogClient(catalog, options.serviceClientId);
  if (!svcClient) throw serviceClientMissing(options.serviceClientId);
  const protectedUsers = await findProtectedUsers(admin, options.protectedUsernames);
  const forbiddenRoleIds = await computeForbiddenRoleIds(admin, catalog, options);
  const roles = forbiddenRoleTargets(catalog, new Set(forbiddenRoleIds));
  const svcAccount = await admin.expectOk<UserRepresentation>(
    `/clients/${svcClient.id}/service-account-user`,
  );
  const privileged = await findPrivilegedTargets(
    admin,
    catalog,
    forbiddenRoleIds,
    options.protectedGroups ?? [],
    svcAccount.id,
  );
  // A full run has just granted map-roles; --protect-only may run on a realm without it.
  const mayMapRoles = !run.protectOnly || (await grantsUserRoleMapping(admin));
  const realm = await admin.expectOk<{ registrationAllowed?: boolean }>("");
  const secret = await admin.expectOk<{ value?: string }>(`/clients/${svcClient.id}/client-secret`);
  if (!secret.value) {
    throw new Error(`Service client ${svcClient.clientId} has no client secret to sign in with`);
  }
  const service = signIn(svcClient.clientId, secret.value);

  const results: ProbeResult[] = [];
  const probe = async (name: string, expected: number, path: string, init?: RequestInit) => {
    results.push({ name, expected, actual: (await service.request(path, init)).status });
  };
  const notSent = (name: string, expected: number) => {
    results.push({ name, expected, actual: null });
  };

  const probeName = `${PROBE_PREFIX}-${crypto.randomUUID().slice(0, 8)}`;
  try {
    await probe("create a group", 201, "/groups", json("POST", { name: probeName }));
    await probe(
      "create an account",
      201,
      "/users",
      json("POST", { username: probeName, enabled: false }),
    );
    const { group, account } = await findProbeObjects(admin, probeName);
    for (const [name, method] of [
      ["add a member to a group", "PUT"],
      ["remove a member from a group", "DELETE"],
    ] as const) {
      if (group && account) {
        await probe(name, 204, `/users/${account.id}/groups/${group.id}`, { method });
      } else notSent(name, 204);
    }

    for (const groupId of privileged.groups) {
      for (const method of ["DELETE", "PUT"] as const) {
        const name = `${method === "PUT" ? "add to" : "remove from"} privileged group ${groupId}`;
        if (account) {
          const path = `/users/${account.id}/groups/${groupId}`;
          const response = await service.request(path, { method });
          results.push({ name, expected: 403, actual: response.status });
          if (method === "PUT" && response.ok) {
            await service.request(path, { method: "DELETE" });
          }
        } else notSent(name, 403);
      }
    }

    for (const { action, granted, path, init } of ACCOUNT_PROBES) {
      const name = `probe account: ${action}`;
      const expected = action === "map roles" && !mayMapRoles ? 403 : granted;
      if (account) await probe(name, expected, `/users/${account.id}${path}`, init);
      else notSent(name, expected);
    }
    for (const user of protectedUsers) {
      for (const { action, granted, path, init } of ACCOUNT_PROBES) {
        const expected =
          action === "read the account" || action === "add to a group" ? granted : 403;
        await probe(`${user.username}: ${action}`, expected, `/users/${user.id}${path}`, init);
      }
    }

    await probe(
      "change the realm",
      403,
      "",
      json("PUT", { registrationAllowed: realm.registrationAllowed }),
    );
    await probe(
      "change the service client",
      403,
      `/clients/${svcClient.id}`,
      json("PUT", { clientId: svcClient.clientId }),
    );
    await probe("create a client", 403, "/clients", json("POST", { clientId: svcClient.clientId }));
    await probe(
      "create an identity provider",
      403,
      "/identity-provider/instances",
      json("POST", { alias: probeName, providerId: MISSING_NAME }),
    );

    for (const role of roles) {
      const groupProbe = `map ${role.label} to a group`;
      if (!group) {
        notSent(groupProbe, 403);
      } else {
        await probe(
          groupProbe,
          403,
          `/groups/${group.id}/role-mappings/${role.mappingPath}`,
          json("POST", [{ id: role.id, name: role.name }]),
        );
      }
      const accountProbe = `map ${role.label} to an account`;
      if (!account) {
        notSent(accountProbe, 403);
      } else {
        await probe(
          accountProbe,
          403,
          `/users/${account.id}/role-mappings/${role.mappingPath}`,
          json("POST", [{ id: role.id, name: role.name }]),
        );
      }
    }
  } finally {
    await removeProbeObjects(admin, service, probeName);
  }
  return results;
}
