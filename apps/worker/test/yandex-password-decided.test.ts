import { expect, test } from "bun:test";
import { loadConfig } from "@dopusk/config";
import type { ConnectorAccount, ExternalRef } from "@dopusk/connector-kit";
import { FakeConnector } from "@dopusk/connector-kit/testing";
import { createOutbox, createOutboxRegistry } from "@dopusk/core";
import {
  createApiBoss,
  grantAppRolePrivileges,
  migratePgBoss,
  syncTargetSystems,
} from "@dopusk/db";
import { createTestDatabase, ManualClock } from "@dopusk/testing";
import { registerGrantHandlers } from "../src/handlers/grants";

class DecidedConnector extends FakeConnector {
  decided = 0;
  ordinary = 0;
  override async revoke(_account: ConnectorAccount, _ref: ExternalRef) {
    this.ordinary += 1;
    return { result: "changed" as const };
  }
  async revokePasswordAfterDecision(_account: ConnectorAccount, _ref: ExternalRef) {
    this.decided += 1;
    return { result: "changed" as const };
  }
}

test("manual revocation completes a decided end while an expiry respects deferred modes", async () => {
  const tdb = await createTestDatabase();
  const db = tdb.appDb;
  const boss = createApiBoss(tdb.appUrl);
  boss.on("error", () => {});
  const clock = new ManualClock("2026-10-01T10:00:00Z");
  try {
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
    await boss.start();
    const config = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "gitlab",
        DOPUSK_DATABASE_URL: tdb.appUrl,
      },
      {
        profile: "worker",
        yaml: JSON.stringify({
          auth: {
            providers: [
              {
                id: "keycloak",
                name: "Keycloak",
                type: "oidc",
                issuer: "https://idp.example.com/realms/main",
                clientId: "dopusk-web",
                clientSecretEnv: "DOPUSK_OIDC_CLIENT_SECRET",
              },
            ],
          },
          systems: [
            {
              code: "gitlab",
              name: "GitLab",
              type: "gitlab",
              reconcileCeiling: "enforce",
              connection: { baseUrl: "https://git.example.com" },
            },
          ],
        }),
      },
    );
    await syncTargetSystems(db, config.systems);
    const system = await db
      .selectFrom("target_system")
      .select("id")
      .where("code", "=", "gitlab")
      .executeTakeFirstOrThrow();
    const person = await db
      .insertInto("person")
      .values({ login: "jane", full_name: "Jane" })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("external_account")
      .values({ system_id: system.id, external_id: "u1", person_id: person.id })
      .execute();
    const targets = await db
      .insertInto("entitlement")
      .values([
        {
          system_id: system.id,
          code: "manual",
          name: "Manual",
          external_ref: { object: "group:manual" },
          reconcile_mode: "enforce",
        },
        {
          system_id: system.id,
          code: "expired",
          name: "Expired",
          external_ref: { object: "group:expired" },
          reconcile_mode: "enforce",
        },
      ])
      .returning("id")
      .execute();
    if (!targets[0] || !targets[1]) throw new Error("missing entitlements");
    const grants = await db
      .insertInto("access_grant")
      .values([
        {
          person_id: person.id,
          entitlement_id: targets[0].id,
          origin: "import",
          status: "revoking",
          revoke_reason: "manual",
          valid_from: clock.now(),
        },
        {
          person_id: person.id,
          entitlement_id: targets[1].id,
          origin: "import",
          status: "revoking",
          revoke_reason: "expired",
          valid_from: new Date(clock.now().getTime() - 60_000),
          expires_at: clock.now(),
        },
      ])
      .returning("id")
      .execute();
    if (!grants[0] || !grants[1]) throw new Error("missing grants");
    const connector = new DecidedConnector({
      accounts: [{ externalId: "u1" }],
      groups: { "group:manual": "Manual", "group:expired": "Expired" },
      members: { "group:manual": ["u1"], "group:expired": ["u1"] },
    });
    const handler = registerGrantHandlers(createOutboxRegistry(), {
      config,
      boss,
      resolveConnector: () => connector,
      onSecretRejected: async () => {},
    }).getInternal("sync_grant");
    if (!handler) throw new Error("missing handler");
    const ctx = {
      db,
      clock,
      signal: new AbortController().signal,
      attempt: 1,
      retryCount: 0,
      retryLimit: 2,
    };
    const outbox = createOutbox({ boss });
    for (const grant of grants) {
      const task = await db
        .transaction()
        .execute((trx) =>
          outbox.enqueue(trx, {
            operation: "sync_grant",
            grantId: grant.id,
            grantStatus: "revoking",
          }),
        );
      const row = await db
        .selectFrom("outbox_task")
        .selectAll()
        .where("id", "=", task.id)
        .executeTakeFirstOrThrow();
      expect(await handler.execute(row, ctx)).toMatchObject({ status: "revoked" });
    }
    expect(connector.decided).toBe(1);
    expect(connector.ordinary).toBe(1);
  } finally {
    await boss.stop().catch(() => {});
    await tdb.stop();
  }
}, 60_000);
