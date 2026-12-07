import { afterAll, beforeAll, expect, test } from "bun:test";
import { createKeycloakConnector } from "@dopusk/connector-keycloak";
import { type KeycloakFixture, startKeycloakFixture } from "@dopusk/connector-keycloak/testing";
import {
  KeycloakAdminClient,
  requestClientCredentialsToken,
  requestPasswordToken,
} from "../src/keycloak-setup/keycloak-http";
import { setupKeycloakPermissions } from "../src/keycloak-setup/setup-permissions";
import { verifyKeycloakPermissions } from "../src/keycloak-setup/verify-permissions";

let fixture: KeycloakFixture;
let admin: KeycloakAdminClient;
let service: KeycloakAdminClient;

beforeAll(async () => {
  fixture = await startKeycloakFixture();
  admin = new KeycloakAdminClient(fixture.baseUrl, fixture.realm, () =>
    requestPasswordToken({
      baseUrl: fixture.baseUrl,
      realm: "master",
      clientId: "admin-cli",
      username: "admin",
      password: "test-bootstrap-admin-password",
    }),
  );
  service = new KeycloakAdminClient(fixture.baseUrl, fixture.realm, () =>
    requestClientCredentialsToken({
      baseUrl: fixture.baseUrl,
      realm: fixture.realm,
      clientId: fixture.serviceClient.clientId,
      clientSecret: fixture.serviceClient.clientSecret,
    }),
  );
}, 120_000);

afterAll(async () => {
  await fixture?.stop();
}, 60_000);

test("protects accounts while allowing ordinary membership and denies privileged group membership", async () => {
  const users = await admin.expectOk<{ id: string; username: string }[]>("/users?max=100");
  const user = (name: string) => {
    const found = users.find((entry) => entry.username === name);
    if (!found) throw new Error(`Missing fixture user ${name}`);
    return found.id;
  };
  for (const name of ["fgap-ordinary", "fgap-privileged", "fgap-configured"]) {
    await admin.expectOk("/groups", { method: "POST", body: JSON.stringify({ name }) });
  }
  const groups = await admin.expectOk<{ id: string; name: string }[]>("/groups?max=100");
  const group = (name: string) => {
    const found = groups.find((entry) => entry.name === name);
    if (!found) throw new Error(`Missing group ${name}`);
    return found.id;
  };
  const ordinary = group("fgap-ordinary");
  const privileged = group("fgap-privileged");
  const configured = group("fgap-configured");
  const clients = await admin.expectOk<{ id: string; clientId: string }[]>("/clients?max=100");
  const rm = clients.find((client) => client.clientId === "realm-management");
  if (!rm) throw new Error("Missing realm-management client");
  const permissionsClient = clients.find((client) => client.clientId === "admin-permissions");
  if (!permissionsClient) throw new Error("Missing admin-permissions client");
  const authz = `/clients/${permissionsClient.id}/authz/resource-server`;
  const permissions = await admin.expectOk<{ id: string; name: string }[]>(
    `${authz}/permission?name=dopusk-users-deny-protected`,
  );
  const policies = await admin.expectOk<{ id: string; name: string }[]>(
    `${authz}/policy?name=dopusk-deny-service-account`,
  );
  const oldPermission = permissions.find((entry) => entry.name === "dopusk-users-deny-protected");
  const denyPolicy = policies.find((entry) => entry.name === "dopusk-deny-service-account");
  if (!oldPermission || !denyPolicy) throw new Error("Missing initial protected permission");
  await admin.expectOk(`${authz}/permission/scope/${oldPermission.id}`, {
    method: "PUT",
    body: JSON.stringify({
      id: oldPermission.id,
      name: oldPermission.name,
      resourceType: "Users",
      resources: [user("break-glass"), user("dopusk-admin")],
      scopes: [
        "view",
        "manage",
        "manage-group-membership",
        "reset-password",
        "map-roles",
        "impersonate",
        "delegate",
      ],
      policies: [denyPolicy.id],
      decisionStrategy: "UNANIMOUS",
    }),
  });
  const role = await admin.expectOk<{ id: string; name: string }>(
    `/clients/${rm.id}/roles/view-users`,
  );
  await admin.expectOk(`/groups/${privileged}/role-mappings/clients/${rm.id}`, {
    method: "POST",
    body: JSON.stringify([role]),
  });
  await admin.expectOk(`/users/${user("bob")}/groups/${privileged}`, { method: "PUT" });
  await admin.expectOk(`/users/${user("alice")}/groups/${privileged}`, { method: "PUT" });
  await admin.expectOk(`/users/${user("carol")}/role-mappings/clients/${rm.id}`, {
    method: "POST",
    body: JSON.stringify([role]),
  });
  const connector = createKeycloakConnector({
    connection: {
      baseUrl: fixture.baseUrl,
      realm: fixture.realm,
      clientId: fixture.serviceClient.clientId,
    },
    secrets: { clientSecretEnv: fixture.serviceClient.clientSecret },
  });
  const svcClient = clients.find((client) => client.clientId === fixture.serviceClient.clientId);
  if (!svcClient) throw new Error("Missing service client");
  const self = await admin.expectOk<{ id: string }>(
    `/clients/${svcClient.id}/service-account-user`,
  );
  const selfFromService = await service.request<{ id: string }>(
    `/clients/${svcClient.id}/service-account-user`,
  );
  expect(selfFromService.status).toBe(200);
  expect(selfFromService.data.id).toBe(self.id);
  const objects = await connector.listObjects();
  expect(
    objects.find((entry) => entry.kind === "account" && entry.externalId === self.id)?.attrs,
  ).toMatchObject({ tokenAccount: true });
  for (const operation of [connector.grant.bind(connector), connector.revoke.bind(connector)]) {
    await expect(
      operation({ externalId: self.id }, { object: "/fgap-ordinary" }),
    ).rejects.toMatchObject({
      reason: "protected_account",
    });
  }
  await expect(
    connector.revoke({ externalId: user("alice") }, { object: "/fgap-privileged" }),
  ).rejects.toMatchObject({ reason: "system_denied" });
  await admin.expectOk(`/groups/${privileged}/children`, {
    method: "POST",
    body: JSON.stringify({ name: "nested" }),
  });
  const child = await admin.expectOk<{ id: string }>("/group-by-path/fgap-privileged/nested");
  await admin.expectOk(`/users/${user("alice")}/groups/${child.id}`, { method: "PUT" });
  await expect(
    connector.revoke({ externalId: user("alice") }, { object: "/fgap-privileged/nested" }),
  ).rejects.toMatchObject({ reason: "system_denied" });

  await admin.expectOk("/roles", {
    method: "POST",
    body: JSON.stringify({ name: "fgap-composite" }),
  });
  const composite = await admin.expectOk<{ id: string; name: string }>("/roles/fgap-composite");
  await admin.expectOk(`/roles-by-id/${composite.id}/composites`, {
    method: "POST",
    body: JSON.stringify([role]),
  });
  await admin.expectOk("/groups", {
    method: "POST",
    body: JSON.stringify({ name: "fgap-composite" }),
  });
  const compositeGroup = await admin.expectOk<{ id: string }>("/group-by-path/fgap-composite");
  await admin.expectOk(`/groups/${compositeGroup.id}/role-mappings/realm`, {
    method: "POST",
    body: JSON.stringify([composite]),
  });
  await admin.expectOk(`/users/${user("alice")}/groups/${compositeGroup.id}`, { method: "PUT" });
  await expect(
    connector.revoke({ externalId: user("alice") }, { object: "/fgap-composite" }),
  ).rejects.toMatchObject({ reason: "system_denied" });

  const options = {
    serviceClientId: "dopusk-connector",
    protectedUsernames: ["break-glass"],
    protectedGroups: ["/fgap-configured"],
    forbiddenRealmRoleNames: ["realm-admin-custom"],
  };
  const planned = await setupKeycloakPermissions(admin, options, { dryRun: true });
  expect(
    planned.find((step) => step.name === "permission dopusk-groups-deny-privileged")?.action,
  ).not.toBe("unchanged");
  expect(
    planned.find((step) => step.name === "permission dopusk-users-deny-protected")?.action,
  ).toBe("update");
  expect(
    planned.find((step) => step.name === "permission dopusk-users-deny-protected")?.detail,
  ).toContain("scopes +0 -2");
  await setupKeycloakPermissions(admin, options);
  for (const username of ["bob", "carol"]) {
    const roles = await service.request<{ name: string }[]>(
      `/users/${user(username)}/role-mappings/clients/${rm.id}/composite`,
    );
    expect(roles.status).toBe(200);
    expect(roles.data.some((entry) => entry.name === "view-users")).toBe(true);
    await expect(connector.disableAccount({ externalId: user(username) })).rejects.toMatchObject({
      reason: "protected_account",
    });
    await expect(
      connector.resendUpdatePasswordEmail({ externalId: user(username) }),
    ).rejects.toMatchObject({ reason: "protected_account" });
  }
  const dryRun = await setupKeycloakPermissions(admin, options, { dryRun: true });
  expect(dryRun.filter((step) => step.action !== "unchanged")).toEqual([]);
  const probes = await verifyKeycloakPermissions(admin, () => service, options);
  expect(probes.filter((probe) => probe.actual !== probe.expected)).toEqual([]);
  expect(probes.find((probe) => probe.name === "probe account: map roles")).toEqual({
    name: "probe account: map roles",
    expected: 204,
    actual: 204,
  });
  expect(probes.find((probe) => probe.name === "break-glass: map roles")).toEqual({
    name: "break-glass: map roles",
    expected: 403,
    actual: 403,
  });
  for (const username of ["break-glass", "bob", "carol"]) {
    const id = user(username);
    expect(
      (await service.request(`/users/${id}/groups/${ordinary}`, { method: "PUT" })).status,
    ).toBe(204);
    expect(
      (await service.request(`/users/${id}/groups/${ordinary}`, { method: "DELETE" })).status,
    ).toBe(204);
    expect(
      (
        await service.request(`/users/${id}`, {
          method: "PUT",
          body: JSON.stringify({ enabled: false }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await service.request(`/users/${id}/reset-password`, {
          method: "PUT",
          body: JSON.stringify({ type: "password", value: "test-password", temporary: true }),
        })
      ).status,
    ).toBe(403);
    const rolesBefore = await admin.expectOk(`/users/${id}/role-mappings`);
    expect(
      (
        await service.request(`/users/${id}/role-mappings/realm`, {
          method: "POST",
          body: JSON.stringify([]),
        })
      ).status,
    ).toBe(403);
    expect(await admin.expectOk(`/users/${id}/role-mappings`)).toEqual(rolesBefore);
  }
  expect(
    (await service.request(`/users/${user("bob")}/groups/${privileged}`, { method: "DELETE" }))
      .status,
  ).toBe(403);
  expect(
    (await service.request(`/users/${user("alice")}/groups/${privileged}`, { method: "PUT" }))
      .status,
  ).toBe(403);
  expect(
    (await service.request(`/users/${user("alice")}/groups/${configured}`, { method: "PUT" }))
      .status,
  ).toBe(403);
}, 120_000);
