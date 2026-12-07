import { expect, it } from "bun:test";
import { ConnectorSecretRejectedError, validateExternalRef } from "@dopusk/connector-kit";
import { runConnectorContract } from "@dopusk/connector-kit/testing";
import { createGoogleWorkspaceConnector, type GoogleWorkspaceConnectorOptions } from "../src";
import { GOOGLE_WORKSPACE_CONNECTOR_SCHEMA, googleWorkspaceConnectionSchema } from "../src/schema";
import {
  createGoogleWorkspaceStub,
  type GoogleWorkspaceStub,
  type GoogleWorkspaceStubOptions,
} from "../testing";

const ref = { object: "group:engineering@example.com" };
const account = { externalId: "101", login: "alice@example.com" };
const missingRef = { object: "group:missing@example.com" };
const missingAccount = { externalId: "999" };
const baseConnection = { domain: "example.com" };

function connect(
  stub: GoogleWorkspaceStub,
  connection: Readonly<Record<string, unknown>> = baseConnection,
  options?: GoogleWorkspaceConnectorOptions,
) {
  return createGoogleWorkspaceConnector(
    { connection, secrets: { serviceAccountKeyEnv: stub.serviceAccountKey } },
    { fetch: stub.fetch, ...options },
  );
}

async function expectErrorMessage(call: Promise<unknown>, message: string): Promise<void> {
  const matches = await call.then(
    () => false,
    (error: unknown) => error instanceof Error && error.message === message,
  );
  expect(matches).toBe(true);
}

runConnectorContract(({ failOnPage } = {}) => ({
  connector: connect(createGoogleWorkspaceStub({ failOnPage })),
  ref,
  account,
  missingRef,
  missingAccount,
}));

it("registers canonical group refs in the shared schema map with read-only accounts", () => {
  const { type, capabilities } = GOOGLE_WORKSPACE_CONNECTOR_SCHEMA;
  const schemas = { [type]: GOOGLE_WORKSPACE_CONNECTOR_SCHEMA };
  expect(validateExternalRef(schemas, type, { object: "group:Engineering@EXAMPLE.COM" })).toEqual(
    ref,
  );
  expect(() => validateExternalRef(schemas, type, { ...ref, memberRole: "OWNER" })).toThrow();
  expect(capabilities).toEqual([]);
  expect(
    googleWorkspaceConnectionSchema.safeParse({ ...baseConnection, manageAccounts: true }).success,
  ).toBe(false);
  expect(
    googleWorkspaceConnectionSchema.safeParse({ ...baseConnection, private_key: "fixture" })
      .success,
  ).toBe(false);
});

it("updates a duplicate direct membership only when the requested role differs", async () => {
  const stub = createGoogleWorkspaceStub();
  const connector = connect(stub);
  const bob = { externalId: "102" };
  const manager = { ...ref, memberRole: "MANAGER" } as const;
  await expect(connector.grant(bob, manager)).resolves.toEqual({ result: "changed" });
  await expect(connector.grant(bob, manager)).resolves.toEqual({ result: "already" });
  await expect(connector.listMembers(ref.object)).resolves.toContainEqual({
    account: { externalId: "102", login: "bob@example.com" },
    attrs: { memberRole: "MANAGER" },
  });
  expect(stub.requests.filter(({ method }) => method === "PUT")).toHaveLength(1);
});

it("reports an already-removed membership when DELETE returns 404 after GET", async () => {
  const memberPath = "/admin/directory/v1/groups/engineering/members/102";
  const stub = createGoogleWorkspaceStub({
    respond: (request) =>
      request.method === "DELETE" && new URL(request.url).pathname === memberPath
        ? new Response(null, { status: 404 })
        : undefined,
  });
  await expect(connect(stub).revoke({ externalId: "102" }, ref)).resolves.toEqual({
    result: "already",
  });
  expect(
    stub.requests.filter(({ path }) => path === memberPath).map(({ method }) => method),
  ).toEqual(["GET", "DELETE"]);
});

it("limits group discovery and rejects out-of-scope requests before HTTP", async () => {
  const stub = createGoogleWorkspaceStub();
  const connector = connect(stub, {
    ...baseConnection,
    customerId: "my_customer",
    scope: {
      groups: ["Engineering@Example.COM", "operations@example.com", "outside@example.net"],
      groupDomain: "example.com",
    },
    forbiddenGroups: ["operations@example.com"],
  });
  for (const object of [
    "group:operations@example.com",
    "group:unlisted@example.com",
    "group:outside@example.net",
  ]) {
    const error = { kind: "permanent", reason: "system_denied" };
    await expect(connector.grant(account, { object })).rejects.toMatchObject(error);
    await expect(connector.revoke(account, { object })).rejects.toMatchObject(error);
    await expect(connector.listMembers(object)).rejects.toMatchObject(error);
  }
  expect(stub.requests).toHaveLength(0);
  const objects = await connector.listObjects();
  expect(
    objects.filter(({ kind }) => kind === "group").map(({ externalId }) => externalId),
  ).toEqual([ref.object]);
  expect(stub.requests.some(({ query }) => query.get("customer") === "my_customer")).toBe(true);
});

it("cannot use an alias as the group object or reach a forbidden group via its primary address", async () => {
  const stub = createGoogleWorkspaceStub({
    groups: [
      { id: "engineering", email: "engineering@example.com", aliases: ["other@example.com"] },
    ],
  });
  await expect(
    connect(stub).grant(account, { object: "group:other@example.com" }),
  ).rejects.toMatchObject({
    reason: "system_denied",
  });
  const denied = connect(stub, { ...baseConnection, forbiddenGroups: ["other@example.com"] });
  await expect(denied.grant(account, ref)).rejects.toMatchObject({ reason: "system_denied" });
  expect(stub.requests.some(({ path }) => path.endsWith("/members"))).toBe(false);
});

it("keeps groups within the configured domain when listing a customer", async () => {
  const stub = createGoogleWorkspaceStub({
    groups: [
      { id: "engineering", email: "engineering@example.com" },
      { id: "secondary", email: "secondary@example.net" },
    ],
  });
  const connector = connect(stub, { ...baseConnection, customerId: "my_customer" });
  await expect(
    connector.grant(account, { object: "group:secondary@example.net" }),
  ).rejects.toMatchObject({
    reason: "system_denied",
  });
  expect(stub.requests).toHaveLength(0);
  const objects = await connector.listObjects();
  expect(
    objects.filter(({ kind }) => kind === "group").map(({ externalId }) => externalId),
  ).toEqual([ref.object]);
});

it("protects Workspace admins, configured accounts and group owners from membership changes", async () => {
  const stub = createGoogleWorkspaceStub({
    users: [
      { id: "101", primaryEmail: "alice@example.com", isAdmin: false, isDelegatedAdmin: false },
      { id: "102", primaryEmail: "admin@example.com", isAdmin: true, isDelegatedAdmin: false },
      { id: "103", primaryEmail: "delegated@example.com", isAdmin: false, isDelegatedAdmin: true },
      { id: "104", primaryEmail: "owner@example.com", isAdmin: false, isDelegatedAdmin: false },
      {
        id: "105",
        primaryEmail: "service@example.com",
        aliases: ["current@example.com"],
        isAdmin: false,
        isDelegatedAdmin: false,
      },
    ],
    groupMembers: {
      engineering: [
        { id: "102", email: "admin@example.com", type: "USER", role: "MEMBER" },
        { id: "103", email: "delegated@example.com", type: "USER", role: "MEMBER" },
        { id: "104", email: "owner@example.com", type: "USER", role: "OWNER" },
        { id: "105", email: "service@example.com", type: "USER", role: "MEMBER" },
      ],
    },
  });
  const connector = connect(stub, {
    ...baseConnection,
    protectedAccounts: [" ALICE@EXAMPLE.COM ", "current@example.com"],
  });
  const protectedError = { kind: "permanent", reason: "protected_account" };
  await expect(connector.grant(account, ref)).rejects.toMatchObject(protectedError);
  expect(stub.requests).toHaveLength(0);
  for (const externalId of ["102", "103", "104", "105"]) {
    await expect(connector.grant({ externalId }, ref)).rejects.toMatchObject(protectedError);
    await expect(connector.revoke({ externalId }, ref)).rejects.toMatchObject(protectedError);
  }
  expect(
    stub.requests.filter(({ method, path }) => method !== "GET" && path.includes("/members")),
  ).toEqual([expect.objectContaining({ method: "POST" })]);
});

it("synthesizes direct external users once and marks indirect group and customer memberships", async () => {
  const guest = { id: "900", email: "guest@example.net", type: "USER", role: "MEMBER" } as const;
  const stub = createGoogleWorkspaceStub({
    groupMembers: {
      engineering: [
        guest,
        { id: "nested", email: "nested@example.com", type: "GROUP", role: "MEMBER" },
        { id: "C100", type: "CUSTOMER", role: "MEMBER" },
      ],
      operations: [guest],
    },
  });
  const connector = connect(stub);
  const objects = await connector.listObjects();
  expect(objects.filter(({ externalId }) => externalId === guest.id)).toEqual([
    expect.objectContaining({
      kind: "account",
      attrs: { login: guest.email, email: guest.email, external: true },
    }),
  ]);
  expect(objects.find(({ externalId }) => externalId === ref.object)?.attrs).toMatchObject({
    nestedGroups: ["nested@example.com"],
    hasExternalMembers: true,
    hasCustomerMembership: true,
  });
  expect(
    objects.find(({ externalId }) => externalId === "group:operations@example.com")?.attrs,
  ).toMatchObject({
    hasExternalMembers: true,
  });
  await expect(connector.check()).resolves.toMatchObject({
    warnings: ["nested_groups"],
  });
  await expect(connector.listMembers(ref.object)).resolves.toEqual([
    { account: { externalId: guest.id, login: guest.email }, attrs: { memberRole: "MEMBER" } },
  ]);
  await expect(connector.revoke({ externalId: "nested" }, ref)).rejects.toMatchObject({
    reason: "system_denied",
  });
  await expect(connector.revoke({ externalId: guest.id }, ref)).resolves.toEqual({
    result: "changed",
  });
});

it("marks secondary-domain members external only when the directory is limited to one domain", async () => {
  const member = {
    id: "201",
    email: "sam@example.org",
    type: "USER",
    role: "MEMBER",
  } as const;
  const stub = createGoogleWorkspaceStub({
    users: [{ id: member.id, primaryEmail: member.email, isAdmin: false, isDelegatedAdmin: false }],
    groupMembers: { engineering: [member] },
  });
  const domainObjects = await connect(stub).listObjects();
  expect(domainObjects.find(({ externalId }) => externalId === member.id)?.attrs).toMatchObject({
    external: true,
  });
  expect(domainObjects.find(({ externalId }) => externalId === ref.object)?.attrs).toMatchObject({
    hasExternalMembers: true,
  });
  const customerObjects = await connect(stub, {
    ...baseConnection,
    customerId: "my_customer",
  }).listObjects();
  expect(customerObjects.find(({ externalId }) => externalId === member.id)?.attrs).toMatchObject({
    emailVerified: true,
  });
  expect(customerObjects.find(({ externalId }) => externalId === ref.object)?.attrs).toMatchObject({
    hasExternalMembers: false,
  });
});

it("refreshes the bearer token before it expires and coalesces concurrent exchanges", async () => {
  let timestamp = Date.UTC(2027, 0, 1);
  const now = () => timestamp;
  const stub = createGoogleWorkspaceStub({ now });
  const connector = connect(stub, baseConnection, { now });
  const exchanges = () => stub.requests.filter(({ path }) => path === "/token").length;
  await Promise.all([
    connector.check(),
    connector.listObjects(),
    connector.listMembers(ref.object),
  ]);
  expect(exchanges()).toBe(1);
  timestamp += 54 * 60_000;
  await connector.listObjects();
  expect(exchanges()).toBe(1);
  timestamp += 60_000;
  await connector.listObjects();
  expect(exchanges()).toBe(2);
});

it("signs a delegated assertion and refuses writes under a Super Admin", async () => {
  const delegatedAdmin = "delegate@example.com";
  const users = [
    { id: "101", primaryEmail: account.login, isAdmin: false, isDelegatedAdmin: false },
    { id: "105", primaryEmail: delegatedAdmin, isAdmin: false, isDelegatedAdmin: true },
  ];
  const stub = createGoogleWorkspaceStub({ delegatedAdmin, users });
  const connector = connect(stub, { ...baseConnection, delegatedAdmin });
  await expect(connector.check()).resolves.toMatchObject({ missingPermissions: [] });
  await expect(connector.grant(account, ref)).resolves.toEqual({ result: "changed" });
  const superAdmin = createGoogleWorkspaceStub({
    delegatedAdmin,
    users: users.map((user) => ({ ...user, isAdmin: user.id === "105" })),
  });
  const unsafe = connect(superAdmin, { ...baseConnection, delegatedAdmin });
  await expect(unsafe.check()).resolves.toMatchObject({
    missingPermissions: ["delegated_admin"],
    warnings: ["delegated_admin_unsafe"],
    error: { code: "system_denied" },
  });
  await expect(unsafe.grant(account, ref)).rejects.toMatchObject({ reason: "system_denied" });
  expect(
    superAdmin.requests.some(({ method, path }) => method === "POST" && path.endsWith("/members")),
  ).toBe(false);
});

it.each([
  [
    403,
    "userRateLimitExceeded",
    "5",
    { kind: "retryable", reason: "system_unavailable", retryAfterMs: 5000 },
  ],
  [403, "insufficientPermissions", "5", { kind: "permanent", reason: "system_denied" }],
  [
    429,
    "rateLimitExceeded",
    "Fri, 01 Jan 2027 00:01:00 GMT",
    { kind: "retryable", reason: "system_unavailable", retryAfterMs: 60_000 },
  ],
] as const)("classifies Directory HTTP %s %s", async (status, reason, retryAfter, expected) => {
  const now = () => Date.UTC(2027, 0, 1);
  const respond: GoogleWorkspaceStubOptions["respond"] = (request) =>
    new URL(request.url).pathname.endsWith("/users")
      ? Response.json(
          { error: { message: "EXAMPLE_ECHOED_DIRECTORY_ERROR", errors: [{ reason }] } },
          { status, headers: { "Retry-After": retryAfter } },
        )
      : undefined;
  const connector = connect(createGoogleWorkspaceStub({ now, respond }), baseConnection, { now });
  const call = connector.listObjects();
  await expect(call).rejects.toMatchObject(expected);
  await expectErrorMessage(call, `Google returned HTTP ${status}`);
  if (status === 403 && reason === "insufficientPermissions") {
    await expect(connector.check()).resolves.toMatchObject({
      missingPermissions: ["users_view"],
      error: { code: "system_denied" },
    });
  }
});

it.each([400, 401] as const)(
  "reports OAuth HTTP %s rejection without including the response body",
  async (status) => {
    const stub = createGoogleWorkspaceStub({
      respond: () =>
        Response.json(
          { error: "invalid_grant", error_description: "fixture response body" },
          { status },
        ),
    });
    const call = connect(stub).check();
    await expect(call).rejects.toBeInstanceOf(ConnectorSecretRejectedError);
    await expect(call).rejects.toThrow(/^Google rejected the service account credentials$/);
  },
);

it("reports a malformed service account key without exposing its contents", async () => {
  const stub = createGoogleWorkspaceStub();
  const connector = createGoogleWorkspaceConnector(
    {
      connection: baseConnection,
      secrets: { serviceAccountKeyEnv: "EXAMPLE_NOT_A_REAL_KEY" },
    },
    { fetch: stub.fetch },
  );
  const call = connector.check();
  await expect(call).rejects.toBeInstanceOf(ConnectorSecretRejectedError);
  await expectErrorMessage(call, "Invalid Google service account key");
  expect(stub.requests).toHaveLength(0);
});

it("evicts an unauthorized Directory token and rejects credential redirects", async () => {
  let reject = true;
  const stub = createGoogleWorkspaceStub({
    respond: (request) => {
      if (reject && new URL(request.url).pathname.endsWith("/users")) {
        reject = false;
        return Response.json({ echo: request.headers.get("authorization") }, { status: 401 });
      }
    },
  });
  const connector = connect(stub);
  const call = connector.check();
  await expect(call).rejects.toBeInstanceOf(ConnectorSecretRejectedError);
  await expectErrorMessage(call, "Google rejected the Directory API authorization");
  await expect(connector.check()).resolves.toMatchObject({ missingPermissions: [] });
  expect(stub.requests.filter(({ path }) => path === "/token")).toHaveLength(2);
  const redirect = createGoogleWorkspaceStub({
    respond: () => Response.redirect("https://unexpected.example.com/token", 307),
  });
  await expect(connect(redirect).check()).rejects.toMatchObject({
    kind: "permanent",
    reason: "system_denied",
  });
  expect(redirect.requests.map(({ path }) => path)).toEqual(["/token"]);
});

it("rejects a malformed success instead of returning an empty snapshot", async () => {
  const stub = createGoogleWorkspaceStub({
    respond: (request) =>
      new URL(request.url).pathname.endsWith("/groups") ? Response.json({}) : undefined,
  });
  await expect(connect(stub).listObjects()).rejects.toMatchObject({
    kind: "retryable",
    reason: "system_unavailable",
  });
});
