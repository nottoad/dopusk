import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type ConnectorFixture, runConnectorContract } from "@dopusk/connector-kit/testing";
import { configureLogging } from "@dopusk/observability";
import {
  GenericContainer,
  Network,
  type StartedNetwork,
  type StartedTestContainer,
  Wait,
} from "testcontainers";
import {
  createKeycloakConnector,
  type FetchLike,
  type KeycloakConnector,
  type KeycloakExternalRef,
  KeycloakSecretRejectedError,
} from "../src/index";
import { type KeycloakFixture, startKeycloakFixture } from "../testing/index";

const MAILPIT_IMAGE =
  "axllent/mailpit:v1.24.1@sha256:4873e5a441ed368f1e98a832f61257a033859f5e829542cd03fb772d2282ea4e";

interface UserRep {
  id: string;
  username: string;
  email?: string;
  enabled?: boolean;
  firstName?: string;
  lastName?: string;
  requiredActions?: string[];
  attributes?: Record<string, string[]>;
}

interface GroupRep {
  id: string;
  name: string;
  path: string;
}

interface ClientRep {
  id: string;
  clientId: string;
  [key: string]: unknown;
}

interface RealmRep {
  smtpServer?: Record<string, string>;
  defaultRole?: RoleRep;
  [key: string]: unknown;
}

interface RoleRep {
  id: string;
  name: string;
  composite?: boolean;
  clientRole?: boolean;
  containerId?: string;
}

interface RoleMappingsRep {
  realmMappings?: RoleRep[];
  clientMappings?: Record<string, { id: string; client: string; mappings?: RoleRep[] }>;
}

interface MailpitMessagesResponse {
  total: number;
  messages: Array<{
    ID: string;
    Subject: string;
    To: Array<{ Address: string }>;
  }>;
}

interface MailpitMessageDetail {
  Text?: string;
  HTML?: string;
}

interface UserProfileConfig {
  attributes?: Array<Record<string, unknown>>;
  [key: string]: unknown;
}

let network: StartedNetwork;
let mailpit: StartedTestContainer;
let mailpitApiUrl: string;
let fixture: KeycloakFixture;
let sequence = 0;

async function listMailpitMessages(): Promise<MailpitMessagesResponse> {
  const res = await fetch(`${mailpitApiUrl}/api/v1/messages`);
  if (!res.ok) {
    throw new Error(`Mailpit API failed with HTTP ${res.status}`);
  }
  return (await res.json()) as MailpitMessagesResponse;
}

async function waitForMailpitMessages(
  recipientEmail: string,
  expectedCount: number,
): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const res = await listMailpitMessages();
    const matched = res.messages.filter((m) =>
      m.To.some((to) => to.Address.toLowerCase() === recipientEmail.toLowerCase()),
    );
    if (matched.length >= expectedCount) {
      return;
    }
    await Bun.sleep(100);
  }
  throw new Error(`Timed out waiting for ${expectedCount} Mailpit message(s) to ${recipientEmail}`);
}

function nextId(prefix: string): string {
  sequence += 1;
  return `${prefix}-${sequence}`;
}

async function createTestUser(
  kc: KeycloakFixture,
  username: string,
  options: {
    email?: string;
    emailVerified?: boolean;
    firstName?: string;
    lastName?: string;
    attributes?: Record<string, string[]>;
  } = {},
): Promise<UserRep> {
  await kc.adminApi.expectOk("/users", {
    method: "POST",
    body: JSON.stringify({
      username,
      email: options.email ?? `${username}@example.com`,
      emailVerified: options.emailVerified ?? true,
      enabled: true,
      firstName: options.firstName ?? "Test",
      lastName: options.lastName ?? "User",
      ...(options.attributes ? { attributes: options.attributes } : {}),
    }),
  });
  const users = await kc.adminApi.expectOk<UserRep[]>(
    `/users?username=${encodeURIComponent(username)}&exact=true`,
  );
  const created = users[0];
  if (!created) {
    throw new Error(`Failed to find created user ${username}`);
  }
  return created;
}

async function createTestGroup(kc: KeycloakFixture, name: string): Promise<GroupRep> {
  await kc.adminApi.expectOk("/groups", {
    method: "POST",
    body: JSON.stringify({ name }),
  });
  const groups = await kc.adminApi.expectOk<GroupRep[]>(
    `/groups?search=${encodeURIComponent(name)}`,
  );
  const created = groups.find((g) => g.name === name);
  if (!created) {
    throw new Error(`Failed to find created group ${name}`);
  }
  return created;
}

beforeAll(async () => {
  network = await new Network().start();
  mailpit = await new GenericContainer(MAILPIT_IMAGE)
    .withNetwork(network)
    .withNetworkAliases("mailpit")
    .withExposedPorts(1025, 8025)
    .withWaitStrategy(Wait.forHttp("/readyz", 8025).forStatusCode(200))
    .start();
  mailpitApiUrl = `http://${mailpit.getHost()}:${mailpit.getMappedPort(8025)}`;

  fixture = await startKeycloakFixture({
    network,
    smtp: {
      host: "mailpit",
      port: 1025,
      from: "noreply@example.com",
      fromDisplayName: "dopusk",
    },
  });
}, 150_000);

afterAll(async () => {
  await fixture?.stop();
  await mailpit?.stop();
  await network?.stop();
}, 60_000);

describe("Keycloak 26.8.2 connector integration", () => {
  runConnectorContract<KeycloakExternalRef>(async (options) => {
    const groupName = nextId("contract-group");
    const userName = nextId("contract-user");
    const group = await createTestGroup(fixture, groupName);
    const user = await createTestUser(fixture, userName);

    let fetchWrapper: FetchLike | undefined;
    let pageSize: number | undefined;
    if (options?.failOnPage !== undefined) {
      const extraUser = await createTestUser(fixture, nextId("contract-page-user"));
      await fixture.adminApi.expectOk(`/users/${extraUser.id}/groups/${group.id}`, {
        method: "PUT",
      });
      await fixture.adminApi.expectOk(`/users/${user.id}/groups/${group.id}`, {
        method: "PUT",
      });
      pageSize = 1;
      const targetPage = options.failOnPage;
      fetchWrapper = async (input, init) => {
        const url = String(input);
        const match = /[?&]first=(\d+)/.exec(url);
        if (match) {
          const first = Number(match[1]);
          const currentPage = first + 1;
          if (currentPage === targetPage) {
            return new Response("Injected page failure", { status: 503 });
          }
        }
        return fetch(input, init);
      };
    }

    const connector = createKeycloakConnector(
      {
        connection: {
          baseUrl: fixture.baseUrl,
          realm: fixture.realm,
          clientId: fixture.serviceClient.clientId,
          forbiddenRoles: { realm: ["realm-admin-custom"] },
        },
        secrets: {
          clientSecretEnv: fixture.serviceClient.clientSecret,
        },
      },
      {
        ...(pageSize !== undefined ? { pageSize } : {}),
        ...(fetchWrapper ? { fetch: fetchWrapper } : {}),
      },
    );

    const contractFixture: ConnectorFixture<KeycloakExternalRef> = {
      connector,
      ref: { object: group.path },
      account: { externalId: user.id, login: user.username },
      missingRef: { object: `/missing-${groupName}` },
      missingAccount: { externalId: "00000000-0000-0000-0000-000000000000" },
    };
    return contractFixture;
  });

  it("lists nested groups with roles, realm/client roles with forbidden markers, and accounts with personAttributes", async () => {
    // Declare custom person attributes in Keycloak User Profile so Keycloak stores & returns them.
    const profile = await fixture.adminApi.expectOk<UserProfileConfig>("/users/profile");
    const attrs = profile.attributes ?? [];
    const ensureAttr = (name: string) => {
      if (!attrs.some((a) => a.name === name)) {
        attrs.push({
          name,
          displayName: name,
          permissions: { view: ["admin", "user"], edit: ["admin"] },
          multivalued: false,
        });
      }
    };
    ensureAttr("positionTitle");
    ensureAttr("squadName");
    await fixture.adminApi.expectOk("/users/profile", {
      method: "PUT",
      body: JSON.stringify({ ...profile, attributes: attrs }),
    });

    const attrUser = await createTestUser(fixture, "attr-user", {
      attributes: {
        positionTitle: ["Principal Engineer"],
        squadName: ["Core Infrastructure"],
      },
    });
    const unverifiedUser = await createTestUser(fixture, "unverified-attr-user", {
      emailVerified: false,
    });

    const connector = createKeycloakConnector({
      connection: {
        baseUrl: fixture.baseUrl,
        realm: fixture.realm,
        clientId: fixture.serviceClient.clientId,
        forbiddenRoles: { realm: ["realm-admin-custom"] },
        personAttributes: { title: "positionTitle", team: "squadName" },
      },
      secrets: { clientSecretEnv: fixture.serviceClient.clientSecret },
    });

    const check = await connector.check();
    expect(check.reachable).toBe(true);
    expect(check.version).toBeUndefined();
    expect(check.missingPermissions).toEqual([]);
    expect(check.warnings).toEqual([]);

    const objects = await connector.listObjects();

    const devTeam = objects.find((o) => o.kind === "group" && o.externalId === "/dev-team");
    const backend = objects.find((o) => o.kind === "group" && o.externalId === "/dev-team/backend");
    const qaTeam = objects.find((o) => o.kind === "group" && o.externalId === "/qa-team");

    expect(devTeam?.attrs.realmRoles).toContain("app-viewer");
    expect(backend).toBeDefined();
    expect(backend?.attrs.realmRoles).toContain("app-editor");
    expect(qaTeam?.attrs.clientRoles).toEqual([{ client: "sample-app", role: "sample-reader" }]);

    const customForbidden = objects.find(
      (o) => o.kind === "role" && o.externalId === "realm:realm-admin-custom",
    );
    const appViewer = objects.find((o) => o.kind === "role" && o.externalId === "realm:app-viewer");
    const rmRole = objects.find(
      (o) => o.kind === "role" && o.externalId === "client:realm-management:view-users",
    );
    const sampleReader = objects.find(
      (o) => o.kind === "role" && o.externalId === "client:sample-app:sample-reader",
    );

    expect(customForbidden?.attrs.forbidden).toBe(true);
    expect(appViewer?.attrs.forbidden).toBe(false);
    expect(rmRole?.attrs.forbidden).toBe(true);
    expect(sampleReader?.attrs.forbidden).toBe(false);

    const attrAccount = objects.find((o) => o.kind === "account" && o.externalId === attrUser.id);
    expect(attrAccount?.attrs).toMatchObject({
      login: "attr-user",
      email: "attr-user@example.com",
      emailVerified: true,
      enabled: true,
      title: "Principal Engineer",
      team: "Core Infrastructure",
    });
    const unverifiedAccount = objects.find(
      (o) => o.kind === "account" && o.externalId === unverifiedUser.id,
    );
    expect(unverifiedAccount?.attrs).toMatchObject({
      login: "unverified-attr-user",
      email: "unverified-attr-user@example.com",
      emailVerified: false,
      enabled: true,
    });
  });

  it("exports the IAM subject ID only when its attribute is configured and holds exactly one value", async () => {
    const profile = await fixture.adminApi.expectOk<UserProfileConfig>("/users/profile");
    await fixture.adminApi.expectOk("/users/profile", {
      method: "PUT",
      body: JSON.stringify({
        ...profile,
        attributes: [
          ...(profile.attributes ?? []),
          {
            name: "iamSubjectId",
            displayName: "iamSubjectId",
            permissions: { view: ["admin"], edit: ["admin"] },
            multivalued: true,
          },
        ],
      }),
    });
    const single = await createTestUser(fixture, "iam-single", {
      attributes: { iamSubjectId: ["Ab0MixedCaseSubject"] },
    });
    const several = await createTestUser(fixture, "iam-several", {
      attributes: { iamSubjectId: ["FirstSubject", "SecondSubject"] },
    });
    const without = await createTestUser(fixture, "iam-without");

    const snapshotAttrs = async (personAttributes?: { yandexIamSubjectId: string }) => {
      const connector = createKeycloakConnector({
        connection: {
          baseUrl: fixture.baseUrl,
          realm: fixture.realm,
          clientId: fixture.serviceClient.clientId,
          ...(personAttributes ? { personAttributes } : {}),
        },
        secrets: { clientSecretEnv: fixture.serviceClient.clientSecret },
      });
      const objects = await connector.listObjects();
      return (userId: string) => {
        const account = objects.find((o) => o.kind === "account" && o.externalId === userId);
        if (!account) throw new Error(`No snapshot account for user ${userId}`);
        return account.attrs;
      };
    };

    const configured = await snapshotAttrs({ yandexIamSubjectId: "iamSubjectId" });
    expect(configured(single.id).yandexIamSubjectId).toBe("Ab0MixedCaseSubject");
    expect(configured(single.id)).not.toHaveProperty("yandexIamSubjectIdAmbiguous");
    expect(configured(several.id).yandexIamSubjectIdAmbiguous).toHaveLength(2);
    expect(configured(several.id).yandexIamSubjectIdAmbiguous).toEqual(
      expect.arrayContaining(["FirstSubject", "SecondSubject"]),
    );
    expect(configured(several.id)).not.toHaveProperty("yandexIamSubjectId");
    expect(configured(without.id)).not.toHaveProperty("yandexIamSubjectId");
    expect(configured(without.id)).not.toHaveProperty("yandexIamSubjectIdAmbiguous");

    const unconfigured = await snapshotAttrs();
    expect(unconfigured(single.id)).not.toHaveProperty("yandexIamSubjectId");
    expect(unconfigured(several.id)).not.toHaveProperty("yandexIamSubjectIdAmbiguous");
  });

  it("marks composite roles that contain a forbidden role as forbidden, directly or nested, and keeps benign composites", async () => {
    const [managementClient] = await fixture.adminApi.expectOk<ClientRep[]>(
      "/clients?clientId=realm-management",
    );
    if (!managementClient) throw new Error("realm-management client not found");
    const manageUsers = await fixture.adminApi.expectOk<{ id: string; name: string }>(
      `/clients/${managementClient.id}/roles/manage-users`,
    );
    const createRealmRole = async (name: string, children: readonly unknown[]) => {
      await fixture.adminApi.expectOk("/roles", {
        method: "POST",
        body: JSON.stringify({ name }),
      });
      const role = await fixture.adminApi.expectOk<{ id: string; name: string }>(`/roles/${name}`);
      await fixture.adminApi.expectOk(`/roles-by-id/${role.id}/composites`, {
        method: "POST",
        body: JSON.stringify(children),
      });
      return role;
    };
    const inner = await createRealmRole("ac-composite-mgmt", [manageUsers]);
    await createRealmRole("ac-composite-outer", [inner]);

    const connector = createKeycloakConnector({
      connection: {
        baseUrl: fixture.baseUrl,
        realm: fixture.realm,
        clientId: fixture.serviceClient.clientId,
        forbiddenRoles: { realm: ["realm-admin-custom"] },
      },
      secrets: { clientSecretEnv: fixture.serviceClient.clientSecret },
    });
    const objects = await connector.listObjects();
    const roleAttrs = (externalId: string) =>
      objects.find((o) => o.kind === "role" && o.externalId === externalId)?.attrs;

    for (const externalId of [
      "realm:composite-forbidden",
      "realm:composite-forbidden-nested",
      "client:sample-app:sample-composite-forbidden",
      "realm:ac-composite-mgmt",
      "realm:ac-composite-outer",
    ]) {
      expect(roleAttrs(externalId)).toMatchObject({ composite: true, forbidden: true });
    }
    expect(roleAttrs("realm:composite-benign")).toMatchObject({
      composite: true,
      forbidden: false,
    });
    expect(roleAttrs("realm:app-viewer")).toMatchObject({ composite: false, forbidden: false });
  });

  it("folds roles whose names differ only by surrounding spaces into one canonical snapshot role, forbidden if any of them is", async () => {
    const [managementClient] = await fixture.adminApi.expectOk<ClientRep[]>(
      "/clients?clientId=realm-management",
    );
    const [sampleApp] = await fixture.adminApi.expectOk<ClientRep[]>(
      "/clients?clientId=sample-app",
    );
    if (!managementClient || !sampleApp) throw new Error("fixture clients not found");
    const manageUsers = await fixture.adminApi.expectOk<{ id: string; name: string }>(
      `/clients/${managementClient.id}/roles/manage-users`,
    );
    const createRole = async (base: string, name: string, children: readonly unknown[] = []) => {
      await fixture.adminApi.expectOk(base, { method: "POST", body: JSON.stringify({ name }) });
      const role = await fixture.adminApi.expectOk<{ id: string; name: string }>(
        `${base}/${encodeURIComponent(name)}`,
      );
      if (role.name !== name) throw new Error(`Keycloak changed the role name "${name}"`);
      if (children.length > 0) {
        await fixture.adminApi.expectOk(`/roles-by-id/${role.id}/composites`, {
          method: "POST",
          body: JSON.stringify(children),
        });
      }
      return role;
    };
    const clientRoles = `/clients/${sampleApp.id}/roles`;
    const paddedBenign = await createRole("/roles", " fold-mgmt ");
    await createRole("/roles", "fold-mgmt", [manageUsers]);
    await createRole("/roles", " fold-wrapper ", [manageUsers]);
    await createRole("/roles", "fold-wrapper");
    const paddedClientRole = await createRole(clientRoles, " fold-writer ");
    await createRole(clientRoles, "fold-writer", [manageUsers]);

    const group = await createTestGroup(fixture, nextId("fold-group"));
    await fixture.adminApi.expectOk(`/groups/${group.id}/role-mappings/realm`, {
      method: "POST",
      body: JSON.stringify([paddedBenign]),
    });
    await fixture.adminApi.expectOk(`/groups/${group.id}/role-mappings/clients/${sampleApp.id}`, {
      method: "POST",
      body: JSON.stringify([paddedClientRole]),
    });

    const connector = createKeycloakConnector({
      connection: {
        baseUrl: fixture.baseUrl,
        realm: fixture.realm,
        clientId: fixture.serviceClient.clientId,
      },
      secrets: { clientSecretEnv: fixture.serviceClient.clientSecret },
    });
    const objects = await connector.listObjects();
    const foldedRoles = objects
      .filter((o) => o.kind === "role" && o.externalId.includes("fold-"))
      .map((o) => [o.externalId, o.attrs?.role, o.attrs?.forbidden])
      .sort();
    expect(foldedRoles).toEqual([
      ["client:sample-app:fold-writer", "fold-writer", true],
      ["realm:fold-mgmt", "fold-mgmt", true],
      ["realm:fold-wrapper", "fold-wrapper", true],
    ]);
    expect(objects.find((o) => o.kind === "group" && o.externalId === group.path)?.attrs).toEqual(
      expect.objectContaining({
        realmRoles: ["fold-mgmt"],
        clientRoles: [{ client: "sample-app", role: "fold-writer" }],
      }),
    );
  });

  it("listMembers returns direct members only and traverses all pages of a large group", async () => {
    // Nested subgroup member must not appear in parent group's direct members.
    const bobMatches = await fixture.adminApi.expectOk<UserRep[]>("/users?username=bob&exact=true");
    const bob = bobMatches[0];
    expect(bob).toBeDefined();
    if (!bob) throw new Error("bob not found");

    const backendGroup = await fixture.adminApi.expectOk<GroupRep>(
      "/group-by-path/dev-team/backend",
    );
    await fixture.adminApi.expectOk(`/users/${bob.id}/groups/${backendGroup.id}`, {
      method: "PUT",
    });

    const largeGroup = await createTestGroup(fixture, "large-group");
    const createdUsers = await Promise.all(
      Array.from({ length: 12 }, (_, idx) => createTestUser(fixture, `paged-user-${idx + 1}`)),
    );
    await Promise.all(
      createdUsers.map((u) =>
        fixture.adminApi.expectOk(`/users/${u.id}/groups/${largeGroup.id}`, { method: "PUT" }),
      ),
    );

    const connector = createKeycloakConnector(
      {
        connection: {
          baseUrl: fixture.baseUrl,
          realm: fixture.realm,
          clientId: fixture.serviceClient.clientId,
        },
        secrets: { clientSecretEnv: fixture.serviceClient.clientSecret },
      },
      { pageSize: 5 },
    );

    const devMembers = await connector.listMembers("/dev-team");
    expect(devMembers.map((m) => m.account.login)).toContain("alice");
    expect(devMembers.map((m) => m.account.login)).not.toContain("bob");

    const largeMembers = await connector.listMembers("/large-group");
    expect(largeMembers).toHaveLength(12);
    for (const user of createdUsers) {
      expect(largeMembers.some((m) => m.account.externalId === user.id)).toBe(true);
    }
  });

  it("manages protected-account membership, does not guess by login, and never leaks secrets", async () => {
    const adminMatches = await fixture.adminApi.expectOk<UserRep[]>(
      "/users?username=dopusk-admin&exact=true",
    );
    const protectedAdmin = adminMatches[0];
    expect(protectedAdmin).toBeDefined();
    if (!protectedAdmin) throw new Error("dopusk-admin not found");

    const connector = createKeycloakConnector({
      connection: {
        baseUrl: fixture.baseUrl,
        realm: fixture.realm,
        clientId: fixture.serviceClient.clientId,
      },
      secrets: { clientSecretEnv: fixture.serviceClient.clientSecret },
    });

    const beforeMembers = await connector.listMembers("/qa-team");
    expect(beforeMembers.some((m) => m.account.externalId === protectedAdmin.id)).toBe(false);

    await expect(
      connector.grant({ externalId: protectedAdmin.id }, { object: "/qa-team" }),
    ).resolves.toMatchObject({ result: "changed" });
    expect(
      (await connector.listMembers("/qa-team")).some(
        (member) => member.account.externalId === protectedAdmin.id,
      ),
    ).toBe(true);
    await expect(
      connector.revoke({ externalId: protectedAdmin.id }, { object: "/qa-team" }),
    ).resolves.toMatchObject({ result: "changed" });
    expect(await connector.listMembers("/qa-team")).toEqual(beforeMembers);

    // Passing alice's login with a non-existent externalId must NOT resolve by login.
    await expect(
      connector.grant(
        { externalId: "00000000-0000-0000-0000-000000000099", login: "alice" },
        { object: "/qa-team" },
      ),
    ).rejects.toMatchObject({ kind: "permanent", reason: "account_missing" });

    // Wrong client secret must never appear in check() output or errors.
    const wrongSecret = "wrong-keycloak-secret-should-not-leak";
    const badConnector = createKeycloakConnector({
      connection: {
        baseUrl: fixture.baseUrl,
        realm: fixture.realm,
        clientId: fixture.serviceClient.clientId,
      },
      secrets: { clientSecretEnv: wrongSecret },
    });
    const badCheck = await badConnector.check();
    expect(badCheck.reachable).toBe(false);
    expect(badCheck.warnings).toEqual(["credentials_rejected"]);
    expect(JSON.stringify(badCheck)).not.toContain(wrongSecret);
    await expect(badConnector.listMembers("/qa-team")).rejects.toBeInstanceOf(
      KeycloakSecretRejectedError,
    );
  });

  it("creates an account with UPDATE_PASSWORD email, handles idempotency/errors, and disables account ending sessions", async () => {
    const connector = createKeycloakConnector({
      connection: {
        baseUrl: fixture.baseUrl,
        realm: fixture.realm,
        clientId: fixture.serviceClient.clientId,
        protectedAccounts: ["break-glass"],
        actionLifespanSeconds: 3600,
      },
      secrets: { clientSecretEnv: fixture.serviceClient.clientSecret },
    });

    const onboardLogin = "elena-onboard";
    const onboardEmail = "elena.onboard@example.com";

    // 1. Create account with UPDATE_PASSWORD action & set-password email delivered to Mailpit
    const created = await connector.ensureAccount({
      login: onboardLogin,
      email: onboardEmail,
      fullName: "Соколова Елена",
    });
    expect(created.result).toBe("changed");
    expect(created.account.login).toBe(onboardLogin);
    expect(created.account.externalId.length).toBeGreaterThan(0);

    const kcUser = await fixture.adminApi.expectOk<UserRep>(
      `/users/${encodeURIComponent(created.account.externalId)}`,
    );
    expect(kcUser.enabled).toBe(true);
    expect(kcUser.email).toBe(onboardEmail);
    expect(kcUser.firstName).toBe("Елена");
    expect(kcUser.lastName).toBe("Соколова");
    expect(kcUser.requiredActions).toContain("UPDATE_PASSWORD");

    await waitForMailpitMessages(onboardEmail, 1);
    const messagesAfterCreate = await listMailpitMessages();
    const sentToElena = messagesAfterCreate.messages.filter((m) =>
      m.To.some((to) => to.Address.toLowerCase() === onboardEmail),
    );
    expect(sentToElena).toHaveLength(1);
    const firstMsgId = sentToElena[0]?.ID;
    expect(firstMsgId).toBeDefined();
    if (firstMsgId) {
      const detailRes = await fetch(`${mailpitApiUrl}/api/v1/message/${firstMsgId}`);
      expect(detailRes.ok).toBe(true);
      const detail = (await detailRes.json()) as MailpitMessageDetail;
      const bodyText = `${detail.Text ?? ""}\n${detail.HTML ?? ""}`;
      expect(bodyText).toContain("action-token");
    }

    // 2. Repeated ensureAccount with matching email -> already, no second user and no second email
    const repeated = await connector.ensureAccount({
      login: onboardLogin,
      email: "ELENA.ONBOARD@example.com",
      fullName: "Соколова Елена",
    });
    expect(repeated).toEqual({
      result: "already",
      account: { externalId: created.account.externalId, login: onboardLogin },
      passwordSetupPending: true,
    });
    await Bun.sleep(300);
    const usersWithLogin = await fixture.adminApi.expectOk<UserRep[]>(
      `/users?username=${encodeURIComponent(onboardLogin)}&exact=true`,
    );
    expect(usersWithLogin).toHaveLength(1);
    const messagesAfterRepeat = await listMailpitMessages();
    expect(
      messagesAfterRepeat.messages.filter((m) =>
        m.To.some((to) => to.Address.toLowerCase() === onboardEmail),
      ),
    ).toHaveLength(1);

    // 3. Resend invite email -> second email arrives, still only one account
    await connector.resendUpdatePasswordEmail(created.account);
    await waitForMailpitMessages(onboardEmail, 2);
    const usersAfterResend = await fixture.adminApi.expectOk<UserRep[]>(
      `/users?username=${encodeURIComponent(onboardLogin)}&exact=true`,
    );
    expect(usersAfterResend).toHaveLength(1);

    // 4. Same login with different email -> permanent email_mismatch
    await expect(
      connector.ensureAccount({
        login: onboardLogin,
        email: "different@example.com",
        fullName: "Соколова Елена",
      }),
    ).rejects.toMatchObject({ kind: "permanent", reason: "email_mismatch" });

    // 5. Missing email -> permanent email_missing
    await expect(
      connector.ensureAccount({
        login: "no-email-user",
        fullName: "No Email",
      }),
    ).rejects.toMatchObject({ kind: "permanent", reason: "email_missing" });

    // 6. Realm without SMTP -> permanent mail_not_configured
    const originalRealm = await fixture.adminApi.expectOk<RealmRep>("");
    try {
      await fixture.adminApi.expectOk("", {
        method: "PUT",
        body: JSON.stringify({ ...originalRealm, smtpServer: {} }),
      });
      await expect(
        connector.ensureAccount({
          login: "no-smtp-user",
          email: "nosmtp@example.com",
          fullName: "No Smtp",
        }),
      ).rejects.toMatchObject({ kind: "permanent", reason: "mail_not_configured" });
    } finally {
      await fixture.adminApi.expectOk("", {
        method: "PUT",
        body: JSON.stringify(originalRealm),
      });
    }

    // 7. Disable account ends active sessions; repeat gives already
    const sessionUser = await createTestUser(fixture, "session-offboard-user", {
      email: "session-offboard@example.com",
    });
    await fixture.adminApi.expectOk(`/users/${sessionUser.id}/reset-password`, {
      method: "PUT",
      body: JSON.stringify({ type: "password", value: "test-user-password", temporary: false }),
    });
    const webClients = await fixture.adminApi.expectOk<ClientRep[]>(
      `/clients?clientId=${encodeURIComponent(fixture.signInClient.clientId)}`,
    );
    const webClient = webClients[0];
    if (!webClient) throw new Error("Sign-in client not found");
    const originalDirectGrant = webClient.directAccessGrantsEnabled;
    await fixture.adminApi.expectOk(`/clients/${webClient.id}`, {
      method: "PUT",
      body: JSON.stringify({ ...webClient, directAccessGrantsEnabled: true }),
    });
    try {
      const tokenRes = await fetch(
        `${fixture.baseUrl}/realms/${encodeURIComponent(fixture.realm)}/protocol/openid-connect/token`,
        {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "password",
            client_id: fixture.signInClient.clientId,
            client_secret: fixture.signInClient.clientSecret,
            username: sessionUser.username,
            password: "test-user-password",
          }),
        },
      );
      expect(tokenRes.ok).toBe(true);
      await tokenRes.body?.cancel().catch(() => {});

      const sessionsBefore = await fixture.adminApi.expectOk<Array<{ id: string }>>(
        `/users/${sessionUser.id}/sessions`,
      );
      expect(sessionsBefore.length).toBeGreaterThan(0);

      await expect(
        connector.disableAccount({ externalId: sessionUser.id, login: sessionUser.username }),
      ).resolves.toEqual({ result: "changed" });

      const userAfterDisable = await fixture.adminApi.expectOk<UserRep>(`/users/${sessionUser.id}`);
      expect(userAfterDisable.enabled).toBe(false);

      const sessionsAfter = await fixture.adminApi.expectOk<Array<{ id: string }>>(
        `/users/${sessionUser.id}/sessions`,
      );
      expect(sessionsAfter).toHaveLength(0);

      await expect(
        connector.disableAccount({ externalId: sessionUser.id, login: sessionUser.username }),
      ).resolves.toEqual({ result: "already" });
    } finally {
      await fixture.adminApi.expectOk(`/clients/${webClient.id}`, {
        method: "PUT",
        body: JSON.stringify({ ...webClient, directAccessGrantsEnabled: originalDirectGrant }),
      });
    }

    // 8. Protected account -> permanent protected_account (configured) and system_denied (FGAP)
    const breakGlassMatches = await fixture.adminApi.expectOk<UserRep[]>(
      "/users?username=break-glass&exact=true",
    );
    const breakGlass = breakGlassMatches[0];
    expect(breakGlass).toBeDefined();
    if (!breakGlass) throw new Error("break-glass not found");
    await expect(
      connector.disableAccount({ externalId: breakGlass.id, login: breakGlass.username }),
    ).rejects.toMatchObject({ kind: "permanent", reason: "protected_account" });
    await expect(
      connector.resendUpdatePasswordEmail({
        externalId: breakGlass.id,
        login: breakGlass.username,
      }),
    ).rejects.toMatchObject({ kind: "permanent", reason: "protected_account" });

    const adminMatches = await fixture.adminApi.expectOk<UserRep[]>(
      "/users?username=dopusk-admin&exact=true",
    );
    const dopuskAdmin = adminMatches[0];
    expect(dopuskAdmin).toBeDefined();
    if (!dopuskAdmin) throw new Error("dopusk-admin not found");
    await expect(
      connector.disableAccount({ externalId: dopuskAdmin.id, login: dopuskAdmin.username }),
    ).rejects.toMatchObject({ kind: "permanent", reason: "system_denied" });

    // 8b. Enable account: changed once, already after, missing account is permanent
    await expect(
      connector.enableAccount({ externalId: sessionUser.id, login: sessionUser.username }),
    ).resolves.toEqual({ result: "changed" });
    const userAfterEnable = await fixture.adminApi.expectOk<UserRep>(`/users/${sessionUser.id}`);
    expect(userAfterEnable.enabled).toBe(true);
    await expect(
      connector.enableAccount({ externalId: sessionUser.id, login: sessionUser.username }),
    ).resolves.toEqual({ result: "already" });
    await expect(
      connector.enableAccount({ externalId: "00000000-0000-0000-0000-000000000000" }),
    ).rejects.toMatchObject({ kind: "permanent", reason: "account_missing" });

    // 8c. A protected account stays untouched. Without `login`, only the account data Keycloak returns names it.
    await fixture.adminApi.expectOk(`/users/${breakGlass.id}`, {
      method: "PUT",
      body: JSON.stringify({ enabled: false }),
    });
    try {
      await expect(connector.enableAccount({ externalId: breakGlass.id })).rejects.toMatchObject({
        kind: "permanent",
        reason: "protected_account",
      });
      const breakGlassAfter = await fixture.adminApi.expectOk<UserRep>(`/users/${breakGlass.id}`);
      expect(breakGlassAfter.enabled).toBe(false);
    } finally {
      await fixture.adminApi.expectOk(`/users/${breakGlass.id}`, {
        method: "PUT",
        body: JSON.stringify({ enabled: true }),
      });
    }

    // 8d. The service account is refused by its realm-management role, an administrator by Keycloak itself
    const [serviceClient] = await fixture.adminApi.expectOk<ClientRep[]>(
      `/clients?clientId=${encodeURIComponent(fixture.serviceClient.clientId)}`,
    );
    if (!serviceClient) throw new Error("Service client not found");
    const serviceAccount = await fixture.adminApi.expectOk<UserRep>(
      `/clients/${serviceClient.id}/service-account-user`,
    );
    await expect(connector.enableAccount({ externalId: serviceAccount.id })).rejects.toMatchObject({
      kind: "permanent",
      reason: "protected_account",
    });

    await fixture.adminApi.expectOk(`/users/${dopuskAdmin.id}`, {
      method: "PUT",
      body: JSON.stringify({ enabled: false }),
    });
    try {
      await expect(connector.enableAccount({ externalId: dopuskAdmin.id })).rejects.toMatchObject({
        kind: "permanent",
        reason: "system_denied",
      });
      const adminAfter = await fixture.adminApi.expectOk<UserRep>(`/users/${dopuskAdmin.id}`);
      expect(adminAfter.enabled).toBe(false);
    } finally {
      await fixture.adminApi.expectOk(`/users/${dopuskAdmin.id}`, {
        method: "PUT",
        body: JSON.stringify({ enabled: true }),
      });
    }

    // 9. Email delivery failure after user creation rolls back user so retry succeeds and sends email
    const retryLogin = "retry-mail-user";
    const retryEmail = "retry.mail@example.com";
    const realmBeforeMailFail = await fixture.adminApi.expectOk<RealmRep>("");
    try {
      await fixture.adminApi.expectOk("", {
        method: "PUT",
        body: JSON.stringify({
          ...realmBeforeMailFail,
          smtpServer: {
            ...(realmBeforeMailFail.smtpServer ?? {}),
            host: "127.0.0.1",
            port: "9",
          },
        }),
      });
      await expect(
        connector.ensureAccount({
          login: retryLogin,
          email: retryEmail,
          fullName: "Повтор Почтов",
        }),
      ).rejects.toMatchObject({ kind: "retryable", reason: "system_unavailable" });

      const usersAfterMailFail = await fixture.adminApi.expectOk<UserRep[]>(
        `/users?username=${encodeURIComponent(retryLogin)}&exact=true`,
      );
      expect(usersAfterMailFail).toHaveLength(0);
    } finally {
      await fixture.adminApi.expectOk("", {
        method: "PUT",
        body: JSON.stringify(realmBeforeMailFail),
      });
    }

    const retriedAccount = await connector.ensureAccount({
      login: retryLogin,
      email: retryEmail,
      fullName: "Повтор Почтов",
    });
    expect(retriedAccount.result).toBe("changed");
    expect(retriedAccount.account.login).toBe(retryLogin);
    await waitForMailpitMessages(retryEmail, 1);

    const repeatedAfterRetry = await connector.ensureAccount({
      login: retryLogin,
      email: retryEmail,
      fullName: "Повтор Почтов",
    });
    expect(repeatedAfterRetry).toEqual({
      result: "already",
      account: retriedAccount.account,
      passwordSetupPending: true,
    });
    await Bun.sleep(300);
    const messagesAfterRetryRepeat = await listMailpitMessages();
    expect(
      messagesAfterRetryRepeat.messages.filter((m) =>
        m.To.some((to) => to.Address.toLowerCase() === retryEmail),
      ),
    ).toHaveLength(1);
  });

  it("reports a user left without its invitation as awaiting the password setup, without creating a second user", async () => {
    const connection = {
      baseUrl: fixture.baseUrl,
      realm: fixture.realm,
      clientId: fixture.serviceClient.clientId,
    };
    const secrets = { clientSecretEnv: fixture.serviceClient.clientSecret };
    const interruptedLogin = "interrupted-invite-user";
    const interruptedEmail = "interrupted.invite@example.com";
    const person = {
      login: interruptedLogin,
      email: interruptedEmail,
      fullName: "Прерван Приглас",
    };
    const usersWithLogin = () =>
      fixture.adminApi.expectOk<UserRep[]>(
        `/users?username=${encodeURIComponent(interruptedLogin)}&exact=true`,
      );
    const messagesToInvite = async () =>
      (await listMailpitMessages()).messages.filter((m) =>
        m.To.some((to) => to.Address.toLowerCase() === interruptedEmail),
      );

    // The first attempt stops after POST /users: neither the email nor the cleanup reaches Keycloak.
    const interrupted = createKeycloakConnector(
      { connection, secrets },
      {
        fetch: async (input, init) => {
          if (String(input).includes("/execute-actions-email") || init?.method === "DELETE") {
            throw new TypeError("network error");
          }
          return fetch(input, init);
        },
      },
    );
    await expect(interrupted.ensureAccount(person)).rejects.toMatchObject({
      kind: "retryable",
      reason: "system_unavailable",
    });
    const orphaned = await usersWithLogin();
    expect(orphaned).toHaveLength(1);
    const orphan = orphaned[0];
    if (!orphan) throw new Error("interrupted user was not created");
    expect(await messagesToInvite()).toHaveLength(0);

    // The retry sends nothing by itself: it reports that the password setup is still pending.
    const connector = createKeycloakConnector({ connection, secrets });
    const account = { externalId: orphan.id, login: interruptedLogin };
    await expect(connector.ensureAccount(person)).resolves.toEqual({
      result: "already",
      account,
      passwordSetupPending: true,
    });
    expect(await messagesToInvite()).toHaveLength(0);

    await connector.resendUpdatePasswordEmail(account);
    await waitForMailpitMessages(interruptedEmail, 1);
    expect(await usersWithLogin()).toHaveLength(1);

    // Once the password is set the account is a finished one, so a retry reports nothing pending.
    await fixture.adminApi.expectOk(`/users/${orphan.id}/reset-password`, {
      method: "PUT",
      body: JSON.stringify({
        type: "password",
        value: "completed-setup-password",
        temporary: false,
      }),
    });
    await expect(connector.ensureAccount(person)).resolves.toEqual({ result: "already", account });
  }, 60_000);

  it("creates nested groups with realm and client roles, updates roles, repeats as already, and rejects missing/forbidden roles", async () => {
    const connector = createKeycloakConnector({
      connection: {
        baseUrl: fixture.baseUrl,
        realm: fixture.realm,
        clientId: fixture.serviceClient.clientId,
        forbiddenRoles: { realm: ["realm-admin-custom"] },
      },
      secrets: { clientSecretEnv: fixture.serviceClient.clientSecret },
    });

    const groupPath = "/catalog-org/platform-eng";

    // 1. New catalog entry creates parent + target group with realm and client roles
    const created = await connector.ensureEntitlement({
      object: groupPath,
      realmRoles: ["app-viewer"],
      clientRoles: [{ client: "sample-app", role: "sample-reader" }],
    });
    expect(created).toMatchObject({
      result: "changed",
      details: {
        object: groupPath,
        groupCreated: true,
        createdGroups: ["/catalog-org", groupPath],
        added: {
          realmRoles: ["app-viewer"],
          clientRoles: [{ client: "sample-app", role: "sample-reader" }],
        },
        removed: {
          realmRoles: [],
          clientRoles: [],
        },
      },
    });

    const objectsAfterCreate = await connector.listObjects();
    const createdGroupObj = objectsAfterCreate.find(
      (o) => o.kind === "group" && o.externalId === groupPath,
    );
    expect(createdGroupObj).toBeDefined();
    expect(createdGroupObj?.attrs.realmRoles).toEqual(["app-viewer"]);
    expect(createdGroupObj?.attrs.clientRoles).toEqual([
      { client: "sample-app", role: "sample-reader" },
    ]);

    // 2. Repeat with identical state gives already
    await expect(
      connector.ensureEntitlement({
        object: groupPath,
        realmRoles: ["app-viewer"],
        clientRoles: [{ client: "sample-app", role: "sample-reader" }],
      }),
    ).resolves.toEqual({ result: "already" });

    // 3. Edit adds and removes realm and client roles
    const updated = await connector.ensureEntitlement({
      object: groupPath,
      realmRoles: ["app-editor"],
      clientRoles: [{ client: "sample-app", role: "sample-writer" }],
    });
    expect(updated).toMatchObject({
      result: "changed",
      details: {
        object: groupPath,
        groupCreated: false,
        added: {
          realmRoles: ["app-editor"],
          clientRoles: [{ client: "sample-app", role: "sample-writer" }],
        },
        removed: {
          realmRoles: ["app-viewer"],
          clientRoles: [{ client: "sample-app", role: "sample-reader" }],
        },
      },
    });

    const objectsAfterUpdate = await connector.listObjects();
    const updatedGroupObj = objectsAfterUpdate.find(
      (o) => o.kind === "group" && o.externalId === groupPath,
    );
    expect(updatedGroupObj?.attrs.realmRoles).toEqual(["app-editor"]);
    expect(updatedGroupObj?.attrs.clientRoles).toEqual([
      { client: "sample-app", role: "sample-writer" },
    ]);

    // 4. Repeat after edit gives already
    await expect(
      connector.ensureEntitlement({
        object: groupPath,
        realmRoles: ["app-editor"],
        clientRoles: [{ client: "sample-app", role: "sample-writer" }],
      }),
    ).resolves.toEqual({ result: "already" });

    // 5. Non-existent role or client -> permanent role_missing without creating group
    await expect(
      connector.ensureEntitlement({
        object: "/catalog-org/missing-role-group",
        realmRoles: ["non-existent-role"],
      }),
    ).rejects.toMatchObject({ kind: "permanent", reason: "role_missing" });

    await expect(
      connector.ensureEntitlement({
        object: "/catalog-org/missing-client-group",
        clientRoles: [{ client: "non-existent-client", role: "any" }],
      }),
    ).rejects.toMatchObject({ kind: "permanent", reason: "role_missing" });

    const missingCheckObjects = await connector.listObjects();
    expect(
      missingCheckObjects.some((o) => o.externalId === "/catalog-org/missing-role-group"),
    ).toBe(false);
    expect(
      missingCheckObjects.some((o) => o.externalId === "/catalog-org/missing-client-group"),
    ).toBe(false);

    // 6. Forbidden role (schema check) and forbidden composite role (FGAP v2) -> permanent system_denied
    await expect(
      connector.ensureEntitlement({
        object: "/catalog-org/forbidden-schema-group",
        realmRoles: ["realm-admin-custom"],
      }),
    ).rejects.toMatchObject({ kind: "permanent", reason: "system_denied" });

    await expect(
      connector.ensureEntitlement({
        object: "/catalog-org/forbidden-composite-group",
        realmRoles: ["composite-forbidden"],
      }),
    ).rejects.toMatchObject({ kind: "permanent", reason: "system_denied" });
  });

  it("reports missing users_map_roles on a realm with the old recipe unless directRoles.mode is ignore", async () => {
    const clients = await fixture.adminApi.expectOk<ClientRep[]>(
      "/clients?clientId=admin-permissions",
    );
    const apClient = clients.find((c) => c.clientId === "admin-permissions");
    if (!apClient) throw new Error("admin-permissions client not found");
    const authz = `/clients/${apClient.id}/authz/resource-server`;

    const permissions = await fixture.adminApi.expectOk<
      Array<{ id: string; name: string; resourceType?: string }>
    >(`${authz}/permission?name=dopusk-users-allow`);
    const usersAllow = permissions.find((p) => p.name === "dopusk-users-allow");
    if (!usersAllow) throw new Error("dopusk-users-allow permission not found");

    const [policies, scopes] = await Promise.all([
      fixture.adminApi.expectOk<Array<{ id: string; name: string }>>(
        `${authz}/policy/${usersAllow.id}/associatedPolicies`,
      ),
      fixture.adminApi.expectOk<Array<{ name: string }>>(`${authz}/policy/${usersAllow.id}/scopes`),
    ]);
    const originalScopes = scopes.map((s) => s.name);
    const policyIds = policies.map((p) => p.id);

    const setScopes = (nextScopes: readonly string[]) =>
      fixture.adminApi.expectOk(`${authz}/permission/scope/${usersAllow.id}`, {
        method: "PUT",
        body: JSON.stringify({
          id: usersAllow.id,
          name: usersAllow.name,
          resourceType: usersAllow.resourceType ?? "Users",
          scopes: nextScopes,
          policies: policyIds,
          decisionStrategy: "UNANIMOUS",
        }),
      });

    const baseConn = {
      baseUrl: fixture.baseUrl,
      realm: fixture.realm,
      clientId: fixture.serviceClient.clientId,
    };
    const secrets = { clientSecretEnv: fixture.serviceClient.clientSecret };

    const updatedConnector = createKeycloakConnector({ connection: baseConn, secrets });
    const updatedCheck = await updatedConnector.check();
    expect(updatedCheck.reachable).toBe(true);
    expect(updatedCheck.missingPermissions).toEqual([]);

    await setScopes(["view", "manage", "manage-group-membership"]);
    try {
      const defaultModeConnector = createKeycloakConnector({ connection: baseConn, secrets });
      const defaultCheck = await defaultModeConnector.check();
      expect(defaultCheck).toMatchObject({
        reachable: true,
        error: { code: "system_denied" },
      });
      expect(defaultCheck.missingPermissions.map(String)).toEqual(["users_map_roles"]);

      const explicitRemoveConnector = createKeycloakConnector({
        connection: { ...baseConn, directRoles: { mode: "remove" } },
        secrets,
      });
      const removeCheck = await explicitRemoveConnector.check();
      expect(removeCheck).toMatchObject({
        reachable: true,
        error: { code: "system_denied" },
      });
      expect(removeCheck.missingPermissions.map(String)).toEqual(["users_map_roles"]);

      const ignoreModeConnector = createKeycloakConnector({
        connection: { ...baseConn, directRoles: { mode: "ignore" } },
        secrets,
      });
      const ignoreCheck = await ignoreModeConnector.check();
      expect(ignoreCheck.reachable).toBe(true);
      expect(ignoreCheck.missingPermissions).toEqual([]);
      expect(ignoreCheck.error).toBeUndefined();
    } finally {
      await setScopes(originalScopes);
    }
  });

  async function getUserDirectRoleKeys(userId: string): Promise<string[]> {
    const mappings = await fixture.adminApi.expectOk<RoleMappingsRep>(
      `/users/${encodeURIComponent(userId)}/role-mappings`,
    );
    const keys: string[] = [];
    for (const role of mappings.realmMappings ?? []) {
      keys.push(`realm:${role.name}`);
    }
    for (const [clientKey, entry] of Object.entries(mappings.clientMappings ?? {})) {
      const clientId = entry.client || clientKey;
      for (const role of entry.mappings ?? []) {
        keys.push(`client:${clientId}:${role.name}`);
      }
    }
    return keys.sort();
  }

  async function getSampleAppClient(): Promise<ClientRep> {
    const clients = await fixture.adminApi.expectOk<ClientRep[]>("/clients?clientId=sample-app");
    const client = clients.find((c) => c.clientId === "sample-app");
    if (!client) throw new Error("sample-app client not found");
    return client;
  }

  async function getRealmRole(name: string): Promise<RoleRep> {
    return fixture.adminApi.expectOk<RoleRep>(`/roles/${encodeURIComponent(name)}`);
  }

  async function getClientRole(clientUuid: string, name: string): Promise<RoleRep> {
    return fixture.adminApi.expectOk<RoleRep>(
      `/clients/${encodeURIComponent(clientUuid)}/roles/${encodeURIComponent(name)}`,
    );
  }

  describe("direct role removal on revoke", () => {
    it("removes group membership and direct item roles, returning and logging the removed roles", async () => {
      const group = await createTestGroup(fixture, nextId("direct-revoke-both"));
      const user = await createTestUser(fixture, nextId("direct-revoke-both-user"));
      const sampleApp = await getSampleAppClient();
      const [appViewer, sampleReader] = await Promise.all([
        getRealmRole("app-viewer"),
        getClientRole(sampleApp.id, "sample-reader"),
      ]);

      await fixture.adminApi.expectOk(`/users/${user.id}/groups/${group.id}`, { method: "PUT" });
      await fixture.adminApi.expectOk(`/users/${user.id}/role-mappings/realm`, {
        method: "POST",
        body: JSON.stringify([appViewer]),
      });
      await fixture.adminApi.expectOk(`/users/${user.id}/role-mappings/clients/${sampleApp.id}`, {
        method: "POST",
        body: JSON.stringify([sampleReader]),
      });

      const connector = createKeycloakConnector({
        connection: {
          baseUrl: fixture.baseUrl,
          realm: fixture.realm,
          clientId: fixture.serviceClient.clientId,
        },
        secrets: { clientSecretEnv: fixture.serviceClient.clientSecret },
      });

      const logLines: string[] = [];
      const disposeLogging = await configureLogging({
        component: "test",
        writeLine: (line) => logLines.push(line),
      });
      try {
        const result = await connector.revoke(
          { externalId: user.id, login: user.username },
          {
            object: group.path,
            realmRoles: ["app-viewer"],
            clientRoles: [{ client: "sample-app", role: "sample-reader" }],
          },
        );

        expect(result).toEqual({
          result: "changed",
          details: {
            removedDirectRoles: ["client:sample-app:sample-reader", "realm:app-viewer"],
          },
        });
      } finally {
        await disposeLogging();
      }

      const groupsAfter = await fixture.adminApi.expectOk<GroupRep[]>(`/users/${user.id}/groups`);
      expect(groupsAfter.some((g) => g.id === group.id)).toBe(false);

      const directRolesAfter = await getUserDirectRoleKeys(user.id);
      expect(directRolesAfter).not.toContain("realm:app-viewer");
      expect(directRolesAfter).not.toContain("client:sample-app:sample-reader");

      const records = logLines.map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(
        records.some(
          (record) =>
            record.userId === user.id &&
            Array.isArray(record.removedDirectRoles) &&
            JSON.stringify(record.removedDirectRoles) ===
              JSON.stringify(["client:sample-app:sample-reader", "realm:app-viewer"]),
        ),
      ).toBe(true);
    });

    it("removes direct item roles even without group membership and returns already on repeat", async () => {
      const group = await createTestGroup(fixture, nextId("direct-revoke-only"));
      const user = await createTestUser(fixture, nextId("direct-revoke-only-user"));
      const sampleApp = await getSampleAppClient();
      const [appViewer, sampleReader] = await Promise.all([
        getRealmRole("app-viewer"),
        getClientRole(sampleApp.id, "sample-reader"),
      ]);

      await fixture.adminApi.expectOk(`/users/${user.id}/role-mappings/realm`, {
        method: "POST",
        body: JSON.stringify([appViewer]),
      });
      await fixture.adminApi.expectOk(`/users/${user.id}/role-mappings/clients/${sampleApp.id}`, {
        method: "POST",
        body: JSON.stringify([sampleReader]),
      });

      const connector = createKeycloakConnector({
        connection: {
          baseUrl: fixture.baseUrl,
          realm: fixture.realm,
          clientId: fixture.serviceClient.clientId,
        },
        secrets: { clientSecretEnv: fixture.serviceClient.clientSecret },
      });

      const ref: KeycloakExternalRef = {
        object: group.path,
        realmRoles: ["app-viewer"],
        clientRoles: [{ client: "sample-app", role: "sample-reader" }],
      };

      const first = await connector.revoke({ externalId: user.id, login: user.username }, ref);
      expect(first).toEqual({
        result: "changed",
        details: {
          removedDirectRoles: ["client:sample-app:sample-reader", "realm:app-viewer"],
        },
      });

      const directRolesAfter = await getUserDirectRoleKeys(user.id);
      expect(directRolesAfter).not.toContain("realm:app-viewer");
      expect(directRolesAfter).not.toContain("client:sample-app:sample-reader");

      const repeat = await connector.revoke({ externalId: user.id, login: user.username }, ref);
      expect(repeat).toEqual({ result: "already" });
    });

    it("keeps the realm default role and its composition, directRoles.keep entries, and roles of other items", async () => {
      const group = await createTestGroup(fixture, nextId("direct-revoke-keep"));
      const user = await createTestUser(fixture, nextId("direct-revoke-keep-user"));
      const sampleApp = await getSampleAppClient();
      const realm = await fixture.adminApi.expectOk<RealmRep>("");
      const defaultRole = realm.defaultRole;
      if (!defaultRole?.id || !defaultRole.name) {
        throw new Error("Realm defaultRole not found");
      }

      const defaultCompositesBefore = await fixture.adminApi.expectOk<RoleRep[]>(
        `/roles-by-id/${encodeURIComponent(defaultRole.id)}/composites`,
      );
      const offlineAccess = defaultCompositesBefore.find(
        (role) => !role.clientRole && role.name === "offline_access",
      );
      if (!offlineAccess) {
        throw new Error("offline_access not found inside realm defaultRole composites");
      }

      const [appViewer, appEditor, sampleReader, sampleWriter] = await Promise.all([
        getRealmRole("app-viewer"),
        getRealmRole("app-editor"),
        getClientRole(sampleApp.id, "sample-reader"),
        getClientRole(sampleApp.id, "sample-writer"),
      ]);

      await fixture.adminApi.expectOk(`/users/${user.id}/role-mappings/realm`, {
        method: "POST",
        body: JSON.stringify([appViewer, appEditor, offlineAccess]),
      });
      await fixture.adminApi.expectOk(`/users/${user.id}/role-mappings/clients/${sampleApp.id}`, {
        method: "POST",
        body: JSON.stringify([sampleReader, sampleWriter]),
      });

      const connector = createKeycloakConnector({
        connection: {
          baseUrl: fixture.baseUrl,
          realm: fixture.realm,
          clientId: fixture.serviceClient.clientId,
          directRoles: {
            mode: "remove",
            keep: ["realm:app-editor", "client:sample-app:sample-reader"],
          },
        },
        secrets: { clientSecretEnv: fixture.serviceClient.clientSecret },
      });

      const result = await connector.revoke(
        { externalId: user.id, login: user.username },
        {
          object: group.path,
          realmRoles: ["app-viewer", "app-editor", defaultRole.name, "offline_access"],
          clientRoles: [{ client: "sample-app", role: "sample-reader" }],
        },
      );

      expect(result).toEqual({
        result: "changed",
        details: {
          removedDirectRoles: ["realm:app-viewer"],
        },
      });

      const directRolesAfter = await getUserDirectRoleKeys(user.id);
      expect(directRolesAfter).not.toContain("realm:app-viewer");
      expect(directRolesAfter).toContain(`realm:${defaultRole.name}`);
      expect(directRolesAfter).toContain("realm:offline_access");
      expect(directRolesAfter).toContain("realm:app-editor");
      expect(directRolesAfter).toContain("client:sample-app:sample-reader");
      expect(directRolesAfter).toContain("client:sample-app:sample-writer");

      const defaultCompositesAfter = await fixture.adminApi.expectOk<RoleRep[]>(
        `/roles-by-id/${encodeURIComponent(defaultRole.id)}/composites`,
      );
      expect(defaultCompositesAfter.map((r) => r.id).sort()).toEqual(
        defaultCompositesBefore.map((r) => r.id).sort(),
      );
    });

    it("removes group membership and fails permanently with unmanaged_access when Users:map-roles is missing (403)", async () => {
      const group = await createTestGroup(fixture, nextId("direct-revoke-denied"));
      const user = await createTestUser(fixture, nextId("direct-revoke-denied-user"));
      const appViewer = await getRealmRole("app-viewer");

      await fixture.adminApi.expectOk(`/users/${user.id}/groups/${group.id}`, { method: "PUT" });
      await fixture.adminApi.expectOk(`/users/${user.id}/role-mappings/realm`, {
        method: "POST",
        body: JSON.stringify([appViewer]),
      });

      const clients = await fixture.adminApi.expectOk<ClientRep[]>(
        "/clients?clientId=admin-permissions",
      );
      const apClient = clients.find((c) => c.clientId === "admin-permissions");
      if (!apClient) throw new Error("admin-permissions client not found");
      const authz = `/clients/${apClient.id}/authz/resource-server`;

      const permissions = await fixture.adminApi.expectOk<
        Array<{ id: string; name: string; resourceType?: string }>
      >(`${authz}/permission?name=dopusk-users-allow`);
      const usersAllow = permissions.find((p) => p.name === "dopusk-users-allow");
      if (!usersAllow) throw new Error("dopusk-users-allow permission not found");

      const [policies, scopes] = await Promise.all([
        fixture.adminApi.expectOk<Array<{ id: string; name: string }>>(
          `${authz}/policy/${usersAllow.id}/associatedPolicies`,
        ),
        fixture.adminApi.expectOk<Array<{ name: string }>>(
          `${authz}/policy/${usersAllow.id}/scopes`,
        ),
      ]);
      const originalScopes = scopes.map((s) => s.name);
      const policyIds = policies.map((p) => p.id);

      const setScopes = (nextScopes: readonly string[]) =>
        fixture.adminApi.expectOk(`${authz}/permission/scope/${usersAllow.id}`, {
          method: "PUT",
          body: JSON.stringify({
            id: usersAllow.id,
            name: usersAllow.name,
            resourceType: usersAllow.resourceType ?? "Users",
            scopes: nextScopes,
            policies: policyIds,
            decisionStrategy: "UNANIMOUS",
          }),
        });

      const connector = createKeycloakConnector({
        connection: {
          baseUrl: fixture.baseUrl,
          realm: fixture.realm,
          clientId: fixture.serviceClient.clientId,
        },
        secrets: { clientSecretEnv: fixture.serviceClient.clientSecret },
      });

      await setScopes(["view", "manage", "manage-group-membership"]);
      try {
        await expect(
          connector.revoke(
            { externalId: user.id, login: user.username },
            { object: group.path, realmRoles: ["app-viewer"] },
          ),
        ).rejects.toMatchObject({
          kind: "permanent",
          reason: "unmanaged_access",
        });
      } finally {
        await setScopes(originalScopes);
      }

      const groupsAfter = await fixture.adminApi.expectOk<GroupRep[]>(`/users/${user.id}/groups`);
      expect(groupsAfter.some((g) => g.id === group.id)).toBe(false);

      const directRolesAfter = await getUserDirectRoleKeys(user.id);
      expect(directRolesAfter).toContain("realm:app-viewer");
    });

    it("makes zero user role requests and preserves prior responses when directRoles.mode is ignore", async () => {
      const group = await createTestGroup(fixture, nextId("direct-revoke-ignore"));
      const user = await createTestUser(fixture, nextId("direct-revoke-ignore-user"));
      const sampleApp = await getSampleAppClient();
      const [appViewer, sampleReader] = await Promise.all([
        getRealmRole("app-viewer"),
        getClientRole(sampleApp.id, "sample-reader"),
      ]);

      await fixture.adminApi.expectOk(`/users/${user.id}/groups/${group.id}`, { method: "PUT" });
      await fixture.adminApi.expectOk(`/users/${user.id}/role-mappings/realm`, {
        method: "POST",
        body: JSON.stringify([appViewer]),
      });
      await fixture.adminApi.expectOk(`/users/${user.id}/role-mappings/clients/${sampleApp.id}`, {
        method: "POST",
        body: JSON.stringify([sampleReader]),
      });

      const requestedUrls: string[] = [];
      const connector = createKeycloakConnector(
        {
          connection: {
            baseUrl: fixture.baseUrl,
            realm: fixture.realm,
            clientId: fixture.serviceClient.clientId,
            directRoles: { mode: "ignore" },
          },
          secrets: { clientSecretEnv: fixture.serviceClient.clientSecret },
        },
        {
          fetch: async (input, init) => {
            requestedUrls.push(String(input));
            return fetch(input, init);
          },
        },
      );

      const ref: KeycloakExternalRef = {
        object: group.path,
        realmRoles: ["app-viewer"],
        clientRoles: [{ client: "sample-app", role: "sample-reader" }],
      };

      const first = await connector.revoke({ externalId: user.id, login: user.username }, ref);
      expect(first).toEqual({ result: "changed" });

      const repeat = await connector.revoke({ externalId: user.id, login: user.username }, ref);
      expect(repeat).toEqual({ result: "already" });

      expect(requestedUrls.filter((u) => u.includes("/role-mappings"))).toEqual([]);

      const groupsAfter = await fixture.adminApi.expectOk<GroupRep[]>(`/users/${user.id}/groups`);
      expect(groupsAfter.some((g) => g.id === group.id)).toBe(false);

      const directRolesAfter = await getUserDirectRoleKeys(user.id);
      expect(directRolesAfter).toContain("realm:app-viewer");
      expect(directRolesAfter).toContain("client:sample-app:sample-reader");
    });
  });

  describe("direct role removal on offboarding", () => {
    it("removes every direct role except the realm default role with its composition and directRoles.keep, returning and logging the removed list", async () => {
      const user = await createTestUser(fixture, nextId("direct-offboard-user"));
      const sampleApp = await getSampleAppClient();
      const realm = await fixture.adminApi.expectOk<RealmRep>("");
      const defaultRole = realm.defaultRole;
      if (!defaultRole?.id || !defaultRole.name) {
        throw new Error("Realm defaultRole not found");
      }
      const compositesPath = `/roles-by-id/${encodeURIComponent(defaultRole.id)}/composites`;
      const defaultCompositesBefore = await fixture.adminApi.expectOk<RoleRep[]>(compositesPath);
      const offlineAccess = defaultCompositesBefore.find(
        (role) => !role.clientRole && role.name === "offline_access",
      );
      if (!offlineAccess) {
        throw new Error("offline_access not found inside realm defaultRole composites");
      }

      const [appViewer, appEditor, sampleReader, sampleWriter] = await Promise.all([
        getRealmRole("app-viewer"),
        getRealmRole("app-editor"),
        getClientRole(sampleApp.id, "sample-reader"),
        getClientRole(sampleApp.id, "sample-writer"),
      ]);

      await fixture.adminApi.expectOk(`/users/${user.id}/role-mappings/realm`, {
        method: "POST",
        body: JSON.stringify([appViewer, appEditor, offlineAccess]),
      });
      await fixture.adminApi.expectOk(`/users/${user.id}/role-mappings/clients/${sampleApp.id}`, {
        method: "POST",
        body: JSON.stringify([sampleReader, sampleWriter]),
      });

      const connector = createKeycloakConnector({
        connection: {
          baseUrl: fixture.baseUrl,
          realm: fixture.realm,
          clientId: fixture.serviceClient.clientId,
          directRoles: { keep: ["realm:app-editor", "client:sample-app:sample-reader"] },
        },
        secrets: { clientSecretEnv: fixture.serviceClient.clientSecret },
      });
      const account = { externalId: user.id, login: user.username };

      await expect(connector.disableAccount(account)).resolves.toEqual({ result: "changed" });

      const logLines: string[] = [];
      const disposeLogging = await configureLogging({
        component: "test",
        writeLine: (line) => logLines.push(line),
      });
      try {
        await expect(connector.removeAccountDirectRoles(account)).resolves.toEqual({
          removedDirectRoles: ["client:sample-app:sample-writer", "realm:app-viewer"],
          remainingDirectRoles: [],
          hasRetryableFailure: false,
        });
      } finally {
        await disposeLogging();
      }

      const directRolesAfter = await getUserDirectRoleKeys(user.id);
      expect(directRolesAfter).toContain(`realm:${defaultRole.name}`);
      expect(directRolesAfter).toContain("realm:offline_access");
      expect(directRolesAfter).toContain("realm:app-editor");
      expect(directRolesAfter).toContain("client:sample-app:sample-reader");
      expect(directRolesAfter).not.toContain("realm:app-viewer");
      expect(directRolesAfter).not.toContain("client:sample-app:sample-writer");

      const defaultCompositesAfter = await fixture.adminApi.expectOk<RoleRep[]>(compositesPath);
      expect(defaultCompositesAfter.map((r) => r.id).sort()).toEqual(
        defaultCompositesBefore.map((r) => r.id).sort(),
      );

      const records = logLines.map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(
        records.some(
          (record) =>
            record.userId === user.id &&
            Array.isArray(record.removedDirectRoles) &&
            JSON.stringify(record.removedDirectRoles) ===
              JSON.stringify(["client:sample-app:sample-writer", "realm:app-viewer"]),
        ),
      ).toBe(true);

      // Nothing is left to remove.
      await expect(connector.removeAccountDirectRoles(account)).resolves.toEqual({
        removedDirectRoles: [],
        remainingDirectRoles: [],
        hasRetryableFailure: false,
      });
    });

    it("keeps removing past a role Keycloak refuses and past a failed request, reports both as remaining, and removes the failed one on a repeat", async () => {
      const user = await createTestUser(fixture, nextId("direct-offboard-refused-user"));
      const sampleApp = await getSampleAppClient();
      const [appViewer, appEditor, forbidden, sampleReader] = await Promise.all([
        getRealmRole("app-viewer"),
        getRealmRole("app-editor"),
        getRealmRole("realm-admin-custom"),
        getClientRole(sampleApp.id, "sample-reader"),
      ]);

      await fixture.adminApi.expectOk(`/users/${user.id}/role-mappings/realm`, {
        method: "POST",
        body: JSON.stringify([appViewer, appEditor, forbidden]),
      });
      await fixture.adminApi.expectOk(`/users/${user.id}/role-mappings/clients/${sampleApp.id}`, {
        method: "POST",
        body: JSON.stringify([sampleReader]),
      });

      // realm-admin-custom is denied to the service client by the fixture permissions; the injected
      // 503 stands for a transient failure of one request.
      let failAppEditorOnce = true;
      const connector = createKeycloakConnector(
        {
          connection: {
            baseUrl: fixture.baseUrl,
            realm: fixture.realm,
            clientId: fixture.serviceClient.clientId,
          },
          secrets: { clientSecretEnv: fixture.serviceClient.clientSecret },
        },
        {
          fetch: async (input, init) => {
            if (
              failAppEditorOnce &&
              init?.method === "DELETE" &&
              String(init.body).includes(appEditor.id)
            ) {
              failAppEditorOnce = false;
              return new Response("Unavailable", { status: 503 });
            }
            return fetch(input, init);
          },
        },
      );
      const account = { externalId: user.id, login: user.username };

      await expect(connector.removeAccountDirectRoles(account)).resolves.toEqual({
        removedDirectRoles: ["client:sample-app:sample-reader", "realm:app-viewer"],
        remainingDirectRoles: [
          { role: "realm:app-editor", reason: "system_unavailable" },
          { role: "realm:realm-admin-custom", reason: "system_denied" },
        ],
        hasRetryableFailure: true,
      });
      const directRolesAfter = await getUserDirectRoleKeys(user.id);
      expect(directRolesAfter).not.toContain("realm:app-viewer");
      expect(directRolesAfter).not.toContain("client:sample-app:sample-reader");
      expect(directRolesAfter).toContain("realm:app-editor");
      expect(directRolesAfter).toContain("realm:realm-admin-custom");

      await expect(connector.removeAccountDirectRoles(account)).resolves.toEqual({
        removedDirectRoles: ["realm:app-editor"],
        remainingDirectRoles: [{ role: "realm:realm-admin-custom", reason: "system_denied" }],
        hasRetryableFailure: false,
      });
      const directRolesAtEnd = await getUserDirectRoleKeys(user.id);
      expect(directRolesAtEnd).not.toContain("realm:app-editor");
      expect(directRolesAtEnd).toContain("realm:realm-admin-custom");
    });

    it("makes no request and leaves every direct role untouched when directRoles.mode is ignore", async () => {
      const user = await createTestUser(fixture, nextId("direct-offboard-ignore-user"));
      const sampleApp = await getSampleAppClient();
      const [appViewer, sampleReader] = await Promise.all([
        getRealmRole("app-viewer"),
        getClientRole(sampleApp.id, "sample-reader"),
      ]);

      await fixture.adminApi.expectOk(`/users/${user.id}/role-mappings/realm`, {
        method: "POST",
        body: JSON.stringify([appViewer]),
      });
      await fixture.adminApi.expectOk(`/users/${user.id}/role-mappings/clients/${sampleApp.id}`, {
        method: "POST",
        body: JSON.stringify([sampleReader]),
      });

      const requestedUrls: string[] = [];
      const connector = createKeycloakConnector(
        {
          connection: {
            baseUrl: fixture.baseUrl,
            realm: fixture.realm,
            clientId: fixture.serviceClient.clientId,
            directRoles: { mode: "ignore" },
          },
          secrets: { clientSecretEnv: fixture.serviceClient.clientSecret },
        },
        {
          fetch: async (input, init) => {
            requestedUrls.push(String(input));
            return fetch(input, init);
          },
        },
      );

      await expect(
        connector.removeAccountDirectRoles({ externalId: user.id, login: user.username }),
      ).resolves.toEqual({
        removedDirectRoles: [],
        remainingDirectRoles: [],
        hasRetryableFailure: false,
      });

      expect(requestedUrls).toEqual([]);

      const directRolesAfter = await getUserDirectRoleKeys(user.id);
      expect(directRolesAfter).toContain("realm:app-viewer");
      expect(directRolesAfter).toContain("client:sample-app:sample-reader");
    });
  });

  describe("snapshot direct roles (PR-19a)", () => {
    it("reads direct realm, client, and composite roles, excludes default-roles-<realm> and client service accounts, and skips role holder queries under ignore", async () => {
      const realmRep = await fixture.adminApi.expectOk<RealmRep>("");
      const defaultRole = realmRep.defaultRole;
      if (!defaultRole) {
        throw new Error("Realm defaultRole not found");
      }

      const [sampleApp] = await fixture.adminApi.expectOk<ClientRep[]>(
        "/clients?clientId=sample-app",
      );
      if (!sampleApp) {
        throw new Error("sample-app client not found");
      }
      const [appViewer, appEditor, sampleReader, sampleWriter] = await Promise.all([
        fixture.adminApi.expectOk<RoleRep>("/roles/app-viewer"),
        fixture.adminApi.expectOk<RoleRep>("/roles/app-editor"),
        fixture.adminApi.expectOk<RoleRep>(`/clients/${sampleApp.id}/roles/sample-reader`),
        fixture.adminApi.expectOk<RoleRep>(`/clients/${sampleApp.id}/roles/sample-writer`),
      ]);

      // Create a nested composite role containing a realm role and a client role.
      const innerCompName = nextId("snap-inner-comp");
      const outerCompName = nextId("snap-outer-comp");
      await fixture.adminApi.expectOk("/roles", {
        method: "POST",
        body: JSON.stringify({ name: innerCompName }),
      });
      const innerComp = await fixture.adminApi.expectOk<RoleRep>(
        `/roles/${encodeURIComponent(innerCompName)}`,
      );
      await fixture.adminApi.expectOk(`/roles-by-id/${innerComp.id}/composites`, {
        method: "POST",
        body: JSON.stringify([appEditor, sampleWriter]),
      });

      await fixture.adminApi.expectOk("/roles", {
        method: "POST",
        body: JSON.stringify({ name: outerCompName }),
      });
      const outerComp = await fixture.adminApi.expectOk<RoleRep>(
        `/roles/${encodeURIComponent(outerCompName)}`,
      );
      await fixture.adminApi.expectOk(`/roles-by-id/${outerComp.id}/composites`, {
        method: "POST",
        body: JSON.stringify([innerComp]),
      });

      // Create a client with a service account holding a direct role; it must not enter accounts.
      const extraSvcClientId = nextId("snap-svc-client");
      await fixture.adminApi.expectOk("/clients", {
        method: "POST",
        body: JSON.stringify({
          clientId: extraSvcClientId,
          enabled: true,
          serviceAccountsEnabled: true,
          publicClient: false,
        }),
      });
      const [extraSvcClient] = await fixture.adminApi.expectOk<ClientRep[]>(
        `/clients?clientId=${encodeURIComponent(extraSvcClientId)}`,
      );
      if (!extraSvcClient) {
        throw new Error("Failed to create extra service account client");
      }
      const extraSvcUser = await fixture.adminApi.expectOk<UserRep>(
        `/clients/${encodeURIComponent(extraSvcClient.id)}/service-account-user`,
      );
      await fixture.adminApi.expectOk(`/users/${extraSvcUser.id}/role-mappings/realm`, {
        method: "POST",
        body: JSON.stringify([appViewer]),
      });

      const directUser = await createTestUser(fixture, nextId("snap-direct-user"));
      const plainUser = await createTestUser(fixture, nextId("snap-plain-user"));
      await fixture.adminApi.expectOk(`/users/${directUser.id}/role-mappings/realm`, {
        method: "POST",
        body: JSON.stringify([appViewer, outerComp]),
      });
      await fixture.adminApi.expectOk(
        `/users/${directUser.id}/role-mappings/clients/${sampleApp.id}`,
        {
          method: "POST",
          body: JSON.stringify([sampleReader]),
        },
      );

      const requestedUrls: string[] = [];
      const connector = createKeycloakConnector(
        {
          connection: {
            baseUrl: fixture.baseUrl,
            realm: fixture.realm,
            clientId: fixture.serviceClient.clientId,
          },
          secrets: { clientSecretEnv: fixture.serviceClient.clientSecret },
        },
        {
          fetch: async (input, init) => {
            requestedUrls.push(String(input));
            return fetch(input, init);
          },
        },
      );

      const objects = await connector.listObjects();

      const defaultRoleObj = objects.find(
        (obj) => obj.kind === "role" && obj.externalId === `realm:${defaultRole.name}`,
      );
      expect(defaultRoleObj?.attrs).toMatchObject({
        isDefaultRole: true,
        composite: true,
      });
      expect(defaultRoleObj?.attrs.compositeRoles).toEqual(
        expect.arrayContaining(["realm:offline_access"]),
      );
      // The default role's own holders endpoint must not be queried.
      expect(
        requestedUrls.some((url) =>
          url.includes(`/roles/${encodeURIComponent(defaultRole.name)}/users`),
        ),
      ).toBe(false);

      const outerRoleObj = objects.find(
        (obj) => obj.kind === "role" && obj.externalId === `realm:${outerCompName}`,
      );
      expect(outerRoleObj?.attrs).toMatchObject({
        composite: true,
        compositeRoles: [
          "client:sample-app:sample-writer",
          "realm:app-editor",
          `realm:${innerCompName}`,
        ],
      });

      const directAccountObj = objects.find(
        (obj) => obj.kind === "account" && obj.externalId === directUser.id,
      );
      expect(directAccountObj?.attrs.directRoles).toEqual(
        ["client:sample-app:sample-reader", "realm:app-viewer", `realm:${outerCompName}`].sort(),
      );

      const plainAccountObj = objects.find(
        (obj) => obj.kind === "account" && obj.externalId === plainUser.id,
      );
      expect(plainAccountObj?.attrs.directRoles).toBeUndefined();

      expect(
        objects.some((obj) => obj.kind === "account" && obj.externalId === extraSvcUser.id),
      ).toBe(false);

      // directRoles.mode = "ignore" must make zero user role-holder requests.
      const ignoredUrls: string[] = [];
      const ignoredConnector = createKeycloakConnector(
        {
          connection: {
            baseUrl: fixture.baseUrl,
            realm: fixture.realm,
            clientId: fixture.serviceClient.clientId,
            directRoles: { mode: "ignore" },
          },
          secrets: { clientSecretEnv: fixture.serviceClient.clientSecret },
        },
        {
          fetch: async (input, init) => {
            ignoredUrls.push(String(input));
            return fetch(input, init);
          },
        },
      );
      const ignoredObjects = await ignoredConnector.listObjects();
      expect(ignoredUrls.some((url) => url.includes("/users?"))).toBe(true);
      expect(ignoredUrls.some((url) => /\/roles\/.*\/users/.test(url))).toBe(false);
      const ignoredDirectAccount = ignoredObjects.find(
        (obj) => obj.kind === "account" && obj.externalId === directUser.id,
      );
      expect(ignoredDirectAccount?.attrs.directRoles).toBeUndefined();
    });
  });

  describe("targeted direct role removal (PR-20)", () => {
    it("removes only targeted direct catalog and composite roles while preserving unrelated roles, default role, and directRoles.keep, then returns already on repeat", async () => {
      const realmRep = await fixture.adminApi.expectOk<RealmRep>("");
      const defaultRole = realmRep.defaultRole;
      if (!defaultRole?.id || !defaultRole.name) {
        throw new Error("Realm defaultRole not found");
      }

      const user = await createTestUser(fixture, nextId("targeted-direct-user"));
      const sampleApp = await getSampleAppClient();
      const [appViewer, appEditor, sampleReader, sampleWriter] = await Promise.all([
        getRealmRole("app-viewer"),
        getRealmRole("app-editor"),
        getClientRole(sampleApp.id, "sample-reader"),
        getClientRole(sampleApp.id, "sample-writer"),
      ]);

      const compName = nextId("targeted-comp");
      await fixture.adminApi.expectOk("/roles", {
        method: "POST",
        body: JSON.stringify({ name: compName }),
      });
      const compRole = await getRealmRole(compName);
      await fixture.adminApi.expectOk(`/roles-by-id/${compRole.id}/composites`, {
        method: "POST",
        body: JSON.stringify([sampleWriter]),
      });

      await fixture.adminApi.expectOk(`/users/${user.id}/role-mappings/realm`, {
        method: "POST",
        body: JSON.stringify([appViewer, appEditor, compRole]),
      });
      await fixture.adminApi.expectOk(`/users/${user.id}/role-mappings/clients/${sampleApp.id}`, {
        method: "POST",
        body: JSON.stringify([sampleReader]),
      });

      const connector = createKeycloakConnector({
        connection: {
          baseUrl: fixture.baseUrl,
          realm: fixture.realm,
          clientId: fixture.serviceClient.clientId,
          directRoles: { keep: ["client:sample-app:sample-reader"] },
        },
        secrets: { clientSecretEnv: fixture.serviceClient.clientSecret },
      });
      const account = { externalId: user.id, login: user.username };

      const targetKeys = [
        "realm:app-viewer",
        `realm:${compName}`,
        "client:sample-app:sample-reader",
        `realm:${defaultRole.name}`,
      ];

      await expect(connector.removeDirectRoles(account, targetKeys)).resolves.toEqual({
        result: "changed",
        removedDirectRoles: ["realm:app-viewer", `realm:${compName}`].sort(),
        remainingDirectRoles: [],
        hasRetryableFailure: false,
      });

      const rolesAfter = await getUserDirectRoleKeys(user.id);
      expect(rolesAfter).toContain(`realm:${defaultRole.name}`);
      expect(rolesAfter).toContain("realm:app-editor");
      expect(rolesAfter).toContain("client:sample-app:sample-reader");
      expect(rolesAfter).not.toContain("realm:app-viewer");
      expect(rolesAfter).not.toContain(`realm:${compName}`);

      // Idempotent repeat returns already.
      await expect(connector.removeDirectRoles(account, targetKeys)).resolves.toEqual({
        result: "already",
        removedDirectRoles: [],
        remainingDirectRoles: [],
        hasRetryableFailure: false,
      });
    });
  });

  describe("federation NameID attribute", () => {
    const attrName = "federationNameId";
    const declaredAttr = "costCenter";
    const byHand = "set the federation NameID attribute by hand";

    let originalProfile: UserProfileConfig;
    let originalBreakGlass: UserRep;
    let connector: KeycloakConnector;
    let userPuts: number;
    let putFailure: "none" | "status" | "network" | "forbidden";

    const readUser = (id: string) => fixture.adminApi.expectOk<UserRep>(`/users/${id}`);

    const findUser = async (username: string) => {
      const [user] = await fixture.adminApi.expectOk<UserRep[]>(
        `/users?username=${username}&exact=true`,
      );
      if (!user) throw new Error(`${username} not found`);
      return user;
    };

    beforeAll(async () => {
      originalProfile = await fixture.adminApi.expectOk<UserProfileConfig>("/users/profile");
      await fixture.adminApi.expectOk("/users/profile", {
        method: "PUT",
        body: JSON.stringify({
          ...originalProfile,
          // Under this policy a write that leaves an undeclared attribute out deletes it.
          unmanagedAttributePolicy: "ADMIN_EDIT",
          attributes: [
            ...(originalProfile.attributes ?? []),
            ...[attrName, declaredAttr].map((name) => ({
              name,
              displayName: name,
              permissions: { view: ["admin"], edit: ["admin"] },
              // Two values can only be left in the NameID attribute when it takes them.
              multivalued: name === attrName,
            })),
          ],
        }),
      });
      originalBreakGlass = await readUser((await findUser("break-glass")).id);

      userPuts = 0;
      putFailure = "none";
      connector = createKeycloakConnector(
        {
          connection: {
            baseUrl: fixture.baseUrl,
            realm: fixture.realm,
            clientId: fixture.serviceClient.clientId,
            protectedAccounts: ["break-glass"],
            personAttributes: { federationNameId: attrName },
          },
          secrets: { clientSecretEnv: fixture.serviceClient.clientSecret },
        },
        {
          fetch: async (input, init) => {
            if (init?.method === "PUT" && /\/users\/[^/?]+$/.test(String(input))) {
              userPuts += 1;
              if (putFailure === "status") {
                return new Response("Injected write failure", { status: 503 });
              }
              if (putFailure === "network") {
                throw new Error("Injected network failure");
              }
              if (putFailure === "forbidden") {
                return new Response("Injected refusal", { status: 403 });
              }
            }
            return fetch(input, init);
          },
        },
      );
    });

    afterAll(async () => {
      if (originalBreakGlass) {
        await fixture.adminApi.expectOk(`/users/${originalBreakGlass.id}`, {
          method: "PUT",
          body: JSON.stringify(originalBreakGlass),
        });
      }
      if (originalProfile) {
        await fixture.adminApi.expectOk("/users/profile", {
          method: "PUT",
          body: JSON.stringify(originalProfile),
        });
      }
    });

    it("writes the user ID into the attribute once and keeps every other attribute and field", async () => {
      const user = await createTestUser(fixture, nextId("nameid-user"), {
        attributes: {
          [declaredAttr]: ["CC-42"],
          employeeNumber: ["117"],
          desk: ["B-4"],
          languages: ["de", "en"],
        },
      });
      const before = await readUser(user.id);
      expect(before.attributes).toEqual({
        [declaredAttr]: ["CC-42"],
        employeeNumber: ["117"],
        desk: ["B-4"],
        languages: ["de", "en"],
      });

      // A failed or refused write leaves the account as it was.
      for (const failure of ["status", "network", "forbidden"] as const) {
        putFailure = failure;
        await expect(
          connector.ensureFederationNameId({ externalId: user.id }),
        ).rejects.toMatchObject(
          failure === "forbidden"
            ? { kind: "permanent", reason: "system_denied" }
            : { kind: "retryable", reason: "system_unavailable" },
        );
        expect(await readUser(user.id)).toEqual(before);
      }
      putFailure = "none";

      await expect(connector.ensureFederationNameId({ externalId: user.id })).resolves.toEqual({
        result: "changed",
      });
      expect(await readUser(user.id)).toEqual({
        ...before,
        attributes: { ...before.attributes, [attrName]: [user.id] },
      });

      await expect(connector.ensureFederationNameId({ externalId: user.id })).resolves.toEqual({
        result: "already",
      });
      // Three writes that did not take and one that did; the repeated call wrote nothing.
      expect(userPuts).toBe(4);

      // Another ID next to the right one is replaced by the user ID alone.
      const written = await readUser(user.id);
      await fixture.adminApi.expectOk(`/users/${user.id}`, {
        method: "PUT",
        body: JSON.stringify({
          ...written,
          attributes: { ...written.attributes, [attrName]: [user.id, "someone-else"] },
        }),
      });
      expect((await readUser(user.id)).attributes?.[attrName]).toHaveLength(2);
      await expect(connector.ensureFederationNameId({ externalId: user.id })).resolves.toEqual({
        result: "changed",
      });
      expect(await readUser(user.id)).toEqual(written);
    });

    it("refuses a protected account until an administrator sets the attribute", async () => {
      const breakGlass = originalBreakGlass;
      const putsBefore = userPuts;

      await expect(
        connector.ensureFederationNameId({ externalId: breakGlass.id }),
      ).rejects.toMatchObject({
        kind: "permanent",
        reason: "protected_account",
        message: expect.stringContaining(byHand),
      });

      // The service account is protected by its realm-management role.
      const [serviceClient] = await fixture.adminApi.expectOk<ClientRep[]>(
        `/clients?clientId=${encodeURIComponent(fixture.serviceClient.clientId)}`,
      );
      if (!serviceClient) throw new Error("Service client not found");
      const serviceAccount = await fixture.adminApi.expectOk<UserRep>(
        `/clients/${serviceClient.id}/service-account-user`,
      );
      await expect(
        connector.ensureFederationNameId({ externalId: serviceAccount.id }),
      ).rejects.toMatchObject({ kind: "permanent", reason: "protected_account" });

      // Keycloak itself denies this administrator, who is in no list and holds no role.
      const dopuskAdmin = await readUser((await findUser("dopusk-admin")).id);
      await expect(
        connector.ensureFederationNameId({ externalId: dopuskAdmin.id }),
      ).rejects.toMatchObject({
        kind: "permanent",
        reason: "protected_account",
        message: expect.stringContaining(byHand),
      });
      expect(userPuts).toBe(putsBefore);
      expect(await readUser(breakGlass.id)).toEqual(breakGlass);
      expect(await readUser(dopuskAdmin.id)).toEqual(dopuskAdmin);

      // Once an administrator set the attribute by hand, dopusk accepts the account and writes nothing.
      await fixture.adminApi.expectOk(`/users/${breakGlass.id}`, {
        method: "PUT",
        body: JSON.stringify({
          ...breakGlass,
          attributes: { ...breakGlass.attributes, [attrName]: [breakGlass.id] },
        }),
      });
      await expect(
        connector.ensureFederationNameId({ externalId: breakGlass.id }),
      ).resolves.toEqual({
        result: "already",
      });
      expect(userPuts).toBe(putsBefore);
    });

    it("fails permanently for a missing account and a missing attribute name", async () => {
      const dopuskAdmin = await readUser((await findUser("dopusk-admin")).id);

      await expect(
        connector.ensureFederationNameId({ externalId: "00000000-0000-0000-0000-000000000000" }),
      ).rejects.toMatchObject({ kind: "permanent", reason: "account_missing" });

      const unconfigured = createKeycloakConnector({
        connection: {
          baseUrl: fixture.baseUrl,
          realm: fixture.realm,
          clientId: fixture.serviceClient.clientId,
        },
        secrets: { clientSecretEnv: fixture.serviceClient.clientSecret },
      });
      await expect(
        unconfigured.ensureFederationNameId({ externalId: dopuskAdmin.id }),
      ).rejects.toMatchObject({
        kind: "permanent",
        reason: "unknown",
        message: expect.stringContaining("personAttributes.federationNameId"),
      });
    });
  });

  describe("federation NameID attribute the realm user profile does not declare", () => {
    it("fails permanently when Keycloak accepts the write and stores nothing", async () => {
      // The fixture realm leaves undeclared attributes out, so Keycloak drops the value.
      const user = await createTestUser(fixture, nextId("undeclared-nameid-user"));
      const connector = createKeycloakConnector({
        connection: {
          baseUrl: fixture.baseUrl,
          realm: fixture.realm,
          clientId: fixture.serviceClient.clientId,
          personAttributes: { federationNameId: "undeclaredNameId" },
        },
        secrets: { clientSecretEnv: fixture.serviceClient.clientSecret },
      });

      await expect(connector.ensureFederationNameId({ externalId: user.id })).rejects.toMatchObject(
        {
          kind: "permanent",
          reason: "unknown",
          message: expect.stringContaining("declare it in the realm user profile"),
        },
      );
      expect(
        (await fixture.adminApi.expectOk<UserRep>(`/users/${user.id}`)).attributes,
      ).toBeUndefined();
    });
  });
  it("grants and revokes membership in a top-level group whose name contains a slash", async () => {
    const user = await createTestUser(fixture, nextId("slash-group-user"));
    const group = await createTestGroup(fixture, "CI/CD");
    expect(group.path).toBe("/CI/CD");
    const connector = createKeycloakConnector({
      connection: {
        baseUrl: fixture.baseUrl,
        realm: fixture.realm,
        clientId: fixture.serviceClient.clientId,
      },
      secrets: { clientSecretEnv: fixture.serviceClient.clientSecret },
    });
    const account = { externalId: user.id, login: user.username };
    const ref: KeycloakExternalRef = { object: "/CI/CD" };

    await expect(connector.grant(account, ref)).resolves.toEqual({ result: "changed" });
    const afterGrant = await fixture.adminApi.expectOk<GroupRep[]>(`/users/${user.id}/groups`);
    expect(afterGrant.some((membership) => membership.id === group.id)).toBe(true);
    await expect(connector.grant(account, ref)).resolves.toEqual({ result: "already" });
    await expect(connector.revoke(account, ref)).resolves.toEqual({ result: "changed" });
    const afterRevoke = await fixture.adminApi.expectOk<GroupRep[]>(`/users/${user.id}/groups`);
    expect(afterRevoke.some((membership) => membership.id === group.id)).toBe(false);
    await expect(connector.revoke(account, ref)).resolves.toEqual({ result: "already" });
  });

  it("denies membership changes under a privileged parent found by parentId despite a slash name", async () => {
    const user = await createTestUser(fixture, nextId("slash-parent-user"));
    const parent = await createTestGroup(fixture, "Ops/Priv");
    const forbiddenRole = await getRealmRole("realm-admin-custom");
    await fixture.adminApi.expectOk(`/groups/${parent.id}/role-mappings/realm`, {
      method: "POST",
      body: JSON.stringify([forbiddenRole]),
    });
    await fixture.adminApi.expectOk(`/groups/${parent.id}/children`, {
      method: "POST",
      body: JSON.stringify({ name: "child" }),
    });
    const childPath = `${parent.path}/child`;
    const child = await fixture.adminApi.expectOk<GroupRep>(
      `/group-by-path/${childPath.slice(1).split("/").map(encodeURIComponent).join("/")}`,
    );
    expect(child.path).toBe(childPath);
    const connector = createKeycloakConnector({
      connection: {
        baseUrl: fixture.baseUrl,
        realm: fixture.realm,
        clientId: fixture.serviceClient.clientId,
        forbiddenRoles: { realm: ["realm-admin-custom"] },
      },
      secrets: { clientSecretEnv: fixture.serviceClient.clientSecret },
    });
    const account = { externalId: user.id, login: user.username };
    const ref: KeycloakExternalRef = { object: child.path };

    await expect(connector.grant(account, ref)).rejects.toMatchObject({
      kind: "permanent",
      reason: "system_denied",
    });
    const afterGrant = await fixture.adminApi.expectOk<GroupRep[]>(`/users/${user.id}/groups`);
    expect(afterGrant.some((membership) => membership.id === child.id)).toBe(false);

    await fixture.adminApi.expectOk(`/users/${user.id}/groups/${child.id}`, { method: "PUT" });
    await expect(connector.revoke(account, ref)).rejects.toMatchObject({
      kind: "permanent",
      reason: "system_denied",
    });
    const afterRevoke = await fixture.adminApi.expectOk<GroupRep[]>(`/users/${user.id}/groups`);
    expect(afterRevoke.some((membership) => membership.id === child.id)).toBe(true);
  });
});
