import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { type DopuskDatabase, syncTargetSystems } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { sql } from "kysely";
import { z } from "zod";
import { createApiAuth, createApp } from "../src/index";
import { startHttpTestApp } from "./app";
import { createTestBoss, prepareTestQueue } from "./boss";
import { blockOutboundNetwork } from "./offline";

blockOutboundNetwork();

const TEST_SESSION_SECRET = "github-linking-test-session-secret-32b";
const GITHUB_CLIENT_ID = "dopusk-github-test-client";
const GITHUB_CLIENT_SECRET = "github-test-oauth-client-secret-value";
const GITHUB_ORG = "example";
const SESSION_COOKIE = "better-auth.session_token";
const auditDetailsSchema = z.object({ userId: z.string().optional() });

interface GithubStubUser {
  id: number;
  login: string;
  name: string | null;
  email: string | null;
  emails: Array<{ email: string; primary: boolean; verified: boolean }>;
}

interface GithubRequire {
  org?: string;
  teams?: string[];
}

// A fictional GitHub: the OAuth web endpoints and the API of one host, answered per access token.
function startGithubStub() {
  const users = new Map<string, GithubStubUser>();
  const orgMemberships = new Map<string, "active" | "pending">();
  const teamMemberships = new Set<string>();
  const codes = new Map<string, string>();
  const calls: string[] = [];
  const tokenExchanges: URLSearchParams[] = [];
  let failMembershipCalls = false;
  let apiUserAgent: string | null = null;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      calls.push(`${request.method} ${url.pathname}`);
      if (url.pathname === "/login/oauth/access_token") {
        const body = new URLSearchParams(await request.text());
        tokenExchanges.push(body);
        const token = codes.get(body.get("code") ?? "");
        codes.delete(body.get("code") ?? "");
        if (
          !token ||
          body.get("client_id") !== GITHUB_CLIENT_ID ||
          body.get("client_secret") !== GITHUB_CLIENT_SECRET
        ) {
          return Response.json({ error: "bad_verification_code" }, { status: 400 });
        }
        return Response.json({
          access_token: token,
          token_type: "bearer",
          scope: "read:org user:email",
        });
      }

      const authorization = request.headers.get("authorization") ?? "";
      const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
      const user = users.get(token);
      if (!user) return new Response(null, { status: 401 });
      apiUserAgent = request.headers.get("user-agent");
      const path = url.pathname.replace(/^\/api\/v3/, "");
      const membership = (state: "active" | "pending" | undefined) =>
        failMembershipCalls
          ? new Response(null, { status: 500 })
          : state
            ? Response.json({ state })
            : new Response(null, { status: 404 });

      switch (path) {
        case "/user":
          return Response.json({
            id: user.id,
            login: user.login,
            name: user.name,
            email: user.email,
            avatar_url: null,
          });
        case "/user/emails":
          return Response.json(
            user.emails.map((entry) => ({
              ...entry,
              visibility: entry.primary ? "public" : null,
            })),
          );
        default: {
          const org = /^\/user\/memberships\/orgs\/([^/]+)$/.exec(path)?.[1];
          if (org) return membership(orgMemberships.get(`${token}:${org}`));
          const team = /^\/orgs\/([^/]+)\/teams\/([^/]+)\/memberships\/([^/]+)$/.exec(path);
          if (team?.[3] === user.login) {
            const member = teamMemberships.has(`${token}:${team[1]}/${team[2]}`);
            return membership(member ? "active" : undefined);
          }
          return new Response(null, { status: 404 });
        }
      }
    },
  });

  return {
    apiUrl: `${server.url.origin}/api/v3`,
    calls,
    tokenExchanges,
    addUser(
      token: string,
      user: GithubStubUser,
      memberships: { org?: "active" | "pending"; teams?: string[] } = {},
    ) {
      users.set(token, user);
      if (memberships.org) orgMemberships.set(`${token}:${GITHUB_ORG}`, memberships.org);
      for (const team of memberships.teams ?? []) teamMemberships.add(`${token}:${team}`);
    },
    removeTeam(token: string, team: string) {
      teamMemberships.delete(`${token}:${team}`);
    },
    setFailMembershipCalls(fail: boolean) {
      failMembershipCalls = fail;
    },
    apiUserAgent: () => apiUserAgent,
    callbackUrl(authorizeUrl: URL, token: string): URL {
      const code = crypto.randomUUID();
      codes.set(code, token);
      const callbackUrl = new URL(authorizeUrl.searchParams.get("redirect_uri") ?? "");
      callbackUrl.searchParams.set("code", code);
      callbackUrl.searchParams.set("state", authorizeUrl.searchParams.get("state") ?? "");
      return callbackUrl;
    },
    stop: () => server.stop(true),
  };
}

function requireValue<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be present`);
  }
  return value;
}

class CookieJar {
  private readonly cookies = new Map<string, string>();

  updateFromResponse(response: Response): void {
    for (const raw of response.headers.getSetCookie()) {
      const pair = raw.split(";")[0] ?? "";
      const eqIdx = pair.indexOf("=");
      if (eqIdx === -1) continue;
      const name = pair.slice(0, eqIdx).trim();
      const value = pair.slice(eqIdx + 1).trim();
      if (value === "") this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  header(): string {
    return Array.from(this.cookies.entries())
      .map(([name, value]) => `${name}=${value}`)
      .join("; ");
  }

  has(name: string): boolean {
    return this.cookies.has(name);
  }

  set(name: string, value: string): void {
    this.cookies.set(name, value);
  }
}

interface SignInResult {
  status: number;
  location: string;
  hasSession: boolean;
  authorizeUrl: URL;
}

describe("GitHub sign-in and sign-in methods", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  const clock = new ManualClock("2026-10-01T10:00:00.000Z");

  function buildConfig(baseUrl: string, githubApiUrl: string, require?: GithubRequire): AppConfig {
    return loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: baseUrl,
        DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
        DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
        DOPUSK_AUTH_SECRET: TEST_SESSION_SECRET,
        DOPUSK_OIDC_CLIENT_SECRET: "keycloak-test-oidc-secret",
        DOPUSK_GITHUB_OAUTH_SECRET: GITHUB_CLIENT_SECRET,
      },
      {
        profile: "api",
        warn: () => {},
        yaml: [
          "auth:",
          "  identitySystem: keycloak",
          "  providers:",
          "    - id: keycloak",
          "      name: Keycloak",
          "      type: oidc",
          "      issuer: https://idp.example.com/realms/main",
          "      clientId: dopusk-web",
          "      clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET",
          "      system: keycloak",
          "    - id: github",
          "      name: GitHub",
          "      type: github",
          `      baseUrl: ${githubApiUrl}`,
          "      clientId: dopusk-github-test-client",
          "      clientSecretEnv: DOPUSK_GITHUB_OAUTH_SECRET",
          "      system: github",
          ...(require ? [`      require: ${JSON.stringify(require)}`] : []),
          "systems:",
          "  - code: keycloak",
          "    name: Keycloak",
          "    type: keycloak",
          "  - code: github",
          "    name: GitHub",
          "    type: github",
          `    connection: { org: ${GITHUB_ORG} }`,
          "    secrets: { privateKeyEnv: DOPUSK_GITHUB_KEY }",
        ].join("\n"),
      },
    );
  }

  async function setRegistration(mode: "closed" | "domain" | "open") {
    await db
      .insertInto("setting")
      .values({
        key: "registration",
        value: JSON.stringify({ mode, allowedDomains: [] }),
        revision: 1,
        updated_at: clock.now(),
      })
      .onConflict((oc) => oc.column("key").doUpdateSet({ value: (oc) => oc.ref("excluded.value") }))
      .execute();
  }

  async function startServer(opts: { require?: GithubRequire }) {
    return startHttpTestApp(async (baseUrl) => {
      const stub = startGithubStub();
      const config = buildConfig(baseUrl, stub.apiUrl, opts.require);
      const capturedLogs: string[] = [];
      const logger = {
        error: (message: string, details?: unknown) => {
          capturedLogs.push(
            `${message} ${typeof details === "string" ? details : JSON.stringify(details ?? "")}`,
          );
        },
        warn: (message: string, details?: unknown) => {
          capturedLogs.push(
            `${message} ${typeof details === "string" ? details : JSON.stringify(details ?? "")}`,
          );
        },
      };
      const auth = createApiAuth({ config, db, clock, logger });
      const app = createApp({ boss: createTestBoss(testDb), config, db, clock, auth, logger });
      return { app, stub, config, capturedLogs };
    });
  }

  async function signIn(
    server: { baseUrl: string },
    stub: ReturnType<typeof startGithubStub>,
    token: string,
  ): Promise<SignInResult> {
    const jar = new CookieJar();
    const init = await fetch(`${server.baseUrl}/api/auth/sign-in/social`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: server.baseUrl },
      body: JSON.stringify({ provider: "github", callbackURL: "/", errorCallbackURL: "/login" }),
      redirect: "manual",
    });
    expect(init.status).toBe(200);
    jar.updateFromResponse(init);
    const authorizeUrl = new URL(((await init.json()) as { url: string }).url);
    const callback = await fetch(stub.callbackUrl(authorizeUrl, token), {
      headers: { cookie: jar.header() },
      redirect: "manual",
    });
    jar.updateFromResponse(callback);
    return {
      status: callback.status,
      location: callback.headers.get("location") ?? "",
      hasSession: jar.has(SESSION_COOKIE),
      authorizeUrl,
    };
  }

  async function authRows() {
    const [users, accounts] = await Promise.all([
      db
        .selectFrom("auth_user")
        .select(["id", "email", "email_verified", "name", "person_id", "role"])
        .orderBy("id")
        .execute(),
      db
        .selectFrom("auth_account")
        .select([
          "provider_id",
          "account_id",
          "user_id",
          "access_token",
          "refresh_token",
          "id_token",
          "password",
        ])
        .orderBy("id")
        .execute(),
    ]);
    return { users, accounts };
  }

  // A person with a sign-in user, its methods and one live session, without a provider round trip.
  async function seedSessionUser(
    login: string,
    accounts: Array<{ id: string; providerId: string; accountId: string }>,
  ) {
    const person = await db
      .insertInto("person")
      .values({
        login,
        full_name: login,
        email: `${login}@example.com`,
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const user = await db
      .insertInto("auth_user")
      .values({
        id: `au-${login}`,
        name: login,
        email: `${login}@example.com`,
        email_verified: true,
        role: "user",
        person_id: person.id,
        locale: "en",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    for (const account of accounts) {
      await db
        .insertInto("auth_account")
        .values({
          id: account.id,
          provider_id: account.providerId,
          account_id: account.accountId,
          user_id: user.id,
        })
        .execute();
    }
    const token = `session-${crypto.randomUUID()}`;
    await db
      .insertInto("auth_session")
      .values({
        id: `as-${login}`,
        user_id: user.id,
        token,
        expires_at: new Date("2099-01-01T00:00:00.000Z"),
      })
      .execute();
    // better-auth signs the session cookie with the session secret.
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(TEST_SESSION_SECRET),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const signature = Buffer.from(
      await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(token)),
    ).toString("base64");
    const signed = `${token}.${signature}`;
    const jar = new CookieJar();
    jar.set(SESSION_COOKIE, signed);
    return { userId: user.id, personId: Number(person.id), token, signed, jar };
  }

  async function startConnect(
    server: { baseUrl: string },
    jar: CookieJar,
    providerId = "github",
  ): Promise<{ status: number; body: unknown; url: URL }> {
    const res = await fetch(`${server.baseUrl}/api/me/sign-in-methods/${providerId}/connect`, {
      method: "POST",
      headers: { cookie: jar.header(), origin: server.baseUrl },
      redirect: "manual",
    });
    jar.updateFromResponse(res);
    const body: unknown = await res.json().catch(() => null);
    const url =
      typeof body === "object" && body !== null && "url" in body && typeof body.url === "string"
        ? new URL(body.url)
        : new URL("https://example.org/");
    return { status: res.status, body, url };
  }

  async function completeConnect(
    server: { baseUrl: string },
    stub: ReturnType<typeof startGithubStub>,
    jar: CookieJar,
    authorizeUrl: URL,
    token: string,
  ): Promise<{ status: number; error: string | null }> {
    const callback = await fetch(stub.callbackUrl(authorizeUrl, token), {
      headers: { cookie: jar.header() },
      redirect: "manual",
    });
    jar.updateFromResponse(callback);
    const location = new URL(callback.headers.get("location") ?? "", server.baseUrl);
    return { status: callback.status, error: location.searchParams.get("error") };
  }

  async function linkedEvents(userId: string) {
    const rows = await db
      .selectFrom("audit_event")
      .select(["actor_login", "details"])
      .where("action", "=", "auth_account.linked")
      .execute();
    return rows.filter((row) => auditDetailsSchema.parse(row.details).userId === userId);
  }

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;
    await prepareTestQueue(testDb);
    const config = buildConfig("http://127.0.0.1:3000", "https://api.github.com");
    await syncTargetSystems(testDb.ownerDb, config.systems);
  }, 120_000);

  // One database serves the whole file: every test starts from people and sign-in rows of its own.
  beforeEach(async () => {
    for (const table of [
      "auth_session",
      "auth_account",
      "auth_user",
      "auth_verification",
      "external_account",
      "person",
    ] as const) {
      await testDb.ownerDb.deleteFrom(table).execute();
    }
    await setRegistration("closed");
  });

  afterAll(async () => {
    await testDb?.stop();
  }, 60_000);

  it("signs in through GitHub by the numeric user ID and never by login or email", async () => {
    const githubSystemId = (
      await db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "github")
        .executeTakeFirstOrThrow()
    ).id;
    const person = await db
      .insertInto("person")
      .values({
        login: "github.dev",
        full_name: "GitHub Dev",
        email: "github.dev@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("external_account")
      .values({
        system_id: githubSystemId,
        external_id: "4242",
        login: "github.dev",
        person_id: person.id,
        created_by_dopusk: true,
      })
      .execute();

    const srv = await startServer({});
    const { stub, baseUrl } = srv;
    const accessToken = `gho_${crypto.randomUUID()}`;
    stub.addUser(
      accessToken,
      {
        id: 4242,
        login: "octocat",
        name: "Octo Cat",
        email: null,
        emails: [{ email: "GitHub.Dev@Example.com", primary: true, verified: true }],
      },
      { org: "active" },
    );
    // Shares the login of the stored account and the email of the person, but has another user ID.
    const strangerToken = `gho_${crypto.randomUUID()}`;
    stub.addUser(strangerToken, {
      id: 777,
      login: "github.dev",
      name: "Stranger",
      email: null,
      emails: [{ email: "github.dev@example.com", primary: true, verified: true }],
    });
    try {
      expect(await (await fetch(`${baseUrl}/api/auth/providers`)).json()).toEqual({
        providers: [
          { id: "keycloak", name: "Keycloak", type: "oidc" },
          { id: "github", name: "GitHub", type: "github" },
        ],
      });

      const stranger = await signIn(srv, stub, strangerToken);
      expect(stranger.status).toBe(302);
      expect(new URL(stranger.location, baseUrl).searchParams.get("error")).toBe(
        "registration_closed",
      );
      expect(stranger.hasSession).toBe(false);
      expect((await authRows()).accounts).toEqual([]);

      const result = await signIn(srv, stub, accessToken);
      expect(result.authorizeUrl.origin).toBe(new URL(stub.apiUrl).origin);
      expect(result.authorizeUrl.pathname).toBe("/login/oauth/authorize");
      expect(Object.fromEntries(result.authorizeUrl.searchParams)).toMatchObject({
        client_id: GITHUB_CLIENT_ID,
        redirect_uri: `${baseUrl}/api/auth/callback/github`,
        scope: "read:org user:email",
        code_challenge_method: "S256",
      });
      expect(result.status).toBe(302);
      expect(result.location).toBe("/");
      expect(result.hasSession).toBe(true);

      const exchange = requireValue(stub.tokenExchanges.at(-1), "token exchange");
      const verifier = exchange.get("code_verifier") ?? "";
      expect(verifier.length).toBeGreaterThanOrEqual(43);
      expect(result.authorizeUrl.searchParams.get("code_challenge")).toBe(
        createHash("sha256").update(verifier).digest("base64url"),
      );

      const rows = await authRows();
      expect(rows.users).toHaveLength(1);
      const user = requireValue(rows.users[0], "signed-in user");
      expect(user).toMatchObject({
        email: "github.dev@example.com",
        email_verified: false,
        name: "Octo Cat",
        person_id: person.id,
        role: "user",
      });
      expect(rows.accounts).toEqual([
        {
          provider_id: "github",
          account_id: "4242",
          user_id: user.id,
          access_token: null,
          refresh_token: null,
          id_token: null,
          password: null,
        },
      ]);
      expect(stub.apiUserAgent()).toBeTruthy();

      const auditDetails = await db.selectFrom("audit_event").select("details").execute();
      const auditText = JSON.stringify(auditDetails);
      for (const secret of [accessToken, strangerToken, GITHUB_CLIENT_SECRET]) {
        expect(auditText.includes(secret)).toBe(false);
        expect(result.location.includes(secret)).toBe(false);
        expect(srv.capturedLogs.join("\n").includes(secret)).toBe(false);
      }
      expect(await db.selectFrom("auth_verification").select("id").execute()).toEqual([]);
    } finally {
      await srv.stop();
    }
  }, 60_000);

  it("requires an active organization and team membership on every sign-in and fails closed", async () => {
    await setRegistration("open");
    const srv = await startServer({
      require: { org: GITHUB_ORG, teams: ["platform", "other-ops/security"] },
    });
    const { stub } = srv;
    const tokens = {
      noTeam: `gho_${crypto.randomUUID()}`,
      pending: `gho_${crypto.randomUUID()}`,
      member: `gho_${crypto.randomUUID()}`,
    };
    const profile = (id: number, login: string): GithubStubUser => ({
      id,
      login,
      name: null,
      email: null,
      emails: [{ email: `${login}@example.com`, primary: true, verified: true }],
    });
    stub.addUser(tokens.noTeam, profile(5001, "github-noteam"), { org: "active" });
    stub.addUser(tokens.pending, profile(5002, "github-pending"), {
      org: "pending",
      teams: ["example/platform"],
    });
    stub.addUser(tokens.member, profile(5003, "github-member"), {
      org: "active",
      teams: ["other-ops/security"],
    });
    try {
      const refused = new URL((await signIn(srv, stub, tokens.noTeam)).location, srv.baseUrl);
      expect(refused.pathname).toBe("/login");
      expect(refused.searchParams.get("error")).toBe("membership_required");
      expect(
        new URL((await signIn(srv, stub, tokens.pending)).location, srv.baseUrl).searchParams.get(
          "error",
        ),
      ).toBe("membership_required");
      expect(await authRows()).toEqual({ users: [], accounts: [] });

      const member = await signIn(srv, stub, tokens.member);
      expect(member).toMatchObject({ status: 302, location: "/", hasSession: true });
      const rows = await authRows();
      expect(rows.users).toHaveLength(1);
      // `emailTrust` is fixed to never: the GitHub address is stored unverified and the person has none.
      expect(rows.users[0]).toMatchObject({
        email: "github-member@example.com",
        email_verified: false,
        name: "github-member",
      });
      const created = await db
        .selectFrom("person")
        .innerJoin("auth_user", "auth_user.person_id", "person.id")
        .select([
          "person.login",
          "person.full_name",
          "person.email as person_email",
          "person.status",
        ])
        .executeTakeFirstOrThrow();
      expect(created).toEqual({
        login: "github-member",
        full_name: "github-member",
        person_email: null,
        status: "active",
      });
      expect(
        await db
          .selectFrom("external_account")
          .select(["external_id", "login", "person_id"])
          .where("external_id", "=", "5003")
          .executeTakeFirst(),
      ).toMatchObject({ login: "github-member", person_id: rows.users[0]?.person_id });

      // The requirement is checked again on every sign-in.
      stub.removeTeam(tokens.member, "other-ops/security");
      const removed = await signIn(srv, stub, tokens.member);
      expect(new URL(removed.location, srv.baseUrl).searchParams.get("error")).toBe(
        "membership_required",
      );
      expect(removed.hasSession).toBe(false);

      // A failing GitHub API answers nothing, which refuses the sign-in as well.
      stub.setFailMembershipCalls(true);
      const failing = await signIn(srv, stub, tokens.member);
      expect(new URL(failing.location, srv.baseUrl).searchParams.get("error")).toBe(
        "membership_required",
      );
      expect(failing.hasSession).toBe(false);
      expect((await authRows()).users).toHaveLength(1);
      expect(await db.selectFrom("auth_session").select("id").execute()).toHaveLength(1);
    } finally {
      await srv.stop();
    }
  }, 60_000);

  it("never links a GitHub identity to an existing user by email", async () => {
    const person = await db
      .insertInto("person")
      .values({
        login: "github.existing",
        full_name: "Existing User",
        email: "github.existing@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const existing = await db
      .insertInto("auth_user")
      .values({
        id: "au-github-existing",
        name: "Existing User",
        email: "github.existing@example.com",
        email_verified: true,
        role: "user",
        person_id: person.id,
        locale: "en",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("auth_account")
      .values({
        id: "aa-github-existing",
        provider_id: "keycloak",
        account_id: "kc-github-existing",
        user_id: existing.id,
      })
      .execute();

    const srv = await startServer({});
    const token = `gho_${crypto.randomUUID()}`;
    srv.stub.addUser(token, {
      id: 9000,
      login: "github-impersonator",
      name: "Impersonator",
      email: null,
      emails: [{ email: "github.existing@example.com", primary: true, verified: true }],
    });
    try {
      const result = await signIn(srv, srv.stub, token);
      expect(new URL(result.location, srv.baseUrl).searchParams.get("error")).toBe(
        "account_not_linked",
      );
      expect(result.hasSession).toBe(false);
      const rows = await authRows();
      expect(rows.users.map((user) => user.id)).toEqual([existing.id]);
      expect(rows.accounts.map((account) => account.account_id)).toEqual(["kc-github-existing"]);
    } finally {
      await srv.stop();
    }
  }, 60_000);

  const keycloakMethod = (login: string) => ({
    id: `aa-${login}-keycloak`,
    providerId: "keycloak",
    accountId: `kc-${login}`,
  });

  const methodKeys = async () =>
    (
      await db
        .selectFrom("auth_account")
        .select(["provider_id as provider", "account_id as account"])
        .execute()
    )
      .map((row) => `${row.provider}:${row.account}`)
      .sort();

  it("links a GitHub account to the signed-in session without trusting its address", async () => {
    const srv = await startServer({});
    try {
      const alice = await seedSessionUser("link.alice", [keycloakMethod("link.alice")]);
      const accessToken = `gho_${crypto.randomUUID()}`;
      // Another address than the user's, which the person does not hold either.
      srv.stub.addUser(accessToken, {
        id: 7001,
        login: "link-octocat",
        name: "Octo Cat",
        email: null,
        emails: [{ email: "octocat@example.org", primary: true, verified: true }],
      });

      const methods = async () =>
        (await (
          await fetch(`${srv.baseUrl}/api/me/sign-in-methods`, {
            headers: { cookie: alice.jar.header() },
          })
        ).json()) as { items: Array<Record<string, unknown>> };
      expect((await fetch(`${srv.baseUrl}/api/me/sign-in-methods`)).status).toBe(401);
      expect(await methods()).toMatchObject({
        items: [{ id: "aa-link.alice-keycloak", canUnlink: false }],
      });

      const started = await startConnect(srv, alice.jar);
      expect(started.status).toBe(200);
      expect(Object.keys(started.body as { url?: unknown })).toEqual(["url"]);
      expect(started.url.origin).toBe(new URL(srv.stub.apiUrl).origin);
      expect(started.url.searchParams.get("redirect_uri")).toBe(
        `${srv.baseUrl}/api/auth/callback/github`,
      );
      expect(started.url.searchParams.get("state")).toHaveLength(32);

      expect(await completeConnect(srv, srv.stub, alice.jar, started.url, accessToken)).toEqual({
        status: 302,
        error: null,
      });

      const rows = await authRows();
      expect(rows.users).toHaveLength(1);
      expect(rows.users[0]).toMatchObject({
        id: alice.userId,
        email: "link.alice@example.com",
        email_verified: true,
      });
      expect(await methodKeys()).toEqual(["github:7001", "keycloak:kc-link.alice"]);
      for (const account of rows.accounts) {
        expect(account.access_token).toBeNull();
        expect(account.refresh_token).toBeNull();
        expect(account.id_token).toBeNull();
      }
      expect(await db.selectFrom("auth_verification").select("id").execute()).toEqual([]);

      const events = await linkedEvents(alice.userId);
      expect(events).toHaveLength(1);
      expect(events[0]?.actor_login).toBe("link.alice");
      expect(events[0]?.details).toMatchObject({
        userId: alice.userId,
        personId: alice.personId,
        providerId: "github",
        accountId: "7001",
      });

      expect(await methods()).toMatchObject({
        items: [
          { providerId: "keycloak", providerName: "Keycloak", type: "oidc", canUnlink: true },
          { providerId: "github", providerName: "GitHub", type: "github", canUnlink: true },
        ],
      });
      const text = JSON.stringify(events) + srv.capturedLogs.join("\n");
      expect(text.includes(accessToken)).toBe(false);
      expect(text.includes(GITHUB_CLIENT_SECRET)).toBe(false);
    } finally {
      await srv.stop();
    }
  }, 60_000);

  it("refuses an account that another user holds and a provider the caller already has", async () => {
    const srv = await startServer({});
    try {
      const alice = await seedSessionUser("hold.alice", [keycloakMethod("hold.alice")]);
      await seedSessionUser("hold.bob", [
        { id: "aa-hold.bob-github", providerId: "github", accountId: "7100" },
      ]);
      const accessToken = `gho_${crypto.randomUUID()}`;
      srv.stub.addUser(accessToken, {
        id: 7100,
        login: "held-octocat",
        name: null,
        email: null,
        emails: [],
      });

      const started = await startConnect(srv, alice.jar);
      expect(started.status).toBe(200);
      expect(await completeConnect(srv, srv.stub, alice.jar, started.url, accessToken)).toEqual({
        status: 302,
        error: "sign_in_method_in_use",
      });
      const holders = await db
        .selectFrom("auth_account")
        .select(["account_id", "user_id"])
        .where("provider_id", "=", "github")
        .execute();
      expect(holders.map((row) => row.user_id)).not.toContain(alice.userId);
      expect(await linkedEvents(alice.userId)).toEqual([]);

      await db
        .insertInto("auth_account")
        .values({
          id: "aa-hold.alice-github",
          provider_id: "github",
          account_id: "7200",
          user_id: alice.userId,
        })
        .execute();
      const again = await startConnect(srv, alice.jar);
      expect(again.status).toBe(409);
      expect(again.body).toMatchObject({
        code: "conflict",
        details: { reason: "sign_in_method_in_use" },
      });
      expect((await startConnect(srv, alice.jar, "no-such-provider")).status).toBe(404);
    } finally {
      await srv.stop();
    }
  }, 60_000);

  it("binds the link to the session that started it and accepts its callback once", async () => {
    const srv = await startServer({});
    try {
      const alice = await seedSessionUser("bind.alice", [keycloakMethod("bind.alice")]);
      const bob = await seedSessionUser("bind.bob", [keycloakMethod("bind.bob")]);
      const tokens = {
        noState: `gho_${crypto.randomUUID()}`,
        gone: `gho_${crypto.randomUUID()}`,
        ok: `gho_${crypto.randomUUID()}`,
      };
      const profile = (id: number, login: string): GithubStubUser => ({
        id,
        login,
        name: null,
        email: null,
        emails: [],
      });
      srv.stub.addUser(tokens.noState, profile(7301, "bind-one"));
      srv.stub.addUser(tokens.gone, profile(7302, "bind-two"));
      srv.stub.addUser(tokens.ok, profile(7303, "bind-three"));
      const keycloakOnly = ["keycloak:kc-bind.alice", "keycloak:kc-bind.bob"];

      // Without the state cookie of the starting browser the callback is refused.
      const first = await startConnect(srv, alice.jar);
      const stranger = new CookieJar();
      stranger.set(SESSION_COOKIE, bob.signed);
      expect(await completeConnect(srv, srv.stub, stranger, first.url, tokens.noState)).toEqual({
        status: 302,
        error: "state_mismatch",
      });

      // Without the session that started the link it is refused as well, cookies or not.
      const second = await startConnect(srv, alice.jar);
      await db.deleteFrom("auth_session").where("token", "=", alice.token).execute();
      expect(await completeConnect(srv, srv.stub, alice.jar, second.url, tokens.gone)).toEqual({
        status: 302,
        error: "unable_to_link_account",
      });
      expect(await methodKeys()).toEqual(keycloakOnly);

      // Another session of the same user starts again, and another user's session completes
      // it: the method lands on the user who started the link.
      const restarted = await seedSessionUser("bind.carol", [keycloakMethod("bind.carol")]);
      const third = await startConnect(srv, restarted.jar);
      restarted.jar.set(SESSION_COOKIE, bob.signed);
      expect(await completeConnect(srv, srv.stub, restarted.jar, third.url, tokens.ok)).toEqual({
        status: 302,
        error: null,
      });
      restarted.jar.set(SESSION_COOKIE, restarted.signed);

      // The callback answers once: the state is spent.
      const replay = await fetch(srv.stub.callbackUrl(third.url, tokens.ok), {
        headers: { cookie: restarted.jar.header() },
        redirect: "manual",
      });
      const replayLocation = new URL(replay.headers.get("location") ?? "", srv.baseUrl);
      expect(replayLocation.searchParams.get("error")).toBe("state_mismatch");

      expect(await methodKeys()).toEqual([
        "github:7303",
        ...keycloakOnly,
        "keycloak:kc-bind.carol",
      ]);
      expect(await linkedEvents(bob.userId)).toEqual([]);
      expect(await linkedEvents(restarted.userId)).toHaveLength(1);
    } finally {
      await srv.stop();
    }
  }, 60_000);

  it("checks the provider requirement and the state of the user when the link completes", async () => {
    const srv = await startServer({
      require: { org: GITHUB_ORG, teams: ["example/platform"] },
    });
    try {
      const alice = await seedSessionUser("gate.alice", [keycloakMethod("gate.alice")]);
      const outsider = `gho_${crypto.randomUUID()}`;
      srv.stub.addUser(
        outsider,
        { id: 7401, login: "gate-outsider", name: null, email: null, emails: [] },
        { org: "active" },
      );
      const member = `gho_${crypto.randomUUID()}`;
      srv.stub.addUser(
        member,
        { id: 7402, login: "gate-member", name: null, email: null, emails: [] },
        {
          org: "active",
          teams: ["example/platform"],
        },
      );

      const outsiderStart = await startConnect(srv, alice.jar);
      expect(await completeConnect(srv, srv.stub, alice.jar, outsiderStart.url, outsider)).toEqual({
        status: 302,
        error: "membership_required",
      });

      // A user blocked after the link started cannot finish it.
      const blockedStart = await startConnect(srv, alice.jar);
      await db
        .updateTable("auth_user")
        .set({ banned: true, ban_reason: "Extended leave" })
        .where("id", "=", alice.userId)
        .execute();
      expect(await completeConnect(srv, srv.stub, alice.jar, blockedStart.url, member)).toEqual({
        status: 302,
        error: "sign_in_blocked",
      });
      await db
        .updateTable("auth_user")
        .set({ banned: false, ban_reason: null })
        .where("id", "=", alice.userId)
        .execute();

      // Nor can one whose person was disabled in the meantime.
      const disabledStart = await startConnect(srv, alice.jar);
      await db
        .updateTable("person")
        .set({ status: "disabled", disabled_at: clock.now() })
        .where("id", "=", String(alice.personId))
        .execute();
      expect(await completeConnect(srv, srv.stub, alice.jar, disabledStart.url, member)).toEqual({
        status: 302,
        error: "person_disabled",
      });

      expect(await methodKeys()).toEqual(["keycloak:kc-gate.alice"]);
      expect(await linkedEvents(alice.userId)).toEqual([]);
    } finally {
      await srv.stop();
    }
  }, 60_000);

  it("refuses the loser when two users link one external account at the same instant", async () => {
    const srv = await startServer({});
    try {
      const alice = await seedSessionUser("race.alice", [keycloakMethod("race.alice")]);
      const bob = await seedSessionUser("race.bob", [keycloakMethod("race.bob")]);
      const token = `gho_${crypto.randomUUID()}`;
      srv.stub.addUser(token, {
        id: 7500,
        login: "race-octocat",
        name: null,
        email: null,
        emails: [],
      });
      const aliceStart = await startConnect(srv, alice.jar);
      const bobStart = await startConnect(srv, bob.jar);
      expect(aliceStart.status).toBe(200);
      expect(bobStart.status).toBe(200);

      // The first callback stops between its account insert and its audit event, because every
      // audit insert waits for the chain head. The second then passes its check, sees nothing
      // committed, and waits for the first transaction on the unique account.
      const locked = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const holder = testDb.ownerDb.transaction().execute(async (trx) => {
        await sql`SELECT chain_position FROM dopusk_audit.chain_head WHERE singleton FOR UPDATE`.execute(
          trx,
        );
        locked.resolve();
        await release.promise;
      });
      await locked.promise;
      const waiters = async (count: number) => {
        let waiting = 0;
        for (let attempt = 0; attempt < 250 && waiting < count; attempt += 1) {
          await Bun.sleep(20);
          const row = await sql<{ count: number }>`
            select count(*)::int as count
            from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'
          `.execute(testDb.ownerDb);
          waiting = Number(row.rows[0]?.count ?? 0);
        }
        return waiting;
      };

      const first = completeConnect(srv, srv.stub, alice.jar, aliceStart.url, token);
      expect(await waiters(1)).toBe(1);
      const second = completeConnect(srv, srv.stub, bob.jar, bobStart.url, token);
      const waiting = await waiters(2);
      release.resolve();
      await holder;
      expect(waiting).toBe(2);

      // The first link lands; the second is refused with the reason and leaves nothing behind.
      expect(await Promise.all([first, second])).toEqual([
        { status: 302, error: null },
        { status: 302, error: "sign_in_method_in_use" },
      ]);
      expect(await methodKeys()).toEqual([
        "github:7500",
        "keycloak:kc-race.alice",
        "keycloak:kc-race.bob",
      ]);
      expect(
        await db
          .selectFrom("auth_account")
          .select(["user_id", "access_token", "refresh_token", "id_token"])
          .where("account_id", "=", "7500")
          .execute(),
      ).toEqual([
        { user_id: alice.userId, access_token: null, refresh_token: null, id_token: null },
      ]);
      expect(await linkedEvents(alice.userId)).toHaveLength(1);
      expect(await linkedEvents(bob.userId)).toEqual([]);
      expect(await db.selectFrom("auth_verification").select("id").execute()).toEqual([]);
      const broken = await sql`SELECT dopusk_audit.first_broken_event() AS id`.execute(
        testDb.ownerDb,
      );
      expect(broken.rows).toEqual([{ id: null }]);
    } finally {
      await srv.stop();
    }
  }, 60_000);
});
