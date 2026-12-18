import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { type AppConfig, loadConfig } from "@dopusk/config";
import {
  adminCatalogListResponseSchema,
  approvalsListResponseSchema,
  errorEnvelopeSchema,
  ROUTES,
  type RouteAccess,
  type RouteKey,
  sshCertificateListResponseSchema,
} from "@dopusk/contract";
import { generateOpenApiDocument } from "@dopusk/contract/app";
import { parseApiMarkdownRoutes } from "@dopusk/contract/testing";
import { getSettingsState, issueAdminLoginLink } from "@dopusk/core";
import {
  createApiBoss,
  type DopuskDatabase,
  grantAppRolePrivileges,
  migratePgBoss,
  syncTargetSystems,
} from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import { type ApiApp, type ApiAuth, createApiAuth, createApp } from "../src/index";
import { blockOutboundNetwork } from "./offline";

blockOutboundNetwork();

const API_DOC = readFileSync(resolve(import.meta.dir, "../../../docs/API.md"), "utf8");

// Every distinct "Caller" phrase of docs/API.md and the access class it means.
const CALLER_ACCESS: Record<string, RouteAccess> = {
  public: "public",
  all: "authenticated",
  "all; for others per setting": "authenticated",
  "all (grants/history per visibility settings; self and admin always)": "authenticated",
  visibility: "visibility",
  "all (mine); others per request visibility": "request_visibility",
  "request visibility (participant and admin always)": "request_visibility",
  "author, beneficiary, admin": "request_visibility",
  "admin, owner": "owner_or_admin",
  "owner, admin": "owner_or_admin",
  admin: "admin",
  "admin (not self)": "admin",
  "admin (not self, not last admin)": "admin",
  "admin (not self, matching email)": "admin",
  author: "requester",
  "author (before decision on item)": "requester",
  "current step approver (not author, not beneficiary, not prior step)": "approver",
  "admin, owner, holder": "holder_or_owner_or_admin",
  "holder, admin": "holder_or_admin",
  "holder, admin; others per access visibility": "holder_or_admin",
  holder: "holder",
  "holder of term grant": "holder",
  "service identity owner": "holder",
  "service identity owner, admin": "holder_or_admin",
  "requester, admin": "requester_or_admin",
};

const ROLES = ["employee", "owner", "admin"] as const;
type Role = (typeof ROLES)[number];

// "mine": the caller's own object (authored, held, requested, or on a resource the caller owns);
// "foreign": an object of somebody else; "any": the route has no per-object scope.
type TargetKind = "any" | "mine" | "foreign";

interface Probe {
  kind: TargetKind;
  path: string;
  body?: unknown | (() => Promise<unknown>);
}

type ProbeSet = Record<Role, Probe[]>;

function expectedOutcome(access: RouteAccess, role: Role, kind: TargetKind): "allow" | "deny" {
  switch (access) {
    case "public":
    case "authenticated":
      return "allow";
    case "admin":
      return role === "admin" ? "allow" : "deny";
    case "owner_or_admin":
    case "visibility":
      if (role === "admin") return "allow";
      return role === "owner" && kind !== "foreign" ? "allow" : "deny";
    case "requester":
    case "holder":
      return kind === "mine" ? "allow" : "deny";
    case "request_visibility":
    case "approver":
    case "holder_or_owner_or_admin":
    case "holder_or_admin":
    case "requester_or_admin":
      if (role === "admin") return "allow";
      return kind === "mine" ? "allow" : "deny";
  }
}

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "api-route-access-session-secret-32b",
  DOPUSK_OIDC_CLIENT_SECRET: "api-route-access-oidc-secret",
  DOPUSK_GITHUB_OAUTH_SECRET: "api-route-access-github-secret",
  KC_ROUTES_SECRET: "",
  GL_ROUTES_TOKEN: "",
  KUBERNETES_ROUTES_TOKEN: "kubernetes-route-access-fixture",
};

const SSH_PUBLIC_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICPvTsncn4W5IrbtklgZR25SzHG5mOFy7Ldr9ahTNEp1";
const SSH_CERTIFICATES = "/api/ssh/certificates";

const TEST_YAML = `
env: test
app:
  baseUrl: https://dopusk.example.com
auth:
  providers:
    - id: keycloak
      name: Keycloak
      type: oidc
      issuer: https://idp.example.com/realms/main
      clientId: dopusk-web
      clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET
    - id: github
      name: GitHub
      type: github
      clientId: dopusk-github-test-client
      clientSecretEnv: DOPUSK_GITHUB_OAUTH_SECRET
  identitySystem: keycloak
systems:
  - code: keycloak
    name: Keycloak
    type: keycloak
    connection:
      baseUrl: https://idp.example.com
      realm: main
    secrets:
      clientSecret: KC_ROUTES_SECRET
    reconcileCeiling: enforce
  - code: gitlab
    name: GitLab
    type: gitlab
    connection:
      baseUrl: https://gitlab.example.com
      serviceCredentials:
        enabled: true
    secrets:
      token: GL_ROUTES_TOKEN
    reconcileCeiling: observe
  - code: password-order
    name: Password order
    type: postgres
    connection:
      accounts: jit
      roles: [app_ro]
      auth: { provider: yandex_mdb, clusterId: clusterorder, method: password }
  - code: password-pickup
    name: Password pickup
    type: postgres
    connection:
      accounts: jit
      roles: [app_ro]
      auth: { provider: yandex_mdb, clusterId: clusterpickup, method: password }
  - code: kubernetes
    name: Kubernetes
    type: kubernetes
    connection:
      server: https://kubernetes.example.com
      subject: { claim: sub, prefix: "oidc:" }
      scope: { namespaces: [team-a] }
    secrets:
      tokenEnv: KUBERNETES_ROUTES_TOKEN
    reconcileCeiling: observe
  - code: ssh-lab
    name: SSH lab
    type: ssh-ca
    connection:
      caPublicKey: ${SSH_PUBLIC_KEY}
    secrets:
      caPrivateKeyEnv: SSH_ROUTES_CA_KEY
    reconcileCeiling: "off"
  - code: vpn
    name: VPN
    type: vpn
    connection:
      agentUrl: https://gateway.example.com
      agentServerCertificates: |
        -----BEGIN CERTIFICATE-----
        Zml4dHVyZQ==
        -----END CERTIFICATE-----
      agentClientCertificate: |
        -----BEGIN CERTIFICATE-----
        Zml4dHVyZQ==
        -----END CERTIFICATE-----
      endpoints:
        wg:
          protocol: wireguard
          addressPool: 192.0.2.0/24
          publicAddress: vpn.example.com:51820
          routes: [198.51.100.0/24]
    secrets:
      agentClientKeyEnv: VPN_ROUTES_MTLS_KEY
panelSystems:
  enabled: true
  secretsDir: /run/dopusk/panel-secrets
  allowedHosts:
    - gitlab.example.com
notify:
  email:
    enabled: true
    from: dopusk@example.com
    smtp: { host: smtp.example.com, port: 587, security: starttls }
  channels:
    - name: test-log
      adapter: log
  routes:
    "*": test-log
`;

const DAY_MS = 24 * 60 * 60 * 1000;

describe("Route access matrix over the contract", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let boss: PgBoss;
  let app: ApiApp;
  let config: AppConfig;
  const clock = new ManualClock("2026-09-01T10:00:00.000Z");
  const cookies = {} as Record<Role | "admin2", string>;
  const ids: Record<string, string> = {};
  let probes: Record<RouteKey, ProbeSet>;

  const callDirect = (method: string, path: string, role: Role): Promise<Response> =>
    app.handle(
      new Request(`http://localhost${path}`, { method, headers: { cookie: cookies[role] } }),
    );

  it("includes the sign-in email in my profile", async () => {
    const response = await callDirect("GET", "/api/me", "employee");
    expect(response.status).toBe(200);
    expect(((await response.json()) as { email?: string }).email).toBe(
      "routes.employee@example.com",
    );
  });

  it("returns the sign-in email even when it uses an IdP-specific format", async () => {
    await db
      .updateTable("auth_user")
      .set({ email: "routes.employee@localhost" })
      .where("id", "=", "au-employee")
      .execute();
    try {
      const response = await callDirect("GET", "/api/me", "employee");
      expect(response.status).toBe(200);
      expect(((await response.json()) as { email: string }).email).toBe(
        "routes.employee@localhost",
      );
    } finally {
      await db
        .updateTable("auth_user")
        .set({ email: "routes.employee@example.com" })
        .where("id", "=", "au-employee")
        .execute();
    }
  });

  it("excludes expired sessions from the list", async () => {
    await db
      .insertInto("auth_session")
      .values({
        id: "expired-employee",
        user_id: "au-employee",
        token: "expired-employee-token",
        expires_at: clock.now(),
      })
      .execute();
    try {
      const list = await callDirect("GET", "/api/me/sessions", "employee");
      expect(list.status).toBe(200);
      const body = (await list.json()) as { items: Array<{ id: string }> };
      expect(body.items.some((item) => item.id === "expired-employee")).toBe(false);
    } finally {
      await db.deleteFrom("auth_session").where("id", "=", "expired-employee").execute();
      await db
        .insertInto("auth_session")
        .values({
          id: "matrix-employee",
          user_id: "au-employee",
          token: "matrix-employee-token",
          expires_at: new Date("2099-01-01T00:00:00.000Z"),
        })
        .onConflict((oc) => oc.column("id").doNothing())
        .execute();
    }
  });

  it("does not count expired sessions when revoking other sessions", async () => {
    await db
      .insertInto("auth_session")
      .values({
        id: "expired-employee",
        user_id: "au-employee",
        token: "expired-employee-token",
        expires_at: clock.now(),
      })
      .execute();
    try {
      const response = await callDirect("POST", "/api/me/sessions/revoke-others", "employee");
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ revoked: 1 });
    } finally {
      await db.deleteFrom("auth_session").where("id", "=", "expired-employee").execute();
      await db
        .insertInto("auth_session")
        .values({
          id: "matrix-employee",
          user_id: "au-employee",
          token: "matrix-employee-token",
          expires_at: new Date("2099-01-01T00:00:00.000Z"),
        })
        .onConflict((oc) => oc.column("id").doNothing())
        .execute();
    }
  });

  for (const status of ["pending", "active"] as const) {
    it(`refuses to reactivate ${status} people without changing them or writing audit events`, async () => {
      await db
        .updateTable("person")
        .set({ status })
        .where("id", "=", ids.other ?? "")
        .execute();
      const before = await db
        .selectFrom("audit_event")
        .select("id")
        .where("action", "=", "person.reactivated")
        .execute();
      const response = await callDirect("POST", `/api/people/${ids.other}/reactivate`, "admin");
      expect(response.status).toBe(409);
      const person = await db
        .selectFrom("person")
        .select("status")
        .where("id", "=", ids.other ?? "")
        .executeTakeFirstOrThrow();
      expect(person.status).toBe(status);
      const after = await db
        .selectFrom("audit_event")
        .select("id")
        .where("action", "=", "person.reactivated")
        .execute();
      expect(after).toHaveLength(before.length);
    });
  }

  it("persists the selected theme and rejects invalid values", async () => {
    const initial = await callDirect("GET", "/api/me", "employee");
    expect(((await initial.json()) as { theme?: string }).theme).toBe("system");
    const patchTheme = (theme: string) =>
      app.handle(
        new Request("http://localhost/api/me", {
          method: "PATCH",
          headers: { cookie: cookies.employee, "content-type": "application/json" },
          body: JSON.stringify({ theme }),
        }),
      );
    const updated = await patchTheme("dark");
    expect(updated.status).toBe(200);
    expect(((await updated.json()) as { theme?: string }).theme).toBe("dark");
    const response = await callDirect("GET", "/api/me", "employee");
    expect(((await response.json()) as { theme?: string }).theme).toBe("dark");
    const invalid = await patchTheme("sepia");
    expect(invalid.status).toBe(422);
    expect(((await invalid.json()) as { code?: string }).code).toBe("validation");
    const afterInvalid = await callDirect("GET", "/api/me", "employee");
    expect(((await afterInvalid.json()) as { theme?: string }).theme).toBe("dark");
    const empty = await app.handle(
      new Request("http://localhost/api/me", {
        method: "PATCH",
        headers: { cookie: cookies.employee, "content-type": "application/json" },
        body: "{}",
      }),
    );
    expect(empty.status).toBe(422);
  });

  it("refuses a profile update meant for another person and keeps the profile", async () => {
    type Profile = { person: { id: number }; locale: string; theme: string };
    const readProfile = async (role: Role) =>
      (await (await callDirect("GET", "/api/me", role)).json()) as Profile;
    const patchMe = (body: Record<string, unknown>) =>
      app.handle(
        new Request("http://localhost/api/me", {
          method: "PATCH",
          headers: { cookie: cookies.employee, "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
    const before = await readProfile("employee");
    const otherPersonId = (await readProfile("owner")).person.id;
    expect(otherPersonId).not.toBe(before.person.id);

    const refused = await patchMe({
      locale: before.locale === "ru" ? "en" : "ru",
      theme: before.theme === "light" ? "dark" : "light",
      expectedPersonId: otherPersonId,
    });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      code: "conflict",
      details: { reason: "session_user_changed" },
    });
    const after = await readProfile("employee");
    expect({ locale: after.locale, theme: after.theme }).toEqual({
      locale: before.locale,
      theme: before.theme,
    });

    const accepted = await patchMe({ theme: before.theme, expectedPersonId: before.person.id });
    expect(accepted.status).toBe(200);
  });

  it("keeps session listing and revocation scoped to the current user", async () => {
    const priorAudits = await db
      .selectFrom("audit_event")
      .select("id")
      .where("action", "=", "user.sessions_revoked")
      .execute();
    await db
      .insertInto("auth_session")
      .values({
        id: "owned-extra",
        user_id: "au-employee",
        token: "owned-extra-token",
        expires_at: new Date("2099-01-01T00:00:00.000Z"),
      })
      .execute();
    const list = await callDirect("GET", "/api/me/sessions", "employee");
    expect(list.status, await list.clone().text()).toBe(200);
    const body = (await list.json()) as {
      items: Array<{ id: string; current: boolean; token?: string }>;
    };
    expect(body.items.map((item) => item.id).sort()).toEqual(
      ["routes-session-id-employee", "owned-extra", "matrix-employee"].sort(),
    );
    expect(body.items[0]?.id).toBe("routes-session-id-employee");
    expect(body.items[0]?.current).toBe(true);
    expect(body.items.every((item) => !("token" in item))).toBe(true);
    expect(
      (await callDirect("POST", "/api/me/sessions/routes-session-id-owner/revoke", "employee"))
        .status,
    ).toBe(404);
    const current = await callDirect(
      "POST",
      "/api/me/sessions/routes-session-id-employee/revoke",
      "employee",
    );
    expect(current.status).toBe(409);
    expect(((await current.json()) as { details?: { reason?: string } }).details?.reason).toBe(
      "current_session",
    );
    const revoke = await callDirect("POST", "/api/me/sessions/owned-extra/revoke", "employee");
    expect(revoke.status).toBe(200);
    expect(await revoke.json()).toEqual({ revoked: 1 });
    expect(
      await db
        .selectFrom("auth_session")
        .select("id")
        .where("id", "=", "routes-session-id-owner")
        .executeTakeFirst(),
    ).toBeDefined();
    const others = await callDirect("POST", "/api/me/sessions/revoke-others", "employee");
    expect(others.status).toBe(200);
    expect(await others.json()).toEqual({ revoked: 1 });
    const remaining = await db
      .selectFrom("auth_session")
      .select("id")
      .where("id", "in", ["routes-session-id-owner", "routes-session-id-employee"])
      .execute();
    expect(remaining).toHaveLength(2);
    const audits = await db
      .selectFrom("audit_event")
      .select("details")
      .where("action", "=", "user.sessions_revoked")
      .execute();
    expect(audits).toHaveLength(priorAudits.length + 2);
    expect(audits.every((entry) => (entry.details as { self?: boolean }).self === true)).toBe(true);
    await db
      .insertInto("auth_session")
      .values({
        id: "matrix-employee",
        user_id: "au-employee",
        token: "matrix-employee-token",
        expires_at: new Date("2099-01-01T00:00:00.000Z"),
      })
      .execute();
  });

  it("allows only another admin to reactivate a disabled person and records the actor", async () => {
    await db
      .updateTable("person")
      .set({ status: "disabled", disabled_at: clock.now() })
      .where("id", "=", ids.other ?? "")
      .execute();
    expect(
      (await callDirect("POST", `/api/people/${ids.other}/reactivate`, "employee")).status,
    ).toBe(403);
    expect((await callDirect("POST", `/api/people/${ids.admin}/reactivate`, "admin")).status).toBe(
      403,
    );
    expect((await callDirect("POST", `/api/people/${ids.other}/reactivate`, "admin")).status).toBe(
      200,
    );
    const person = await db
      .selectFrom("person")
      .select("status")
      .where("id", "=", ids.other ?? "")
      .executeTakeFirstOrThrow();
    expect(person.status).toBe("active");
    const audit = await db
      .selectFrom("audit_event")
      .selectAll()
      .where("action", "=", "person.reactivated")
      .executeTakeFirstOrThrow();
    expect(audit.actor_id).toBe(ids.admin ?? "");
  });

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;
    await migratePgBoss(testDb.url);
    await grantAppRolePrivileges(testDb.ownerDb);

    config = loadConfig(TEST_ENV, { profile: "api", yaml: TEST_YAML, warn: () => {} });
    await syncTargetSystems(db, config.systems);
    const systemId = async (code: string) =>
      (
        await db
          .selectFrom("target_system")
          .select("id")
          .where("code", "=", code)
          .executeTakeFirstOrThrow()
      ).id;
    const kcId = await systemId("keycloak");
    const glId = await systemId("gitlab");
    const sshId = await systemId("ssh-lab");
    const passwordOrderId = await systemId("password-order");
    const passwordPickupId = await systemId("password-pickup");
    await db
      .updateTable("target_system")
      .set({
        icon: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
        icon_type: "image/png",
        icon_at: clock.now(),
      })
      .where("id", "=", kcId)
      .execute();

    const now = clock.now();
    const addPerson = async (
      key: string,
      opts: {
        role?: "admin" | "user";
        status?: "active" | "pending" | "disabled";
        banned?: boolean;
      },
    ) => {
      const status = opts.status ?? "active";
      const person = await db
        .insertInto("person")
        .values({
          login: `routes.${key}`,
          full_name: `Routes ${key}`,
          email: `routes.${key}@example.com`,
          kind: "employee",
          status,
          ...(status === "disabled" ? { disabled_at: now } : {}),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      ids[key] = person.id;
      if (opts.role) {
        await db
          .insertInto("auth_user")
          .values({
            id: `au-${key}`,
            name: `Routes ${key}`,
            email: `routes.${key}@example.com`,
            email_verified: true,
            role: opts.role,
            banned: opts.banned ?? false,
            ...(opts.banned ? { ban_reason: "Suspended" } : {}),
            person_id: person.id,
            locale: "en",
          })
          .execute();
      }
    };

    await addPerson("employee", { role: "user" });
    await addPerson("owner", { role: "user" });
    await addPerson("admin", { role: "admin" });
    await addPerson("admin2", { role: "admin" });
    await addPerson("admin3", { role: "admin" });
    await addPerson("other", { role: "user" });
    await db
      .insertInto("auth_account")
      .values([
        {
          id: "aa-other-keycloak",
          user_id: "au-other",
          provider_id: "keycloak",
          account_id: "kc-routes.other",
        },
        {
          id: "aa-other-retired",
          user_id: "au-other",
          provider_id: "retired-idp",
          account_id: "retired-routes.other",
        },
      ])
      .execute();
    await addPerson("target", { role: "user" });
    await addPerson("banTarget", { role: "user" });
    await addPerson("banned", { role: "user", banned: true });
    await addPerson("leaver", { role: "user" });
    // Each decision route needs its own open plan, started by someone other than the admin caller.
    for (const [key, status] of [
      ["planApprove", "pending_approval"],
      ["planReject", "pending_approval"],
      ["planCancel", "pending_approval"],
      ["planReschedule", "scheduled"],
    ] as const) {
      await addPerson(key, { role: "user" });
      const plan = await db
        .insertInto("offboarding_plan")
        .values({
          person_id: ids[key] ?? "",
          status,
          justification: "Contract ended",
          effective_at: status === "scheduled" ? new Date(now.getTime() + 7 * DAY_MS) : null,
          initiated_by: ids.other ?? "",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      ids[`${key}Id`] = plan.id;
    }
    await addPerson("left", { role: "user", status: "disabled" });
    await addPerson("drifter", {});
    await addPerson("linkable", {});
    await addPerson("manualLinkTarget", {});
    await addPerson("retryHolder", {});
    await addPerson("closeHolder", {});
    await addPerson("newcomer", { status: "pending" });
    await addPerson("mergeTarget", {});
    await addPerson("mergeSource", {});

    const vpnId = await systemId("vpn");
    const { id: vpnEntitlement } = await db
      .insertInto("entitlement")
      .values({
        system_id: vpnId,
        code: "routes-vpn",
        name: "Routes VPN",
        external_ref: { object: "wg" },
        is_requestable: false,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    ids.entVpn = vpnEntitlement;
    for (const [index, holder] of ["employee", "owner", "other", "admin"].entries()) {
      const { id: grantId } = await db
        .insertInto("access_grant")
        .values({
          person_id: ids[holder] ?? "",
          entitlement_id: vpnEntitlement,
          origin: "bootstrap",
          status: "active",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      ids[`vpnGrant-${holder}`] = grantId;
      const { id: deviceId } = await db
        .insertInto("vpn_device")
        .values({
          grant_id: grantId,
          person_id: ids[holder] ?? "",
          system_id: vpnId,
          endpoint: "wg",
          protocol: "wireguard",
          name: "Routes VPN device",
          origin: "browser",
          public_key: Buffer.alloc(32, index + 3).toString("base64"),
          address: `192.0.2.${index + 10}`,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      ids[`vpnDevice-${holder}`] = deviceId;
      await db
        .insertInto("vpn_profile_pickup")
        .values({
          device_id: deviceId,
          person_id: ids[holder] ?? "",
          sealed: Buffer.alloc(1150, 2),
          expires_at: new Date(now.getTime() + 300_000),
        })
        .execute();
    }

    const addEntitlement = async (
      key: string,
      values: { termPolicy?: "class" | "fixed" | "perpetual"; owner?: string; levels?: boolean },
    ) => {
      const ent = await db
        .insertInto("entitlement")
        .values({
          system_id: values.levels ? glId : kcId,
          code: `routes-${key.toLowerCase()}`,
          name: `Routes ${key}`,
          external_ref: JSON.stringify(
            values.levels
              ? {
                  object: `group:routes-${key.toLowerCase()}`,
                  level: "developer",
                  maxLevel: "maintainer",
                }
              : { object: `/routes-${key.toLowerCase()}` },
          ),
          term_policy: values.termPolicy ?? "class",
          ...(values.termPolicy === "fixed" ? { default_term_days: 30, max_term_days: 90 } : {}),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      ids[key] = ent.id;
      if (values.owner) {
        await db
          .insertInto("entitlement_owner")
          .values({ entitlement_id: ent.id, person_id: ids[values.owner] ?? "" })
          .execute();
      }
    };

    await addEntitlement("entOwn", { owner: "owner" });
    await addEntitlement("entForeign", {});
    await addEntitlement("entMut", {});
    await addEntitlement("entDel", {});
    await addEntitlement("entReq", { termPolicy: "perpetual" });
    await addEntitlement("entTerm", { termPolicy: "fixed" });
    await addEntitlement("entFail", {});
    await addEntitlement("entDrift", {});
    await addEntitlement("entLevelOwned", { levels: true });
    await addEntitlement("entLevelForeign", { levels: true });
    await addEntitlement("entBundleTerm", { termPolicy: "fixed" });
    const sshEntitlement = await db
      .insertInto("entitlement")
      .values({
        system_id: sshId,
        code: "lab-deploy",
        name: "Lab deploy",
        external_ref: { object: "lab.deploy" },
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    ids.entSsh = sshEntitlement.id;
    for (const slug of ["routes-kept", "routes-deleted"]) {
      const application = await db
        .insertInto("application")
        .values({ slug, name: slug })
        .returning("id")
        .executeTakeFirstOrThrow();
      ids[slug] = application.id;
    }

    const addRequest = async (
      key: string,
      author: string,
      items: Array<
        [itemKey: string, entitlement: string, status?: "pending" | "approved" | "failed"]
      >,
      opts: { kind?: "access" | "onboarding" | "offboarding"; status?: "pending" | "failed" } = {},
    ) => {
      const req = await db
        .insertInto("request")
        .values({
          kind: opts.kind ?? "access",
          author_id: ids[author] ?? "",
          beneficiary_id: ids[author] ?? "",
          justification: "Route access matrix",
          status: opts.status ?? "pending",
          created_at: now,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      ids[key] = req.id;
      for (const [itemKey, entitlement, status] of items) {
        const item = await db
          .insertInto("request_item")
          .values({
            request_id: req.id,
            entitlement_id: ids[entitlement] ?? "",
            status: status ?? "pending",
          })
          .returning("id")
          .executeTakeFirstOrThrow();
        ids[itemKey] = item.id;
      }
    };

    await addRequest("reqEmp", "employee", [["itemEmp", "entOwn"]]);
    await addRequest("reqEmpCancel", "employee", [["itemEmpCancel", "entForeign"]]);
    await addRequest("reqEmpItemCancel", "employee", [["itemEmpItemCancel", "entForeign"]]);
    await addRequest("reqEmpArchive", "employee", [["itemEmpArchive", "entOwn", "failed"]], {
      status: "failed",
    });
    await addRequest("reqAdminArchive", "other", [["itemAdminArchive", "entOwn", "failed"]], {
      status: "failed",
    });
    await addRequest("reqOther", "other", [
      ["itemOtherOwn", "entOwn"],
      ["itemOtherForeign", "entForeign"],
    ]);
    await addRequest("reqForeign", "other", [["itemForeignOnly", "entForeign"]]);
    await addRequest("reqOnboarding", "newcomer", [["itemOnboarding", "entReq", "approved"]], {
      kind: "onboarding",
      status: "failed",
    });
    await db
      .updateTable("request")
      .set({ author_id: ids.admin2 ?? "" })
      .where("id", "=", ids.reqOnboarding ?? "")
      .execute();
    await addRequest("reqLeft", "left", [], { kind: "offboarding", status: "failed" });

    for (const key of ["bundleSeen", "bundleMut", "bundleDel"]) {
      const bundle = await db
        .insertInto("access_bundle")
        .values({
          code: `routes-${key.toLowerCase()}`,
          name: `Routes ${key}`,
          is_requestable: true,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      ids[key] = bundle.id;
      await db
        .insertInto("access_bundle_item")
        .values({ bundle_id: bundle.id, entitlement_id: ids.entForeign ?? "" })
        .execute();
    }
    for (const holder of ["employee", "owner", "other"]) {
      const request = await db
        .insertInto("request")
        .values({
          kind: "access",
          author_id: ids[holder] ?? "",
          beneficiary_id: ids[holder] ?? "",
          justification: "Route access matrix",
          status: "completed",
          created_at: now,
          bundle_id: ids.bundleSeen ?? "",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const bundleGrant = await db
        .insertInto("bundle_grant")
        .values({
          person_id: ids[holder] ?? "",
          bundle_id: ids.bundleSeen ?? "",
          request_id: request.id,
          valid_from: now,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      ids[`bundleGrant-${holder}`] = bundleGrant.id;
    }

    const addGrant = async (
      key: string,
      person: string,
      entitlement: string,
      opts: { status?: "active" | "failed" | "revoking"; expiresAt?: Date; level?: string } = {},
    ) => {
      const grant = await db
        .insertInto("access_grant")
        .values({
          person_id: ids[person] ?? "",
          entitlement_id: ids[entitlement] ?? "",
          origin: "bootstrap",
          status: opts.status ?? "active",
          valid_from: new Date(now.getTime() - 10 * DAY_MS),
          expires_at: opts.expiresAt ?? null,
          level: opts.level ?? null,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      ids[key] = grant.id;
    };

    await addGrant("grantEmp", "employee", "entForeign");
    await addGrant("grantOtherForeign", "other", "entForeign");
    await addGrant("grantOtherOwn", "other", "entOwn");
    await addGrant("grantEmpTerm", "employee", "entTerm", {
      expiresAt: new Date(now.getTime() + 3 * DAY_MS),
    });
    await addGrant("grantRetry", "retryHolder", "entFail", { status: "failed" });
    await addGrant("grantClose", "closeHolder", "entFail", { status: "failed" });
    // A revocation without a task: the step the offboarding retry of reqLeft queues.
    await addGrant("grantLeftRevoking", "left", "entOwn", { status: "revoking" });
    await addGrant("grantLevelHolder", "employee", "entLevelForeign", { level: "developer" });
    await addGrant("grantLevelForeign", "other", "entLevelForeign", { level: "developer" });
    await addGrant("grantLevelOwned", "other", "entLevelOwned", { level: "developer" });
    await addGrant("grantEmpBundle", "employee", "entBundleTerm", {
      expiresAt: new Date(now.getTime() + 3 * DAY_MS),
    });
    for (const [key, entitlement] of [
      ["bundleReq", "entReq"],
      ["bundleTerm", "entBundleTerm"],
    ] as const) {
      const bundle = await db
        .insertInto("access_bundle")
        .values({
          code: `routes-${key.toLowerCase()}`,
          name: `Routes ${key}`,
          is_requestable: true,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      ids[key] = bundle.id;
      await db
        .insertInto("access_bundle_item")
        .values({ bundle_id: bundle.id, entitlement_id: ids[entitlement] ?? "" })
        .execute();
    }
    {
      const expiresAt = new Date(now.getTime() + 3 * DAY_MS);
      const request = await db
        .insertInto("request")
        .values({
          kind: "access",
          author_id: ids.employee ?? "",
          beneficiary_id: ids.employee ?? "",
          justification: "Route access matrix",
          status: "completed",
          created_at: now,
          bundle_id: ids.bundleTerm ?? "",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const bundleGrant = await db
        .insertInto("bundle_grant")
        .values({
          person_id: ids.employee ?? "",
          bundle_id: ids.bundleTerm ?? "",
          request_id: request.id,
          valid_from: now,
          expires_at: expiresAt,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      ids["bundleGrantTerm-employee"] = bundleGrant.id;
      await db
        .insertInto("access_grant_source")
        .values({
          grant_id: ids.grantEmpBundle ?? "",
          bundle_grant_id: bundleGrant.id,
          expires_at: expiresAt,
          created_at: now,
        })
        .execute();
    }
    for (const role of ROLES) {
      await addGrant(`ssh-${role}`, role, "entSsh");
    }

    // Recertification: the switch is on, one open campaign holds a task per grant a role may
    // meet, and a second open campaign is left for the cancel probe.
    await db
      .insertInto("setting")
      .values({ key: "recertificationEnabled", value: "true", revision: 1, updated_at: now })
      .execute();
    const dueAt = new Date(now.getTime() + 14 * DAY_MS);
    const addCampaign = async (key: string, title: string) => {
      const campaign = await db
        .insertInto("recertification_campaign")
        .values({ title, scope_kind: "all", due_at: dueAt, created_at: now })
        .returning("id")
        .executeTakeFirstOrThrow();
      ids[key] = campaign.id;
      return campaign.id;
    };
    const campaignId = await addCampaign("recertCampaign", "Routes review");
    await addCampaign("recertCancel", "Routes review to cancel");
    const addRecertificationItem = async (key: string, grant: string, entitlement: string) => {
      const item = await db
        .insertInto("recertification_item")
        .values({
          campaign_id: campaignId,
          grant_id: ids[grant] ?? "",
          person_id: ids[grant === "grantEmp" ? "employee" : "other"] ?? "",
          entitlement_id: ids[entitlement] ?? "",
          created_at: now,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      ids[key] = item.id;
    };
    await addRecertificationItem("recertItemForeign", "grantOtherForeign", "entForeign");
    await addRecertificationItem("recertItemOwn", "grantOtherOwn", "entOwn");
    await addRecertificationItem("recertItemAdmin", "grantEmp", "entForeign");

    const task = await db
      .insertInto("outbox_task")
      .values({
        operation: "refresh_snapshot",
        system_id: kcId,
        idempotency_key: "routes-access-refresh",
        status: "done",
        requested_by: ids.employee ?? "",
        finished_at: now,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    ids.taskEmp = task.id;

    // A checked panel system: the enable and disable probes succeed in any order.
    const panel = await db
      .insertInto("target_system")
      .values({
        code: "routes-panel",
        name: "Routes panel",
        connector_type: "gitlab",
        mark: 2,
        source: "panel",
        panel_status: "enabled",
        reconcile_ceiling: "observe",
        panel_connection_json: { baseUrl: "https://gitlab.example.com" },
        panel_scope_json: null,
        panel_secret_refs_json: { tokenEnv: "routes-panel.token" },
        last_checked_at: clock.now(),
        last_check_ok: true,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    ids.panel = panel.id;

    const addAccount = async (
      key: string,
      person: string | null,
      email: string,
      systemId = kcId,
    ) => {
      const account = await db
        .insertInto("external_account")
        .values({
          system_id: systemId,
          external_id: `kc-${key}`,
          login: `routes.${key}`,
          person_id: person === null ? null : (ids[person] ?? ""),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      ids[key] = account.id;
      await db
        .insertInto("external_object")
        .values({
          system_id: systemId,
          kind: "account",
          external_id: `kc-${key}`,
          name: `routes.${key}`,
          attrs: JSON.stringify({ email }),
          seen_at: now,
        })
        .execute();
    };

    await addAccount("accOther", "other", "routes.other@example.com");
    await addAccount("accDrifter", "drifter", "routes.drifter@example.com");
    await addAccount("accUnlinked", null, "routes.linkable@example.com");
    await addAccount("accDisabledUnlinked", null, "routes.disabled.unlinked@example.com");
    await db
      .updateTable("external_object")
      .set({
        attrs: JSON.stringify({ email: "routes.disabled.unlinked@example.com", enabled: false }),
      })
      .where("system_id", "=", kcId)
      .where("kind", "=", "account")
      .where("external_id", "=", "kc-accDisabledUnlinked")
      .execute();
    await addAccount("accManual", null, "", glId);
    await db
      .insertInto("external_object")
      .values({
        system_id: kcId,
        kind: "group",
        external_id: "/routes-imported",
        name: "routes-imported",
        attrs: "{}",
        seen_at: now,
      })
      .execute();

    const run = await db
      .insertInto("reconcile_run")
      .values({
        system_id: kcId,
        started_at: now,
        finished_at: now,
        status: "done",
        ceiling: "enforce",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    for (const [key, account] of [
      ["driftAccept", "accOther"],
      ["driftEnforce", "accDrifter"],
    ] as const) {
      const drift = await db
        .insertInto("drift_event")
        .values({
          run_id: run.id,
          entitlement_id: ids.entDrift ?? "",
          kind: "extra",
          external_account_id: ids[account] ?? "",
          detected_at: now,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      ids[key] = drift.id;
    }

    await db
      .insertInto("setting")
      .values([
        { key: "accessVisibility", value: JSON.stringify("owners_admins") },
        { key: "requestVisibility", value: JSON.stringify("participants") },
        { key: "agentsEnabled", value: "true" },
        { key: "serviceIdentitiesEnabled", value: "true" },
      ])
      .execute();

    boss = createApiBoss(testDb.appUrl);
    boss.on("error", () => {});
    const auth: ApiAuth = createApiAuth({ config, db, clock });
    app = createApp({ config, db, clock, auth, boss });

    const authContext = await auth.$context;
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(authContext.secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    for (const role of [...ROLES, "admin2"] as const) {
      const token = `routes-session-${role}`;
      await db
        .insertInto("auth_session")
        .values({
          id: `routes-session-id-${role}`,
          user_id: `au-${role}`,
          token,
          expires_at: new Date("2099-01-01T00:00:00.000Z"),
        })
        .execute();
      // Two methods, neither from GitHub, which the connect probe then offers.
      await db
        .insertInto("auth_account")
        .values([
          {
            id: `matrix-${role}-keycloak`,
            user_id: `au-${role}`,
            provider_id: "keycloak",
            account_id: `kc-matrix-${role}`,
          },
          {
            id: `matrix-${role}-retired`,
            user_id: `au-${role}`,
            provider_id: "retired-idp",
            account_id: `retired-matrix-${role}`,
          },
        ])
        .execute();
      const signature = Buffer.from(
        await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(token)),
      ).toString("base64");
      cookies[role] = `${authContext.authCookies.sessionToken.name}=${token}.${signature}`;
      await db
        .insertInto("auth_session")
        .values({
          id: `matrix-${role}`,
          user_id: `au-${role}`,
          token: `matrix-${role}-token`,
          expires_at: new Date("2099-01-01T00:00:00.000Z"),
        })
        .execute();
      ids[`agentToken-${role}`] = crypto.randomUUID();
      await db
        .insertInto("agent_token")
        .values({
          id: ids[`agentToken-${role}`] ?? "",
          person_id: ids[role] ?? "",
          auth_user_id: `au-${role}`,
          token_hash: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex"),
          scopes: ["mcp:read"],
          created_at: now,
          expires_at: new Date(now.getTime() + 30 * DAY_MS),
        })
        .execute();
    }
    ids.agentTokenAdminRevoke = crypto.randomUUID();
    await db
      .insertInto("agent_token")
      .values({
        id: ids.agentTokenAdminRevoke,
        person_id: ids.employee ?? "",
        auth_user_id: "au-employee",
        token_hash: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex"),
        scopes: ["mcp:read"],
        created_at: now,
        expires_at: new Date(now.getTime() + 30 * DAY_MS),
      })
      .execute();

    for (const role of ROLES) {
      const svc = await db
        .insertInto("person")
        .values({
          login: `routes.svc.${role}`,
          full_name: `Routes Service ${role}`,
          email: null,
          kind: "service",
          status: "active",
          owner_id: ids[role] ?? "",
          purpose: `Probe service identity for ${role}`,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      ids[`svc-${role}`] = svc.id;
    }
    for (const key of ["svcAdminOwner", "svcAdminRetire"] as const) {
      const svc = await db
        .insertInto("person")
        .values({
          login: `routes.${key}`,
          full_name: `Routes ${key}`,
          email: null,
          kind: "service",
          status: "active",
          owner_id: ids.employee ?? "",
          purpose: `Admin probe ${key}`,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      ids[key] = svc.id;
    }

    const svcCredEnt = await db
      .insertInto("entitlement")
      .values({
        system_id: glId,
        code: "gl-svc-cred-matrix",
        name: "GitLab service credential matrix",
        external_ref: JSON.stringify({ object: "project:platform/api", level: "developer" }),
        reconcile_mode: "off",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    for (const ownerKey of ["employee", "owner", "admin", "other"] as const) {
      const ownerId = ids[ownerKey] ?? "";
      const svcPerson = await db
        .insertInto("person")
        .values({
          login: `routes-svc-cred-${ownerKey}`,
          full_name: `Routes Credential Bot ${ownerKey}`,
          kind: "service",
          status: "active",
          owner_id: ownerId,
          purpose: "Route access credential matrix",
          created_at: now,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const svcGrant = await db
        .insertInto("access_grant")
        .values({
          person_id: svcPerson.id,
          entitlement_id: svcCredEnt.id,
          origin: "bootstrap",
          status: "active",
          valid_from: new Date(now.getTime() - DAY_MS),
          expires_at: new Date(now.getTime() + 30 * DAY_MS),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const botAccount = await db
        .insertInto("external_account")
        .values({
          system_id: glId,
          external_id: `gl-bot-${ownerKey}`,
          login: `project_20_bot_${ownerKey}`,
          person_id: svcPerson.id,
          created_by_dopusk: true,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const svcCred = await db
        .insertInto("service_credential")
        .values({
          grant_id: svcGrant.id,
          external_account_id: botAccount.id,
          external_id: `tok-${ownerKey}`,
          issued_at: now,
          expires_at: new Date(now.getTime() + 30 * DAY_MS),
          issued_by: ownerId,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await db
        .insertInto("credential_pickup")
        .values({
          credential_id: svcCred.id,
          owner_person_id: ownerId,
          sealed: Buffer.alloc(1200, 2),
          expires_at: new Date(now.getTime() + 5 * 60_000),
        })
        .execute();
      ids[`svcCredGrant-${ownerKey}`] = svcGrant.id;
      ids[`svcCredRow-${ownerKey}`] = svcCred.id;
    }

    for (const [kind, systemId, clusterId] of [
      ["order", passwordOrderId, "clusterorder"],
      ["pickup", passwordPickupId, "clusterpickup"],
    ] as const) {
      const entitlement = await db
        .insertInto("entitlement")
        .values({
          system_id: systemId,
          code: `password-${kind}`,
          name: `Password ${kind}`,
          external_ref: JSON.stringify({ object: "app_ro" }),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const holders = kind === "pickup" ? [...ROLES, "other", "admin2"] : [...ROLES, "other"];
      for (const holder of holders) {
        const account = await db
          .insertInto("external_account")
          .values({
            system_id: systemId,
            person_id: ids[holder] ?? "",
            external_id: `password-${kind}-${holder}`,
          })
          .returning("id")
          .executeTakeFirstOrThrow();
        await db
          .insertInto("yandex_mdb_password_state")
          .values({
            external_account_id: account.id,
            cluster_id: clusterId,
            name: `password-${kind}-${holder}`,
            role_oid: 12345,
            access_period: 1,
          })
          .execute();
        const grant = await db
          .insertInto("access_grant")
          .values({
            person_id: ids[holder] ?? "",
            entitlement_id: entitlement.id,
            origin: "import",
            status: "active",
            valid_from: new Date(now.getTime() - DAY_MS),
          })
          .returning("id")
          .executeTakeFirstOrThrow();
        ids[`password-${kind}-grant-${holder}`] = grant.id;
        if (kind === "pickup") {
          const task = await db
            .insertInto("outbox_task")
            .values({
              operation: "issue_database_password",
              grant_id: grant.id,
              idempotency_key: `password-pickup-${holder}`,
              status: "done",
              finished_at: now,
            })
            .returning("id")
            .executeTakeFirstOrThrow();
          const order = await db
            .insertInto("database_password_order")
            .values({
              external_account_id: account.id,
              person_id: ids[holder] ?? "",
              grant_id: grant.id,
              task_id: task.id,
              access_period: 1,
              ordered_at: now,
              issued_at: now,
              reason: "password_first",
            })
            .returning("id")
            .executeTakeFirstOrThrow();
          await db
            .insertInto("database_password_pickup")
            .values({
              order_id: order.id,
              owner_person_id: ids[holder] ?? "",
              sealed: Buffer.alloc(1150, 3),
              expires_at: new Date(now.getTime() + 5 * 60_000),
            })
            .execute();
          ids[`password-pickup-${holder}`] = order.id;
        }
      }
    }

    const governanceSystem = await db
      .selectFrom("target_system")
      .select("id")
      .where("code", "=", "keycloak")
      .executeTakeFirstOrThrow();
    const governanceEntitlement = await db
      .insertInto("entitlement")
      .values({
        system_id: governanceSystem.id,
        code: "governance-matrix",
        name: "Governance matrix",
        external_ref: JSON.stringify({ object: "/governance-matrix" }),
        reconcile_mode: "off",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    for (const kind of ["approve", "reject", "cancel"] as const) {
      const target = kind === "approve" ? governanceEntitlement.id : null;
      const created = await db
        .insertInto("governance_request")
        .values({
          kind: kind === "approve" ? "reconcile_mode" : "member_import",
          status: "pending",
          entitlement_id: target,
          system_id: kind === "approve" ? null : governanceSystem.id,
          previous_mode: kind === "approve" ? "off" : null,
          target_mode: kind === "approve" ? "observe" : null,
          expected_revision: kind === "approve" ? 1 : null,
          payload: JSON.stringify(
            kind === "approve"
              ? {
                  input: { revision: 1, reconcileMode: "observe" },
                  systemId: governanceSystem.id,
                  externalRef: { object: "/governance-matrix" },
                }
              : {},
          ),
          summary: JSON.stringify({}),
          contains_own_account: false,
          initiated_by: ids.admin2 ?? "",
          decided_by: null,
          decided_at: null,
          decision_note: null,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      ids[`governance-${kind}`] = created.id;
    }

    const id = (key: string) => ids[key] ?? "missing";
    const entitlementRevision = async () =>
      (
        await db
          .selectFrom("entitlement")
          .select("revision")
          .where("id", "=", id("entMut"))
          .executeTakeFirstOrThrow()
      ).revision;
    const bundleRevision = async () =>
      (
        await db
          .selectFrom("access_bundle")
          .select("revision")
          .where("id", "=", id("bundleMut"))
          .executeTakeFirstOrThrow()
      ).revision;
    const panelRevision = async () =>
      (
        await db
          .selectFrom("target_system")
          .select("revision")
          .where("id", "=", id("panel"))
          .executeTakeFirstOrThrow()
      ).revision;
    const same = (probe: Probe): ProbeSet => ({
      employee: [probe],
      owner: [probe],
      admin: [probe],
    });
    const any = (path: string, body?: Probe["body"]): ProbeSet =>
      same({ kind: "any", path, ...(body === undefined ? {} : { body }) });
    const requestSsh = (role: Role): Probe => ({
      kind: "mine",
      path: SSH_CERTIFICATES,
      body: {
        system: "ssh-lab",
        publicKey: SSH_PUBLIC_KEY,
        grantIds: [Number(id(`ssh-${role}`))],
      },
    });
    const vpnHolderOrAdmin = (pathFor: (holder: string) => string): ProbeSet => ({
      employee: [
        { kind: "mine", path: pathFor("employee") },
        { kind: "foreign", path: pathFor("owner") },
      ],
      owner: [
        { kind: "mine", path: pathFor("owner") },
        { kind: "foreign", path: pathFor("employee") },
      ],
      admin: [{ kind: "foreign", path: pathFor("other") }],
    });

    const vpnPickup = (holder: string) => `/api/vpn/devices/${id(`vpnDevice-${holder}`)}/pickup`;

    probes = {
      "probes.healthz": any("/healthz"),
      "probes.readyz": any("/readyz"),
      "ssh.create": {
        employee: [requestSsh("employee")],
        owner: [requestSsh("owner")],
        admin: [requestSsh("admin")],
      },
      "ssh.list": any(SSH_CERTIFICATES),
      "auth.providers": any("/api/auth/providers"),
      "auth.redeemLoginLink": any("/api/auth/login-link", async () => {
        const issued = await issueAdminLoginLink(db, {
          target: "routes.admin",
          clock,
        });
        return { token: issued.token };
      }),
      "auth.handler": any("/api/auth/get-session"),
      "me.get": any("/api/me"),
      "me.update": any("/api/me", { locale: "en" }),
      "me.sessions": any("/api/me/sessions"),
      "me.revokeSession": {
        employee: [{ kind: "any", path: "/api/me/sessions/matrix-employee/revoke" }],
        owner: [{ kind: "any", path: "/api/me/sessions/matrix-owner/revoke" }],
        admin: [{ kind: "any", path: "/api/me/sessions/matrix-admin/revoke" }],
      },
      "me.revokeOtherSessions": any("/api/me/sessions/revoke-others"),
      "me.signInMethods": any("/api/me/sign-in-methods"),
      "me.agentCredentials": any("/api/me/agent-credentials"),
      "me.createAgentCredential": any("/api/me/agent-credentials", {
        scopes: ["mcp:read"],
        ttlDays: 30,
      }),
      "me.revokeAgentCredential": {
        employee: [{ kind: "any", path: `/api/me/agent-credentials/${id("agentToken-employee")}` }],
        owner: [{ kind: "any", path: `/api/me/agent-credentials/${id("agentToken-owner")}` }],
        admin: [{ kind: "any", path: `/api/me/agent-credentials/${id("agentToken-admin")}` }],
      },
      "me.serviceIdentities": any("/api/me/service-identities"),
      "me.createServiceIdentity": {
        employee: [
          {
            kind: "any",
            path: "/api/me/service-identities",
            body: {
              login: "routes-svc-new-employee",
              fullName: "Routes New Employee Bot",
              purpose: "Route access probe",
            },
          },
        ],
        owner: [
          {
            kind: "any",
            path: "/api/me/service-identities",
            body: {
              login: "routes-svc-new-owner",
              fullName: "Routes New Owner Bot",
              purpose: "Route access probe",
            },
          },
        ],
        admin: [
          {
            kind: "any",
            path: "/api/me/service-identities",
            body: {
              login: "routes-svc-new-admin",
              fullName: "Routes New Admin Bot",
              purpose: "Route access probe",
            },
          },
        ],
      },
      "me.retireServiceIdentity": {
        employee: [
          {
            kind: "any",
            path: `/api/me/service-identities/${id("svc-employee")}/retire`,
            body: {},
          },
        ],
        owner: [
          { kind: "any", path: `/api/me/service-identities/${id("svc-owner")}/retire`, body: {} },
        ],
        admin: [
          { kind: "any", path: `/api/me/service-identities/${id("svc-admin")}/retire`, body: {} },
        ],
      },
      "me.connectSignInMethod": any("/api/me/sign-in-methods/github/connect"),
      "me.unlinkSignInMethod": {
        employee: [{ kind: "any", path: "/api/me/sign-in-methods/matrix-employee-retired" }],
        owner: [{ kind: "any", path: "/api/me/sign-in-methods/matrix-owner-retired" }],
        admin: [{ kind: "any", path: "/api/me/sign-in-methods/matrix-admin-retired" }],
      },
      "tasks.get": {
        employee: [{ kind: "mine", path: `/api/tasks/${id("taskEmp")}` }],
        owner: [{ kind: "foreign", path: `/api/tasks/${id("taskEmp")}` }],
        admin: [{ kind: "foreign", path: `/api/tasks/${id("taskEmp")}` }],
      },

      "catalog.list": any("/api/catalog"),
      "catalog.tags": any("/api/catalog/tags"),
      "catalog.applications": any("/api/catalog/applications"),
      "catalog.get": any(`/api/catalog/${id("entOwn")}`),
      "catalogBundles.list": any("/api/catalog/bundles"),
      "catalogBundles.get": any(`/api/catalog/bundles/${id("bundleSeen")}`),
      "adminBundles.list": any("/api/admin/bundles"),
      "adminBundles.get": any(`/api/admin/bundles/${id("bundleSeen")}`),
      "adminBundles.create": any("/api/admin/bundles", {
        code: "routes-created-bundle",
        name: "Routes created bundle",
        isRequestable: true,
        items: [{ entitlementId: Number(id("entForeign")) }],
      }),
      "adminBundles.update": any(`/api/admin/bundles/${id("bundleMut")}`, async () => ({
        name: "Routes renamed bundle",
        revision: await bundleRevision(),
      })),
      "adminBundles.retire": any(`/api/admin/bundles/${id("bundleMut")}/retire`, async () => ({
        revision: await bundleRevision(),
      })),
      "adminBundles.restore": any(`/api/admin/bundles/${id("bundleMut")}/restore`, async () => ({
        revision: await bundleRevision(),
      })),
      "adminBundles.delete": any(`/api/admin/bundles/${id("bundleDel")}`),
      "bundleRequests.create": any("/api/bundle-requests", {
        bundleId: Number(id("bundleReq")),
        justification: "Route access matrix",
        perpetual: true,
      }),
      "bundleGrants.mine": any("/api/bundle-grants/mine"),
      "bundleGrants.get": {
        employee: [
          { kind: "mine", path: `/api/bundle-grants/${id("bundleGrant-employee")}` },
          { kind: "foreign", path: `/api/bundle-grants/${id("bundleGrant-other")}` },
        ],
        owner: [
          { kind: "mine", path: `/api/bundle-grants/${id("bundleGrant-owner")}` },
          { kind: "foreign", path: `/api/bundle-grants/${id("bundleGrant-other")}` },
        ],
        admin: [{ kind: "foreign", path: `/api/bundle-grants/${id("bundleGrant-other")}` }],
      },
      "bundleGrants.extend": {
        employee: [
          {
            kind: "mine",
            path: `/api/bundle-grants/${id("bundleGrantTerm-employee")}/extend`,
            body: {
              requestedUntil: new Date(now.getTime() + 60 * DAY_MS).toISOString(),
              justification: "Project continues",
            },
          },
        ],
        owner: [
          {
            kind: "foreign",
            path: `/api/bundle-grants/${id("bundleGrantTerm-employee")}/extend`,
            body: { requestedUntil: new Date(now.getTime() + 60 * DAY_MS).toISOString() },
          },
        ],
        admin: [
          {
            kind: "foreign",
            path: `/api/bundle-grants/${id("bundleGrantTerm-employee")}/extend`,
            body: { requestedUntil: new Date(now.getTime() + 60 * DAY_MS).toISOString() },
          },
        ],
      },
      "bundleGrants.revoke": {
        employee: [
          {
            kind: "foreign",
            path: `/api/bundle-grants/${id("bundleGrant-other")}/revoke`,
            body: { comment: "Not needed" },
          },
          {
            kind: "mine",
            path: `/api/bundle-grants/${id("bundleGrant-employee")}/revoke`,
            body: { giveUp: true },
          },
        ],
        owner: [
          {
            kind: "foreign",
            path: `/api/bundle-grants/${id("bundleGrant-other")}/revoke`,
            body: { comment: "Not needed" },
          },
          {
            kind: "mine",
            path: `/api/bundle-grants/${id("bundleGrant-owner")}/revoke`,
            body: { giveUp: true },
          },
        ],
        admin: [
          {
            kind: "foreign",
            path: `/api/bundle-grants/${id("bundleGrant-other")}/revoke`,
            body: { comment: "Not needed" },
          },
        ],
      },
      "entitlements.holders": {
        employee: [{ kind: "foreign", path: `/api/entitlements/${id("entOwn")}/holders` }],
        owner: [
          { kind: "mine", path: `/api/entitlements/${id("entOwn")}/holders` },
          { kind: "foreign", path: `/api/entitlements/${id("entForeign")}/holders` },
        ],
        admin: [{ kind: "foreign", path: `/api/entitlements/${id("entForeign")}/holders` }],
      },
      "adminCatalog.list": any("/api/admin/catalog"),
      "adminCatalog.tags": any("/api/admin/catalog/tags"),
      "adminEntitlements.get": {
        employee: [{ kind: "foreign", path: `/api/admin/entitlements/${id("entOwn")}` }],
        owner: [
          { kind: "mine", path: `/api/admin/entitlements/${id("entOwn")}` },
          { kind: "foreign", path: `/api/admin/entitlements/${id("entForeign")}` },
        ],
        admin: [{ kind: "foreign", path: `/api/admin/entitlements/${id("entForeign")}` }],
      },
      "adminEntitlements.create": any("/api/admin/entitlements", {
        system: "keycloak",
        code: "routes-created",
        name: "Routes Created",
        externalRef: { object: "/routes-created" },
        approvalClass: "standard",
        termPolicy: "class",
        isRequestable: true,
        reconcileMode: "observe",
      }),
      "adminEntitlements.update": any(`/api/admin/entitlements/${id("entMut")}`, async () => ({
        name: "Routes Renamed",
        revision: await entitlementRevision(),
      })),
      "adminEntitlements.retire": any(
        `/api/admin/entitlements/${id("entMut")}/retire`,
        async () => ({ revision: await entitlementRevision() }),
      ),
      "adminEntitlements.restore": any(
        `/api/admin/entitlements/${id("entMut")}/restore`,
        async () => ({ revision: await entitlementRevision() }),
      ),
      "adminEntitlements.delete": any(`/api/admin/entitlements/${id("entDel")}`),
      "adminEntitlements.apply": any(`/api/admin/entitlements/${id("entMut")}/apply`),
      "adminEntitlements.setCovers": any(`/api/admin/entitlements/${id("entMut")}/covers`, {
        entitlementIds: [],
      }),
      "adminEntitlements.setApplication": any(
        `/api/admin/entitlements/${id("entMut")}/application`,
        { applicationId: null },
      ),
      "applications.list": any("/api/admin/applications"),
      "applications.match": any("/api/admin/applications/match?name=routes&path=/routes"),
      "applications.create": any("/api/admin/applications", {
        slug: "routes-created",
        name: "Routes Created",
      }),
      "applications.get": any(`/api/admin/applications/${id("routes-kept")}`),
      "applications.update": any(`/api/admin/applications/${id("routes-kept")}`, {
        name: "Routes Renamed",
      }),
      "applications.assign": any("/api/admin/applications/assign", {
        entitlementIds: [Number(id("entMut"))],
        applicationId: null,
      }),
      "applications.delete": any(`/api/admin/applications/${id("routes-deleted")}`),
      "adminEntitlements.setOwners": any(`/api/admin/entitlements/${id("entMut")}/owners`, {
        personIds: [Number(id("other"))],
      }),
      "adminSystems.setOwners": any("/api/admin/systems/gitlab/owners", {
        personIds: [Number(id("other"))],
      }),
      "systems.list": any("/api/systems"),
      "systems.icon": any("/api/systems/keycloak/icon"),
      "systems.sshCa": any("/api/systems/ssh-lab/ssh-ca"),

      "requests.create": any("/api/requests", {
        justification: "Route access matrix",
        items: [{ entitlementId: Number(id("entReq")), perpetual: true }],
      }),
      "requests.list": {
        employee: [
          { kind: "mine", path: "/api/requests?scope=mine" },
          { kind: "foreign", path: "/api/requests?scope=all" },
        ],
        owner: [
          { kind: "mine", path: "/api/requests?scope=mine" },
          { kind: "foreign", path: "/api/requests?scope=all" },
        ],
        admin: [{ kind: "foreign", path: "/api/requests?scope=all" }],
      },
      "requests.get": {
        employee: [
          { kind: "mine", path: `/api/requests/${id("reqEmp")}` },
          { kind: "foreign", path: `/api/requests/${id("reqOther")}` },
        ],
        owner: [
          { kind: "mine", path: `/api/requests/${id("reqOther")}` },
          { kind: "foreign", path: `/api/requests/${id("reqForeign")}` },
        ],
        admin: [{ kind: "foreign", path: `/api/requests/${id("reqForeign")}` }],
      },
      "requests.cancel": {
        employee: [{ kind: "mine", path: `/api/requests/${id("reqEmpCancel")}/cancel`, body: {} }],
        owner: [{ kind: "foreign", path: `/api/requests/${id("reqEmp")}/cancel`, body: {} }],
        admin: [{ kind: "foreign", path: `/api/requests/${id("reqEmp")}/cancel`, body: {} }],
      },
      "requests.archive": {
        employee: [
          {
            kind: "mine",
            path: `/api/requests/${id("reqEmpArchive")}/archive`,
            body: { comment: "Done" },
          },
        ],
        owner: [
          {
            kind: "foreign",
            path: `/api/requests/${id("reqEmpArchive")}/archive`,
            body: { comment: "Done" },
          },
        ],
        admin: [
          {
            kind: "foreign",
            path: `/api/requests/${id("reqAdminArchive")}/archive`,
            body: { comment: "Done" },
          },
        ],
      },
      "requests.offboardingRetry": any(`/api/requests/${id("reqLeft")}/offboarding/retry`),
      "requestItems.cancel": {
        employee: [
          { kind: "mine", path: `/api/request-items/${id("itemEmpItemCancel")}/cancel`, body: {} },
        ],
        owner: [{ kind: "foreign", path: `/api/request-items/${id("itemEmp")}/cancel`, body: {} }],
        admin: [{ kind: "foreign", path: `/api/request-items/${id("itemEmp")}/cancel`, body: {} }],
      },
      "approvals.list": any("/api/approvals"),
      "approvals.decided": any("/api/approvals/decided"),
      "requestItems.decision": {
        employee: [
          {
            kind: "foreign",
            path: `/api/request-items/${id("itemOtherForeign")}/decision`,
            body: { decision: "approved" },
          },
        ],
        owner: [
          {
            kind: "foreign",
            path: `/api/request-items/${id("itemOtherForeign")}/decision`,
            body: { decision: "approved" },
          },
          {
            kind: "mine",
            path: `/api/request-items/${id("itemOtherOwn")}/decision`,
            body: { decision: "approved" },
          },
        ],
        admin: [
          {
            kind: "foreign",
            path: `/api/request-items/${id("itemOtherForeign")}/decision`,
            body: { decision: "approved" },
          },
        ],
      },
      "recertificationTasks.list": any("/api/recertification/tasks"),
      "recertificationItems.decide": {
        employee: [
          {
            kind: "foreign",
            path: `/api/recertification/items/${id("recertItemForeign")}/decide`,
            body: { action: "confirm" },
          },
        ],
        owner: [
          {
            kind: "foreign",
            path: `/api/recertification/items/${id("recertItemForeign")}/decide`,
            body: { action: "confirm" },
          },
          {
            kind: "mine",
            path: `/api/recertification/items/${id("recertItemOwn")}/decide`,
            body: { action: "confirm" },
          },
        ],
        admin: [
          {
            kind: "foreign",
            path: `/api/recertification/items/${id("recertItemAdmin")}/decide`,
            body: { action: "confirm" },
          },
        ],
      },
      "recertificationCampaigns.list": any("/api/recertification/campaigns"),
      "recertificationCampaigns.create": any("/api/recertification/campaigns", {
        title: "Routes probe",
        scope: { kind: "system", systemId: Number(await systemId("gitlab")) },
      }),
      "recertificationCampaigns.cancel": any(
        `/api/recertification/campaigns/${id("recertCancel")}/cancel`,
      ),

      "grants.mine": any("/api/grants/mine"),
      "grants.revoke": {
        employee: [
          {
            kind: "foreign",
            path: `/api/grants/${id("grantOtherForeign")}/revoke`,
            body: { comment: "Not needed" },
          },
          { kind: "mine", path: `/api/grants/${id("grantEmp")}/revoke`, body: { giveUp: true } },
        ],
        owner: [
          {
            kind: "foreign",
            path: `/api/grants/${id("grantOtherForeign")}/revoke`,
            body: { comment: "Not needed" },
          },
          {
            kind: "mine",
            path: `/api/grants/${id("grantOtherOwn")}/revoke`,
            body: { comment: "Not needed" },
          },
        ],
        admin: [
          {
            kind: "foreign",
            path: `/api/grants/${id("grantOtherForeign")}/revoke`,
            body: { comment: "Not needed" },
          },
        ],
      },
      "grants.changeLevel": {
        employee: [
          {
            kind: "foreign",
            path: `/api/grants/${id("grantLevelForeign")}/level`,
            body: { level: "reporter", justification: "Adjust access" },
          },
          {
            kind: "mine",
            path: `/api/grants/${id("grantLevelHolder")}/level`,
            body: { level: "reporter", justification: "Adjust access" },
          },
        ],
        owner: [
          {
            kind: "foreign",
            path: `/api/grants/${id("grantLevelForeign")}/level`,
            body: { level: "reporter", justification: "Adjust access" },
          },
          {
            kind: "mine",
            path: `/api/grants/${id("grantLevelOwned")}/level`,
            body: { level: "reporter", justification: "Adjust access" },
          },
        ],
        admin: [
          {
            kind: "foreign",
            path: `/api/grants/${id("grantLevelForeign")}/level`,
            body: { level: "reporter", justification: "Adjust access" },
          },
        ],
      },
      "grants.extend": {
        employee: [
          {
            kind: "mine",
            path: `/api/grants/${id("grantEmpTerm")}/extend`,
            body: {
              requestedUntil: new Date(now.getTime() + 60 * DAY_MS).toISOString(),
              justification: "Project continues",
            },
          },
        ],
        owner: [
          {
            kind: "foreign",
            path: `/api/grants/${id("grantEmpTerm")}/extend`,
            body: { requestedUntil: new Date(now.getTime() + 60 * DAY_MS).toISOString() },
          },
        ],
        admin: [
          {
            kind: "foreign",
            path: `/api/grants/${id("grantEmpTerm")}/extend`,
            body: { requestedUntil: new Date(now.getTime() + 60 * DAY_MS).toISOString() },
          },
        ],
      },
      "grants.retry": any(`/api/grants/${id("grantRetry")}/retry`),
      "grants.close": any(`/api/grants/${id("grantClose")}/close`),
      "vpn.sendProfile": vpnHolderOrAdmin(
        (holder) => `/api/grants/${id(`vpnGrant-${holder}`)}/vpn-profile`,
      ),
      "vpn.pickupProfile": {
        employee: [
          { kind: "foreign", path: vpnPickup("other") },
          { kind: "mine", path: vpnPickup("employee") },
        ],
        owner: [
          { kind: "foreign", path: vpnPickup("other") },
          { kind: "mine", path: vpnPickup("owner") },
        ],
        admin: [
          { kind: "foreign", path: vpnPickup("other") },
          { kind: "mine", path: vpnPickup("admin") },
        ],
      },
      "vpn.grantDevices": vpnHolderOrAdmin(
        (holder) => `/api/grants/${id(`vpnGrant-${holder}`)}/devices`,
      ),
      "vpn.personDevices": any(`/api/people/${id("employee")}/vpn-devices`),
      "vpn.revokeDevice": vpnHolderOrAdmin(
        (holder) => `/api/vpn/devices/${id(`vpnDevice-${holder}`)}`,
      ),
      "databasePassword.order": Object.fromEntries(
        ROLES.map((role) => [
          role,
          [
            {
              kind: "foreign",
              path: `/api/grants/${id("password-order-grant-other")}/database-password`,
              body: { recipientKey: Buffer.alloc(1216, 4).toString("base64url") },
            },
            {
              kind: "mine",
              path: `/api/grants/${id(`password-order-grant-${role}`)}/database-password`,
              body: { recipientKey: Buffer.alloc(1216, 4).toString("base64url") },
            },
          ],
        ]),
      ) as ProbeSet,
      "databasePassword.pickup": Object.fromEntries(
        ROLES.map((role) => [
          role,
          [
            {
              kind: "foreign",
              path: `/api/database-passwords/${id("password-pickup-other")}/pickup`,
            },
            {
              kind: "mine",
              path: `/api/database-passwords/${id(`password-pickup-${role}`)}/pickup`,
            },
          ],
        ]),
      ) as ProbeSet,
      "serviceCredentials.issue": {
        employee: [
          {
            kind: "foreign",
            path: `/api/grants/${id("svcCredGrant-other")}/credential`,
            body: { recipientKey: Buffer.alloc(1216, 4).toString("base64url") },
          },
          {
            kind: "mine",
            path: `/api/grants/${id("svcCredGrant-employee")}/credential`,
            body: { recipientKey: Buffer.alloc(1216, 4).toString("base64url") },
          },
        ],
        owner: [
          {
            kind: "foreign",
            path: `/api/grants/${id("svcCredGrant-other")}/credential`,
            body: { recipientKey: Buffer.alloc(1216, 4).toString("base64url") },
          },
          {
            kind: "mine",
            path: `/api/grants/${id("svcCredGrant-owner")}/credential`,
            body: { recipientKey: Buffer.alloc(1216, 4).toString("base64url") },
          },
        ],
        admin: [
          {
            kind: "foreign",
            path: `/api/grants/${id("svcCredGrant-other")}/credential`,
            body: { recipientKey: Buffer.alloc(1216, 4).toString("base64url") },
          },
          {
            kind: "mine",
            path: `/api/grants/${id("svcCredGrant-admin")}/credential`,
            body: { recipientKey: Buffer.alloc(1216, 4).toString("base64url") },
          },
        ],
      },
      "serviceCredentials.pickup": {
        employee: [
          { kind: "foreign", path: `/api/service-credentials/${id("svcCredRow-other")}/pickup` },
          { kind: "mine", path: `/api/service-credentials/${id("svcCredRow-employee")}/pickup` },
        ],
        owner: [
          { kind: "foreign", path: `/api/service-credentials/${id("svcCredRow-other")}/pickup` },
          { kind: "mine", path: `/api/service-credentials/${id("svcCredRow-owner")}/pickup` },
        ],
        admin: [
          { kind: "foreign", path: `/api/service-credentials/${id("svcCredRow-other")}/pickup` },
          { kind: "mine", path: `/api/service-credentials/${id("svcCredRow-admin")}/pickup` },
        ],
      },
      "serviceCredentials.list": vpnHolderOrAdmin(
        (holder) => `/api/grants/${id(`svcCredGrant-${holder}`)}/credentials`,
      ),

      "people.list": any("/api/people"),
      "people.duplicates": any("/api/people/duplicates"),
      "adminPeople.update": any(`/api/admin/people/${id("other")}`, { team: "Platform" }),
      "people.get": any(`/api/people/${id("other")}`),
      "people.reactivate": any(`/api/people/${id("other")}/reactivate`),
      "people.mergePreview": any(
        `/api/people/${id("mergeTarget")}/merge-preview?sourceId=${id("mergeSource")}`,
      ),
      "people.signInMethods": any(`/api/people/${id("other")}/sign-in-methods`),
      "people.unlinkSignInMethod": any(
        `/api/people/${id("other")}/sign-in-methods/aa-other-retired`,
      ),
      "people.merge": any(`/api/people/${id("mergeTarget")}/merge`, {
        sourceId: Number(id("mergeSource")),
      }),
      "onboarding.create": any("/api/onboarding", {
        login: "routes.hire",
        fullName: "Routes Hire",
        email: "routes.hire@example.com",
        kind: "employee",
        justification: "New hire",
        items: [{ entitlementId: Number(id("entReq")), perpetual: true }],
      }),
      "onboarding.check": any("/api/onboarding/check?login=routes.free&email=free@example.com"),
      "onboarding.retryAccount": any(`/api/onboarding/${id("reqOnboarding")}/retry-account`),
      "people.resendInvite": any(`/api/people/${id("other")}/resend-invite`),
      "people.offboard": any(`/api/people/${id("leaver")}/offboard`, {
        justification: "Contract ended",
      }),
      "people.offboardApprove": any(`/api/people/${id("planApprove")}/offboard/approve`, {
        planId: Number(id("planApproveId")),
        effectiveAt: null,
        ownershipTransfer: null,
      }),
      "people.offboardReject": any(`/api/people/${id("planReject")}/offboard/reject`, {}),
      "people.offboardCancel": any(`/api/people/${id("planCancel")}/offboard/cancel`, {}),
      "people.offboardReschedule": any(`/api/people/${id("planReschedule")}/offboard/reschedule`, {
        effectiveAt: "2027-03-01T09:00:00.000Z",
      }),
      "people.offboardRetry": any(`/api/people/${id("left")}/offboard/retry`),

      "adminAgentCredentials.list": any("/api/admin/agent-credentials"),
      "adminAgentCredentials.revoke": any(
        `/api/admin/agent-credentials/${id("agentTokenAdminRevoke")}`,
      ),
      "adminServiceIdentities.list": any("/api/admin/service-identities"),
      "adminServiceIdentities.setOwner": any(
        `/api/admin/service-identities/${id("svcAdminOwner")}/owner`,
        { ownerId: Number(id("owner")) },
      ),
      "adminServiceIdentities.retire": any(
        `/api/admin/service-identities/${id("svcAdminRetire")}/retire`,
        {},
      ),
      "adminUsers.list": any("/api/admin/users"),
      "adminUsers.sessions": any("/api/admin/users/au-target/sessions"),
      "adminUsers.grantAdmin": any("/api/admin/users/au-target/grant-admin"),
      "adminUsers.revokeAdmin": any("/api/admin/users/au-admin3/revoke-admin"),
      "adminUsers.ban": any("/api/admin/users/au-banTarget/ban", { reason: "Suspended" }),
      "adminUsers.unban": any("/api/admin/users/au-banned/unban", {}),
      "adminUsers.revokeSessions": any("/api/admin/users/au-target/sessions/revoke"),

      "adminSystems.list": any("/api/admin/systems"),
      "adminSystems.refresh": any("/api/admin/systems/keycloak/refresh"),
      "adminSystems.check": any("/api/admin/systems/keycloak/check"),
      "adminSystems.objects": any("/api/admin/systems/keycloak/objects?kind=group"),

      "governance.list": any("/api/admin/governance"),
      "governance.approve": any(`/api/admin/governance/${id("governance-approve")}/approve`, {}),
      "governance.reject": any(`/api/admin/governance/${id("governance-reject")}/reject`, {}),
      "governance.cancel": any(`/api/admin/governance/${id("governance-cancel")}/cancel`, {}),

      "adminPanelSystems.list": any("/api/admin/panel-systems"),
      "adminPanelSystems.create": any("/api/admin/panel-systems", {
        code: "routes-panel-new",
        name: "Routes panel new",
        type: "gitlab",
        connection: { baseUrl: "https://gitlab.example.com" },
        secretRefs: { tokenEnv: "routes-panel-new.token" },
        reconcileCeiling: "observe",
      }),
      "adminPanelSystems.get": any(`/api/admin/panel-systems/${id("panel")}`),
      "adminPanelSystems.update": any(`/api/admin/panel-systems/${id("panel")}`, async () => ({
        name: "Routes panel renamed",
        revision: await panelRevision(),
      })),
      "adminPanelSystems.check": any(`/api/admin/panel-systems/${id("panel")}/check`),
      "adminPanelSystems.enable": any(`/api/admin/panel-systems/${id("panel")}/enable`),
      "adminPanelSystems.disable": any(`/api/admin/panel-systems/${id("panel")}/disable`),

      "peopleImport.preview": any("/api/admin/people/import/preview?system=keycloak"),
      "peopleImport.apply": any("/api/admin/people/import/apply", {
        system: "keycloak",
        externalIds: ["routes-missing"],
      }),
      "import.groupsPreview": any("/api/admin/catalog/import/preview?system=keycloak"),
      "import.groupsApply": any("/api/admin/catalog/import/apply", {
        system: "keycloak",
        paths: ["/routes-imported"],
      }),
      "import.membersPreview": any(
        `/api/admin/catalog/import/members/preview?entitlement=${id("entOwn")}`,
      ),
      "import.membersApply": any("/api/admin/catalog/import/members/apply", {
        entitlementIds: [Number(id("entOwn"))],
      }),

      "drift.list": any("/api/drift"),
      "reconcile.runs": any("/api/reconcile/runs"),
      "reconcile.summary": any("/api/reconcile/summary"),
      "drift.accept": any(`/api/drift/${id("driftAccept")}/accept`),
      "drift.enforce": any(`/api/drift/${id("driftEnforce")}/enforce`),
      "drift.enforceAccount": any(`/api/drift/accounts/${id("accDrifter")}/enforce`),
      "drift.removeAccountAccess": any(
        `/api/drift/accounts/${id("accDisabledUnlinked")}/remove-all-access`,
      ),
      "externalAccounts.link": any(`/api/external-accounts/${id("accUnlinked")}/link`, {
        personId: Number(id("linkable")),
      }),

      "adminExternalAccounts.lookup": any(
        "/api/admin/external-accounts?system=gitlab&login=routes.accManual",
      ),
      "adminExternalAccounts.link": any(`/api/admin/external-accounts/${id("accManual")}/link`, {
        personId: Number(id("manualLinkTarget")),
      }),
      "adminExternalAccounts.unlink": any(
        `/api/admin/external-accounts/${id("accManual")}/link?personId=${id("manualLinkTarget")}`,
      ),

      "settings.effective": any("/api/settings/effective"),
      "adminSettings.get": any("/api/admin/settings"),
      "adminSettings.update": any("/api/admin/settings", async () => {
        return {
          settings: { autoCancelDays: 21 },
          revision: (await getSettingsState(db)).revision,
        };
      }),

      "hierarchy.get": any("/api/admin/hierarchy"),
      "hierarchy.update": any("/api/admin/hierarchy", async () => {
        const row = await db
          .selectFrom("setting")
          .select("revision")
          .where("key", "=", "hierarchy")
          .executeTakeFirst();
        return {
          systems: { keycloak: { patterns: ["{app}-{role}"] } },
          revision: row?.revision ?? 1,
        };
      }),
      "hierarchy.preview": any("/api/admin/hierarchy/preview", {
        systems: { keycloak: { patterns: ["{app}-{role}"] } },
      }),

      "setup.get": any("/api/admin/setup"),
      "setup.complete": any("/api/admin/setup/complete"),

      "audit.list": any("/api/audit"),
      "metrics.report": any("/api/metrics/report"),
    };
  }, 120_000);

  afterAll(async () => {
    await app?.stop().catch(() => {});
    await boss?.stop().catch(() => {});
    await testDb?.stop();
  });

  async function call(route: RouteKey, role: Role, probe: Probe): Promise<Response> {
    const { method } = ROUTES[route];
    const body = typeof probe.body === "function" ? await probe.body() : probe.body;
    const hasBody = method === "POST" || method === "PUT" || method === "PATCH";
    return app.handle(
      new Request(`http://localhost${probe.path}`, {
        method: method === "*" ? "GET" : method,
        headers: {
          cookie: cookies[role],
          ...(hasBody ? { "content-type": "application/json" } : {}),
        },
        ...(hasBody ? { body: JSON.stringify(body ?? {}) } : {}),
      }),
    );
  }

  it("runs the api with empty connector secrets", async () => {
    expect(Object.keys(config.secrets.connectors)).toEqual([]);

    const body = {
      system: "kubernetes",
      code: "routes-kubernetes",
      name: "Routes Kubernetes",
      approvalClass: "standard",
      termPolicy: "class",
      isRequestable: false,
      reconcileMode: "observe",
    };
    const create = (object: string) =>
      call("adminEntitlements.create", "admin", {
        kind: "any",
        path: "/api/admin/entitlements",
        body: { ...body, externalRef: { object, level: "view", maxLevel: "edit" } },
      });

    expect((await create("ns:team-a")).status).toBe(201);
    const denied = await create("ns:team-b");
    expect(denied.status).toBe(422);
    expect(errorEnvelopeSchema.parse(await denied.json())).toMatchObject({
      code: "validation",
      details: { issues: [{ path: "externalRef.object" }] },
    });
  });

  it("closes a password pickup when the API switches to IAM before the worker", async () => {
    const iamConfig = loadConfig(TEST_ENV, {
      profile: "api",
      yaml: TEST_YAML.replace(
        "clusterId: clusterpickup, method: password",
        "clusterId: clusterpickup, method: iam",
      ),
      warn: () => {},
    });
    const iamApp = createApp({
      config: iamConfig,
      db,
      clock,
      auth: createApiAuth({ config: iamConfig, db, clock }),
      boss,
    });
    const orderId = ids["password-pickup-admin2"] ?? "missing";
    const claim = (api: ApiApp) =>
      api.handle(
        new Request(`http://localhost/api/database-passwords/${orderId}/pickup`, {
          method: "POST",
          headers: { cookie: cookies.admin2 },
        }),
      );

    expect((await claim(iamApp)).status).toBe(404);
    const order = await db
      .selectFrom("database_password_order")
      .select(["closed_at", "delivered_at"])
      .where("id", "=", orderId)
      .executeTakeFirstOrThrow();
    expect(order).toEqual({ closed_at: clock.now(), delivered_at: null });
    const pickup = await db
      .selectFrom("database_password_pickup")
      .select("order_id")
      .where("order_id", "=", orderId)
      .executeTakeFirst();
    expect(pickup).toBeUndefined();
    expect((await claim(app)).status).toBe(404);
  });

  it("refuses SSH issuance for a foreign grant even when the caller is an admin", async () => {
    for (const role of ["employee", "admin"] as const) {
      const response = await app.handle(
        new Request(`http://localhost${SSH_CERTIFICATES}`, {
          method: "POST",
          headers: { cookie: cookies[role], "content-type": "application/json" },
          body: JSON.stringify({
            system: "ssh-lab",
            publicKey: SSH_PUBLIC_KEY,
            grantIds: [Number(ids[`ssh-${role}`]), Number(ids["ssh-owner"])],
          }),
        }),
      );
      expect(response.status).toBe(403);
      expect(errorEnvelopeSchema.parse(await response.json())).toMatchObject({
        code: "forbidden",
        details: { reason: "holder_only" },
      });
    }
    const queued = await db
      .selectFrom("outbox_task")
      .select("id")
      .where("operation", "=", "issue_ssh_certificate")
      .where("status", "=", "queued")
      .execute();
    expect(queued).toEqual([]);
  });

  it("limits SSH history to the signed-in holder and reserves explicit filters for admin", async () => {
    const { id: systemId } = await db
      .selectFrom("target_system")
      .select("id")
      .where("code", "=", "ssh-lab")
      .executeTakeFirstOrThrow();
    const now = clock.now();
    for (const [role, serial] of [
      ["employee", "9007199254740993"],
      ["owner", "9007199254740994"],
    ] as const) {
      const personId = ids[role] ?? "";
      const { id: taskId } = await db
        .insertInto("outbox_task")
        .values({
          operation: "issue_ssh_certificate",
          person_id: personId,
          requested_by: personId,
          system_id: systemId,
          idempotency_key: `routes-ssh-history-${serial}`,
          status: "done",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await db
        .insertInto("ssh_certificate")
        .values({
          serial,
          task_id: taskId,
          system_id: systemId,
          person_id: personId,
          key_type: "ssh-ed25519",
          key_fingerprint: "SHA256:user-key",
          ca_fingerprint: "SHA256:ca-key",
          public_key: SSH_PUBLIC_KEY,
          principals: ["lab.deploy"],
          key_id: `dopusk:routes.${role}:${serial}`,
          valid_after: now,
          valid_before: new Date(now.getTime() + 3_600_000),
          certificate: "example certificate",
          issued_at: now,
        })
        .execute();
    }

    const own = await callDirect("GET", SSH_CERTIFICATES, "employee");
    expect(own.status).toBe(200);
    expect(
      sshCertificateListResponseSchema.parse(await own.json()).items.map((item) => item.serial),
    ).toEqual(["9007199254740993"]);
    const adminOwn = await callDirect("GET", SSH_CERTIFICATES, "admin");
    expect(adminOwn.status).toBe(200);
    expect(sshCertificateListResponseSchema.parse(await adminOwn.json()).items).toEqual([]);
    for (const filter of [`person=${ids.owner}`, "system=ssh-lab", "serial=9007199254740994"]) {
      const forbidden = await callDirect("GET", `${SSH_CERTIFICATES}?${filter}`, "employee");
      expect(forbidden.status).toBe(403);
      expect(errorEnvelopeSchema.parse(await forbidden.json()).details?.reason).toBe(
        "admin_required",
      );
    }

    const lookup = await callDirect(
      "GET",
      `${SSH_CERTIFICATES}?person=${ids.owner}&system=ssh-lab&serial=9007199254740994`,
      "admin",
    );
    expect(lookup.status).toBe(200);
    expect(
      sshCertificateListResponseSchema.parse(await lookup.json()).items.map((item) => item.serial),
    ).toEqual(["9007199254740994"]);

    const first = await callDirect("GET", `${SSH_CERTIFICATES}?system=ssh-lab&limit=1`, "admin");
    const page = sshCertificateListResponseSchema.parse(await first.json());
    expect(page.nextCursor).toBe("9007199254740994");
    const second = await callDirect(
      "GET",
      `${SSH_CERTIFICATES}?system=ssh-lab&limit=1&cursor=${page.nextCursor}`,
      "admin",
    );
    expect(sshCertificateListResponseSchema.parse(await second.json())).toMatchObject({
      items: [{ serial: "9007199254740993" }],
      nextCursor: null,
    });
  });

  it("documents every contract route in docs/API.md with the caller the contract enforces", () => {
    const docRoutes = parseApiMarkdownRoutes(API_DOC);
    const docByKey = new Map(docRoutes.map((r) => [`${r.method} ${r.path}`, r.caller]));
    const contractKeys = new Set(Object.values(ROUTES).map((r) => `${r.method} ${r.path}`));
    expect([...docByKey.keys()].filter((key) => !contractKeys.has(key))).toEqual([]);

    const mismatches: string[] = [];
    for (const [routeKey, route] of Object.entries(ROUTES)) {
      const caller = docByKey.get(`${route.method} ${route.path}`);
      if (caller === undefined) {
        mismatches.push(`${routeKey}: not documented in docs/API.md`);
        continue;
      }
      const access = CALLER_ACCESS[caller];
      if (access === undefined) {
        mismatches.push(`${routeKey}: unknown caller "${caller}"`);
      } else if (access !== route.access) {
        mismatches.push(`${routeKey}: docs say ${access}, contract says ${route.access}`);
      }
    }
    expect(mismatches).toEqual([]);
  });

  it("allows all signed-in callers to list public tags and only admins to list admin tags", async () => {
    for (const [path, statuses] of [
      ["/api/catalog/tags", [401, 200, 200, 200]],
      ["/api/admin/catalog/tags", [401, 403, 403, 200]],
    ] as const) {
      const actual = await Promise.all(
        [undefined, ...ROLES].map((role) =>
          app
            .handle(
              new Request(`http://localhost${path}`, {
                headers: role === undefined ? {} : { cookie: cookies[role] },
              }),
            )
            .then((response) => response.status),
        ),
      );
      expect(actual).toEqual([...statuses]);
    }
  });

  it("scopes the owner's catalog and approval queue to the owner's own resources", async () => {
    const own = Number(ids.entOwn);

    const catalog = adminCatalogListResponseSchema.parse(
      await (
        await call("adminCatalog.list", "owner", { kind: "any", path: "/api/admin/catalog" })
      ).json(),
    );
    expect(catalog.items.map((item) => item.id)).toEqual([own]);

    const queue = approvalsListResponseSchema.parse(
      await (await call("approvals.list", "owner", { kind: "any", path: "/api/approvals" })).json(),
    );
    expect(queue.items.length).toBeGreaterThan(0);
    expect(queue.items.every((item) => item.entitlement.id === own)).toBe(true);
    expect(queue.noApprover).toBeUndefined();
  });

  it("denies a browser VPN profile order from an admin who does not hold the grant", async () => {
    const response = await call("vpn.sendProfile", "admin", {
      kind: "foreign",
      path: `/api/grants/${ids["vpnGrant-other"]}/vpn-profile`,
      body: {
        delivery: "download",
        deviceName: "Browser device",
        devicePublicKey: Buffer.alloc(32, 5).toString("base64"),
        recipientKey: Buffer.alloc(1216, 5).toString("base64url"),
      },
    });
    expect(response.status).toBe(403);
    expect(errorEnvelopeSchema.parse(await response.json())).toMatchObject({
      code: "forbidden",
      details: { reason: "vpn_download_holder_only" },
    });
  });

  it("serves every route under employee, owner and admin exactly as docs/API.md allows", async () => {
    await db
      .insertInto("entitlement_owner")
      .values([
        { entitlement_id: ids.entLevelOwned ?? "", person_id: ids.owner ?? "" },
        { entitlement_id: ids.entVpn ?? "", person_id: ids.owner ?? "" },
      ])
      .execute();
    const failures: string[] = [];
    for (const route of Object.keys(ROUTES) as RouteKey[]) {
      if (route === "people.reactivate") {
        await db
          .updateTable("person")
          .set({ status: "disabled", disabled_at: clock.now() })
          .where("id", "=", ids.other ?? "")
          .execute();
      }
      const set = probes[route];
      for (const role of ROLES) {
        if (set[role].length === 0) {
          failures.push(`${route} as ${role}: no probe`);
        }
        for (const probe of set[role]) {
          const expected = expectedOutcome(ROUTES[route].access, role, probe.kind);
          const res = await call(route, role, probe);
          const label = `${route} as ${role} (${probe.kind} ${probe.path})`;
          if (expected === "deny") {
            const envelope = errorEnvelopeSchema.safeParse(await res.json().catch(() => null));
            const [status, code] =
              route === "vpn.pickupProfile" ||
              route === "databasePassword.order" ||
              route === "databasePassword.pickup" ||
              route === "serviceCredentials.issue" ||
              route === "serviceCredentials.pickup" ||
              route === "serviceCredentials.list"
                ? [404, "not_found"]
                : [403, "forbidden"];
            if (res.status !== status || envelope.data?.code !== code) {
              failures.push(`${label}: expected ${status} ${code}, got ${res.status}`);
            }
          } else if (res.status >= 300 && res.status !== 304) {
            failures.push(`${label}: expected success, got ${res.status} ${await res.text()}`);
          } else if (
            route === "databasePassword.pickup" &&
            res.headers.get("cache-control") !== "no-store"
          ) {
            failures.push(`${label}: expected Cache-Control: no-store`);
          }
        }
      }
    }
    expect(failures).toEqual([]);
  }, 120_000);

  describe("admin routes check the role before the request is validated", () => {
    const adminRoutes = (Object.keys(ROUTES) as RouteKey[]).filter(
      (route) => ROUTES[route].access === "admin",
    );
    const paths = generateOpenApiDocument().paths;
    const emptyPayload = "";
    const malformedPayload = "{";
    const invalidPayload = JSON.stringify(["invalid"]);

    const rawCall = (
      route: RouteKey,
      role: Role,
      payload?: string,
      method: string = ROUTES[route].method,
    ): Promise<Response> => {
      const path = probes[route].admin[0]?.path.split("?")[0] ?? "";
      return app.handle(
        new Request(`http://localhost${path}`, {
          method,
          headers: {
            cookie: cookies[role],
            ...(payload === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(payload === undefined ? {} : { body: payload }),
        }),
      );
    };

    const bodyRoutes = adminRoutes.filter((route) => {
      const { method, path } = ROUTES[route];
      if (method === "*") return false;
      const pathItem = paths[path.replace(/:([^/]+)/g, "{$1}")];
      const operation = pathItem?.[method.toLowerCase() as Lowercase<typeof method>];
      return operation?.requestBody !== undefined;
    });

    it("answers 403 admin_required to a caller without the role for any body or query", async () => {
      const failures: string[] = [];
      for (const route of adminRoutes) {
        const calls: Array<[payload: string | undefined, method: string]> =
          ROUTES[route].method === "GET"
            ? [
                [undefined, "GET"],
                [undefined, "HEAD"],
              ]
            : [emptyPayload, malformedPayload, invalidPayload].map((payload) => [
                payload,
                ROUTES[route].method,
              ]);
        for (const role of ["employee", "owner"] as const) {
          for (const [payload, method] of calls) {
            const res = await rawCall(route, role, payload, method);
            const envelope = errorEnvelopeSchema.safeParse(await res.json().catch(() => null));
            const denied =
              method === "HEAD" ||
              (envelope.data?.code === "forbidden" &&
                envelope.data.details?.reason === "admin_required");
            if (res.status !== 403 || !denied) {
              failures.push(
                `${method} ${route} as ${role} with ${JSON.stringify(payload)}: expected 403 admin_required, got ${res.status} ${envelope.data?.code}`,
              );
            }
          }
        }
      }
      expect(failures).toEqual([]);
    }, 120_000);

    it("still answers 422 to an admin who sends an invalid body", async () => {
      const failures: string[] = [];
      expect(bodyRoutes.length).toBeGreaterThan(0);
      for (const route of bodyRoutes) {
        const res = await rawCall(route, "admin", invalidPayload);
        const envelope = errorEnvelopeSchema.safeParse(await res.json().catch(() => null));
        if (res.status !== 422 || envelope.data?.code !== "validation") {
          failures.push(`${route}: expected 422 validation, got ${res.status}`);
        }
      }
      expect(failures).toEqual([]);
    }, 120_000);
  });
});
