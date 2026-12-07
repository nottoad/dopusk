const alice = { id: "1", name: "alice", email: "Alice@example.com", providerId: "alice-provider" };
const bob = { id: "2", name: "bob", email: "bob@example.com" };
const local = { id: "3", name: "local" };
const past = "2026-12-01T10:00:00Z";
const future = "2027-01-01T10:00:00Z";

export const now = "2026-12-03T10:00:00Z";
export const headscaleApiKey = `hskey-api-ex-ample_123-${"x".repeat(64)}`;
export const keyExpiration = "2027-02-01T10:00:00Z";

export function createHeadscaleStub({
  version = "v0.29.8",
  file = false,
  concurrentEdit = false,
  rejectPolicy = false,
  failFirstNodeExpiry,
}: {
  version?: string;
  file?: boolean;
  concurrentEdit?: boolean;
  rejectPolicy?: boolean;
  failFirstNodeExpiry?: 404 | 503;
} = {}) {
  const requests: string[] = [];
  const users = [alice, bob, local];
  const nodes = [
    { id: "10", user: alice, expiry: "0001-01-01T00:00:00Z", lastSeen: past },
    { id: "11", user: alice, expiry: future, lastSeen: now },
    { id: "12", user: alice, expiry: past },
    { id: "13", user: bob, expiry: future },
    { id: "14", user: alice, tags: ["tag:shared"], expiry: future },
    { id: "15", user: null, tags: ["tag:shared"], expiry: future },
  ];
  const preAuthKeys = [
    { id: "20", user: alice, expiration: future },
    { id: "21", user: alice, expiration: null },
    { id: "22", user: alice, expiration: past },
    { id: "23", user: bob, expiration: future },
    { id: "24", user: alice, aclTags: ["tag:shared"], expiration: future },
    { id: "25", user: null, aclTags: ["tag:shared"], expiration: future },
  ];
  let policy =
    '{"groups":{"group:staff":["local@","pending@example.com"],"group:other":[]},' +
    '"grants":[{"src":["group:staff"],"dst":["tag:internal"],"ip":["tcp:443"]}]}';
  let updatedAt = "2026-12-03T00:00:00.001Z";
  let reads = 0;
  let nodeExpiryFailure = failFirstNodeExpiry;
  const expiredKeys: string[] = [];

  function fetch(url: URL, init: RequestInit): Promise<Response> {
    const method = init.method ?? "GET";
    const route = `${method} ${url.pathname}`;
    requests.push(route);
    if (
      url.origin !== "https://headscale.example.com" ||
      init.redirect !== "manual" ||
      new Headers(init.headers).get("authorization") !== `Bearer ${headscaleApiKey}`
    ) {
      return Promise.resolve(new Response(null, { status: 401 }));
    }

    return Promise.resolve(respond(route, init));
  }

  function respond(route: string, init: RequestInit): Response {
    switch (route) {
      case "GET /version":
        return Response.json({ version });
      case "GET /api/v1/user":
        return Response.json({ users });
      case "GET /api/v1/node":
        return Response.json({ nodes });
      case "GET /api/v1/preauthkey":
        return Response.json({ preAuthKeys });
      case "GET /api/v1/apikey":
        return Response.json({
          apiKeys: [
            { prefix: "hskey-api-ex-ample_124-***", expiration: future },
            { prefix: "hskey-api-ex-ample_123-***", expiration: keyExpiration },
          ],
        });
      case "GET /api/v1/policy":
        reads += 1;
        if (concurrentEdit && reads === 2) updatedAt = "2026-12-03T00:00:00.002Z";
        return Response.json({ policy, updatedAt: file ? null : updatedAt });
      case "POST /api/v1/policy/check":
        return rejectPolicy
          ? Response.json({ code: 3, message: "policy test failed" }, { status: 400 })
          : Response.json({});
      case "PUT /api/v1/policy": {
        const body: { policy: string } = JSON.parse(String(init.body));
        policy = body.policy;
        updatedAt = "2026-12-03T00:00:00.003Z";
        return Response.json({ policy, updatedAt });
      }
      case "POST /api/v1/preauthkey/expire": {
        const { id }: { id: string } = JSON.parse(String(init.body));
        const key = preAuthKeys.find((key) => key.id === id);
        if (!key) return new Response(null, { status: 404 });
        key.expiration = now;
        expiredKeys.push(key.id);
        return Response.json({});
      }
    }

    const [, nodeId] = /^POST \/api\/v1\/node\/(\d+)\/expire$/.exec(route) ?? [];
    const node = nodes.find(({ id }) => id === nodeId);
    if (!node) return new Response(null, { status: 404 });
    if (nodeExpiryFailure !== undefined) {
      const status = nodeExpiryFailure;
      nodeExpiryFailure = undefined;
      return new Response(null, { status });
    }
    node.expiry = now;
    return Response.json({ node });
  }

  return { fetch, requests, expiredKeys };
}
