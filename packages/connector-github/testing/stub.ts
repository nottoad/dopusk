import { generateKeyPairSync, verify } from "node:crypto";
import type { GitHubConnectorOptions } from "../src";

const INSTALLATION_ID = 101;
const CLIENT_ID = "Iv1.example";
const READ_TOKEN = "test-installation-read";
const WRITE_TOKEN = "test-installation-write";

interface Membership<Role> {
  readonly role: Role;
  readonly state: "active" | "pending";
}

type OrgMembership = Membership<"member" | "admin">;
type TeamMembership = Membership<"member" | "maintainer">;

export function createGitHubStub(now: () => number, failOnPage?: number) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const requests: string[] = [];
  const json = (body: unknown, status = 200) => Response.json(body, { status });
  const alice = { id: 11, login: "alice" };
  const bob = { id: 12, login: "bob" };
  const carol = { id: 13, login: "carol" };
  const dave = { id: 14, login: "dave" };
  const users = [alice, bob, carol, dave];
  const engineering = {
    name: "Engineering",
    slug: "engineering",
    html_url: "https://github.example.com/orgs/example/teams/engineering",
  };
  const operations = {
    name: "Operations",
    slug: "operations",
    html_url: "https://github.example.com/orgs/example/teams/operations",
  };
  const teams = [engineering, operations];
  const org = new Map<number, OrgMembership>([
    [alice.id, { state: "active", role: "admin" }],
    [bob.id, { state: "active", role: "member" }],
    [carol.id, { state: "pending", role: "member" }],
  ]);
  const teamMemberships = new Map<string, Map<number, TeamMembership>>([
    [
      engineering.slug,
      new Map([
        [alice.id, { state: "active", role: "maintainer" }],
        [carol.id, { state: "pending", role: "maintainer" }],
      ]),
    ],
    [operations.slug, new Map()],
  ]);

  function isAppJwt(authorization: string | null): boolean {
    const bearer = authorization?.replace(/^Bearer /, "");
    const [header, claims, signature] = bearer?.split(".") ?? [];
    if (!header || !claims || !signature) return false;
    return (
      Buffer.from(header, "base64url").toString() ===
        JSON.stringify({ alg: "RS256", typ: "JWT" }) &&
      Buffer.from(claims, "base64url").toString() ===
        JSON.stringify({
          iss: CLIENT_ID,
          iat: Math.floor(now() / 1000) - 60,
          exp: Math.floor(now() / 1000) + 540,
        }) &&
      verify(
        "RSA-SHA256",
        Buffer.from(`${header}.${claims}`),
        publicKey,
        Buffer.from(signature, "base64url"),
      )
    );
  }

  function invitations(memberships: ReadonlyMap<number, Membership<string>>) {
    return users.flatMap((user) =>
      memberships.get(user.id)?.state === "pending"
        ? [{ id: 900 + user.id, login: user.login, role: "direct_member" }]
        : [],
    );
  }

  function paged(url: URL, body: unknown[]): Response {
    if (failOnPage === undefined) return json(body);
    const page = Number(url.searchParams.get("page") ?? 1);
    if (page === failOnPage) return json({}, 503);
    const next = new URL(url);
    next.searchParams.set("page", String(page + 1));
    return Response.json(body, { headers: { link: `<${next}>; rel="next"` } });
  }

  function role(body: RequestInit["body"]): "member" | "maintainer" | undefined {
    if (body === JSON.stringify({ role: "member" })) return "member";
    if (body === JSON.stringify({ role: "maintainer" })) return "maintainer";
    return undefined;
  }

  function orgMembership(method: string, user: (typeof users)[number], body: RequestInit["body"]) {
    const current = org.get(user.id);
    if (method === "GET")
      return current ? json({ ...current, user, direct_membership: true }) : json({}, 404);
    if (method === "DELETE") {
      if (!org.delete(user.id)) return json({}, 404);
      for (const members of teamMemberships.values()) members.delete(user.id);
      return new Response(null, { status: 204 });
    }
    if (method !== "PUT" || role(body) !== "member") return json({}, 422);
    const next = { state: current?.state ?? "pending", role: "member" } as const;
    org.set(user.id, next);
    return json({ ...next, user, direct_membership: true });
  }

  function teamMembership(
    method: string,
    team: Map<number, TeamMembership>,
    user: (typeof users)[number],
    body: RequestInit["body"],
  ) {
    if (method === "GET") {
      const current =
        team.get(user.id) ??
        (team === teamMemberships.get(engineering.slug) && user.id === bob.id && org.has(bob.id)
          ? { state: "active", role: "member" }
          : undefined);
      return current ? json(current) : json({}, 404);
    }
    if (method === "DELETE")
      return team.delete(user.id) ? new Response(null, { status: 204 }) : json({}, 404);
    const level = role(body);
    if (method !== "PUT" || level === undefined) return json({}, 422);
    const orgMember = org.get(user.id);
    const state = orgMember?.state ?? "pending";
    if (!orgMember) org.set(user.id, { state, role: "member" });
    const next = { state, role: orgMember?.role === "admin" ? "maintainer" : level } as const;
    team.set(user.id, next);
    return json(next);
  }

  const fetch: NonNullable<GitHubConnectorOptions["fetch"]> = async (url, init) => {
    const path = url.pathname;
    const method = init.method ?? "GET";
    requests.push(`${method} ${path}${url.search}`);
    const auth = new Headers(init.headers).get("authorization");
    if (path === "/orgs/example/installation" && method === "GET") {
      if (!isAppJwt(auth)) return json({}, 401);
      return json({
        id: INSTALLATION_ID,
        account: { login: "example", type: "Organization" },
        permissions: { members: "write" },
      });
    }
    if (path === `/app/installations/${INSTALLATION_ID}/access_tokens` && method === "POST") {
      if (!isAppJwt(auth)) return json({}, 401);
      const permission =
        init.body === JSON.stringify({ permissions: { members: "write" } }) ? "write" : "read";
      if (init.body !== JSON.stringify({ permissions: { members: permission } }))
        return json({}, 422);
      return json(
        {
          token: permission === "read" ? READ_TOKEN : WRITE_TOKEN,
          expires_at: new Date(now() + 3_600_000).toISOString(),
          permissions: { members: permission, metadata: "read" },
        },
        201,
      );
    }
    if (path === "/graphql" && method === "POST") {
      return auth === `Bearer ${READ_TOKEN}`
        ? json({ data: { organization: { samlIdentityProvider: null } } })
        : json({}, 401);
    }
    if (auth !== `Bearer ${method === "GET" ? READ_TOKEN : WRITE_TOKEN}`) return json({}, 401);

    const [, orgLogin, ...segments] = path.split("/").slice(1);
    if (path.startsWith("/orgs/") && orgLogin === "example") {
      const [resource, slug, collection, login] = segments;
      if (resource === "memberships") {
        const user = users.find(({ login }) => login === slug);
        return user ? orgMembership(method, user, init.body) : json({}, 404);
      }
      if (resource === "teams" && slug) {
        const team = teams.find((team) => team.slug === slug);
        const memberships = teamMemberships.get(slug);
        if (!team || !memberships) return json({}, 404);
        if (collection === "memberships") {
          const user = users.find((user) => user.login === login);
          return user ? teamMembership(method, memberships, user, init.body) : json({}, 404);
        }
        if (method !== "GET") return json({}, 405);
        if (collection === "invitations") return json(invitations(memberships));
        if (collection === "members") {
          const direct = users.flatMap((user) => {
            const membership = memberships.get(user.id);
            return membership?.state === "active"
              ? [{ ...user, role: membership.role, inherited: false }]
              : [];
          });
          if (slug === engineering.slug && org.has(bob.id) && !memberships.has(bob.id)) {
            direct.push({ ...bob, role: "member", inherited: true });
          }
          return paged(url, direct);
        }
        return json(team);
      }
    }
    if (method !== "GET") return json({}, 405);

    switch (path) {
      case "/orgs/example":
        return json({ login: "example", html_url: "https://github.example.com/example" });
      case "/orgs/example/members": {
        const filter = url.searchParams.get("role") ?? "all";
        return json(
          users.filter(({ id }) => {
            const membership = org.get(id);
            return (
              membership?.state === "active" && (filter === "all" || filter === membership.role)
            );
          }),
        );
      }
      case "/orgs/example/teams":
        return paged(url, teams);
      case "/orgs/example/invitations":
        return json([...invitations(org), { id: 902, login: null, role: "direct_member" }]);
    }
    const user = users.find(
      ({ id, login }) => path === `/user/${id}` || path === `/users/${login}`,
    );
    return user ? json(user) : json({}, 404);
  };

  return {
    connection: { org: "example", clientId: CLIENT_ID },
    secrets: { privateKeyEnv: privateKey.export({ type: "pkcs1", format: "pem" }).toString() },
    requests,
    fetch,
  };
}
