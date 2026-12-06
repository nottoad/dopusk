import { expect, it } from "bun:test";
import { loadConfig } from "@dopusk/config";
import type { ConnectorAccount, ExternalRef } from "@dopusk/connector-kit";
import { FakeConnector } from "@dopusk/connector-kit/testing";
import { createOutbox, createOutboxRegistry, runSystemReconcile } from "@dopusk/core";
import {
  createApiBoss,
  grantAppRolePrivileges,
  migratePgBoss,
  syncTargetSystems,
} from "@dopusk/db";
import { createTestDatabase, ManualClock } from "@dopusk/testing";
import { registerGrantHandlers } from "../src/handlers/grants";

const parentPath = "group:tree";
const childPath = "group:tree/child";
const externalId = "12";

class CascadingConnector extends FakeConnector {
  override async revoke(account: ConnectorAccount, ref: ExternalRef) {
    if (ref.object === parentPath) {
      this.memberships.get(childPath)?.delete(account.externalId);
    }
    return super.revoke(account, ref);
  }
}

it("restores a separately granted GitLab membership with open drift in observe mode", async () => {
  const tdb = await createTestDatabase();
  const db = tdb.appDb;
  const boss = createApiBoss(tdb.appUrl);
  boss.on("error", () => {});
  const clock = new ManualClock("2026-10-01T10:00:00.000Z");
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
              reconcileCeiling: "observe",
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
      .values({ login: "tree-member", full_name: "Tree Member" })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("external_account")
      .values({ system_id: system.id, external_id: externalId, person_id: person.id })
      .execute();
    const seedGrant = async (path: string, status: "revoking" | "active") => {
      const entitlement = await db
        .insertInto("entitlement")
        .values({
          system_id: system.id,
          code: path === parentPath ? "tree" : "child",
          name: path,
          external_ref: JSON.stringify({ object: path, level: "developer" }),
          reconcile_mode: "observe",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      return db
        .insertInto("access_grant")
        .values({
          entitlement_id: entitlement.id,
          person_id: person.id,
          origin: "import",
          status,
          valid_from: clock.now(),
          level: "developer",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
    };
    const parent = await seedGrant(parentPath, "revoking");
    const child = await seedGrant(childPath, "active");
    const connector = new CascadingConnector({
      accounts: [{ externalId }],
      groups: { [parentPath]: "Tree", [childPath]: "Child" },
      members: { [parentPath]: [externalId], [childPath]: [externalId] },
    });
    const handler = registerGrantHandlers(createOutboxRegistry(), {
      config,
      boss,
      resolveConnector: () => connector,
      onSecretRejected: async () => {},
    }).getInternal("sync_grant");
    if (!handler) throw new Error("Missing sync_grant handler");
    const ctx = {
      db,
      clock,
      signal: new AbortController().signal,
      attempt: 1,
      retryCount: 0,
      retryLimit: 3,
    };
    const outbox = createOutbox({ boss });
    const enqueueSync = (grantId: string, grantStatus: "revoking" | "active") =>
      db
        .transaction()
        .execute((trx) => outbox.enqueue(trx, { operation: "sync_grant", grantId, grantStatus }));
    const readTask = (id: string) =>
      db.selectFrom("outbox_task").selectAll().where("id", "=", id).executeTakeFirstOrThrow();

    const parentTask = await enqueueSync(parent.id, "revoking");
    expect(await handler.execute(await readTask(parentTask.id), ctx)).toEqual({
      status: "revoked",
      result: "changed",
    });
    expect(connector.memberships.get(childPath)?.has(externalId)).toBe(false);
    const cascade = await db
      .selectFrom("outbox_task")
      .selectAll()
      .where("operation", "=", "sync_grant")
      .where("grant_id", "=", child.id)
      .executeTakeFirstOrThrow();

    await db
      .insertInto("external_object")
      .values([
        { system_id: system.id, kind: "group", external_id: childPath, seen_at: clock.now() },
        { system_id: system.id, kind: "account", external_id: externalId, seen_at: clock.now() },
      ])
      .execute();
    expect(await runSystemReconcile(db, system.id, { clock, ceiling: "observe" })).toMatchObject({
      status: "done",
      missingFound: 1,
    });
    const automatic = await enqueueSync(child.id, "active");
    expect(await handler.execute(await readTask(automatic.id), ctx)).toEqual({
      status: "skipped",
      result: "noop",
      reason: "system_ceiling",
    });
    expect(connector.memberships.get(childPath)?.has(externalId)).toBe(false);
    expect(await handler.execute(cascade, ctx)).toEqual({ status: "active", result: "changed" });
    expect(connector.memberships.get(childPath)?.has(externalId)).toBe(true);
    expect(connector.memberships.get(parentPath)?.has(externalId)).toBe(false);
  } finally {
    await boss.stop().catch(() => {});
    await tdb.stop();
  }
}, 60_000);
