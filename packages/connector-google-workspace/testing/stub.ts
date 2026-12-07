import { generateKeyPairSync, verify } from "node:crypto";
import { z } from "zod";
import type { GoogleGroup, GoogleMember, GoogleUser } from "../src/directory";
import { SERVICE_ACCOUNT_TYPE } from "../src/service-account";

type Collection = "groups" | "members" | "users";

export interface GoogleWorkspaceStubOptions {
  readonly users?: readonly GoogleUser[];
  readonly groups?: readonly GoogleGroup[];
  readonly groupMembers?: Readonly<Record<string, readonly GoogleMember[]>>;
  readonly delegatedAdmin?: string;
  readonly failOnPage?: number;
  readonly now?: () => number;
  readonly respond?: (request: Request) => Response | undefined | Promise<Response | undefined>;
}

interface StubRequest {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
}

export interface GoogleWorkspaceStub {
  readonly fetch: (url: URL, init: RequestInit) => Promise<Response>;
  readonly requests: readonly StubRequest[];
  readonly serviceAccountKey: string;
}

const clientEmail = "connector@example.com";
const keyId = "fixture-key";
const tokenUrl = "https://oauth2.googleapis.com/token";
const memberRole = z.enum(["MEMBER", "MANAGER"]);
const jwtHeader = z.object({
  alg: z.literal("RS256"),
  typ: z.literal("JWT"),
  kid: z.literal(keyId),
});
const jwtClaims = z.object({
  iss: z.literal(clientEmail),
  aud: z.literal(tokenUrl),
  iat: z.int(),
  exp: z.int(),
  scope: z.string(),
  sub: z.string().optional(),
});
const requiredScopes = [
  "https://www.googleapis.com/auth/admin.directory.group.member",
  "https://www.googleapis.com/auth/admin.directory.group.readonly",
  "https://www.googleapis.com/auth/admin.directory.user.readonly",
];

const defaultUsers: readonly GoogleUser[] = [
  { id: "101", primaryEmail: "alice@example.com", isAdmin: false, isDelegatedAdmin: false },
  { id: "102", primaryEmail: "bob@example.com", isAdmin: false, isDelegatedAdmin: false },
  { id: "103", primaryEmail: "rita@example.com", isAdmin: false, isDelegatedAdmin: false },
];
const defaultGroups: readonly GoogleGroup[] = [
  { id: "engineering", email: "engineering@example.com", name: "Engineering" },
  { id: "operations", email: "operations@example.com", name: "Operations" },
];
const defaultMembers: Readonly<Record<string, readonly GoogleMember[]>> = {
  engineering: [
    { id: "102", email: "bob@example.com", type: "USER", role: "MEMBER" },
    { id: "103", email: "rita@example.com", type: "USER", role: "MANAGER" },
  ],
};

function generateKeys() {
  return generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
}
let keys: ReturnType<typeof generateKeys> | undefined;

function error(status: number, reason: string): Response {
  return Response.json({ error: { errors: [{ reason }] } }, { status });
}

function validAssertion(assertion: string, publicKey: string, now: number, subject?: string) {
  const [header, claims, signature, ...rest] = assertion.split(".");
  if (!header || !claims || !signature || rest.length) return false;
  try {
    jwtHeader.parse(JSON.parse(Buffer.from(header, "base64url").toString()));
    const jwt = jwtClaims.parse(JSON.parse(Buffer.from(claims, "base64url").toString()));
    return (
      jwt.sub === subject &&
      jwt.iat <= Math.floor(now / 1000) &&
      jwt.iat > Math.floor(now / 1000) - 60 &&
      jwt.exp === jwt.iat + 3600 &&
      jwt.scope.split(" ").sort().join(" ") === requiredScopes.join(" ") &&
      verify(
        "RSA-SHA256",
        Buffer.from(`${header}.${claims}`),
        publicKey,
        Buffer.from(signature, "base64url"),
      )
    );
  } catch {
    return false;
  }
}

export function createGoogleWorkspaceStub(
  options: GoogleWorkspaceStubOptions = {},
): GoogleWorkspaceStub {
  keys ??= generateKeys();
  const { privateKey, publicKey } = keys;
  const users = options.users ?? defaultUsers;
  const groups = options.groups ?? defaultGroups;
  const membersByGroup = new Map(
    Object.entries(options.groupMembers ?? defaultMembers).map(([id, members]) => [
      id,
      [...members],
    ]),
  );
  const requests: StubRequest[] = [];
  let tokenCount = 0;

  function page(
    url: URL,
    collection: Collection,
    entries: readonly (GoogleUser | GoogleGroup | GoogleMember)[],
  ) {
    const index = Number(url.searchParams.get("pageToken") ?? 0);
    if (index + 1 === options.failOnPage) return error(503, "backendError");
    const item = entries[index];
    return Response.json({
      kind: `admin#directory#${collection}`,
      ...(item ? { [collection]: [item] } : {}),
      ...(index + 1 < entries.length ? { nextPageToken: String(index + 1) } : {}),
    });
  }

  const serviceAccountKey = JSON.stringify({
    type: SERVICE_ACCOUNT_TYPE,
    client_email: clientEmail,
    private_key: privateKey,
    private_key_id: keyId,
    token_uri: "https://unexpected.example.com/token",
  });

  async function fetch(url: URL, init: RequestInit): Promise<Response> {
    const request = new Request(url, init);
    requests.push({
      method: request.method,
      path: url.pathname,
      query: new URLSearchParams(url.search),
    });
    if (request.redirect !== "manual") return error(400, "unsafeRedirect");
    const injected = await options.respond?.(request);
    if (injected) return injected;
    if (url.href === tokenUrl && request.method === "POST") {
      const form = await request.formData();
      const assertion = form.get("assertion");
      if (
        form.get("grant_type") !== "urn:ietf:params:oauth:grant-type:jwt-bearer" ||
        typeof assertion !== "string" ||
        !validAssertion(assertion, publicKey, (options.now ?? Date.now)(), options.delegatedAdmin)
      ) {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      tokenCount += 1;
      return Response.json({
        access_token: `fixture-access-${tokenCount}`,
        token_type: "Bearer",
        expires_in: 3600,
      });
    }

    const prefix = "/admin/directory/v1/";
    if (url.origin !== "https://admin.googleapis.com" || !url.pathname.startsWith(prefix)) {
      return error(400, "unexpectedDestination");
    }
    if (
      !tokenCount ||
      request.headers.get("authorization") !== `Bearer fixture-access-${tokenCount}`
    ) {
      return error(401, "authError");
    }
    const [resource, key, subresource, memberKey] = url.pathname
      .slice(prefix.length)
      .split("/")
      .map(decodeURIComponent);
    const domain = url.searchParams.get("domain");
    if (resource === "users" && request.method === "GET") {
      if (!key) {
        return page(
          url,
          "users",
          users.filter((user) => !domain || user.primaryEmail.endsWith(`@${domain}`)),
        );
      }
      const user = users.find(({ id, primaryEmail }) => id === key || primaryEmail === key);
      return user ? Response.json(user) : error(404, "notFound");
    }
    if (resource !== "groups") return error(404, "notFound");
    if (!key && request.method === "GET") {
      return page(
        url,
        "groups",
        groups.filter((group) => !domain || group.email.endsWith(`@${domain}`)),
      );
    }
    const group = groups.find(({ id, email, aliases, nonEditableAliases }) =>
      [id, email, ...(aliases ?? []), ...(nonEditableAliases ?? [])].includes(key ?? ""),
    );
    if (!group) return error(404, "notFound");
    if (!subresource && request.method === "GET") return Response.json(group);
    if (subresource !== "members") return error(404, "notFound");

    const members = membersByGroup.get(group.id) ?? [];
    membersByGroup.set(group.id, members);
    if (request.method === "GET" && !memberKey) {
      if (url.searchParams.get("includeDerivedMembership") !== "false") {
        return error(400, "unexpectedDerivedMembership");
      }
      return page(url, "members", members);
    }
    if (request.method === "POST" && !memberKey) {
      const body = z.object({ email: z.email(), role: memberRole }).safeParse(await request.json());
      if (!body.success) return error(400, "invalid");
      const user = users.find(({ primaryEmail }) => primaryEmail === body.data.email);
      if (!user) return error(404, "notFound");
      if (members.some(({ id }) => id === user.id)) return error(409, "duplicate");
      const member: GoogleMember = { id: user.id, ...body.data, type: "USER" };
      members.push(member);
      return Response.json(member);
    }
    const memberIndex = members.findIndex(
      ({ id, email }) => id === memberKey || email === memberKey,
    );
    const member = memberIndex >= 0 ? members[memberIndex] : undefined;
    if (!member) return error(404, "notFound");
    if (request.method === "GET") return Response.json(member);
    if (request.method === "DELETE") {
      members.splice(memberIndex, 1);
      return new Response(null, { status: 204 });
    }
    if (request.method === "PUT") {
      const body = z.object({ role: memberRole }).safeParse(await request.json());
      if (!body.success) return error(400, "invalid");
      const updated = { ...member, role: body.data.role };
      members[memberIndex] = updated;
      return Response.json(updated);
    }
    return error(405, "unsupportedMethod");
  }

  return { fetch, requests, serviceAccountKey };
}
