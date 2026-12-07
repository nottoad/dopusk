import { expect, it } from "bun:test";
import { createGitHubConnector, type GitHubConnectorOptions } from "../src";
import { createGitHubStub } from "../testing";

it("uses email-shaped SAML identities from every page for organization accounts", async () => {
  const now = () => Date.parse("2026-01-02T03:04:05Z");
  const stub = createGitHubStub(now);
  const cursors = [null, "next-page"];
  const fetch: NonNullable<GitHubConnectorOptions["fetch"]> = async (url, init) => {
    const response = await stub.fetch(url, init);
    if (url.pathname !== "/graphql" || !response.ok) return response;

    const cursor = cursors.shift();
    const body: unknown = JSON.parse(String(init.body));
    expect(body).toMatchObject({ variables: { org: "example", cursor } });
    const hasNextPage = cursor === null;
    return Response.json({
      data: {
        organization: {
          samlIdentityProvider: {
            externalIdentities: {
              pageInfo: { hasNextPage, endCursor: hasNextPage ? "next-page" : null },
              nodes: hasNextPage
                ? [
                    { user: { databaseId: 11 }, samlIdentity: { nameId: "employee-11" } },
                    { user: null, samlIdentity: { nameId: "unclaimed@example.com" } },
                  ]
                : [{ user: { databaseId: 12 }, samlIdentity: { nameId: "Bob@example.com" } }],
            },
          },
        },
      },
    });
  };
  const connector = createGitHubConnector(stub, { now, fetch });

  const accounts = (await connector.listObjects()).filter(({ kind }) => kind === "account");
  expect(accounts.find(({ externalId }) => externalId === "12")?.attrs.email).toBe(
    "bob@example.com",
  );
  expect(accounts.find(({ externalId }) => externalId === "11")?.attrs.email).toBeUndefined();
  expect(accounts).toHaveLength(2);
  expect(cursors).toEqual([]);
});
