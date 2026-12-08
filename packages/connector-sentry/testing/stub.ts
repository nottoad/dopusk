import type { SentryConnectorOptions } from "../src/http";

export interface StubMember {
  id: string;
  email: string;
  name: string;
  orgRole: string;
  pending?: boolean;
  suspended?: boolean;
  teams: string[];
}

export interface StubTeam {
  id: string;
  slug: string;
  name: string;
}

export interface SentryStubOptions {
  // 1-based page of every list that fails with a server error.
  readonly failOnPage?: number;
  readonly pageSize?: number;
}

const BASE_URL = "https://sentry.example.com";
const ORGANIZATION = "example-org";
const TOKEN = "example-sentry-token";
const ORG_API = `/api/0/organizations/${ORGANIZATION}`;

function memberJson(member: StubMember, detailed: boolean, all: readonly StubMember[]) {
  return {
    id: member.id,
    email: member.email,
    name: member.name,
    orgRole: member.orgRole,
    pending: member.pending === true,
    user: member.pending
      ? null
      : { id: `u${member.id}`, isActive: true, isSuspended: member.suspended === true },
    ...(detailed
      ? {
          isOnlyOwner:
            member.orgRole === "owner" &&
            !all.some(
              (other) => other !== member && other.orgRole === "owner" && other.pending !== true,
            ),
        }
      : {}),
    // Lists name the teams by slug; the detail of a member carries team roles.
    ...(detailed
      ? { teamRoles: member.teams.map((teamSlug) => ({ teamSlug, role: "contributor" })) }
      : { teams: [...member.teams] }),
  };
}

function teamJson(team: StubTeam) {
  return {
    ...team,
    links: { teamUrl: `https://sentry.example.com/${ORGANIZATION}/settings/${team.slug}/` },
  };
}

function missing(): Response {
  return Response.json({ detail: "Not found" }, { status: 404 });
}

export function createSentryStub(options: SentryStubOptions = {}) {
  const requests: string[] = [];
  const organization = { id: "1", slug: ORGANIZATION, name: "Example Org" };
  const teams: StubTeam[] = [
    { id: "2", slug: "backend-core", name: "Backend Core" },
    { id: "3", slug: "frontend", name: "Frontend" },
  ];
  const members: StubMember[] = [
    { id: "10", email: "olivia@example.com", name: "Olivia Owner", orgRole: "owner", teams: [] },
    { id: "11", email: "ollie@example.com", name: "Ollie Owner", orgRole: "owner", teams: [] },
    {
      id: "12",
      email: "Alice@example.com",
      name: "Alice",
      orgRole: "admin",
      teams: ["backend-core"],
    },
    { id: "13", email: "bob@example.com", name: "Bob", orgRole: "member", teams: ["backend-core"] },
    {
      id: "14",
      email: "carol@example.com",
      name: "Carol",
      orgRole: "member",
      pending: true,
      teams: [],
    },
    { id: "15", email: "dave@example.com", name: "Dave", orgRole: "member", teams: [] },
    { id: "16", email: "erin@example.com", name: "Erin", orgRole: "member", teams: ["frontend"] },
    { id: "17", email: "frank@example.com", name: "Frank", orgRole: "member", teams: ["frontend"] },
  ];
  let nextId = 100;

  function page(url: URL, items: unknown[]): Response {
    const limit = options.pageSize ?? 100;
    const cursor = url.searchParams.get("cursor");
    const offset = cursor ? Number(cursor.split(":")[0]) : 0;
    if (options.failOnPage === Math.floor(offset / limit) + 1) {
      return Response.json({ detail: "stub failure" }, { status: 500 });
    }
    const next = `${offset + limit}:${limit}:0`;
    const link = new URL(url);
    link.searchParams.set("cursor", next);
    const more = offset + limit < items.length;
    return Response.json(items.slice(offset, offset + limit), {
      headers: {
        link: `<${link.href}>; rel="next"; results="${more ? "true" : "false"}"; cursor="${next}"`,
      },
    });
  }

  const fetch: NonNullable<SentryConnectorOptions["fetch"]> = async (url, init) => {
    const method = init.method ?? "GET";
    requests.push(`${method} ${url.pathname}${url.search}`);
    if (new Headers(init.headers).get("authorization") !== `Bearer ${TOKEN}`) {
      return Response.json({ detail: "Invalid token" }, { status: 401 });
    }
    // The instance may live under a path prefix; the requests keep the full path.
    const api = url.pathname.indexOf("/api/0/");
    const full = api === -1 ? url.pathname : url.pathname.slice(api);
    const path = full.endsWith("/") ? full.slice(0, -1) : full;
    if (method === "GET" && path === ORG_API) return Response.json(organization);
    if (method === "GET" && path === `${ORG_API}/teams`) {
      return page(url, teams.map(teamJson));
    }

    const teamPath = /^\/api\/0\/teams\/example-org\/([^/]+)(\/members)?$/.exec(path);
    if (teamPath?.[1]) {
      const found = teams.find((entry) => entry.slug === teamPath[1]);
      if (!found) return missing();
      return teamPath[2]
        ? page(
            url,
            members.filter((entry) => entry.teams.includes(found.slug)),
          )
        : Response.json(teamJson(found));
    }

    const memberPath = new RegExp(`^${ORG_API}/members(?:/([^/]+)(/teams/([^/]+))?)?$`).exec(path);
    if (!memberPath) return missing();
    const [, memberId, , teamSlug] = memberPath;
    const body = (init.body ? JSON.parse(String(init.body)) : {}) as {
      email?: string;
      orgRole?: string;
    };

    if (memberId === undefined) {
      if (method === "GET")
        return page(
          url,
          members.map((entry) => memberJson(entry, false, members)),
        );
      if (method === "POST" && body.email && body.orgRole) {
        const email = body.email.toLowerCase();
        if (members.some((entry) => entry.email.toLowerCase() === email)) {
          return Response.json({ detail: "Member already exists" }, { status: 400 });
        }
        const created: StubMember = {
          id: String(nextId++),
          email,
          name: "",
          orgRole: body.orgRole,
          pending: true,
          teams: [],
        };
        members.push(created);
        return Response.json(memberJson(created, true, members), { status: 201 });
      }
      return missing();
    }
    const found = members.find((entry) => entry.id === memberId);
    if (!found) return missing();
    if (method === "GET" && !teamSlug) return Response.json(memberJson(found, true, members));
    if (method === "PUT" && !teamSlug && body.orgRole) {
      found.orgRole = body.orgRole;
      return Response.json(memberJson(found, true, members));
    }
    if (method === "DELETE" && !teamSlug) {
      members.splice(members.indexOf(found), 1);
      return new Response(null, { status: 204 });
    }
    if (teamSlug && teams.some((entry) => entry.slug === teamSlug)) {
      const index = found.teams.indexOf(teamSlug);
      if (method === "POST") {
        if (index !== -1) return new Response(null, { status: 204 });
        found.teams.push(teamSlug);
        return Response.json({ slug: teamSlug, isMember: true }, { status: 201 });
      }
      if (method === "DELETE") {
        if (index === -1) return missing();
        found.teams.splice(index, 1);
        return Response.json({ slug: teamSlug, isMember: false });
      }
    }
    return missing();
  };

  return {
    connection: { baseUrl: BASE_URL, organizationSlug: ORGANIZATION },
    secrets: { tokenEnv: TOKEN },
    requests,
    teams,
    members,
    fetch,
  };
}
