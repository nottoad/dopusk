import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { loadConfig } from "@dopusk/config";
import type { CreateBundleBody } from "@dopusk/contract";
import { createApiBoss, type DB, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { sql, type Transaction } from "kysely";
import type { PgBoss } from "pg-boss";
import { audit } from "../../src/audit";
import { closeBundleGrant } from "../../src/bundles/grants";
import { getConnectorSchema } from "../../src/connector-schemas";
import { insertDirectSource } from "../../src/grants/sources";
import {
  type Actor,
  activateBundle,
  archiveRequest,
  createBundle,
  createOutbox,
  createOutboxRegistry,
  deleteBundle,
  deleteEntitlement,
  expireGrants,
  issueDatabasePassword,
  mergePersons,
  type OutboxService,
  offboardPerson,
  pickupDatabasePassword,
  previewPersonMerge,
  reactivatePerson,
  retireBundle,
  revokeBundleGrant,
  updateBundle,
} from "../../src/index";
import { assertSourceInvariants } from "../grants/invariants";
import { holdTransaction, openNamedDb, waitForLockWait } from "../locks";

type UserActor = Extract<Actor, { kind: "user" }>;
type KemSubtle = SubtleCrypto & {
  generateKey(
    algorithm: "ML-KEM-768",
    extractable: false,
    usages: ["decapsulateBits"],
  ): Promise<CryptoKeyPair>;
  exportKey(format: "raw-public", key: CryptoKey): Promise<ArrayBuffer>;
};

const DAY = 86_400_000;

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "core-bundles-session-secret-32-bytes",
  DOPUSK_OIDC_CLIENT_SECRET: "core-bundles-oidc-secret-value",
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
    secrets:
      clientSecret: KC_CORE_BUNDLES_SECRET
    reconcileCeiling: observe
`;
const LADDER = getConnectorSchema("gitlab")?.levels?.("group:pkg") ?? [];

async function refusalOf(run: () => Promise<unknown>) {
  return run().then(
    () => {
      throw new Error("Expected the action to be refused");
    },
    (error: unknown) => error,
  );
}

// Records how a call ends while the test still holds what the call may wait for.
function track(call: Promise<unknown>) {
  let settled = false;
  const outcome = Promise.allSettled([call]).then(([result]) => {
    settled = true;
    return result;
  });
  return { outcome, settled: () => settled };
}

describe("access packages", () => {
  let tdb: TestDatabase;
  let boss: PgBoss;
  let outbox: OutboxService;
  const clock = new ManualClock("2026-12-01T09:00:00.000Z");
  const reconcileConfig = { systems: [{ code: "pkg-gl", reconcileCeiling: "enforce" }] } as const;
  const notify = async () => {};

  let admin: UserActor;
  let employee: UserActor;
  let systemId: string;
  let parent: string;
  let child: string;
  let shared: string;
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
    employee = await createPerson("employee");
    systemId = (
      await tdb.ownerDb
        .insertInto("target_system")
        .values({ code: "pkg-gl", name: "Package GitLab", connector_type: "gitlab", mark: 0 })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    parent = await createEntitlement("group:pkg", { defaultDays: 30, maxDays: 90 });
    child = await createEntitlement("group:pkg/sub", { defaultDays: 45, maxDays: 60 });
    shared = await createEntitlement("group:pkg-shared", { defaultDays: 30, maxDays: 90 });
  }, 120_000);

  afterAll(async () => {
    await boss.stop().catch(() => {});
    await tdb.stop();
  });

  async function createPerson(name: string): Promise<UserActor> {
    seq += 1;
    const login = `pkg.${name}.${seq}`;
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

  async function createEntitlement(
    object: string,
    term: { defaultDays: number; maxDays: number },
    system = systemId,
  ): Promise<string> {
    seq += 1;
    return (
      await tdb.ownerDb
        .insertInto("entitlement")
        .values({
          system_id: system,
          code: `pkg-ent-${seq}`,
          name: `Package ${seq}`,
          reconcile_mode: "enforce",
          external_ref: JSON.stringify({ object, level: "developer", maxLevel: "maintainer" }),
          term_policy: "fixed",
          default_term_days: term.defaultDays,
          max_term_days: term.maxDays,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
  }

  async function newBundle(items: CreateBundleBody["items"]): Promise<string> {
    seq += 1;
    const bundle = await createBundle(tdb.appDb, admin, {
      code: `pkg-${seq}`,
      name: `Package ${seq}`,
      isRequestable: true,
      items,
    });
    return String(bundle.id);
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

  // The approved request for the package, as its approval leaves it before activation.
  async function approvedRequest(personId: string, bundleId: string, expiresAt: Date | null) {
    const items = await tdb.ownerDb
      .selectFrom("access_bundle_item")
      .select(["entitlement_id", "level"])
      .where("bundle_id", "=", bundleId)
      .orderBy("entitlement_id")
      .execute();
    const request = await tdb.ownerDb
      .insertInto("request")
      .values({
        kind: "access",
        author_id: personId,
        beneficiary_id: personId,
        justification: "",
        status: "in_progress",
        bundle_id: bundleId,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const components = [];
    for (const item of items) {
      const row = await tdb.ownerDb
        .insertInto("request_item")
        .values({
          request_id: request.id,
          entitlement_id: item.entitlement_id,
          status: "approved",
          level: item.level,
          requested_until: expiresAt,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      components.push({
        entitlementId: item.entitlement_id,
        requestItemId: row.id,
        level: item.level,
      });
    }
    return { requestId: request.id, personId, bundleId, expiresAt, components };
  }

  async function grantBundle(personId: string, bundleId: string, expiresAt: Date | null = null) {
    const input = await approvedRequest(personId, bundleId, expiresAt);
    return tdb.appDb
      .transaction()
      .execute((trx) => activateBundle(trx, input, sourcesContext(trx)));
  }

  async function directGrant(personId: string, entitlementId: string): Promise<string> {
    return tdb.appDb.transaction().execute(async (trx) => {
      const grant = await trx
        .insertInto("access_grant")
        .values({
          person_id: personId,
          entitlement_id: entitlementId,
          origin: "import",
          status: "active",
          valid_from: clock.now(),
          level: "developer",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await insertDirectSource(trx, {
        grantId: grant.id,
        requestItemId: null,
        level: "developer",
        expiresAt: null,
        createdAt: clock.now(),
      });
      return grant.id;
    });
  }

  async function createSystem(code: string): Promise<string> {
    return (
      await tdb.ownerDb
        .insertInto("target_system")
        .values({ code, name: `System ${code}`, connector_type: "gitlab", mark: 1 })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
  }

  // One package of the person per list of entitlements, their grants active.
  async function activePackages(personId: string, lists: string[][], expiresAt: Date) {
    const packages = [];
    for (const list of lists) {
      const bundle = await newBundle(list.map((id) => ({ entitlementId: Number(id) })));
      packages.push(await grantBundle(personId, bundle, expiresAt));
    }
    await tdb.ownerDb
      .updateTable("access_grant")
      .set({ status: "active" })
      .where("person_id", "=", personId)
      .execute();
    return packages;
  }

  // An account with a password state that the expiry of its holder's access writes to.
  async function passwordAccount(personId: string, system: string): Promise<string> {
    const name = `order-${system}-${personId}`;
    const account = await tdb.appDb
      .insertInto("external_account")
      .values({ system_id: system, person_id: personId, external_id: name })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.appDb
      .insertInto("yandex_mdb_password_state")
      .values({
        external_account_id: account.id,
        cluster_id: "pkg-order-cluster",
        name,
        role_oid: 12345,
        access_period: 1,
      })
      .execute();
    return account.id;
  }

  const grantOf = (personId: string, entitlementId: string) =>
    tdb.appDb
      .selectFrom("access_grant")
      .select(["id", "status", "revoke_reason"])
      .where("person_id", "=", personId)
      .where("entitlement_id", "=", entitlementId)
      .orderBy("id", "desc")
      .executeTakeFirstOrThrow();

  const bundleGrantRow = (id: string) =>
    tdb.appDb
      .selectFrom("bundle_grant")
      .select(["person_id", "status", "revoke_reason"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow();

  const liveSources = (grantId: string) =>
    tdb.appDb
      .selectFrom("access_grant_source")
      .select("bundle_grant_id")
      .where("grant_id", "=", grantId)
      .where("released_at", "is", null)
      .orderBy("id")
      .execute();

  const revokingTasks = async (grantId: string) =>
    (
      await tdb.appDb
        .selectFrom("outbox_task")
        .select("idempotency_key")
        .where("grant_id", "=", grantId)
        .where("operation", "=", "sync_grant")
        .execute()
    ).filter((task) => task.idempotency_key.includes(":revoking:"));

  const releasedCount = async (bundleGrantId: string) =>
    (
      await tdb.appDb
        .selectFrom("audit_event")
        .select("id")
        .where("action", "=", "grant.source_released")
        .where("details", "@>", JSON.stringify({ bundleGrantId: Number(bundleGrantId) }))
        .execute()
    ).length;

  const assertInvariants = () => assertSourceInvariants(tdb.appDb, LADDER);

  const revokeOptions = () => ({ clock, outbox, notify });

  it("T9 keeps only packages whose items exist, are current, allowed and not below a parent level", async () => {
    expect(
      await refusalOf(() =>
        createBundle(tdb.appDb, employee, {
          code: "pkg-denied",
          name: "Denied",
          isRequestable: true,
          items: [{ entitlementId: Number(parent) }],
        }),
      ),
    ).toMatchObject({ code: "forbidden" });

    const retired = await createEntitlement("group:pkg-retired", { defaultDays: 30, maxDays: 90 });
    await tdb.ownerDb
      .updateTable("entitlement")
      .set({ retired_at: clock.now() })
      .where("id", "=", retired)
      .execute();
    const invalid = (items: CreateBundleBody["items"]) =>
      refusalOf(() =>
        createBundle(tdb.appDb, admin, {
          code: "pkg-invalid",
          name: "Invalid",
          isRequestable: true,
          items,
        }),
      );
    expect(
      await invalid([
        { entitlementId: 999_999 },
        { entitlementId: Number(retired) },
        { entitlementId: Number(parent), level: "owner" },
        { entitlementId: Number(child) },
        { entitlementId: Number(child) },
      ]),
    ).toMatchObject({
      code: "validation",
      details: {
        issues: [
          { path: "items.0.entitlementId" },
          { path: "items.1.entitlementId", message: "retired" },
          { path: "items.2.level", message: "level_not_allowed" },
          { path: "items.4.entitlementId" },
        ],
      },
    });
    expect(
      await invalid([
        { entitlementId: Number(child), level: "developer" },
        { entitlementId: Number(parent), level: "maintainer" },
      ]),
    ).toMatchObject({
      code: "validation",
      details: {
        reason: "bundle_level_conflict",
        issues: [{ path: "items.0.level", message: "bundle_level_conflict" }],
      },
    });
    expect(
      await tdb.appDb
        .selectFrom("access_bundle")
        .select("id")
        .where("code", "=", "pkg-invalid")
        .execute(),
    ).toEqual([]);

    const created = await createBundle(tdb.appDb, admin, {
      code: "pkg-catalog",
      name: "Catalog package",
      isRequestable: true,
      items: [
        { entitlementId: Number(parent), level: "developer" },
        { entitlementId: Number(child), level: "maintainer" },
      ],
    });
    expect(created).toMatchObject({
      revision: 1,
      requestable: true,
      term: { perpetual: false, defaultDays: 30, maxDays: 60 },
      components: [
        { entitlement: { id: Number(parent) }, level: "developer" },
        { entitlement: { id: Number(child) }, level: "maintainer" },
      ],
    });

    expect(
      await refusalOf(() =>
        updateBundle(tdb.appDb, admin, created.id, { name: "Stale", revision: 7 }),
      ),
    ).toMatchObject({
      code: "conflict",
      details: { reason: "stale_revision", currentRevision: 1 },
    });
    const updated = await updateBundle(tdb.appDb, admin, created.id, {
      items: [{ entitlementId: Number(shared) }],
      revision: 1,
    });
    expect(updated).toMatchObject({
      revision: 2,
      components: [{ entitlement: { id: Number(shared) } }],
    });
    const changed = await tdb.appDb
      .selectFrom("audit_event")
      .select("details")
      .where("action", "=", "bundle.changed")
      .where("object_id", "=", String(created.id))
      .executeTakeFirstOrThrow();
    expect(changed.details).toMatchObject({
      before: { items: [{ entitlementId: Number(parent) }, { entitlementId: Number(child) }] },
      after: { items: [{ entitlementId: Number(shared), level: null }] },
    });

    const holder = await createPerson("holder");
    const held = await grantBundle(String(holder.personId), String(created.id));
    const waiting = await approvedRequest(String(employee.personId), String(created.id), null);
    await tdb.ownerDb
      .updateTable("request_item")
      .set({ status: "pending" })
      .where("id", "=", waiting.components[0]?.requestItemId ?? "")
      .execute();
    const retiredBundle = await retireBundle(tdb.appDb, admin, created.id, { revision: 2 });
    expect(retiredBundle).toMatchObject({ retired: true, requestable: false, cancelledItems: 1 });
    expect(
      await tdb.appDb
        .selectFrom("request_item")
        .select(["status", "cancel_reason"])
        .where("id", "=", waiting.components[0]?.requestItemId ?? "")
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: "cancelled", cancel_reason: "retired" });
    expect(await bundleGrantRow(held.bundleGrantId)).toMatchObject({ status: "active" });

    expect(await refusalOf(() => deleteBundle(tdb.appDb, admin, created.id))).toMatchObject({
      code: "conflict",
      details: { reason: "bundle_has_history" },
    });
    const lonely = await createEntitlement("group:pkg-lonely", { defaultDays: 30, maxDays: 90 });
    const unused = await newBundle([{ entitlementId: Number(lonely) }]);
    expect(
      await refusalOf(() =>
        deleteEntitlement(tdb.appDb, admin, Number(lonely), {
          clock,
          config: loadConfig(TEST_ENV, { profile: "api", yaml: TEST_YAML }),
          schemas: {},
          outbox,
          notify,
        }),
      ),
    ).toMatchObject({ code: "conflict", details: { reason: "entitlement_in_bundle" } });
    expect(await deleteBundle(tdb.appDb, admin, Number(unused))).toEqual({
      deleted: true,
      id: Number(unused),
    });
    await assertInvariants();
  }, 60_000);

  it("T1 keeps an access another source holds when its package goes and revokes the rest once", async () => {
    const bundle = await newBundle([
      { entitlementId: Number(shared), level: "developer" },
      { entitlementId: Number(parent), level: "developer" },
    ]);
    const holder = await createPerson("holder");
    const personId = String(holder.personId);
    const direct = await directGrant(personId, shared);
    const granted = await grantBundle(personId, bundle);
    const component = (entitlementId: string) =>
      granted.components.find((item) => item.entitlementId === entitlementId);
    expect(component(shared)).toMatchObject({ grantId: direct, attached: true });
    expect(component(parent)).toMatchObject({ attached: false, status: "pending" });
    const own = component(parent)?.grantId ?? "";
    await assertInvariants();

    const revoked = await revokeBundleGrant(
      tdb.appDb,
      admin,
      Number(granted.bundleGrantId),
      { comment: "Role changed" },
      revokeOptions(),
    );
    expect(revoked).toMatchObject({ status: "revoked", revokeReason: "manual" });
    expect(await grantOf(personId, shared)).toMatchObject({ status: "active" });
    expect(await liveSources(direct)).toEqual([{ bundle_grant_id: null }]);
    expect(await revokingTasks(direct)).toEqual([]);
    expect(await grantOf(personId, parent)).toMatchObject({
      id: own,
      status: "revoking",
      revoke_reason: "manual",
    });
    expect(await revokingTasks(own)).toHaveLength(1);
    expect(await releasedCount(granted.bundleGrantId)).toBe(2);
    await assertInvariants();

    expect(
      await refusalOf(() =>
        revokeBundleGrant(
          tdb.appDb,
          admin,
          Number(granted.bundleGrantId),
          { comment: "Again" },
          revokeOptions(),
        ),
      ),
    ).toMatchObject({ code: "conflict", details: { reason: "bundle_grant_not_active" } });
    expect(await releasedCount(granted.bundleGrantId)).toBe(2);
    expect(await revokingTasks(own)).toHaveLength(1);

    const leaver = await createPerson("leaver");
    const leaverId = String(leaver.personId);
    const leaverDirect = await directGrant(leaverId, shared);
    const givenUp = await grantBundle(leaverId, bundle);
    expect(
      await revokeBundleGrant(
        tdb.appDb,
        leaver,
        Number(givenUp.bundleGrantId),
        { giveUp: true },
        revokeOptions(),
      ),
    ).toMatchObject({ status: "revoked", revokeReason: "given_up" });
    expect(await grantOf(leaverId, shared)).toMatchObject({ id: leaverDirect, status: "active" });
    expect(await revokingTasks(leaverDirect)).toEqual([]);
    await assertInvariants();

    const start = clock.now().getTime();
    const dated = await createPerson("dated");
    const datedId = String(dated.personId);
    const datedDirect = await directGrant(datedId, shared);
    const expiring = await grantBundle(datedId, bundle, new Date(start + DAY));
    try {
      clock.set(new Date(start + 2 * DAY).toISOString());
      await expireGrants(tdb.appDb, { clock, outbox, reconcileConfig });
      expect(await bundleGrantRow(expiring.bundleGrantId)).toMatchObject({
        status: "revoked",
        revoke_reason: "expired",
      });
      expect(await grantOf(datedId, shared)).toMatchObject({ id: datedDirect, status: "active" });
      expect(await revokingTasks(datedDirect)).toEqual([]);
      const released = await releasedCount(expiring.bundleGrantId);
      await expireGrants(tdb.appDb, { clock, outbox, reconcileConfig });
      expect(await releasedCount(expiring.bundleGrantId)).toBe(released);
      await assertInvariants();
    } finally {
      clock.set(new Date(start).toISOString());
    }
  }, 60_000);

  it("T4 serializes a package grant with a revocation of another package on a shared access", async () => {
    const first = await newBundle([{ entitlementId: Number(shared) }]);
    const second = await newBundle([{ entitlementId: Number(shared) }]);
    const activatorDb = openNamedDb(tdb.appUrl, "pkg-activator");
    const revokerDb = openNamedDb(tdb.appUrl, "pkg-revoker");
    try {
      // The grant goes first: the revocation sees the new source and keeps the access.
      const holder = await createPerson("holder");
      const personId = String(holder.personId);
      const held = await grantBundle(personId, first);
      const grantId = held.components[0]?.grantId ?? "";
      const input = await approvedRequest(personId, second, null);
      const activation = holdTransaction(activatorDb, async (trx) => {
        await activateBundle(trx, input, sourcesContext(trx));
      });
      await activation.held;
      let revoked = false;
      const revocation = revokeBundleGrant(
        revokerDb,
        admin,
        Number(held.bundleGrantId),
        { comment: "Role changed" },
        revokeOptions(),
      ).finally(() => {
        revoked = true;
      });
      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "pkg-revoker",
          blocker: "pkg-activator",
          settled: () => revoked,
        }),
      ).toBe("waited");
      activation.release();
      await activation.done;
      expect(await revocation).toMatchObject({ status: "revoked" });
      expect(await grantOf(personId, shared)).toMatchObject({ id: grantId, status: "pending" });
      const live = await liveSources(grantId);
      expect(live).toHaveLength(1);
      expect(live[0]?.bundle_grant_id).not.toBe(held.bundleGrantId);
      expect(await revokingTasks(grantId)).toEqual([]);
      await assertInvariants();

      // The revocation goes first: the grant finds the access being revoked and rolls back.
      const other = await createPerson("holder");
      const otherId = String(other.personId);
      const otherHeld = await grantBundle(otherId, first);
      const otherGrant = otherHeld.components[0]?.grantId ?? "";
      const close = holdTransaction(revokerDb, async (trx) => {
        const row = await trx
          .selectFrom("bundle_grant")
          .selectAll()
          .where("id", "=", otherHeld.bundleGrantId)
          .forUpdate()
          .executeTakeFirstOrThrow();
        await closeBundleGrant(
          trx,
          row,
          { reason: "manual", comment: "Role changed" },
          sourcesContext(trx),
        );
      });
      await close.held;
      const otherInput = await approvedRequest(otherId, second, null);
      let activated = false;
      const grant = activatorDb
        .transaction()
        .execute((trx) => activateBundle(trx, otherInput, sourcesContext(trx)))
        .finally(() => {
          activated = true;
        });
      const outcome = refusalOf(() => grant);
      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "pkg-activator",
          blocker: "pkg-revoker",
          settled: () => activated,
        }),
      ).toBe("waited");
      close.release();
      await close.done;
      expect(await outcome).toMatchObject({
        code: "conflict",
        details: { reason: "bundle_component_busy" },
      });
      expect(
        await tdb.appDb
          .selectFrom("bundle_grant")
          .select("id")
          .where("person_id", "=", otherId)
          .where("bundle_id", "=", second)
          .execute(),
      ).toEqual([]);
      expect(await grantOf(otherId, shared)).toMatchObject({ id: otherGrant, status: "revoking" });
      expect(await liveSources(otherGrant)).toEqual([]);
      expect(await revokingTasks(otherGrant)).toHaveLength(1);
      await assertInvariants();
    } finally {
      await Promise.all([activatorDb.destroy(), revokerDb.destroy()]);
    }
  }, 60_000);

  it("closes a password order when a package extends an already expired grant", async () => {
    const holder = await createPerson("expired-password");
    const personId = String(holder.personId);
    const grantId = await directGrant(personId, shared);
    const expired = new Date(clock.now().getTime() - 1000);
    await tdb.appDb
      .updateTable("access_grant")
      .set({ valid_from: new Date(clock.now().getTime() - 60_000), expires_at: expired })
      .where("id", "=", grantId)
      .execute();
    await tdb.appDb
      .updateTable("access_grant_source")
      .set({ expires_at: expired })
      .where("grant_id", "=", grantId)
      .execute();
    const account = await tdb.appDb
      .insertInto("external_account")
      .values({ system_id: systemId, person_id: personId, external_id: `password-${personId}` })
      .returning("id")
      .executeTakeFirstOrThrow();
    const task = await tdb.appDb
      .insertInto("outbox_task")
      .values({
        operation: "issue_database_password",
        grant_id: grantId,
        requested_by: personId,
        idempotency_key: `password-${personId}`,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const order = await tdb.appDb
      .insertInto("database_password_order")
      .values({
        external_account_id: account.id,
        person_id: personId,
        grant_id: grantId,
        task_id: task.id,
        access_period: 1,
        ordered_at: clock.now(),
        reason: "password_first",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const bundle = await newBundle([{ entitlementId: Number(shared) }]);
    const extended = new Date(clock.now().getTime() + 60_000);
    await grantBundle(personId, bundle, extended);
    expect(
      await tdb.appDb
        .selectFrom("access_grant")
        .select(["id", "status", "expires_at"])
        .where("id", "=", grantId)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({
      id: grantId,
      status: "active",
      expires_at: extended,
    });
    const result = await tdb.appDb
      .selectFrom("database_password_order")
      .select("closed_at")
      .where("id", "=", order.id)
      .executeTakeFirstOrThrow();
    expect(result.closed_at).toEqual(clock.now());

    const activeHolder = await createPerson("active-password");
    const activePersonId = String(activeHolder.personId);
    const activeGrant = await directGrant(activePersonId, shared);
    const activeExpiry = new Date(clock.now().getTime() + 30_000);
    await tdb.appDb
      .updateTable("access_grant")
      .set({ expires_at: activeExpiry })
      .where("id", "=", activeGrant)
      .execute();
    await tdb.appDb
      .updateTable("access_grant_source")
      .set({ expires_at: activeExpiry })
      .where("grant_id", "=", activeGrant)
      .execute();
    const activeAccount = await tdb.appDb
      .insertInto("external_account")
      .values({
        system_id: systemId,
        person_id: activePersonId,
        external_id: `password-${activePersonId}`,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const activeTask = await tdb.appDb
      .insertInto("outbox_task")
      .values({
        operation: "issue_database_password",
        grant_id: activeGrant,
        requested_by: activePersonId,
        idempotency_key: `password-${activePersonId}`,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const activeOrder = await tdb.appDb
      .insertInto("database_password_order")
      .values({
        external_account_id: activeAccount.id,
        person_id: activePersonId,
        grant_id: activeGrant,
        task_id: activeTask.id,
        access_period: 1,
        ordered_at: clock.now(),
        reason: "password_first",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await grantBundle(activePersonId, bundle, extended);
    const stillOpen = await tdb.appDb
      .selectFrom("database_password_order")
      .select("closed_at")
      .where("id", "=", activeOrder.id)
      .executeTakeFirstOrThrow();
    expect(stillOpen.closed_at).toBeNull();
  });

  it("closes a password order on offboarding and leaves it closed after reactivation", async () => {
    const holder = await createPerson("password-leaver");
    const personId = String(holder.personId);
    const database = await tdb.ownerDb
      .insertInto("target_system")
      .values({ code: "pkg-db", name: "Package Database", connector_type: "postgres", mark: 0 })
      .returning("id")
      .executeTakeFirstOrThrow();
    const entitlement = await tdb.ownerDb
      .insertInto("entitlement")
      .values({
        system_id: database.id,
        code: "pkg-db-read",
        name: "Package Database Read",
        reconcile_mode: "enforce",
        external_ref: JSON.stringify({ object: "app_ro" }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const grantId = await tdb.appDb.transaction().execute(async (trx) => {
      const grant = await trx
        .insertInto("access_grant")
        .values({
          person_id: personId,
          entitlement_id: entitlement.id,
          origin: "import",
          status: "active",
          valid_from: clock.now(),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await insertDirectSource(trx, {
        grantId: grant.id,
        requestItemId: null,
        level: null,
        expiresAt: null,
        createdAt: clock.now(),
      });
      return grant.id;
    });
    const account = await tdb.appDb
      .insertInto("external_account")
      .values({ system_id: database.id, person_id: personId, external_id: `password-${personId}` })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.appDb
      .insertInto("yandex_mdb_password_state")
      .values({
        external_account_id: account.id,
        cluster_id: "pkg-cluster",
        name: `password-${personId}`,
        role_oid: 12345,
        access_period: 1,
      })
      .execute();
    const subtle = crypto.subtle as KemSubtle;
    const mlKem = await subtle.generateKey("ML-KEM-768", false, ["decapsulateBits"]);
    const x25519 = await crypto.subtle.generateKey("X25519", false, ["deriveBits"]);
    const recipientKey = Buffer.concat([
      new Uint8Array(await subtle.exportKey("raw-public", mlKem.publicKey)),
      new Uint8Array(await subtle.exportKey("raw", x25519.publicKey)),
    ]).toString("base64url");
    const task = await tdb.appDb
      .insertInto("outbox_task")
      .values({
        operation: "issue_database_password",
        grant_id: grantId,
        requested_by: personId,
        payload: JSON.stringify({ recipientKey }),
        idempotency_key: `password-${personId}`,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const order = await tdb.appDb
      .insertInto("database_password_order")
      .values({
        external_account_id: account.id,
        person_id: personId,
        grant_id: grantId,
        task_id: task.id,
        access_period: 1,
        ordered_at: clock.now(),
        reason: "password_first",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await offboardPerson(
      tdb.appDb,
      admin,
      holder.personId,
      { justification: "Contract ended" },
      { clock, outbox, connectorSchemas: {} },
    );
    await reactivatePerson(tdb.appDb, admin, holder.personId, {
      clock,
      outbox,
      connectorSchemas: {},
    });
    const result = await tdb.appDb
      .selectFrom("database_password_order")
      .select("closed_at")
      .where("id", "=", order.id)
      .executeTakeFirstOrThrow();
    expect(result.closed_at).toEqual(clock.now());
    const systems = loadConfig(
      { DOPUSK_ENV: "test" },
      {
        yaml: JSON.stringify({
          app: { baseUrl: "https://dopusk.example.com" },
          auth: {
            identitySystem: "pkg-db",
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
              code: "pkg-db",
              name: "Package Database",
              type: "postgres",
              connection: {
                accounts: "jit",
                roles: ["app_ro"],
                auth: { provider: "yandex_mdb", clusterId: "pkg-cluster", method: "password" },
              },
            },
          ],
        }),
      },
    ).systems;
    let writes = 0;
    const handler = createOutboxRegistry()
      .register("issue_database_password", {
        execute: (input, ctx) =>
          issueDatabasePassword(input, ctx, {
            systems,
            emailEnabled: true,
            write: async ({ beforeWrite }) => {
              const refusal = await beforeWrite();
              if (refusal) return { refused: refusal };
              writes += 1;
              return { password: "FixturePassword0123456789abcdefgh", writeKey: "fixture-write" };
            },
            notifyIssued: async () => 1,
          }),
      })
      .getInternal("issue_database_password");
    if (!handler) throw new Error("Missing issue_database_password handler");
    await expect(
      handler.execute(task, {
        db: tdb.appDb,
        clock,
        signal: new AbortController().signal,
        attempt: 1,
        retryCount: 0,
        retryLimit: 2,
      }),
    ).rejects.toMatchObject({ kind: "permanent", code: "grant_not_active" });
    expect(writes).toBe(0);
    expect(
      await tdb.appDb
        .selectFrom("database_password_pickup")
        .select("order_id")
        .where("order_id", "=", order.id)
        .execute(),
    ).toHaveLength(0);
    await expect(
      pickupDatabasePassword(tdb.appDb, holder, Number(order.id), { systems, clock }),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("T8 ends the packages of an offboarded person and moves them with a merge unless both hold one", async () => {
    const bundle = await newBundle([
      { entitlementId: Number(shared) },
      { entitlementId: Number(parent) },
    ]);
    const leaver = await createPerson("leaver");
    const leaverId = String(leaver.personId);
    const leaving = await grantBundle(leaverId, bundle);
    await offboardPerson(
      tdb.appDb,
      admin,
      leaver.personId,
      { justification: "Contract ended" },
      { clock, outbox, connectorSchemas: {} },
    );
    expect(await bundleGrantRow(leaving.bundleGrantId)).toMatchObject({
      status: "revoked",
      revoke_reason: "offboarding",
    });
    for (const component of leaving.components) {
      expect(await liveSources(component.grantId)).toEqual([]);
      expect(await grantOf(leaverId, component.entitlementId)).toMatchObject({
        status: "revoking",
        revoke_reason: "offboarding",
      });
    }
    await assertInvariants();

    const stranded = await createPerson("stranded");
    const strandedId = String(stranded.personId);
    const failing = await newBundle([{ entitlementId: Number(shared) }]);
    const strandedRequest = await approvedRequest(strandedId, failing, null);
    const strandedPackage = await tdb.appDb
      .transaction()
      .execute((trx) => activateBundle(trx, strandedRequest, sourcesContext(trx)));
    // The package component fails to sync, then the same access is granted directly.
    const failedGrant = await grantOf(strandedId, shared);
    await tdb.ownerDb
      .updateTable("access_grant")
      .set({ status: "failed" })
      .where("id", "=", failedGrant.id)
      .execute();
    for (const component of strandedRequest.components) {
      await tdb.ownerDb
        .updateTable("request_item")
        .set({ status: "failed" })
        .where("id", "=", component.requestItemId)
        .execute();
    }
    const directId = await directGrant(strandedId, shared);
    await offboardPerson(
      tdb.appDb,
      admin,
      stranded.personId,
      { justification: "Contract ended" },
      { clock, outbox, connectorSchemas: {} },
    );
    await assertInvariants();
    expect(await bundleGrantRow(strandedPackage.bundleGrantId)).toMatchObject({
      status: "revoked",
      revoke_reason: "offboarding",
    });
    expect(
      await tdb.appDb
        .selectFrom("access_grant")
        .select(["id", "status", "revoke_reason"])
        .where("id", "in", [failedGrant.id, directId])
        .orderBy("id")
        .execute(),
    ).toEqual([
      { id: failedGrant.id, status: "revoked", revoke_reason: "offboarding" },
      { id: directId, status: "revoking", revoke_reason: "offboarding" },
    ]);
    expect(
      await tdb.appDb
        .selectFrom("request_item")
        .select(["status", "cancel_reason"])
        .where("request_id", "=", strandedRequest.requestId)
        .execute(),
    ).toEqual([{ status: "cancelled", cancel_reason: "offboarding" }]);

    const single = await newBundle([{ entitlementId: Number(child) }]);
    const kept = await createPerson("kept");
    const source = await createPerson("source");
    const sourceId = String(source.personId);
    await directGrant(sourceId, child);
    const moving = await grantBundle(sourceId, single);
    const closeRequests = (personId: string) =>
      tdb.ownerDb
        .updateTable("request")
        .set({ status: "completed", closed_at: clock.now() })
        .where("beneficiary_id", "=", personId)
        .execute();
    await closeRequests(sourceId);
    const mergeOptions = { clock, connectorSchemas: {}, signInSystems: ["keycloak"] };
    const merged = await mergePersons(
      tdb.appDb,
      admin,
      kept.personId,
      source.personId,
      mergeOptions,
    );
    expect(merged.moves).toMatchObject({ grants: 1, bundleGrants: 1 });
    expect(await bundleGrantRow(moving.bundleGrantId)).toMatchObject({
      person_id: String(kept.personId),
      status: "active",
    });
    await assertInvariants();

    const twin = await createPerson("twin");
    await directGrant(String(twin.personId), child);
    await grantBundle(String(twin.personId), single);
    await closeRequests(String(twin.personId));
    const before = await tdb.appDb
      .selectFrom("bundle_grant")
      .selectAll()
      .where("bundle_id", "=", single)
      .orderBy("id")
      .execute();
    const preview = await previewPersonMerge(
      tdb.appDb,
      admin,
      kept.personId,
      twin.personId,
      mergeOptions,
    );
    expect(preview.blockers).toContainEqual({
      reason: "merge_open_bundle_conflict",
      bundleId: Number(single),
    });
    expect(
      await refusalOf(() =>
        mergePersons(tdb.appDb, admin, kept.personId, twin.personId, mergeOptions),
      ),
    ).toMatchObject({ code: "conflict", details: { reason: "merge_blocked" } });
    expect(
      await tdb.appDb
        .selectFrom("bundle_grant")
        .selectAll()
        .where("bundle_id", "=", single)
        .orderBy("id")
        .execute(),
    ).toEqual(before);
    await assertInvariants();
  }, 60_000);

  it.each([
    ["manual", "pending"],
    ["expired", "active"],
    ["manual", "revoking"],
  ] as const)(
    "ends a failed component locally when its package is %s and a %s grant holds the access",
    async (ending, heldBy) => {
      const start = clock.now().getTime();
      const termEnd = new Date(start + DAY);
      const bundle = await newBundle([
        { entitlementId: Number(shared) },
        { entitlementId: Number(parent) },
      ]);
      const personId = String((await createPerson("stranded")).personId);
      const request = await approvedRequest(personId, bundle, termEnd);
      const granted = await tdb.appDb
        .transaction()
        .execute((trx) => activateBundle(trx, request, sourcesContext(trx)));
      const redundant = (await grantOf(personId, shared)).id;
      const only = (await grantOf(personId, parent)).id;
      await tdb.ownerDb
        .updateTable("access_grant")
        .set({ status: "failed" })
        .where("id", "in", [redundant, only])
        .execute();
      await tdb.ownerDb
        .updateTable("request_item")
        .set({ status: "failed" })
        .where("request_id", "=", request.requestId)
        .execute();

      const holding = await directGrant(personId, shared);
      if (heldBy === "revoking") {
        await tdb.ownerDb
          .updateTable("access_grant_source")
          .set({ released_at: clock.now(), release_reason: "manual" })
          .where("grant_id", "=", holding)
          .execute();
      }
      await tdb.ownerDb
        .updateTable("access_grant")
        .set({ status: heldBy })
        .where("id", "=", holding)
        .execute();
      const holdingSources = await liveSources(holding);

      // Another person's access to the second component: it neither holds this one nor waits.
      const bystander = String((await createPerson("bystander")).personId);
      const dated = await directGrant(bystander, parent);
      await tdb.ownerDb
        .updateTable("access_grant")
        .set({ expires_at: termEnd })
        .where("id", "=", dated)
        .execute();
      await tdb.ownerDb
        .updateTable("access_grant_source")
        .set({ expires_at: termEnd })
        .where("grant_id", "=", dated)
        .execute();

      await tdb.ownerDb
        .insertInto("vpn_device")
        .values({
          grant_id: redundant,
          person_id: personId,
          system_id: systemId,
          endpoint: "group:pkg-shared",
          protocol: "wireguard",
          name: "Laptop",
          origin: "imported",
          public_key: `${redundant.padStart(42, "A")}A=`,
          address: `10.8.${Number(redundant) % 250}.2`,
        })
        .execute();
      const change = await tdb.ownerDb
        .insertInto("request")
        .values({
          kind: "access",
          author_id: String(admin.personId),
          beneficiary_id: personId,
          justification: "Not needed",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await tdb.ownerDb
        .insertInto("request_item")
        .values({
          request_id: change.id,
          entitlement_id: shared,
          kind: "revocation",
          grant_id: redundant,
          peer_approval: true,
        })
        .execute();
      const tasksOf = (grantId: string) =>
        tdb.appDb
          .selectFrom("outbox_task")
          .select("id")
          .where("grant_id", "=", grantId)
          .execute();
      const tasksBefore = await tasksOf(redundant);

      if (ending === "manual") {
        await revokeBundleGrant(
          tdb.appDb,
          admin,
          Number(granted.bundleGrantId),
          { comment: "Role changed" },
          revokeOptions(),
        );
      } else {
        try {
          clock.set(new Date(start + 2 * DAY).toISOString());
          await expireGrants(tdb.appDb, { clock, outbox, reconcileConfig });
        } finally {
          clock.set(new Date(start).toISOString());
        }
      }

      expect(await bundleGrantRow(granted.bundleGrantId)).toMatchObject({
        status: "revoked",
        revoke_reason: ending,
      });
      expect(await grantOf(bystander, parent)).toMatchObject({
        status: ending === "expired" ? "revoking" : "active",
      });
      expect(
        await tdb.appDb
          .selectFrom("access_grant")
          .select(["id", "status", "revoke_reason"])
          .where("id", "in", [redundant, only, holding])
          .execute(),
      ).toEqual(
        expect.arrayContaining([
          { id: redundant, status: "revoked", revoke_reason: ending },
          { id: only, status: "revoking", revoke_reason: ending },
          { id: holding, status: heldBy, revoke_reason: null },
        ]),
      );
      expect(await liveSources(redundant)).toEqual([]);
      expect(await liveSources(holding)).toEqual(holdingSources);
      expect(await tasksOf(redundant)).toEqual(tasksBefore);
      expect(await tasksOf(holding)).toEqual([]);
      expect(await revokingTasks(only)).toHaveLength(1);

      const device = await tdb.appDb
        .selectFrom("vpn_device")
        .select("revoked_at")
        .where("grant_id", "=", redundant)
        .executeTakeFirstOrThrow();
      expect(device.revoked_at).not.toBeNull();
      const component = request.components.find((item) => item.entitlementId === shared);
      expect(
        await tdb.appDb
          .selectFrom("request_item")
          .select(["status", "cancel_reason"])
          .where("id", "=", component?.requestItemId ?? "")
          .executeTakeFirstOrThrow(),
      ).toEqual({
        status: "cancelled",
        cancel_reason: ending === "expired" ? "term_passed" : "grant_revoked",
      });
      expect(
        await tdb.appDb
          .selectFrom("request_item")
          .select(["status", "cancel_reason"])
          .where("request_id", "=", change.id)
          .executeTakeFirstOrThrow(),
      ).toEqual({ status: "cancelled", cancel_reason: "grant_revoked" });

      const revocations = await tdb.appDb
        .selectFrom("audit_event")
        .select("details")
        .where("action", "=", "grant.revoked")
        .where("object_id", "=", redundant)
        .execute();
      expect(revocations.map((row) => row.details)).toEqual([
        expect.objectContaining({ status: "revoked", reason: ending }),
      ]);
      const closing = await tdb.appDb
        .selectFrom("audit_event")
        .select("details")
        .where("action", "=", "bundle_grant.revoked")
        .where("object_id", "=", granted.bundleGrantId)
        .executeTakeFirstOrThrow();
      expect(closing.details).toMatchObject({
        grants: expect.arrayContaining([
          { grantId: Number(redundant), status: "revoked" },
          { grantId: Number(only), status: "revoking" },
        ]),
      });
      await assertInvariants();
    },
    60_000,
  );

  it("expires the packages after one that cannot be closed and still reports the failure", async () => {
    const start = clock.now().getTime();
    const bundle = await newBundle([{ entitlementId: Number(shared) }]);
    const stuckPerson = String((await createPerson("stuck")).personId);
    const nextPerson = String((await createPerson("next")).personId);
    const stuck = await grantBundle(stuckPerson, bundle, new Date(start + DAY));
    const next = await grantBundle(nextPerson, bundle, new Date(start + DAY));
    const stuckGrant = (await grantOf(stuckPerson, shared)).id;
    const failure = new Error("The queue rejected the job");
    const failing: OutboxService = {
      enqueue: (trx, task) =>
        "grantId" in task && task.grantId === stuckGrant
          ? Promise.reject(failure)
          : outbox.enqueue(trx, task),
    };

    try {
      clock.set(new Date(start + 2 * DAY).toISOString());
      await expect(
        expireGrants(tdb.appDb, { clock, outbox: failing, reconcileConfig }),
      ).rejects.toBe(failure);
    } finally {
      clock.set(new Date(start).toISOString());
    }
    expect(await bundleGrantRow(stuck.bundleGrantId)).toMatchObject({ status: "active" });
    expect(await bundleGrantRow(next.bundleGrantId)).toMatchObject({
      status: "revoked",
      revoke_reason: "expired",
    });
    expect(await grantOf(nextPerson, shared)).toMatchObject({ status: "revoking" });
    await assertInvariants();
  }, 60_000);

  // A granted package whose components all failed to provision.
  async function failedPackage(items: CreateBundleBody["items"]) {
    const bundle = await newBundle(items);
    const personId = String((await createPerson("failing")).personId);
    const request = await approvedRequest(personId, bundle, null);
    const granted = await tdb.appDb
      .transaction()
      .execute((trx) => activateBundle(trx, request, sourcesContext(trx)));
    await tdb.ownerDb
      .updateTable("access_grant")
      .set({ status: "failed" })
      .where("person_id", "=", personId)
      .execute();
    await tdb.ownerDb
      .updateTable("request_item")
      .set({ status: "failed" })
      .where("request_id", "=", request.requestId)
      .execute();
    await tdb.ownerDb
      .updateTable("request")
      .set({ status: "failed" })
      .where("id", "=", request.requestId)
      .execute();
    return { personId, requestId: request.requestId, bundleGrantId: granted.bundleGrantId };
  }

  it("closes a failed package while its request is being archived, with no deadlock", async () => {
    const failed = await failedPackage([{ entitlementId: Number(shared) }]);
    const redundant = (await grantOf(failed.personId, shared)).id;
    await directGrant(failed.personId, shared);
    const holderDb = openNamedDb(tdb.appUrl, "pkg-update-holder");
    const archiverDb = openNamedDb(tdb.appUrl, "pkg-archiver");
    const closerDb = openNamedDb(tdb.appUrl, "pkg-archive-closer");
    // SHARE lets the request row be locked but not updated: the archive stops between its lock
    // and its audit record.
    const updates = holdTransaction(holderDb, async (trx) => {
      await sql`LOCK TABLE request IN SHARE MODE`.execute(trx);
    });
    try {
      await updates.held;
      const archiving = track(
        archiveRequest(
          archiverDb,
          admin,
          Number(failed.requestId),
          { comment: "Provisioning failed" },
          { clock, identitySystemCode: "keycloak" },
        ),
      );
      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "pkg-archiver",
          blocker: "pkg-update-holder",
          settled: archiving.settled,
        }),
      ).toBe("waited");
      const closing = track(
        revokeBundleGrant(
          closerDb,
          admin,
          Number(failed.bundleGrantId),
          { comment: "Role changed" },
          revokeOptions(),
        ),
      );
      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "pkg-archive-closer",
          blocker: "pkg-archiver",
          settled: closing.settled,
        }),
      ).toBe("waited");
      updates.release();
      await updates.done;
      expect(await archiving.outcome).toMatchObject({ status: "fulfilled" });
      expect(await closing.outcome).toMatchObject({ status: "fulfilled" });
    } finally {
      updates.release();
      await updates.done.catch(() => {});
      await Promise.all([holderDb.destroy(), archiverDb.destroy(), closerDb.destroy()]);
    }
    const archived = await tdb.appDb
      .selectFrom("request")
      .select("archived_at")
      .where("id", "=", failed.requestId)
      .executeTakeFirstOrThrow();
    expect(archived.archived_at).not.toBeNull();
    expect(
      await tdb.appDb
        .selectFrom("request_item")
        .select(["status", "cancel_reason"])
        .where("request_id", "=", failed.requestId)
        .execute(),
    ).toEqual([{ status: "cancelled", cancel_reason: "grant_revoked" }]);
    expect(
      await tdb.appDb
        .selectFrom("access_grant")
        .select("status")
        .where("id", "=", redundant)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: "revoked" });
    await assertInvariants();
  }, 60_000);

  it("closes a failed package while an approval commits a grant of the same access", async () => {
    const failed = await failedPackage([
      { entitlementId: Number(parent) },
      { entitlementId: Number(shared) },
    ]);
    // Grants are released in ID order: this one moves before the contested one.
    const single = (await grantOf(failed.personId, parent)).id;
    const contested = (await grantOf(failed.personId, shared)).id;
    const approverDb = openNamedDb(tdb.appUrl, "pkg-approver");
    const closerDb = openNamedDb(tdb.appUrl, "pkg-late-closer");
    let approving: Transaction<DB> | undefined;
    // An approval that has inserted its grant and has yet to record it.
    const approval = holdTransaction(approverDb, async (trx) => {
      approving = trx;
      const grant = await trx
        .insertInto("access_grant")
        .values({
          person_id: failed.personId,
          entitlement_id: shared,
          origin: "import",
          status: "pending",
          valid_from: clock.now(),
          level: "developer",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await insertDirectSource(trx, {
        grantId: grant.id,
        requestItemId: null,
        level: "developer",
        expiresAt: null,
        createdAt: clock.now(),
      });
    });
    try {
      await approval.held;
      const closing = track(
        revokeBundleGrant(
          closerDb,
          admin,
          Number(failed.bundleGrantId),
          { comment: "Role changed" },
          revokeOptions(),
        ),
      );
      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "pkg-late-closer",
          blocker: "pkg-approver",
          settled: closing.settled,
        }),
      ).toBe("waited");
      if (!approving) {
        throw new Error("The approval did not start");
      }
      await audit(
        approving,
        { kind: "system", login: "system" },
        { action: "grant.source_added", objectType: "access_grant" },
        { clock },
      );
      approval.release();
      await approval.done;
      expect(await closing.outcome).toMatchObject({ status: "fulfilled" });
    } finally {
      approval.release();
      await approval.done.catch(() => {});
      await Promise.all([approverDb.destroy(), closerDb.destroy()]);
    }
    expect(
      await tdb.appDb
        .selectFrom("access_grant")
        .select(["id", "status"])
        .where("id", "in", [single, contested])
        .orderBy("id")
        .execute(),
    ).toEqual([
      { id: single, status: "revoking" },
      { id: contested, status: "revoked" },
    ]);
    expect(await grantOf(failed.personId, shared)).toMatchObject({ status: "pending" });
    expect(await revokingTasks(contested)).toEqual([]);
    expect(await revokingTasks(single)).toHaveLength(1);
    await assertInvariants();
  }, 60_000);

  it("expires a package while a password path records, with no deadlock", async () => {
    const start = clock.now().getTime();
    const bundle = await newBundle([{ entitlementId: Number(shared) }]);
    const personId = String((await createPerson("expiring")).personId);
    const granted = await grantBundle(personId, bundle, new Date(start + DAY));
    await tdb.ownerDb
      .updateTable("access_grant")
      .set({ status: "active" })
      .where("person_id", "=", personId)
      .execute();
    const account = await tdb.appDb
      .insertInto("external_account")
      .values({ system_id: systemId, person_id: personId, external_id: `password-${personId}` })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.appDb
      .insertInto("yandex_mdb_password_state")
      .values({
        external_account_id: account.id,
        cluster_id: "pkg-expiry-cluster",
        name: `password-${personId}`,
        role_oid: 12345,
        access_period: 1,
      })
      .execute();
    // Outside enforce the expiry also writes the password state of the account.
    const observedConfig = { systems: [{ code: "pkg-gl", reconcileCeiling: "observe" }] } as const;
    const holderDb = openNamedDb(tdb.appUrl, "pkg-password-path");
    const expirerDb = openNamedDb(tdb.appUrl, "pkg-expirer");
    let holding: Transaction<DB> | undefined;
    // A password path that holds the password state and has yet to record.
    const pickup = holdTransaction(holderDb, async (trx) => {
      holding = trx;
      await trx
        .selectFrom("yandex_mdb_password_state")
        .select("external_account_id")
        .where("external_account_id", "=", account.id)
        .forUpdate()
        .execute();
    });
    try {
      await pickup.held;
      clock.set(new Date(start + 2 * DAY).toISOString());
      const expiring = track(
        expireGrants(expirerDb, { clock, outbox, reconcileConfig: observedConfig }),
      );
      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "pkg-expirer",
          blocker: "pkg-password-path",
          settled: expiring.settled,
        }),
      ).toBe("waited");
      if (!holding) {
        throw new Error("The password path did not start");
      }
      await audit(
        holding,
        { kind: "system", login: "system" },
        { action: "grant.source_added", objectType: "access_grant" },
        { clock },
      );
      pickup.release();
      await pickup.done;
      expect(await expiring.outcome).toMatchObject({ status: "fulfilled" });
    } finally {
      pickup.release();
      await pickup.done.catch(() => {});
      await Promise.all([holderDb.destroy(), expirerDb.destroy()]);
      clock.set(new Date(start).toISOString());
    }
    expect(await bundleGrantRow(granted.bundleGrantId)).toMatchObject({
      status: "revoked",
      revoke_reason: "expired",
    });
    expect(await grantOf(personId, shared)).toMatchObject({ status: "revoked" });
    const state = await tdb.appDb
      .selectFrom("yandex_mdb_password_state")
      .select("deferred_entitlement_ids")
      .where("external_account_id", "=", account.id)
      .executeTakeFirstOrThrow();
    expect(state.deferred_entitlement_ids).toHaveLength(1);
    await assertInvariants();
  }, 60_000);

  it("expires packages that cross two systems in opposite orders, with no deadlock", async () => {
    const start = clock.now().getTime();
    const otherSystemId = await createSystem("pkg-gl-two");
    const term = { defaultDays: 30, maxDays: 90 };
    // Grants are released in ID order, which follows the entitlement IDs of a package.
    const firstHere = await createEntitlement("group:pkg-order-1", term);
    const firstThere = await createEntitlement("group:pkg-order-2", term, otherSystemId);
    const secondThere = await createEntitlement("group:pkg-order-3", term, otherSystemId);
    const secondHere = await createEntitlement("group:pkg-order-4", term);
    const personId = String((await createPerson("crossing")).personId);
    const packages = await activePackages(
      personId,
      [
        [firstHere, firstThere],
        [secondThere, secondHere],
      ],
      new Date(start + DAY),
    );
    // Created first, so its state row is the first one in account order.
    const lower = await passwordAccount(personId, systemId);
    const higher = await passwordAccount(personId, otherSystemId);
    const observedConfig = {
      systems: [
        { code: "pkg-gl", reconcileCeiling: "observe" },
        { code: "pkg-gl-two", reconcileCeiling: "observe" },
      ],
    } as const;
    const holderDb = openNamedDb(tdb.appUrl, "pkg-state-holder");
    const firstDb = openNamedDb(tdb.appUrl, "pkg-first-expirer");
    const secondDb = openNamedDb(tdb.appUrl, "pkg-second-expirer");
    const holder = holdTransaction(holderDb, async (trx) => {
      await trx
        .selectFrom("yandex_mdb_password_state")
        .select("external_account_id")
        .where("external_account_id", "=", lower)
        .forUpdate()
        .execute();
    });
    try {
      await holder.held;
      clock.set(new Date(start + 2 * DAY).toISOString());
      const options = { clock, outbox, reconcileConfig: observedConfig };
      const first = track(expireGrants(firstDb, options));
      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "pkg-first-expirer",
          blocker: "pkg-state-holder",
          settled: first.settled,
        }),
      ).toBe("waited");
      // The first run holds its package, so the second one skips it and takes the other.
      const second = track(expireGrants(secondDb, options));
      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "pkg-second-expirer",
          blocker: "pkg-first-expirer",
          settled: second.settled,
        }),
      ).toBe("waited");
      holder.release();
      await holder.done;
      expect(await first.outcome).toMatchObject({ status: "fulfilled" });
      expect(await second.outcome).toMatchObject({ status: "fulfilled" });
    } finally {
      holder.release();
      await holder.done.catch(() => {});
      await Promise.all([holderDb.destroy(), firstDb.destroy(), secondDb.destroy()]);
      clock.set(new Date(start).toISOString());
    }
    for (const granted of packages) {
      expect(await bundleGrantRow(granted.bundleGrantId)).toMatchObject({
        status: "revoked",
        revoke_reason: "expired",
      });
    }
    const states = await tdb.appDb
      .selectFrom("yandex_mdb_password_state")
      .select("deferred_entitlement_ids")
      .where("external_account_id", "in", [lower, higher])
      .execute();
    expect(states.map((state) => state.deferred_entitlement_ids.length)).toEqual([2, 2]);
    await assertInvariants();
  }, 60_000);

  it("expires packages while a merge brings in a password account, with no deadlock", async () => {
    const start = clock.now().getTime();
    const otherSystemId = await createSystem("pkg-gl-three");
    const term = { defaultDays: 30, maxDays: 90 };
    // Both packages release their grant in the first system before the one in the other.
    const firstHere = await createEntitlement("group:pkg-merge-1", term);
    const firstThere = await createEntitlement("group:pkg-merge-2", term, otherSystemId);
    const secondHere = await createEntitlement("group:pkg-merge-3", term);
    const secondThere = await createEntitlement("group:pkg-merge-4", term, otherSystemId);
    const kept = await createPerson("keeping");
    const source = await createPerson("merging");
    const personId = String(kept.personId);
    const packages = await activePackages(
      personId,
      [
        [firstHere, firstThere],
        [secondHere, secondThere],
      ],
      new Date(start + DAY),
    );
    // Until the merge the first system's account is another person's. It is created first, so its
    // state row is the first one in account order.
    const lower = await passwordAccount(String(source.personId), systemId);
    const higher = await passwordAccount(personId, otherSystemId);
    const firstGrant = (await grantOf(personId, firstHere)).id;
    const observedConfig = {
      systems: [
        { code: "pkg-gl", reconcileCeiling: "observe" },
        { code: "pkg-gl-three", reconcileCeiling: "observe" },
      ],
    } as const;
    const holderDb = openNamedDb(tdb.appUrl, "pkg-source-holder");
    const mergerDb = openNamedDb(tdb.appUrl, "pkg-merger", { lockTimeoutMs: 5_000 });
    const earlyDb = openNamedDb(tdb.appUrl, "pkg-early-expirer");
    const lateDb = openNamedDb(tdb.appUrl, "pkg-late-expirer");
    // Stops the early run at its first release, before it writes any password state.
    const holder = holdTransaction(holderDb, async (trx) => {
      await trx
        .selectFrom("access_grant_source")
        .select("id")
        .where("grant_id", "=", firstGrant)
        .forUpdate()
        .execute();
    });
    try {
      await holder.held;
      clock.set(new Date(start + 2 * DAY).toISOString());
      const options = { clock, outbox, reconcileConfig: observedConfig };
      const early = track(expireGrants(earlyDb, options));
      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "pkg-early-expirer",
          blocker: "pkg-source-holder",
          settled: early.settled,
        }),
      ).toBe("waited");
      const merged = await mergePersons(mergerDb, admin, kept.personId, source.personId, {
        clock,
        connectorSchemas: {},
        signInSystems: ["keycloak"],
      });
      expect(merged.moves).toMatchObject({ accounts: 1 });
      const late = track(expireGrants(lateDb, options));
      // The late run takes the other package: it may queue behind the early one or finish first.
      await waitForLockWait({
        observer: tdb.ownerDb,
        waiter: "pkg-late-expirer",
        blocker: "pkg-early-expirer",
        settled: late.settled,
      });
      holder.release();
      await holder.done;
      expect(await early.outcome).toMatchObject({ status: "fulfilled" });
      expect(await late.outcome).toMatchObject({ status: "fulfilled" });
    } finally {
      holder.release();
      await holder.done.catch(() => {});
      await Promise.all([holderDb, mergerDb, earlyDb, lateDb].map((db) => db.destroy()));
      clock.set(new Date(start).toISOString());
    }
    for (const granted of packages) {
      expect(await bundleGrantRow(granted.bundleGrantId)).toMatchObject({
        status: "revoked",
        revoke_reason: "expired",
      });
    }
    const states = await tdb.appDb
      .selectFrom("yandex_mdb_password_state")
      .select("deferred_entitlement_ids")
      .where("external_account_id", "in", [lower, higher])
      .execute();
    expect(states.map((state) => state.deferred_entitlement_ids.length)).toEqual([2, 2]);
    await assertInvariants();
  }, 60_000);
});
