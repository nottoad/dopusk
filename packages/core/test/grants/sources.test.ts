import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { ConnectorAccount, ExternalRef } from "@dopusk/connector-kit";
import { FakeConnector } from "@dopusk/connector-kit/testing";
import { createApiBoss, type DB, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { sql, type Transaction } from "kysely";
import type { PgBoss } from "pg-boss";
import { audit } from "../../src/audit";
import { getConnectorSchema } from "../../src/connector-schemas";
import { decideRequestItemWithExtension, requestExtension } from "../../src/extension";
import {
  executeSyncGrant,
  expireGrants,
  requestGrantLevelChange,
  revokeGrant,
} from "../../src/grants";
import {
  attachSource,
  insertDirectSource,
  releaseSources,
  type SourceReleaseReason,
  type SourceScope,
} from "../../src/grants/sources";
import {
  type Actor,
  createOutbox,
  createRecertificationCampaign,
  decideRecertificationItem,
  type OutboxService,
} from "../../src/index";
import { runSystemReconcile } from "../../src/reconcile";

type UserActor = Extract<Actor, { kind: "user" }>;

class SpyConnector extends FakeConnector {
  readonly levels: (string | undefined)[] = [];
  revokes = 0;

  override async grant(
    account: ConnectorAccount,
    ref: ExternalRef,
    options?: { expiresAt?: Date; level?: string },
  ) {
    this.levels.push(options?.level);
    return super.grant(account, ref, options);
  }

  override async revoke(account: ConnectorAccount, ref: ExternalRef) {
    this.revokes += 1;
    return super.revoke(account, ref);
  }
}

const DAY = 86_400_000;
const LADDER = getConnectorSchema("gitlab")?.levels?.("group:src") ?? [];

describe("grant sources", () => {
  let tdb: TestDatabase;
  let boss: PgBoss;
  let outbox: OutboxService;
  const clock = new ManualClock("2026-12-01T09:00:00.000Z");
  const reconcileConfig = {
    systems: [{ code: "src-gl", reconcileCeiling: "enforce" }],
  } as const;
  const notify = async () => {};

  let systemId: string;
  let enforced: string;
  let observed: string;
  let admin: UserActor;
  let approver: UserActor;
  let seq = 0;

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
    boss = createApiBoss(tdb.appUrl);
    boss.on("error", () => {});
    await boss.start();
    outbox = createOutbox({ boss });

    admin = await createPerson("admin");
    approver = await createPerson("approver");
    systemId = (
      await tdb.ownerDb
        .insertInto("target_system")
        .values({ code: "src-gl", name: "Sources GitLab", connector_type: "gitlab", mark: 0 })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    enforced = await createEntitlement("group:src", "enforce");
    observed = await createEntitlement("group:src-observed", "observe");
    await tdb.ownerDb
      .insertInto("entitlement_owner")
      .values({ entitlement_id: enforced, person_id: String(approver.personId) })
      .execute();
    await tdb.ownerDb
      .insertInto("setting")
      .values({
        key: "recertificationEnabled",
        value: "true",
        revision: 1,
        updated_at: clock.now(),
      })
      .onConflict((oc) => oc.column("key").doUpdateSet({ value: "true" }))
      .execute();
  }, 120_000);

  afterAll(async () => {
    await boss.stop().catch(() => {});
    await tdb.stop();
  });

  async function createPerson(name: string): Promise<UserActor> {
    seq += 1;
    const login = `src.${name}.${seq}`;
    const person = await tdb.ownerDb
      .insertInto("person")
      .values({ login, full_name: `${name} ${seq}`, email: `${login}@example.com` })
      .returning("id")
      .executeTakeFirstOrThrow();
    return {
      kind: "user",
      userId: `u-${login}`,
      personId: Number(person.id),
      login,
      role: name === "admin" ? "admin" : "user",
      locale: "en",
    };
  }

  async function createEntitlement(object: string, mode: "enforce" | "observe", system = systemId) {
    seq += 1;
    return (
      await tdb.ownerDb
        .insertInto("entitlement")
        .values({
          system_id: system,
          code: `src-ent-${seq}`,
          name: `Sources ${seq}`,
          reconcile_mode: mode,
          external_ref: JSON.stringify({ object, level: "developer", maxLevel: "maintainer" }),
          term_policy: "fixed",
          default_term_days: 30,
          max_term_days: 90,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
  }

  async function createHolder(system = systemId) {
    const actor = await createPerson("holder");
    const externalId = `ext-${actor.login}`;
    await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: system,
        external_id: externalId,
        login: actor.login,
        person_id: String(actor.personId),
      })
      .execute();
    const connector = new SpyConnector({
      accounts: [{ externalId, login: actor.login }],
      groups: { "group:src": "Src", "group:src-observed": "Observed", "group:src-drift": "Drift" },
    });
    return { actor, personId: String(actor.personId), externalId, connector };
  }

  function sourcesContext(trx: Transaction<DB>) {
    return {
      now: clock.now(),
      clock,
      record: (input: Parameters<typeof audit>[2]) =>
        audit(trx, { kind: "system", login: "system" }, input, { clock }),
      outbox,
      requestedBy: null,
      expiry: { reconcileConfig },
    };
  }

  // A grant held directly, as approval or import creates it.
  async function directGrant(
    personId: string,
    entitlementId: string,
    terms: { level: string; expiresAt: Date | null },
  ): Promise<string> {
    return tdb.appDb.transaction().execute(async (trx) => {
      const grant = await trx
        .insertInto("access_grant")
        .values({
          person_id: personId,
          entitlement_id: entitlementId,
          origin: "import",
          status: "active",
          valid_from: clock.now(),
          expires_at: terms.expiresAt,
          level: terms.level,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await insertDirectSource(trx, {
        grantId: grant.id,
        requestItemId: null,
        level: terms.level,
        expiresAt: terms.expiresAt,
        createdAt: clock.now(),
      });
      return grant.id;
    });
  }

  // An access package granted to the person, holding one entitlement through `attachSource`.
  async function bundleSource(
    personId: string,
    entitlementId: string,
    terms: { level: string; expiresAt: Date | null },
  ): Promise<{ bundleGrantId: string; grantId: string }> {
    seq += 1;
    return tdb.appDb.transaction().execute(async (trx) => {
      const bundle = await trx
        .insertInto("access_bundle")
        .values({ code: `bundle-${seq}`, name: `Bundle ${seq}` })
        .returning("id")
        .executeTakeFirstOrThrow();
      const request = await trx
        .insertInto("request")
        .values({
          kind: "access",
          author_id: personId,
          beneficiary_id: personId,
          justification: "",
          status: "in_progress",
          bundle_id: bundle.id,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const item = await trx
        .insertInto("request_item")
        .values({
          request_id: request.id,
          entitlement_id: entitlementId,
          status: "approved",
          level: terms.level,
          requested_until: terms.expiresAt,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const bundleGrant = await trx
        .insertInto("bundle_grant")
        .values({
          person_id: personId,
          bundle_id: bundle.id,
          request_id: request.id,
          valid_from: new Date(clock.now().getTime() - DAY),
          expires_at: terms.expiresAt,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const attached = await attachSource(
        trx,
        {
          personId,
          entitlementId,
          bundleGrantId: bundleGrant.id,
          requestItemId: item.id,
          level: terms.level,
          expiresAt: terms.expiresAt,
        },
        sourcesContext(trx),
      );
      return { bundleGrantId: bundleGrant.id, grantId: attached.grantId };
    });
  }

  function release(grantId: string, scope: SourceScope, reason: SourceReleaseReason = "manual") {
    return tdb.appDb
      .transaction()
      .execute((trx) =>
        releaseSources(trx, { grantId, scope, cause: { reason } }, sourcesContext(trx)),
      );
  }

  const grantRow = (id: string) =>
    tdb.appDb
      .selectFrom("access_grant")
      .select(["status", "level", "expires_at", "revoke_reason"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow();

  const syncKeys = async (grantId: string) =>
    (
      await tdb.appDb
        .selectFrom("outbox_task")
        .select("idempotency_key")
        .where("grant_id", "=", grantId)
        .where("operation", "=", "sync_grant")
        .orderBy("id")
        .execute()
    ).map((row) => row.idempotency_key);

  const revokingKeys = async (grantId: string) =>
    (await syncKeys(grantId)).filter((key) => key.includes(":revoking:"));

  const liveSources = (grantId: string) =>
    tdb.appDb
      .selectFrom("access_grant_source")
      .select(["bundle_grant_id", "release_reason"])
      .where("grant_id", "=", grantId)
      .where("released_at", "is", null)
      .orderBy("id")
      .execute();

  const releasedEvents = async (grantId: string) =>
    (
      await tdb.appDb
        .selectFrom("audit_event")
        .select("details")
        .where("action", "=", "grant.source_released")
        .where("object_id", "=", grantId)
        .orderBy("id")
        .execute()
    ).map((row) => row.details);

  async function runSync(grantId: string, connector: SpyConnector) {
    const task = await tdb.appDb.transaction().execute(async (trx) => {
      const grant = await trx
        .selectFrom("access_grant")
        .select(["status", "expires_at"])
        .where("id", "=", grantId)
        .executeTakeFirstOrThrow();
      return outbox.enqueue(trx, {
        operation: "sync_grant",
        grantId,
        grantStatus: grant.status,
        expiresAt: grant.expires_at,
      });
    });
    if (task.operation !== "sync_grant") throw new Error("Expected a sync_grant task");
    await executeSyncGrant(
      {
        db: tdb.appDb,
        clock,
        signal: new AbortController().signal,
        attempt: 1,
        retryCount: 0,
        retryLimit: 3,
      },
      task,
      { resolveConnector: () => connector, outbox, notify, reconcileConfig },
    );
    await tdb.appDb
      .updateTable("outbox_task")
      .set({ status: "done" })
      .where("grant_id", "=", grantId)
      .where("status", "=", "queued")
      .execute();
  }

  // I1: an open grant has a live source. I2: a closed one has none. I3: the grant row holds the
  // union of its live sources.
  async function assertInvariants() {
    const violations = await sql<{ id: string; rule: string }>`
      WITH live AS (
        SELECT g.id,
               count(s.id) AS sources,
               bool_or(s.id IS NOT NULL AND s.expires_at IS NULL) AS perpetual,
               max(s.expires_at) AS latest,
               bool_and(s.level IS NULL) AS no_level,
               (array_agg(coalesce(s.level, e.external_ref->>'level')
                  ORDER BY coalesce(array_position(${LADDER}::text[],
                                    coalesce(s.level, e.external_ref->>'level')), 0) DESC, s.id)
                  FILTER (WHERE s.id IS NOT NULL))[1] AS top_level
          FROM access_grant g
          JOIN entitlement e ON e.id = g.entitlement_id
          LEFT JOIN access_grant_source s ON s.grant_id = g.id AND s.released_at IS NULL
         GROUP BY g.id
      )
      SELECT g.id, 'I1' AS rule FROM access_grant g JOIN live USING (id)
       WHERE g.status IN ('pending', 'active', 'failed') AND live.sources = 0
      UNION ALL
      SELECT g.id, 'I2' FROM access_grant g JOIN live USING (id)
       WHERE g.status IN ('revoking', 'revoked') AND live.sources > 0
      UNION ALL
      SELECT g.id, 'I3' FROM access_grant g JOIN live USING (id)
       WHERE g.status IN ('pending', 'active', 'failed') AND live.sources > 0 AND (
             g.expires_at IS DISTINCT FROM (CASE WHEN live.perpetual THEN NULL ELSE live.latest END)
          OR g.level IS DISTINCT FROM (CASE WHEN live.no_level THEN NULL ELSE live.top_level END))
    `.execute(tdb.appDb);
    expect(violations.rows).toEqual([]);
  }

  it("T1 keeps the right while another source holds it and revokes it with the last one", async () => {
    const holder = await createHolder();
    const grantId = await directGrant(holder.personId, enforced, {
      level: "developer",
      expiresAt: null,
    });
    const bundle = await bundleSource(holder.personId, enforced, {
      level: "developer",
      expiresAt: null,
    });
    expect(bundle.grantId).toBe(grantId);

    const released = await release(grantId, { bundleGrantId: bundle.bundleGrantId });
    expect(released.status).toBe("active");
    expect(await grantRow(grantId)).toMatchObject({ status: "active", revoke_reason: null });
    expect(await revokingKeys(grantId)).toEqual([]);
    expect(await releasedEvents(grantId)).toEqual([
      expect.objectContaining({ sourceKind: "bundle", reason: "manual", remainingSources: 1 }),
    ]);
    await assertInvariants();

    const last = await release(grantId, "direct", "given_up");
    expect(last.status).toBe("revoking");
    expect(await grantRow(grantId)).toMatchObject({
      status: "revoking",
      revoke_reason: "given_up",
    });
    expect(await revokingKeys(grantId)).toHaveLength(1);
    await assertInvariants();
  }, 60_000);

  it("T1 lets an expired source go while a later one keeps the grant", async () => {
    const holder = await createHolder();
    const start = clock.now().getTime();
    const grantId = await directGrant(holder.personId, enforced, {
      level: "developer",
      expiresAt: new Date(start + 10 * DAY),
    });
    await bundleSource(holder.personId, enforced, {
      level: "developer",
      expiresAt: new Date(start + DAY),
    });

    clock.set(new Date(start + 2 * DAY).toISOString());
    try {
      await expireGrants(tdb.appDb, { clock, outbox, reconcileConfig });
      expect(await grantRow(grantId)).toMatchObject({ status: "active" });
      expect(await liveSources(grantId)).toEqual([{ bundle_grant_id: null, release_reason: null }]);
      expect(await revokingKeys(grantId)).toEqual([]);
      await assertInvariants();

      clock.set(new Date(start + 11 * DAY).toISOString());
      await expireGrants(tdb.appDb, { clock, outbox, reconcileConfig });
      expect(await grantRow(grantId)).toMatchObject({
        status: "revoking",
        revoke_reason: "expired",
      });
      expect(await revokingKeys(grantId)).toHaveLength(1);
      await assertInvariants();
    } finally {
      clock.set(new Date(start).toISOString());
    }
  }, 60_000);

  it("T2 grants the highest level of the live sources and steps down to the next one", async () => {
    const holder = await createHolder();
    const grantId = await directGrant(holder.personId, enforced, {
      level: "developer",
      expiresAt: null,
    });
    await runSync(grantId, holder.connector);
    const bundle = await bundleSource(holder.personId, enforced, {
      level: "maintainer",
      expiresAt: null,
    });
    expect(await grantRow(grantId)).toMatchObject({ level: "maintainer" });
    await runSync(grantId, holder.connector);
    expect(holder.connector.levels).toEqual(["developer", "maintainer"]);
    await assertInvariants();

    await release(grantId, { bundleGrantId: bundle.bundleGrantId });
    expect(await grantRow(grantId)).toMatchObject({ status: "active", level: "developer" });
    await runSync(grantId, holder.connector);
    expect(holder.connector.levels).toEqual(["developer", "maintainer", "developer"]);
    await assertInvariants();

    const other = await createHolder();
    const otherGrant = await directGrant(other.personId, enforced, {
      level: "developer",
      expiresAt: null,
    });
    await bundleSource(other.personId, enforced, { level: "maintainer", expiresAt: null });
    const tasksBefore = await syncKeys(otherGrant);
    await release(otherGrant, "direct");
    expect(await grantRow(otherGrant)).toMatchObject({ status: "active", level: "maintainer" });
    expect(await syncKeys(otherGrant)).toEqual(tasksBefore);
    await assertInvariants();
  }, 60_000);

  it("T3 keeps the latest expiry, a perpetual source winning, and expires locally outside enforce", async () => {
    const start = clock.now().getTime();
    const holder = await createHolder();
    const perpetual = await directGrant(holder.personId, enforced, {
      level: "developer",
      expiresAt: null,
    });
    await bundleSource(holder.personId, enforced, {
      level: "developer",
      expiresAt: new Date(start + 5 * DAY),
    });
    expect((await grantRow(perpetual)).expires_at).toBeNull();
    await release(perpetual, "direct");
    expect((await grantRow(perpetual)).expires_at).toEqual(new Date(start + 5 * DAY));
    await assertInvariants();

    const dated = await createHolder();
    const datedGrant = await directGrant(dated.personId, enforced, {
      level: "developer",
      expiresAt: new Date(start + 3 * DAY),
    });
    await bundleSource(dated.personId, enforced, {
      level: "developer",
      expiresAt: new Date(start + 7 * DAY),
    });
    expect((await grantRow(datedGrant)).expires_at).toEqual(new Date(start + 7 * DAY));
    await assertInvariants();

    const watched = await createHolder();
    const watchedGrant = await directGrant(watched.personId, observed, {
      level: "maintainer",
      expiresAt: new Date(start + DAY),
    });
    await bundleSource(watched.personId, observed, {
      level: "developer",
      expiresAt: new Date(start + 4 * DAY),
    });
    const tasksBefore = await syncKeys(watchedGrant);
    try {
      clock.set(new Date(start + 2 * DAY).toISOString());
      await expireGrants(tdb.appDb, { clock, outbox, reconcileConfig });
      expect(await grantRow(watchedGrant)).toMatchObject({ status: "active", level: "developer" });
      expect(await syncKeys(watchedGrant)).toEqual(tasksBefore);

      clock.set(new Date(start + 5 * DAY).toISOString());
      await expireGrants(tdb.appDb, { clock, outbox, reconcileConfig });
      expect(await grantRow(watchedGrant)).toMatchObject({
        status: "revoked",
        revoke_reason: "expired",
      });
      expect(await syncKeys(watchedGrant)).toEqual(tasksBefore);
      expect(watched.connector.revokes).toBe(0);
      await assertInvariants();
    } finally {
      clock.set(new Date(start).toISOString());
    }
  }, 60_000);

  it("T4 releases a source once on repeated and concurrent releases", async () => {
    const holder = await createHolder();
    const grantId = await directGrant(holder.personId, enforced, {
      level: "developer",
      expiresAt: null,
    });
    const bundle = await bundleSource(holder.personId, enforced, {
      level: "maintainer",
      expiresAt: null,
    });
    await release(grantId, { bundleGrantId: bundle.bundleGrantId });
    const tasksAfterFirst = await syncKeys(grantId);
    await release(grantId, { bundleGrantId: bundle.bundleGrantId });
    expect(await releasedEvents(grantId)).toHaveLength(1);
    expect(await syncKeys(grantId)).toEqual(tasksAfterFirst);
    await assertInvariants();

    const start = clock.now().getTime();
    const expiring = await createHolder();
    const expiringGrant = await directGrant(expiring.personId, enforced, {
      level: "developer",
      expiresAt: null,
    });
    await bundleSource(expiring.personId, enforced, {
      level: "maintainer",
      expiresAt: new Date(start + DAY),
    });
    try {
      clock.set(new Date(start + 2 * DAY).toISOString());
      await expireGrants(tdb.appDb, { clock, outbox, reconcileConfig });
      const tasksAfterExpiry = await syncKeys(expiringGrant);
      await expireGrants(tdb.appDb, { clock, outbox, reconcileConfig });
      expect(await releasedEvents(expiringGrant)).toHaveLength(1);
      expect(await syncKeys(expiringGrant)).toEqual(tasksAfterExpiry);
      await assertInvariants();
    } finally {
      clock.set(new Date(start).toISOString());
    }

    const shared = await createHolder();
    const first = await bundleSource(shared.personId, enforced, {
      level: "developer",
      expiresAt: null,
    });
    const second = await bundleSource(shared.personId, enforced, {
      level: "developer",
      expiresAt: null,
    });
    expect(second.grantId).toBe(first.grantId);
    await Promise.all([
      release(first.grantId, { bundleGrantId: first.bundleGrantId }),
      release(first.grantId, { bundleGrantId: second.bundleGrantId }),
    ]);
    expect(await grantRow(first.grantId)).toMatchObject({ status: "revoking" });
    expect(await revokingKeys(first.grantId)).toHaveLength(1);
    expect(await liveSources(first.grantId)).toEqual([]);
    const revokedEvents = await tdb.appDb
      .selectFrom("audit_event")
      .select("id")
      .where("action", "=", "grant.revoked")
      .where("object_id", "=", first.grantId)
      .execute();
    expect(revokedEvents).toHaveLength(1);
    await assertInvariants();
  }, 60_000);

  it("T5 reconciles against the union level without drift", async () => {
    seq += 1;
    const system = (
      await tdb.ownerDb
        .insertInto("target_system")
        .values({ code: `src-drift-${seq}`, name: "Drift", connector_type: "gitlab", mark: 0 })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    const entitlementId = await createEntitlement("group:src-drift", "observe", system);
    const holder = await createHolder(system);
    const grantId = await directGrant(holder.personId, entitlementId, {
      level: "developer",
      expiresAt: null,
    });
    const bundle = await bundleSource(holder.personId, entitlementId, {
      level: "maintainer",
      expiresAt: null,
    });
    await tdb.ownerDb
      .insertInto("external_object")
      .values([
        {
          system_id: system,
          kind: "account",
          external_id: holder.externalId,
          name: holder.actor.login,
          attrs: "{}",
          seen_at: clock.now(),
        },
        {
          system_id: system,
          kind: "group",
          external_id: "group:src-drift",
          attrs: "{}",
          seen_at: clock.now(),
        },
      ])
      .execute();
    // A queued sync makes the pair in flight, which reconciliation skips.
    const membership = async (level: string) => {
      await tdb.ownerDb
        .updateTable("outbox_task")
        .set({ status: "done" })
        .where("grant_id", "=", grantId)
        .execute();
      await tdb.ownerDb
        .deleteFrom("external_object")
        .where("system_id", "=", system)
        .where("kind", "=", "membership")
        .execute();
      await tdb.ownerDb
        .insertInto("external_object")
        .values({
          system_id: system,
          kind: "membership",
          external_id: holder.externalId,
          parent_external_id: "group:src-drift",
          attrs: JSON.stringify({ level }),
          seen_at: clock.now(),
        })
        .execute();
    };
    const reconcile = () =>
      runSystemReconcile(tdb.appDb, system, {
        clock,
        ceiling: "observe",
        schema: getConnectorSchema("gitlab"),
      });
    const openDrift = () =>
      tdb.appDb
        .selectFrom("drift_event")
        .select(["kind", "details"])
        .where("entitlement_id", "=", entitlementId)
        .where("resolved_at", "is", null)
        .execute();

    await membership("maintainer");
    expect(await reconcile()).toMatchObject({ status: "done", entitlementsChecked: 1 });
    expect(await openDrift()).toEqual([]);

    await release(grantId, { bundleGrantId: bundle.bundleGrantId });
    await membership("developer");
    expect(await reconcile()).toMatchObject({ status: "done", entitlementsChecked: 1 });
    expect(await openDrift()).toEqual([]);
    await assertInvariants();
  }, 60_000);

  it("T6 gives up only the direct source and refuses direct changes of a package-held grant", async () => {
    const holder = await createHolder();
    const grantId = await directGrant(holder.personId, enforced, {
      level: "developer",
      expiresAt: new Date(clock.now().getTime() + 5 * DAY),
    });
    const bundle = await bundleSource(holder.personId, enforced, {
      level: "developer",
      expiresAt: new Date(clock.now().getTime() + 5 * DAY),
    });

    const given = await revokeGrant(
      tdb.appDb,
      holder.actor,
      Number(grantId),
      { giveUp: true },
      { clock, outbox, notify },
    );
    expect(given).toMatchObject({
      status: "active",
      revokeReason: "given_up",
      heldBy: [{ bundleGrantId: Number(bundle.bundleGrantId) }],
    });
    expect(await liveSources(grantId)).toEqual([
      { bundle_grant_id: bundle.bundleGrantId, release_reason: null },
    ]);
    await assertInvariants();

    const managed = { code: "conflict", details: { reason: "bundle_managed" } };
    await expect(
      revokeGrant(
        tdb.appDb,
        holder.actor,
        Number(grantId),
        { giveUp: true },
        { clock, outbox, notify },
      ),
    ).rejects.toMatchObject(managed);
    await expect(
      requestExtension(
        tdb.appDb,
        holder.actor,
        Number(grantId),
        {
          requestedUntil: new Date(clock.now().getTime() + 20 * DAY).toISOString(),
          justification: "Project continues",
        },
        { clock, notify },
      ),
    ).rejects.toMatchObject(managed);
    await expect(
      requestGrantLevelChange(
        tdb.appDb,
        holder.actor,
        Number(grantId),
        { level: "maintainer", justification: "More work" },
        { clock, outbox, notify },
      ),
    ).rejects.toMatchObject(managed);
  }, 60_000);

  it("T6 extends a direct grant through its direct source", async () => {
    const holder = await createHolder();
    const grantId = await directGrant(holder.personId, enforced, {
      level: "developer",
      expiresAt: new Date(clock.now().getTime() + 5 * DAY),
    });
    const until = new Date(clock.now().getTime() + 20 * DAY);
    const request = await requestExtension(
      tdb.appDb,
      holder.actor,
      Number(grantId),
      { requestedUntil: until.toISOString(), justification: "Project continues" },
      { clock, notify },
    );
    const itemId = request.items[0]?.id;
    if (itemId === undefined) throw new Error("Extension item missing");
    await decideRequestItemWithExtension(
      tdb.appDb,
      approver,
      itemId,
      { decision: "approved" },
      { clock, outbox, notify },
      notify,
    );
    expect((await grantRow(grantId)).expires_at).toEqual(until);
    await assertInvariants();
  }, 60_000);

  it("T6 takes the access away from every source on owner, peer and recertification revocation", async () => {
    const manual = await createHolder();
    const manualGrant = await directGrant(manual.personId, enforced, {
      level: "developer",
      expiresAt: null,
    });
    await bundleSource(manual.personId, enforced, { level: "maintainer", expiresAt: null });
    const revoked = await revokeGrant(
      tdb.appDb,
      admin,
      Number(manualGrant),
      { comment: "No longer needed" },
      { clock, outbox, notify },
    );
    expect(revoked).toMatchObject({ status: "revoking", revokeReason: "manual" });
    expect(revoked.heldBy).toBeUndefined();
    expect(await liveSources(manualGrant)).toEqual([]);
    await assertInvariants();

    const peer = await createHolder();
    const coOwner = await createPerson("co-owner");
    await tdb.ownerDb
      .insertInto("entitlement_owner")
      .values([
        { entitlement_id: enforced, person_id: peer.personId },
        { entitlement_id: enforced, person_id: String(coOwner.personId) },
      ])
      .execute();
    const peerGrant = await directGrant(peer.personId, enforced, {
      level: "developer",
      expiresAt: null,
    });
    await bundleSource(peer.personId, enforced, { level: "developer", expiresAt: null });
    const peerRequest = await revokeGrant(
      tdb.appDb,
      coOwner,
      Number(peerGrant),
      { comment: "Moved teams" },
      { clock, outbox, notify },
    );
    const peerItem = await tdb.appDb
      .selectFrom("request_item")
      .select("id")
      .where("request_id", "=", String(peerRequest.requestId))
      .executeTakeFirstOrThrow();
    await decideRequestItemWithExtension(
      tdb.appDb,
      approver,
      Number(peerItem.id),
      { decision: "approved" },
      { clock, outbox, notify },
      notify,
    );
    expect(await grantRow(peerGrant)).toMatchObject({
      status: "revoking",
      revoke_reason: "manual",
    });
    expect(await liveSources(peerGrant)).toEqual([]);
    await tdb.ownerDb
      .deleteFrom("entitlement_owner")
      .where("entitlement_id", "=", enforced)
      .where("person_id", "in", [peer.personId, String(coOwner.personId)])
      .execute();
    await assertInvariants();

    const reviewed = await createHolder();
    const reviewedGrant = await directGrant(reviewed.personId, enforced, {
      level: "developer",
      expiresAt: null,
    });
    await bundleSource(reviewed.personId, enforced, { level: "developer", expiresAt: null });
    const campaign = await createRecertificationCampaign(
      tdb.appDb,
      admin,
      { title: "Sources", scope: { kind: "entitlement", entitlementId: Number(enforced) } },
      { clock },
    );
    const item = await tdb.appDb
      .selectFrom("recertification_item")
      .select("id")
      .where("campaign_id", "=", String(campaign.id))
      .where("grant_id", "=", reviewedGrant)
      .executeTakeFirstOrThrow();
    await decideRecertificationItem(
      tdb.appDb,
      admin,
      Number(item.id),
      { action: "revoke", note: "Left the team" },
      { clock, outbox, notify },
    );
    expect(await grantRow(reviewedGrant)).toMatchObject({ status: "revoking" });
    expect(await liveSources(reviewedGrant)).toEqual([]);
    await assertInvariants();
  }, 60_000);
});
