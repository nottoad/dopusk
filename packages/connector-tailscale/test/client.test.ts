import { expect, test } from "bun:test";
import { createHeadscalePolicyClient, createTailscalePolicyClient } from "../src";

const group = { object: "group:staff" };
const account = { externalId: "New@example.com" };
const connection = { scope: { groups: ["staff"] } };
const headscale = { baseUrl: "https://headscale.example.com", ...connection };
const tailscale = { oauthClientId: "example-client", ...connection };
const empty = '{"groups":{"group:staff":[],"group:other":[]}}';

test("both clients reject out-of-scope reads and writes before credentials or HTTP", async () => {
  const calls = { token: 0, fetch: 0 };
  const fetcher = async () => {
    calls.fetch += 1;
    return new Response(null, { status: 500 });
  };
  const cloud = createTailscalePolicyClient(
    tailscale,
    async () => {
      calls.token += 1;
      return "example";
    },
    { fetch: fetcher },
  );
  const server = createHeadscalePolicyClient(headscale, "example", { fetch: fetcher });

  for (const client of [cloud, server]) {
    const ref = { object: "group:other" };
    const error = expect.objectContaining({ kind: "permanent", reason: "system_denied" });
    await expect(client.listMembers(ref.object)).rejects.toThrow(error);
    await expect(client.grant(account, ref)).rejects.toThrow(error);
    await expect(client.revoke(account, ref)).rejects.toThrow(error);
  }
  expect(calls).toEqual({ token: 0, fetch: 0 });
});

test("Tailscale sends If-Match, rereads on 412 and preserves intervening edits", async () => {
  let text = empty;
  let revision = '"first"';
  const posts: (string | null)[] = [];
  const client = createTailscalePolicyClient(tailscale, async () => "example", {
    fetch: async (url, init) => {
      expect(url.origin).toBe("https://api.tailscale.com");
      expect(init.redirect).toBe("manual");
      if (url.pathname.endsWith("/settings")) {
        return Response.json({ aclsExternallyManagedOn: false });
      }
      const headers = new Headers(init.headers);
      expect(url.pathname).toBe("/api/v2/tailnet/-/acl");
      expect(headers.get("accept")).toBe("application/hujson");
      if (init.method !== "POST") return new Response(text, { headers: { etag: revision } });

      const condition = headers.get("if-match");
      posts.push(condition);
      if (posts.length === 1) {
        text = text.replace('"group:other":[]', '"group:other":["concurrent@example.com"]');
        revision = '"second"';
      }
      if (condition !== revision) return new Response(null, { status: 412 });
      expect(headers.get("content-type")).toBe("application/hujson");
      text = String(init.body);
      return new Response(text);
    },
  });
  await expect(client.grant(account, group)).resolves.toEqual({ result: "changed" });
  await expect(client.grant(account, group)).resolves.toEqual({ result: "already" });
  expect(posts).toEqual(['"first"', '"second"']);
  expect(text).toBe(
    '{"groups":{"group:staff":["new@example.com"],"group:other":["concurrent@example.com"]}}',
  );
});

test("Tailscale classifies a persistent 412 as retryable after three conditional writes", async () => {
  const conditions: (string | null)[] = [];
  let reads = 0;
  const client = createTailscalePolicyClient(tailscale, async () => "example", {
    fetch: async (url, init) => {
      if (url.pathname.endsWith("/settings")) {
        return Response.json({ aclsExternallyManagedOn: false });
      }
      if (init.method === "POST") {
        conditions.push(new Headers(init.headers).get("if-match"));
        return new Response(null, { status: 412 });
      }
      reads += 1;
      return new Response(empty, { headers: { etag: `"${reads}"` } });
    },
  });
  await expect(client.grant(account, group)).rejects.toThrow(
    expect.objectContaining({ kind: "retryable", reason: "system_unavailable" }),
  );
  expect(conditions).toEqual(['"1"', '"2"', '"3"']);
});

test.each([
  { etag: '"first"', externallyManaged: true, kind: "permanent" },
  { etag: null, externallyManaged: false, kind: "retryable" },
  { etag: "*", externallyManaged: false, kind: "retryable" },
])(
  "Tailscale never posts without a usable ETag or to an externally managed policy (%j)",
  async ({ etag, externallyManaged, kind }) => {
    let posts = 0;
    const client = createTailscalePolicyClient(tailscale, async () => "example", {
      fetch: async (url, init) => {
        if (init.method === "POST") posts += 1;
        if (url.pathname.endsWith("/settings")) {
          return Response.json({ aclsExternallyManagedOn: externallyManaged });
        }
        return new Response(empty, { headers: etag ? { etag } : undefined });
      },
    });
    await expect(client.grant(account, group)).rejects.toThrow(expect.objectContaining({ kind }));
    expect(posts).toBe(0);
  },
);

test.each(["updatedAt", "text"])(
  "Headscale rereads before PUT and retries when %s changes",
  async (conflict) => {
    let text = empty;
    const updatedAt = "2026-12-03T00:00:00.010Z";
    const revision = "2026-12-03T00:00:00.020Z";
    const requests: string[] = [];
    let reads = 0;
    const client = createHeadscalePolicyClient(headscale, "example", {
      fetch: async (url, init) => {
        requests.push(`${init.method ?? "GET"} ${url.pathname}`);
        if (url.pathname === "/version") return Response.json({ version: "v0.29.8" });
        if (url.pathname === "/api/v1/policy/check") return Response.json({});
        if (init.method === "PUT") {
          text = JSON.parse(String(init.body)).policy;
          return Response.json({ policy: text, updatedAt: revision });
        }
        reads += 1;
        if (reads === 2 && conflict === "text")
          text = text.replace('"group:other":[]', '"group:other":["concurrent@example.com"]');
        return Response.json({
          policy: text,
          updatedAt: reads > 1 && conflict === "updatedAt" ? revision : updatedAt,
        });
      },
    });
    const localAccount = { externalId: "local-user@" };
    await expect(client.grant(localAccount, group)).resolves.toEqual({ result: "changed" });
    expect(requests).toEqual([
      "GET /api/v1/policy",
      "GET /version",
      "POST /api/v1/policy/check",
      "GET /api/v1/policy",
      "GET /api/v1/policy",
      "GET /version",
      "POST /api/v1/policy/check",
      "GET /api/v1/policy",
      "PUT /api/v1/policy",
    ]);
    expect(text).toBe(
      conflict === "text"
        ? '{"groups":{"group:staff":["local-user@"],"group:other":["concurrent@example.com"]}}'
        : '{"groups":{"group:staff":["local-user@"],"group:other":[]}}',
    );
  },
);

test.each([
  { updatedAt: null, version: "v0.29.8" },
  { updatedAt: "2026-12-03T00:00:00Z", version: "v0.29.4" },
])(
  "Headscale never writes to a file-backed or unsupported version (%j)",
  async ({ updatedAt, version }) => {
    let puts = 0;
    const client = createHeadscalePolicyClient(headscale, "example", {
      fetch: async (url, init) => {
        if (init.method === "PUT") puts += 1;
        return url.pathname === "/version"
          ? Response.json({ version })
          : Response.json({ policy: empty, updatedAt });
      },
    });
    await expect(client.grant(account, group)).rejects.toThrow(
      expect.objectContaining({ kind: "permanent", reason: "system_denied" }),
    );
    expect(puts).toBe(0);
  },
);
