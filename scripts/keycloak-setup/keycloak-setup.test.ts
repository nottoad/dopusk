import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { keycloakSetup } from "../../apps/cli/src/keycloak-setup/command";
import {
  KeycloakAdminClient,
  requestClientCredentialsToken,
} from "../../apps/cli/src/keycloak-setup/keycloak-http";
import { verifyKeycloakPermissions } from "../../apps/cli/src/keycloak-setup/verify-permissions";
import { checkKeycloakPerms } from "../verify-connectors/kc-check-perms";
import {
  FIXTURE_PROTECTED_USERS,
  FIXTURE_REALM,
  FIXTURE_SERVICE_CLIENT_ID,
  type KeycloakFixture,
  startKeycloakFixture,
} from "./fixture";
import { ensureProbeFixture, PRIVILEGED_GROUP, PROTECTED_PROBE } from "./probe-fixture";

const CONFIG = `
realm: ${FIXTURE_REALM}
serviceClientId: ${FIXTURE_SERVICE_CLIENT_ID}
protectedUsernames: [${FIXTURE_PROTECTED_USERS.join(", ")}]
forbiddenRealmRoles: [realm-admin-custom]
`;

const CONFIG_WITH_ALICE = CONFIG.replace("break-glass]", "break-glass, alice]");

function withClient(yaml: string, clientId: string): string {
  return yaml.replace(
    `serviceClientId: ${FIXTURE_SERVICE_CLIENT_ID}`,
    `serviceClientId: ${clientId}`,
  );
}

interface UserRep {
  id: string;
  username: string;
}

interface ClientRep {
  id: string;
  clientId: string;
}

interface RoleRep {
  id: string;
  name: string;
}

interface RealmRep {
  adminPermissionsEnabled?: boolean;
  registrationAllowed?: boolean;
}

let fixture: KeycloakFixture;
// Every call of the command to the Admin API of the realm: "<caller> <METHOD> <path>", where the
// caller is "admin" for the setup administrator and "service" for the probes of the service client.
let requestLog: string[];

function env(): Record<string, string> {
  return {
    DOPUSK_KC_SETUP_BASE_URL: fixture.baseUrl,
    DOPUSK_KC_SETUP_ADMIN_USER: fixture.adminCredentials.username,
    DOPUSK_KC_SETUP_ADMIN_PASSWORD: fixture.adminCredentials.password,
  };
}

function caller(init?: RequestInit): string {
  const token = new Headers(init?.headers).get("authorization")?.split(".")[1] ?? "";
  const claims = JSON.parse(Buffer.from(token, "base64url").toString() || "{}") as { iss?: string };
  return claims.iss?.endsWith("/realms/master") ? "admin" : "service";
}

function runSetup(argv: string[], yaml = CONFIG) {
  requestLog = [];
  return keycloakSetup(argv, env(), {
    yaml,
    fetch: (url, init) => {
      if (url.includes("/admin/realms/")) {
        requestLog.push(`${caller(init)} ${init?.method ?? "GET"} ${new URL(url).pathname}`);
      }
      return fetch(url, init);
    },
  });
}

interface AdminEvent {
  authDetails?: { userId?: string };
}

// Admin events are the Keycloak side of "what was written": reads and refused calls leave none.
// The probes of the service client add and remove their own objects, so its events are left out.
async function adminEventCount(): Promise<number> {
  const events = await fixture.adminApi.expectOk<AdminEvent[]>("/admin-events?max=100000");
  const serviceAccount = (await managementGrant()).accountId;
  return events.filter((event) => event.authDetails?.userId !== serviceAccount).length;
}

// Groups and accounts the probes create; a run must leave none behind.
async function probeLeftovers(): Promise<string[]> {
  const groups = await fixture.adminApi.expectOk<{ name: string }[]>(
    "/groups?search=dopusk-setup-probe",
  );
  const users = await fixture.adminApi.expectOk<UserRep[]>("/users?search=dopusk-setup-probe");
  return [...groups.map((group) => group.name), ...users.map((user) => user.username)];
}

async function userId(username: string): Promise<string> {
  const users = await fixture.adminApi.expectOk<UserRep[]>(
    `/users?username=${username}&exact=true`,
  );
  const id = users[0]?.id;
  if (!id) throw new Error(`user ${username} not found`);
  return id;
}

async function clientUuid(clientId: string): Promise<string> {
  const clients = await fixture.adminApi.expectOk<ClientRep[]>(`/clients?clientId=${clientId}`);
  const id = clients.find((client) => client.clientId === clientId)?.id;
  if (!id) throw new Error(`client ${clientId} not found`);
  return id;
}

interface ManagementGrant {
  // The role-mapping path of the service account and the scope-mapping path of its client.
  userMapping: string;
  scopeMapping: string;
  role: (name: string) => Promise<RoleRep>;
  accountId: string;
  rmId: string;
  svcId: string;
}

async function managementGrant(): Promise<ManagementGrant> {
  const rmId = await clientUuid("realm-management");
  const svcId = await clientUuid(FIXTURE_SERVICE_CLIENT_ID);
  const account = await fixture.adminApi.expectOk<UserRep>(
    `/clients/${svcId}/service-account-user`,
  );
  return {
    userMapping: `/users/${account.id}/role-mappings/clients/${rmId}`,
    scopeMapping: `/clients/${svcId}/scope-mappings/clients/${rmId}`,
    role: (name) => fixture.adminApi.expectOk<RoleRep>(`/clients/${rmId}/roles/${name}`),
    accountId: account.id,
    rmId,
    svcId,
  };
}

async function mapRoles(path: string, method: "POST" | "DELETE", roles: RoleRep[]): Promise<void> {
  await fixture.adminApi.expectOk(path, { method, body: JSON.stringify(roles) });
}

// Keycloak returns some lists, such as the default client scopes of a client, in no fixed order.
function normalized(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items = value.map(normalized);
    return items.every((item) => typeof item === "string") ? items.sort() : items;
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalized(item)]));
  }
  return value;
}

function writes(): string[] {
  return requestLog.filter((call) => !call.includes(" GET "));
}

// The writes of the setup administrator: the configuration, without the probes.
function adminWrites(): string[] {
  return writes().filter((call) => call.startsWith("admin "));
}

async function authzPath(): Promise<string> {
  return `/clients/${await clientUuid("admin-permissions")}/authz/resource-server`;
}

async function findAuthz<T extends { id: string }>(kind: string, name: string): Promise<T> {
  const found = await fixture.adminApi.expectOk<(T & { name: string })[]>(
    `${await authzPath()}/${kind}?name=${name}`,
  );
  const item = found.find((entry) => entry.name === name);
  if (!item) throw new Error(`${kind} ${name} not found`);
  return item;
}

beforeAll(async () => {
  fixture = await startKeycloakFixture({ applyPermissions: false });
  await ensureProbeFixture(fixture.adminApi);
  // The imported realm is already hardened; undo it so the command has the whole recipe to apply.
  await fixture.adminApi.expectOk("", {
    method: "PUT",
    body: JSON.stringify({ adminPermissionsEnabled: false, registrationAllowed: true }),
  });
  await fixture.adminApi.expectOk("/events/config", {
    method: "PUT",
    body: JSON.stringify({ adminEventsEnabled: true, adminEventsDetailsEnabled: false }),
  });
}, 180_000);

afterAll(async () => {
  await fixture?.stop();
}, 60_000);

describe("keycloak:setup on a realm without the permissions", () => {
  test("the service client has no rights before the command", async () => {
    const created = await fixture.serviceClient.api.request("/groups", {
      method: "POST",
      body: JSON.stringify({ name: "before-setup" }),
    });
    expect(created.ok).toBe(false);
  }, 60_000);

  test("--dry-run prints the plan and sends no write request", async () => {
    const eventsBefore = await adminEventCount();

    const outcome = await runSetup(["--dry-run"]);

    expect(outcome.exitCode).toBe(0);
    const output = outcome.lines.join("\n");
    expect(output).toContain("dry run");
    expect(output).toContain("permission dopusk-users-deny-protected");
    expect(output).toContain("realm: admin permissions on");
    expect(output).toContain("create");
    expect(output).toContain("Nothing was written");
    expect(requestLog.length).toBeGreaterThan(0);
    expect(writes()).toEqual([]);
    expect(await adminEventCount()).toBe(eventsBefore);
  }, 120_000);

  test("a name the realm does not have stops the command before any write", async () => {
    const eventsBefore = await adminEventCount();

    const role = await runSetup([], CONFIG.replace("[realm-admin-custom]", "[no-such-role]"));
    const user = await runSetup([], CONFIG.replace("dopusk-admin,", "no-such-user,"));

    expect(role.exitCode).toBe(1);
    expect(role.lines.join("\n")).toContain("Forbidden roles not found in the realm: no-such-role");
    expect(user.exitCode).toBe(1);
    expect(user.lines.join("\n")).toContain("Protected users not found in the realm: no-such-user");
    expect(await adminEventCount()).toBe(eventsBefore);
  }, 120_000);

  test("a service account holding realm-admin is refused, not reported as protected", async () => {
    const grant = await managementGrant();
    const realmAdmin = await grant.role("realm-admin");
    await mapRoles(grant.userMapping, "POST", [realmAdmin]);
    await mapRoles(grant.scopeMapping, "POST", [realmAdmin]);
    try {
      const eventsBefore = await adminEventCount();

      const plan = await runSetup(["--dry-run"]);
      const planWrites = writes();
      const refused = await runSetup([]);
      const refusedWrites = writes();

      expect(plan.exitCode).toBe(2);
      expect(plan.lines.join("\n")).toMatch(/refuse .*realm-admin/);
      expect(planWrites).toEqual([]);
      expect(refused.exitCode).toBe(2);
      expect(refused.lines.join("\n")).toContain("Refused");
      expect(refused.lines.join("\n")).toMatch(/role mappings: .*realm-admin/);
      expect(refused.lines.join("\n")).toMatch(/token scope: .*realm-admin/);
      expect(refusedWrites).toEqual([]);
      expect(await adminEventCount()).toBe(eventsBefore);
    } finally {
      await mapRoles(grant.userMapping, "DELETE", [realmAdmin]);
      await mapRoles(grant.scopeMapping, "DELETE", [realmAdmin]);
    }
  }, 120_000);

  test("a realm-management role inherited through a group is refused as well", async () => {
    const grant = await managementGrant();
    await fixture.adminApi.expectOk("/groups", {
      method: "POST",
      body: JSON.stringify({ name: "kc-setup-probe" }),
    });
    const groups = await fixture.adminApi.expectOk<{ id: string; name: string }[]>(
      "/groups?search=kc-setup-probe&exact=true",
    );
    const groupId = groups.find((group) => group.name === "kc-setup-probe")?.id;
    if (!groupId) throw new Error("group kc-setup-probe not created");
    await mapRoles(`/groups/${groupId}/role-mappings/clients/${grant.rmId}`, "POST", [
      await grant.role("manage-users"),
    ]);
    await fixture.adminApi.expectOk(`/users/${grant.accountId}/groups/${groupId}`, {
      method: "PUT",
    });
    try {
      const eventsBefore = await adminEventCount();

      const refused = await runSetup([]);

      expect(refused.exitCode).toBe(2);
      expect(refused.lines.join("\n")).toMatch(/role mappings: .*manage-users/);
      expect(writes()).toEqual([]);
      expect(await adminEventCount()).toBe(eventsBefore);
    } finally {
      await fixture.adminApi.expectOk(`/groups/${groupId}`, { method: "DELETE" });
    }
  }, 120_000);

  test("the service client can create a group and cannot reset a protected account", async () => {
    const outcome = await runSetup([]);
    const output = outcome.lines.join("\n");
    expect(output).toContain("Changed");
    expect(output).toMatch(/pass +dopusk-admin: reset the password +403/);
    expect(output).toMatch(/pass +dopusk-admin: map roles +403/);
    expect(output).toMatch(/pass +probe account: map roles +204/);
    expect(output).toMatch(/pass +map realm-admin-custom to an account +403/);
    expect(output).toMatch(/pass +create a group +201/);
    expect(output).not.toContain("FAIL");
    expect(output).toContain("Verified");
    expect(outcome.exitCode).toBe(0);
    expect(await probeLeftovers()).toEqual([]);

    const realm = await fixture.adminApi.expectOk<RealmRep>("");
    expect(realm.adminPermissionsEnabled).toBe(true);
    expect(realm.registrationAllowed).toBe(false);

    const api = fixture.serviceClient.api;
    const created = await api.request("/groups", {
      method: "POST",
      body: JSON.stringify({ name: "after-setup" }),
    });
    expect(created.status).toBe(201);

    const dopuskAdminId = await userId("dopusk-admin");
    const reset = await api.request(`/users/${dopuskAdminId}/reset-password`, {
      method: "PUT",
      body: JSON.stringify({ type: "password", value: "not-a-real-password", temporary: false }),
    });
    expect(reset.status).toBe(403);

    const adminRolesBefore = await fixture.adminApi.expectOk(
      `/users/${dopuskAdminId}/role-mappings`,
    );
    const mapProtected = await api.request(`/users/${dopuskAdminId}/role-mappings/realm`, {
      method: "POST",
      body: JSON.stringify([]),
    });
    expect(mapProtected.status).toBe(403);
    expect(await fixture.adminApi.expectOk(`/users/${dopuskAdminId}/role-mappings`)).toEqual(
      adminRolesBefore,
    );

    const aliceId = await userId("alice");
    const appViewer = await api.expectOk<RoleRep>("/roles/app-viewer");
    expect(
      (
        await api.request(`/users/${aliceId}/role-mappings/realm`, {
          method: "POST",
          body: JSON.stringify([appViewer]),
        })
      ).status,
    ).toBe(204);
    expect(
      (await api.expectOk<RoleRep[]>(`/users/${aliceId}/role-mappings/realm`)).some(
        (role) => role.id === appViewer.id,
      ),
    ).toBe(true);
    expect(
      (
        await api.request(`/users/${aliceId}/role-mappings/realm`, {
          method: "DELETE",
          body: JSON.stringify([appViewer]),
        })
      ).status,
    ).toBe(204);
    expect(
      (await api.expectOk<RoleRep[]>(`/users/${aliceId}/role-mappings/realm`)).some(
        (role) => role.id === appViewer.id,
      ),
    ).toBe(false);

    for (const forbiddenName of ["realm-admin-custom", "composite-forbidden"]) {
      const forbiddenRole = await api.expectOk<RoleRep>(`/roles/${forbiddenName}`);
      expect(
        (
          await api.request(`/users/${aliceId}/role-mappings/realm`, {
            method: "POST",
            body: JSON.stringify([forbiddenRole]),
          })
        ).status,
      ).toBe(403);
    }

    const probes = await checkKeycloakPerms({
      baseUrl: fixture.baseUrl,
      realm: fixture.realm,
      clientId: fixture.serviceClient.clientId,
      clientSecret: fixture.serviceClient.clientSecret,
      protectedUsernames: [PROTECTED_PROBE],
      unprotectedUsername: "",
      testGroupName: "dev-team",
      privilegedGroupName: PRIVILEGED_GROUP,
      forbiddenRealmRoleNames: ["realm-admin-custom"],
      forbiddenCompositeRoleNames: ["composite-forbidden", "composite-forbidden-nested"],
      benignCompositeRoleNames: ["composite-benign"],
      probeUnprotectedResetPassword: false,
    });
    expect(probes.probes.filter((probe) => !probe.passed)).toEqual([]);
    expect(
      probes.probes.some((probe) => probe.name === `deny-protected-map-roles:${PROTECTED_PROBE}`),
    ).toBe(true);
    expect(probes.passed).toBe(true);
  }, 180_000);

  test("a second run changes nothing and says so", async () => {
    const eventsBefore = await adminEventCount();

    const outcome = await runSetup([]);

    expect(outcome.exitCode).toBe(0);
    expect(outcome.lines.join("\n")).toContain("Nothing changed");
    expect(adminWrites()).toEqual([]);
    expect(await adminEventCount()).toBe(eventsBefore);
    expect(await probeLeftovers()).toEqual([]);
  }, 120_000);

  test("the output carries no secret value and no address", async () => {
    for (const argv of [["--dry-run"], []]) {
      const output = (await runSetup(argv)).lines.join("\n");
      expect(output).not.toContain(fixture.adminCredentials.password);
      expect(output).not.toContain(fixture.serviceClient.clientSecret);
      expect(output).not.toContain(fixture.baseUrl);
    }
  }, 120_000);

  test("--protect-only re-syncs the protected accounts and nothing else", async () => {
    const api = fixture.serviceClient.api;
    const aliceId = await userId("alice");
    expect((await api.request(`/users/${aliceId}`)).status).toBe(200);

    const added = await runSetup(["--protect-only"], CONFIG_WITH_ALICE);
    expect(added.exitCode).toBe(0);
    expect(added.lines.join("\n")).toContain("resources +1 -0");
    expect(adminWrites()).toHaveLength(1);
    expect((await api.request(`/users/${aliceId}`)).status).toBe(200);
    const change = { method: "PUT", body: JSON.stringify({ email: "invalid" }) };
    expect((await api.request(`/users/${aliceId}`, change)).status).toBe(403);

    const eventsBefore = await adminEventCount();
    const again = await runSetup(["--protect-only"], CONFIG_WITH_ALICE);
    expect(again.lines.join("\n")).toContain("Nothing changed");
    expect(await adminEventCount()).toBe(eventsBefore);

    const removed = await runSetup(["--protect-only"]);
    expect(removed.lines.join("\n")).toContain("resources +0 -1");
    expect((await api.request(`/users/${aliceId}`)).status).toBe(200);
    expect((await api.request(`/users/${aliceId}`, change)).status).toBe(400);
  }, 180_000);

  test("--protect-only refuses a client the deny policy does not belong to", async () => {
    await fixture.adminApi.expectOk("/clients", {
      method: "POST",
      body: JSON.stringify({
        clientId: "other-service",
        publicClient: false,
        serviceAccountsEnabled: true,
        standardFlowEnabled: false,
      }),
    });
    const aliceId = await userId("alice");
    const eventsBefore = await adminEventCount();

    const missing = await runSetup(["--protect-only"], withClient(CONFIG_WITH_ALICE, "no-such"));
    const missingWrites = writes();
    const other = await runSetup(
      ["--protect-only"],
      withClient(CONFIG_WITH_ALICE, "other-service"),
    );
    const otherWrites = writes();

    expect(missing.exitCode).not.toBe(0);
    expect(missing.lines.join("\n")).toContain("Service client no-such not found");
    expect(missingWrites).toEqual([]);
    expect(other.exitCode).toBe(2);
    expect(other.lines.join("\n")).toContain(
      "does not target the service account of other-service",
    );
    expect(otherWrites).toEqual([]);
    expect(await adminEventCount()).toBe(eventsBefore);
    expect((await fixture.serviceClient.api.request(`/users/${aliceId}`)).status).toBe(200);
  }, 120_000);

  test("--protect-only refuses while the service account holds an extra role", async () => {
    const grant = await managementGrant();
    const manageUsers = await grant.role("manage-users");
    await mapRoles(grant.userMapping, "POST", [manageUsers]);
    try {
      const eventsBefore = await adminEventCount();

      const refused = await runSetup(["--protect-only"], CONFIG_WITH_ALICE);

      expect(refused.exitCode).toBe(2);
      expect(refused.lines.join("\n")).toMatch(/role mappings: .*manage-users/);
      expect(writes()).toEqual([]);
      expect(await adminEventCount()).toBe(eventsBefore);
    } finally {
      await mapRoles(grant.userMapping, "DELETE", [manageUsers]);
    }
  }, 120_000);

  test("--protect-only refuses a deny policy whose logic is not NEGATIVE", async () => {
    const policyPath = `${await authzPath()}/policy/user/${(await findAuthz("policy", "dopusk-deny-service-account")).id}`;
    const policy = await fixture.adminApi.expectOk<Record<string, unknown>>(policyPath);
    const setLogic = (logic: string) =>
      fixture.adminApi.expectOk(policyPath, {
        method: "PUT",
        body: JSON.stringify({ ...policy, logic }),
      });
    await setLogic("POSITIVE");
    try {
      const eventsBefore = await adminEventCount();

      const refused = await runSetup(["--protect-only"], CONFIG_WITH_ALICE);

      expect(refused.exitCode).toBe(2);
      expect(refused.lines.join("\n")).toContain("NEGATIVE");
      expect(writes()).toEqual([]);
      expect(await adminEventCount()).toBe(eventsBefore);
    } finally {
      await setLogic("NEGATIVE");
    }
  }, 120_000);

  test("a realm-management role in an optional client scope is refused", async () => {
    const grant = await managementGrant();
    await fixture.adminApi.expectOk("/client-scopes", {
      method: "POST",
      body: JSON.stringify({ name: "kc-setup-optional", protocol: "openid-connect" }),
    });
    const scopes =
      await fixture.adminApi.expectOk<{ id: string; name: string }[]>("/client-scopes");
    const scopeId = scopes.find((scope) => scope.name === "kc-setup-optional")?.id;
    if (!scopeId) throw new Error("client scope kc-setup-optional not created");
    await mapRoles(`/client-scopes/${scopeId}/scope-mappings/clients/${grant.rmId}`, "POST", [
      await grant.role("manage-users"),
    ]);
    const optional = `/clients/${grant.svcId}/optional-client-scopes/${scopeId}`;
    await fixture.adminApi.expectOk(optional, { method: "PUT" });
    try {
      const eventsBefore = await adminEventCount();

      const full = await runSetup([]);
      const fullWrites = writes();
      const protect = await runSetup(["--protect-only"]);
      const protectWrites = writes();

      expect(full.exitCode).toBe(2);
      expect(full.lines.join("\n")).toMatch(/token scope: .*manage-users/);
      expect(fullWrites).toEqual([]);
      expect(protect.exitCode).toBe(2);
      expect(protect.lines.join("\n")).toMatch(/token scope: .*manage-users/);
      expect(protectWrites).toEqual([]);
      expect(await adminEventCount()).toBe(eventsBefore);
    } finally {
      await fixture.adminApi.expectOk(optional, { method: "DELETE" });
      await fixture.adminApi.expectOk(`/client-scopes/${scopeId}`, { method: "DELETE" });
    }
  }, 120_000);

  test("a run whose probes find a forbidden role the service client may map fails", async () => {
    const permission = await findAuthz("permission", "dopusk-roles-deny-forbidden");
    await fixture.adminApi.expectOk(`${await authzPath()}/permission/${permission.id}`, {
      method: "DELETE",
    });
    try {
      const failed = await runSetup(["--protect-only"]);

      const output = failed.lines.join("\n");
      expect(failed.exitCode).toBe(3);
      expect(output).toMatch(/FAIL +map realm-admin-custom to a group +expected 403, got 204/);
      expect(output).toMatch(/FAIL +map realm-admin-custom to an account +expected 403, got 204/);
      expect(output).not.toMatch(/FAIL .*dopusk-admin/);
      expect(await probeLeftovers()).toEqual([]);
    } finally {
      const restored = await runSetup([]);
      expect(restored.exitCode).toBe(0);
    }
  }, 180_000);

  test("the probes change nothing even when the service client may do everything", async () => {
    const grant = await managementGrant();
    const realmAdmin = await grant.role("realm-admin");
    await mapRoles(grant.userMapping, "POST", [realmAdmin]);
    await mapRoles(grant.scopeMapping, "POST", [realmAdmin]);
    const snapshot = async () => {
      const admin = fixture.adminApi;
      const accounts = await Promise.all(
        FIXTURE_PROTECTED_USERS.map(async (username) => {
          const base = `/users/${await userId(username)}`;
          return Promise.all(
            ["", "/credentials", "/groups", "/consents", "/role-mappings"].map((path) =>
              admin.expectOk(`${base}${path}`),
            ),
          );
        }),
      );
      const paths = ["", `/clients/${grant.svcId}`, "/clients", "/groups", "/users?max=1000"];
      return normalized({
        accounts,
        realm: await Promise.all(paths.map((path) => admin.expectOk(path))),
        providers: await admin.expectOk("/identity-provider/instances"),
      });
    };
    try {
      const before = await snapshot();

      const probes = await verifyKeycloakPermissions(
        fixture.adminApi,
        (clientId, clientSecret) =>
          new KeycloakAdminClient(fixture.baseUrl, fixture.realm, () =>
            requestClientCredentialsToken({
              baseUrl: fixture.baseUrl,
              realm: fixture.realm,
              clientId,
              clientSecret,
            }),
          ),
        {
          serviceClientId: FIXTURE_SERVICE_CLIENT_ID,
          protectedUsernames: FIXTURE_PROTECTED_USERS,
          forbiddenRealmRoleNames: ["realm-admin-custom"],
        },
      );

      const denials = probes.filter((probe) => probe.expected === 403);
      expect(denials.length).toBeGreaterThan(20);
      expect(denials.filter((probe) => probe.actual === 403)).toEqual([]);
      expect(denials.filter((probe) => probe.actual === null)).toEqual([]);
      expect(probes.find((probe) => probe.name === "probe account: map roles")).toEqual({
        name: "probe account: map roles",
        expected: 204,
        actual: 204,
      });
      for (const username of FIXTURE_PROTECTED_USERS) {
        expect(probes.find((probe) => probe.name === `${username}: map roles`)).toEqual({
          name: `${username}: map roles`,
          expected: 403,
          actual: 204,
        });
      }
      expect(probes.find((probe) => probe.name === "map realm-admin-custom to an account")).toEqual(
        {
          name: "map realm-admin-custom to an account",
          expected: 403,
          actual: 204,
        },
      );
      expect(await snapshot()).toEqual(before);
      expect(await probeLeftovers()).toEqual([]);
    } finally {
      await mapRoles(grant.userMapping, "DELETE", [realmAdmin]);
      await mapRoles(grant.scopeMapping, "DELETE", [realmAdmin]);
    }
  }, 180_000);
});
