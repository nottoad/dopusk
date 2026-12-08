import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { createGitHubConnector } from "@dopusk/connector-github";
import { createGitHubStub } from "@dopusk/connector-github/testing";
import { createGitLabConnector } from "@dopusk/connector-gitlab";
import { createGitLabStub } from "@dopusk/connector-gitlab/testing";
import { createKeycloakConnector, type FetchLike } from "@dopusk/connector-keycloak";
import type { Connector, ExternalMember } from "@dopusk/connector-kit";
import { createPostgresConnector } from "@dopusk/connector-postgres";
import { createSentryConnector } from "@dopusk/connector-sentry";
import { createSentryStub } from "@dopusk/connector-sentry/testing";
import { createHeadscaleConnector, createTailscaleConnector } from "@dopusk/connector-tailscale";
import {
  type Actor,
  applySystemSnapshot,
  getConnectorSchema,
  listDrift,
  runSystemReconcile,
} from "@dopusk/core";
import { createServicePool, syncTargetSystems } from "@dopusk/db";
import { createTestDatabase, ManualClock, startPostgres, type TestDatabase } from "@dopusk/testing";
import { createDefaultConnectorRegistry } from "../src/connectors";

const PG_FIXTURE_PASSWORD = "connector-fixture";

async function snapshotFromConnector(
  db: TestDatabase["appDb"],
  input: {
    systemId: string;
    systemCode: string;
    identitySystemCode: string;
    connector: Connector;
    clock: ManualClock;
  },
) {
  const objects = await input.connector.listObjects();
  const membersByGroup = new Map<string, readonly ExternalMember[]>();
  for (const obj of objects) {
    if (obj.kind === "group") {
      membersByGroup.set(obj.externalId, await input.connector.listMembers(obj.externalId));
    }
  }
  return applySystemSnapshot(db, {
    systemId: input.systemId,
    systemCode: input.systemCode,
    identitySystemCode: input.identitySystemCode,
    objects,
    membersByGroup,
    clock: input.clock,
  });
}

function createKeycloakStateStub() {
  const svcUser = {
    id: "kc-svc-1",
    username: "service-account-dopusk",
    enabled: true,
    emailVerified: true,
  };
  const targetUser = {
    id: "kc-u-1",
    username: "kc.offboard",
    email: "kc.offboard@example.com",
    enabled: true,
    emailVerified: true,
  };
  const clients = [
    { id: "c-dopusk", clientId: "dopusk" },
    { id: "c-mgmt", clientId: "realm-management" },
  ];
  const group = {
    id: "g-ops",
    name: "ops",
    path: "/ops",
    subGroupCount: 0,
    realmRoles: [],
    clientRoles: {},
  };

  const fetch: FetchLike = async (input, init) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    const method = (init?.method ?? "GET").toUpperCase();
    const path = url.pathname;

    if (path.endsWith("/protocol/openid-connect/token") && method === "POST") {
      return Response.json({ access_token: "kc-token", expires_in: 300 });
    }
    if (path === "/admin/realms/main" && method === "GET") {
      return Response.json({});
    }
    if (
      method === "GET" &&
      (/^\/admin\/realms\/main\/roles\/[^/]+\/users$/.test(path) ||
        /^\/admin\/realms\/main\/clients\/[^/]+\/roles\/[^/]+\/users$/.test(path))
    ) {
      return Response.json([]);
    }
    if (path === "/admin/realms/main/groups" && method === "GET") {
      const first = Number(url.searchParams.get("first") ?? "0");
      return Response.json(first === 0 ? [group] : []);
    }
    if (
      path === "/admin/realms/main/group-by-path/ops" ||
      path === "/admin/realms/main/group-by-path/%2Fops"
    ) {
      return Response.json(group);
    }
    if (path === "/admin/realms/main/groups/g-ops/members" && method === "GET") {
      const first = Number(url.searchParams.get("first") ?? "0");
      return Response.json(first === 0 ? [targetUser] : []);
    }
    if (path === "/admin/realms/main/roles" && method === "GET") {
      return Response.json([]);
    }
    if (path === "/admin/realms/main/clients" && method === "GET") {
      const clientId = url.searchParams.get("clientId");
      if (clientId) {
        return Response.json(clients.filter((c) => c.clientId === clientId));
      }
      const first = Number(url.searchParams.get("first") ?? "0");
      return Response.json(first === 0 ? clients : []);
    }
    if (
      path.startsWith("/admin/realms/main/clients/") &&
      path.endsWith("/roles") &&
      method === "GET"
    ) {
      return Response.json([]);
    }
    if (path === "/admin/realms/main/clients/c-dopusk/service-account-user" && method === "GET") {
      return Response.json(svcUser);
    }
    if (path === "/admin/realms/main/users" && method === "GET") {
      const first = Number(url.searchParams.get("first") ?? "0");
      return Response.json(first === 0 ? [svcUser, targetUser] : []);
    }
    if (path === "/admin/realms/main/users/kc-u-1" && method === "GET") {
      return Response.json(targetUser);
    }
    if (path === "/admin/realms/main/users/kc-u-1" && method === "PUT") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { enabled?: boolean };
      if (typeof body.enabled === "boolean") {
        targetUser.enabled = body.enabled;
      }
      return new Response(null, { status: 204 });
    }
    if (path === "/admin/realms/main/users/kc-u-1/logout" && method === "POST") {
      return new Response(null, { status: 204 });
    }
    if (
      path === "/admin/realms/main/users/kc-u-1/role-mappings/clients/c-mgmt/composite" &&
      method === "GET"
    ) {
      return Response.json([]);
    }
    throw new Error(`Unexpected Keycloak stub route: ${method} ${path}${url.search}`);
  };

  return { targetUser, fetch };
}

function createTailscaleStateStub() {
  const user = {
    id: "100",
    loginName: "ts.offboard@example.com",
    displayName: "TS Offboard",
    role: "member",
    status: "active",
    type: "member",
  };
  const policy = JSON.stringify({
    groups: { "group:staff": ["ts.offboard@example.com"] },
    grants: [{ src: ["group:staff"], dst: ["tag:app"], ip: ["tcp:443"] }],
  });

  const fetch = async (url: URL, init: RequestInit): Promise<Response> => {
    const method = (init.method ?? "GET").toUpperCase();
    if (url.pathname === "/api/v2/oauth/token" && method === "POST") {
      return Response.json({
        access_token: "ts-token",
        token_type: "Bearer",
        expires_in: 3600,
      });
    }
    if (url.pathname === "/api/v2/tailnet/-/acl" && method === "GET") {
      return new Response(policy, { headers: { etag: '"1"' } });
    }
    if (url.pathname === "/api/v2/tailnet/-/users" && method === "GET") {
      return Response.json({ users: [user] });
    }
    if (url.pathname === "/api/v2/users/100/suspend" && method === "POST") {
      user.status = "suspended";
      return new Response(null, { status: 200 });
    }
    throw new Error(`Unexpected Tailscale stub route: ${method} ${url.pathname}`);
  };

  return { user, fetch };
}

function createHeadscaleStateStub() {
  const user = {
    id: "1",
    name: "hs-offboard",
    displayName: "HS Offboard",
    email: "hs.offboard@example.com",
    providerId: "hs-provider-1",
  };
  const nodes = [
    {
      id: "10",
      user,
      expiry: "2027-12-01T00:00:00Z",
      lastSeen: "2026-11-10T09:00:00Z",
    },
  ];
  const preAuthKeys = [
    {
      id: "20",
      user,
      expiration: "2027-12-01T00:00:00Z",
    },
  ];
  const policy = JSON.stringify({
    groups: { "group:staff": ["hs.offboard@example.com"] },
    grants: [{ src: ["group:staff"], dst: ["tag:internal"], ip: ["tcp:443"] }],
  });

  const fetch = async (url: URL, init: RequestInit): Promise<Response> => {
    const method = (init.method ?? "GET").toUpperCase();
    if (url.pathname === "/api/v1/policy" && method === "GET") {
      return Response.json({ policy, updatedAt: "2026-11-10T09:00:00Z" });
    }
    if (url.pathname === "/api/v1/user" && method === "GET") {
      return Response.json({ users: [user] });
    }
    if (url.pathname === "/api/v1/node" && method === "GET") {
      return Response.json({ nodes });
    }
    if (url.pathname === "/api/v1/preauthkey" && method === "GET") {
      return Response.json({ preAuthKeys });
    }
    if (url.pathname === "/api/v1/preauthkey/expire" && method === "POST") {
      const body = JSON.parse(String(init.body ?? "{}")) as { id?: string };
      const key = preAuthKeys.find((entry) => entry.id === body.id);
      if (key) key.expiration = "2026-11-10T10:05:00Z";
      return Response.json({});
    }
    if (url.pathname === "/api/v1/node/10/expire" && method === "POST") {
      if (nodes[0]) nodes[0].expiry = "2026-11-10T10:05:00Z";
      return Response.json({ node: nodes[0] });
    }
    throw new Error(`Unexpected Headscale stub route: ${method} ${url.pathname}`);
  };

  return { nodes, fetch };
}

describe("drift disabled_by_dopusk state across all disableAccount connectors", () => {
  let tdb: TestDatabase;
  let pgTarget: Awaited<ReturnType<typeof startPostgres>>;
  let pgAdminPool: ReturnType<typeof createServicePool>;
  let adminActor: Extract<Actor, { kind: "user" }>;
  let config: AppConfig;
  const clock = new ManualClock("2026-11-10T10:00:00.000Z");

  beforeAll(async () => {
    [tdb, pgTarget] = await Promise.all([createTestDatabase(), startPostgres()]);
    pgAdminPool = createServicePool({ connectionString: pgTarget.url, max: 2 });
    await pgAdminPool.query(`
      CREATE ROLE app_ro NOLOGIN;
      CREATE ROLE dopusk_conn LOGIN CREATEROLE PASSWORD '${PG_FIXTURE_PASSWORD}';
      GRANT app_ro TO dopusk_conn WITH ADMIN TRUE, INHERIT FALSE, SET FALSE;
      GRANT pg_signal_backend TO dopusk_conn WITH INHERIT TRUE, SET FALSE;
      CREATE ROLE db_offboard LOGIN;
      GRANT db_offboard TO dopusk_conn WITH ADMIN TRUE, INHERIT FALSE, SET FALSE;
      GRANT app_ro TO db_offboard;
      CREATE ROLE db_jit_nologin NOLOGIN;
      GRANT app_ro TO db_jit_nologin;
    `);

    const adminPerson = await tdb.ownerDb
      .insertInto("person")
      .values({ login: "state.admin", full_name: "State Admin", email: "state.admin@example.com" })
      .returning("id")
      .executeTakeFirstOrThrow();
    adminActor = {
      kind: "user",
      userId: "state-admin-user",
      personId: Number(adminPerson.id),
      login: "state.admin",
      role: "admin",
      locale: "en",
    };

    config = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        DOPUSK_AUTH_SECRET: "worker-drift-state-session-secret-32",
        DOPUSK_OIDC_CLIENT_SECRET: "worker-drift-state-oidc-secret",
      },
      {
        profile: "api",
        yaml: [
          "app:",
          "  baseUrl: https://dopusk.example.com",
          "auth:",
          "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
          "  identitySystem: keycloak",
          "systems:",
          "  - code: keycloak",
          "    name: Keycloak",
          "    type: keycloak",
          "    connection:",
          "      baseUrl: https://idp.example.com",
          "      realm: main",
          "      clientId: dopusk",
          "    secrets: { clientSecretEnv: KC_SEC }",
          "    reconcileCeiling: observe",
          "  - code: gitlab",
          "    name: GitLab",
          "    type: gitlab",
          "    connection:",
          "      baseUrl: https://gitlab.example.com",
          "    secrets: { tokenEnv: GL_SEC }",
          "    reconcileCeiling: observe",
          "  - code: github",
          "    name: GitHub",
          "    type: github",
          "    connection:",
          "      org: example",
          "      clientId: Iv1.example",
          "      scope:",
          "        org: true",
          "        teams: [engineering]",
          "    secrets: { privateKeyEnv: GH_SEC }",
          "    reconcileCeiling: observe",
          "  - code: postgres",
          "    name: PostgreSQL",
          "    type: postgres",
          "    connection:",
          "      roles: [app_ro]",
          "    secrets: { urlEnv: PG_SEC }",
          "    reconcileCeiling: observe",
          "  - code: tailscale",
          "    name: Tailscale",
          "    type: tailscale",
          "    connection:",
          "      oauthClientId: example-client",
          "      scope:",
          "        groups: [staff]",
          "    secrets: { oauthClientSecretEnv: TS_SEC }",
          "    reconcileCeiling: observe",
          "  - code: headscale",
          "    name: Headscale",
          "    type: headscale",
          "    connection:",
          "      baseUrl: https://headscale.example.com",
          "      scope:",
          "        groups: [staff]",
          "    secrets: { apiKeyEnv: HS_SEC }",
          "    reconcileCeiling: observe",
          "  - code: sentry",
          "    name: Sentry",
          "    type: sentry",
          "    connection:",
          "      baseUrl: https://sentry.example.com",
          "      organizationSlug: example-org",
          "    secrets: { tokenEnv: SN_SEC }",
          "    reconcileCeiling: observe",
          "",
        ].join("\n"),
      },
    );

    await syncTargetSystems(tdb.ownerDb, config.systems);
  }, 120_000);

  afterAll(async () => {
    await pgAdminPool?.end();
    await pgTarget?.stop();
    await tdb?.stop();
  }, 60_000);

  it("enumerates all 7 disableAccount connectors, keeps disabled_by_dopusk while disabled, and clears it after external re-enable except Headscale and Sentry", async () => {
    const registry = createDefaultConnectorRegistry();
    const disableCapableTypes = Object.keys(registry)
      .filter((type) => {
        const probeConnection =
          type === "github"
            ? { org: "example", clientId: "Iv1.example", scope: { org: true } }
            : undefined;
        return getConnectorSchema(type, probeConnection)?.capabilities.includes("disableAccount");
      })
      .sort();

    expect(disableCapableTypes).toEqual([
      "github",
      "gitlab",
      "headscale",
      "keycloak",
      "postgres",
      "sentry",
      "tailscale",
    ]);
    expect(disableCapableTypes).toHaveLength(7);

    const systems = await tdb.ownerDb
      .selectFrom("target_system")
      .select(["id", "code", "connector_type"])
      .execute();
    const sysIdByCode = new Map(systems.map((s) => [s.code, s.id]));

    const kcStub = createKeycloakStateStub();
    const kcConnector = createKeycloakConnector(
      {
        connection: { baseUrl: "https://idp.example.com", realm: "main", clientId: "dopusk" },
        secrets: { clientSecretEnv: "kc-secret" },
      },
      { clock, fetch: kcStub.fetch },
    );

    const glStub = createGitLabStub({
      token: "gl-token",
      users: [
        {
          id: 101,
          username: "gl.offboard",
          name: "GL Offboard",
          email: "gl.offboard@example.com",
          state: "active",
          identities: [],
        },
      ],
      groups: [{ id: 10, path: "core", full_path: "platform/core", name: "Core" }],
      groupMembers: {
        "platform/core": [{ userId: 101, level: 30, expiresAt: null }],
      },
    });
    const glConnector = createGitLabConnector({
      connection: { baseUrl: glStub.url },
      secrets: { tokenEnv: "gl-token" },
    });

    const ghStub = createGitHubStub(() => clock.now().getTime());
    let ghBobReadded = false;
    const ghConnector = createGitHubConnector(
      {
        connection: { ...ghStub.connection, scope: { org: true, teams: ["engineering"] } },
        secrets: ghStub.secrets,
      },
      {
        now: () => clock.now().getTime(),
        fetch: async (url, init) => {
          const res = await ghStub.fetch(url, init);
          if (ghBobReadded && url.pathname === "/orgs/example/members") {
            const members = (await res.json()) as Array<{ id: number; login: string }>;
            const roleFilter = url.searchParams.get("role") ?? "all";
            if (
              (roleFilter === "all" || roleFilter === "member") &&
              !members.some((m) => m.id === 12)
            ) {
              members.push({ id: 12, login: "bob" });
            }
            return Response.json(members);
          }
          return res;
        },
      },
    );

    const pgConnUrl = new URL(pgTarget.url);
    pgConnUrl.username = "dopusk_conn";
    pgConnUrl.password = PG_FIXTURE_PASSWORD;
    const pgConnector = createPostgresConnector({
      connection: { roles: ["app_ro"] },
      secrets: { urlEnv: pgConnUrl.href },
    });

    const tsStub = createTailscaleStateStub();
    const tsConnector = createTailscaleConnector(
      {
        connection: { oauthClientId: "example-client", scope: { groups: ["staff"] } },
        secrets: { oauthClientSecretEnv: "ts-secret" },
      },
      { now: () => clock.now().getTime(), fetch: tsStub.fetch },
    );

    const hsStub = createHeadscaleStateStub();
    const hsConnector = createHeadscaleConnector(
      {
        connection: { baseUrl: "https://headscale.example.com", scope: { groups: ["staff"] } },
        secrets: { apiKeyEnv: "hs-key" },
      },
      { now: () => clock.now().getTime(), fetch: hsStub.fetch },
    );

    // Sentry has no disabled member: disabling removes the member from the organization.
    const sentryStub = createSentryStub();
    const sentryConnector = createSentryConnector(
      {
        connection: {
          baseUrl: sentryStub.connection.baseUrl,
          organizationSlug: sentryStub.connection.organizationSlug,
        },
        secrets: sentryStub.secrets,
      },
      { fetch: sentryStub.fetch, now: () => clock.now().getTime() },
    );

    interface Scenario {
      readonly code: string;
      readonly entitlementRef: Record<string, unknown>;
      readonly targetExternalId: string;
      readonly targetLogin: string;
      readonly connector: Connector;
      readonly reenableExternally: () => Promise<void>;
      readonly stateAfterDisableSnapshot: "disabled_by_dopusk" | "not_in_system";
      readonly clearsOnReenable: boolean;
    }

    const scenarios: readonly Scenario[] = [
      {
        code: "keycloak",
        entitlementRef: { object: "/ops" },
        targetExternalId: "kc-u-1",
        targetLogin: "kc.offboard",
        connector: kcConnector,
        reenableExternally: async () => {
          kcStub.targetUser.enabled = true;
        },
        stateAfterDisableSnapshot: "disabled_by_dopusk",
        clearsOnReenable: true,
      },
      {
        code: "gitlab",
        entitlementRef: { object: "group:platform/core", level: "developer" },
        targetExternalId: "101",
        targetLogin: "gl.offboard",
        connector: glConnector,
        reenableExternally: async () => {
          const user = glStub.state.users.get(101);
          if (!user) throw new Error("Missing GitLab stub user");
          user.state = "active";
        },
        stateAfterDisableSnapshot: "disabled_by_dopusk",
        clearsOnReenable: true,
      },
      {
        code: "github",
        entitlementRef: { object: "org:example", level: "member" },
        targetExternalId: "12",
        targetLogin: "bob",
        connector: ghConnector,
        reenableExternally: async () => {
          ghBobReadded = true;
        },
        stateAfterDisableSnapshot: "not_in_system",
        clearsOnReenable: true,
      },
      {
        code: "postgres",
        entitlementRef: { object: "app_ro" },
        targetExternalId: "db_offboard",
        targetLogin: "db_offboard",
        connector: pgConnector,
        reenableExternally: async () => {
          await pgAdminPool.query("ALTER ROLE db_offboard LOGIN");
        },
        stateAfterDisableSnapshot: "disabled_by_dopusk",
        clearsOnReenable: true,
      },
      {
        code: "tailscale",
        entitlementRef: { object: "group:staff" },
        targetExternalId: "ts.offboard@example.com",
        targetLogin: "ts.offboard@example.com",
        connector: tsConnector,
        reenableExternally: async () => {
          tsStub.user.status = "active";
        },
        stateAfterDisableSnapshot: "disabled_by_dopusk",
        clearsOnReenable: true,
      },
      {
        code: "headscale",
        entitlementRef: { object: "group:staff" },
        targetExternalId: "hs.offboard@example.com",
        targetLogin: "hs.offboard@example.com",
        connector: hsConnector,
        reenableExternally: async () => {
          if (hsStub.nodes[0]) {
            hsStub.nodes[0].expiry = "2028-01-01T00:00:00Z";
          }
        },
        stateAfterDisableSnapshot: "disabled_by_dopusk",
        clearsOnReenable: false,
      },
      {
        code: "sentry",
        entitlementRef: { object: "team:backend-core" },
        targetExternalId: "13",
        targetLogin: "bob@example.com",
        connector: sentryConnector,
        reenableExternally: async () => {
          // Invited again under the same member ID; a Sentry snapshot reports no enabled state.
          sentryStub.members.push({
            id: "13",
            email: "bob@example.com",
            name: "Bob",
            orgRole: "member",
            teams: ["backend-core"],
          });
        },
        stateAfterDisableSnapshot: "not_in_system",
        clearsOnReenable: false,
      },
    ];

    expect(scenarios.map((s) => s.code).sort()).toEqual(disableCapableTypes);

    try {
      for (const scenario of scenarios) {
        const systemId = sysIdByCode.get(scenario.code);
        if (!systemId) throw new Error(`Missing target_system ${scenario.code}`);

        await tdb.ownerDb
          .insertInto("entitlement")
          .values({
            system_id: systemId,
            code: `${scenario.code}-ent`,
            name: `${scenario.code} Ent`,
            external_ref: JSON.stringify(scenario.entitlementRef),
            approval_class: "standard",
            term_policy: "class",
            reconcile_mode: "observe",
          })
          .execute();

        clock.set("2026-11-10T10:00:00.000Z");
        const snap1 = await snapshotFromConnector(tdb.appDb, {
          systemId,
          systemCode: scenario.code,
          identitySystemCode: "keycloak",
          connector: scenario.connector,
          clock,
        });

        const sysCfg = config.systems.find((s) => s.code === scenario.code);
        const schema = getConnectorSchema(scenario.code, sysCfg?.connection);
        const rec1 = await runSystemReconcile(tdb.appDb, systemId, {
          clock,
          ceiling: "observe",
          accountDirectory: schema?.accountDirectory,
          schema,
          snapshotAt: snap1.snapshotAt,
        });
        expect(rec1.status).toBe("done");

        const accountRow = await tdb.ownerDb
          .selectFrom("external_account")
          .select(["id", "external_id", "login"])
          .where("system_id", "=", systemId)
          .where("external_id", "=", scenario.targetExternalId)
          .executeTakeFirstOrThrow();

        // Disable via the real connector, then mark external_account.disabled_at at T1 > T0.
        if (!scenario.connector.disableAccount) {
          throw new Error(`Connector ${scenario.code} does not implement disableAccount`);
        }
        const disabledResult = await scenario.connector.disableAccount({
          externalId: scenario.targetExternalId,
          login: scenario.targetLogin,
        });
        expect(disabledResult.result).toBe("changed");

        clock.set("2026-11-10T10:05:00.000Z");
        await tdb.ownerDb
          .updateTable("external_account")
          .set({ disabled_at: clock.now() })
          .where("id", "=", accountRow.id)
          .execute();

        // Snapshot T0 is older than disabled_at T1 -> disabled_by_dopusk stays.
        const beforeNewSnap = await listDrift(
          tdb.appDb,
          adminActor,
          { system: scenario.code, open: true, limit: 100 },
          { config },
        );
        const staleRow = beforeNewSnap.items.find(
          (item) => item.account?.id === Number(accountRow.id),
        );
        expect(staleRow?.account?.sourceState).toBe("disabled_by_dopusk");

        // Newer snapshot at T1.5 > T1 while still disabled keeps disabled_by_dopusk (not_in_system on GitHub).
        clock.set("2026-11-10T10:30:00.000Z");
        await snapshotFromConnector(tdb.appDb, {
          systemId,
          systemCode: scenario.code,
          identitySystemCode: "keycloak",
          connector: scenario.connector,
          clock,
        });

        const whileDisabled = await listDrift(
          tdb.appDb,
          adminActor,
          { system: scenario.code, open: true, limit: 100 },
          { config },
        );
        const disabledRow = whileDisabled.items.find(
          (item) => item.account?.id === Number(accountRow.id),
        );
        expect(disabledRow?.account?.id).toBe(Number(accountRow.id));
        expect(disabledRow?.account?.sourceState).toBe(scenario.stateAfterDisableSnapshot);

        // Re-enable outside dopusk, then take a newer snapshot at T2 > T1.5.
        await scenario.reenableExternally();
        clock.set("2026-11-10T11:00:00.000Z");
        await snapshotFromConnector(tdb.appDb, {
          systemId,
          systemCode: scenario.code,
          identitySystemCode: "keycloak",
          connector: scenario.connector,
          clock,
        });

        const afterReenable = await listDrift(
          tdb.appDb,
          adminActor,
          { system: scenario.code, open: true, limit: 100 },
          { config },
        );
        const freshRow = afterReenable.items.find(
          (item) => item.account?.id === Number(accountRow.id),
        );
        expect(freshRow?.account?.id).toBe(Number(accountRow.id));
        if (scenario.clearsOnReenable) {
          expect(freshRow?.account?.sourceState).toBeUndefined();
        } else {
          expect(freshRow?.account?.sourceState).toBe("disabled_by_dopusk");
        }

        // PostgreSQL NOLOGIN without disabled_at must not become disabled_in_source (normal in JIT mode).
        if (scenario.code === "postgres") {
          const jitRow = afterReenable.items.find(
            (item) => item.account?.externalId === "db_jit_nologin",
          );
          expect(jitRow?.account?.externalId).toBe("db_jit_nologin");
          expect(jitRow?.account?.sourceState).toBeUndefined();
        }
      }
    } finally {
      glStub.stop();
    }
  }, 120_000);
});
