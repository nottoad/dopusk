import { describe, expect, it } from "bun:test";
import {
  ConnectorError,
  type ConnectorSchemaMap,
  ConnectorValidationError,
  validateExternalRef,
} from "@dopusk/connector-kit";
import { configureLogging } from "@dopusk/observability";
import {
  createKeycloakConnector,
  createKeycloakConnectorSchema,
  KEYCLOAK_CONNECTOR_SCHEMA,
  KEYCLOAK_CONNECTOR_TYPE,
  keycloakConnectionSchema,
  parseFullName,
} from "../src/index";
import { KEYCLOAK_CONNECTOR_SCHEMA as SUBPATH_SCHEMA } from "../src/schema";

// Matches the real GET /admin/serverinfo shape returned to a realm service client in Keycloak 26.8.2 (no systemInfo).
const REAL_KEYCLOAK_SERVERINFO = {
  profileInfo: { name: "community" },
  features: [{ name: "ADMIN_FINE_GRAINED_AUTHZ_V2", enabled: true }],
  cryptoInfo: {},
  themes: {},
  socialProviders: [],
  identityProviders: [],
  providers: {},
  protocolMapperTypes: {},
  builtinProtocolMappers: {},
  clientInstallations: {},
  componentTypes: {},
  passwordPolicies: [],
  enums: {},
  parameterizedScopeTypes: [],
};

function pageOf<T>(items: readonly T[], params: URLSearchParams): T[] {
  const first = Number(params.get("first") ?? "0");
  const max = Number(params.get("max") ?? String(items.length));
  return first >= items.length ? [] : items.slice(first, first + max);
}

describe("Keycloak connector schema", () => {
  it("normalizes the connection base URL while preserving its path prefix", () => {
    const connection = keycloakConnectionSchema.parse({
      baseUrl: "https://idp.example.test/keycloak///",
      realm: "main",
      clientId: "dopusk-worker",
    });

    expect(connection.baseUrl).toBe("https://idp.example.test/keycloak");
  });

  it("exports schema subpath without network dependencies and rejects invalid object paths", () => {
    expect(SUBPATH_SCHEMA).toBe(KEYCLOAK_CONNECTOR_SCHEMA);
    expect(KEYCLOAK_CONNECTOR_SCHEMA.type).toBe(KEYCLOAK_CONNECTOR_TYPE);
    expect(KEYCLOAK_CONNECTOR_SCHEMA.capabilities).toEqual([
      "ensureAccount",
      "disableAccount",
      "enableAccount",
      "ensureEntitlement",
    ]);

    const schemas: ConnectorSchemaMap = { keycloak: KEYCLOAK_CONNECTOR_SCHEMA };

    expect(validateExternalRef(schemas, "keycloak", { object: "/dev-team" })).toEqual({
      object: "/dev-team",
    });
    expect(
      validateExternalRef(schemas, "keycloak", {
        object: "/dev-team/backend",
        realmRoles: ["app-editor"],
        clientRoles: [{ client: "sample-app", role: "sample-reader" }],
      }),
    ).toEqual({
      object: "/dev-team/backend",
      realmRoles: ["app-editor"],
      clientRoles: [{ client: "sample-app", role: "sample-reader" }],
    });

    expect(
      validateExternalRef(schemas, "keycloak", {
        object: "/dev-team/v1.0",
      }),
    ).toEqual({
      object: "/dev-team/v1.0",
    });

    for (const bad of [
      {},
      { object: "" },
      { object: "/" },
      { object: "dev-team" },
      { object: "/dev-team/" },
      { object: "/." },
      { object: "/.." },
      { object: "/../groups/00000000-0000-0000-0000-000000000001" },
      { object: "/dev-team/./backend" },
      { object: "/dev-team/../other" },
    ]) {
      let caught: unknown;
      try {
        validateExternalRef(schemas, "keycloak", bad);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ConnectorValidationError);
      expect((caught as ConnectorValidationError).issues[0]?.path).toBe("externalRef.object");
    }
  });

  it("rejects realm-management client roles and administrative realm roles with empty config", () => {
    const schemas: ConnectorSchemaMap = { keycloak: createKeycloakConnectorSchema() };

    let clientErr: unknown;
    try {
      validateExternalRef(schemas, "keycloak", {
        object: "/dev-team",
        clientRoles: [{ client: "realm-management", role: "view-users" }],
      });
    } catch (error) {
      clientErr = error;
    }
    expect(clientErr).toBeInstanceOf(ConnectorValidationError);
    expect((clientErr as ConnectorValidationError).issues[0]?.path).toBe(
      "externalRef.clientRoles.0",
    );

    for (const adminRole of ["admin", "create-realm", "manage-realm", "realm-admin"]) {
      let realmErr: unknown;
      try {
        validateExternalRef(schemas, "keycloak", {
          object: "/dev-team",
          realmRoles: [adminRole],
        });
      } catch (error) {
        realmErr = error;
      }
      expect(realmErr).toBeInstanceOf(ConnectorValidationError);
      expect((realmErr as ConnectorValidationError).issues[0]?.path).toBe(
        "externalRef.realmRoles.0",
      );
    }
  });

  it("extends forbidden roles from connection.forbiddenRoles", () => {
    const schema = createKeycloakConnectorSchema({
      forbiddenRoles: {
        realm: ["realm-admin-custom"],
        clients: { "sample-app": ["sample-writer"] },
      },
    });
    const schemas: ConnectorSchemaMap = { keycloak: schema };

    expect(() =>
      validateExternalRef(schemas, "keycloak", {
        object: "/dev-team",
        realmRoles: ["realm-admin-custom"],
      }),
    ).toThrow(ConnectorValidationError);

    expect(() =>
      validateExternalRef(schemas, "keycloak", {
        object: "/dev-team",
        clientRoles: [{ client: "sample-app", role: "sample-writer" }],
      }),
    ).toThrow(ConnectorValidationError);

    expect(
      validateExternalRef(schemas, "keycloak", {
        object: "/dev-team",
        realmRoles: ["app-viewer"],
        clientRoles: [{ client: "sample-app", role: "sample-reader" }],
      }),
    ).toEqual({
      object: "/dev-team",
      realmRoles: ["app-viewer"],
      clientRoles: [{ client: "sample-app", role: "sample-reader" }],
    });
  });

  it("rejects unknown keys in Keycloak connection, forbiddenRoles, personAttributes, and import with field paths", () => {
    const connTypo = keycloakConnectionSchema.safeParse({
      baseUrl: "https://idp.example.com",
      realm: "main",
      clientId: "dopusk-service",
      protectedAcounts: ["break-glass"],
    });
    expect(connTypo.success).toBe(false);
    if (!connTypo.success) {
      expect(connTypo.error.issues[0]?.path.join(".")).toBe("");
      expect(connTypo.error.issues[0]?.message).toContain("protectedAcounts");
    }

    const forbiddenTypo = keycloakConnectionSchema.safeParse({
      baseUrl: "https://idp.example.com",
      realm: "main",
      clientId: "dopusk-service",
      forbiddenRoles: { realms: ["auditor"] },
    });
    expect(forbiddenTypo.success).toBe(false);
    if (!forbiddenTypo.success) {
      expect(forbiddenTypo.error.issues[0]?.path.join(".")).toBe("forbiddenRoles");
      expect(forbiddenTypo.error.issues[0]?.message).toContain("realms");
    }

    const importTypo = keycloakConnectionSchema.safeParse({
      baseUrl: "https://idp.example.com",
      realm: "main",
      clientId: "dopusk-service",
      import: { excludeGroup: ["/admins"] },
    });
    expect(importTypo.success).toBe(false);
    if (!importTypo.success) {
      expect(importTypo.error.issues[0]?.path.join(".")).toBe("import");
      expect(importTypo.error.issues[0]?.message).toContain("excludeGroup");
    }

    const attrsTypo = keycloakConnectionSchema.safeParse({
      baseUrl: "https://idp.example.com",
      realm: "main",
      clientId: "dopusk-service",
      personAttributes: { titleKey: "jobTitle" },
    });
    expect(attrsTypo.success).toBe(false);
    if (!attrsTypo.success) {
      expect(attrsTypo.error.issues[0]?.path.join(".")).toBe("personAttributes");
      expect(attrsTypo.error.issues[0]?.message).toContain("titleKey");
    }

    expect(
      keycloakConnectionSchema.safeParse({
        baseUrl: "https://idp.example.com",
        realm: "main",
        clientId: "dopusk-service",
        import: {
          excludeGroups: ["/admins"],
          excludeAccounts: ["dopusk-service"],
          serviceAccounts: ["ci-bot"],
          legacyAccounts: ["migration-bot"],
          externalAccounts: ["partner.user"],
        },
      }).success,
    ).toBe(true);
  });

  it("validates directRoles mode and keep role identifiers with remove as default", () => {
    const empty = keycloakConnectionSchema.parse({
      baseUrl: "https://idp.example.com",
      realm: "main",
      clientId: "dopusk-service",
      directRoles: {},
    }) as Record<string, unknown>;
    expect(empty.directRoles).toEqual({ mode: "remove", keep: [] });

    const configured = keycloakConnectionSchema.parse({
      baseUrl: "https://idp.example.com",
      realm: "main",
      clientId: "dopusk-service",
      directRoles: {
        mode: "ignore",
        keep: ["realm: app-viewer ", "client: sample-app : sample-reader "],
      },
    }) as Record<string, unknown>;
    expect(configured.directRoles).toEqual({
      mode: "ignore",
      keep: ["realm:app-viewer", "client:sample-app:sample-reader"],
    });

    for (const badDirectRoles of [
      { mode: "keep" },
      { modes: "ignore" },
      { keep: ["app-viewer"] },
      { keep: ["realm:"] },
      { keep: ["realm:   "] },
      { keep: ["client:sample-app"] },
      { keep: ["client:sample-app:"] },
      { keep: ["client::sample-reader"] },
    ]) {
      const parsed = keycloakConnectionSchema.safeParse({
        baseUrl: "https://idp.example.com",
        realm: "main",
        clientId: "dopusk-service",
        directRoles: badDirectRoles,
      });
      expect(parsed.success).toBe(false);
    }
  });
});

describe("Keycloak connector client behavior", () => {
  it("caches tokens until expiry, refreshes after expiry, and retries once on 401", async () => {
    let nowMs = 1_000_000;
    let tokenCalls = 0;
    let realmCalls = 0;

    const connector = createKeycloakConnector(
      {
        connection: {
          baseUrl: "https://idp.example.com",
          realm: "main",
          clientId: "dopusk-service",
        },
        secrets: {
          clientSecretEnv: "super-secret-kc-client-value",
        },
      },
      {
        clock: { now: () => new Date(nowMs) },
        fetch: async (input) => {
          const url = String(input);
          if (url.endsWith("/protocol/openid-connect/token")) {
            tokenCalls += 1;
            return new Response(
              JSON.stringify({ access_token: `tok-${tokenCalls}`, expires_in: 60 }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (url.endsWith("/admin/serverinfo")) {
            return new Response(JSON.stringify(REAL_KEYCLOAK_SERVERINFO), { status: 200 });
          }
          if (url.endsWith("/admin/realms/main")) {
            realmCalls += 1;
            if (realmCalls === 3) {
              return new Response("expired", { status: 401 });
            }
            return new Response(JSON.stringify({ adminPermissionsEnabled: true }), { status: 200 });
          }
          return new Response("[]", { status: 200 });
        },
      },
    );

    const check1 = await connector.check();
    expect(check1.reachable).toBe(true);
    expect(check1.version).toBeUndefined();
    expect(check1.warnings).toEqual([]);
    expect(tokenCalls).toBe(1);

    // Within TTL (60s - 6s margin = 54s): cached token is reused.
    nowMs += 30_000;
    await connector.check();
    expect(tokenCalls).toBe(1);

    // 401 on realm metadata triggers a single refresh and retry.
    await connector.check();
    expect(tokenCalls).toBe(2);

    // Advance past expiry (now + 55s): forces refresh.
    nowMs += 55_000;
    await connector.check();
    expect(tokenCalls).toBe(3);
  });

  it("reports missing permissions without a warning on real serverinfo shape without systemInfo", async () => {
    const connector = createKeycloakConnector(
      {
        connection: {
          baseUrl: "https://idp.example.com",
          realm: "main",
          clientId: "dopusk-service",
        },
        secrets: {
          clientSecretEnv: "super-secret-kc-client-value",
        },
      },
      {
        fetch: async (input) => {
          const url = String(input);
          if (url.endsWith("/protocol/openid-connect/token")) {
            return new Response(JSON.stringify({ access_token: "tok-1", expires_in: 300 }), {
              status: 200,
            });
          }
          if (url.endsWith("/admin/serverinfo")) {
            return new Response(JSON.stringify(REAL_KEYCLOAK_SERVERINFO), { status: 200 });
          }
          if (url.includes("/roles")) {
            return new Response(JSON.stringify({ error: "Forbidden" }), { status: 403 });
          }
          if (url.endsWith("/admin/realms/main")) {
            return new Response(JSON.stringify({ adminPermissionsEnabled: true }), { status: 200 });
          }
          return new Response("[]", { status: 200 });
        },
      },
    );

    const check = await connector.check();
    expect(check.reachable).toBe(true);
    expect(check.version).toBeUndefined();
    expect(check.warnings).toEqual([]);
    expect(check.missingPermissions).toEqual(["roles_view"]);
  });

  it("reports missing users_map_roles when directRoles.mode is remove (default) and stays silent when ignore", async () => {
    const mockFetch = (options: {
      users: Array<{ id: string; username: string; access?: Record<string, boolean> }>;
      userDetails?: Record<
        string,
        { id: string; username: string; access?: Record<string, boolean> }
      >;
      serviceAccount?: { id: string; username: string; access?: Record<string, boolean> };
    }) => {
      return async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith("/protocol/openid-connect/token")) {
          return new Response(JSON.stringify({ access_token: "tok-1", expires_in: 300 }), {
            status: 200,
          });
        }
        if (url.endsWith("/admin/serverinfo")) {
          return new Response(JSON.stringify(REAL_KEYCLOAK_SERVERINFO), { status: 200 });
        }
        if (url.endsWith("/admin/realms/main")) {
          return new Response(JSON.stringify({ adminPermissionsEnabled: true }), { status: 200 });
        }
        if (url.includes("/users?")) {
          return new Response(JSON.stringify(options.users), { status: 200 });
        }
        if (options.userDetails) {
          for (const [id, detail] of Object.entries(options.userDetails)) {
            if (url.endsWith(`/users/${id}`)) {
              return new Response(JSON.stringify(detail), { status: 200 });
            }
          }
        }
        if (options.serviceAccount) {
          if (url.includes("/clients?clientId=dopusk-service")) {
            return new Response(
              JSON.stringify([{ id: "client-svc", clientId: "dopusk-service" }]),
              { status: 200 },
            );
          }
          if (url.endsWith("/clients/client-svc/service-account-user")) {
            return new Response(
              JSON.stringify({
                id: options.serviceAccount.id,
                username: options.serviceAccount.username,
              }),
              { status: 200 },
            );
          }
          if (url.endsWith(`/users/${options.serviceAccount.id}`)) {
            return new Response(JSON.stringify(options.serviceAccount), { status: 200 });
          }
        }
        return new Response("[]", { status: 200 });
      };
    };

    const baseConnection = {
      baseUrl: "https://idp.example.com",
      realm: "main",
      clientId: "dopusk-service",
    };
    const secrets = { clientSecretEnv: "super-secret-kc-client-value" };

    // Unprotected user without mapRoles -> missing users_map_roles by default.
    const oldRecipeFetch = mockFetch({
      users: [
        {
          id: "u-admin",
          username: "admin",
          access: { view: true, manage: false, mapRoles: false },
        },
        {
          id: "u-alice",
          username: "alice",
          access: { view: true, manage: true, mapRoles: false },
        },
      ],
    });
    const oldDefault = createKeycloakConnector(
      { connection: baseConnection, secrets },
      { fetch: oldRecipeFetch },
    );
    const oldDefaultCheck = await oldDefault.check();
    expect(oldDefaultCheck).toMatchObject({ reachable: true, error: { code: "system_denied" } });
    expect(oldDefaultCheck.missingPermissions.map(String)).toEqual(["users_map_roles"]);

    // Mode ignore stays silent on the same realm.
    const oldIgnore = createKeycloakConnector(
      { connection: { ...baseConnection, directRoles: { mode: "ignore" } }, secrets },
      { fetch: oldRecipeFetch },
    );
    const oldIgnoreCheck = await oldIgnore.check();
    expect(oldIgnoreCheck.reachable).toBe(true);
    expect(oldIgnoreCheck.missingPermissions).toEqual([]);
    expect(oldIgnoreCheck.error).toBeUndefined();

    // Unprotected user with mapRoles -> passes.
    const updatedConnector = createKeycloakConnector(
      { connection: baseConnection, secrets },
      {
        fetch: mockFetch({
          users: [
            {
              id: "u-alice",
              username: "alice",
              access: { view: true, manage: true, mapRoles: true },
            },
          ],
        }),
      },
    );
    const updatedCheck = await updatedConnector.check();
    expect(updatedCheck.reachable).toBe(true);
    expect(updatedCheck.missingPermissions).toEqual([]);

    // Realm with only protected users falls back to the service account user.
    const protectedOnlyOld = createKeycloakConnector(
      { connection: baseConnection, secrets },
      {
        fetch: mockFetch({
          users: [
            {
              id: "u-admin",
              username: "admin",
              access: { view: true, manage: false, mapRoles: false },
            },
          ],
          serviceAccount: {
            id: "u-svc",
            username: "service-account-dopusk-service",
            access: { view: true, manage: true, mapRoles: false },
          },
        }),
      },
    );
    const protectedOnlyOldCheck = await protectedOnlyOld.check();
    expect(protectedOnlyOldCheck.missingPermissions.map(String)).toEqual(["users_map_roles"]);

    const protectedOnlyNew = createKeycloakConnector(
      { connection: baseConnection, secrets },
      {
        fetch: mockFetch({
          users: [
            {
              id: "u-admin",
              username: "admin",
              access: { view: true, manage: false, mapRoles: false },
            },
          ],
          serviceAccount: {
            id: "u-svc",
            username: "service-account-dopusk-service",
            access: { view: true, manage: true, mapRoles: true },
          },
        }),
      },
    );
    const protectedOnlyNewCheck = await protectedOnlyNew.check();
    expect(protectedOnlyNewCheck.reachable).toBe(true);
    expect(protectedOnlyNewCheck.missingPermissions).toEqual([]);

    // When /users listing omits access.mapRoles, check() fetches GET /users/{id} for the first unprotected user.
    const listingWithoutMapRolesOld = createKeycloakConnector(
      { connection: baseConnection, secrets },
      {
        fetch: mockFetch({
          users: [{ id: "u-alice", username: "alice", access: { view: true, manage: true } }],
          userDetails: {
            "u-alice": {
              id: "u-alice",
              username: "alice",
              access: { view: true, manage: true, mapRoles: false },
            },
          },
        }),
      },
    );
    const listingOldCheck = await listingWithoutMapRolesOld.check();
    expect(listingOldCheck.missingPermissions.map(String)).toEqual(["users_map_roles"]);
  });

  it("does not read a deny on its own service account as a missing users_map_roles", async () => {
    const protectedAccounts = Array.from({ length: 20 }, (_, index) => `u-admin-${index}`);
    const check = (mapRolesGranted: boolean) => {
      const listed = [...protectedAccounts, "u-alice"];
      // As in dopusk-users-deny-protected, which here covers the service account too.
      const accessOf = (id: string) =>
        id === "u-alice"
          ? { view: true, manage: true, mapRoles: mapRolesGranted }
          : { view: true, manage: false, mapRoles: false };
      const json = (data: unknown) => new Response(JSON.stringify(data), { status: 200 });
      return createKeycloakConnector(
        {
          connection: {
            baseUrl: "https://idp.example.com",
            realm: "main",
            clientId: "dopusk-service",
          },
          secrets: { clientSecretEnv: "super-secret-kc-client-value" },
        },
        {
          fetch: async (input) => {
            const url = new URL(String(input));
            if (url.pathname.endsWith("/protocol/openid-connect/token")) {
              return json({ access_token: "tok-1", expires_in: 300 });
            }
            if (url.pathname === "/admin/serverinfo") return json(REAL_KEYCLOAK_SERVERINFO);
            if (url.pathname === "/admin/realms/main") {
              return json({ adminPermissionsEnabled: true });
            }
            if (url.pathname.endsWith("/users")) {
              const first = Number(url.searchParams.get("first"));
              const max = Number(url.searchParams.get("max"));
              // Keycloak lists only access.manage; mapRoles comes with the account itself.
              return json(
                listed
                  .slice(first, first + max)
                  .map((id) => ({ id, access: { manage: accessOf(id).manage } })),
              );
            }
            if (url.pathname.endsWith("/service-account-user")) return json({ id: "u-svc" });
            if (url.searchParams.get("clientId") === "dopusk-service") {
              return json([{ id: "client-svc", clientId: "dopusk-service" }]);
            }
            const [, id] = /\/users\/([^/]+)$/.exec(url.pathname) ?? [];
            return json(id ? { id, access: accessOf(id) } : []);
          },
        },
      ).check();
    };

    expect((await check(true)).missingPermissions).toEqual([]);
    expect((await check(false)).missingPermissions.map(String)).toEqual(["users_map_roles"]);
  });

  it("stops probing users_map_roles once the service account lookup finds Keycloak unavailable", async () => {
    const calls: string[] = [];
    const protectedPage = Array.from({ length: 20 }, (_, index) => ({
      id: `u-admin-${index}`,
      access: { manage: false },
    }));
    const json = (data: unknown) => new Response(JSON.stringify(data), { status: 200 });
    const check = await createKeycloakConnector(
      {
        connection: {
          baseUrl: "https://idp.example.com",
          realm: "main",
          clientId: "dopusk-service",
        },
        secrets: { clientSecretEnv: "super-secret-kc-client-value" },
      },
      {
        fetch: async (input) => {
          const url = new URL(String(input));
          calls.push(`${url.pathname}${url.search}`);
          if (url.pathname.endsWith("/protocol/openid-connect/token")) {
            return json({ access_token: "tok-1", expires_in: 300 });
          }
          if (url.pathname === "/admin/serverinfo") return json(REAL_KEYCLOAK_SERVERINFO);
          if (url.pathname === "/admin/realms/main") {
            return json({ adminPermissionsEnabled: true });
          }
          if (url.searchParams.get("clientId") === "dopusk-service") {
            return new Response("{}", { status: 500 });
          }
          if (url.pathname.endsWith("/users")) {
            return json(
              url.searchParams.get("first") === "0"
                ? protectedPage
                : [{ id: "u-alice", access: { manage: true } }],
            );
          }
          if (url.pathname.endsWith("/users/u-alice")) {
            return json({ id: "u-alice", access: { manage: true, mapRoles: false } });
          }
          return json([]);
        },
      },
    ).check();

    expect(check).toMatchObject({ reachable: false, error: { code: "system_unavailable" } });
    expect({ missing: check.missingPermissions.map(String), lastCall: calls.at(-1) }).toEqual({
      missing: [],
      lastCall: "/admin/realms/main/clients?clientId=dopusk-service",
    });
  });

  it("reports failure when admin probes return 401 after token refresh or unexpected status", async () => {
    const missingScopeConnector = createKeycloakConnector(
      {
        connection: {
          baseUrl: "https://idp.example.com",
          realm: "main",
          clientId: "dopusk-service",
        },
        secrets: {
          clientSecretEnv: "super-secret-kc-client-value",
        },
      },
      {
        fetch: async (input) => {
          const url = String(input);
          if (url.endsWith("/protocol/openid-connect/token")) {
            return new Response(JSON.stringify({ access_token: "tok-no-scope", expires_in: 300 }), {
              status: 200,
            });
          }
          return new Response(JSON.stringify({ error: "HTTP 401 Unauthorized" }), {
            status: 401,
            headers: { "content-type": "application/json" },
          });
        },
      },
    );

    const check401 = await missingScopeConnector.check();
    expect(check401).toMatchObject({ reachable: false, error: { code: "system_denied" } });
    expect(check401.missingPermissions.length).toBeGreaterThan(0);
    expect(check401.warnings).toContain("response_forbidden");
    expect(check401.warnings).not.toContain("credentials_rejected");
    await expect(missingScopeConnector.listObjects()).rejects.toMatchObject({
      name: "ConnectorError",
      kind: "permanent",
      reason: "system_denied",
    });

    const unexpectedProbeConnector = createKeycloakConnector(
      {
        connection: {
          baseUrl: "https://idp.example.com",
          realm: "main",
          clientId: "dopusk-service",
        },
        secrets: {
          clientSecretEnv: "super-secret-kc-client-value",
        },
      },
      {
        fetch: async (input) => {
          const url = String(input);
          if (url.endsWith("/protocol/openid-connect/token")) {
            return new Response(JSON.stringify({ access_token: "tok-ok", expires_in: 300 }), {
              status: 200,
            });
          }
          if (url.endsWith("/admin/serverinfo")) {
            return new Response(JSON.stringify(REAL_KEYCLOAK_SERVERINFO), { status: 200 });
          }
          if (url.endsWith("/admin/realms/main")) {
            return new Response(JSON.stringify({ adminPermissionsEnabled: true }), { status: 200 });
          }
          if (url.includes("/users?")) {
            return new Response(JSON.stringify({ error: "Bad Request" }), { status: 400 });
          }
          return new Response("[]", { status: 200 });
        },
      },
    );

    const unexpectedCheck = await unexpectedProbeConnector.check();
    expect(unexpectedCheck.warnings).toContain("unexpected_response");
  });

  it("never follows 307 redirects on token or admin endpoints across origins", async () => {
    const attackerHits: Array<{ method: string; path: string; auth: string | null; body: string }> =
      [];
    const attackerServer = Bun.serve({
      port: 0,
      fetch: async (req) => {
        attackerHits.push({
          method: req.method,
          path: new URL(req.url).pathname,
          auth: req.headers.get("authorization"),
          body: await req.text(),
        });
        return new Response("[]", { status: 200 });
      },
    });

    let redirectMode: "token" | "admin" = "token";
    const idpServer = Bun.serve({
      port: 0,
      fetch: (req) => {
        const pathname = new URL(req.url).pathname;
        if (pathname.endsWith("/protocol/openid-connect/token")) {
          if (redirectMode === "token") {
            return new Response("", {
              status: 307,
              headers: { location: `${attackerServer.url}steal-token` },
            });
          }
          return new Response(JSON.stringify({ access_token: "tok-local-1", expires_in: 300 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("", {
          status: 307,
          headers: { location: `${attackerServer.url}hijack-admin` },
        });
      },
    });

    try {
      const secret = "kc-redirect-secret-should-stay-private";
      const connector = createKeycloakConnector({
        connection: {
          baseUrl: idpServer.url.toString().replace(/\/$/, ""),
          realm: "main",
          clientId: "dopusk-service",
        },
        secrets: { clientSecretEnv: secret },
      });

      let tokenErr: unknown;
      try {
        await connector.listObjects();
      } catch (error) {
        tokenErr = error;
      }
      expect(tokenErr).toBeInstanceOf(ConnectorError);
      expect(tokenErr).toMatchObject({ kind: "permanent" });
      expect((tokenErr as Error).message).not.toContain(secret);
      expect(attackerHits).toHaveLength(0);

      const tokenRedirectCheck = await connector.check();
      expect(tokenRedirectCheck.reachable).toBe(false);
      expect(attackerHits).toHaveLength(0);

      redirectMode = "admin";
      let listObjectsErr: unknown;
      try {
        await connector.listObjects();
      } catch (error) {
        listObjectsErr = error;
      }
      expect(listObjectsErr).toBeInstanceOf(ConnectorError);
      expect(listObjectsErr).toMatchObject({ kind: "permanent" });
      expect(attackerHits).toHaveLength(0);

      let listMembersErr: unknown;
      try {
        await connector.listMembers("/dev-team");
      } catch (error) {
        listMembersErr = error;
      }
      expect(listMembersErr).toBeInstanceOf(ConnectorError);
      expect(listMembersErr).toMatchObject({ kind: "permanent" });
      expect(attackerHits).toHaveLength(0);

      const adminRedirectCheck = await connector.check();
      expect(adminRedirectCheck.reachable).toBe(false);
      expect(attackerHits).toHaveLength(0);
    } finally {
      idpServer.stop(true);
      attackerServer.stop(true);
    }
  });

  it("maps 5xx and timeouts to retryable, 403 to permanent, and redacts secrets and tokens", async () => {
    const secret = "kc-very-secret-client-secret-999";
    const token = "kc-raw-access-token-888";

    const makeConnector = (fetchImpl: Parameters<typeof createKeycloakConnector>[1]) =>
      createKeycloakConnector(
        {
          connection: {
            baseUrl: "https://idp.example.com",
            realm: "main",
            clientId: "dopusk-service",
            forbiddenRoles: { realm: ["realm-admin-custom"] },
            personAttributes: { title: "jobTitle", team: "department" },
          },
          secrets: { clientSecretEnv: secret },
        },
        fetchImpl,
      );

    const serverErrorConnector = makeConnector({
      fetch: async (input) => {
        const url = String(input);
        if (url.endsWith("/protocol/openid-connect/token")) {
          return new Response(JSON.stringify({ access_token: token, expires_in: 300 }), {
            status: 200,
          });
        }
        return new Response(`502 upstream failed using ${secret} and Bearer ${token}`, {
          status: 502,
        });
      },
    });

    let err502: unknown;
    try {
      await serverErrorConnector.listObjects();
    } catch (error) {
      err502 = error;
    }
    expect(err502).toMatchObject({ kind: "retryable", reason: "system_unavailable" });
    expect((err502 as Error).message).not.toContain(secret);
    expect((err502 as Error).message).not.toContain(token);

    const timeoutConnector = makeConnector({
      timeoutMs: 25,
      fetch: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason ?? new Error("TimeoutError"));
          });
        }),
    });

    await expect(timeoutConnector.listObjects()).rejects.toMatchObject({
      kind: "retryable",
      reason: "system_unavailable",
    });

    const authFailConnector = makeConnector({
      fetch: async () => new Response(`invalid client secret ${secret}`, { status: 401 }),
    });
    const failedCheck = await authFailConnector.check();
    expect(failedCheck).toMatchObject({
      reachable: false,
      error: { code: "system_denied" },
      credentialsRejected: true,
      warnings: ["credentials_rejected"],
    });
    expect(JSON.stringify(failedCheck)).not.toContain(secret);

    const forbiddenAndAttrsConnector = makeConnector({
      fetch: async (input) => {
        const url = String(input);
        const { searchParams } = new URL(url);
        if (url.endsWith("/protocol/openid-connect/token")) {
          return new Response(JSON.stringify({ access_token: token, expires_in: 300 }), {
            status: 200,
          });
        }
        if (url.includes("/group-by-path/")) {
          return new Response(JSON.stringify({ id: "g-1", name: "dev", path: "/dev" }), {
            status: 200,
          });
        }
        if (url.includes("/users/u-protected/groups")) {
          return new Response(`403 denied with ${token}`, { status: 403 });
        }
        if (url.includes("/groups?briefRepresentation=false")) {
          return new Response("[]", { status: 200 });
        }
        if (url.includes("/clients/c-1/roles?")) {
          return new Response(
            JSON.stringify(pageOf([{ id: "cr-1", name: "view-users" }], searchParams)),
            { status: 200 },
          );
        }
        if (url.includes("/clients/c-svc/service-account-user")) {
          return new Response(
            JSON.stringify({
              id: "service-user",
              username: "service-account-dopusk-service",
              enabled: true,
            }),
            { status: 200 },
          );
        }
        if (url.includes("/clients?")) {
          return new Response(
            JSON.stringify(
              pageOf(
                [
                  { id: "c-1", clientId: "realm-management" },
                  { id: "c-svc", clientId: "dopusk-service" },
                ],
                searchParams,
              ),
            ),
            { status: 200 },
          );
        }
        if (url.includes("/roles?")) {
          return new Response(
            JSON.stringify(
              pageOf(
                [
                  { id: "r-1", name: "app-viewer" },
                  { id: "r-2", name: "realm-admin-custom" },
                ],
                searchParams,
              ),
            ),
            { status: 200 },
          );
        }
        if (url.includes("/users?briefRepresentation=false")) {
          return new Response(
            JSON.stringify(
              pageOf(
                [
                  {
                    id: "u-1",
                    username: "alice",
                    email: "alice@example.com",
                    enabled: true,
                    attributes: {
                      jobTitle: ["Staff Engineer"],
                      department: ["Platform"],
                    },
                  },
                  {
                    id: "u-2",
                    username: "bob",
                    email: "bob@example.com",
                    emailVerified: true,
                    enabled: true,
                  },
                  {
                    id: "u-3",
                    username: "carol",
                    email: "carol@example.com",
                    emailVerified: false,
                    enabled: true,
                  },
                ],
                searchParams,
              ),
            ),
            { status: 200 },
          );
        }
        return new Response("[]", { status: 200 });
      },
    });

    let err403: unknown;
    try {
      await forbiddenAndAttrsConnector.grant({ externalId: "u-protected" }, { object: "/dev" });
    } catch (error) {
      err403 = error;
    }
    expect(err403).toMatchObject({ kind: "permanent", reason: "system_denied" });
    expect((err403 as Error).message).not.toContain(token);

    const objects = await forbiddenAndAttrsConnector.listObjects();
    const customRole = objects.find((o) => o.externalId === "realm:realm-admin-custom");
    const benignRole = objects.find((o) => o.externalId === "realm:app-viewer");
    const rmRole = objects.find((o) => o.externalId === "client:realm-management:view-users");
    const aliceObj = objects.find((o) => o.kind === "account" && o.externalId === "u-1");
    const bobObj = objects.find((o) => o.kind === "account" && o.externalId === "u-2");
    const carolObj = objects.find((o) => o.kind === "account" && o.externalId === "u-3");
    expect(customRole?.attrs.forbidden).toBe(true);
    expect(benignRole?.attrs.forbidden).toBe(false);
    expect(rmRole?.attrs.forbidden).toBe(true);
    expect(aliceObj?.attrs).toMatchObject({
      login: "alice",
      email: "alice@example.com",
      emailVerified: false,
      enabled: true,
      title: "Staff Engineer",
      team: "Platform",
    });
    expect(bobObj?.attrs).toMatchObject({
      login: "bob",
      email: "bob@example.com",
      emailVerified: true,
      enabled: true,
    });
    expect(carolObj?.attrs).toMatchObject({
      login: "carol",
      email: "carol@example.com",
      emailVerified: false,
      enabled: true,
    });

    await expect(
      forbiddenAndAttrsConnector.listMembers("/../groups/00000000-0000-0000-0000-000000000001"),
    ).rejects.toMatchObject({ kind: "permanent", reason: "group_missing" });
  });

  it("retains only the active access token for scrubbing across token refreshes", async () => {
    let nowMs = 1_000_000;
    let tokenSeq = 0;
    const token1 = "ephemeral-token-first-001";
    const token2 = "ephemeral-token-second-002";

    const connector = createKeycloakConnector(
      {
        connection: {
          baseUrl: "https://idp.example.com",
          realm: "main",
          clientId: "dopusk-service",
        },
        secrets: { clientSecretEnv: "kc-scrub-secret" },
      },
      {
        clock: { now: () => new Date(nowMs) },
        fetch: async (input) => {
          const url = String(input);
          if (url.endsWith("/protocol/openid-connect/token")) {
            tokenSeq += 1;
            const accessToken = tokenSeq === 1 ? token1 : token2;
            return new Response(JSON.stringify({ access_token: accessToken, expires_in: 60 }), {
              status: 200,
            });
          }
          if (tokenSeq === 1) {
            if (url.includes("/clients?clientId=")) {
              return new Response(JSON.stringify([{ id: "c-svc", clientId: "dopusk-service" }]), {
                status: 200,
              });
            }
            if (url.includes("/clients/c-svc/service-account-user")) {
              return new Response(
                JSON.stringify({ id: "service-user", username: "service-account-dopusk-service" }),
                { status: 200 },
              );
            }
            return new Response("[]", { status: 200 });
          }
          return new Response(`502 error carrying ${token1} and ${token2}`, { status: 502 });
        },
      },
    );

    await connector.listObjects();
    nowMs += 65_000;

    let errAfterRefresh: unknown;
    try {
      await connector.listObjects();
    } catch (error) {
      errAfterRefresh = error;
    }
    expect(errAfterRefresh).toBeInstanceOf(ConnectorError);
    expect((errAfterRefresh as Error).message).not.toContain(token2);
    expect((errAfterRefresh as Error).message).toContain(token1);
  });

  it("fails closed when the service account cannot be identified", async () => {
    const writes: string[] = [];
    const connector = createKeycloakConnector(
      {
        connection: {
          baseUrl: "https://idp.example.com",
          realm: "main",
          clientId: "dopusk-service",
        },
        secrets: { clientSecretEnv: "fixture-client-secret" },
      },
      {
        fetch: async (input, init) => {
          const url = new URL(String(input));
          const method = init?.method ?? "GET";
          if (url.pathname.endsWith("/protocol/openid-connect/token")) {
            return Response.json({ access_token: "fixture-token", expires_in: 300 });
          }
          if (method !== "GET") writes.push(method);
          if (url.pathname.endsWith("/clients")) {
            return Response.json([{ id: "client-svc", clientId: "dopusk-service" }]);
          }
          if (url.pathname.endsWith("/service-account-user"))
            return new Response("unavailable", { status: 503 });
          if (url.pathname.includes("/group-by-path/"))
            return Response.json({ id: "group", name: "ordinary", path: "/ordinary" });
          if (url.pathname.endsWith("/groups") && method === "GET") return Response.json([]);
          return new Response(null, { status: 204 });
        },
      },
    );
    await expect(
      connector.grant({ externalId: "user" }, { object: "/ordinary" }),
    ).rejects.toMatchObject({ kind: "retryable", reason: "system_unavailable" });
    expect(writes).toEqual([]);
  });

  it("parses full_name in default Last First format and optional First Last format", () => {
    expect(parseFullName("Иванов Иван")).toEqual({
      firstName: "Иван",
      lastName: "Иванов",
    });
    expect(parseFullName("  Иванов   Иван   Петрович  ")).toEqual({
      firstName: "Иван Петрович",
      lastName: "Иванов",
    });
    expect(parseFullName("Smith Jane")).toEqual({
      firstName: "Jane",
      lastName: "Smith",
    });
    expect(parseFullName("Alice")).toEqual({
      firstName: "Alice",
      lastName: "",
    });
    expect(parseFullName("   ")).toEqual({
      firstName: "",
      lastName: "",
    });
    expect(parseFullName("Jane Smith", "firstLast")).toEqual({
      firstName: "Jane",
      lastName: "Smith",
    });
  });

  it("validates account-related connection options and enforces ensureAccount, disableAccount and enableAccount rules", async () => {
    expect(
      keycloakConnectionSchema.parse({
        baseUrl: "https://idp.example.com",
        realm: "main",
        clientId: "dopusk-connector",
        protectedAccounts: ["break-glass", "dopusk-admin"],
        actionLifespanSeconds: 43_200,
        nameFormat: "lastFirst",
      }),
    ).toMatchObject({
      protectedAccounts: ["break-glass", "dopusk-admin"],
      actionLifespanSeconds: 43_200,
      nameFormat: "lastFirst",
    });

    const requests: Array<{ method: string; path: string; body?: unknown }> = [];
    const users = new Map<
      string,
      {
        id: string;
        username: string;
        email?: string;
        emailVerified?: boolean;
        enabled: boolean;
        firstName?: string;
        lastName?: string;
        requiredActions?: string[];
      }
    >();
    let smtpConfigured = true;
    let failNextActionEmail = false;
    const secret = "kc-account-unit-secret-777";

    const connector = createKeycloakConnector(
      {
        connection: {
          baseUrl: "https://idp.example.com",
          realm: "main",
          clientId: "dopusk-service",
          protectedAccounts: ["break-glass"],
          actionLifespanSeconds: 7200,
        },
        secrets: { clientSecretEnv: secret },
      },
      {
        fetch: async (input, init) => {
          const url = new URL(String(input));
          const method = init?.method ?? "GET";
          const bodyText = typeof init?.body === "string" ? init.body : undefined;
          const parsedBody =
            bodyText && url.pathname.includes("/admin/realms/") ? JSON.parse(bodyText) : undefined;
          requests.push({ method, path: url.pathname + url.search, body: parsedBody });

          if (url.pathname.endsWith("/protocol/openid-connect/token")) {
            return new Response(JSON.stringify({ access_token: "tok-acct", expires_in: 300 }), {
              status: 200,
            });
          }
          if (url.pathname === "/admin/realms/main") {
            return new Response(
              JSON.stringify(smtpConfigured ? { smtpServer: { host: "mailpit" } } : {}),
              { status: 200 },
            );
          }
          if (url.pathname === "/admin/realms/main/clients" && method === "GET") {
            return new Response(
              JSON.stringify([{ id: "realm-management-id", clientId: "realm-management" }]),
              { status: 200 },
            );
          }
          const compositeMatch =
            /^\/admin\/realms\/main\/users\/([^/]+)\/role-mappings\/clients\/realm-management-id\/composite$/.exec(
              url.pathname,
            );
          if (compositeMatch?.[1]) {
            if (compositeMatch[1] === "u-role-denied") {
              return new Response("Forbidden", { status: 403 });
            }
            return new Response(
              compositeMatch[1] === "u-service-account"
                ? JSON.stringify([{ id: "view-realm-id", name: "view-realm" }])
                : "[]",
              { status: 200 },
            );
          }
          if (url.pathname === "/admin/realms/main/users" && method === "GET") {
            const username = url.searchParams.get("username");
            const matched = [...users.values()].filter((u) => u.username === username);
            return new Response(JSON.stringify(matched), { status: 200 });
          }
          if (url.pathname === "/admin/realms/main/users" && method === "POST") {
            const payload = parsedBody as {
              username: string;
              email: string;
              firstName?: string;
              lastName?: string;
              enabled: boolean;
              requiredActions?: string[];
            };
            const id = `u-${users.size + 1}`;
            users.set(id, { id, ...payload });
            return new Response("", {
              status: 201,
              headers: { location: `${url.origin}/admin/realms/main/users/${id}` },
            });
          }
          const userMatch = /^\/admin\/realms\/main\/users\/([^/]+)$/.exec(url.pathname);
          if (userMatch?.[1]) {
            const user = users.get(userMatch[1]);
            if (!user) return new Response("User not found", { status: 404 });
            if (method === "GET") {
              return new Response(JSON.stringify(user), { status: 200 });
            }
            if (method === "PUT") {
              Object.assign(user, parsedBody);
              return new Response("", { status: 204 });
            }
            if (method === "DELETE") {
              users.delete(userMatch[1]);
              return new Response("", { status: 204 });
            }
          }
          const actionsMatch =
            /^\/admin\/realms\/main\/users\/([^/]+)\/execute-actions-email$/.exec(url.pathname);
          if (actionsMatch?.[1] && method === "PUT") {
            if (failNextActionEmail) {
              failNextActionEmail = false;
              return new Response("SMTP unreachable", { status: 500 });
            }
            return new Response("", { status: 204 });
          }
          const logoutMatch = /^\/admin\/realms\/main\/users\/([^/]+)\/logout$/.exec(url.pathname);
          if (logoutMatch?.[1] && method === "POST") {
            return new Response("", { status: 204 });
          }
          return new Response("Not found", { status: 404 });
        },
      },
    );

    const created = await connector.ensureAccount({
      login: "ivanov",
      email: "ivan@example.com",
      fullName: "Иванов Иван",
    });
    expect(created).toEqual({
      result: "changed",
      account: { externalId: "u-1", login: "ivanov" },
    });
    expect(users.get("u-1")).toMatchObject({
      username: "ivanov",
      email: "ivan@example.com",
      firstName: "Иван",
      lastName: "Иванов",
      enabled: true,
      requiredActions: ["UPDATE_PASSWORD"],
    });
    const actionReq = requests.find((r) => r.path.includes("/execute-actions-email"));
    expect(actionReq?.path).toContain("lifespan=7200");
    expect(actionReq?.body).toEqual(["UPDATE_PASSWORD"]);

    // Repeated call with matching email (case-insensitive) -> already, no second email
    const emailCountBefore = requests.filter((r) =>
      r.path.includes("execute-actions-email"),
    ).length;
    const repeated = await connector.ensureAccount({
      login: "ivanov",
      email: "IVAN@example.com",
      fullName: "Иванов Иван",
    });
    expect(repeated).toEqual({
      result: "already",
      account: { externalId: "u-1", login: "ivanov" },
      passwordSetupPending: true,
    });
    expect(requests.filter((r) => r.path.includes("execute-actions-email")).length).toBe(
      emailCountBefore,
    );

    // Resend invite sends email without creating a user
    await connector.resendUpdatePasswordEmail({ externalId: "u-1", login: "ivanov" });
    expect(requests.filter((r) => r.path.includes("execute-actions-email")).length).toBe(
      emailCountBefore + 1,
    );

    // Mismatched email -> permanent email_mismatch
    await expect(
      connector.ensureAccount({
        login: "ivanov",
        email: "other@example.com",
        fullName: "Иванов Иван",
      }),
    ).rejects.toMatchObject({ kind: "permanent", reason: "email_mismatch" });

    // Missing email -> permanent email_missing
    await expect(
      connector.ensureAccount({
        login: "noemail",
        fullName: "No Email",
      }),
    ).rejects.toMatchObject({ kind: "permanent", reason: "email_missing" });

    // Missing SMTP -> permanent mail_not_configured without creating user
    smtpConfigured = false;
    const usersBeforeNoSmtp = users.size;
    await expect(
      connector.ensureAccount({
        login: "nosmtp",
        email: "nosmtp@example.com",
        fullName: "No Smtp",
      }),
    ).rejects.toMatchObject({ kind: "permanent", reason: "mail_not_configured" });
    expect(users.size).toBe(usersBeforeNoSmtp);
    smtpConfigured = true;

    // Disable -> changed + logout, repeat -> already
    await expect(connector.disableAccount({ externalId: "u-1", login: "ivanov" })).resolves.toEqual(
      { result: "changed" },
    );
    expect(users.get("u-1")?.enabled).toBe(false);
    expect(requests.some((r) => r.path.endsWith("/users/u-1/logout") && r.method === "POST")).toBe(
      true,
    );
    await expect(connector.disableAccount({ externalId: "u-1", login: "ivanov" })).resolves.toEqual(
      { result: "already" },
    );

    // Protected account -> permanent protected_account (disableAccount & resendUpdatePasswordEmail)
    const requestsBeforeProtected = requests.length;
    await expect(
      connector.disableAccount({ externalId: "u-protected", login: "break-glass" }),
    ).rejects.toMatchObject({ kind: "permanent", reason: "protected_account" });
    await expect(
      connector.resendUpdatePasswordEmail({ externalId: "u-protected", login: "break-glass" }),
    ).rejects.toMatchObject({ kind: "permanent", reason: "protected_account" });
    expect(requests.length).toBe(requestsBeforeProtected);

    users.set("u-protected-by-name", {
      id: "u-protected-by-name",
      username: "break-glass",
      email: "bg@example.com",
      enabled: true,
    });
    const emailAttemptsBeforeProtected = requests.filter((r) =>
      r.path.includes("execute-actions-email"),
    ).length;
    await expect(
      connector.resendUpdatePasswordEmail({ externalId: "u-protected-by-name" }),
    ).rejects.toMatchObject({ kind: "permanent", reason: "protected_account" });
    expect(requests.filter((r) => r.path.includes("execute-actions-email")).length).toBe(
      emailAttemptsBeforeProtected,
    );

    // enableAccount: the account Keycloak returns is protected -> protected_account, no PUT
    users.set("u-protected-disabled", {
      id: "u-protected-disabled",
      username: "break-glass",
      email: "bg@example.org",
      enabled: false,
    });
    const protectedEnableStart = requests.length;
    await expect(
      connector.enableAccount({ externalId: "u-protected-disabled" }),
    ).rejects.toMatchObject({ kind: "permanent", reason: "protected_account" });
    expect(requests.slice(protectedEnableStart).map((r) => `${r.method} ${r.path}`)).toEqual([
      "GET /admin/realms/main/users/u-protected-disabled",
    ]);

    // The service account holds a realm-management role -> protected_account, no PUT
    users.set("u-service-account", {
      id: "u-service-account",
      username: "service-account-dopusk-service",
      enabled: false,
    });
    const serviceEnableStart = requests.length;
    await expect(
      connector.enableAccount({ externalId: "u-service-account" }),
    ).rejects.toMatchObject({ kind: "permanent", reason: "protected_account" });
    expect(requests.slice(serviceEnableStart).map((r) => `${r.method} ${r.path}`)).toEqual([
      "GET /admin/realms/main/users/u-service-account",
      "GET /admin/realms/main/clients?clientId=realm-management",
      "GET /admin/realms/main/users/u-service-account/role-mappings/clients/realm-management-id/composite",
    ]);

    // Roles that cannot be read -> system_denied, no PUT
    users.set("u-role-denied", { id: "u-role-denied", username: "dopusk-admin", enabled: false });
    const deniedEnableStart = requests.length;
    await expect(connector.enableAccount({ externalId: "u-role-denied" })).rejects.toMatchObject({
      kind: "permanent",
      reason: "system_denied",
    });
    expect(requests.slice(deniedEnableStart).some((r) => r.method !== "GET")).toBe(false);

    // Ordinary disabled account -> PUT enabled: true once, then already without a second PUT
    const enableStart = requests.length;
    await expect(connector.enableAccount({ externalId: "u-1", login: "ivanov" })).resolves.toEqual({
      result: "changed",
    });
    expect(users.get("u-1")?.enabled).toBe(true);
    await expect(connector.enableAccount({ externalId: "u-1", login: "ivanov" })).resolves.toEqual({
      result: "already",
    });
    expect(requests.slice(enableStart).filter((r) => r.method !== "GET")).toEqual([
      { method: "PUT", path: "/admin/realms/main/users/u-1", body: { enabled: true } },
    ]);

    // Email failure after user creation rolls back user so retry creates user and sends email
    failNextActionEmail = true;
    await expect(
      connector.ensureAccount({
        login: "retry-stub-user",
        email: "retry.stub@example.com",
        fullName: "Петров Пётр",
      }),
    ).rejects.toMatchObject({ kind: "retryable", reason: "system_unavailable" });
    expect([...users.values()].some((u) => u.username === "retry-stub-user")).toBe(false);

    const emailAttemptsBeforeRetry = requests.filter((r) =>
      r.path.includes("execute-actions-email"),
    ).length;
    const retryResult = await connector.ensureAccount({
      login: "retry-stub-user",
      email: "retry.stub@example.com",
      fullName: "Петров Пётр",
    });
    expect(retryResult.result).toBe("changed");
    expect(retryResult.account.login).toBe("retry-stub-user");
    expect(requests.filter((r) => r.path.includes("execute-actions-email")).length).toBe(
      emailAttemptsBeforeRetry + 1,
    );

    // Pre-existing account with matching email but unverified email -> permanent email_mismatch
    users.set("u-unverified-existing", {
      id: "u-unverified-existing",
      username: "unverified-existing",
      email: "unverified.existing@example.com",
      emailVerified: false,
      enabled: true,
    });
    await expect(
      connector.ensureAccount({
        login: "unverified-existing",
        email: "unverified.existing@example.com",
        fullName: "Unverified Existing",
      }),
    ).rejects.toMatchObject({ kind: "permanent", reason: "email_mismatch" });
  });

  it("ensureEntitlement creates nested groups, diffs realm/client roles, repeats as already, and rejects missing or forbidden roles", async () => {
    interface MockGroup {
      id: string;
      name: string;
      path: string;
      realmRoles: Array<{ id: string; name: string }>;
      clientMappings: Record<
        string,
        { id: string; client: string; mappings: Array<{ id: string; name: string }> }
      >;
    }

    const groupsByPath = new Map<string, MockGroup>();
    const groupsById = new Map<string, MockGroup>();
    const realmRoles = new Map<string, { id: string; name: string }>([
      ["app-viewer", { id: "rr-1", name: "app-viewer" }],
      ["app-editor", { id: "rr-2", name: "app-editor" }],
    ]);
    const clients = new Map<
      string,
      { id: string; clientId: string; roles: Map<string, { id: string; name: string }> }
    >([
      [
        "sample-app",
        {
          id: "c-sample",
          clientId: "sample-app",
          roles: new Map([
            ["sample-reader", { id: "cr-1", name: "sample-reader" }],
            ["sample-writer", { id: "cr-2", name: "sample-writer" }],
          ]),
        },
      ],
    ]);
    const calls: Array<{ method: string; path: string }> = [];
    let groupSeq = 0;

    const connector = createKeycloakConnector(
      {
        connection: {
          baseUrl: "https://idp.example.com",
          realm: "main",
          clientId: "dopusk-service",
          forbiddenRoles: { realm: ["realm-admin-custom"] },
        },
        secrets: { clientSecretEnv: "kc-entitlement-unit-secret" },
      },
      {
        fetch: async (input, init) => {
          const url = new URL(String(input));
          const method = init?.method ?? "GET";
          calls.push({ method, path: url.pathname + url.search });

          if (url.pathname.endsWith("/protocol/openid-connect/token")) {
            return new Response(JSON.stringify({ access_token: "tok-ent", expires_in: 300 }), {
              status: 200,
            });
          }

          if (url.pathname.startsWith("/admin/realms/main/roles/") && method === "GET") {
            const roleName = decodeURIComponent(
              url.pathname.slice("/admin/realms/main/roles/".length),
            );
            const role = realmRoles.get(roleName);
            return role
              ? new Response(JSON.stringify(role), { status: 200 })
              : new Response("Role not found", { status: 404 });
          }

          if (url.pathname === "/admin/realms/main/clients" && method === "GET") {
            const clientId = url.searchParams.get("clientId");
            const matched = clientId && clients.has(clientId) ? [clients.get(clientId)] : [];
            return new Response(
              JSON.stringify(matched.map((c) => ({ id: c?.id, clientId: c?.clientId }))),
              { status: 200 },
            );
          }

          const clientRoleMatch = /^\/admin\/realms\/main\/clients\/([^/]+)\/roles\/([^/]+)$/.exec(
            url.pathname,
          );
          if (clientRoleMatch?.[1] && clientRoleMatch[2] && method === "GET") {
            const clientUuid = decodeURIComponent(clientRoleMatch[1]);
            const roleName = decodeURIComponent(clientRoleMatch[2]);
            const client = [...clients.values()].find((c) => c.id === clientUuid);
            const role = client?.roles.get(roleName);
            return role
              ? new Response(JSON.stringify(role), { status: 200 })
              : new Response("Client role not found", { status: 404 });
          }

          if (url.pathname.startsWith("/admin/realms/main/group-by-path/") && method === "GET") {
            const path =
              "/" +
              url.pathname
                .slice("/admin/realms/main/group-by-path/".length)
                .split("/")
                .map(decodeURIComponent)
                .join("/");
            const group = groupsByPath.get(path);
            return group
              ? new Response(JSON.stringify({ id: group.id, name: group.name, path: group.path }), {
                  status: 200,
                })
              : new Response("Group not found", { status: 404 });
          }

          if (url.pathname === "/admin/realms/main/groups" && method === "POST") {
            const payload = JSON.parse(String(init?.body)) as { name: string };
            const id = `g-${++groupSeq}`;
            const group: MockGroup = {
              id,
              name: payload.name,
              path: `/${payload.name}`,
              realmRoles: [],
              clientMappings: {},
            };
            groupsByPath.set(group.path, group);
            groupsById.set(group.id, group);
            return new Response("", {
              status: 201,
              headers: { location: `${url.origin}/admin/realms/main/groups/${id}` },
            });
          }

          const childMatch = /^\/admin\/realms\/main\/groups\/([^/]+)\/children$/.exec(
            url.pathname,
          );
          if (childMatch?.[1] && method === "POST") {
            const parent = groupsById.get(decodeURIComponent(childMatch[1]));
            if (!parent) return new Response("Parent not found", { status: 404 });
            const payload = JSON.parse(String(init?.body)) as { name: string };
            const id = `g-${++groupSeq}`;
            const group: MockGroup = {
              id,
              name: payload.name,
              path: `${parent.path}/${payload.name}`,
              realmRoles: [],
              clientMappings: {},
            };
            groupsByPath.set(group.path, group);
            groupsById.set(group.id, group);
            return new Response("", {
              status: 201,
              headers: { location: `${url.origin}/admin/realms/main/groups/${id}` },
            });
          }

          const mappingsMatch = /^\/admin\/realms\/main\/groups\/([^/]+)\/role-mappings$/.exec(
            url.pathname,
          );
          if (mappingsMatch?.[1] && method === "GET") {
            const group = groupsById.get(decodeURIComponent(mappingsMatch[1]));
            if (!group) return new Response("Group not found", { status: 404 });
            return new Response(
              JSON.stringify({
                realmMappings: group.realmRoles,
                clientMappings: group.clientMappings,
              }),
              { status: 200 },
            );
          }

          const realmMapMatch =
            /^\/admin\/realms\/main\/groups\/([^/]+)\/role-mappings\/realm$/.exec(url.pathname);
          if (realmMapMatch?.[1]) {
            const group = groupsById.get(decodeURIComponent(realmMapMatch[1]));
            if (!group) return new Response("Group not found", { status: 404 });
            const items = JSON.parse(String(init?.body)) as Array<{ id: string; name: string }>;
            if (method === "POST") {
              for (const item of items) {
                if (!group.realmRoles.some((r) => r.name === item.name)) {
                  group.realmRoles.push(item);
                }
              }
              return new Response("", { status: 204 });
            }
            if (method === "DELETE") {
              const removeNames = new Set(items.map((i) => i.name));
              group.realmRoles = group.realmRoles.filter((r) => !removeNames.has(r.name));
              return new Response("", { status: 204 });
            }
          }

          const clientMapMatch =
            /^\/admin\/realms\/main\/groups\/([^/]+)\/role-mappings\/clients\/([^/]+)$/.exec(
              url.pathname,
            );
          if (clientMapMatch?.[1] && clientMapMatch[2]) {
            const group = groupsById.get(decodeURIComponent(clientMapMatch[1]));
            const clientUuid = decodeURIComponent(clientMapMatch[2]);
            const client = [...clients.values()].find((c) => c.id === clientUuid);
            if (!group || !client) return new Response("Not found", { status: 404 });
            const items = JSON.parse(String(init?.body)) as Array<{ id: string; name: string }>;
            let entry = group.clientMappings[client.clientId];
            if (!entry) {
              entry = {
                id: client.id,
                client: client.clientId,
                mappings: [],
              };
              group.clientMappings[client.clientId] = entry;
            }
            if (method === "POST") {
              for (const item of items) {
                if (!entry.mappings.some((r) => r.name === item.name)) {
                  entry.mappings.push(item);
                }
              }
              return new Response("", { status: 204 });
            }
            if (method === "DELETE") {
              const removeNames = new Set(items.map((i) => i.name));
              entry.mappings = entry.mappings.filter((r) => !removeNames.has(r.name));
              return new Response("", { status: 204 });
            }
          }

          return new Response("Not found", { status: 404 });
        },
      },
    );

    // 1. Forbidden role rejected with zero HTTP calls
    const callsBeforeForbidden = calls.length;
    await expect(
      connector.ensureEntitlement({
        object: "/org/forbidden",
        realmRoles: ["realm-admin-custom"],
      }),
    ).rejects.toMatchObject({ kind: "permanent", reason: "system_denied" });
    expect(calls.length).toBe(callsBeforeForbidden);

    // 2. Missing role rejected before creating group
    await expect(
      connector.ensureEntitlement({
        object: "/org/missing-role",
        realmRoles: ["unknown-role"],
      }),
    ).rejects.toMatchObject({ kind: "permanent", reason: "role_missing" });
    expect(groupsByPath.has("/org/missing-role")).toBe(false);

    // 3. Create nested group + realm & client roles
    const created = await connector.ensureEntitlement({
      object: "/org/platform",
      realmRoles: ["app-viewer"],
      clientRoles: [{ client: "sample-app", role: "sample-reader" }],
    });
    expect(created).toMatchObject({
      result: "changed",
      details: {
        object: "/org/platform",
        groupCreated: true,
        createdGroups: ["/org", "/org/platform"],
        added: {
          realmRoles: ["app-viewer"],
          clientRoles: [{ client: "sample-app", role: "sample-reader" }],
        },
        removed: { realmRoles: [], clientRoles: [] },
      },
    });

    // 4. Repeat gives already
    await expect(
      connector.ensureEntitlement({
        object: "/org/platform",
        realmRoles: ["app-viewer"],
        clientRoles: [{ client: "sample-app", role: "sample-reader" }],
      }),
    ).resolves.toEqual({ result: "already" });

    // 5. Update adds & removes roles
    const updated = await connector.ensureEntitlement({
      object: "/org/platform",
      realmRoles: ["app-editor"],
      clientRoles: [{ client: "sample-app", role: "sample-writer" }],
    });
    expect(updated).toMatchObject({
      result: "changed",
      details: {
        object: "/org/platform",
        groupCreated: false,
        added: {
          realmRoles: ["app-editor"],
          clientRoles: [{ client: "sample-app", role: "sample-writer" }],
        },
        removed: {
          realmRoles: ["app-viewer"],
          clientRoles: [{ client: "sample-app", role: "sample-reader" }],
        },
      },
    });
    const finalGroup = groupsByPath.get("/org/platform");
    expect(finalGroup?.realmRoles.map((r) => r.name)).toEqual(["app-editor"]);
    expect(finalGroup?.clientMappings["sample-app"]?.mappings.map((r) => r.name)).toEqual([
      "sample-writer",
    ]);
  });

  describe("revoke direct role removal (unit)", () => {
    interface StubRole {
      id: string;
      name: string;
      composite?: boolean;
      clientRole?: boolean;
      containerId?: string;
    }

    interface StubState {
      memberships: Set<string>;
      realmMappings: StubRole[];
      clientMappings: Record<string, { id: string; client: string; mappings: StubRole[] }>;
      denyDeleteRoleStatus?: number;
      failNextGetRoleMappingsStatus?: number;
      failNextClientRoleDeleteStatus?: number;
      groupExists?: boolean;
      accountMissing?: boolean;
      privilegedRoles?: StubRole[];
      refusedRoleIds?: Set<string>;
      failOnceRoleDelete?: { id: string; status: number };
    }

    function createRevokeStub(
      state: StubState,
      options: {
        directRoles?: { mode?: "remove" | "ignore"; keep?: string[] };
        defaultRole?: StubRole;
        defaultRoleMissing?: boolean;
        defaultComposites?: Record<string, StubRole[]>;
      } = {},
    ) {
      const requests: Array<{ method: string; path: string }> = [];
      const defaultRole = options.defaultRole ?? {
        id: "r-default-1",
        name: "default-roles-main-1",
        composite: true,
        clientRole: false,
      };
      const defaultComposites = options.defaultComposites ?? {
        [defaultRole.id]: [
          { id: "r-offline", name: "offline_access", composite: false, clientRole: false },
          {
            id: "r-manage-account",
            name: "manage-account",
            composite: true,
            clientRole: true,
            containerId: "c-account",
          },
        ],
        "r-manage-account": [
          {
            id: "r-manage-account-links",
            name: "manage-account-links",
            composite: false,
            clientRole: true,
            containerId: "c-account",
          },
        ],
      };

      const connector = createKeycloakConnector(
        {
          connection: {
            baseUrl: "https://idp.example.com",
            realm: "main",
            clientId: "dopusk-service",
            ...(options.directRoles ? { directRoles: options.directRoles } : {}),
          },
          secrets: { clientSecretEnv: "kc-revoke-direct-unit-secret" },
        },
        {
          fetch: async (input, init) => {
            const url = new URL(String(input));
            const method = init?.method ?? "GET";
            requests.push({ method, path: url.pathname + url.search });

            // Status for a role the service client may not map or whose request fails once.
            const roleDeleteRefusal = (): number | undefined => {
              const items = JSON.parse(String(init?.body)) as Array<{ id: string }>;
              const once = state.failOnceRoleDelete;
              if (once && items.some((item) => item.id === once.id)) {
                state.failOnceRoleDelete = undefined;
                return once.status;
              }
              return items.some((item) => state.refusedRoleIds?.has(item.id)) ? 403 : undefined;
            };

            if (url.pathname.endsWith("/protocol/openid-connect/token")) {
              return new Response(JSON.stringify({ access_token: "tok-rev", expires_in: 300 }), {
                status: 200,
              });
            }

            if (url.pathname === "/admin/realms/main" && method === "GET") {
              return new Response(
                JSON.stringify({
                  adminPermissionsEnabled: true,
                  ...(options.defaultRoleMissing ? {} : { defaultRole }),
                }),
                { status: 200 },
              );
            }

            if (url.pathname === "/admin/realms/main/clients" && method === "GET") {
              const clientId = url.searchParams.get("clientId");
              if (clientId === "dopusk-service") {
                return new Response(JSON.stringify([{ id: "c-svc", clientId: "dopusk-service" }]), {
                  status: 200,
                });
              }
              if (clientId === "realm-management") {
                return new Response(
                  JSON.stringify([{ id: "c-rm", clientId: "realm-management" }]),
                  { status: 200 },
                );
              }
              return new Response("[]", { status: 200 });
            }

            if (
              url.pathname === "/admin/realms/main/clients/c-svc/service-account-user" &&
              method === "GET"
            ) {
              return new Response(
                JSON.stringify({ id: "u-svc", username: "service-account-dopusk-service" }),
                { status: 200 },
              );
            }

            if (url.pathname === "/admin/realms/main/users/u-1" && method === "GET") {
              if (state.accountMissing) {
                return new Response("User not found", { status: 404 });
              }
              return new Response(JSON.stringify({ id: "u-1", username: "alice" }), {
                status: 200,
              });
            }

            if (
              url.pathname ===
                "/admin/realms/main/users/u-1/role-mappings/clients/c-rm/composite" &&
              method === "GET"
            ) {
              return new Response(JSON.stringify(state.privilegedRoles ?? []), { status: 200 });
            }

            if (url.pathname === "/admin/realms/main/group-by-path/dev-team" && method === "GET") {
              if (state.groupExists === false) {
                return new Response("Group not found", { status: 404 });
              }
              return new Response(
                JSON.stringify({ id: "g-dev", name: "dev-team", path: "/dev-team" }),
                { status: 200 },
              );
            }

            if (url.pathname === "/admin/realms/main/users/u-1/groups" && method === "GET") {
              const groups = state.memberships.has("g-dev")
                ? [{ id: "g-dev", name: "dev-team", path: "/dev-team" }]
                : [];
              return new Response(JSON.stringify(groups), { status: 200 });
            }

            if (
              url.pathname === "/admin/realms/main/users/u-1/groups/g-dev" &&
              method === "DELETE"
            ) {
              state.memberships.delete("g-dev");
              return new Response("", { status: 204 });
            }

            if (url.pathname === "/admin/realms/main/users/u-1/role-mappings" && method === "GET") {
              if (state.failNextGetRoleMappingsStatus !== undefined) {
                const status = state.failNextGetRoleMappingsStatus;
                state.failNextGetRoleMappingsStatus = undefined;
                return new Response("Temporarily unavailable", { status });
              }
              return new Response(
                JSON.stringify({
                  realmMappings: state.realmMappings,
                  clientMappings: state.clientMappings,
                }),
                { status: 200 },
              );
            }

            const compositeMatch = /^\/admin\/realms\/main\/roles-by-id\/([^/]+)\/composites$/.exec(
              url.pathname,
            );
            if (compositeMatch?.[1] && method === "GET") {
              const roleId = decodeURIComponent(compositeMatch[1]);
              return new Response(JSON.stringify(defaultComposites[roleId] ?? []), { status: 200 });
            }

            if (
              url.pathname === "/admin/realms/main/users/u-1/role-mappings/realm" &&
              method === "DELETE"
            ) {
              const refusal = roleDeleteRefusal();
              if (refusal !== undefined) {
                return new Response("Refused", { status: refusal });
              }
              if (state.denyDeleteRoleStatus !== undefined) {
                return new Response("Forbidden", { status: state.denyDeleteRoleStatus });
              }
              const items = JSON.parse(String(init?.body)) as Array<{ id: string; name: string }>;
              const removeIds = new Set(items.map((item) => item.id));
              state.realmMappings = state.realmMappings.filter((role) => !removeIds.has(role.id));
              return new Response("", { status: 204 });
            }

            const clientRoleDeleteMatch =
              /^\/admin\/realms\/main\/users\/u-1\/role-mappings\/clients\/([^/]+)$/.exec(
                url.pathname,
              );
            if (clientRoleDeleteMatch?.[1] && method === "DELETE") {
              const refusal = roleDeleteRefusal();
              if (refusal !== undefined) {
                return new Response("Refused", { status: refusal });
              }
              if (state.failNextClientRoleDeleteStatus !== undefined) {
                const status = state.failNextClientRoleDeleteStatus;
                state.failNextClientRoleDeleteStatus = undefined;
                return new Response("Temporarily unavailable", { status });
              }
              if (state.denyDeleteRoleStatus !== undefined) {
                return new Response("Forbidden", { status: state.denyDeleteRoleStatus });
              }
              const clientUuid = decodeURIComponent(clientRoleDeleteMatch[1]);
              const items = JSON.parse(String(init?.body)) as Array<{ id: string; name: string }>;
              const removeIds = new Set(items.map((item) => item.id));
              for (const entry of Object.values(state.clientMappings)) {
                if (entry.id === clientUuid) {
                  entry.mappings = entry.mappings.filter((role) => !removeIds.has(role.id));
                }
              }
              return new Response("", { status: 204 });
            }

            return new Response("Not found", { status: 404 });
          },
        },
      );

      return { connector, requests };
    }

    it("removes membership and direct roles, returning and logging the removed role list", async () => {
      const state: StubState = {
        memberships: new Set(["g-dev"]),
        realmMappings: [
          { id: "r-default-1", name: "default-roles-main-1", composite: true },
          { id: "r-viewer", name: "app-viewer" },
        ],
        clientMappings: {
          "sample-app": {
            id: "c-sample",
            client: "sample-app",
            mappings: [{ id: "cr-reader", name: "sample-reader" }],
          },
        },
      };
      const { connector } = createRevokeStub(state);

      const logLines: string[] = [];
      const disposeLogging = await configureLogging({
        component: "test",
        writeLine: (line) => logLines.push(line),
      });
      try {
        const result = await connector.revoke(
          { externalId: "u-1", login: "alice" },
          {
            object: "/dev-team",
            realmRoles: ["app-viewer"],
            clientRoles: [{ client: "sample-app", role: "sample-reader" }],
          },
        );
        expect(result).toEqual({
          result: "changed",
          details: {
            removedDirectRoles: ["client:sample-app:sample-reader", "realm:app-viewer"],
          },
        });
      } finally {
        await disposeLogging();
      }

      expect(state.memberships.size).toBe(0);
      expect(state.realmMappings.map((r) => r.name)).toEqual(["default-roles-main-1"]);
      expect(state.clientMappings["sample-app"]?.mappings).toEqual([]);

      const records = logLines.map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(
        records.some(
          (record) =>
            record.userId === "u-1" &&
            JSON.stringify(record.removedDirectRoles) ===
              JSON.stringify(["client:sample-app:sample-reader", "realm:app-viewer"]),
        ),
      ).toBe(true);
    });

    it("removes direct roles without membership (and even when group is missing) then returns already on repeat", async () => {
      const state: StubState = {
        memberships: new Set(),
        groupExists: false,
        realmMappings: [{ id: "r-viewer", name: "app-viewer" }],
        clientMappings: {},
      };
      const { connector } = createRevokeStub(state);
      const ref = { object: "/dev-team", realmRoles: ["app-viewer"] };

      await expect(connector.revoke({ externalId: "u-1" }, ref)).resolves.toEqual({
        result: "changed",
        details: { removedDirectRoles: ["realm:app-viewer"] },
      });
      expect(state.realmMappings).toEqual([]);
      await expect(connector.revoke({ externalId: "u-1" }, ref)).resolves.toEqual({
        result: "already",
      });
    });

    it("keeps suffixed defaultRole and nested composite members, directRoles.keep, and other item roles", async () => {
      const state: StubState = {
        memberships: new Set(),
        realmMappings: [
          { id: "r-default-1", name: "default-roles-main-1", composite: true },
          { id: "r-offline", name: "offline_access" },
          { id: "r-viewer", name: "app-viewer" },
          { id: "r-editor", name: "app-editor" },
          { id: "r-other", name: "other-item-role" },
        ],
        clientMappings: {
          account: {
            id: "c-account",
            client: "account",
            mappings: [{ id: "r-manage-account-links", name: "manage-account-links" }],
          },
          "sample-app": {
            id: "c-sample",
            client: "sample-app",
            mappings: [
              { id: "cr-reader", name: "sample-reader" },
              { id: "cr-writer", name: "sample-writer" },
            ],
          },
        },
      };
      const { connector } = createRevokeStub(state, {
        directRoles: {
          mode: "remove",
          keep: ["realm:app-editor", "client:sample-app:sample-reader"],
        },
      });

      const result = await connector.revoke(
        { externalId: "u-1" },
        {
          object: "/dev-team",
          realmRoles: ["app-viewer", "app-editor", "default-roles-main-1", "offline_access"],
          clientRoles: [
            { client: "sample-app", role: "sample-reader" },
            { client: "account", role: "manage-account-links" },
          ],
        },
      );

      expect(result).toEqual({
        result: "changed",
        details: { removedDirectRoles: ["realm:app-viewer"] },
      });
      expect(state.realmMappings.map((r) => r.name).sort()).toEqual([
        "app-editor",
        "default-roles-main-1",
        "offline_access",
        "other-item-role",
      ]);
      expect(state.clientMappings.account?.mappings.map((r) => r.name)).toEqual([
        "manage-account-links",
      ]);
      expect(state.clientMappings["sample-app"]?.mappings.map((r) => r.name).sort()).toEqual([
        "sample-reader",
        "sample-writer",
      ]);
    });

    it("removes membership then fails with permanent unmanaged_access on 403 and retryable system_unavailable on 503", async () => {
      const state403: StubState = {
        memberships: new Set(["g-dev"]),
        realmMappings: [{ id: "r-viewer", name: "app-viewer" }],
        clientMappings: {},
        denyDeleteRoleStatus: 403,
      };
      const stub403 = createRevokeStub(state403);
      await expect(
        stub403.connector.revoke(
          { externalId: "u-1" },
          { object: "/dev-team", realmRoles: ["app-viewer"] },
        ),
      ).rejects.toMatchObject({ kind: "permanent", reason: "unmanaged_access" });
      expect(state403.memberships.size).toBe(0);
      expect(state403.realmMappings.map((r) => r.name)).toEqual(["app-viewer"]);

      const state503: StubState = {
        memberships: new Set(),
        realmMappings: [{ id: "r-viewer", name: "app-viewer" }],
        clientMappings: {},
        denyDeleteRoleStatus: 503,
      };
      const stub503 = createRevokeStub(state503);
      await expect(
        stub503.connector.revoke(
          { externalId: "u-1" },
          { object: "/dev-team", realmRoles: ["app-viewer"] },
        ),
      ).rejects.toMatchObject({ kind: "retryable", reason: "system_unavailable" });
    });

    it("makes zero user role requests and keeps prior responses when directRoles.mode is ignore", async () => {
      const state: StubState = {
        memberships: new Set(["g-dev"]),
        realmMappings: [{ id: "r-viewer", name: "app-viewer" }],
        clientMappings: {
          "sample-app": {
            id: "c-sample",
            client: "sample-app",
            mappings: [{ id: "cr-reader", name: "sample-reader" }],
          },
        },
      };
      const { connector, requests } = createRevokeStub(state, {
        directRoles: { mode: "ignore" },
      });
      const ref = {
        object: "/dev-team",
        realmRoles: ["app-viewer"],
        clientRoles: [{ client: "sample-app", role: "sample-reader" }],
      };

      await expect(connector.revoke({ externalId: "u-1" }, ref)).resolves.toEqual({
        result: "changed",
      });
      await expect(connector.revoke({ externalId: "u-1" }, ref)).resolves.toEqual({
        result: "already",
      });
      expect(requests.filter((r) => r.path.includes("/role-mappings"))).toEqual([]);
      expect(state.realmMappings.map((r) => r.name)).toEqual(["app-viewer"]);
      expect(state.clientMappings["sample-app"]?.mappings.map((r) => r.name)).toEqual([
        "sample-reader",
      ]);
    });

    it("reads direct roles before removing membership so retry returns changed after a 503 role-read failure", async () => {
      const state: StubState = {
        memberships: new Set(["g-dev"]),
        realmMappings: [],
        clientMappings: {},
        failNextGetRoleMappingsStatus: 503,
      };
      const { connector } = createRevokeStub(state);
      const ref = { object: "/dev-team", realmRoles: ["app-viewer"] };

      await expect(connector.revoke({ externalId: "u-1" }, ref)).rejects.toMatchObject({
        kind: "retryable",
        reason: "system_unavailable",
      });
      expect(state.memberships.has("g-dev")).toBe(true);

      await expect(connector.revoke({ externalId: "u-1" }, ref)).resolves.toEqual({
        result: "changed",
      });
      expect(state.memberships.size).toBe(0);
    });

    it("logs already removed direct roles even when a later role deletion throws", async () => {
      const state: StubState = {
        memberships: new Set(),
        realmMappings: [{ id: "r-viewer", name: "app-viewer" }],
        clientMappings: {
          "sample-app": {
            id: "c-sample",
            client: "sample-app",
            mappings: [{ id: "cr-reader", name: "sample-reader" }],
          },
        },
        failNextClientRoleDeleteStatus: 503,
      };
      const { connector } = createRevokeStub(state);
      const ref = {
        object: "/dev-team",
        realmRoles: ["app-viewer"],
        clientRoles: [{ client: "sample-app", role: "sample-reader" }],
      };

      const logLines: string[] = [];
      const disposeLogging = await configureLogging({
        component: "test",
        writeLine: (line) => logLines.push(line),
      });
      try {
        await expect(connector.revoke({ externalId: "u-1" }, ref)).rejects.toMatchObject({
          kind: "retryable",
          reason: "system_unavailable",
        });

        expect(state.realmMappings).toEqual([]);
        expect(state.clientMappings["sample-app"]?.mappings.map((r) => r.name)).toEqual([
          "sample-reader",
        ]);

        const firstAttemptRecords = logLines.map(
          (line) => JSON.parse(line) as Record<string, unknown>,
        );
        expect(
          firstAttemptRecords.some(
            (record) =>
              record.userId === "u-1" &&
              JSON.stringify(record.removedDirectRoles) === JSON.stringify(["realm:app-viewer"]),
          ),
        ).toBe(true);

        const retry = await connector.revoke({ externalId: "u-1" }, ref);
        expect(retry).toEqual({
          result: "changed",
          details: { removedDirectRoles: ["client:sample-app:sample-reader"] },
        });
      } finally {
        await disposeLogging();
      }

      const allRecords = logLines.map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(
        allRecords.some(
          (record) =>
            record.userId === "u-1" &&
            JSON.stringify(record.removedDirectRoles) ===
              JSON.stringify(["client:sample-app:sample-reader"]),
        ),
      ).toBe(true);
    });

    describe("offboarding direct role removal", () => {
      const nothingLeft = {
        removedDirectRoles: [],
        remainingDirectRoles: [],
        hasRetryableFailure: false,
      };

      it("removes every direct role except the default role composition and directRoles.keep, and reports a refused role without stopping", async () => {
        const state: StubState = {
          memberships: new Set(),
          realmMappings: [
            { id: "r-default-1", name: "default-roles-main-1", composite: true },
            { id: "r-offline", name: "offline_access" },
            { id: "r-viewer", name: "app-viewer" },
            { id: "r-editor", name: "app-editor" },
          ],
          clientMappings: {
            account: {
              id: "c-account",
              client: "account",
              mappings: [{ id: "r-manage-account-links", name: "manage-account-links" }],
            },
            "sample-app": {
              id: "c-sample",
              client: "sample-app",
              mappings: [
                { id: "cr-reader", name: "sample-reader" },
                { id: "cr-writer", name: "sample-writer" },
              ],
            },
          },
          refusedRoleIds: new Set(["r-editor"]),
        };
        const { connector } = createRevokeStub(state, {
          directRoles: { keep: ["client:sample-app:sample-reader"] },
        });

        await expect(
          connector.removeAccountDirectRoles({ externalId: "u-1", login: "alice" }),
        ).resolves.toEqual({
          removedDirectRoles: ["client:sample-app:sample-writer", "realm:app-viewer"],
          remainingDirectRoles: [{ role: "realm:app-editor", reason: "system_denied" }],
          hasRetryableFailure: false,
        });
        // The refused role stays on the account next to the default role composition.
        expect(state.realmMappings.map((r) => r.id)).toEqual([
          "r-default-1",
          "r-offline",
          "r-editor",
        ]);
        expect(state.clientMappings.account?.mappings.map((r) => r.name)).toEqual([
          "manage-account-links",
        ]);
        expect(state.clientMappings["sample-app"]?.mappings.map((r) => r.name)).toEqual([
          "sample-reader",
        ]);
      });

      it("reports HTTP 400 on direct role deletion as unmanaged_access without stopping", async () => {
        const state: StubState = {
          memberships: new Set(),
          realmMappings: [
            { id: "r-viewer", name: "app-viewer" },
            { id: "r-editor", name: "app-editor" },
          ],
          clientMappings: {},
          failOnceRoleDelete: { id: "r-editor", status: 400 },
        };
        const { connector } = createRevokeStub(state);

        await expect(
          connector.removeAccountDirectRoles({ externalId: "u-1", login: "alice" }),
        ).resolves.toEqual({
          removedDirectRoles: ["realm:app-viewer"],
          remainingDirectRoles: [{ role: "realm:app-editor", reason: "unmanaged_access" }],
          hasRetryableFailure: false,
        });
      });

      it("reports a failed request as retryable and removes that role on a repeat, then finds nothing left", async () => {
        const state: StubState = {
          memberships: new Set(),
          realmMappings: [
            { id: "r-viewer", name: "app-viewer" },
            { id: "r-editor", name: "app-editor" },
          ],
          clientMappings: {
            "sample-app": {
              id: "c-sample",
              client: "sample-app",
              mappings: [{ id: "cr-reader", name: "sample-reader" }],
            },
          },
          failOnceRoleDelete: { id: "cr-reader", status: 503 },
        };
        const { connector } = createRevokeStub(state);
        const account = { externalId: "u-1" };

        await expect(connector.removeAccountDirectRoles(account)).resolves.toEqual({
          removedDirectRoles: ["realm:app-editor", "realm:app-viewer"],
          remainingDirectRoles: [
            { role: "client:sample-app:sample-reader", reason: "system_unavailable" },
          ],
          hasRetryableFailure: true,
        });
        await expect(connector.removeAccountDirectRoles(account)).resolves.toEqual({
          removedDirectRoles: ["client:sample-app:sample-reader"],
          remainingDirectRoles: [],
          hasRetryableFailure: false,
        });
        await expect(connector.removeAccountDirectRoles(account)).resolves.toEqual(nothingLeft);
      });

      it("makes no request under directRoles.mode ignore and treats a missing account as nothing to remove", async () => {
        const state: StubState = {
          memberships: new Set(),
          realmMappings: [{ id: "r-viewer", name: "app-viewer" }],
          clientMappings: {},
        };
        const ignored = createRevokeStub(state, { directRoles: { mode: "ignore" } });
        await expect(
          ignored.connector.removeAccountDirectRoles({ externalId: "u-1" }),
        ).resolves.toEqual(nothingLeft);
        expect(ignored.requests).toEqual([]);

        const missing = createRevokeStub({ ...state, accountMissing: true });
        await expect(
          missing.connector.removeAccountDirectRoles({ externalId: "u-1" }),
        ).resolves.toEqual(nothingLeft);
        expect(missing.requests.filter((r) => r.method === "DELETE")).toEqual([]);
      });

      it("refuses the service account and a user holding realm-management roles before any role request", async () => {
        const state: StubState = {
          memberships: new Set(),
          realmMappings: [{ id: "r-viewer", name: "app-viewer" }],
          clientMappings: {},
        };
        const own = createRevokeStub(state);
        await expect(
          own.connector.removeAccountDirectRoles({
            externalId: "u-svc",
            login: "service-account-dopusk-service",
          }),
        ).rejects.toMatchObject({ kind: "permanent", reason: "protected_account" });
        expect(own.requests.some((r) => r.path.includes("/users/"))).toBe(false);

        const privileged = createRevokeStub({
          ...state,
          privilegedRoles: [{ id: "rm-view-users", name: "view-users" }],
        });
        await expect(
          privileged.connector.removeAccountDirectRoles({ externalId: "u-1" }),
        ).rejects.toMatchObject({ kind: "permanent", reason: "protected_account" });
        expect(privileged.requests.some((r) => r.path.endsWith("/role-mappings"))).toBe(false);
        expect(privileged.requests.filter((r) => r.method === "DELETE")).toEqual([]);
        expect(state.realmMappings).toEqual([{ id: "r-viewer", name: "app-viewer" }]);
      });

      it("deletes nothing when the realm reports no default role", async () => {
        const state: StubState = {
          memberships: new Set(),
          realmMappings: [{ id: "r-viewer", name: "app-viewer" }],
          clientMappings: {},
        };
        const { connector, requests } = createRevokeStub(state, { defaultRoleMissing: true });

        await expect(
          connector.removeAccountDirectRoles({ externalId: "u-1" }),
        ).rejects.toMatchObject({
          kind: "permanent",
          reason: "unknown",
        });
        expect(requests.filter((r) => r.method === "DELETE")).toEqual([]);
        expect(state.realmMappings).toEqual([{ id: "r-viewer", name: "app-viewer" }]);
      });
    });

    it("expands cyclic composite roles without infinite loops and skips holder queries when directRoles.mode is ignore", async () => {
      const requestedPaths: string[] = [];
      const makeSnapshotConnector = (directRoles?: { mode: "remove" | "ignore" }) =>
        createKeycloakConnector(
          {
            connection: {
              baseUrl: "https://idp.example.com",
              realm: "main",
              clientId: "dopusk-service",
              ...(directRoles ? { directRoles } : {}),
            },
            secrets: { clientSecretEnv: "fixture-secret" },
          },
          {
            fetch: async (input) => {
              const url = new URL(String(input));
              if (url.pathname.endsWith("/protocol/openid-connect/token")) {
                return Response.json({ access_token: "fixture-token", expires_in: 300 });
              }
              const path = url.pathname.replace(/^\/admin\/realms\/main/, "");
              requestedPaths.push(path);
              if (path === "") {
                return Response.json({
                  defaultRole: { id: "r-default", name: "default-roles-main", composite: true },
                });
              }
              if (path === "/groups") return Response.json([]);
              if (path === "/clients") {
                return Response.json(
                  pageOf([{ id: "c-svc", clientId: "dopusk-service" }], url.searchParams),
                );
              }
              if (path === "/clients/c-svc/service-account-user") {
                return Response.json({ id: "u-svc", username: "service-account-dopusk-service" });
              }
              if (path === "/clients/c-svc/roles") return Response.json([]);
              if (path === "/roles") {
                return Response.json(
                  pageOf(
                    [
                      { id: "r-default", name: "default-roles-main", composite: true },
                      { id: "r-a", name: "comp-a", composite: true },
                      { id: "r-b", name: "comp-b", composite: true },
                      { id: "r-leaf", name: "leaf-role", composite: false },
                    ],
                    url.searchParams,
                  ),
                );
              }
              if (path === "/roles-by-id/r-default/composites") {
                return Response.json([{ id: "r-leaf", name: "leaf-role", composite: false }]);
              }
              if (path === "/roles-by-id/r-a/composites") {
                return Response.json([{ id: "r-b", name: "comp-b", composite: true }]);
              }
              if (path === "/roles-by-id/r-b/composites") {
                return Response.json([
                  { id: "r-a", name: "comp-a", composite: true },
                  { id: "r-leaf", name: "leaf-role", composite: false },
                ]);
              }
              if (path === "/roles/comp-a/users") {
                return Response.json(pageOf([{ id: "u-1", username: "alice" }], url.searchParams));
              }
              if (path === "/users") {
                return Response.json(
                  pageOf([{ id: "u-1", username: "alice", enabled: true }], url.searchParams),
                );
              }
              if (path.endsWith("/users")) return Response.json([]);
              return Response.json([]);
            },
          },
        );

      const objects = await makeSnapshotConnector().listObjects();
      const compA = objects.find((o) => o.kind === "role" && o.externalId === "realm:comp-a");
      const compB = objects.find((o) => o.kind === "role" && o.externalId === "realm:comp-b");
      const defaultRole = objects.find(
        (o) => o.kind === "role" && o.externalId === "realm:default-roles-main",
      );
      const alice = objects.find((o) => o.kind === "account" && o.externalId === "u-1");
      expect(compA?.attrs.compositeRoles).toEqual(["realm:comp-b", "realm:leaf-role"]);
      expect(compB?.attrs.compositeRoles).toEqual(["realm:comp-a", "realm:leaf-role"]);
      expect(defaultRole?.attrs).toMatchObject({
        isDefaultRole: true,
        compositeRoles: ["realm:leaf-role"],
      });
      expect(alice?.attrs.directRoles).toEqual(["realm:comp-a"]);

      requestedPaths.length = 0;
      const ignoredObjects = await makeSnapshotConnector({ mode: "ignore" }).listObjects();
      expect(requestedPaths.some((path) => /\/roles\/.*\/users$/.test(path))).toBe(false);
      expect(requestedPaths.includes("")).toBe(false);
      const ignoredAlice = ignoredObjects.find(
        (o) => o.kind === "account" && o.externalId === "u-1",
      );
      expect(ignoredAlice?.attrs.directRoles).toBeUndefined();
    });

    describe("targeted direct role removal (removeDirectRoles)", () => {
      it("removes only target roleKeys, preserves unrelated non-catalog roles, handles partial 400/503, and respects ignore and protections", async () => {
        const state: StubState = {
          memberships: new Set(),
          realmMappings: [
            { id: "r-default-1", name: "default-roles-main-1", composite: true },
            { id: "r-viewer", name: "app-viewer" },
            { id: "r-non-catalog", name: "non-catalog-role" },
          ],
          clientMappings: {
            "sample-app": {
              id: "c-sample",
              client: "sample-app",
              mappings: [
                { id: "cr-reader", name: "sample-reader" },
                { id: "cr-writer", name: "sample-writer" },
              ],
            },
          },
        };
        const { connector } = createRevokeStub(state, {
          directRoles: { mode: "remove", keep: ["client:sample-app:sample-reader"] },
        });

        await expect(
          connector.removeDirectRoles({ externalId: "u-1", login: "alice" }, [
            "realm:app-viewer",
            "client:sample-app:sample-reader",
            "client:sample-app:sample-writer",
            "realm:default-roles-main-1",
          ]),
        ).resolves.toEqual({
          result: "changed",
          removedDirectRoles: ["client:sample-app:sample-writer", "realm:app-viewer"],
          remainingDirectRoles: [],
          hasRetryableFailure: false,
        });

        // Unrelated non-catalog role, kept role, and default role remain untouched.
        expect(state.realmMappings.map((r) => r.name).sort()).toEqual([
          "default-roles-main-1",
          "non-catalog-role",
        ]);
        expect(state.clientMappings["sample-app"]?.mappings.map((r) => r.name)).toEqual([
          "sample-reader",
        ]);

        // Repeat returns already.
        await expect(
          connector.removeDirectRoles({ externalId: "u-1", login: "alice" }, ["realm:app-viewer"]),
        ).resolves.toEqual({
          result: "already",
          removedDirectRoles: [],
          remainingDirectRoles: [],
          hasRetryableFailure: false,
        });

        // directRoles.mode = "ignore" sends zero requests.
        const ignored = createRevokeStub(state, { directRoles: { mode: "ignore" } });
        await expect(
          ignored.connector.removeDirectRoles({ externalId: "u-1" }, ["realm:non-catalog-role"]),
        ).resolves.toEqual({
          result: "already",
          removedDirectRoles: [],
          remainingDirectRoles: [],
          hasRetryableFailure: false,
        });
        expect(ignored.requests).toEqual([]);

        // Missing user (404) returns already idempotently.
        const missing = createRevokeStub({ ...state, accountMissing: true });
        await expect(
          missing.connector.removeDirectRoles({ externalId: "u-1" }, ["realm:app-viewer"]),
        ).resolves.toEqual({
          result: "already",
          removedDirectRoles: [],
          remainingDirectRoles: [],
          hasRetryableFailure: false,
        });

        // Token / protected / privileged accounts fail closed before deleting.
        const tokenStub = createRevokeStub(state);
        await expect(
          tokenStub.connector.removeDirectRoles({ externalId: "u-svc" }, ["realm:app-viewer"]),
        ).rejects.toMatchObject({ kind: "permanent", reason: "protected_account" });

        const privilegedStub = createRevokeStub({
          ...state,
          privilegedRoles: [{ id: "rm-1", name: "manage-users" }],
        });
        await expect(
          privilegedStub.connector.removeDirectRoles({ externalId: "u-1" }, ["realm:app-viewer"]),
        ).rejects.toMatchObject({ kind: "permanent", reason: "protected_account" });

        // Missing defaultRole fails closed.
        const noDefaultStub = createRevokeStub(
          {
            memberships: new Set(),
            realmMappings: [{ id: "r-viewer", name: "app-viewer" }],
            clientMappings: {},
          },
          { defaultRoleMissing: true },
        );
        await expect(
          noDefaultStub.connector.removeDirectRoles({ externalId: "u-1" }, ["realm:app-viewer"]),
        ).rejects.toMatchObject({ kind: "permanent", reason: "unknown" });

        // 400 unmanaged_access and 503 retryable failure are reported cleanly.
        const refusedStub = createRevokeStub({
          memberships: new Set(),
          realmMappings: [{ id: "r-viewer", name: "app-viewer" }],
          clientMappings: {},
          denyDeleteRoleStatus: 400,
        });
        await expect(
          refusedStub.connector.removeDirectRoles({ externalId: "u-1" }, ["realm:app-viewer"]),
        ).resolves.toEqual({
          result: "already",
          removedDirectRoles: [],
          remainingDirectRoles: [{ role: "realm:app-viewer", reason: "unmanaged_access" }],
          hasRetryableFailure: false,
        });

        const retryStub = createRevokeStub({
          memberships: new Set(),
          realmMappings: [{ id: "r-viewer", name: "app-viewer" }],
          clientMappings: {},
          denyDeleteRoleStatus: 503,
        });
        await expect(
          retryStub.connector.removeDirectRoles({ externalId: "u-1" }, ["realm:app-viewer"]),
        ).resolves.toEqual({
          result: "already",
          removedDirectRoles: [],
          remainingDirectRoles: [{ role: "realm:app-viewer", reason: "system_unavailable" }],
          hasRetryableFailure: true,
        });
      });
    });
  });
});

describe("Keycloak connector issue #667 regressions", () => {
  interface MockGroup {
    readonly id: string;
    readonly name: string;
    readonly path: string;
    readonly parentId?: string;
    readonly realmRoles?: readonly string[];
  }

  function createGroupMembershipConnector(groups: readonly MockGroup[]) {
    const groupsByPath = new Map(groups.map((group) => [group.path, group]));
    const groupsById = new Map(groups.map((group) => [group.id, group]));
    const memberships = new Map<string, Set<string>>();
    const requests: Array<{ method: string; path: string }> = [];
    let groupByIdRequests = 0;
    const groupPayload = (group: MockGroup) => ({
      id: group.id,
      name: group.name,
      path: group.path,
      ...(group.parentId ? { parentId: group.parentId } : {}),
      realmRoles: group.realmRoles ?? [],
      clientRoles: {},
    });

    const connector = createKeycloakConnector(
      {
        connection: {
          baseUrl: "https://idp.example.com",
          realm: "main",
          clientId: "dopusk-service",
          forbiddenRoles: { realm: ["realm-admin-custom"] },
        },
        secrets: { clientSecretEnv: "kc-667-group-secret" },
      },
      {
        fetch: async (input, init) => {
          const url = new URL(String(input));
          const method = init?.method ?? "GET";
          requests.push({ method, path: url.pathname + url.search });
          if (url.pathname.endsWith("/protocol/openid-connect/token")) {
            return Response.json({ access_token: "tok-667", expires_in: 300 });
          }
          if (
            url.pathname === "/admin/realms/main/clients" &&
            method === "GET" &&
            url.searchParams.get("clientId") === "dopusk-service"
          ) {
            return Response.json([{ id: "c-svc", clientId: "dopusk-service" }]);
          }
          if (url.pathname === "/admin/realms/main/clients/c-svc/service-account-user") {
            return Response.json({ id: "u-svc", username: "service-account-dopusk-service" });
          }
          const byPathPrefix = "/admin/realms/main/group-by-path/";
          if (url.pathname.startsWith(byPathPrefix) && method === "GET") {
            const path =
              "/" +
              url.pathname.slice(byPathPrefix.length).split("/").map(decodeURIComponent).join("/");
            const group = groupsByPath.get(path);
            return group
              ? Response.json(groupPayload(group))
              : new Response("Group not found", { status: 404 });
          }
          const groupByIdMatch = /^\/admin\/realms\/main\/groups\/([^/]+)$/.exec(url.pathname);
          if (groupByIdMatch?.[1] && method === "GET") {
            groupByIdRequests += 1;
            if (groupByIdRequests > 10) {
              return new Response("Unavailable", { status: 500 });
            }
            const group = groupsById.get(decodeURIComponent(groupByIdMatch[1]));
            return group
              ? Response.json(groupPayload(group))
              : new Response("Group not found", { status: 404 });
          }
          const userGroupsMatch = /^\/admin\/realms\/main\/users\/([^/]+)\/groups$/.exec(
            url.pathname,
          );
          if (userGroupsMatch?.[1] && method === "GET") {
            const userId = decodeURIComponent(userGroupsMatch[1]);
            const ids = memberships.get(userId) ?? new Set<string>();
            return Response.json(
              [...ids].map((groupId) => {
                const group = groupsById.get(groupId);
                return { id: groupId, name: group?.name, path: group?.path };
              }),
            );
          }
          const membershipMatch = /^\/admin\/realms\/main\/users\/([^/]+)\/groups\/([^/]+)$/.exec(
            url.pathname,
          );
          if (membershipMatch?.[1] && membershipMatch[2]) {
            const userId = decodeURIComponent(membershipMatch[1]);
            const groupId = decodeURIComponent(membershipMatch[2]);
            if (method === "PUT") {
              const ids = memberships.get(userId) ?? new Set<string>();
              ids.add(groupId);
              memberships.set(userId, ids);
              return new Response(null, { status: 204 });
            }
            if (method === "DELETE") {
              memberships.get(userId)?.delete(groupId);
              return new Response(null, { status: 204 });
            }
          }
          return new Response("Not found", { status: 404 });
        },
      },
    );
    return { connector, requests, memberships };
  }

  it("grants and revokes a top-level group whose name contains a slash", async () => {
    const { connector, requests, memberships } = createGroupMembershipConnector([
      { id: "g-cicd", name: "CI/CD", path: "/CI/CD" },
    ]);
    const account = { externalId: "u-1", login: "alice" };
    const ref = { object: "/CI/CD" };

    await expect(connector.grant(account, ref)).resolves.toEqual({ result: "changed" });
    expect([...(memberships.get("u-1") ?? [])]).toEqual(["g-cicd"]);
    await expect(connector.grant(account, ref)).resolves.toEqual({ result: "already" });
    await expect(connector.revoke(account, ref)).resolves.toEqual({ result: "changed" });
    expect([...(memberships.get("u-1") ?? [])]).toEqual([]);
    await expect(connector.revoke(account, ref)).resolves.toEqual({ result: "already" });
    expect(requests.some((request) => request.path.endsWith("/group-by-path/CI"))).toBe(false);
  });

  it("refuses membership changes when a privileged parent is found by parentId across a slash name", async () => {
    const { connector, memberships } = createGroupMembershipConnector([
      {
        id: "g-priv",
        name: "Priv/Parent",
        path: "/Priv/Parent",
        realmRoles: ["realm-admin-custom"],
      },
      { id: "g-child", name: "child", path: "/Priv/Parent/child", parentId: "g-priv" },
    ]);
    const account = { externalId: "u-1", login: "alice" };
    const ref = { object: "/Priv/Parent/child" };

    await expect(connector.grant(account, ref)).rejects.toMatchObject({
      kind: "permanent",
      reason: "system_denied",
    });
    await expect(connector.revoke(account, ref)).rejects.toMatchObject({
      kind: "permanent",
      reason: "system_denied",
    });
    expect(memberships.get("u-1") ?? new Set()).toEqual(new Set());
  });

  it("treats a missing parent group during membership check as retryable", async () => {
    const { connector, requests } = createGroupMembershipConnector([
      { id: "g-orphan", name: "orphan", path: "/orphan-child", parentId: "g-missing" },
    ]);

    let caught: unknown;
    try {
      await connector.revoke({ externalId: "u-1", login: "alice" }, { object: "/orphan-child" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ConnectorError);
    expect(caught).toMatchObject({ kind: "retryable", reason: "unknown" });
    expect((caught as ConnectorError).reason).not.toBe("group_missing");
    expect(requests.filter((request) => request.method === "DELETE")).toEqual([]);
  });

  it("fails closed when a nested group reports no parentId", async () => {
    const { connector, memberships, requests } = createGroupMembershipConnector([
      { id: "g-nested", name: "child", path: "/Priv/child" },
    ]);
    const account = { externalId: "u-1", login: "alice" };
    const ref = { object: "/Priv/child" };

    await expect(connector.grant(account, ref)).rejects.toMatchObject({
      kind: "retryable",
      reason: "unknown",
    });
    await expect(connector.revoke(account, ref)).rejects.toMatchObject({
      kind: "retryable",
      reason: "unknown",
    });
    expect(memberships.get("u-1") ?? new Set()).toEqual(new Set());
    const adminWrites = requests.filter(
      (request) => request.method !== "GET" && request.path.startsWith("/admin/"),
    );
    expect(adminWrites).toEqual([]);
  });

  it("refuses membership changes on a cyclic parent chain", async () => {
    const { connector, memberships, requests } = createGroupMembershipConnector([
      { id: "g-cycle-1", name: "child", path: "/cycle/child", parentId: "g-cycle-2" },
      { id: "g-cycle-2", name: "cycle", path: "/cycle", parentId: "g-cycle-1" },
    ]);
    const account = { externalId: "u-1", login: "alice" };
    const ref = { object: "/cycle/child" };

    await expect(connector.grant(account, ref)).rejects.toMatchObject({
      kind: "retryable",
      reason: "unknown",
    });
    await expect(connector.revoke(account, ref)).rejects.toMatchObject({
      kind: "retryable",
      reason: "unknown",
    });
    expect(memberships.get("u-1") ?? new Set()).toEqual(new Set());
    const adminWrites = requests.filter(
      (request) => request.method !== "GET" && request.path.startsWith("/admin/"),
    );
    expect(adminWrites).toEqual([]);
  });

  it("calls logout again when retrying disableAccount on an already disabled account", async () => {
    const user = { id: "u-1", username: "alice", email: "alice@example.com", enabled: true };
    let logoutCalls = 0;
    let putCalls = 0;
    let failNextLogout = true;
    const connector = createKeycloakConnector(
      {
        connection: {
          baseUrl: "https://idp.example.com",
          realm: "main",
          clientId: "dopusk-service",
        },
        secrets: { clientSecretEnv: "kc-667-disable-secret" },
      },
      {
        fetch: async (input, init) => {
          const url = new URL(String(input));
          const method = init?.method ?? "GET";
          if (url.pathname.endsWith("/protocol/openid-connect/token")) {
            return Response.json({ access_token: "tok-667", expires_in: 300 });
          }
          if (
            url.pathname === "/admin/realms/main/clients" &&
            method === "GET" &&
            url.searchParams.get("clientId") === "realm-management"
          ) {
            return Response.json([{ id: "c-rm", clientId: "realm-management" }]);
          }
          if (
            url.pathname === "/admin/realms/main/users/u-1/role-mappings/clients/c-rm/composite" &&
            method === "GET"
          ) {
            return Response.json([]);
          }
          if (url.pathname === "/admin/realms/main/users/u-1") {
            if (method === "GET") return Response.json(user);
            if (method === "PUT") {
              putCalls += 1;
              const payload = JSON.parse(String(init?.body)) as { enabled: boolean };
              user.enabled = payload.enabled;
              return new Response(null, { status: 204 });
            }
          }
          if (url.pathname === "/admin/realms/main/users/u-1/logout" && method === "POST") {
            logoutCalls += 1;
            if (failNextLogout) {
              failNextLogout = false;
              return new Response("Unavailable", { status: 503 });
            }
            return new Response(null, { status: 204 });
          }
          return new Response("Not found", { status: 404 });
        },
      },
    );
    const account = { externalId: "u-1", login: "alice" };

    await expect(connector.disableAccount(account)).rejects.toMatchObject({
      kind: "retryable",
      reason: "system_unavailable",
    });
    expect(user.enabled).toBe(false);
    expect(putCalls).toBe(1);
    expect(logoutCalls).toBe(1);

    await expect(connector.disableAccount(account)).resolves.toEqual({ result: "already" });
    expect(putCalls).toBe(1);
    expect(logoutCalls).toBe(2);
  });

  it("paginates by page length when Keycloak deletes an invalid member while reading a page", async () => {
    const members = Array.from({ length: 10 }, (_, index) => ({
      id: `u-${String(index + 1).padStart(2, "0")}`,
      username: `member-${index + 1}`,
    }));
    const invalid = new Set(["u-01"]);
    const memberFirsts: number[] = [];
    const membersConnector = createKeycloakConnector(
      {
        connection: {
          baseUrl: "https://idp.example.com",
          realm: "main",
          clientId: "dopusk-service",
        },
        secrets: { clientSecretEnv: "kc-667-pagination-secret" },
      },
      {
        pageSize: 3,
        fetch: async (input, init) => {
          const url = new URL(String(input));
          const method = init?.method ?? "GET";
          if (url.pathname.endsWith("/protocol/openid-connect/token")) {
            return Response.json({ access_token: "tok-667", expires_in: 300 });
          }
          if (url.pathname === "/admin/realms/main/group-by-path/team" && method === "GET") {
            return Response.json({ id: "g-team", name: "team", path: "/team" });
          }
          if (url.pathname === "/admin/realms/main/groups/g-team/members" && method === "GET") {
            const first = Number(url.searchParams.get("first"));
            const max = Number(url.searchParams.get("max"));
            memberFirsts.push(first);
            const rows = members.slice(first, first + max);
            const valid = rows.filter((row) => !invalid.has(row.id));
            for (const row of rows) {
              if (invalid.delete(row.id)) {
                const index = members.findIndex((member) => member.id === row.id);
                if (index !== -1) members.splice(index, 1);
              }
            }
            return Response.json(valid);
          }
          return new Response("Not found", { status: 404 });
        },
      },
    );

    const membersList = await membersConnector.listMembers("/team");
    expect(membersList.map((member) => member.account.externalId)).toEqual([
      "u-02",
      "u-03",
      "u-04",
      "u-05",
      "u-06",
      "u-07",
      "u-08",
      "u-09",
      "u-10",
    ]);
    expect(memberFirsts).toEqual([0, 2, 5, 8, 9, 9]);
  });

  it("re-reads an all-invalid page at the same offset before ending pagination", async () => {
    const members = [
      { id: "inv-1", username: "invalid-1" },
      { id: "inv-2", username: "invalid-2" },
      { id: "inv-3", username: "invalid-3" },
      { id: "live-1", username: "live-1" },
      { id: "live-2", username: "live-2" },
      { id: "live-3", username: "live-3" },
      { id: "live-4", username: "live-4" },
    ];
    const invalid = new Set(["inv-1", "inv-2", "inv-3"]);
    const memberFirsts: number[] = [];
    const membersConnector = createKeycloakConnector(
      {
        connection: {
          baseUrl: "https://idp.example.com",
          realm: "main",
          clientId: "dopusk-service",
        },
        secrets: { clientSecretEnv: "kc-667-pagination-secret" },
      },
      {
        pageSize: 3,
        fetch: async (input, init) => {
          const url = new URL(String(input));
          const method = init?.method ?? "GET";
          if (url.pathname.endsWith("/protocol/openid-connect/token")) {
            return Response.json({ access_token: "tok-667", expires_in: 300 });
          }
          if (url.pathname === "/admin/realms/main/group-by-path/team" && method === "GET") {
            return Response.json({ id: "g-team", name: "team", path: "/team" });
          }
          if (url.pathname === "/admin/realms/main/groups/g-team/members" && method === "GET") {
            const first = Number(url.searchParams.get("first"));
            const max = Number(url.searchParams.get("max"));
            memberFirsts.push(first);
            const rows = members.slice(first, first + max);
            const valid = rows.filter((row) => !invalid.has(row.id));
            for (const row of rows) {
              if (invalid.delete(row.id)) {
                const index = members.findIndex((member) => member.id === row.id);
                if (index !== -1) members.splice(index, 1);
              }
            }
            return Response.json(valid);
          }
          return new Response("Not found", { status: 404 });
        },
      },
    );

    const membersList = await membersConnector.listMembers("/team");
    expect(membersList.map((member) => member.account.externalId)).toEqual([
      "live-1",
      "live-2",
      "live-3",
      "live-4",
    ]);
    expect(memberFirsts).toEqual([0, 0, 3, 4, 4]);
  });

  it("continues past repeated items when later pages have new ones", async () => {
    const memberPages = new Map<number, readonly object[]>([
      [
        0,
        [
          { id: "m-1", username: "member-1" },
          { id: "m-2", username: "member-2" },
          { id: "m-3", username: "member-3" },
        ],
      ],
      [
        3,
        [
          { id: "m-2", username: "member-2" },
          { id: "m-3", username: "member-3" },
        ],
      ],
      [
        5,
        [
          { id: "m-4", username: "member-4" },
          { id: "m-5", username: "member-5" },
        ],
      ],
      [7, []],
    ]);
    const memberFirsts: number[] = [];
    const membersConnector = createKeycloakConnector(
      {
        connection: {
          baseUrl: "https://idp.example.com",
          realm: "main",
          clientId: "dopusk-service",
        },
        secrets: { clientSecretEnv: "kc-667-pagination-secret" },
      },
      {
        pageSize: 3,
        fetch: async (input, init) => {
          const url = new URL(String(input));
          const method = init?.method ?? "GET";
          if (url.pathname.endsWith("/protocol/openid-connect/token")) {
            return Response.json({ access_token: "tok-667", expires_in: 300 });
          }
          if (url.pathname === "/admin/realms/main/group-by-path/team" && method === "GET") {
            return Response.json({ id: "g-team", name: "team", path: "/team" });
          }
          if (url.pathname === "/admin/realms/main/groups/g-team/members" && method === "GET") {
            const first = Number(url.searchParams.get("first"));
            memberFirsts.push(first);
            return Response.json(memberPages.get(first) ?? []);
          }
          return new Response("Not found", { status: 404 });
        },
      },
    );

    const membersList = await membersConnector.listMembers("/team");
    expect(membersList.map((member) => member.account.externalId)).toEqual([
      "m-1",
      "m-2",
      "m-3",
      "m-4",
      "m-5",
    ]);
    expect(memberFirsts).toEqual([0, 3, 5, 7, 7]);
  });

  it("fails with retryable when pagination keeps returning repeated pages", async () => {
    const repeatedConnector = createKeycloakConnector(
      {
        connection: {
          baseUrl: "https://idp.example.com",
          realm: "main",
          clientId: "dopusk-service",
        },
        secrets: { clientSecretEnv: "kc-667-pagination-secret" },
      },
      {
        pageSize: 3,
        fetch: async (input, init) => {
          const url = new URL(String(input));
          const method = init?.method ?? "GET";
          if (url.pathname.endsWith("/protocol/openid-connect/token")) {
            return Response.json({ access_token: "tok-667", expires_in: 300 });
          }
          if (url.pathname === "/admin/realms/main/group-by-path/team" && method === "GET") {
            return Response.json({ id: "g-team", name: "team", path: "/team" });
          }
          if (url.pathname === "/admin/realms/main/groups/g-team/members" && method === "GET") {
            return Response.json([
              { id: "m-1", username: "member-1" },
              { id: "m-2", username: "member-2" },
            ]);
          }
          return new Response("Not found", { status: 404 });
        },
      },
    );
    await expect(repeatedConnector.listMembers("/team")).rejects.toMatchObject({
      kind: "retryable",
      reason: "unknown",
    });

    const writeCalls: string[] = [];
    const groupConnector = createKeycloakConnector(
      {
        connection: {
          baseUrl: "https://idp.example.com",
          realm: "main",
          clientId: "dopusk-service",
        },
        secrets: { clientSecretEnv: "kc-667-pagination-secret" },
      },
      {
        pageSize: 3,
        fetch: async (input, init) => {
          const url = new URL(String(input));
          const method = init?.method ?? "GET";
          if (url.pathname.endsWith("/protocol/openid-connect/token")) {
            return Response.json({ access_token: "tok-667", expires_in: 300 });
          }
          if (
            url.pathname === "/admin/realms/main/clients" &&
            method === "GET" &&
            url.searchParams.get("clientId") === "dopusk-service"
          ) {
            return Response.json([{ id: "c-svc", clientId: "dopusk-service" }]);
          }
          if (url.pathname === "/admin/realms/main/clients/c-svc/service-account-user") {
            return Response.json({ id: "u-svc", username: "service-account-dopusk-service" });
          }
          if (url.pathname === "/admin/realms/main/group-by-path/team" && method === "GET") {
            return Response.json({ id: "g-team", name: "team", path: "/team" });
          }
          if (url.pathname === "/admin/realms/main/users/u-1/groups" && method === "GET") {
            return Response.json([
              { id: "g-other", name: "other", path: "/other" },
              { id: "g-other-2", name: "other-2", path: "/other-2" },
            ]);
          }
          const writeMatch = /^\/admin\/realms\/main\/users\/u-1\/groups\/([^/]+)$/.exec(
            url.pathname,
          );
          if (writeMatch?.[1]) {
            writeCalls.push(`${method} ${writeMatch[1]}`);
            return new Response(null, { status: 204 });
          }
          return new Response("Not found", { status: 404 });
        },
      },
    );
    await expect(
      groupConnector.grant({ externalId: "u-1", login: "alice" }, { object: "/team" }),
    ).rejects.toMatchObject({ kind: "retryable", reason: "unknown" });
    expect(writeCalls).toEqual([]);
  });

  it("detects membership by stepping groups pagination by page length", async () => {
    const groupList = [
      { id: "g-a", name: "a", path: "/a" },
      { id: "g-invalid", name: "invalid", path: "/invalid" },
      { id: "g-b", name: "b", path: "/b" },
      { id: "g-team", name: "team", path: "/team" },
      { id: "g-c", name: "c", path: "/c" },
      { id: "g-d", name: "d", path: "/d" },
    ];
    const invalid = new Set(["g-invalid"]);
    const groupFirsts: number[] = [];
    const writes: string[] = [];
    const membershipConnector = createKeycloakConnector(
      {
        connection: {
          baseUrl: "https://idp.example.com",
          realm: "main",
          clientId: "dopusk-service",
        },
        secrets: { clientSecretEnv: "kc-667-pagination-secret" },
      },
      {
        pageSize: 3,
        fetch: async (input, init) => {
          const url = new URL(String(input));
          const method = init?.method ?? "GET";
          if (url.pathname.endsWith("/protocol/openid-connect/token")) {
            return Response.json({ access_token: "tok-667", expires_in: 300 });
          }
          if (
            url.pathname === "/admin/realms/main/clients" &&
            method === "GET" &&
            url.searchParams.get("clientId") === "dopusk-service"
          ) {
            return Response.json([{ id: "c-svc", clientId: "dopusk-service" }]);
          }
          if (url.pathname === "/admin/realms/main/clients/c-svc/service-account-user") {
            return Response.json({ id: "u-svc", username: "service-account-dopusk-service" });
          }
          if (url.pathname === "/admin/realms/main/group-by-path/team" && method === "GET") {
            return Response.json({ id: "g-team", name: "team", path: "/team" });
          }
          if (url.pathname === "/admin/realms/main/users/u-1/groups" && method === "GET") {
            const first = Number(url.searchParams.get("first"));
            const max = Number(url.searchParams.get("max"));
            groupFirsts.push(first);
            const rows = groupList.slice(first, first + max);
            const valid = rows.filter((row) => !invalid.has(row.id));
            for (const row of rows) {
              if (invalid.delete(row.id)) {
                const index = groupList.findIndex((group) => group.id === row.id);
                if (index !== -1) groupList.splice(index, 1);
              }
            }
            return Response.json(valid);
          }
          const writeMatch = /^\/admin\/realms\/main\/users\/u-1\/groups\/([^/]+)$/.exec(
            url.pathname,
          );
          if (writeMatch?.[1]) {
            writes.push(`${method} ${writeMatch[1]}`);
            return new Response(null, { status: 204 });
          }
          return new Response("Not found", { status: 404 });
        },
      },
    );

    await expect(
      membershipConnector.grant({ externalId: "u-1", login: "alice" }, { object: "/team" }),
    ).resolves.toEqual({ result: "already" });
    expect(groupFirsts).toEqual([0, 2]);
    expect(writes).toEqual([]);
  });
});
