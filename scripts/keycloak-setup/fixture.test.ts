import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { setupKeycloakPermissions } from "../../apps/cli/src/keycloak-setup/setup-permissions";
import { checkKeycloakPerms } from "../verify-connectors/kc-check-perms";
import { type KeycloakFixture, startKeycloakFixture } from "./fixture";
import {
  ensureProbeFixture,
  PRIVILEGED_GROUP,
  PROTECTED_PROBE,
  UNPROTECTED_PROBE,
} from "./probe-fixture";

interface GroupRep {
  id: string;
  name: string;
  path?: string;
}

interface RoleRep {
  id: string;
  name: string;
}

interface ClientRep {
  id: string;
  clientId: string;
}

interface UserRep {
  id: string;
  username: string;
  email?: string;
  enabled: boolean;
  requiredActions?: string[];
}

interface RealmRep {
  registrationAllowed: boolean;
  adminPermissionsEnabled?: boolean;
  smtpServer?: Record<string, string>;
}

interface UserProfileRep {
  attributes?: Array<{
    name: string;
    permissions?: {
      view?: string[];
      edit?: string[];
    };
  }>;
}

let fixture: KeycloakFixture;

beforeAll(async () => {
  fixture = await startKeycloakFixture();
  await ensureProbeFixture(fixture.adminApi);
  await setupKeycloakPermissions(fixture.adminApi, {
    serviceClientId: fixture.serviceClient.clientId,
    protectedUsernames: fixture.protectedUsers,
    forbiddenRealmRoleNames: ["realm-admin-custom"],
  });
}, 120_000);

afterAll(async () => {
  await fixture?.stop();
}, 60_000);

describe("Keycloak 26.8.2 FGAP v2 realm fixture", () => {
  test("reuses only a dedicated disabled verification fixture", async () => {
    const admin = fixture.adminApi;
    await ensureProbeFixture(admin);
    const groups = await admin.expectOk<GroupRep[]>(`/groups?search=${PRIVILEGED_GROUP}`);
    const group = groups.find((entry) => entry.name === PRIVILEGED_GROUP);
    const users = await admin.expectOk<UserRep[]>("/users?username=alice&exact=true");
    const alice = users.find((entry) => entry.username === "alice");
    if (!group || !alice) throw new Error("Missing verification fixture");
    await admin.expectOk(`/users/${alice.id}/groups/${group.id}`, { method: "PUT" });
    try {
      await expect(ensureProbeFixture(admin)).rejects.toThrow("group must be dedicated");
    } finally {
      await admin.expectOk(`/users/${alice.id}/groups/${group.id}`, { method: "DELETE" });
    }
  });

  test("realm enforces read-only user email, disabled self-registration, and SMTP settings", async () => {
    const svc = fixture.serviceClient.api;
    const realm = await svc.expectOk<RealmRep>("");
    expect(realm.registrationAllowed).toBe(false);
    expect(realm.smtpServer?.host).toBe("mailpit");
    expect(realm.smtpServer?.port).toBe("1025");
    expect(realm.smtpServer?.from).toBe("noreply@example.com");

    const profile = await fixture.adminApi.expectOk<UserProfileRep>("/users/profile");
    const emailAttr = profile.attributes?.find((a) => a.name === "email");
    expect(emailAttr?.permissions?.edit).toEqual(["admin"]);
  });

  test("service client creates a group, assigns realm and client roles, manages members, and creates/disables an account", async () => {
    const svc = fixture.serviceClient.api;

    const createGroupRes = await svc.request("/groups", {
      method: "POST",
      body: JSON.stringify({ name: "spike-test-group" }),
    });
    expect(createGroupRes.status).toBe(201);

    const groups = await svc.expectOk<GroupRep[]>("/groups?search=spike-test-group");
    const createdGroup = groups.find((g) => g.name === "spike-test-group");
    expect(createdGroup).toBeDefined();
    if (!createdGroup) throw new Error("spike-test-group not found");

    const appEditorRole = await svc.expectOk<RoleRep>("/roles/app-editor");
    const assignRealmRoleRes = await svc.request(`/groups/${createdGroup.id}/role-mappings/realm`, {
      method: "POST",
      body: JSON.stringify([appEditorRole]),
    });
    expect(assignRealmRoleRes.status).toBe(204);

    const sampleClients = await svc.expectOk<ClientRep[]>("/clients?clientId=sample-app");
    const sampleClient = sampleClients[0];
    expect(sampleClient).toBeDefined();
    if (!sampleClient) throw new Error("sample-app client not found");

    const sampleRoles = await svc.expectOk<RoleRep[]>(`/clients/${sampleClient.id}/roles`);
    const sampleWriter = sampleRoles.find((r) => r.name === "sample-writer");
    expect(sampleWriter).toBeDefined();
    if (!sampleWriter) throw new Error("sample-writer role not found");

    const assignClientRoleRes = await svc.request(
      `/groups/${createdGroup.id}/role-mappings/clients/${sampleClient.id}`,
      {
        method: "POST",
        body: JSON.stringify([sampleWriter]),
      },
    );
    expect(assignClientRoleRes.status).toBe(204);

    const createUserRes = await svc.request("/users", {
      method: "POST",
      body: JSON.stringify({
        username: "dave",
        email: "dave@example.com",
        emailVerified: true,
        enabled: true,
        firstName: "Dave",
        lastName: "Example",
        requiredActions: ["UPDATE_PASSWORD"],
      }),
    });
    expect(createUserRes.status).toBe(201);

    const createdUsers = await svc.expectOk<UserRep[]>("/users?username=dave&exact=true");
    const dave = createdUsers[0];
    expect(dave).toBeDefined();
    if (!dave) throw new Error("dave user not found");
    expect(dave.enabled).toBe(true);
    expect(dave.requiredActions).toContain("UPDATE_PASSWORD");

    const addMemberRes = await svc.request(`/users/${dave.id}/groups/${createdGroup.id}`, {
      method: "PUT",
    });
    expect(addMemberRes.status).toBe(204);

    const members = await svc.expectOk<UserRep[]>(`/groups/${createdGroup.id}/members`);
    expect(members.some((m) => m.id === dave.id)).toBe(true);

    const assignUserRealmRoleRes = await svc.request(`/users/${dave.id}/role-mappings/realm`, {
      method: "POST",
      body: JSON.stringify([appEditorRole]),
    });
    expect(assignUserRealmRoleRes.status).toBe(204);
    const daveRealmRoles = await svc.expectOk<RoleRep[]>(`/users/${dave.id}/role-mappings/realm`);
    expect(daveRealmRoles.some((r) => r.id === appEditorRole.id)).toBe(true);

    const removeUserRealmRoleRes = await svc.request(`/users/${dave.id}/role-mappings/realm`, {
      method: "DELETE",
      body: JSON.stringify([appEditorRole]),
    });
    expect(removeUserRealmRoleRes.status).toBe(204);
    const daveRealmRolesAfter = await svc.expectOk<RoleRep[]>(
      `/users/${dave.id}/role-mappings/realm`,
    );
    expect(daveRealmRolesAfter.some((r) => r.id === appEditorRole.id)).toBe(false);

    const assignUserClientRoleRes = await svc.request(
      `/users/${dave.id}/role-mappings/clients/${sampleClient.id}`,
      {
        method: "POST",
        body: JSON.stringify([sampleWriter]),
      },
    );
    expect(assignUserClientRoleRes.status).toBe(204);
    const daveClientRoles = await svc.expectOk<RoleRep[]>(
      `/users/${dave.id}/role-mappings/clients/${sampleClient.id}`,
    );
    expect(daveClientRoles.some((r) => r.id === sampleWriter.id)).toBe(true);

    const removeUserClientRoleRes = await svc.request(
      `/users/${dave.id}/role-mappings/clients/${sampleClient.id}`,
      {
        method: "DELETE",
        body: JSON.stringify([sampleWriter]),
      },
    );
    expect(removeUserClientRoleRes.status).toBe(204);
    const daveClientRolesAfter = await svc.expectOk<RoleRep[]>(
      `/users/${dave.id}/role-mappings/clients/${sampleClient.id}`,
    );
    expect(daveClientRolesAfter.some((r) => r.id === sampleWriter.id)).toBe(false);

    const disableRes = await svc.request(`/users/${dave.id}`, {
      method: "PUT",
      body: JSON.stringify({ enabled: false }),
    });
    expect(disableRes.status).toBe(204);

    const logoutRes = await svc.request(`/users/${dave.id}/logout`, { method: "POST" });
    expect(logoutRes.status).toBe(204);

    const daveAfter = await svc.expectOk<UserRep>(`/users/${dave.id}`);
    expect(daveAfter.enabled).toBe(false);
  });

  test("kc:check-perms verifies all expected denials including protected account reset-password", async () => {
    const result = await checkKeycloakPerms({
      baseUrl: fixture.baseUrl,
      realm: fixture.realm,
      clientId: fixture.serviceClient.clientId,
      clientSecret: fixture.serviceClient.clientSecret,
      protectedUsernames: [PROTECTED_PROBE],
      unprotectedUsername: UNPROTECTED_PROBE,
      testGroupName: "dev-team",
      privilegedGroupName: PRIVILEGED_GROUP,
      forbiddenRealmRoleNames: ["realm-admin-custom"],
      forbiddenCompositeRoleNames: ["composite-forbidden", "composite-forbidden-nested"],
      benignCompositeRoleNames: ["composite-benign"],
      probeUnprotectedResetPassword: true,
    });

    expect(result.passed).toBe(true);
    for (const probe of result.probes) {
      expect(probe.actualStatus).toBe(probe.expectedStatus);
    }
    const probeNames = new Set(result.probes.map((probe) => probe.name));
    for (const required of [
      `deny-protected-map-roles:${PROTECTED_PROBE}`,
      "deny-user-assign-realm-management-role",
      "deny-user-assign-realm-admin-role:realm-admin-custom",
      "deny-user-assign-forbidden-composite-role:composite-forbidden",
      "deny-user-assign-forbidden-composite-role:composite-forbidden-nested",
      "allow-user-assign-benign-composite-role:composite-benign",
      "allow-user-remove-benign-composite-role:composite-benign",
    ]) {
      expect(probeNames.has(required)).toBe(true);
    }
    expect(result.unprotectedResetPasswordStatus).toBeTypeOf("number");

    const svc = fixture.serviceClient.api;
    const sampleClients = await svc.expectOk<ClientRep[]>("/clients?clientId=sample-app");
    const sampleClient = sampleClients[0];
    expect(sampleClient).toBeDefined();
    if (!sampleClient) throw new Error("sample-app client not found");

    const sampleRoles = await svc.expectOk<RoleRep[]>(`/clients/${sampleClient.id}/roles`);
    const sampleCompositeForbidden = sampleRoles.find(
      (r) => r.name === "sample-composite-forbidden",
    );
    expect(sampleCompositeForbidden).toBeDefined();
    if (!sampleCompositeForbidden) throw new Error("sample-composite-forbidden role not found");

    const groups = await svc.expectOk<GroupRep[]>("/groups?search=dev-team");
    const devTeam = groups.find((g) => g.name === "dev-team");
    expect(devTeam).toBeDefined();
    if (!devTeam) throw new Error("dev-team group not found");

    const clientCompositeRes = await svc.request(
      `/groups/${devTeam.id}/role-mappings/clients/${sampleClient.id}`,
      {
        method: "POST",
        body: JSON.stringify([sampleCompositeForbidden]),
      },
    );
    expect(clientCompositeRes.status).toBe(403);

    const unprotectedUsers = await svc.expectOk<UserRep[]>(
      `/users?username=${encodeURIComponent(UNPROTECTED_PROBE)}&exact=true`,
    );
    const unprotectedProbe = unprotectedUsers[0];
    expect(unprotectedProbe).toBeDefined();
    if (!unprotectedProbe) throw new Error(`${UNPROTECTED_PROBE} not found`);

    const userClientCompositeRes = await svc.request(
      `/users/${unprotectedProbe.id}/role-mappings/clients/${sampleClient.id}`,
      {
        method: "POST",
        body: JSON.stringify([sampleCompositeForbidden]),
      },
    );
    expect(userClientCompositeRes.status).toBe(403);
  });
});
