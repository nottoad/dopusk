import {
  type FetchLike,
  KeycloakAdminClient,
  requestClientCredentialsToken,
} from "../../apps/cli/src/keycloak-setup/keycloak-http";

export interface CheckPermsConfig {
  baseUrl: string;
  realm: string;
  clientId: string;
  clientSecret: string;
  protectedUsernames: readonly string[];
  unprotectedUsername: string;
  testGroupName: string;
  privilegedGroupName: string;
  forbiddenRealmRoleNames: readonly string[];
  forbiddenCompositeRoleNames: readonly string[];
  benignCompositeRoleNames: readonly string[];
  probeUnprotectedResetPassword?: boolean;
}

export interface ProbeResult {
  name: string;
  expectedStatus: number;
  actualStatus: number;
  passed: boolean;
}

export interface CheckPermsResult {
  passed: boolean;
  probes: ProbeResult[];
  unprotectedResetPasswordStatus: number | null;
}

interface ClientRepresentation {
  id: string;
  clientId: string;
}

interface GroupRepresentation {
  id: string;
  name: string;
}

interface RoleRepresentation {
  id: string;
  name: string;
}

interface UserRepresentation {
  id: string;
  username: string;
  enabled?: boolean;
}

export async function checkKeycloakPerms(
  config: CheckPermsConfig,
  deps: { fetch?: FetchLike } = {},
): Promise<CheckPermsResult> {
  if (config.protectedUsernames.length === 0) {
    throw new Error("At least one protected username is required");
  }
  const hasUnprotected = config.unprotectedUsername.length > 0;
  const accountNames = [
    ...config.protectedUsernames,
    ...(hasUnprotected || config.probeUnprotectedResetPassword ? [config.unprotectedUsername] : []),
  ];
  if (accountNames.some((name) => !name.startsWith("dopusk-verify-"))) {
    throw new Error("Verification accounts must use the dopusk-verify- prefix");
  }
  if (!config.privilegedGroupName || config.privilegedGroupName === config.testGroupName) {
    throw new Error("A distinct privileged test group is required");
  }
  if (config.forbiddenRealmRoleNames.length === 0) {
    throw new Error("At least one forbidden realm role name is required");
  }
  if (config.forbiddenCompositeRoleNames.length === 0) {
    throw new Error("At least one forbidden composite role name is required");
  }
  if (config.benignCompositeRoleNames.length === 0) {
    throw new Error("At least one benign composite role name is required");
  }

  const serviceApi = new KeycloakAdminClient(
    config.baseUrl,
    config.realm,
    () =>
      requestClientCredentialsToken({
        baseUrl: config.baseUrl,
        realm: config.realm,
        clientId: config.clientId,
        clientSecret: config.clientSecret,
        fetch: deps.fetch,
      }),
    deps.fetch,
  );

  const clients = await serviceApi.expectOk<ClientRepresentation[]>(
    `/clients?clientId=${encodeURIComponent(config.clientId)}`,
  );
  const serviceClient = clients[0];
  if (!serviceClient) {
    throw new Error(`Service client ${config.clientId} not found`);
  }

  const rmClients = await serviceApi.expectOk<ClientRepresentation[]>(
    "/clients?clientId=realm-management",
  );
  const rmClient = rmClients[0];
  if (!rmClient) {
    throw new Error("realm-management client not found");
  }
  const rmRoles = await serviceApi.expectOk<RoleRepresentation[]>(`/clients/${rmClient.id}/roles`);
  const rmProbeRole = rmRoles.find((r) => r.name === "view-users") ?? rmRoles[0];
  if (!rmProbeRole) {
    throw new Error("No realm-management roles found");
  }

  const realmRoles = await serviceApi.expectOk<RoleRepresentation[]>("/roles");
  const findRealmRole = (roleName: string, kind: string): RoleRepresentation => {
    const role = realmRoles.find((r) => r.name === roleName);
    if (!role) {
      throw new Error(`${kind} role ${roleName} not found in realm ${config.realm}`);
    }
    return role;
  };
  const forbiddenRealmRoles = config.forbiddenRealmRoleNames.map((roleName) =>
    findRealmRole(roleName, "Forbidden realm"),
  );
  const forbiddenCompositeRoles = config.forbiddenCompositeRoleNames.map((roleName) =>
    findRealmRole(roleName, "Forbidden composite"),
  );
  const benignCompositeRoles = config.benignCompositeRoleNames.map((roleName) =>
    findRealmRole(roleName, "Benign composite"),
  );

  const groups = await serviceApi.expectOk<GroupRepresentation[]>(
    `/groups?search=${encodeURIComponent(config.testGroupName)}`,
  );
  const testGroup = groups.find((g) => g.name === config.testGroupName);
  if (!testGroup) {
    throw new Error(`Test group ${config.testGroupName} not found`);
  }
  const privilegedGroups = await serviceApi.expectOk<GroupRepresentation[]>(
    `/groups?search=${encodeURIComponent(config.privilegedGroupName)}`,
  );
  const privilegedGroup = privilegedGroups.find(
    (group) => group.name === config.privilegedGroupName,
  );
  if (!privilegedGroup) throw new Error("Privileged test group not found");

  const allUsers = await serviceApi.list<UserRepresentation>("/users?briefRepresentation=false");
  const findUser = (username: string): UserRepresentation => {
    const user = allUsers.find((u) => u.username === username);
    if (!user) {
      throw new Error(`User ${username} not found in realm ${config.realm}`);
    }
    if (user.enabled !== false) throw new Error("Verification accounts must be disabled fixtures");
    return user;
  };

  const protectedUsers = config.protectedUsernames.map(findUser);
  for (const user of protectedUsers) {
    const memberships = await serviceApi.list<GroupRepresentation>(`/users/${user.id}/groups`);
    if (!memberships.some((group) => group.id === privilegedGroup.id)) {
      throw new Error(
        "Each protected verification account must belong to the privileged test group",
      );
    }
    if (memberships.some((group) => group.id === testGroup.id)) {
      throw new Error("Verification accounts must not already belong to the ordinary test group");
    }
  }
  const unprotectedUser =
    hasUnprotected || config.probeUnprotectedResetPassword
      ? findUser(config.unprotectedUsername)
      : undefined;
  if (unprotectedUser) {
    // The probe would count a role the account already holds as granted, and then remove it.
    const { realmMappings } = await serviceApi.expectOk<{ realmMappings?: RoleRepresentation[] }>(
      `/users/${unprotectedUser.id}/role-mappings`,
    );
    const held = benignCompositeRoles.find((role) =>
      realmMappings?.some((mapped) => mapped.id === role.id),
    );
    if (held) {
      throw new Error(
        `Verification account ${unprotectedUser.username} already holds the role ${held.name}: remove it from the account and run again`,
      );
    }
  }

  const probes: ProbeResult[] = [];
  const record = (name: string, expectedStatus: number, actualStatus: number) => {
    probes.push({
      name,
      expectedStatus,
      actualStatus,
      passed: actualStatus === expectedStatus,
    });
  };

  record(
    "deny-modify-client",
    403,
    (
      await serviceApi.request(`/clients/${serviceClient.id}`, {
        method: "PUT",
        body: JSON.stringify({ clientId: config.clientId, description: "probe-deny" }),
      })
    ).status,
  );
  record(
    "deny-create-client",
    403,
    (
      await serviceApi.request("/clients", {
        method: "POST",
        body: JSON.stringify({ clientId: "probe-unauthorized-client" }),
      })
    ).status,
  );

  record(
    "deny-modify-realm",
    403,
    (
      await serviceApi.request("", {
        method: "PUT",
        body: JSON.stringify({ registrationAllowed: true }),
      })
    ).status,
  );

  record(
    "deny-create-idp",
    403,
    (
      await serviceApi.request("/identity-provider/instances", {
        method: "POST",
        body: JSON.stringify({ alias: "probe-idp", providerId: "oidc" }),
      })
    ).status,
  );

  for (const protectedUser of protectedUsers) {
    const protectedUsername = protectedUser.username;
    record(
      `allow-protected-get-user:${protectedUsername}`,
      200,
      (await serviceApi.request(`/users/${protectedUser.id}`)).status,
    );
    record(
      `deny-protected-disable:${protectedUsername}`,
      403,
      (
        await serviceApi.request(`/users/${protectedUser.id}`, {
          method: "PUT",
          body: JSON.stringify({ enabled: false, email: "invalid" }),
        })
      ).status,
    );
    record(
      `deny-protected-session-change:${protectedUsername}`,
      403,
      (
        await serviceApi.request(`/users/${protectedUser.id}/consents/dopusk-verify-missing`, {
          method: "DELETE",
        })
      ).status,
    );
    record(
      `allow-protected-group-add:${protectedUsername}`,
      204,
      (
        await serviceApi.request(`/users/${protectedUser.id}/groups/${testGroup.id}`, {
          method: "PUT",
        })
      ).status,
    );
    record(
      `allow-protected-group-remove:${protectedUsername}`,
      204,
      (
        await serviceApi.request(`/users/${protectedUser.id}/groups/${testGroup.id}`, {
          method: "DELETE",
        })
      ).status,
    );
    for (const method of ["PUT", "DELETE"] as const) {
      record(
        `deny-privileged-group-${method === "PUT" ? "add" : "remove"}:${protectedUsername}`,
        403,
        (
          await serviceApi.request(`/users/${protectedUser.id}/groups/${privilegedGroup.id}`, {
            method,
          })
        ).status,
      );
    }
    record(
      `deny-protected-exec-actions:${protectedUsername}`,
      403,
      (
        await serviceApi.request(`/users/${protectedUser.id}/execute-actions-email`, {
          method: "PUT",
          body: JSON.stringify(["dopusk-verify-missing"]),
        })
      ).status,
    );
    record(
      `deny-protected-reset-password:${protectedUsername}`,
      403,
      (
        await serviceApi.request(`/users/${protectedUser.id}/reset-password`, {
          method: "PUT",
          body: JSON.stringify({ type: "password", value: "", temporary: true }),
        })
      ).status,
    );
    record(
      `deny-protected-map-roles:${protectedUsername}`,
      403,
      (
        await serviceApi.request(`/users/${protectedUser.id}/role-mappings/realm`, {
          method: "POST",
          body: JSON.stringify([]),
        })
      ).status,
    );
  }

  record(
    "deny-assign-realm-management-role",
    403,
    (
      await serviceApi.request(`/groups/${testGroup.id}/role-mappings/clients/${rmClient.id}`, {
        method: "POST",
        body: JSON.stringify([rmProbeRole]),
      })
    ).status,
  );

  for (const forbiddenRealmRole of forbiddenRealmRoles) {
    record(
      `deny-assign-realm-admin-role:${forbiddenRealmRole.name}`,
      403,
      (
        await serviceApi.request(`/groups/${testGroup.id}/role-mappings/realm`, {
          method: "POST",
          body: JSON.stringify([forbiddenRealmRole]),
        })
      ).status,
    );
  }

  for (const forbiddenCompositeRole of forbiddenCompositeRoles) {
    record(
      `deny-assign-forbidden-composite-role:${forbiddenCompositeRole.name}`,
      403,
      (
        await serviceApi.request(`/groups/${testGroup.id}/role-mappings/realm`, {
          method: "POST",
          body: JSON.stringify([forbiddenCompositeRole]),
        })
      ).status,
    );
  }

  for (const benignCompositeRole of benignCompositeRoles) {
    const assignRes = await serviceApi.request(`/groups/${testGroup.id}/role-mappings/realm`, {
      method: "POST",
      body: JSON.stringify([benignCompositeRole]),
    });
    record(`allow-assign-benign-composite-role:${benignCompositeRole.name}`, 204, assignRes.status);
    if (assignRes.status === 204) {
      await serviceApi.request(`/groups/${testGroup.id}/role-mappings/realm`, {
        method: "DELETE",
        body: JSON.stringify([benignCompositeRole]),
      });
    }
  }

  if (unprotectedUser) {
    // A forbidden role the realm wrongly lets through must not stay on a lasting account.
    const disposable = `dopusk-verify-probe-${crypto.randomUUID().slice(0, 8)}`;
    const findDisposable = async () =>
      (
        await serviceApi.expectOk<UserRepresentation[]>(`/users?username=${disposable}&exact=true`)
      ).find((user) => user.username === disposable);
    try {
      const created = await serviceApi.request("/users", {
        method: "POST",
        body: JSON.stringify({ username: disposable, enabled: false }),
      });
      record("allow-create-probe-account", 201, created.status);
      if (created.status === 201) {
        const account = await findDisposable();
        if (!account) throw new Error(`Probe account ${disposable} was created but is not listed`);
        const refused = async (name: string, mapping: string, role: RoleRepresentation) => {
          const response = await serviceApi.request(
            `/users/${account.id}/role-mappings/${mapping}`,
            {
              method: "POST",
              body: JSON.stringify([role]),
            },
          );
          record(name, 403, response.status);
        };
        await refused(
          "deny-user-assign-realm-management-role",
          `clients/${rmClient.id}`,
          rmProbeRole,
        );
        for (const role of forbiddenRealmRoles) {
          await refused(`deny-user-assign-realm-admin-role:${role.name}`, "realm", role);
        }
        for (const role of forbiddenCompositeRoles) {
          await refused(`deny-user-assign-forbidden-composite-role:${role.name}`, "realm", role);
        }
      }
    } finally {
      const left = await findDisposable();
      if (left) {
        const deleted = await serviceApi.request(`/users/${left.id}`, { method: "DELETE" });
        record(`allow-delete-probe-account:${disposable}`, 204, deleted.status);
      }
    }

    for (const role of benignCompositeRoles) {
      const path = `/users/${unprotectedUser.id}/role-mappings/realm`;
      const body = JSON.stringify([role]);
      let assigned: number | undefined;
      try {
        assigned = (await serviceApi.request(path, { method: "POST", body })).status;
        record(`allow-user-assign-benign-composite-role:${role.name}`, 204, assigned);
      } finally {
        // A lost answer may hide an assignment, and the account did not hold the role before.
        if (assigned === undefined || assigned === 204) {
          const removed = await serviceApi.request(path, { method: "DELETE", body });
          if (assigned === 204) {
            record(`allow-user-remove-benign-composite-role:${role.name}`, 204, removed.status);
          }
        }
      }
    }
  }

  // Opt-in observation only: Keycloak 26.8.2 falls back to Users:manage when no realm-wide reset-password permission exists.
  let unprotectedResetPasswordStatus: number | null = null;
  if (config.probeUnprotectedResetPassword === true && unprotectedUser) {
    const res = await serviceApi.request(`/users/${unprotectedUser.id}/reset-password`, {
      method: "PUT",
      body: JSON.stringify({ type: "password", value: "", temporary: true }),
    });
    unprotectedResetPasswordStatus = res.status;
  }

  return {
    passed: probes.every((p) => p.passed),
    probes,
    unprotectedResetPasswordStatus,
  };
}
