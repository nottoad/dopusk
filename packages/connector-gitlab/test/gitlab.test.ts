import { afterEach, describe, expect, it } from "bun:test";
import {
  ConnectorError,
  ConnectorValidationError,
  validateExternalRef,
} from "@dopusk/connector-kit";
import {
  createGitLabConnector,
  GITLAB_CONNECTOR_SCHEMA,
  GitLabRetryableError,
  GitLabSecretRejectedError,
  gitlabConnectionSchema,
} from "../src/index";
import { createGitLabStub, type GitLabStub } from "../testing/index";

const activeStubs: GitLabStub[] = [];

afterEach(() => {
  while (activeStubs.length > 0) {
    activeStubs.pop()?.stop();
  }
});

function makeStub(options: Parameters<typeof createGitLabStub>[0] = {}): GitLabStub {
  const stub = createGitLabStub(options);
  activeStubs.push(stub);
  return stub;
}

describe("GitLab connector schema", () => {
  it("normalizes the connection base URL while preserving its path prefix", () => {
    const connection = gitlabConnectionSchema.parse({
      baseUrl: "https://git.example.test/gitlab///",
    });

    expect(connection.baseUrl).toBe("https://git.example.test/gitlab");
  });

  it("validates group and project external_ref values and rejects invalid ones with field paths", () => {
    const schemas = { gitlab: GITLAB_CONNECTOR_SCHEMA };

    expect(
      validateExternalRef(schemas, "gitlab", {
        object: "group:platform/core",
        level: "developer",
      }),
    ).toEqual({
      object: "group:platform/core",
      level: "developer",
    });

    expect(
      validateExternalRef(schemas, "gitlab", {
        object: "project:platform/api",
        level: "maintainer",
        maxLevel: "owner",
      }),
    ).toEqual({
      object: "project:platform/api",
      level: "maintainer",
      maxLevel: "owner",
    });

    const levels = ["guest", "reporter", "developer", "maintainer", "owner"];
    expect(GITLAB_CONNECTOR_SCHEMA.levels?.("group:platform/core")).toEqual(levels);
    expect(GITLAB_CONNECTOR_SCHEMA.levels?.("project:platform/api")).toEqual(levels);
    expect(GITLAB_CONNECTOR_SCHEMA.levels?.("/platform/core")).toBeNull();

    for (const invalid of [
      { level: "developer" },
      { object: "group:platform/core", accessLevel: "developer" },
      { object: "platform/core", level: "developer" },
      { object: "group:/platform/core", level: "developer" },
      { object: "group:platform//core", level: "developer" },
      { object: "group:platform/core", level: "superadmin" },
      { object: "group:platform/core", level: "developer", maxLevel: "superadmin" },
      { object: "group:platform/core", level: "maintainer", maxLevel: "reporter" },
    ]) {
      expect(() => validateExternalRef(schemas, "gitlab", invalid)).toThrow(
        ConnectorValidationError,
      );
    }
  });
});

describe("GitLab connector", () => {
  it("grants with expires_at = expiry day + 1, updates on re-grant with new expiry or level, and supports projects", async () => {
    const stub = makeStub();
    const connector = createGitLabConnector({
      connection: { baseUrl: stub.url },
      secrets: { tokenEnv: stub.state.token },
    });

    const groupRef = { object: "group:platform/core", level: "developer" as const };
    const alice = { externalId: "101", login: "alice" };

    // Year-end boundary: 2026-12-31 -> 2027-01-01
    const firstGrant = await connector.grant(alice, groupRef, {
      expiresAt: new Date("2026-12-31T23:00:00.000Z"),
    });
    expect(firstGrant).toMatchObject({ result: "changed" });
    expect(stub.state.groupMembers.get("platform/core")?.get(101)).toEqual({
      userId: 101,
      level: 30,
      expiresAt: "2027-01-01",
    });

    // Same level & expiry -> already
    const repeatGrant = await connector.grant(alice, groupRef, {
      expiresAt: new Date("2026-12-31T10:00:00.000Z"),
    });
    expect(repeatGrant).toEqual({ result: "already" });

    // Extension with new expiry -> updates member via PUT
    const extended = await connector.grant(alice, groupRef, {
      expiresAt: new Date("2027-02-15T00:00:00.000Z"),
    });
    expect(extended).toMatchObject({ result: "changed" });
    expect(stub.state.groupMembers.get("platform/core")?.get(101)?.expiresAt).toBe("2027-02-16");

    // Same expiry, different access level -> updates member via PUT
    const levelOnlyChange = await connector.grant(alice, groupRef, {
      expiresAt: new Date("2027-02-15T00:00:00.000Z"),
      level: "reporter",
    });
    expect(levelOnlyChange).toMatchObject({ result: "changed", details: { level: "reporter" } });
    expect(stub.state.groupMembers.get("platform/core")?.get(101)).toEqual({
      userId: 101,
      level: 20,
      expiresAt: "2027-02-16",
    });

    // Access level upgrade + perpetual (clears expires_at)
    const promoted = await connector.grant(alice, {
      object: "group:platform/core",
      level: "maintainer",
    });
    expect(promoted).toMatchObject({ result: "changed" });
    expect(stub.state.groupMembers.get("platform/core")?.get(101)).toEqual({
      userId: 101,
      level: 40,
      expiresAt: null,
    });

    // Project grant & revoke
    const projectRef = { object: "project:platform/api", level: "reporter" as const };
    expect(await connector.grant(alice, projectRef)).toMatchObject({ result: "changed" });
    const projectMembers = await connector.listMembers("project:platform/api");
    expect(projectMembers).toEqual([
      {
        account: { externalId: "101", login: "alice" },
        attrs: { level: "reporter", accessLevelCode: 20 },
      },
    ]);
    expect(await connector.revoke(alice, projectRef)).toEqual({ result: "changed" });
    expect(await connector.revoke(alice, projectRef)).toEqual({ result: "already" });
  });

  it("excludes inherited members in listMembers and includes direct member access level", async () => {
    const stub = makeStub({
      groupMembers: {
        "platform/core": [{ userId: 102, level: 30, expiresAt: "2027-03-01" }],
      },
      inheritedGroupMembers: {
        "platform/core": [{ userId: 103, level: 50, expiresAt: null }],
      },
    });
    const connector = createGitLabConnector({
      connection: { baseUrl: stub.url },
      secrets: { tokenEnv: stub.state.token },
    });

    const members = await connector.listMembers("group:platform/core");
    expect(members).toEqual([
      {
        account: { externalId: "102", login: "bob" },
        attrs: { level: "developer", accessLevelCode: 30, expiresAt: "2027-03-01" },
      },
    ]);
    expect(members.map((m) => m.account.externalId)).not.toContain("103");
  });

  it("returns identity data and marks non-human accounts in listObjects", async () => {
    const stub = makeStub();
    stub.state.users.set(105, {
      id: 105,
      username: "automation-bot",
      name: "Automation Bot",
      email: null,
      state: "active",
      identities: [],
      bot: true,
    });
    const connector = createGitLabConnector({
      connection: { baseUrl: stub.url, oidcProvider: "openid_connect" },
      secrets: { tokenEnv: stub.state.token },
    });

    const objects = await connector.listObjects();
    const aliceObj = objects.find((obj) => obj.kind === "account" && obj.externalId === "101");
    expect(aliceObj).toEqual({
      kind: "account",
      externalId: "101",
      name: "alice",
      attrs: {
        login: "alice",
        fullName: "Alice Example",
        email: "alice@example.com",
        state: "active",
        enabled: true,
        identities: [{ provider: "openid_connect", extern_uid: "kc-sub-alice" }],
        externUid: "kc-sub-alice",
      },
    });
    expect(objects.find((obj) => obj.kind === "account" && obj.externalId === "105")).toMatchObject(
      {
        attrs: { bot: true },
      },
    );
  });

  it("checks version, token expiry, api scope, and admin_mode probe", async () => {
    const okStub = makeStub({
      version: "17.6.1-ee",
      tokenExpiresAt: "2027-08-15",
      adminModeEnabled: true,
      tokenScopes: ["api", "admin_mode"],
    });
    const okConnector = createGitLabConnector({
      connection: { baseUrl: okStub.url },
      secrets: { tokenEnv: okStub.state.token },
    });
    const okCheck = await okConnector.check();
    expect(okCheck.reachable).toBe(true);
    expect(okCheck.version).toBe("17.6.1-ee");
    expect(okCheck.missingPermissions).toEqual([]);
    expect(okCheck.credentialExpiresAt?.toISOString()).toBe("2027-08-15T00:00:00.000Z");

    // Missing admin_mode when Admin Mode is enabled
    const noAdminModeStub = makeStub({
      adminModeEnabled: true,
      tokenScopes: ["api"],
    });
    const noAdminModeConnector = createGitLabConnector({
      connection: { baseUrl: noAdminModeStub.url },
      secrets: { tokenEnv: noAdminModeStub.state.token },
    });
    const noAdminModeCheck = await noAdminModeConnector.check();
    expect(noAdminModeCheck.reachable).toBe(true);
    expect(noAdminModeCheck.missingPermissions).toContain("admin_mode");

    // Missing api scope
    const readOnlyStub = makeStub({
      tokenScopes: ["read_api"],
    });
    const readOnlyConnector = createGitLabConnector({
      connection: { baseUrl: readOnlyStub.url },
      secrets: { tokenEnv: readOnlyStub.state.token },
    });
    const readOnlyCheck = await readOnlyConnector.check();
    expect(readOnlyCheck.missingPermissions).toContain("api");
  });

  it("handles 429 with Retry-After (seconds and HTTP-date) as retryable with delay >= specified", async () => {
    const stub = makeStub();
    const fixedNow = Date.UTC(2026, 10, 29, 12, 0, 0);
    const connector = createGitLabConnector(
      {
        connection: { baseUrl: stub.url },
        secrets: { tokenEnv: stub.state.token },
      },
      { now: () => fixedNow },
    );

    stub.queueFault({
      status: 429,
      headers: { "retry-after": "45" },
      body: { message: "Retry later" },
    });

    let errSeconds: unknown;
    try {
      await connector.listMembers("group:platform/core");
    } catch (error) {
      errSeconds = error;
    }
    expect(errSeconds).toBeInstanceOf(ConnectorError);
    expect(errSeconds).toBeInstanceOf(GitLabRetryableError);
    expect((errSeconds as GitLabRetryableError).kind).toBe("retryable");
    expect((errSeconds as GitLabRetryableError).retryAfterMs).toBeGreaterThanOrEqual(45_000);

    const retryDate = new Date(fixedNow + 90_000).toUTCString();
    stub.queueFault({
      status: 429,
      headers: { "retry-after": retryDate },
      body: { message: "Retry later" },
    });

    let errDate: unknown;
    try {
      await connector.listMembers("group:platform/core");
    } catch (error) {
      errDate = error;
    }
    expect(errDate).toBeInstanceOf(GitLabRetryableError);
    expect((errDate as GitLabRetryableError).kind).toBe("retryable");
    expect((errDate as GitLabRetryableError).retryAfterMs).toBeGreaterThanOrEqual(90_000);
  });

  it("treats 403 as permanent system_denied and never leaks the token in errors or warnings", async () => {
    const secretToken = "glpat-super-secret-value-98765"; // gitleaks:allow
    const stub = makeStub({ token: secretToken });
    const connector = createGitLabConnector({
      connection: { baseUrl: stub.url },
      secrets: { tokenEnv: secretToken },
    });

    stub.queueFault({
      method: "POST",
      status: 403,
      body: { message: `Denied for token ${secretToken}` },
    });

    let caught: unknown;
    try {
      await connector.grant(
        { externalId: "101", login: "alice" },
        { object: "group:platform/core", level: "developer" },
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ConnectorError);
    expect((caught as ConnectorError).kind).toBe("permanent");
    expect((caught as ConnectorError).reason).toBe("system_denied");
    expect((caught as ConnectorError).message).not.toContain(secretToken);
    expect(JSON.stringify(caught)).not.toContain(secretToken);

    stub.queueFault({
      status: 500,
      body: { message: `Echo ${secretToken}` },
    });
    const checkResult = await connector.check();
    expect(checkResult.reachable).toBe(false);
    expect(JSON.stringify(checkResult)).not.toContain(secretToken);
  });

  for (const method of ["PUT", "DELETE"] as const) {
    it(`diagnoses a last root group owner after ${method} is denied`, async () => {
      const stub = makeStub({
        groupMembers: {
          platform: [{ userId: 101, level: 50, expiresAt: null }],
          "platform/core": [{ userId: 101, level: 50, expiresAt: null }],
        },
      });
      const connector = createGitLabConnector({
        connection: { baseUrl: stub.url },
        secrets: { tokenEnv: stub.state.token },
      });
      const target = stub.state.users.get(101);
      if (!target) throw new Error("Missing test user");
      target.bot = false;
      const account = { externalId: "101", login: "alice" };
      const root = { object: "group:platform", level: "maintainer" as const };
      const sub = { object: "group:platform/core", level: "maintainer" as const };
      const run = (ref: typeof root) =>
        method === "PUT" ? connector.grant(account, ref) : connector.revoke(account, ref);
      const deny = (path: string) =>
        stub.queueFault({ method, pathPrefix: `/api/v4/groups/${path}/members/101`, status: 403 });

      deny("platform");
      await expect(run(root)).rejects.toMatchObject({
        kind: "permanent",
        reason: "last_group_owner",
      });
      expect(
        stub.requests.filter(
          (r) => r.method === "GET" && r.path === "/api/v4/groups/platform/members",
        ),
      ).toHaveLength(1);

      delete target.bot;
      deny("platform");
      await expect(run(root)).rejects.toMatchObject({ kind: "permanent", reason: "system_denied" });
      target.bot = true;
      deny("platform");
      await expect(run(root)).rejects.toMatchObject({ kind: "permanent", reason: "system_denied" });
      target.bot = false;

      const members = stub.state.groupMembers.get("platform");
      if (!members) throw new Error("Missing test group");
      members.set(102, { userId: 102, level: 50, expiresAt: null });
      deny("platform");
      await expect(run(root)).rejects.toMatchObject({ kind: "permanent", reason: "system_denied" });

      const bot = stub.state.users.get(102);
      if (!bot) throw new Error("Missing test user");
      bot.bot = true;
      deny("platform");
      await expect(run(root)).rejects.toMatchObject({
        kind: "permanent",
        reason: "last_group_owner",
      });

      stub.clearRequests();
      deny("platform%2Fcore");
      await expect(run(sub)).rejects.toMatchObject({ kind: "permanent", reason: "system_denied" });
      expect(
        stub.requests.filter((r) => r.method === "GET" && r.path.endsWith("/members")),
      ).toHaveLength(0);

      deny("10");
      await expect(run({ object: "group:10", level: "maintainer" })).rejects.toMatchObject({
        kind: "permanent",
        reason: "last_group_owner",
      });
      stub.clearRequests();
      deny("11");
      await expect(run({ object: "group:11", level: "maintainer" })).rejects.toMatchObject({
        kind: "permanent",
        reason: "system_denied",
      });
      expect(
        stub.requests.filter((r) => r.method === "GET" && r.path === "/api/v4/groups/11/members"),
      ).toHaveLength(0);

      stub.queueFault({ method: "GET", pathPrefix: "/api/v4/users/102", status: 500 });
      deny("platform");
      await expect(run(root)).rejects.toMatchObject({ kind: "permanent", reason: "system_denied" });

      members.set(101, { userId: 101, level: 30, expiresAt: null });
      deny("platform");
      await expect(run(root)).rejects.toMatchObject({ kind: "permanent", reason: "system_denied" });
    });
  }

  it("checks every page of owners and retains the original denial if listing fails", async () => {
    const stub = makeStub({
      groupMembers: {
        platform: [
          { userId: 101, level: 50, expiresAt: null },
          { userId: 102, level: 50, expiresAt: null },
        ],
      },
    });
    const target = stub.state.users.get(101);
    if (!target) throw new Error("Missing test user");
    target.bot = false;
    const connector = createGitLabConnector(
      { connection: { baseUrl: stub.url }, secrets: { tokenEnv: stub.state.token } },
      { perPage: 1 },
    );
    const account = { externalId: "101", login: "alice" };
    const ref = { object: "group:platform", level: "maintainer" as const };
    const deny = () =>
      stub.queueFault({
        method: "DELETE",
        pathPrefix: "/api/v4/groups/platform/members/101",
        status: 403,
      });

    deny();
    await expect(connector.revoke(account, ref)).rejects.toMatchObject({
      kind: "permanent",
      reason: "system_denied",
    });
    expect(
      stub.requests.filter(
        (r) => r.method === "GET" && r.path === "/api/v4/groups/platform/members",
      ),
    ).toHaveLength(2);

    deny();
    stub.queueFault({ method: "GET", pathPrefix: "/api/v4/groups/platform/members", status: 500 });
    await expect(connector.revoke(account, ref)).rejects.toMatchObject({
      kind: "permanent",
      reason: "system_denied",
      message: expect.stringContaining("HTTP 403 on DELETE"),
    });
  });

  for (const badHeaders of ["invalid", "skip", "early", "missing", "wrong-total"] as const) {
    it(`retains the denial for incomplete pagination: ${badHeaders}`, async () => {
      const stub = makeStub({
        groupMembers: {
          platform: [
            { userId: 101, level: 50, expiresAt: null },
            ...(badHeaders === "missing" || badHeaders === "wrong-total"
              ? []
              : [{ userId: 102, level: 50, expiresAt: null }]),
          ],
        },
      });
      const target = stub.state.users.get(101);
      if (!target) throw new Error("Missing test user");
      target.bot = false;
      const fetchWithBadPage: typeof fetch = Object.assign(
        async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          const response = await fetch(input, init);
          if (String(input).includes("/groups/platform/members?") && response.ok) {
            const headers = new Headers(response.headers);
            if (badHeaders === "missing") {
              headers.delete("x-next-page");
              headers.delete("x-total");
              headers.delete("x-total-pages");
            } else if (badHeaders === "wrong-total") {
              headers.set("x-total", "3");
            } else if (new URL(String(input)).searchParams.get("page") === "1") {
              headers.set(
                "x-next-page",
                badHeaders === "skip" ? "3" : badHeaders === "early" ? "" : "invalid",
              );
            }
            return new Response(response.body, { status: response.status, headers });
          }
          return response;
        },
        { preconnect: fetch.preconnect },
      );
      const connector = createGitLabConnector(
        { connection: { baseUrl: stub.url }, secrets: { tokenEnv: stub.state.token } },
        { perPage: 1, fetch: fetchWithBadPage },
      );
      stub.queueFault({
        method: "DELETE",
        pathPrefix: "/api/v4/groups/platform/members/101",
        status: 403,
      });
      await expect(
        connector.revoke(
          { externalId: "101", login: "alice" },
          { object: "group:platform", level: "maintainer" },
        ),
      ).rejects.toMatchObject({ kind: "permanent", reason: "system_denied" });
    });
  }

  for (const proof of ["total", "pages"] as const) {
    it(`accepts a complete member list proved by ${proof}`, async () => {
      const stub = makeStub({
        groupMembers: {
          platform: [
            { userId: 101, level: 50, expiresAt: null },
            { userId: 102, level: 30, expiresAt: null },
          ],
        },
      });
      const target = stub.state.users.get(101);
      if (!target) throw new Error("Missing test user");
      target.bot = false;
      const fetchWithProof: typeof fetch = Object.assign(
        async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          const response = await fetch(input, init);
          if (String(input).includes("/groups/platform/members?") && response.ok) {
            const headers = new Headers(response.headers);
            if (proof === "total") {
              headers.delete("x-next-page");
              headers.delete("x-total-pages");
            } else {
              headers.delete("x-total");
            }
            return new Response(response.body, { status: response.status, headers });
          }
          return response;
        },
        { preconnect: fetch.preconnect },
      );
      const connector = createGitLabConnector(
        { connection: { baseUrl: stub.url }, secrets: { tokenEnv: stub.state.token } },
        { perPage: 1, fetch: fetchWithProof },
      );
      stub.queueFault({
        method: "DELETE",
        pathPrefix: "/api/v4/groups/platform/members/101",
        status: 403,
      });
      await expect(
        connector.revoke(
          { externalId: "101", login: "alice" },
          { object: "group:platform", level: "maintainer" },
        ),
      ).rejects.toMatchObject({ kind: "permanent", reason: "last_group_owner" });
    });
  }

  it("limits diagnosis to denied membership mutations and verifies owner identities", async () => {
    const stub = makeStub({
      groupMembers: {
        platform: [
          { userId: 101, level: 50, expiresAt: null },
          { userId: 102, level: 30, expiresAt: null },
        ],
      },
    });
    const target = stub.state.users.get(101);
    if (!target) throw new Error("Missing test user");
    target.bot = false;
    const connector = createGitLabConnector({
      connection: { baseUrl: stub.url },
      secrets: { tokenEnv: stub.state.token },
    });
    const account = { externalId: "101", login: "alice" };
    const ref = { object: "group:platform", level: "maintainer" as const };
    const listRequests = () =>
      stub.requests.filter(
        (r) => r.method === "GET" && r.path === "/api/v4/groups/platform/members",
      );

    stub.queueFault({
      method: "GET",
      pathPrefix: "/api/v4/groups/platform/members/101",
      status: 403,
    });
    await expect(connector.grant(account, ref)).rejects.toMatchObject({ reason: "system_denied" });
    expect(listRequests()).toHaveLength(0);
    stub.clearRequests();
    stub.queueFault({
      method: "DELETE",
      pathPrefix: "/api/v4/groups/platform/members/101",
      status: 400,
    });
    await expect(connector.revoke(account, ref)).rejects.toMatchObject({ reason: "unknown" });
    expect(listRequests()).toHaveLength(0);
    stub.clearRequests();
    stub.queueFault({
      method: "DELETE",
      pathPrefix: "/api/v4/groups/platform/members/101",
      status: 403,
    });
    await expect(connector.revoke(account, ref)).rejects.toMatchObject({
      reason: "last_group_owner",
    });
    expect(
      stub.requests.filter((r) => r.method === "GET" && r.path === "/api/v4/users/102"),
    ).toHaveLength(0);
    const members = stub.state.groupMembers.get("platform");
    if (!members) throw new Error("Missing test group");
    members.set(102, { userId: 102, level: 50, expiresAt: null });
    stub.queueFault({
      method: "GET",
      pathPrefix: "/api/v4/users/102",
      status: 200,
      body: { id: 103, username: "other", name: "Other", state: "active", bot: true },
    });
    stub.queueFault({
      method: "DELETE",
      pathPrefix: "/api/v4/groups/platform/members/101",
      status: 403,
    });
    await expect(connector.revoke(account, ref)).rejects.toMatchObject({ reason: "system_denied" });
  });

  it("diagnoses a denied PUT after a membership creation conflict", async () => {
    const stub = makeStub({
      groupMembers: { platform: [{ userId: 101, level: 50, expiresAt: null }] },
    });
    const target = stub.state.users.get(101);
    if (!target) throw new Error("Missing test user");
    target.bot = false;
    const connector = createGitLabConnector({
      connection: { baseUrl: stub.url },
      secrets: { tokenEnv: stub.state.token },
    });
    stub.queueFault({
      method: "GET",
      pathPrefix: "/api/v4/groups/platform/members/101",
      status: 404,
    });
    stub.queueFault({ method: "POST", pathPrefix: "/api/v4/groups/platform/members", status: 409 });
    stub.queueFault({
      method: "PUT",
      pathPrefix: "/api/v4/groups/platform/members/101",
      status: 403,
    });
    await expect(
      connector.grant(
        { externalId: "101", login: "alice" },
        { object: "group:platform", level: "maintainer" },
      ),
    ).rejects.toMatchObject({ kind: "permanent", reason: "last_group_owner" });
  });

  it("does not diagnose mismatched target or group identities or numeric projects", async () => {
    const stub = makeStub({
      groupMembers: { platform: [{ userId: 101, level: 50, expiresAt: null }] },
      projectMembers: { "platform/api": [{ userId: 101, level: 50, expiresAt: null }] },
    });
    const target = stub.state.users.get(101);
    if (!target) throw new Error("Missing test user");
    target.bot = false;
    const connector = createGitLabConnector({
      connection: { baseUrl: stub.url },
      secrets: { tokenEnv: stub.state.token },
    });
    const account = { externalId: "101", login: "alice" };
    const revoke = (object: string) => connector.revoke(account, { object, level: "maintainer" });
    stub.queueFault({
      method: "GET",
      pathPrefix: "/api/v4/users/101",
      status: 200,
      body: { id: 102, username: "bob", name: "Bob", state: "active", bot: false },
    });
    stub.queueFault({
      method: "DELETE",
      pathPrefix: "/api/v4/groups/platform/members/101",
      status: 403,
    });
    await expect(revoke("group:platform")).rejects.toMatchObject({ reason: "system_denied" });
    expect(stub.requests.filter((r) => r.path === "/api/v4/groups/platform/members")).toHaveLength(
      0,
    );
    stub.clearRequests();
    stub.queueFault({
      method: "GET",
      pathPrefix: "/api/v4/groups/10",
      status: 200,
      body: { id: 11, name: "Platform", full_path: "platform" },
    });
    stub.queueFault({ method: "DELETE", pathPrefix: "/api/v4/groups/10/members/101", status: 403 });
    await expect(revoke("group:10")).rejects.toMatchObject({ reason: "system_denied" });
    expect(stub.requests.filter((r) => r.path === "/api/v4/groups/10/members")).toHaveLength(0);
    stub.clearRequests();
    stub.queueFault({
      method: "DELETE",
      pathPrefix: "/api/v4/projects/20/members/101",
      status: 403,
    });
    await expect(revoke("project:20")).rejects.toMatchObject({ reason: "system_denied" });
    expect(
      stub.requests.filter(
        (r) => r.path === "/api/v4/groups/20" || r.path === "/api/v4/groups/20/members",
      ),
    ).toHaveLength(0);
  });

  it("marks a rejected token (401) as GitLabSecretRejectedError while 403 stays a plain denial", async () => {
    const stub = makeStub();
    const connector = createGitLabConnector({
      connection: { baseUrl: stub.url },
      secrets: { tokenEnv: stub.state.token },
    });

    stub.state.tokenRevoked = true;
    let rejected: unknown;
    try {
      await connector.disableAccount({ externalId: "101" });
    } catch (error) {
      rejected = error;
    }
    expect(rejected).toBeInstanceOf(GitLabSecretRejectedError);
    expect(rejected).toMatchObject({ kind: "permanent", reason: "system_denied" });
    expect(await connector.check()).toMatchObject({
      missingPermissions: ["authentication"],
    });

    stub.state.tokenRevoked = false;
    stub.queueFault({ pathPrefix: "/api/v4/users", status: 403 });
    let denied: unknown;
    try {
      await connector.disableAccount({ externalId: "101" });
    } catch (error) {
      denied = error;
    }
    expect(denied).toBeInstanceOf(ConnectorError);
    expect(denied).not.toBeInstanceOf(GitLabSecretRejectedError);
  });

  it("makes zero mutating calls outside the configured scope and limits listObjects to allowed objects", async () => {
    const stub = makeStub();
    const connector = createGitLabConnector({
      connection: {
        baseUrl: stub.url,
        scope: {
          groups: ["platform/core"],
        },
      },
      secrets: { tokenEnv: stub.state.token },
    });

    const objects = await connector.listObjects();
    const groupExternalIds = objects
      .filter((item) => item.kind === "group")
      .map((item) => item.externalId);
    expect(groupExternalIds).toEqual(["group:platform/core"]);

    stub.clearRequests();

    const alice = { externalId: "101", login: "alice" };

    // Out-of-scope group grant -> permanent system_denied with zero HTTP calls
    await expect(
      connector.grant(alice, { object: "group:platform", level: "developer" }),
    ).rejects.toMatchObject({
      kind: "permanent",
      reason: "system_denied",
    });

    // Out-of-scope project grant -> permanent system_denied with zero HTTP calls
    await expect(
      connector.grant(alice, { object: "project:platform/api", level: "developer" }),
    ).rejects.toMatchObject({
      kind: "permanent",
      reason: "system_denied",
    });

    // Out-of-scope revoke -> permanent system_denied with zero HTTP calls
    await expect(
      connector.revoke(alice, { object: "group:platform", level: "developer" }),
    ).rejects.toMatchObject({
      kind: "permanent",
      reason: "system_denied",
    });

    expect(stub.requests).toEqual([]);

    // In-scope group grant succeeds
    const allowedResult = await connector.grant(alice, {
      object: "group:platform/core",
      level: "developer",
    });
    expect(allowedResult).toMatchObject({ result: "changed" });
  });

  it("limits group tree membership operations to descendants and opted-in projects", async () => {
    const stub = makeStub({
      groups: [
        { id: 1, name: "Engineering", path: "eng", full_path: "eng" },
        { id: 2, name: "Build", path: "build", full_path: "eng/build" },
        { id: 3, name: "Other", path: "x", full_path: "eng2/x" },
      ],
      projects: [{ id: 4, name: "Tools", path: "tools", path_with_namespace: "eng/build/tools" }],
    });
    const makeConnector = (treeProjects: boolean) =>
      createGitLabConnector(
        {
          connection: { baseUrl: stub.url, scope: { groupTrees: ["eng"], treeProjects } },
          secrets: { tokenEnv: stub.state.token },
        },
        { perPage: 1 },
      );
    const connector = makeConnector(false);
    const alice = { externalId: "101", login: "alice" };
    const project = "project:eng/build/tools";
    const denied = { kind: "permanent", reason: "system_denied" };
    for (const object of ["group:eng2/x", project]) {
      const ref = { object, level: "developer" } as const;
      await expect(connector.listMembers(object)).rejects.toMatchObject(denied);
      await expect(connector.grant(alice, ref)).rejects.toMatchObject(denied);
      await expect(connector.revoke(alice, ref)).rejects.toMatchObject(denied);
    }
    expect(stub.requests).toHaveLength(0);

    await expect(
      connector.grant(alice, { object: "group:eng/build", level: "developer" }),
    ).resolves.toMatchObject({ result: "changed" });
    const groupIds = async (target: typeof connector) =>
      (await target.listObjects())
        .filter((item) => item.kind === "group")
        .map((item) => item.externalId);
    expect(await groupIds(connector)).toEqual(["group:eng", "group:eng/build"]);

    stub.state.groups.set("eng/build/ci", {
      id: 5,
      name: "CI",
      path: "ci",
      full_path: "eng/build/ci",
    });
    expect(await groupIds(connector)).toEqual([
      "group:eng",
      "group:eng/build",
      "group:eng/build/ci",
    ]);
    expect(await groupIds(makeConnector(true))).toEqual([
      "group:eng",
      "group:eng/build",
      "group:eng/build/ci",
      project,
    ]);
  });

  it("never follows 302 redirects with the admin token and throws ConnectorError", async () => {
    const targetRequests: Array<{ path: string; token: string | null }> = [];
    const targetServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        targetRequests.push({
          path: url.pathname,
          token: req.headers.get("private-token"),
        });
        return Response.json([]);
      },
    });
    const redirectServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        const targetUrl = new URL(url.pathname + url.search, targetServer.url);
        return Response.redirect(targetUrl.toString(), 302);
      },
    });

    try {
      const connector = createGitLabConnector({
        connection: { baseUrl: redirectServer.url.toString().replace(/\/+$/, "") },
        secrets: { tokenEnv: "glpat-redirect-secret" },
      });

      const call = connector.listMembers("group:platform/core");
      await expect(call).rejects.toBeInstanceOf(ConnectorError);
      await expect(call).rejects.toMatchObject({ kind: "permanent" });
      expect(targetRequests).toEqual([]);
    } finally {
      redirectServer.stop(true);
      targetServer.stop(true);
    }
  });

  it("maps timeout during response body reading to retryable system_unavailable", async () => {
    const stalledServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("["));
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    try {
      const connector = createGitLabConnector(
        {
          connection: { baseUrl: stalledServer.url.toString().replace(/\/+$/, "") },
          secrets: { tokenEnv: "glpat-timeout-secret" },
        },
        { requestTimeoutMs: 150 },
      );

      const call = connector.listMembers("group:platform/core");
      await expect(call).rejects.toBeInstanceOf(ConnectorError);
      await expect(call).rejects.toMatchObject({
        kind: "retryable",
        reason: "system_unavailable",
      });
    } finally {
      stalledServer.stop(true);
    }
  });

  it("rejects non-numeric externalId in revoke as permanent account_missing with zero requests", async () => {
    const stub = makeStub();
    const connector = createGitLabConnector({
      connection: { baseUrl: stub.url },
      secrets: { tokenEnv: stub.state.token },
    });

    const call = connector.revoke(
      { externalId: "kc-sub-alice", login: "alice" },
      { object: "group:platform/core", level: "developer" },
    );
    await expect(call).rejects.toBeInstanceOf(ConnectorError);
    await expect(call).rejects.toMatchObject({
      kind: "permanent",
      reason: "account_missing",
    });
    expect(stub.requests).toEqual([]);
  });

  it("validates createAccounts requires oidcProvider with field path and advertises account capabilities", () => {
    expect(GITLAB_CONNECTOR_SCHEMA.capabilities).toEqual([
      "ensureAccount",
      "disableAccount",
      "enableAccount",
    ]);

    const parsed = gitlabConnectionSchema.safeParse({
      baseUrl: "https://git.example.com",
      createAccounts: true,
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues.map((issue) => issue.path.join("."))).toContain("oidcProvider");
    }

    expect(
      gitlabConnectionSchema.safeParse({
        baseUrl: "https://git.example.com",
        createAccounts: true,
        oidcProvider: "openid_connect",
      }).success,
    ).toBe(true);
  });

  it("accepts oidcUidField sub or login only next to oidcProvider", () => {
    const withProvider = { baseUrl: "https://git.example.com", oidcProvider: "openid_connect" };
    for (const oidcUidField of ["sub", "login"] as const) {
      expect(gitlabConnectionSchema.safeParse({ ...withProvider, oidcUidField }).success).toBe(
        true,
      );
    }

    const unknown = gitlabConnectionSchema.safeParse({ ...withProvider, oidcUidField: "email" });
    expect(unknown.success).toBe(false);

    const withoutProvider = gitlabConnectionSchema.safeParse({
      baseUrl: "https://git.example.com",
      oidcUidField: "login",
    });
    expect(withoutProvider.success).toBe(false);
    if (!withoutProvider.success) {
      expect(withoutProvider.error.issues.map((issue) => issue.path.join("."))).toEqual([
        "oidcUidField",
      ]);
    }
  });

  it("creates users with configured OIDC provider and extern_uid, skips confirmation, and is idempotent", async () => {
    const stub = makeStub();
    const connector = createGitLabConnector({
      connection: {
        baseUrl: stub.url,
        oidcProvider: "keycloak_oidc",
        createAccounts: true,
      },
      secrets: { tokenEnv: stub.state.token },
    });

    const created = await connector.ensureAccount({
      login: "daria",
      email: "daria@example.com",
      fullName: "Daria Petrova",
      externUid: "kc-sub-daria",
    });
    expect(created.result).toBe("changed");
    expect(created.account.login).toBe("daria");

    const createReq = stub.requests.find(
      (req) => req.method === "POST" && req.path === "/api/v4/users",
    );
    expect(createReq).toBeDefined();
    const createBody = createReq?.body as Record<string, unknown>;
    expect(createBody.provider).toBe("keycloak_oidc");
    expect(createBody.extern_uid).toBe("kc-sub-daria");
    expect(createBody.skip_confirmation).toBe(true);
    expect(typeof createBody.password).toBe("string");
    expect((createBody.password as string).length).toBeGreaterThanOrEqual(24);

    const stubUser = stub.state.users.get(Number(created.account.externalId));
    expect(stubUser).toMatchObject({
      username: "daria",
      name: "Daria Petrova",
      email: "daria@example.com",
      state: "active",
      identities: [{ provider: "keycloak_oidc", extern_uid: "kc-sub-daria" }],
    });

    const userCountAfterCreate = stub.state.users.size;

    // Repeated call returns already and creates no second user
    const repeated = await connector.ensureAccount({
      login: "daria",
      email: "daria@example.com",
      fullName: "Daria Petrova",
      externUid: "kc-sub-daria",
    });
    expect(repeated).toEqual({
      result: "already",
      account: created.account,
    });
    expect(stub.state.users.size).toBe(userCountAfterCreate);

    // Sequencing ensureAccount -> grant -> repeat produces no duplicate user and `already`
    const firstGrant = await connector.grant(created.account, {
      object: "group:platform/core",
      level: "developer",
    });
    expect(firstGrant).toMatchObject({ result: "changed" });
    const repeatEnsure = await connector.ensureAccount({
      login: "daria",
      email: "daria@example.com",
      fullName: "Daria Petrova",
      externUid: "kc-sub-daria",
    });
    const repeatGrant = await connector.grant(repeatEnsure.account, {
      object: "group:platform/core",
      level: "developer",
    });
    expect(repeatEnsure.result).toBe("already");
    expect(repeatGrant).toEqual({ result: "already" });
  });

  it("reuses an existing user matched by OIDC identity even when their GitLab username changed", async () => {
    const stub = makeStub({
      users: [
        {
          id: 250,
          username: "renamed-daria",
          name: "Daria Petrova",
          state: "active",
          email: "other@example.com",
          identities: [{ provider: "keycloak_oidc", extern_uid: "kc-sub-renamed" }],
        },
      ],
    });
    const connector = createGitLabConnector({
      connection: { baseUrl: stub.url, oidcProvider: "keycloak_oidc" },
      secrets: { tokenEnv: stub.state.token },
    });

    const result = await connector.ensureAccount({
      login: "daria",
      email: "daria@example.com",
      fullName: "Daria Petrova",
      externUid: "kc-sub-renamed",
    });
    expect(result).toEqual({
      result: "already",
      account: { externalId: "250", login: "renamed-daria" },
    });
    expect(stub.state.users.size).toBe(1);
    expect(stub.requests.some((req) => req.method === "POST")).toBe(false);
  });

  it("handles existing users without identity (matching vs mismatched email), missing email, missing externUid, and missing oidcProvider", async () => {
    const stub = makeStub({
      users: [
        {
          id: 201,
          username: "legacy-same",
          name: "Legacy Same",
          state: "active",
          email: "legacy.same@example.com",
          identities: [],
        },
        {
          id: 202,
          username: "legacy-other",
          name: "Legacy Other",
          state: "active",
          email: "different@example.com",
          identities: [],
        },
      ],
    });

    const connector = createGitLabConnector({
      connection: { baseUrl: stub.url, oidcProvider: "openid_connect" },
      secrets: { tokenEnv: stub.state.token },
    });

    // Existing user without identity, matching email (case-insensitive) -> already
    await expect(
      connector.ensureAccount({
        login: "legacy-same",
        email: "LEGACY.SAME@example.com",
        fullName: "Legacy Same",
        externUid: "kc-sub-legacy-same",
      }),
    ).resolves.toEqual({
      result: "already",
      account: { externalId: "201", login: "legacy-same" },
    });

    // Existing user with same login and different email -> permanent email_mismatch
    await expect(
      connector.ensureAccount({
        login: "legacy-other",
        email: "person@example.com",
        fullName: "Legacy Other",
        externUid: "kc-sub-legacy-other",
      }),
    ).rejects.toMatchObject({
      kind: "permanent",
      reason: "email_mismatch",
    });

    stub.clearRequests();

    // Missing email -> permanent email_missing with zero calls
    await expect(
      connector.ensureAccount({
        login: "no-email",
        fullName: "No Email",
        externUid: "kc-sub-no-email",
      }),
    ).rejects.toMatchObject({
      kind: "permanent",
      reason: "email_missing",
    });

    // Missing externUid -> retryable account_missing with zero calls
    await expect(
      connector.ensureAccount({
        login: "pending-idp",
        email: "pending@example.com",
        fullName: "Pending IdP",
      }),
    ).rejects.toMatchObject({
      kind: "retryable",
      reason: "account_missing",
    });

    // Missing oidcProvider -> permanent unknown with zero calls (no silent default)
    const noProviderConnector = createGitLabConnector({
      connection: { baseUrl: stub.url },
      secrets: { tokenEnv: stub.state.token },
    });
    await expect(
      noProviderConnector.ensureAccount({
        login: "someone",
        email: "someone@example.com",
        fullName: "Someone",
        externUid: "kc-sub-someone",
      }),
    ).rejects.toMatchObject({
      kind: "permanent",
      reason: "unknown",
    });

    expect(stub.requests).toEqual([]);
  });

  it("enforces scope.usernamePrefix with zero GitLab calls for both ensureAccount and disableAccount", async () => {
    const stub = makeStub({
      users: [
        {
          id: 301,
          username: "alice",
          name: "Alice",
          state: "active",
          email: "alice@example.com",
          identities: [{ provider: "openid_connect", extern_uid: "kc-alice" }],
        },
        {
          id: 302,
          username: "dopusk-test-bob",
          name: "Bob Test",
          state: "active",
          email: "bob@example.com",
          identities: [],
        },
      ],
    });
    const connector = createGitLabConnector({
      connection: {
        baseUrl: stub.url,
        oidcProvider: "openid_connect",
        scope: {
          usernamePrefix: "dopusk-test-",
        },
      },
      secrets: { tokenEnv: stub.state.token },
    });

    await expect(
      connector.ensureAccount({
        login: "alice-new",
        email: "alice-new@example.com",
        fullName: "Alice New",
        externUid: "kc-alice-new",
      }),
    ).rejects.toMatchObject({
      kind: "permanent",
      reason: "system_denied",
    });

    await expect(
      connector.disableAccount({ externalId: "301", login: "alice" }),
    ).rejects.toMatchObject({
      kind: "permanent",
      reason: "system_denied",
    });

    expect(stub.requests).toEqual([]);

    // Also verifies state-loaded username check when login is omitted in disableAccount
    const stub2 = makeStub({
      users: [
        {
          id: 303,
          username: "outside-prefix",
          name: "Outside",
          state: "active",
          email: "outside@example.com",
          identities: [],
        },
      ],
    });
    const prefixConnector = createGitLabConnector({
      connection: {
        baseUrl: stub2.url,
        oidcProvider: "openid_connect",
        scope: { usernamePrefix: "dopusk-test-" },
      },
      secrets: { tokenEnv: stub2.state.token },
    });
    await expect(prefixConnector.disableAccount({ externalId: "303" })).rejects.toMatchObject({
      kind: "permanent",
      reason: "system_denied",
    });
    expect(stub2.requests.some((req) => req.method === "POST")).toBe(false);

    // Login matching prefix succeeds for both ensureAccount and disableAccount
    const created = await connector.ensureAccount({
      login: "dopusk-test-carol",
      email: "carol@example.com",
      fullName: "Carol Test",
      externUid: "kc-carol",
    });
    expect(created.result).toBe("changed");
    await expect(connector.disableAccount(created.account)).resolves.toEqual({ result: "changed" });
    expect(stub.state.users.get(Number(created.account.externalId))?.state).toBe("blocked");
  });

  it("blocks active users without deleting, determines already from state, and rejects protected logins", async () => {
    const secretToken = "glpat-block-secret-12345";
    const stub = makeStub({
      token: secretToken,
      users: [
        {
          id: 1,
          username: "root",
          name: "Administrator",
          state: "active",
          email: "root@example.com",
          identities: [],
        },
        {
          id: 401,
          username: "ci-bot",
          name: "CI Bot",
          state: "active",
          email: "ci-bot@example.com",
          identities: [],
        },
        {
          id: 402,
          username: "target-user",
          name: "Target User",
          state: "active",
          email: "target@example.com",
          identities: [],
        },
      ],
    });
    const connector = createGitLabConnector({
      connection: {
        baseUrl: stub.url,
        oidcProvider: "openid_connect",
        protectedAccounts: ["ci-bot"],
      },
      secrets: { tokenEnv: secretToken },
    });

    // Protected default `root` -> permanent protected_account
    await expect(
      connector.disableAccount({ externalId: "1", login: "root" }),
    ).rejects.toMatchObject({
      kind: "permanent",
      reason: "protected_account",
    });
    // Protected configured `ci-bot` (even when login omitted) -> permanent protected_account, no POST
    await expect(connector.disableAccount({ externalId: "401" })).rejects.toMatchObject({
      kind: "permanent",
      reason: "protected_account",
    });
    expect(stub.requests.some((req) => req.method === "POST")).toBe(false);

    // Block active user -> changed, user not deleted
    await expect(
      connector.disableAccount({ externalId: "402", login: "target-user" }),
    ).resolves.toEqual({
      result: "changed",
    });
    expect(stub.state.users.get(402)?.state).toBe("blocked");

    // Repeat block reads state first -> already without calling POST /block
    stub.clearRequests();
    await expect(
      connector.disableAccount({ externalId: "402", login: "target-user" }),
    ).resolves.toEqual({
      result: "already",
    });
    expect(stub.requests.map((req) => `${req.method} ${req.path}`)).toEqual([
      "GET /api/v4/users/402",
    ]);

    // Missing user -> permanent account_missing
    await expect(connector.disableAccount({ externalId: "9999" })).rejects.toMatchObject({
      kind: "permanent",
      reason: "account_missing",
    });

    // Token never leaks on 403 error during ensureAccount
    stub.queueFault({
      method: "POST",
      status: 403,
      body: { message: `Denied ${secretToken}` },
    });
    let caught: unknown;
    try {
      await connector.ensureAccount({
        login: "err-user",
        email: "err@example.com",
        fullName: "Err User",
        externUid: "kc-err",
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ConnectorError);
    expect((caught as ConnectorError).kind).toBe("permanent");
    expect((caught as ConnectorError).reason).toBe("system_denied");
    expect((caught as ConnectorError).message).not.toContain(secretToken);
    const postCreateReq = stub.requests.find(
      (req) => req.method === "POST" && req.path === "/api/v4/users",
    );
    const postedPassword = (postCreateReq?.body as { password?: string } | undefined)?.password;
    expect(typeof postedPassword).toBe("string");
    expect((caught as ConnectorError).message).not.toContain(postedPassword as string);
  });

  it("never leaks the token or generated password when creation fails with echoed body and narrows 400 vs 409 reason", async () => {
    const secretToken = "glpat-echo-secret-67890"; // gitleaks:allow
    const postedPasswords: string[] = [];
    let nextStatus = 403;
    let nextMessage = (pwd: string) => `Denied token=${secretToken} password=${pwd}`;

    const echoServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "GET" && url.pathname === "/api/v4/users") {
          return Response.json([]);
        }
        if (req.method === "POST" && url.pathname === "/api/v4/users") {
          const body = (await req.json()) as { password?: string };
          const pwd = body.password ?? "";
          postedPasswords.push(pwd);
          return Response.json({ message: nextMessage(pwd) }, { status: nextStatus });
        }
        return Response.json({ message: "Not found" }, { status: 404 });
      },
    });

    try {
      const connector = createGitLabConnector({
        connection: {
          baseUrl: echoServer.url.toString().replace(/\/+$/, ""),
          oidcProvider: "openid_connect",
        },
        secrets: { tokenEnv: secretToken },
      });

      const assertFailsWithoutLeak = async (
        expectedReason: "system_denied" | "unknown" | "email_mismatch",
      ) => {
        let err: unknown;
        try {
          await connector.ensureAccount({
            login: "echo-user",
            email: "echo@example.com",
            fullName: "Echo User",
            externUid: "kc-echo",
          });
        } catch (error) {
          err = error;
        }
        expect(err).toBeInstanceOf(ConnectorError);
        expect((err as ConnectorError).kind).toBe("permanent");
        expect((err as ConnectorError).reason).toBe(expectedReason);
        const password = postedPasswords[postedPasswords.length - 1] ?? "";
        expect(password.length).toBeGreaterThanOrEqual(24);
        expect((err as ConnectorError).message).not.toContain(secretToken);
        expect((err as ConnectorError).message).not.toContain(password);
      };

      // 403 via rawRequest extraSecrets
      await assertFailsWithoutLeak("system_denied");

      // 400 echoing request body (including "email" field) -> unknown, not email_mismatch
      nextStatus = 400;
      nextMessage = (pwd) =>
        `Invalid request body={"email":"echo@example.com","password":"${pwd}","token":"${secretToken}"}`;
      await assertFailsWithoutLeak("unknown");

      // 409 conflict -> email_mismatch
      nextStatus = 409;
      nextMessage = () => "Email has already been taken";
      await assertFailsWithoutLeak("email_mismatch");
    } finally {
      echoServer.stop(true);
    }
  });

  it("rejects unknown keys in GitLab connection, scope, and import with field paths", () => {
    const scopeTypo = gitlabConnectionSchema.safeParse({
      baseUrl: "https://git.example.com",
      scope: { group: ["example/tooling"] },
    });
    expect(scopeTypo.success).toBe(false);
    if (!scopeTypo.success) {
      expect(scopeTypo.error.issues[0]?.path.join(".")).toBe("scope");
      expect(scopeTypo.error.issues[0]?.message).toContain("group");
    }

    const protectedTypo = gitlabConnectionSchema.safeParse({
      baseUrl: "https://git.example.com",
      protectedAcounts: ["bot"],
    });
    expect(protectedTypo.success).toBe(false);
    if (!protectedTypo.success) {
      expect(protectedTypo.error.issues[0]?.path.join(".")).toBe("");
      expect(protectedTypo.error.issues[0]?.message).toContain("protectedAcounts");
    }

    const importTypo = gitlabConnectionSchema.safeParse({
      baseUrl: "https://git.example.com",
      import: { excludeGroup: ["example/archive"] },
    });
    expect(importTypo.success).toBe(false);
    if (!importTypo.success) {
      expect(importTypo.error.issues[0]?.path.join(".")).toBe("import");
      expect(importTypo.error.issues[0]?.message).toContain("excludeGroup");
    }

    expect(
      gitlabConnectionSchema.safeParse({
        baseUrl: "https://git.example.com",
        scope: { groups: ["example/tooling"] },
        import: { excludeAccounts: ["ci-bot"] },
        protectedAccounts: ["ci-bot"],
      }).success,
    ).toBe(true);
  });

  it("unblocks only blocked users, reports active as already, and refuses ldap_blocked, banned and protected accounts without an unblock call", async () => {
    const secretToken = "glpat-unblock-secret-12345";
    const makeUser = (
      id: number,
      username: string,
      state: "active" | "blocked" | "ldap_blocked" | "banned",
    ) => ({
      id,
      username,
      name: username,
      state,
      email: `${username}@example.com`,
      identities: [],
    });
    const stub = makeStub({
      token: secretToken,
      users: [
        makeUser(1, "root", "blocked"),
        makeUser(401, "ci-bot", "blocked"),
        makeUser(402, "target-user", "blocked"),
        makeUser(403, "ldap-user", "ldap_blocked"),
        makeUser(404, "banned-user", "banned"),
        makeUser(405, "active-user", "active"),
      ],
    });
    const connector = createGitLabConnector({
      connection: {
        baseUrl: stub.url,
        oidcProvider: "openid_connect",
        protectedAccounts: ["ci-bot"],
      },
      secrets: { tokenEnv: secretToken },
    });
    const isMutation = (req: { method: string }) => req.method !== "GET";

    // Blocked -> changed, then already without a second unblock call
    await expect(
      connector.enableAccount({ externalId: "402", login: "target-user" }),
    ).resolves.toEqual({ result: "changed" });
    expect(stub.state.users.get(402)?.state).toBe("active");
    stub.clearRequests();
    await expect(
      connector.enableAccount({ externalId: "402", login: "target-user" }),
    ).resolves.toEqual({ result: "already" });
    expect(stub.requests.some(isMutation)).toBe(false);

    // Active from the start -> already without any mutating call
    stub.clearRequests();
    await expect(connector.enableAccount({ externalId: "405" })).resolves.toEqual({
      result: "already",
    });
    expect(stub.requests.some(isMutation)).toBe(false);

    // ldap_blocked and banned -> permanent error with the reason, no unblock call, state unchanged
    stub.clearRequests();
    await expect(connector.enableAccount({ externalId: "403" })).rejects.toMatchObject({
      kind: "permanent",
      reason: "account_ldap_blocked",
    });
    await expect(connector.enableAccount({ externalId: "404" })).rejects.toMatchObject({
      kind: "permanent",
      reason: "account_banned",
    });
    expect(stub.requests.some(isMutation)).toBe(false);
    expect(stub.state.users.get(403)?.state).toBe("ldap_blocked");
    expect(stub.state.users.get(404)?.state).toBe("banned");

    // Protected default `root` and configured `ci-bot` -> protected_account, no mutating call
    stub.clearRequests();
    await expect(connector.enableAccount({ externalId: "1", login: "root" })).rejects.toMatchObject(
      { kind: "permanent", reason: "protected_account" },
    );
    await expect(connector.enableAccount({ externalId: "401" })).rejects.toMatchObject({
      kind: "permanent",
      reason: "protected_account",
    });
    expect(stub.requests.some(isMutation)).toBe(false);
    expect(stub.state.users.get(1)?.state).toBe("blocked");
    expect(stub.state.users.get(401)?.state).toBe("blocked");

    // Missing user -> permanent account_missing
    await expect(connector.enableAccount({ externalId: "9999" })).rejects.toMatchObject({
      kind: "permanent",
      reason: "account_missing",
    });
  });

  it("refuses the token account in enableAccount without a mutating call", async () => {
    const tokenUser = {
      id: 77,
      username: "gl-token-svc",
      name: "Token Service",
      state: "blocked" as const,
      email: "gl-token-svc@example.com",
      identities: [],
    };
    const stub = makeStub({ tokenUser, users: [tokenUser] });
    const connector = createGitLabConnector({
      connection: { baseUrl: stub.url },
      secrets: { tokenEnv: stub.state.token },
    });

    await expect(connector.enableAccount({ externalId: "77" })).rejects.toMatchObject({
      kind: "permanent",
      reason: "protected_account",
    });
    expect(stub.requests.some((req) => req.method !== "GET")).toBe(false);
    expect(stub.state.users.get(77)?.state).toBe("blocked");
  });

  it("refuses to unblock when Admin Mode is enabled and the token lacks admin_mode", async () => {
    const stub = makeStub({
      adminModeEnabled: true,
      tokenScopes: ["api"],
      users: [
        {
          id: 402,
          username: "target-user",
          name: "Target User",
          state: "blocked",
          email: "target@example.com",
          identities: [],
        },
      ],
    });
    const connector = createGitLabConnector({
      connection: { baseUrl: stub.url },
      secrets: { tokenEnv: stub.state.token },
    });

    await expect(connector.enableAccount({ externalId: "402" })).rejects.toMatchObject({
      kind: "permanent",
      reason: "system_denied",
    });
    expect(stub.requests.map((req) => `${req.method} ${req.path}`)).toEqual([
      "GET /api/v4/users/402",
      "GET /api/v4/user",
      "POST /api/v4/users/402/unblock",
    ]);
    expect(stub.state.users.get(402)?.state).toBe("blocked");
  });

  it("identifies the token account via GET /user without protectedAccounts config and refuses disableAccount and revoke", async () => {
    const tokenUser = {
      id: 77,
      username: "gl-token-svc",
      name: "Token Service",
      state: "active" as const,
      email: "gl-token-svc@example.com",
      identities: [],
    };
    const stub = makeStub({
      tokenUser,
      users: [
        tokenUser,
        {
          id: 101,
          username: "alice",
          name: "Alice Example",
          state: "active",
          email: "alice@example.com",
          identities: [],
        },
      ],
      groupMembers: {
        "platform/core": [
          { userId: 77, level: 50, expiresAt: null },
          { userId: 101, level: 30, expiresAt: null },
        ],
      },
    });

    const connector = createGitLabConnector({
      connection: { baseUrl: stub.url },
      secrets: { tokenEnv: stub.state.token },
    });

    const objects = await connector.listObjects();
    const tokenObj = objects.find((obj) => obj.kind === "account" && obj.externalId === "77");
    const aliceObj = objects.find((obj) => obj.kind === "account" && obj.externalId === "101");
    expect(tokenObj?.attrs.tokenAccount).toBe(true);
    expect(aliceObj?.attrs.tokenAccount).toBeUndefined();

    await expect(
      connector.disableAccount({ externalId: "77", login: "gl-token-svc" }),
    ).rejects.toMatchObject({ kind: "permanent", reason: "protected_account" });
    await expect(connector.disableAccount({ externalId: "77" })).rejects.toMatchObject({
      kind: "permanent",
      reason: "protected_account",
    });
    await expect(
      connector.revoke(
        { externalId: "77", login: "gl-token-svc" },
        { object: "group:platform/core", level: "owner" },
      ),
    ).rejects.toMatchObject({ kind: "permanent", reason: "protected_account" });
    await expect(
      connector.grant(
        { externalId: "77", login: "gl-token-svc" },
        { object: "group:platform/core", level: "developer" },
      ),
    ).rejects.toMatchObject({ kind: "permanent", reason: "protected_account" });

    expect(stub.state.users.get(77)?.state).toBe("active");
    expect(stub.state.groupMembers.get("platform/core")?.has(77)).toBe(true);
    expect(
      stub.requests.some(
        (req) => req.method === "POST" || req.method === "PUT" || req.method === "DELETE",
      ),
    ).toBe(false);
  });

  it("fails closed on GET /user 404 and 500 across listObjects, grant, revoke, and disableAccount without poisoning the cache", async () => {
    const tokenUser = {
      id: 77,
      username: "gl-token-svc",
      name: "Token Service",
      state: "active" as const,
      email: "gl-token-svc@example.com",
      identities: [],
    };
    const stub = makeStub({
      tokenUser,
      users: [tokenUser],
      groupMembers: {
        "platform/core": [{ userId: 77, level: 50, expiresAt: null }],
      },
    });
    const connector = createGitLabConnector({
      connection: { baseUrl: stub.url },
      secrets: { tokenEnv: stub.state.token },
    });

    // 404 on GET /user must fail closed (never cache undefined or allow mutations).
    for (const op of [
      () => connector.listObjects(),
      () =>
        connector.grant(
          { externalId: "77", login: "gl-token-svc" },
          { object: "group:platform/core", level: "developer" },
        ),
      () =>
        connector.revoke(
          { externalId: "77", login: "gl-token-svc" },
          { object: "group:platform/core", level: "owner" },
        ),
      () => connector.disableAccount({ externalId: "77", login: "gl-token-svc" }),
      () => connector.getTokenAccount(),
    ]) {
      stub.queueFault({ method: "GET", pathPrefix: "/api/v4/user", status: 404 });
      await expect(op()).rejects.toThrow();
    }

    // 500 on GET /user must also fail closed across mutating and snapshot operations.
    for (const op of [
      () => connector.listObjects(),
      () =>
        connector.revoke(
          { externalId: "77", login: "gl-token-svc" },
          { object: "group:platform/core", level: "owner" },
        ),
      () => connector.disableAccount({ externalId: "77", login: "gl-token-svc" }),
    ]) {
      stub.queueFault({ method: "GET", pathPrefix: "/api/v4/user", status: 500 });
      await expect(op()).rejects.toMatchObject({
        kind: "retryable",
        reason: "system_unavailable",
      });
    }

    expect(stub.state.users.get(77)?.state).toBe("active");
    expect(stub.state.groupMembers.get("platform/core")?.has(77)).toBe(true);
    expect(
      stub.requests.some(
        (req) => req.method === "POST" || req.method === "PUT" || req.method === "DELETE",
      ),
    ).toBe(false);

    // After GET /user recovers to 200, protection is intact (no poisoned cache).
    await expect(connector.getTokenAccount()).resolves.toEqual({
      externalId: "77",
      login: "gl-token-svc",
      email: "gl-token-svc@example.com",
    });
    const recoveredObjects = await connector.listObjects();
    expect(
      recoveredObjects.find((obj) => obj.kind === "account" && obj.externalId === "77")?.attrs
        .tokenAccount,
    ).toBe(true);
    await expect(
      connector.revoke(
        { externalId: "77", login: "gl-token-svc" },
        { object: "group:platform/core", level: "owner" },
      ),
    ).rejects.toMatchObject({ kind: "permanent", reason: "protected_account" });
    await expect(
      connector.disableAccount({ externalId: "77", login: "gl-token-svc" }),
    ).rejects.toMatchObject({ kind: "permanent", reason: "protected_account" });
  });

  it("allows membership changes for a configured protected account", async () => {
    const stub = makeStub({
      users: [
        {
          id: 200,
          username: "svc-bot",
          name: "Service Bot",
          state: "active",
          email: "svc-bot@example.com",
          identities: [],
        },
      ],
      groupMembers: { "platform/core": [{ userId: 200, level: 40, expiresAt: null }] },
    });
    const connector = createGitLabConnector({
      connection: { baseUrl: stub.url, protectedAccounts: ["svc-bot@example.com"] },
      secrets: { tokenEnv: stub.state.token },
    });
    const account = { externalId: "200", login: "svc-bot" };
    const ref = { object: "group:platform/core", level: "developer" as const };
    expect(await connector.revoke(account, ref)).toMatchObject({ result: "changed" });
    expect(await connector.grant(account, ref)).toMatchObject({ result: "changed" });
    await expect(connector.disableAccount(account)).rejects.toMatchObject({
      reason: "protected_account",
    });
  });

  it("refuses grant and revoke for root and the token account without mutating membership", async () => {
    const tokenUser = {
      id: 500,
      username: "gl-token-svc",
      name: "Token Service",
      state: "active" as const,
      email: "gl-token-svc@example.com",
      identities: [],
    };
    const stub = makeStub({
      tokenUser,
      users: [
        tokenUser,
        {
          id: 1,
          username: "root",
          name: "Administrator",
          state: "active",
          email: "root@example.com",
          identities: [],
        },
        {
          id: 200,
          username: "svc-bot",
          name: "Service Bot",
          state: "active",
          email: "svc-bot@example.com",
          identities: [],
        },
      ],
      groupMembers: {
        "platform/core": [
          { userId: 1, level: 50, expiresAt: null },
          { userId: 200, level: 40, expiresAt: null },
        ],
      },
    });

    const connector = createGitLabConnector({
      connection: {
        baseUrl: stub.url,
        protectedAccounts: ["svc-bot"],
      },
      secrets: { tokenEnv: stub.state.token },
    });

    const groupRef = { object: "group:platform/core", level: "developer" as const };
    const projectRef = { object: "project:platform/api", level: "developer" as const };

    for (const target of [{ externalId: "1", login: "root" }, { externalId: "1" }]) {
      await expect(connector.revoke(target, groupRef)).rejects.toMatchObject({
        kind: "permanent",
        reason: "protected_account",
      });
      await expect(connector.grant(target, groupRef)).rejects.toMatchObject({
        kind: "permanent",
        reason: "protected_account",
      });
      await expect(connector.grant(target, projectRef)).rejects.toMatchObject({
        kind: "permanent",
        reason: "protected_account",
      });
    }

    await expect(connector.disableAccount({ externalId: "1" })).rejects.toMatchObject({
      kind: "permanent",
      reason: "protected_account",
    });

    // Token account without login also fails closed on GET /user errors and refuses grant/revoke when healthy.
    const freshConnector = createGitLabConnector({
      connection: { baseUrl: stub.url },
      secrets: { tokenEnv: stub.state.token },
    });
    stub.queueFault({ method: "GET", pathPrefix: "/api/v4/user", status: 500 });
    await expect(freshConnector.grant({ externalId: "500" }, projectRef)).rejects.toMatchObject({
      kind: "retryable",
      reason: "system_unavailable",
    });
    await expect(freshConnector.revoke({ externalId: "500" }, groupRef)).rejects.toMatchObject({
      kind: "permanent",
      reason: "protected_account",
    });

    expect(stub.state.groupMembers.get("platform/core")?.get(1)?.level).toBe(50);
    expect(stub.state.groupMembers.get("platform/core")?.get(200)?.level).toBe(40);
    expect(stub.state.projectMembers.get("platform/api")?.size ?? 0).toBe(0);
    expect(
      stub.requests.some(
        (req) => req.method === "POST" || req.method === "PUT" || req.method === "DELETE",
      ),
    ).toBe(false);
  });
});
