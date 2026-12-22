import { expect, it } from "bun:test";
import type { ConnectionCheck, ConnectorPerson, ExternalObject } from "@dopusk/connector-kit";
import { createSentryConnector, type SentryConnectorOptions } from "../src";
import { createSentryStub } from "../testing";

const NOW = () => Date.parse("2026-12-09T10:00:00Z");
const ORG = "/api/0/organizations/example-org";
type Fetch = NonNullable<SentryConnectorOptions["fetch"]>;

function fixture(
  connection: Record<string, unknown> = {},
  respond?: (url: URL, init: RequestInit, fallback: Fetch) => Response | Promise<Response>,
) {
  const stub = createSentryStub();
  const fetch: Fetch = async (url, init) =>
    respond ? respond(url, init, stub.fetch) : stub.fetch(url, init);
  return {
    stub,
    connector: createSentryConnector(
      { connection: { ...stub.connection, ...connection }, secrets: stub.secrets },
      { fetch, now: NOW },
    ),
  };
}

const account = (objects: readonly ExternalObject[], id: string) =>
  objects.find((object) => object.kind === "account" && object.externalId === id)?.attrs;

it("snapshots the organization role, the teams and the members", async () => {
  const { stub, connector } = fixture();
  // An invitation that repeats the address of an accepted member.
  stub.members.push({
    id: "18",
    email: "BOB@example.com",
    name: "",
    orgRole: "member",
    pending: true,
    teams: [],
  });
  const objects = await connector.listObjects();

  expect(objects.filter(({ kind }) => kind === "group")).toEqual([
    { kind: "group", externalId: "orgRole", name: "Organization role", attrs: {} },
    {
      kind: "group",
      externalId: "team:backend-core",
      name: "Backend Core",
      attrs: { webUrl: "https://sentry.example.com/example-org/settings/backend-core/" },
    },
    {
      kind: "group",
      externalId: "team:frontend",
      name: "Frontend",
      attrs: { webUrl: "https://sentry.example.com/example-org/settings/frontend/" },
    },
  ]);
  expect(account(objects, "12")).toEqual({
    role: "admin",
    login: "alice@example.com",
    email: "alice@example.com",
  });
  expect(account(objects, "13")).toEqual({
    role: "member",
    login: "bob@example.com",
    email: "bob@example.com",
  });
  expect(account(objects, "14")).toEqual({
    role: "member",
    login: "carol@example.com",
    email: "carol@example.com",
    state: "pending",
  });
  expect(account(objects, "18")).toEqual({
    role: "member",
    login: "bob@example.com",
    state: "pending",
  });
});

it("takes the address of a member from the user when the member carries an empty one", async () => {
  const { connector } = fixture({}, async (url, init, fallback) => {
    const response = await fallback(url, init);
    if (url.pathname !== `${ORG}/members/`) return response;
    const members = (await response.json()) as Array<{
      id: string;
      email: string;
      user: { email?: string } | null;
    }>;
    return Response.json(
      members.map((entry) =>
        entry.id === "15"
          ? {
              ...entry,
              email: "",
              user: { id: "u15", isActive: true, email: " Dave@Example.com " },
            }
          : entry,
      ),
      { headers: response.headers },
    );
  });

  const objects = await connector.listObjects();
  expect(account(objects, "15")).toMatchObject({
    login: "dave@example.com",
    email: "dave@example.com",
  });
});

it("lists the holders of the organization role and the members of a team with their pending state", async () => {
  const { connector } = fixture();

  expect(await connector.listMembers("orgRole")).toEqual(
    expect.arrayContaining([
      { account: { externalId: "12", login: "alice@example.com" }, attrs: { level: "admin" } },
      {
        account: { externalId: "14", login: "carol@example.com" },
        attrs: { level: "member", state: "pending" },
      },
    ]),
  );
  expect(await connector.listMembers("team:backend-core")).toEqual([
    { account: { externalId: "12", login: "alice@example.com" }, attrs: {} },
    { account: { externalId: "13", login: "bob@example.com" }, attrs: {} },
  ]);
  await expect(connector.listMembers("team:missing")).rejects.toMatchObject({
    kind: "permanent",
    reason: "group_missing",
  });
  await expect(connector.listMembers("repo:example")).rejects.toMatchObject({
    kind: "permanent",
    reason: "group_missing",
  });
});

it.each<[string, ((path: string) => number | undefined) | undefined, string, ConnectionCheck]>([
  [
    "a rejected token",
    () => 401,
    "",
    {
      reachable: true,
      error: { code: "system_denied" },
      missingPermissions: ["authentication"],
      warnings: ["credentials_rejected"],
      credentialsRejected: true,
    },
  ],
  [
    "a token without team access",
    (path: string) => (path.includes("/teams/") ? 403 : undefined),
    "",
    {
      reachable: true,
      error: { code: "system_denied" },
      missingPermissions: ["groups_view"],
      warnings: [],
    },
  ],
  [
    "a token without member access",
    (path: string) => (path.endsWith("/members/") ? 403 : undefined),
    "",
    {
      reachable: true,
      error: { code: "system_denied" },
      missingPermissions: ["users_view"],
      warnings: [],
    },
  ],
  [
    "an unavailable instance",
    () => 500,
    "",
    {
      reachable: false,
      error: { code: "system_unavailable" },
      missingPermissions: [],
      warnings: ["no_response"],
    },
  ],
  [
    "another service behind the URL",
    undefined,
    "<html>",
    {
      reachable: true,
      error: { code: "system_denied" },
      missingPermissions: ["api"],
      warnings: ["unexpected_response"],
    },
  ],
])("reports %s", async (_case, status, body, expected) => {
  const { connector } = fixture({}, (url, init, fallback) => {
    const code = status?.(url.pathname);
    return code === undefined && body.length === 0
      ? fallback(url, init)
      : Response.json(body, { status: code ?? 200 });
  });

  expect(await connector.check()).toEqual(expected);
});

it("invites a missing person once and leaves an existing invitation alone", async () => {
  const { stub, connector } = fixture({ createAccounts: true });
  const ensure = connector.ensureAccount?.bind(connector);
  if (!ensure) throw new Error("Account creation is not enabled");
  const gina: ConnectorPerson = {
    login: "gina",
    email: " Gina@Example.com ",
    fullName: "Gina Guest",
  };

  expect(await ensure(gina)).toEqual({
    result: "changed",
    account: { externalId: "100", login: "gina@example.com" },
  });
  expect(await ensure(gina)).toEqual({
    result: "already",
    account: { externalId: "100", login: "gina@example.com" },
    passwordSetupPending: true,
  });
  expect(await ensure({ login: "carol", email: "carol@example.com", fullName: "Carol" })).toEqual({
    result: "already",
    account: { externalId: "14", login: "carol@example.com" },
    passwordSetupPending: true,
  });
  expect(await ensure({ login: "alice", email: "ALICE@example.com", fullName: "Alice" })).toEqual({
    result: "already",
    account: { externalId: "12", login: "alice@example.com" },
  });
  expect(stub.requests.filter((request) => request.startsWith("POST "))).toEqual([
    `POST ${ORG}/members/`,
  ]);

  await expect(
    ensure({ login: "no-email", email: undefined, fullName: "No Email" }),
  ).rejects.toMatchObject({ kind: "permanent", reason: "email_missing" });
});

it("refuses an address shared by several accepted members", async () => {
  const { stub, connector } = fixture({ createAccounts: true });
  const ensure = connector.ensureAccount?.bind(connector);
  if (!ensure) throw new Error("Account creation is not enabled");
  stub.members.push({
    id: "18",
    email: "alice@example.com",
    name: "Alice Two",
    orgRole: "member",
    teams: [],
  });

  await expect(
    ensure({ login: "alice", email: "alice@example.com", fullName: "Alice" }),
  ).rejects.toMatchObject({ kind: "permanent", reason: "email_mismatch" });
});

it("removes the member found by email when the account ID is gone", async () => {
  const { stub, connector } = fixture();
  // Sentry gives a member who was removed and added again a new ID.
  const alice = stub.members.find((entry) => entry.id === "12");
  if (!alice) throw new Error("The stub has no admin");
  alice.id = "41";
  const linked = { externalId: "12", login: "alice@example.com" };

  expect(await connector.disableAccount?.(linked)).toEqual({ result: "changed" });
  expect(stub.members.some((entry) => entry.id === "41")).toBe(false);
  expect(await connector.disableAccount?.(linked)).toEqual({
    result: "already",
    accountMissing: true,
  });
});
