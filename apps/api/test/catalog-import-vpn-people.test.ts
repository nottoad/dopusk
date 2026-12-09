import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { getConfigSecretValues, loadConfig } from "@dopusk/config";
import {
  importMembersApplyResponseSchema,
  importMembersPreviewResponseSchema,
} from "@dopusk/contract";
import { type Actor, applySystemSnapshot, evaluateOidcSignIn } from "@dopusk/core";
import { syncTargetSystems } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { createCatalogImportMembersHandlers } from "../src/catalog-import/members";
import type { ApiApp } from "../src/index";
import { createTestApp } from "./app";
import { createIdleBoss } from "./boss";
import { blockOutboundNetwork } from "./offline";

blockOutboundNetwork();

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "api-vpn-people-import-session-secret-32-bytes",
  DOPUSK_OIDC_CLIENT_SECRET: "api-vpn-people-import-oidc-secret-value",
};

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
  identitySystem: keycloak
systems:
  - code: keycloak
    name: Keycloak
    type: keycloak
    connection:
      baseUrl: https://idp.example.com
      realm: main
  - code: gateway
    name: VPN Gateway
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
          routes:
            - 198.51.100.0/24
notify:
  channels: []
`;

describe("Derived VPN member import over HTTP", () => {
  let testDb: TestDatabase;
  let app: ApiApp;
  let entitlementId: number;
  const clock = new ManualClock("2026-12-01T10:00:00.000Z");

  beforeAll(async () => {
    testDb = await createTestDatabase();
    const db = testDb.appDb;
    const config = loadConfig(TEST_ENV, { profile: "api", yaml: TEST_YAML });
    await syncTargetSystems(db, config.systems);
    const systemId = async (code: string) =>
      (
        await db
          .selectFrom("target_system")
          .select("id")
          .where("code", "=", code)
          .executeTakeFirstOrThrow()
      ).id;

    const gatewayId = await systemId("gateway");
    entitlementId = Number(
      (
        await db
          .insertInto("entitlement")
          .values({
            system_id: gatewayId,
            code: "vpn-wg",
            name: "VPN",
            external_ref: JSON.stringify({ object: "wg" }),
            reconcile_mode: "off",
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id,
    );
    const admin = await db
      .insertInto("person")
      .values({
        login: "vpn.admin",
        full_name: "VPN Admin",
        email: "vpn.admin@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await applySystemSnapshot(db, {
      systemId: await systemId("keycloak"),
      systemCode: "keycloak",
      identitySystemCode: "keycloak",
      objects: [
        { login: "nina", enabled: true },
        { login: "oleg", enabled: false },
      ].map(({ login, enabled }) => ({
        kind: "account" as const,
        externalId: `kc-${login}`,
        name: login,
        attrs: { login, enabled, emailVerified: true, email: `${login}@example.com` },
      })),
      membersByGroup: new Map(),
      clock,
    });
    await applySystemSnapshot(db, {
      systemId: gatewayId,
      systemCode: "gateway",
      identitySystemCode: "keycloak",
      objects: [{ kind: "group", externalId: "wg", name: "wg", attrs: { protocol: "wireguard" } }],
      membersByGroup: new Map([
        [
          "wg",
          ["nina", "oleg"].map((login, index) => ({
            account: { externalId: login, login },
            attrs: {
              devices: [
                {
                  publicKey: Buffer.alloc(32, index + 1).toString("base64"),
                  address: `192.0.2.${index + 2}`,
                  hasPsk: true,
                },
              ],
            },
          })),
        ],
      ]),
      clock,
    });

    const actor: Actor = {
      kind: "user",
      userId: "vpn-people-admin",
      personId: Number(admin.id),
      login: "vpn.admin",
      role: "admin",
      locale: "en",
    };
    const resolveActor = async () => actor;
    app = createTestApp({
      boss: createIdleBoss(),
      config,
      db,
      clock,
      resolveActor,
      handlers: createCatalogImportMembersHandlers({
        db,
        config,
        clock,
        resolveRequestActor: resolveActor,
        secretValues: getConfigSecretValues(config),
      }),
    });
  }, 120_000);

  afterAll(async () => {
    await app?.stop().catch(() => {});
    await testDb?.stop();
  }, 60_000);

  const call = async (path: string, body?: unknown) => {
    const response = await app.handle(
      new Request(`http://localhost/api/admin/catalog/import/members/${path}`, {
        ...(body === undefined
          ? {}
          : {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            }),
      }),
    );
    expect(response.status).toBe(200);
    return response.json();
  };

  it("creates the person from the sign-in account, who then signs in as that person", async () => {
    const refused = [
      { entitlementId, externalId: "oleg", login: "oleg", reason: "idp_account_disabled" as const },
    ];
    const preview = importMembersPreviewResponseSchema.parse(
      await call(`preview?entitlement=${entitlementId}`),
    );
    expect(preview).toMatchObject({ newPeople: 1, grants: [{ count: 1 }], orphans: refused });

    const report = importMembersApplyResponseSchema.parse(
      await call("apply", { entitlementIds: [entitlementId] }),
    );
    expect(report).toMatchObject({ created: 1, orphans: refused });

    const person = await testDb.appDb
      .selectFrom("person")
      .select("id")
      .where("login", "=", "nina")
      .executeTakeFirstOrThrow();
    const decision = await evaluateOidcSignIn(testDb.appDb, {
      action: "create-user",
      sub: "kc-nina",
      email: "nina@example.com",
      emailVerified: true,
      identitySystem: "keycloak",
      clock,
    });
    expect(decision).toMatchObject({
      allowed: true,
      personId: person.id,
      matchedStep: "external_account",
    });
  });
});
