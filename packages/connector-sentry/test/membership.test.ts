import { expect, it } from "bun:test";
import type { ConnectorAccount } from "@dopusk/connector-kit";
import { createSentryConnector, type SentryConnectorOptions } from "../src";
import type { SentryExternalRef } from "../src/schema";
import { createSentryStub } from "../testing";

const NOW = () => Date.parse("2026-12-09T10:00:00Z");
const ALICE: ConnectorAccount = { externalId: "12", login: "alice@example.com" };
const DAVE: ConnectorAccount = { externalId: "15", login: "dave@example.com" };
const ORG_ROLE: SentryExternalRef = { object: "orgRole", level: "admin" };
const MEMBER_GONE = { result: "already", accountMissing: true } as const;

function fixture(
  connection: Record<string, unknown> = {},
  fetch?: SentryConnectorOptions["fetch"],
) {
  const stub = createSentryStub();
  return {
    stub,
    connector: createSentryConnector(
      { connection: { ...stub.connection, ...connection }, secrets: stub.secrets },
      { fetch: fetch ?? stub.fetch, now: NOW },
    ),
  };
}

const member = (stub: ReturnType<typeof createSentryStub>, id: string) =>
  stub.members.find((entry) => entry.id === id);

function leave(stub: ReturnType<typeof createSentryStub>, id: string): void {
  const index = stub.members.findIndex((entry) => entry.id === id);
  if (index !== -1) stub.members.splice(index, 1);
}

it("adds and removes a team membership idempotently", async () => {
  const { stub, connector } = fixture();
  const ref: SentryExternalRef = { object: "team:frontend" };

  expect(await connector.grant(DAVE, ref)).toEqual({ result: "changed" });
  expect(await connector.grant(DAVE, ref)).toEqual({ result: "already" });
  expect(member(stub, "15")?.teams).toEqual(["frontend"]);
  expect(await connector.revoke(DAVE, ref)).toEqual({ result: "changed" });
  expect(await connector.revoke(DAVE, ref)).toEqual({ result: "already" });
  expect(member(stub, "15")?.teams).toEqual([]);
  expect(stub.requests.filter((request) => request.startsWith("PUT "))).toEqual([]);
});

it("marks a grant to an invitation that is still pending", async () => {
  const { connector } = fixture();

  expect(
    await connector.grant(
      { externalId: "14", login: "carol@example.com" },
      { object: "team:frontend" },
    ),
  ).toEqual({ result: "changed", details: { invitation: true } });
});

it("creates the base organization membership before the first team when account creation is on", async () => {
  const missing: ConnectorAccount = { externalId: "999", login: "Gina@example.com" };
  const creation = fixture({ createAccounts: true });
  expect(await creation.connector.grant(missing, { object: "team:backend-core" })).toEqual({
    result: "changed",
    details: { invitation: true },
    resolvedAccount: { externalId: "100", login: "gina@example.com" },
  });
  expect(creation.stub.members.at(-1)).toMatchObject({
    email: "gina@example.com",
    orgRole: "member",
    pending: true,
    teams: ["backend-core"],
  });

  const linkOnly = fixture();
  await expect(
    linkOnly.connector.grant(missing, { object: "team:backend-core" }),
  ).rejects.toMatchObject({
    kind: "permanent",
    reason: "account_missing",
  });
});

it("releases an organization role down to the base role while the member keeps a team", async () => {
  const { stub, connector } = fixture();

  expect(await connector.revoke(ALICE, ORG_ROLE)).toEqual({ result: "changed" });
  expect(member(stub, "12")).toMatchObject({ orgRole: "member", teams: ["backend-core"] });
  expect(await connector.revoke(ALICE, ORG_ROLE)).toEqual({ result: "already" });
});

it("removes a member without teams from the organization when the organization role is released", async () => {
  const { stub, connector } = fixture();

  expect(await connector.revoke(DAVE, ORG_ROLE)).toEqual({ result: "changed" });
  expect(member(stub, "15")).toBeUndefined();
  expect(await connector.revoke(DAVE, ORG_ROLE)).toEqual(MEMBER_GONE);
  expect(await connector.revoke(DAVE, { object: "team:frontend" })).toEqual(MEMBER_GONE);
});

it("invites a member with the granted role in one request", async () => {
  const { stub, connector } = fixture({ createAccounts: true });

  expect(
    await connector.grant(
      { externalId: "997", login: "second-owner@example.com" },
      { object: "orgRole", level: "owner" },
    ),
  ).toEqual({
    result: "changed",
    details: { invitation: true },
    resolvedAccount: { externalId: "100", login: "second-owner@example.com" },
  });
  expect(stub.requests.filter((request) => !request.startsWith("GET "))).toEqual([
    "POST /api/0/organizations/example-org/members/",
  ]);
  expect(stub.members.at(-1)).toMatchObject({
    email: "second-owner@example.com",
    orgRole: "owner",
    pending: true,
  });
});

it("applies the granted organization role inside the allowed range", async () => {
  const { stub, connector } = fixture();

  expect(await connector.grant(ALICE, { object: "orgRole", level: "owner" })).toEqual({
    result: "changed",
  });
  expect(member(stub, "12")?.orgRole).toBe("owner");
  expect(await connector.grant(ALICE, { object: "orgRole", level: "owner" })).toEqual({
    result: "already",
  });
  await expect(
    connector.grant(
      ALICE,
      { object: "orgRole", level: "admin", maxLevel: "admin" },
      { level: "manager" },
    ),
  ).rejects.toMatchObject({ kind: "permanent", reason: "role_missing" });
  await expect(
    connector.grant(ALICE, { object: "team:frontend" }, { level: "member" }),
  ).rejects.toMatchObject({ kind: "permanent", reason: "role_missing" });
});

it("never demotes or removes the last owner who accepted the invitation", async () => {
  const { stub, connector } = fixture();
  stub.members.push({
    id: "19",
    email: "owner-invite@example.com",
    name: "Owner Invite",
    orgRole: "owner",
    pending: true,
    teams: [],
  });
  const olivia: ConnectorAccount = { externalId: "10", login: "olivia@example.com" };
  const ollie: ConnectorAccount = { externalId: "11", login: "ollie@example.com" };
  expect(await connector.revoke(olivia, ORG_ROLE)).toEqual({ result: "changed" });

  const protection = { kind: "permanent", reason: "protected_account" };
  const writes = stub.requests.filter((request) => /^(PUT|DELETE) /.test(request)).length;
  await expect(connector.revoke(ollie, ORG_ROLE)).rejects.toMatchObject(protection);
  await expect(connector.grant(ollie, { object: "orgRole", level: "admin" })).rejects.toMatchObject(
    protection,
  );
  await expect(connector.disableAccount?.(ollie)).rejects.toMatchObject(protection);
  expect(stub.requests.filter((request) => /^(PUT|DELETE) /.test(request))).toHaveLength(writes);
  expect(member(stub, "11")?.orgRole).toBe("owner");
  expect(await connector.grant(ollie, { object: "team:frontend" })).toEqual({ result: "changed" });
});

it("keeps protected accounts and unmanaged roles out of organization changes", async () => {
  const { stub, connector } = fixture({
    protectedAccounts: ["12", "Dave@Example.com"],
  });
  stub.members.push({
    id: "18",
    email: "billing@example.com",
    name: "Billing",
    orgRole: "billing",
    teams: [],
  });
  const billing: ConnectorAccount = { externalId: "18", login: "billing@example.com" };

  await expect(connector.revoke(ALICE, ORG_ROLE)).rejects.toMatchObject({
    kind: "permanent",
    reason: "protected_account",
  });
  await expect(
    connector.grant(ALICE, { object: "orgRole", level: "member" }),
  ).rejects.toMatchObject({
    kind: "permanent",
    reason: "protected_account",
  });
  expect(await connector.revoke(ALICE, { object: "team:backend-core" })).toEqual({
    result: "changed",
  });
  await expect(connector.disableAccount?.(DAVE)).rejects.toMatchObject({
    kind: "permanent",
    reason: "protected_account",
  });
  await expect(connector.revoke(billing, ORG_ROLE)).rejects.toMatchObject({
    kind: "permanent",
    reason: "system_denied",
  });
  await expect(connector.disableAccount?.(billing)).rejects.toMatchObject({
    kind: "permanent",
    reason: "system_denied",
  });
  expect(stub.requests.filter((request) => /^(PUT|DELETE) /.test(request))).toEqual([
    "DELETE /api/0/organizations/example-org/members/12/teams/backend-core/",
  ]);
});

it("reads the teams of a member from the team lists when the member response names none", async () => {
  const { stub, connector } = fixture({}, async (url, init) => {
    const response = await stub.fetch(url, init);
    return url.pathname === "/api/0/organizations/example-org/members/12/"
      ? Response.json({ ...(await response.json()), teamRoles: undefined })
      : response;
  });

  expect(await connector.revoke(ALICE, ORG_ROLE)).toEqual({ result: "changed" });
  expect(member(stub, "12")).toMatchObject({ orgRole: "member", teams: ["backend-core"] });
});

it("counts only accepted and active owners and heeds the last-owner flag of Sentry", async () => {
  const { stub, connector } = fixture();
  // Olivia leaves, and a suspended owner cannot take her place.
  stub.members.splice(
    stub.members.findIndex((entry) => entry.id === "10"),
    1,
  );
  stub.members.push({
    id: "20",
    email: "suspended@example.com",
    name: "Suspended Owner",
    orgRole: "owner",
    suspended: true,
    teams: [],
  });
  const ollie: ConnectorAccount = { externalId: "11", login: "ollie@example.com" };
  const protection = { kind: "permanent", reason: "protected_account" };

  await expect(connector.disableAccount?.(ollie)).rejects.toMatchObject(protection);

  // A second accepted owner releases the first one.
  stub.members.push({
    id: "21",
    email: "second@example.com",
    name: "Second Owner",
    orgRole: "owner",
    teams: [],
  });
  expect(await connector.disableAccount?.(ollie)).toEqual({ result: "changed" });
  expect(member(stub, "11")).toBeUndefined();

  // The flag of Sentry alone protects as well.
  stub.members.push({
    id: "11",
    email: "ollie@example.com",
    name: "Ollie Owner",
    orgRole: "owner",
    teams: [],
  });
  const flagged = fixture({}, async (url, init) => {
    const response = await stub.fetch(url, init);
    return url.pathname === "/api/0/organizations/example-org/members/11/"
      ? Response.json({ ...(await response.json()), isOnlyOwner: true })
      : response;
  });
  await expect(flagged.connector.disableAccount?.(ollie)).rejects.toMatchObject(protection);
  expect(member(flagged.stub, "11")?.orgRole).toBe("owner");
});

it("refuses a protected address before inviting an unknown member", async () => {
  const { stub, connector } = fixture({
    createAccounts: true,
    protectedAccounts: ["Absent@Example.com"],
  });

  await expect(
    connector.grant({ externalId: "998", login: "absent@example.com" }, { object: "orgRole" }),
  ).rejects.toMatchObject({ kind: "permanent", reason: "protected_account" });
  expect(stub.requests.filter((request) => !request.startsWith("GET "))).toEqual([]);
  expect(stub.members.some((entry) => entry.email === "absent@example.com")).toBe(false);
});

it("ensures no protected account for an organization role", async () => {
  const { stub, connector } = fixture({
    createAccounts: true,
    protectedAccounts: ["Absent@Example.com", "997", "998"],
  });
  const ensure = (email: string, account?: ConnectorAccount, ref?: SentryExternalRef) =>
    connector.ensureAccount?.({ login: "absent", email, fullName: "Absent" }, { ref, account });
  const refused: [string, ConnectorAccount][] = [
    ["absent@example.com", { externalId: "999" }],
    ["new@example.com", { externalId: "998" }],
    ["new@example.com", { externalId: "999", previousExternalIds: ["997"] }],
  ];

  for (const [email, account] of refused) {
    await expect(ensure(email, account, ORG_ROLE)).rejects.toMatchObject({
      kind: "permanent",
      reason: "protected_account",
    });
  }
  expect(stub.requests).toEqual([]);

  // Protection covers organization changes: a team and a plain account are still given.
  const gone: ConnectorAccount = { externalId: "998" };
  expect(await ensure("absent@example.com", gone, { object: "team:frontend" })).toMatchObject({
    result: "changed",
  });
  expect(await ensure("absent@example.com")).toMatchObject({ result: "already" });
  expect(stub.members.at(-1)).toMatchObject({ email: "absent@example.com", orgRole: "member" });
});

it("releases an owner who is suspended or still invited without another owner", async () => {
  const { stub, connector } = fixture();
  // Ollie is the only owner left: suspended first, then invited again.
  stub.members.splice(
    stub.members.findIndex((entry) => entry.id === "10"),
    1,
  );
  const ollie = member(stub, "11");
  if (!ollie) throw new Error("The stub has no owner");
  ollie.suspended = true;
  const ollieAccount: ConnectorAccount = { externalId: "11", login: "ollie@example.com" };

  expect(await connector.disableAccount?.(ollieAccount)).toEqual({ result: "changed" });
  stub.members.push({
    id: "19",
    email: "ollie@example.com",
    name: "Ollie Owner",
    orgRole: "owner",
    pending: true,
    teams: [],
  });
  expect(
    await connector.revoke({ externalId: "19", login: "ollie@example.com" }, ORG_ROLE),
  ).toEqual({ result: "changed" });
  expect(stub.members.some((entry) => entry.orgRole === "owner")).toBe(false);
});

// Sentry gives a member who was removed and added again a new ID.
function addedAgain(stub: ReturnType<typeof createSentryStub>) {
  const alice = member(stub, "12");
  if (!alice) throw new Error("The stub has no admin");
  alice.id = "41";
  return alice;
}

it("names the member it reached when the requested ID is gone", async () => {
  const { stub, connector } = fixture();
  addedAgain(stub);
  const resolvedAccount = { externalId: "41", login: "alice@example.com" };

  for (const ref of [{ object: "orgRole", level: "owner" }, { object: "team:frontend" }] as const) {
    expect(await connector.grant(ALICE, ref)).toEqual({ result: "changed", resolvedAccount });
    expect(await connector.grant(ALICE, ref)).toEqual({ result: "already", resolvedAccount });
  }
});

it("revokes from the member found by email when the requested ID is gone", async () => {
  const { stub, connector } = fixture();
  addedAgain(stub);
  const team: SentryExternalRef = { object: "team:backend-core" };

  expect(await connector.revoke(ALICE, ORG_ROLE)).toEqual({ result: "changed" });
  expect(member(stub, "41")).toMatchObject({ orgRole: "member", teams: ["backend-core"] });
  expect(await connector.revoke(ALICE, team)).toEqual({ result: "changed" });
  expect(member(stub, "41")?.teams).toEqual([]);
  expect(await connector.revoke(ALICE, ORG_ROLE)).toEqual({ result: "changed" });
  expect(member(stub, "41")).toBeUndefined();
  expect(await connector.revoke(ALICE, ORG_ROLE)).toEqual(MEMBER_GONE);
  expect(await connector.revoke(ALICE, team)).toEqual(MEMBER_GONE);
});

it("protects the member found by email under a protected ID", async () => {
  const { stub, connector } = fixture({ protectedAccounts: ["41"] });
  addedAgain(stub);
  const protection = { kind: "permanent", reason: "protected_account" };

  await expect(connector.revoke(ALICE, ORG_ROLE)).rejects.toMatchObject(protection);
  await expect(connector.disableAccount?.(ALICE)).rejects.toMatchObject(protection);
  expect(member(stub, "41")?.orgRole).toBe("admin");
});

it("fails instead of reporting an absent member when the address is ambiguous", async () => {
  const { stub, connector } = fixture();
  const alice = addedAgain(stub);
  stub.members.push({ ...alice, id: "42" });
  const ambiguity = { kind: "permanent", reason: "email_mismatch" };

  await expect(connector.revoke(ALICE, ORG_ROLE)).rejects.toMatchObject(ambiguity);
  await expect(connector.disableAccount?.(ALICE)).rejects.toMatchObject(ambiguity);
  expect(stub.requests.filter((request) => /^(PUT|DELETE) /.test(request))).toEqual([]);
});

it("resolves the member by ID, then by address, without changing anything", async () => {
  const { stub, connector } = fixture();
  const resolve = (account: ConnectorAccount) => connector.resolveAccount?.(account);

  expect(await resolve(ALICE)).toEqual({ externalId: "12", login: "alice@example.com" });
  const alice = addedAgain(stub);
  expect(await resolve(ALICE)).toEqual({ externalId: "41", login: "alice@example.com" });
  expect(await resolve({ externalId: "999", login: "nobody@example.com" })).toBeNull();
  stub.members.push({ ...alice, id: "42" });
  await expect(resolve(ALICE)).rejects.toMatchObject({
    kind: "permanent",
    reason: "email_mismatch",
  });
  expect(stub.requests.filter((request) => !request.startsWith("GET "))).toEqual([]);
});

it("lists no members for a login that is not an address", async () => {
  const { stub, connector } = fixture();

  for (const login of ["   ", "not-an-email"]) {
    const account: ConnectorAccount = { externalId: "999", login };
    expect(await connector.resolveAccount?.(account)).toBeNull();
    expect(await connector.revoke(account, ORG_ROLE)).toEqual(MEMBER_GONE);
    expect(await connector.disableAccount?.(account)).toEqual(MEMBER_GONE);
  }
  expect([...new Set(stub.requests)]).toEqual([
    "GET /api/0/organizations/example-org/members/999/",
  ]);
});

it("never looks up an address for a call held to its exact ID", async () => {
  const { stub, connector } = fixture();
  addedAgain(stub);
  const pinned: ConnectorAccount = { ...ALICE, exactIdOnly: true };

  expect(await connector.resolveAccount?.(pinned)).toBeNull();
  expect(await connector.revoke(pinned, ORG_ROLE)).toEqual(MEMBER_GONE);
  expect(await connector.disableAccount?.(pinned)).toEqual(MEMBER_GONE);
  await expect(connector.grant(pinned, ORG_ROLE)).rejects.toMatchObject({
    kind: "permanent",
    reason: "account_missing",
  });
  expect([...new Set(stub.requests)]).toEqual(["GET /api/0/organizations/example-org/members/12/"]);
  expect(member(stub, "41")?.orgRole).toBe("admin");

  // Nor does it invite in place of the member it was held to; a call without an ID still does.
  const creation = fixture({ createAccounts: true });
  const gina: ConnectorAccount = { externalId: "999", login: "gina@example.com" };
  for (const ref of [ORG_ROLE, { object: "team:frontend" }]) {
    await expect(
      creation.connector.grant({ ...gina, exactIdOnly: true }, ref),
    ).rejects.toMatchObject({ kind: "retryable", reason: "account_missing" });
  }
  expect([...new Set(creation.stub.requests)]).toEqual([
    "GET /api/0/organizations/example-org/members/999/",
  ]);
  expect(await creation.connector.grant(gina, ORG_ROLE)).toEqual({
    result: "changed",
    details: { invitation: true },
    resolvedAccount: { externalId: "100", login: "gina@example.com" },
  });
});

it("reports a member who disappears between the read and the removal as gone", async () => {
  const { stub, connector } = fixture({}, async (url, init) => {
    if (init.method === "DELETE") {
      stub.members.splice(
        stub.members.findIndex((entry) => entry.id === "15"),
        1,
      );
    }
    return await stub.fetch(url, init);
  });
  const dave = member(stub, "15");
  if (!dave) throw new Error("The stub has no member without teams");

  expect(await connector.revoke(DAVE, ORG_ROLE)).toEqual(MEMBER_GONE);
  stub.members.push(dave);
  expect(await connector.disableAccount?.(DAVE)).toEqual(MEMBER_GONE);
  expect(stub.requests.filter((request) => request.startsWith("DELETE "))).toHaveLength(2);
});

it("tells a member who left during a team removal from a lost membership or team", async () => {
  let leaves = true;
  const { stub, connector } = fixture({}, async (url, init) => {
    if (init.method === "DELETE" && leaves) leave(stub, "12");
    return await stub.fetch(url, init);
  });
  const team: SentryExternalRef = { object: "team:backend-core" };
  const alice = member(stub, "12");
  if (!alice) throw new Error("The stub has no admin");

  expect(await connector.revoke(ALICE, team)).toEqual(MEMBER_GONE);

  leaves = false;
  stub.members.push({ ...alice, teams: [] });
  expect(await connector.revoke(ALICE, team)).toEqual({ result: "already" });
  stub.teams.splice(0);
  expect(await connector.revoke(ALICE, team)).toEqual({ result: "already" });
});

it("reports a member who leaves before their role is released as gone", async () => {
  let leaves = false;
  const { stub, connector } = fixture({}, async (url, init) => {
    if (init.method !== "PUT") return await stub.fetch(url, init);
    if (leaves) leave(stub, "12");
    return Response.json({ detail: "Not found" }, { status: 404 });
  });

  await expect(connector.revoke(ALICE, ORG_ROLE)).rejects.toMatchObject({
    kind: "permanent",
    reason: "account_missing",
  });
  leaves = true;
  expect(await connector.revoke(ALICE, ORG_ROLE)).toEqual(MEMBER_GONE);
});

it("sends no write once the signal of the call has aborted", async () => {
  const missing: ConnectorAccount = { externalId: "999", login: "gina@example.com" };
  const team: SentryExternalRef = { object: "team:backend-core" };
  const guest = { login: "gina", email: "gina@example.com", fullName: "Gina Guest" };
  let attempt = new AbortController();
  const { stub, connector } = fixture({ createAccounts: true }, async (url, init) => {
    const response = await stub.fetch(url, init);
    // Every write follows this read; an invitation looks the address up after the ID.
    if (!url.pathname.endsWith("/members/999/")) attempt.abort();
    return response;
  });
  const calls = [
    (signal: AbortSignal) => connector.grant(DAVE, team, { signal }),
    (signal: AbortSignal) => connector.grant(DAVE, ORG_ROLE, { signal }),
    (signal: AbortSignal) => connector.grant(missing, team, { signal }),
    (signal: AbortSignal) => connector.revoke(ALICE, team, { signal }),
    (signal: AbortSignal) => connector.revoke(ALICE, ORG_ROLE, { signal }),
    (signal: AbortSignal) => connector.revoke(DAVE, ORG_ROLE, { signal }),
    (signal: AbortSignal) => connector.disableAccount?.(DAVE, { signal }),
    (signal: AbortSignal) => connector.ensureAccount?.(guest, { signal }),
  ];

  for (const call of calls) {
    attempt = new AbortController();
    await expect(call(attempt.signal)).rejects.toMatchObject({
      kind: "retryable",
      reason: "system_unavailable",
    });
  }
  expect(stub.requests.filter((request) => !request.startsWith("GET "))).toEqual([]);
});

it("ends a request in flight when the signal of the call aborts", async () => {
  const attempt = new AbortController();
  const { stub, connector } = fixture({}, async (url, init) => {
    attempt.abort();
    init.signal?.throwIfAborted();
    return await stub.fetch(url, init);
  });

  const { signal } = attempt;
  await expect(connector.resolveAccount?.(DAVE, { signal })).rejects.toMatchObject({
    kind: "retryable",
    reason: "system_unavailable",
  });
});

it("refuses a member answered under another ID than the requested one", async () => {
  const { stub, connector } = fixture({}, async (url, init) => {
    const response = await stub.fetch(url, init);
    return url.pathname === "/api/0/organizations/example-org/members/12/"
      ? Response.json({ ...(await response.json()), id: "15" })
      : response;
  });
  const mismatch = { kind: "permanent", reason: "email_mismatch" };

  await expect(connector.resolveAccount?.(ALICE)).rejects.toMatchObject(mismatch);
  await expect(connector.grant(ALICE, { object: "orgRole", level: "owner" })).rejects.toMatchObject(
    mismatch,
  );
  await expect(connector.revoke(ALICE, ORG_ROLE)).rejects.toMatchObject(mismatch);
  await expect(connector.disableAccount?.(ALICE)).rejects.toMatchObject(mismatch);
  expect(stub.requests.filter((request) => /^(DELETE|POST|PUT) /.test(request))).toEqual([]);
});

it("protects the member reached under another ID than a protected stored one", async () => {
  const { stub, connector } = fixture({ protectedAccounts: ["12"] });
  addedAgain(stub);
  const reached: ConnectorAccount = {
    externalId: "41",
    login: "alice@example.com",
    exactIdOnly: true,
    previousExternalIds: ["7", "12"],
  };
  const protection = { kind: "permanent", reason: "protected_account" };

  await expect(
    connector.grant(reached, { object: "orgRole", level: "owner" }),
  ).rejects.toMatchObject(protection);
  await expect(connector.revoke(reached, ORG_ROLE)).rejects.toMatchObject(protection);
  await expect(connector.disableAccount?.(reached)).rejects.toMatchObject(protection);
  expect(stub.requests.filter((request) => /^(DELETE|POST|PUT) /.test(request))).toEqual([]);
  expect(member(stub, "41")?.orgRole).toBe("admin");
});
