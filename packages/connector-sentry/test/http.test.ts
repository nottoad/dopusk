import { expect, it } from "bun:test";
import { ConnectorSecretRejectedError } from "@dopusk/connector-kit";
import { createSentryConnector, nextCursor, type SentryConnectorOptions } from "../src";
import { createSentryStub } from "../testing";

const NOW = Date.parse("2026-12-09T10:00:00Z");
const ORG = "/api/0/organizations/example-org/";
const MEMBERS = "https://sentry.example.com/api/0/organizations/example-org/members/";

type Fetch = NonNullable<SentryConnectorOptions["fetch"]>;
type Stub = ReturnType<typeof createSentryStub>;

// The stub answers everything except what `respond` takes over.
function intercept(
  respond: (url: URL, init: RequestInit, fallback: Fetch) => Response | Promise<Response>,
) {
  const stub = createSentryStub();
  const requested: URL[] = [];
  const fetch: Fetch = async (url, init) => {
    requested.push(url);
    return respond(url, init, stub.fetch);
  };
  const connector = createSentryConnector(stub, { fetch, now: () => NOW });
  return { stub, connector, requested };
}

function link(target: string, results: string, cursor?: string, rel = "next"): string {
  return `<${target}>; rel="${rel}"; results="${results}"${cursor === undefined ? "" : `; cursor="${cursor}"`}`;
}

it("follows a next link only while it reports results and takes nothing but its cursor", () => {
  const url = new URL(MEMBERS);
  const previous = link(`${MEMBERS}?cursor=0:0:1`, "false", "0:0:1", "previous");
  expect(
    nextCursor(
      `${previous}, <${MEMBERS}?cursor=0%3A100%3A0&per_page=1>; rel="next"; results="true"; cursor="0:100:0"`,
      url,
    ),
  ).toBe("0:100:0");
  expect(nextCursor(link(`${MEMBERS}?cursor=0:0:1`, "false", "0:0:1"), url)).toBeUndefined();
  expect(nextCursor(null, url)).toBeUndefined();
});

it.each([
  [
    "a foreign host",
    () =>
      link("https://other.example.net/api/0/organizations/example-org/members/", "true", "1:1:0"),
    1,
  ],
  [
    "another path",
    () => link("https://sentry.example.com/api/0/teams/example-org/x/members/", "true", "1:1:0"),
    1,
  ],
  ["no cursor", () => link(MEMBERS, "true"), 1],
  [
    "a cursor seen before",
    (cursor: string) => link(`${MEMBERS}?cursor=${cursor}`, "true", cursor),
    2,
  ],
])(
  "fails a list whose next link names %s instead of requesting it",
  async (_case, header, requests) => {
    const { connector, requested } = intercept((url, init, fallback) => {
      const cursor = url.searchParams.get("cursor") ?? "0:1:0";
      return url.pathname === ORG
        ? fallback(url, init)
        : Response.json([{ id: "1", email: "one@example.com", orgRole: "member" }], {
            headers: { link: header(cursor) },
          });
    });

    await expect(connector.listMembers("orgRole")).rejects.toMatchObject({
      kind: "retryable",
      reason: "system_unavailable",
    });
    expect(requested).toHaveLength(requests);
    expect(requested.every((url) => url.origin === "https://sentry.example.com")).toBe(true);
  },
);

it("fails a list that never ends instead of following new cursors forever", async () => {
  const { connector, requested } = intercept((url, init, fallback) => {
    const page = Number(url.searchParams.get("cursor") ?? "0") + 1;
    return url.pathname === ORG
      ? fallback(url, init)
      : Response.json(
          Array.from({ length: 100 }, (_, index) => ({
            id: String(page * 1000 + index),
            email: `member-${index}@example.com`,
            orgRole: "member",
          })),
          { headers: { link: link(`${MEMBERS}?cursor=${page}`, "true", String(page)) } },
        );
  });

  await expect(connector.listMembers("orgRole")).rejects.toMatchObject({
    kind: "retryable",
    reason: "system_unavailable",
  });
  expect(requested.length).toBeLessThan(1_100);
});

it("reads every page into one list and asks for the next page with the cursor on the local URL", async () => {
  const stub = createSentryStub({ pageSize: 3 });
  const connector = createSentryConnector(stub, { fetch: stub.fetch, now: () => NOW });

  expect(await connector.listMembers("orgRole")).toHaveLength(stub.members.length);
  expect(stub.requests).toEqual([
    `GET ${ORG}members/?per_page=100`,
    `GET ${ORG}members/?per_page=100&cursor=3%3A3%3A0`,
    `GET ${ORG}members/?per_page=100&cursor=6%3A3%3A0`,
  ]);
});

it.each<[string, number, Record<string, string>, number]>([
  [
    "a quota that resets later",
    429,
    { "x-sentry-rate-limit-reset": String(NOW / 1000 + 120) },
    120_000,
  ],
  [
    "Retry-After",
    429,
    { "retry-after": "30", "x-sentry-rate-limit-reset": String(NOW / 1000 - 5) },
    30_000,
  ],
  [
    "an exhausted concurrent quota",
    403,
    { "x-sentry-rate-limit-concurrentremaining": "0" },
    60_000,
  ],
])(
  "reports a rate limit (%s) as retryable with its delay",
  async (_case, status, headers, delay) => {
    const { connector } = intercept((url, init, fallback) =>
      url.pathname === ORG ? new Response(null, { status, headers }) : fallback(url, init),
    );

    await expect(connector.listObjects()).rejects.toMatchObject({
      kind: "retryable",
      reason: "system_unavailable",
      retryAfterMs: delay,
    });
  },
);

it.each<[string, number, Record<string, string>, string, string, string, string | undefined]>([
  [
    "a forbidden call",
    403,
    { "content-type": "application/json" },
    '{"detail":"You do not have permission to set that org-level role"}',
    "permanent",
    "system_denied",
    "You do not have permission to set that org-level role",
  ],
  ["a server error", 503, {}, "", "retryable", "system_unavailable", undefined],
  [
    "a redirect",
    307,
    { location: "https://us.sentry.io/api/0/" },
    "",
    "permanent",
    "system_denied",
    "redirected",
  ],
  ["a rejected token", 401, {}, "", "permanent", "system_denied", undefined],
])("classifies %s", async (_case, status, headers, body, kind, reason, message) => {
  const { connector } = intercept((url, init, fallback) =>
    url.pathname === ORG ? new Response(body || null, { status, headers }) : fallback(url, init),
  );

  const failure = connector.listObjects();
  await expect(failure).rejects.toMatchObject({ kind, reason });
  if (status === 401) await expect(failure).rejects.toBeInstanceOf(ConnectorSecretRejectedError);
  if (message) await expect(failure).rejects.toThrow(message);
});

it("treats an accepted join request as a denial to grant a team membership", async () => {
  const { connector } = intercept((url, init, fallback) =>
    init.method === "POST" && url.pathname.endsWith("/teams/frontend/")
      ? new Response(null, { status: 202 })
      : fallback(url, init),
  );

  await expect(
    connector.grant({ externalId: "15", login: "dave@example.com" }, { object: "team:frontend" }),
  ).rejects.toMatchObject({ kind: "permanent", reason: "system_denied" });
});

it("rejects the credentials when no token is configured", async () => {
  const stub: Stub = createSentryStub();
  const connector = createSentryConnector(
    { connection: stub.connection, secrets: {} },
    { fetch: stub.fetch },
  );

  await expect(connector.check()).rejects.toBeInstanceOf(ConnectorSecretRejectedError);
  expect(stub.requests).toEqual([]);
});
