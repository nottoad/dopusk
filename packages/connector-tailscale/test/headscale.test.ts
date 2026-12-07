import { describe, expect, test } from "bun:test";
import { runConnectorContract } from "@dopusk/connector-kit/testing";
import { createHeadscaleConnector } from "../src";
import {
  createHeadscaleStub,
  headscaleApiKey,
  keyExpiration,
  now,
} from "../testing/headscale-stub";

const ref = { object: "group:staff" };
const missingRef = { object: "group:unlisted" };
const account = { externalId: "alice@example.com" };
const missingAccount = { externalId: "not-an-address" };

type StubFetch = ReturnType<typeof createHeadscaleStub>["fetch"];

function fixture(
  options?: Parameters<typeof createHeadscaleStub>[0] & {
    wrapFetch?: (fetch: StubFetch) => StubFetch;
  },
  groups = ["staff"],
) {
  const { wrapFetch, ...stubOptions } = options ?? {};
  const stub = createHeadscaleStub(stubOptions);
  const connector = createHeadscaleConnector(
    {
      connection: {
        baseUrl: "https://headscale.example.com",
        scope: { groups },
        protectedAccounts: ["bob@example.com"],
      },
      secrets: { apiKeyEnv: headscaleApiKey },
    },
    { fetch: wrapFetch?.(stub.fetch) ?? stub.fetch, now: () => Date.parse(now) },
  );
  if (!connector.disableAccount || !connector.ensureAccount) {
    throw new Error("Missing Headscale account lifecycle methods");
  }
  return {
    connector,
    disableAccount: connector.disableAccount.bind(connector),
    ensureAccount: connector.ensureAccount.bind(connector),
    ...stub,
  };
}

describe("Headscale", () => {
  runConnectorContract(
    () => ({
      ...fixture(undefined, ["staff", "unlisted"]),
      ref,
      missingRef,
      account,
      missingAccount,
    }),
    { unlistedObjectReason: "group_missing", paginated: false },
  );

  test.each([
    { options: { file: true }, warning: "policy_read_only" },
    { options: { version: "v0.29.4" }, warning: "version_unsupported" },
  ])("blocks policy updates for $warning before PUT", async ({ options, warning }) => {
    const { connector, requests } = fixture(options);
    await expect(connector.check()).resolves.toMatchObject({ warnings: [warning] });
    const denied = { kind: "permanent", reason: "system_denied" };
    await expect(connector.grant(account, ref)).rejects.toMatchObject(denied);
    await expect(connector.revoke({ externalId: "local@" }, ref)).rejects.toMatchObject(denied);
    expect(requests.filter((request) => request.startsWith("PUT "))).toEqual([]);
  });

  test("rereads the policy after an updatedAt-only conflict", async () => {
    const { connector, requests } = fixture({ concurrentEdit: true });
    await expect(connector.grant(account, ref)).resolves.toEqual({ result: "changed" });
    expect(requests.filter((request) => request.endsWith("/policy"))).toEqual([
      "GET /api/v1/policy",
      "GET /api/v1/policy",
      "GET /api/v1/policy",
      "GET /api/v1/policy",
      "PUT /api/v1/policy",
    ]);
  });

  test("reports a retryable error after three conflicts without writing the policy", async () => {
    let revision = Date.parse(now);
    const { connector, requests } = fixture({
      wrapFetch: (fetch) => async (url, init) => {
        const response = await fetch(url, init);
        if (url.pathname !== "/api/v1/policy" || (init.method ?? "GET") !== "GET") {
          return response;
        }
        const { policy }: { policy: string } = await response.json();
        revision += 1;
        return Response.json({ policy, updatedAt: new Date(revision).toISOString() });
      },
    });

    await expect(connector.grant(account, ref)).rejects.toMatchObject({
      kind: "retryable",
      reason: "system_unavailable",
    });
    const attempt = [
      "GET /api/v1/policy",
      "GET /version",
      "POST /api/v1/policy/check",
      "GET /api/v1/policy",
    ];
    expect(requests).toEqual([...attempt, ...attempt, ...attempt]);
  });

  test("rejects a different policy in the PUT response and processes the next grant", async () => {
    let writes = 0;
    const { connector } = fixture({
      wrapFetch: (fetch) => async (url, init) => {
        const response = await fetch(url, init);
        if (url.pathname !== "/api/v1/policy" || init.method !== "PUT") return response;
        writes += 1;
        if (writes !== 1) return response;
        const { updatedAt }: { updatedAt: string } = await response.json();
        return Response.json({ policy: '{"groups":{"group:staff":[]}}', updatedAt });
      },
    });

    await expect(connector.grant(account, ref)).rejects.toMatchObject({
      kind: "retryable",
      reason: "system_unavailable",
    });
    expect(writes).toBe(1);

    const nextAccount = { externalId: "next@example.com" };
    await expect(connector.grant(nextAccount, ref)).resolves.toEqual({ result: "changed" });
    expect(writes).toBe(2);
    expect(await connector.listMembers(ref.object)).toContainEqual({
      account: nextAccount,
      attrs: { level: "member" },
    });
  });

  test("a failed server policy test is a permanent error before PUT", async () => {
    const { connector, requests } = fixture({ rejectPolicy: true });
    await expect(connector.grant(account, ref)).rejects.toMatchObject({
      kind: "permanent",
      reason: "system_denied",
    });
    expect(requests).toContain("POST /api/v1/policy/check");
    expect(requests).not.toContain("PUT /api/v1/policy");
  });

  test("reads the configured API key expiration by its exact masked prefix", async () => {
    const { connector } = fixture();
    const check = await connector.check();
    expect(check).toMatchObject({ reachable: true, version: "v0.29.8" });
    expect(check.credentialExpiresAt?.getTime()).toBe(Date.parse(keyExpiration));
  });

  test("lists local and derived accounts with scoped policy groups", async () => {
    const { connector, ensureAccount, requests } = fixture();
    const objects = await connector.listObjects();
    expect(objects).toContainEqual({
      kind: "group",
      externalId: "group:staff",
      name: "staff",
      attrs: { reaches: ["tag:internal"] },
    });
    expect(objects.map(({ externalId }) => externalId)).not.toContain("group:other");
    expect(
      objects.find(({ externalId }) => externalId === "alice@example.com")?.attrs,
    ).toMatchObject({
      email: "alice@example.com",
      providerId: "alice-provider",
      nodeCount: 3,
      lastSeen: now,
    });
    expect(objects.find(({ externalId }) => externalId === "local@")?.attrs.email).toBeUndefined();
    expect(
      objects.find(({ externalId }) => externalId === "pending@example.com")?.attrs,
    ).toMatchObject({
      registered: false,
    });
    expect(await connector.listMembers(ref.object)).toEqual([
      { account: { externalId: "local@" }, attrs: { level: "member" } },
      { account: { externalId: "pending@example.com" }, attrs: { level: "member" } },
    ]);
    const person = { login: "new", fullName: "New User", email: "New@example.com" };
    const requestCount = requests.length;
    await expect(ensureAccount(person)).resolves.toEqual({
      result: "already",
      account: { externalId: "new@example.com", login: "new@example.com" },
    });
    expect(requests).toHaveLength(requestCount);
  });

  test("scoped operations and protected offboarding reject before HTTP", async () => {
    const { connector, disableAccount, requests } = fixture();
    const denied = { kind: "permanent", reason: "system_denied" };
    await expect(connector.listMembers("group:other")).rejects.toMatchObject(denied);
    await expect(connector.grant(account, { object: "group:other" })).rejects.toMatchObject(denied);
    await expect(connector.revoke(account, { object: "group:other" })).rejects.toMatchObject(
      denied,
    );
    await expect(disableAccount({ externalId: " BOB@example.com " })).rejects.toMatchObject({
      kind: "permanent",
      reason: "protected_account",
    });
    expect(requests).toEqual([]);
  });

  test.each([404, 503] as const)(
    "expires only the user's unexpired nodes and keys and retries partial offboarding after HTTP %d",
    async (status) => {
      const { disableAccount, requests, expiredKeys } = fixture({ failFirstNodeExpiry: status });
      await expect(disableAccount(account)).rejects.toMatchObject({
        kind: "retryable",
        reason: "system_unavailable",
      });
      await expect(disableAccount(account)).resolves.toEqual({ result: "changed" });
      await expect(disableAccount(account)).resolves.toEqual({ result: "already" });
      expect(expiredKeys).toEqual(["20", "21"]);
      expect(requests.filter((request) => request.startsWith("POST "))).toEqual([
        "POST /api/v1/preauthkey/expire",
        "POST /api/v1/preauthkey/expire",
        "POST /api/v1/node/10/expire",
        "POST /api/v1/node/10/expire",
        "POST /api/v1/node/11/expire",
      ]);
    },
  );
});
