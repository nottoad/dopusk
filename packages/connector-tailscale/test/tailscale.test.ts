import { expect, test } from "bun:test";
import { ConnectorSecretRejectedError } from "@dopusk/connector-kit";
import { runConnectorContract } from "@dopusk/connector-kit/testing";
import { createTailscaleConnector } from "../src";
import { createTailscaleStub, samplePolicy } from "../testing/tailscale-stub";

const ref = { object: "group:staff" };
const account = { externalId: "new@example.com" };
const policyPost = "POST /api/v2/tailnet/-/acl";
const policyGet = "GET /api/v2/tailnet/-/acl";

function fixture(
  stub = createTailscaleStub(),
  groups = ["staff"],
  options: { now?: () => number } = {},
) {
  const connector = createTailscaleConnector(
    {
      connection: {
        oauthClientId: "example-client",
        scope: { groups },
        protectedAccounts: ["protected@example.com"],
        import: { excludeAccounts: ["service@example.com"] },
      },
      secrets: { oauthClientSecretEnv: "example" },
    },
    { fetch: stub.fetch, ...options },
  );
  return { connector, stub };
}

runConnectorContract(
  () => ({
    ...fixture(createTailscaleStub(), ["staff", "missing"]),
    ref,
    account,
    missingRef: { object: "group:missing" },
    missingAccount: { externalId: "not-an-address" },
  }),
  { unlistedObjectReason: "group_missing", paginated: false },
);

test("takes a scoped snapshot for group import, with normalized and derived member accounts", async () => {
  const { connector } = fixture();
  expect(await connector.listObjects()).toEqual([
    {
      kind: "group",
      externalId: "group:staff",
      name: "staff",
      attrs: { reaches: ["tag:app", "tag:app:22"] },
    },
    expect.objectContaining({
      kind: "account",
      externalId: "existing@example.com",
      attrs: expect.objectContaining({
        email: "existing@example.com",
        login: "existing@example.com",
        userId: "100",
        role: "member",
        status: "active",
      }),
    }),
    expect.objectContaining({
      kind: "account",
      externalId: "first-login@example.com",
      attrs: {
        email: "first-login@example.com",
        login: "first-login@example.com",
        registered: false,
      },
    }),
  ]);
  expect(await connector.listMembers(ref.object)).toEqual([
    { account: { externalId: "existing@example.com" }, attrs: { level: "member" } },
    { account: { externalId: "first-login@example.com" }, attrs: { level: "member" } },
  ]);
  const schema = connector.describe();
  expect(schema.supportsGroupImport).toBe(true);
  expect(schema.externalRef.meta()?.linkedMemberImportScope).toEqual(["group:staff"]);
});

test("derives an account before first sign-in and requires its email without making HTTP calls", async () => {
  const { connector, stub } = fixture();
  const person = { login: "new", fullName: "New User" };
  await expect(
    connector.ensureAccount?.({ ...person, email: " New@Example.com " }),
  ).resolves.toEqual({
    result: "already",
    account: { externalId: "new@example.com", login: "new@example.com" },
  });
  await expect(connector.ensureAccount?.(person)).rejects.toMatchObject({
    kind: "permanent",
    reason: "email_missing",
  });
  expect(stub.calls).toEqual([]);
  await expect(connector.grant(account, ref)).resolves.toEqual({ result: "changed" });
});

test("rejects out-of-scope reads and writes before OAuth or HTTP", async () => {
  const { connector, stub } = fixture();
  const outside = { object: "group:other" };
  const error = { kind: "permanent", reason: "system_denied" };
  await expect(connector.listMembers(outside.object)).rejects.toMatchObject(error);
  await expect(connector.grant(account, outside)).rejects.toMatchObject(error);
  await expect(connector.revoke(account, outside)).rejects.toMatchObject(error);
  expect(stub.calls).toEqual([]);
});

test("rereads after a stale ETag and retains the other writer's edit", async () => {
  const { connector, stub } = fixture();
  stub.state.beforePolicyWrite = () => {
    stub.state.beforePolicyWrite = undefined;
    stub.setPolicy(samplePolicy.replace("other@example.com", "concurrent@example.com"));
  };
  await expect(connector.grant(account, ref)).resolves.toEqual({ result: "changed" });
  expect(stub.conditions).toEqual(['"1"', '"2"']);
  expect(stub.policy).toContain('"group:other": ["concurrent@example.com"]');
  expect(stub.policy).toContain('"new@example.com"');
});

test("classifies rejected policy tests as permanent and continues the queue after the failure", async () => {
  const { connector, stub } = fixture();
  stub.state.policyWriteError = 400;
  const rejected = connector.grant(account, ref);
  const next = connector.grant({ externalId: "next@example.com" }, ref);
  await expect(rejected).rejects.toMatchObject({ kind: "permanent", reason: "system_denied" });
  await expect(next).resolves.toEqual({ result: "changed" });
  expect(stub.policy).toContain('"next@example.com"');
  expect(stub.policy).not.toContain('"new@example.com"');
});

test("serializes concurrent policy writes across reads and writes", async () => {
  const { connector, stub } = fixture();
  await Promise.all([
    connector.grant(account, ref),
    connector.grant({ externalId: "second@example.com" }, ref),
  ]);
  expect(stub.calls.filter((call) => call === policyGet || call === policyPost)).toEqual([
    policyGet,
    policyPost,
    policyGet,
    policyPost,
  ]);
  expect(stub.policy).toContain('"new@example.com"');
  expect(stub.policy).toContain('"second@example.com"');
});

test("warns about externally managed policy and missing groups, with zero policy posts", async () => {
  const stub = createTailscaleStub();
  stub.state.externallyManaged = true;
  const { connector } = fixture(stub, ["staff", "missing"]);
  await expect(connector.check()).resolves.toEqual({
    reachable: true,
    warnings: ["policy_group_missing", "policy_externally_managed"],
    missingPermissions: [],
  });
  const denied = { kind: "permanent", reason: "system_denied" };
  await expect(connector.grant(account, ref)).rejects.toMatchObject(denied);
  await expect(connector.revoke({ externalId: "existing@example.com" }, ref)).rejects.toMatchObject(
    denied,
  );
  expect(stub.calls).not.toContain(policyPost);
});

test("reads with a read-only OAuth client and reports that management scopes were refused", async () => {
  const { connector, stub } = fixture();
  stub.state.readOnlyCredential = true;
  await expect(connector.check()).resolves.toMatchObject({
    reachable: true,
    error: { code: "system_denied" },
    missingPermissions: ["policy_manage", "users_manage"],
  });
  await expect(connector.listMembers(ref.object)).resolves.toHaveLength(2);
  expect(stub.oauthScopes).toEqual(["policy_file users", "policy_file:read users:read"]);
  await expect(connector.grant(account, ref)).rejects.toMatchObject({
    kind: "permanent",
    reason: "system_denied",
  });
  expect(stub.calls).not.toContain(policyPost);
});

test("suspends a member once, and leaves absent or already suspended users alone", async () => {
  const { connector, stub } = fixture();
  const target = { externalId: " Existing@Example.com " };
  await expect(connector.disableAccount?.(target)).resolves.toEqual({ result: "changed" });
  await expect(connector.disableAccount?.(target)).resolves.toEqual({ result: "already" });
  await expect(connector.disableAccount?.(account)).resolves.toEqual({ result: "already" });
  expect(stub.calls.filter((call) => call.endsWith("/suspend"))).toEqual([
    "POST /api/v2/users/100/suspend",
  ]);
});

test.each(["owner", "admin", "it-admin", "network-admin"])(
  "refuses to suspend the Tailscale %s or a configured protected account",
  async (role) => {
    const { connector, stub } = fixture(
      createTailscaleStub(samplePolicy, [
        { id: "200", loginName: account.externalId, status: "active", type: "member", role },
      ]),
    );
    const denied = { kind: "permanent", reason: "protected_account" };
    await expect(
      connector.disableAccount?.({ externalId: " Protected@Example.com " }),
    ).rejects.toMatchObject(denied);
    expect(stub.calls).toEqual([]);
    await expect(connector.disableAccount?.(account)).rejects.toMatchObject(denied);
    expect(stub.calls.filter((call) => call.endsWith("/suspend"))).toEqual([]);
  },
);

test("reuses one OAuth exchange across parallel requests, then refreshes five minutes early", async () => {
  let clock = 0;
  const { connector, stub } = fixture(createTailscaleStub(), ["staff"], { now: () => clock });
  await Promise.all([
    connector.check(),
    connector.listObjects(),
    connector.listMembers(ref.object),
  ]);
  expect(stub.oauthScopes).toEqual(["policy_file users"]);
  clock = 54 * 60_000;
  await connector.listMembers(ref.object);
  expect(stub.oauthScopes).toHaveLength(1);
  clock = 55 * 60_000;
  await Promise.all([connector.listObjects(), connector.listMembers(ref.object)]);
  expect(stub.oauthScopes).toHaveLength(2);
});

test("shares the replacement token across concurrent 401 responses", async () => {
  const { connector, stub } = fixture();
  await connector.listMembers(ref.object);
  stub.revokeIssuedTokens();
  await Promise.all([connector.listMembers(ref.object), connector.listObjects()]);
  expect(stub.oauthScopes).toHaveLength(2);
});

test("reports rejected credentials after one API retry and on invalid OAuth credentials", async () => {
  const { connector, stub } = fixture();
  stub.state.rejectApiTokens = true;
  await expect(connector.listMembers(ref.object)).rejects.toBeInstanceOf(
    ConnectorSecretRejectedError,
  );
  expect(stub.calls.filter((call) => call === policyGet)).toHaveLength(2);
  expect(stub.oauthScopes).toHaveLength(2);
  stub.state.rejectTokenExchanges = true;
  await expect(connector.check()).resolves.toMatchObject({
    missingPermissions: ["authentication"],
    credentialsRejected: true,
  });
});

test.each([429, 503])(
  "classifies HTTP %d as retryable and respects Retry-After",
  async (status) => {
    const { connector, stub } = fixture();
    stub.state.apiError = status;
    await expect(connector.listMembers(ref.object)).rejects.toMatchObject({
      kind: "retryable",
      reason: "system_unavailable",
      retryAfterMs: 7000,
    });
  },
);
