import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { type DopuskDatabase, syncTargetSystems } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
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
      emails: [{ email: `${login}@users.example.test`, primary: true, verified: true }],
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
        email: "github-member@users.example.test",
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
});
