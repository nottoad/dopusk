import { expect, it } from "bun:test";
import { createGitHubConnector, type GitHubConnectorOptions } from "../src";
import { createGitHubStub } from "../testing";

const now = () => Date.parse("2026-01-02T03:04:05Z");

it("grants team membership to an organization owner whose team role is maintainer", async () => {
  const stub = createGitHubStub(now);
  const connector = createGitHubConnector(stub, { now, fetch: stub.fetch });
  const account = { externalId: "11", login: "alice" };
  const ref = { object: "team:example/operations", level: "member" };

  expect(await connector.grant(account, ref)).toEqual({ result: "changed" });
  expect(await connector.grant(account, ref)).toEqual({ result: "already" });
  expect(stub.requests.filter((request) => request.startsWith("PUT "))).toEqual([
    "PUT /orgs/example/teams/operations/memberships/alice",
  ]);
  expect(await connector.listMembers(ref.object)).toEqual([
    { account, attrs: { level: "maintainer" } },
  ]);
});

it("rejects a team role mismatch for a regular organization member", async () => {
  const stub = createGitHubStub(now);
  const fetch: NonNullable<GitHubConnectorOptions["fetch"]> = async (url, init) => {
    const response = await stub.fetch(url, init);
    if (init.method === "PUT" && init.body === '{"role":"member"}' && response.ok) {
      return Response.json({ role: "maintainer", state: "active" });
    }
    return response;
  };
  const connector = createGitHubConnector(stub, { now, fetch });

  const account = { externalId: "12", login: "bob" };
  const object = "team:example/operations";
  await connector.grant(account, { object, level: "maintainer" });

  await expect(connector.grant(account, { object, level: "member" })).rejects.toMatchObject({
    kind: "permanent",
    reason: "system_denied",
  });
});

it("keeps confirmed direct members when GitHub omits team membership fields", async () => {
  const stub = createGitHubStub(now);
  const fetch: NonNullable<GitHubConnectorOptions["fetch"]> = async (url, init) => {
    if (url.pathname === "/orgs/example/teams/engineering/members") {
      return Response.json([
        { id: 11, login: "alice", inherited: false },
        { id: 12, login: "bob", role: "member" },
      ]);
    }
    return stub.fetch(url, init);
  };
  const connector = createGitHubConnector(stub, { now, fetch });

  expect(await connector.listMembers("team:example/engineering")).toEqual([
    {
      account: { externalId: "13", login: "carol" },
      attrs: { state: "pending", level: "maintainer" },
    },
    { account: { externalId: "11", login: "alice" }, attrs: {} },
  ]);
  await expect(
    connector.revoke(
      { externalId: "12", login: "bob" },
      { object: "team:example/engineering", level: "member" },
    ),
  ).rejects.toMatchObject({ kind: "permanent", reason: "system_denied" });
  expect(stub.requests.some((request) => request.startsWith("DELETE "))).toBe(false);
});

it("keeps invitations with unknown GitHub roles without a level", async () => {
  const stub = createGitHubStub(now);
  const fetch: NonNullable<GitHubConnectorOptions["fetch"]> = async (url, init) => {
    if (url.pathname.endsWith("/invitations")) {
      return Response.json([{ id: 913, login: "carol", role: "security_manager" }]);
    }
    return stub.fetch(url, init);
  };
  const connector = createGitHubConnector(stub, { now, fetch });
  const pending = {
    account: { externalId: "13", login: "carol" },
    attrs: { state: "pending" },
  } as const;

  expect(await connector.listMembers("org:example")).toContainEqual(pending);
  expect(await connector.listMembers("team:example/engineering")).toContainEqual(pending);
});

it("leaves billing managers outside GitHub organization membership management", async () => {
  const stub = createGitHubStub(now);
  const fetch: NonNullable<GitHubConnectorOptions["fetch"]> = async (url, init) => {
    if (url.pathname === "/orgs/example/memberships/bob" && init.method === "GET") {
      return Response.json({ role: "billing_manager", state: "active", user: null });
    }
    return stub.fetch(url, init);
  };
  const connector = createGitHubConnector(
    { ...stub, connection: { ...stub.connection, scope: { org: true } } },
    { now, fetch },
  );
  const account = { externalId: "12", login: "bob" };
  const ref = { object: "org:example", level: "member" };
  const failure = { kind: "permanent", reason: "system_denied" };

  await expect(connector.grant(account, ref)).rejects.toMatchObject(failure);
  await expect(connector.revoke(account, ref)).rejects.toMatchObject(failure);
  await expect(connector.disableAccount?.(account)).rejects.toMatchObject(failure);
  expect(stub.requests.some((request) => /^(PUT|DELETE) /.test(request))).toBe(false);
});
