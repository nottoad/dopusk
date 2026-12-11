import { describe, expect, it } from "bun:test";
import { createGitLabConnector } from "../src/index";

const owner = { id: 101, username: "alice", access_level: 50 };
type Page = { status: number; body: unknown; headers: Record<string, string> };

async function diagnose(
  change: (page: Page) => void,
  reason = "system_denied",
  group = "platform",
): Promise<void> {
  const page: Page = {
    status: 200,
    body: [owner],
    headers: {
      "x-total-pages": "1",
      "x-total": "1",
      "x-page": "1",
      "x-per-page": "100",
      "x-next-page": "",
      "x-prev-page": "",
    },
  };
  change(page);
  const listRequests: string[] = [];
  const stubFetch: typeof fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/v4/user") {
        return Response.json({ id: 1, username: "admin", name: "Admin", state: "active" });
      }
      if (url.pathname === "/api/v4/users/101") {
        return Response.json({
          id: 101,
          username: "alice",
          name: "Alice",
          state: "active",
          bot: false,
        });
      }
      if (url.pathname === "/api/v4/users/102") {
        return Response.json({
          id: 102,
          username: "robot",
          name: "Robot",
          state: "active",
          bot: true,
        });
      }
      if (url.pathname === "/api/v4/groups/10" && init?.method === "GET") {
        return Response.json({ id: 10, name: "Platform", full_path: "platform" });
      }
      if (url.pathname === `/api/v4/groups/${group}/members/101` && init?.method === "DELETE") {
        return Response.json({ message: "Forbidden" }, { status: 403 });
      }
      if (url.pathname === `/api/v4/groups/${group}/members` && init?.method === "GET") {
        listRequests.push(url.search);
        return Response.json(page.body, { status: page.status, headers: page.headers });
      }
      throw new Error(`Unexpected request: ${init?.method} ${url.pathname}`);
    },
    { preconnect: fetch.preconnect },
  );
  const connector = createGitLabConnector(
    { connection: { baseUrl: "https://git.example.test" }, secrets: { tokenEnv: "test-token" } },
    { fetch: stubFetch, perPage: 1 },
  );
  await expect(
    connector.revoke(
      { externalId: "101", login: "alice" },
      { object: `group:${group}`, level: "maintainer" },
    ),
  ).rejects.toMatchObject({ kind: "permanent", reason });
  expect(listRequests).toEqual(["?per_page=100&page=1"]);
}

const noChange = () => {};

describe("last owner diagnosis requires a complete single page", () => {
  it("accepts one complete page", async () => diagnose(noChange, "last_group_owner"));

  const cases: [string, (page: Page) => void][] = [
    [
      "list request fails",
      (page) => {
        page.status = 500;
      },
    ],
    [
      "status other than 200",
      (page) => {
        page.status = 201;
      },
    ],
    [
      "non-array body",
      (page) => {
        page.body = owner;
      },
    ],
    [
      "missing total pages",
      (page) => {
        delete page.headers["x-total-pages"];
      },
    ],
    [
      "more than one page",
      (page) => {
        page.headers["x-total-pages"] = "2";
      },
    ],
    [
      "missing total",
      (page) => {
        delete page.headers["x-total"];
      },
    ],
    [
      "fractional total",
      (page) => {
        page.headers["x-total"] = "1.5";
      },
    ],
    [
      "non-integer notation for total",
      (page) => {
        page.headers["x-total"] = "1e0";
      },
    ],
    [
      "negative total",
      (page) => {
        page.headers["x-total"] = "-1";
      },
    ],
    [
      "total differs from length",
      (page) => {
        page.headers["x-total"] = "2";
      },
    ],
    [
      "more than 100 members",
      (page) => {
        page.body = [
          owner,
          ...Array.from({ length: 100 }, (_, i) => ({
            id: i + 200,
            username: `user${i}`,
            access_level: 30,
          })),
        ];
        page.headers["x-total"] = "101";
      },
    ],
    [
      "missing page",
      (page) => {
        delete page.headers["x-page"];
      },
    ],
    [
      "missing per-page",
      (page) => {
        delete page.headers["x-per-page"];
      },
    ],
    [
      "wrong per-page",
      (page) => {
        page.body = [owner, { id: 102, username: "bob", access_level: 30 }];
        page.headers["x-total"] = "2";
        page.headers["x-per-page"] = "1";
      },
    ],
    [
      "previous page",
      (page) => {
        page.headers["x-prev-page"] = "1";
      },
    ],
    [
      "next cursor",
      (page) => {
        page.headers["x-next-cursor"] = "101";
      },
    ],
    [
      "previous cursor",
      (page) => {
        page.headers["x-prev-cursor"] = "101";
      },
    ],
    [
      "legacy Links",
      (page) => {
        page.headers.links =
          '<https://git.example.test/api/v4/groups/platform/members?per_page=100&page=2>; rel="next"';
      },
    ],
    [
      "pagination next page",
      (page) => {
        page.headers["x-pagination-next-page"] = "2";
      },
    ],
    [
      "unknown page header",
      (page) => {
        page.headers["x-page-extra"] = "1";
      },
    ],
    [
      "unknown total header",
      (page) => {
        page.headers["x-total-extra"] = "1";
      },
    ],
    [
      "unknown pagination header",
      (page) => {
        page.headers["x-pagination-extra"] = "1";
      },
    ],
    [
      "last link cursor",
      (page) => {
        page.headers.link =
          '<https://git.example.test/api/v4/groups/platform/members?per_page=100&page=1&pagination=keyset&order_by=id&sort=asc&id_after=101>; rel="last"';
      },
    ],
    [
      "last link filter",
      (page) => {
        page.headers.link =
          '<https://git.example.test/api/v4/groups/platform/members?per_page=100&page=1&query=alice>; rel="last"';
      },
    ],
    [
      "last link other resource",
      (page) => {
        page.headers.link =
          '<https://git.example.test/api/v4/groups/other/members?per_page=100&page=1>; rel="last"';
      },
    ],
    [
      "last link other origin",
      (page) => {
        page.headers.link =
          '<https://other.example.test/api/v4/groups/platform/members?per_page=100&page=1>; rel="last"';
      },
    ],
    [
      "last link non-http",
      (page) => {
        page.headers.link =
          '<file:///api/v4/groups/platform/members?per_page=100&page=1>; rel="last"';
      },
    ],
    [
      "first followed by next",
      (page) => {
        page.headers.link =
          '<https://git.example.test/api/v4/groups/platform/members?per_page=100&page=1>; rel="first", <https://git.example.test/api/v4/groups/platform/members?per_page=100&page=1>; rel="next"';
      },
    ],
    [
      "duplicate first link",
      (page) => {
        page.headers.link =
          '<https://git.example.test/api/v4/groups/platform/members?per_page=100&page=1>; rel="first", <https://git.example.test/api/v4/groups/platform/members?per_page=100&page=1>; rel="first"';
      },
    ],
    [
      "duplicate last link",
      (page) => {
        page.headers.link =
          '<https://git.example.test/api/v4/groups/platform/members?per_page=100&page=1>; rel="last", <https://git.example.test/api/v4/groups/platform/members?per_page=100&page=1>; rel="last"';
      },
    ],
    [
      "empty list without target",
      (page) => {
        page.body = [];
        page.headers["x-total"] = "0";
      },
    ],
    [
      "only another bot without target",
      (page) => {
        page.body = [{ id: 102, username: "robot", access_level: 50 }];
      },
    ],
    [
      "link with another group ID",
      (page) => {
        page.headers.link =
          '<https://git.example.test/api/v4/groups/platform/members?per_page=100&page=1&id=other>; rel="last"';
      },
    ],
    [
      "link with duplicate group ID",
      (page) => {
        page.headers.link =
          '<https://git.example.test/api/v4/groups/platform/members?per_page=100&page=1&id=platform&id=platform>; rel="last"';
      },
    ],
    [
      "link with group ID and filter",
      (page) => {
        page.headers.link =
          '<https://git.example.test/api/v4/groups/platform/members?per_page=100&page=1&id=platform&query=alice>; rel="last"';
      },
    ],
    [
      "link with group ID and cursor",
      (page) => {
        page.headers.link =
          '<https://git.example.test/api/v4/groups/platform/members?per_page=100&page=1&id=platform&id_after=101>; rel="last"';
      },
    ],
    [
      "empty link",
      (page) => {
        page.headers.link = "";
      },
    ],
    [
      "duplicate mixed-case first",
      (page) => {
        page.headers.link =
          '<https://git.example.test/api/v4/groups/platform/members?per_page=100&page=1>; rel="first", <https://git.example.test/api/v4/groups/platform/members?per_page=100&page=1>; rel="FIRST"';
      },
    ],
    [
      "duplicate mixed-case last",
      (page) => {
        page.headers.link =
          '<https://git.example.test/api/v4/groups/platform/members?per_page=100&page=1>; rel="LAST", <https://git.example.test/api/v4/groups/platform/members?per_page=100&page=1>; rel="last"';
      },
    ],
    [
      "previous link",
      (page) => {
        page.headers.link =
          '<https://git.example.test/api/v4/groups/platform/members?per_page=100&page=1>; rel="prev"';
      },
    ],
    [
      "unknown link relation",
      (page) => {
        page.headers.link =
          '<https://git.example.test/api/v4/groups/platform/members?per_page=100&page=1>; rel="other"';
      },
    ],
    [
      "last link points to page two",
      (page) => {
        page.headers.link =
          '<https://git.example.test/api/v4/groups/platform/members?per_page=100&page=2>; rel="last"';
      },
    ],
    [
      "first link has wrong per-page",
      (page) => {
        page.headers.link =
          '<https://git.example.test/api/v4/groups/platform/members?per_page=1&page=1>; rel="first"';
      },
    ],
    [
      "link missing page",
      (page) => {
        page.headers.link =
          '<https://git.example.test/api/v4/groups/platform/members?per_page=100>; rel="first"';
      },
    ],
    [
      "link duplicate page",
      (page) => {
        page.headers.link =
          '<https://git.example.test/api/v4/groups/platform/members?per_page=100&page=1&page=2>; rel="last"';
      },
    ],
    [
      "link missing per-page",
      (page) => {
        page.headers.link =
          '<https://git.example.test/api/v4/groups/platform/members?page=1>; rel="first"';
      },
    ],
    [
      "link duplicate per-page",
      (page) => {
        page.headers.link =
          '<https://git.example.test/api/v4/groups/platform/members?per_page=100&per_page=1&page=1>; rel="last"';
      },
    ],
    [
      "link with invalid URL",
      (page) => {
        page.headers.link = '<not-a-url>; rel="first"';
      },
    ],
    [
      "malformed link",
      (page) => {
        page.headers.link = "broken";
      },
    ],
    [
      "wrong page",
      (page) => {
        page.headers["x-page"] = "2";
      },
    ],
    [
      "nonempty next page",
      (page) => {
        page.headers["x-next-page"] = "2";
      },
    ],
    [
      "next link",
      (page) => {
        page.headers.link =
          '<https://git.example.test/api/v4/groups/platform/members?per_page=100&page=1>; rel="next"';
      },
    ],
    [
      "duplicate member IDs",
      (page) => {
        page.body = [owner, owner];
        page.headers["x-total"] = "2";
      },
    ],
  ];
  for (const [name, change] of cases) {
    it(`retains system_denied for ${name}`, async () => diagnose(change));
  }
  it("accepts canonical first and last links", async () => {
    await diagnose((page) => {
      page.headers.link =
        '<https://git.example.test/api/v4/groups/platform/members?per_page=100&page=1>; rel="first", <https://git.example.test/api/v4/groups/platform/members?per_page=100&page=1>; rel="last"';
    }, "last_group_owner");
  });
  it("accepts GitLab links with the named group ID", async () => {
    await diagnose((page) => {
      page.headers.link =
        '<https://git.example.test/api/v4/groups/platform/members?per_page=100&page=1&id=%70latform>; rel="first", <https://git.example.test/api/v4/groups/platform/members?per_page=100&page=1&id=platform>; rel="last"';
    }, "last_group_owner");
  });
  it("accepts GitLab links with the numeric group ID", async () => {
    await diagnose(
      (page) => {
        page.headers.link =
          '<https://git.example.test/api/v4/groups/10/members?per_page=100&page=1&id=10>; rel="first", <https://git.example.test/api/v4/groups/10/members?per_page=100&page=1&id=10>; rel="last"';
      },
      "last_group_owner",
      "10",
    );
  });
  it("rejects a named ID in a numeric group request", async () => {
    await diagnose(
      (page) => {
        page.headers.link =
          '<https://git.example.test/api/v4/groups/10/members?per_page=100&page=1&id=platform>; rel="last"';
      },
      "system_denied",
      "10",
    );
  });
  it("accepts omitted optional pagination headers", async () => {
    await diagnose((page) => {
      delete page.headers["x-next-page"];
      delete page.headers["x-prev-page"];
    }, "last_group_owner");
  });
});

describe("GitLab error redaction", () => {
  it("redacts a token before truncating a non-JSON denial", async () => {
    const token = "fake-token-for-redaction-boundary";
    const prefix = token.slice(0, 12);
    const stubFetch: typeof fetch = Object.assign(
      async () => new Response(`${"x".repeat(188)}${token}`, { status: 403 }),
      { preconnect: fetch.preconnect },
    );
    const connector = createGitLabConnector(
      { connection: { baseUrl: "https://git.example.test" }, secrets: { tokenEnv: token } },
      { fetch: stubFetch },
    );
    let caught: unknown;
    try {
      await connector.revoke(
        { externalId: "101", login: "alice" },
        { object: "group:platform", level: "maintainer" },
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    if (!(caught instanceof Error)) throw new Error("Expected a denial");
    expect(caught.message).not.toContain(token);
    expect(caught.message).not.toContain(prefix);
    expect(JSON.stringify(caught)).not.toContain(token);
    expect(JSON.stringify(caught)).not.toContain(prefix);
  });
});
