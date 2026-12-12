import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { FakeConnector } from "@dopusk/connector-kit/testing";
import type { CreateBundleBody, ItemDecisionBody } from "@dopusk/contract";
import { createApiBoss, type DB, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { Transaction } from "kysely";
import type { PgBoss } from "pg-boss";
import { audit } from "../../src/audit";
import { getConnectorSchema } from "../../src/connector-schemas";
import { releaseSources } from "../../src/grants/sources";
import {
  type Actor,
  AppError,
  activateBundle,
  type BundleComponentInput,
  createBundle,
  createBundleRequest,
  createOutbox,
  createRequest,
  createServiceIdentity,
  decideRequestItemWithExtension,
  executeSyncGrant,
  failSyncGrant,
  getBundleGrant,
  listCatalogBundles,
  listPendingApprovals,
  type OutboxService,
  type OutboxTaskFor,
  requestBundleExtension,
  retryGrant,
  revokeBundleGrant,
  updateAdminSettings,
} from "../../src/index";
import { TaskError } from "../../src/outbox";
import { assertSourceInvariants } from "../grants/invariants";

type UserActor = Extract<Actor, { kind: "user" }>;

const DAY = 86_400_000;
const LADDER = getConnectorSchema("gitlab")?.levels?.("group:pkg") ?? [];
const JUSTIFICATION = "Package for the new project";

async function refusalOf(run: () => Promise<unknown>): Promise<AppError> {
  return run().then(
    () => {
      throw new Error("Expected the action to be refused");
    },
    (error: unknown) => {
      if (!(error instanceof AppError)) throw error;
      return error;
    },
  );
}

describe("access package requests", () => {
  let tdb: TestDatabase;
  let boss: PgBoss;
  let outbox: OutboxService;
  const clock = new ManualClock("2026-12-01T09:00:00.000Z");
  const notify = async () => {};
  let revision = 1;
  let seq = 0;
  let systemId: string;

  let admin: UserActor;
  let admin2: UserActor;
  let requester: UserActor;
  let ownerA: UserActor;
  let ownerB: UserActor;
  let ownerC: UserActor;

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
    boss = createApiBoss(tdb.appUrl);
    boss.on("error", () => {});
    await boss.start();
    outbox = createOutbox({ boss });

    admin = await createUser("admin", "admin");
    admin2 = await createUser("admin2", "admin");
    requester = await createUser("requester");
    ownerA = await createUser("owner-a");
    ownerB = await createUser("owner-b");
    ownerC = await createUser("owner-c");
    systemId = (
      await tdb.ownerDb
        .insertInto("target_system")
        .values({ code: "req-gl", name: "Request GitLab", connector_type: "gitlab", mark: 0 })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    // Owners decide step 1 and admins step 2, so each pool is told apart by its people.
    await configure({ approvals: { standardMode: "owner_then_admin" } });
  }, 120_000);

  afterAll(async () => {
    await boss.stop().catch(() => {});
    await tdb.stop();
  });

  async function configure(settings: Parameters<typeof updateAdminSettings>[2]["settings"]) {
    const updated = await updateAdminSettings(tdb.appDb, admin, { settings, revision }, { clock });
    revision = updated.revision;
  }

  async function createUser(name: string, role: "admin" | "user" = "user"): Promise<UserActor> {
    seq += 1;
    const login = `req.${name}.${seq}`;
    const person = await tdb.ownerDb
      .insertInto("person")
      .values({ login, full_name: `${name} ${seq}`, email: `${login}@example.com` })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.ownerDb
      .insertInto("auth_user")
      .values({
        id: `u-${login}`,
        name: login,
        email: `${login}@example.com`,
        role,
        person_id: person.id,
        locale: "en",
      })
      .execute();
    return {
      kind: "user",
      userId: `u-${login}`,
      personId: Number(person.id),
      login,
      role,
      locale: "en",
    };
  }

  async function createEntitlement(options: {
    owner?: UserActor;
    steps?: 1 | 2;
    privileged?: boolean;
    term?: { defaultDays: number; maxDays: number } | "perpetual";
  }): Promise<string> {
    seq += 1;
    const term = options.term ?? { defaultDays: 30, maxDays: 90 };
    const id = (
      await tdb.ownerDb
        .insertInto("entitlement")
        .values({
          system_id: systemId,
          code: `req-ent-${seq}`,
          name: `Access ${seq}`,
          external_ref: JSON.stringify({
            object: `group:req-${seq}`,
            level: "developer",
            maxLevel: "maintainer",
          }),
          approval_class: options.privileged ? "privileged" : "standard",
          approvals_required: options.privileged ? null : (options.steps ?? 1),
          ...(term === "perpetual"
            ? { term_policy: "perpetual" }
            : {
                term_policy: "fixed",
                default_term_days: term.defaultDays,
                max_term_days: term.maxDays,
              }),
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    if (options.owner) {
      await tdb.ownerDb
        .insertInto("entitlement_owner")
        .values({ entitlement_id: id, person_id: String(options.owner.personId) })
        .execute();
    }
    return id;
  }

  async function newBundle(entitlementIds: readonly string[]): Promise<number> {
    seq += 1;
    const bundle = await createBundle(tdb.appDb, admin, {
      code: `req-pkg-${seq}`,
      name: `Package ${seq}`,
      isRequestable: true,
      items: entitlementIds.map((id) => ({ entitlementId: Number(id) })),
    } satisfies CreateBundleBody);
    return bundle.id;
  }

  function request(actor: UserActor, bundleId: number, beneficiary?: UserActor) {
    return createBundleRequest(
      tdb.appDb,
      actor,
      {
        bundleId,
        justification: JUSTIFICATION,
        ...(beneficiary ? { beneficiaryId: beneficiary.personId } : {}),
      },
      { clock, notify, outbox },
    );
  }

  function decide(actor: UserActor, itemId: number, body: ItemDecisionBody) {
    return decideRequestItemWithExtension(
      tdb.appDb,
      actor,
      itemId,
      body,
      { clock, outbox, notify },
      notify,
    );
  }

  function itemOf(detail: { items: { id: number; entitlement: { id: number } }[] }, ent: string) {
    const item = detail.items.find((entry) => entry.entitlement.id === Number(ent));
    if (!item) throw new Error(`No item for entitlement ${ent}`);
    return item.id;
  }

  function bundleGrantsOf(person: UserActor) {
    return tdb.ownerDb
      .selectFrom("bundle_grant")
      .selectAll()
      .where("person_id", "=", String(person.personId))
      .execute();
  }

  function itemsOf(requestId: number) {
    return tdb.ownerDb
      .selectFrom("request_item")
      .select(["id", "entitlement_id", "status", "cancel_reason"])
      .where("request_id", "=", String(requestId))
      .orderBy("id")
      .execute();
  }

  describe("T10 approval of a package", () => {
    it("decides each item by its own pool, one person once, and grants the package after the last approval", async () => {
      const recipient = await createUser("recipient");
      const entA = await createEntitlement({ owner: ownerA });
      const entB = await createEntitlement({ owner: ownerB });
      const entP = await createEntitlement({ privileged: true });
      const entT = await createEntitlement({ owner: ownerC, steps: 2 });
      const bundleId = await newBundle([entA, entB, entP, entT]);
      const detail = await request(requester, bundleId, recipient);
      expect(detail.bundle?.id).toBe(bundleId);
      expect(detail.items.every((item) => item.canCancel === false)).toBe(true);
      const [itemA, itemB, itemP, itemT] = [entA, entB, entP, entT].map((ent) =>
        itemOf(detail, ent),
      ) as [number, number, number, number];

      // The author and the recipient decide nothing; an owner does not decide another owner's item.
      for (const actor of [requester, recipient]) {
        const refusal = await refusalOf(() => decide(actor, itemA, { decision: "approved" }));
        expect(refusal.details?.reason).toBe("own_request");
      }
      const foreign = await refusalOf(() => decide(ownerB, itemA, { decision: "approved" }));
      expect(foreign.details?.reason).toBe("not_eligible");
      const privileged = await refusalOf(() => decide(ownerA, itemP, { decision: "approved" }));
      expect(privileged.details?.reason).toBe("not_eligible");

      const byAdmin = await decide(admin, itemP, { decision: "approved" });
      expect(byAdmin.decidedItemIds).toEqual([itemP]);
      const byOwnerC = await decide(ownerC, itemT, { decision: "approved" });
      expect(byOwnerC.decidedItemIds).toEqual([itemT]);
      // Whoever decided an item of the package decides no other, and a two-step item needs two people.
      const adminAgain = await refusalOf(() => decide(admin, itemT, { decision: "approved" }));
      expect(adminAgain.details?.reason).toBe("previous_step_approver");
      const twice = await refusalOf(() => decide(ownerC, itemT, { decision: "approved" }));
      expect(twice.details?.reason).toBe("previous_step_approver");
      const adminQueue = await listPendingApprovals(tdb.appDb, admin, {}, { clock });
      expect(adminQueue.items.map((item) => item.itemId)).not.toContain(itemT);
      const admin2Queue = await listPendingApprovals(tdb.appDb, admin2, {}, { clock });
      expect(admin2Queue.items.find((item) => item.itemId === itemT)?.bundle?.id).toBe(bundleId);

      expect((await decide(ownerA, itemA, { decision: "approved" })).decidedItemIds).toEqual([
        itemA,
      ]);
      expect((await decide(ownerB, itemB, { decision: "approved" })).decidedItemIds).toEqual([
        itemB,
      ]);
      // Items that passed their steps wait for the last one; nothing is granted yet.
      expect(await bundleGrantsOf(recipient)).toEqual([]);
      expect((await itemsOf(detail.id)).every((item) => item.status === "pending")).toBe(true);
      const waiting = await listPendingApprovals(tdb.appDb, ownerA, {}, { clock });
      expect(waiting.items.map((item) => item.itemId)).not.toContain(itemA);

      const last = await decide(admin2, itemT, { decision: "approved" });
      expect(last.decidedItemIds).toEqual([itemT]);
      const granted = await bundleGrantsOf(recipient);
      expect(granted).toHaveLength(1);
      expect(granted[0]?.request_id).toBe(String(detail.id));
      expect((await itemsOf(detail.id)).map((item) => item.status)).toEqual([
        "approved",
        "approved",
        "approved",
        "approved",
      ]);
      const approvalsOfT = await tdb.ownerDb
        .selectFrom("approval")
        .select(["step", "approver_id"])
        .where("request_item_id", "=", String(itemT))
        .orderBy("step")
        .execute();
      expect(approvalsOfT.map((row) => row.approver_id)).toEqual([
        String(ownerC.personId),
        String(admin2.personId),
      ]);
      const grants = await tdb.ownerDb
        .selectFrom("access_grant")
        .innerJoin("access_grant_source", "access_grant_source.grant_id", "access_grant.id")
        .select(["access_grant.id", "access_grant.status", "access_grant_source.bundle_grant_id"])
        .where("access_grant.person_id", "=", String(recipient.personId))
        .execute();
      expect(grants).toHaveLength(4);
      expect(grants.every((grant) => grant.bundle_grant_id === granted[0]?.id)).toBe(true);
      const jobs = await tdb.ownerDb
        .selectFrom("outbox_task")
        .select("grant_id")
        .where("operation", "=", "sync_grant")
        .where(
          "grant_id",
          "in",
          grants.map((grant) => grant.id),
        )
        .execute();
      expect(jobs).toHaveLength(4);
      await assertSourceInvariants(tdb.ownerDb, LADDER);
    });

    it("keeps four eyes when the author, the recipient and a step 1 owner also sit in the pools", async () => {
      const recipient = await createUser("owner-recipient");
      const ownerAdmin = await createUser("owner-admin", "admin");
      const entF = await createEntitlement({ owner: ownerB });
      await tdb.ownerDb
        .insertInto("entitlement_owner")
        .values(
          [requester, recipient].map((person) => ({
            entitlement_id: entF,
            person_id: String(person.personId),
          })),
        )
        .execute();
      const entT = await createEntitlement({ owner: ownerAdmin, steps: 2 });
      const detail = await request(requester, await newBundle([entF, entT]), recipient);
      const itemF = itemOf(detail, entF);
      const itemT = itemOf(detail, entT);

      for (const actor of [requester, recipient]) {
        const refusal = await refusalOf(() => decide(actor, itemF, { decision: "approved" }));
        expect(refusal.details?.reason).toBe("own_request");
      }
      expect((await decide(ownerAdmin, itemT, { decision: "approved" })).decidedItemIds).toEqual([
        itemT,
      ]);
      const secondStep = await refusalOf(() => decide(ownerAdmin, itemT, { decision: "approved" }));
      expect(secondStep.details?.reason).toBe("previous_step_approver");

      await decide(ownerB, itemF, { decision: "approved" });
      await decide(admin2, itemT, { decision: "approved" });
      expect(await bundleGrantsOf(recipient)).toHaveLength(1);
      const approvals = await tdb.ownerDb
        .selectFrom("approval")
        .select(["request_item_id", "approver_id"])
        .where("request_item_id", "in", [String(itemF), String(itemT)])
        .orderBy("request_item_id")
        .orderBy("step")
        .execute();
      expect(approvals.map((row) => [Number(row.request_item_id), row.approver_id])).toEqual([
        [itemF, String(ownerB.personId)],
        [itemT, String(ownerAdmin.personId)],
        [itemT, String(admin2.personId)],
      ]);
    });

    it("closes the package on one rejection and grants nothing", async () => {
      const recipient = await createUser("rejected");
      const entA = await createEntitlement({ owner: ownerA });
      const entB = await createEntitlement({ owner: ownerB });
      const bundleId = await newBundle([entA, entB]);
      const detail = await request(requester, bundleId, recipient);
      const itemA = itemOf(detail, entA);

      const short = await refusalOf(() =>
        decide(ownerA, itemA, { decision: "rejected", comment: "no" }),
      );
      expect(short.code).toBe("validation");
      const rejected = await decide(ownerA, itemA, {
        decision: "rejected",
        comment: "Not needed for this project",
      });
      expect(rejected.decidedItemIds).toEqual([itemA]);
      expect((await itemsOf(detail.id)).map((item) => [item.status, item.cancel_reason])).toEqual([
        ["rejected", null],
        ["cancelled", "bundle_closed"],
      ]);
      const row = await tdb.ownerDb
        .selectFrom("request")
        .select("status")
        .where("id", "=", String(detail.id))
        .executeTakeFirstOrThrow();
      expect(row.status).toBe("rejected");
      expect(await bundleGrantsOf(recipient)).toEqual([]);
      const grants = await tdb.ownerDb
        .selectFrom("access_grant")
        .select("id")
        .where("person_id", "=", String(recipient.personId))
        .execute();
      expect(grants).toEqual([]);
    });
  });

  describe("T11 partial failure", () => {
    it("reads partial_failed and retries only the failed component", async () => {
      const holder = await createUser("partial");
      await tdb.ownerDb
        .insertInto("external_account")
        .values({
          system_id: systemId,
          external_id: holder.login,
          person_id: String(holder.personId),
        })
        .execute();
      const entOk = await createEntitlement({ owner: ownerA });
      const entBad = await createEntitlement({ owner: ownerB });
      const bundleId = await newBundle([entOk, entBad]);
      const detail = await request(holder, bundleId);
      await decide(ownerA, itemOf(detail, entOk), { decision: "approved" });
      await decide(ownerB, itemOf(detail, entBad), { decision: "approved" });
      const [bundleGrant] = await bundleGrantsOf(holder);
      if (!bundleGrant) throw new Error("The package was not granted");

      const grantOf = async (ent: string) =>
        (
          await tdb.ownerDb
            .selectFrom("access_grant")
            .select("id")
            .where("person_id", "=", String(holder.personId))
            .where("entitlement_id", "=", ent)
            .executeTakeFirstOrThrow()
        ).id;
      const okGrant = await grantOf(entOk);
      const badGrant = await grantOf(entBad);
      const okObject = await tdb.ownerDb
        .selectFrom("entitlement")
        .select("external_ref")
        .where("id", "=", entOk)
        .executeTakeFirstOrThrow();
      const connector = new FakeConnector({
        accounts: [{ externalId: holder.login, login: holder.login }],
        groups: { [(okObject.external_ref as { object: string }).object]: "Ok group" },
      });
      const deps = {
        resolveConnector: () => connector,
        reconcileConfig: { systems: [{ code: "req-gl", reconcileCeiling: "enforce" as const }] },
        notify,
        outbox,
      };
      const ctx = {
        db: tdb.appDb,
        clock,
        signal: new AbortController().signal,
        attempt: 1,
        retryCount: 0,
        retryLimit: 0,
      };
      for (const grantId of [okGrant, badGrant]) {
        const row = await tdb.ownerDb
          .selectFrom("outbox_task")
          .select(["id", "idempotency_key"])
          .where("operation", "=", "sync_grant")
          .where("grant_id", "=", grantId)
          .executeTakeFirstOrThrow();
        const task = {
          id: row.id,
          operation: "sync_grant",
          grantId,
          idempotencyKey: row.idempotency_key,
        } as OutboxTaskFor<"sync_grant">;
        const outcome = await executeSyncGrant(ctx, task, deps).then(
          () => "done" as const,
          async (error: unknown) => {
            if (!(error instanceof TaskError) || error.kind !== "permanent") throw error;
            await tdb.appDb
              .transaction()
              .execute((trx) => failSyncGrant(trx, task, error, deps, ctx));
            return "failed" as const;
          },
        );
        // The worker closes the task the way the run ended.
        await tdb.ownerDb
          .updateTable("outbox_task")
          .set({ status: outcome })
          .where("id", "=", row.id)
          .execute();
      }

      const read = await getBundleGrant(tdb.appDb, holder, Number(bundleGrant.id), { clock });
      expect(read.state).toBe("partial_failed");
      expect(
        Object.fromEntries(
          read.components.map((c) => [String(c.grantId), [c.grantStatus, c.state]]),
        ),
      ).toEqual({ [okGrant]: ["active", "applied"], [badGrant]: ["failed", "failed"] });
      expect((await itemsOf(detail.id)).map((item) => [item.entitlement_id, item.status])).toEqual([
        [entOk, "provisioned"],
        [entBad, "failed"],
      ]);

      const jobsBefore = await tdb.ownerDb
        .selectFrom("outbox_task")
        .select(["grant_id"])
        .where("operation", "=", "sync_grant")
        .where("grant_id", "in", [okGrant, badGrant])
        .execute();
      await retryGrant(tdb.appDb, admin, Number(badGrant), { clock, outbox });
      const jobsAfter = await tdb.ownerDb
        .selectFrom("outbox_task")
        .select(["grant_id"])
        .where("operation", "=", "sync_grant")
        .where("grant_id", "in", [okGrant, badGrant])
        .execute();
      const count = (rows: { grant_id: string | null }[], id: string) =>
        rows.filter((row) => row.grant_id === id).length;
      expect(count(jobsAfter, okGrant)).toBe(count(jobsBefore, okGrant));
      expect(count(jobsAfter, badGrant)).toBe(count(jobsBefore, badGrant) + 1);
      const retried = await getBundleGrant(tdb.appDb, holder, Number(bundleGrant.id), { clock });
      expect(retried.state).toBe("provisioning");
      await assertSourceInvariants(tdb.ownerDb, LADDER);
    });
  });

  describe("T12 term and extension", () => {
    it("takes the intersection of the item terms", async () => {
      const holder = await createUser("term");
      const short = await createEntitlement({
        owner: ownerA,
        term: { defaultDays: 20, maxDays: 40 },
      });
      const long = await createEntitlement({
        owner: ownerB,
        term: { defaultDays: 30, maxDays: 90 },
      });
      const forever = await createEntitlement({ owner: ownerA, term: "perpetual" });
      const bundleId = await newBundle([short, long, forever]);
      const body = (extra: object) =>
        createBundleRequest(
          tdb.appDb,
          holder,
          { bundleId, justification: JUSTIFICATION, ...extra },
          { clock, notify, outbox },
        );

      const tooLong = await refusalOf(() =>
        body({ requestedUntil: new Date(clock.now().getTime() + 60 * DAY).toISOString() }),
      );
      expect(tooLong.details?.issues).toEqual([
        { path: "requestedUntil", message: "Duration exceeds the maximum of 40 days" },
      ]);
      const perpetual = await refusalOf(() => body({ perpetual: true }));
      expect(perpetual.details?.issues).toEqual([
        { path: "perpetual", message: "This access requires an expiry date" },
      ]);
      const detail = await body({});
      const expected = new Date(clock.now().getTime() + 20 * DAY).toISOString();
      expect(detail.items.map((item) => item.requestedUntil)).toEqual([
        expected,
        expected,
        expected,
      ]);
    });

    it("extends the package and its live sources and leaves a released source", async () => {
      const holder = await createUser("extend");
      const entKept = await createEntitlement({ owner: ownerA });
      const entReleased = await createEntitlement({ owner: ownerB });
      const bundleId = await newBundle([entKept, entReleased]);
      const items = [entKept, entReleased];
      const expiresAt = new Date(clock.now().getTime() + 5 * DAY);
      const requestRow = await tdb.ownerDb
        .insertInto("request")
        .values({
          kind: "access",
          author_id: String(holder.personId),
          beneficiary_id: String(holder.personId),
          justification: JUSTIFICATION,
          status: "in_progress",
          bundle_id: String(bundleId),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const components: BundleComponentInput[] = [];
      for (const ent of items) {
        const row = await tdb.ownerDb
          .insertInto("request_item")
          .values({
            request_id: requestRow.id,
            entitlement_id: ent,
            status: "approved",
            requested_until: expiresAt,
          })
          .returning("id")
          .executeTakeFirstOrThrow();
        components.push({ entitlementId: ent, requestItemId: row.id, level: null });
      }
      const sources = (trx: Transaction<DB>) => ({
        now: clock.now(),
        clock,
        record: (input: Parameters<typeof audit>[2]) =>
          audit(trx, { kind: "system", login: "system" }, input, { clock }),
        outbox,
        requestedBy: null,
      });
      const activation = await tdb.appDb.transaction().execute((trx) =>
        activateBundle(
          trx,
          {
            requestId: requestRow.id,
            personId: String(holder.personId),
            bundleId: String(bundleId),
            expiresAt,
            components,
          },
          sources(trx),
        ),
      );
      const kept = activation.components.find((c) => c.entitlementId === entKept)?.grantId ?? "";
      const released =
        activation.components.find((c) => c.entitlementId === entReleased)?.grantId ?? "";
      await tdb.ownerDb
        .updateTable("access_grant")
        .set({ status: "active" })
        .where("id", "in", [kept, released])
        .execute();
      await tdb.appDb.transaction().execute((trx) =>
        releaseSources(
          trx,
          {
            grantId: released,
            scope: "all",
            cause: { reason: "manual", comment: "Removed by the owner" },
          },
          sources(trx),
        ),
      );

      const until = new Date(clock.now().getTime() + 60 * DAY);
      const extension = await requestBundleExtension(
        tdb.appDb,
        holder,
        Number(activation.bundleGrantId),
        { requestedUntil: until.toISOString(), justification: JUSTIFICATION },
        { clock, notify, outbox },
      );
      expect(extension.items.map((item) => [item.kind, String(item.grantId)])).toEqual([
        ["extension", kept],
      ]);
      const before = await getBundleGrant(tdb.appDb, holder, Number(activation.bundleGrantId), {
        clock,
      });
      expect(before.pendingExtensionRequestId).toBe(extension.id);
      expect(before.canExtend).toBe(false);

      const [item] = extension.items;
      if (!item) throw new Error("No extension item");
      const decided = await decide(ownerA, item.id, { decision: "approved" });
      expect(decided.decidedItemIds).toEqual([item.id]);

      const bundleGrant = await tdb.ownerDb
        .selectFrom("bundle_grant")
        .select("expires_at")
        .where("id", "=", activation.bundleGrantId)
        .executeTakeFirstOrThrow();
      expect(bundleGrant.expires_at?.toISOString()).toBe(until.toISOString());
      const holds = await tdb.ownerDb
        .selectFrom("access_grant_source")
        .innerJoin("access_grant", "access_grant.id", "access_grant_source.grant_id")
        .select([
          "access_grant_source.grant_id",
          "access_grant_source.expires_at",
          "access_grant_source.released_at",
          "access_grant.expires_at as grant_expires_at",
        ])
        .where("access_grant_source.bundle_grant_id", "=", activation.bundleGrantId)
        .execute();
      const hold = (grantId: string) => holds.find((row) => row.grant_id === grantId);
      expect(hold(kept)?.expires_at?.toISOString()).toBe(until.toISOString());
      expect(hold(kept)?.grant_expires_at?.toISOString()).toBe(until.toISOString());
      expect(hold(released)?.released_at).not.toBeNull();
      expect(hold(released)?.expires_at?.toISOString()).toBe(expiresAt.toISOString());
      const audited = await tdb.ownerDb
        .selectFrom("audit_event")
        .select("action")
        .where("object_type", "=", "bundle_grant")
        .where("object_id", "=", activation.bundleGrantId)
        .where("action", "=", "bundle_grant.extended")
        .execute();
      expect(audited).toHaveLength(1);
      await assertSourceInvariants(tdb.ownerDb, LADDER);
    });

    it("cancels passed extension terms on approval and cancels open package extensions on closeBundleGrant", async () => {
      const holder = await createUser("ext-edge");
      const entShared = await createEntitlement({ owner: ownerA });
      const entSole = await createEntitlement({ owner: ownerB });
      const primaryBundle = await newBundle([entShared, entSole]);
      const secondaryBundle = await newBundle([entShared]);
      const start = clock.now().getTime();

      const grant = await request(holder, primaryBundle);
      await decide(ownerA, itemOf(grant, entShared), { decision: "approved" });
      await decide(ownerB, itemOf(grant, entSole), { decision: "approved" });
      const other = await request(holder, secondaryBundle);
      await decide(ownerA, itemOf(other, entShared), { decision: "approved" });

      const grants = await bundleGrantsOf(holder);
      const primaryGrant = grants.find((row) => row.bundle_id === String(primaryBundle));
      const secondaryGrant = grants.find((row) => row.bundle_id === String(secondaryBundle));
      if (!primaryGrant || !secondaryGrant) throw new Error("Package grants were not created");

      await tdb.ownerDb
        .updateTable("access_grant")
        .set({ status: "active" })
        .where("person_id", "=", String(holder.personId))
        .execute();
      const keptExpiry = new Date(start + 10 * DAY);
      const laterExpiry = new Date(start + 15 * DAY);
      await tdb.ownerDb
        .updateTable("bundle_grant")
        .set({ expires_at: keptExpiry })
        .where("id", "=", primaryGrant.id)
        .execute();
      await tdb.ownerDb
        .updateTable("bundle_grant")
        .set({ expires_at: laterExpiry })
        .where("id", "=", secondaryGrant.id)
        .execute();

      try {
        // An extension approved after its requested_until passed cancels with term_passed and keeps the grant expiry.
        const passedUntil = new Date(start + 5 * DAY);
        const passedExt = await requestBundleExtension(
          tdb.appDb,
          holder,
          Number(primaryGrant.id),
          { requestedUntil: passedUntil.toISOString(), justification: JUSTIFICATION },
          { clock, notify, outbox },
        );
        clock.set(new Date(start + 6 * DAY).toISOString());
        await decide(ownerA, itemOf(passedExt, entShared), { decision: "approved" });
        const lastPassed = await decide(ownerB, itemOf(passedExt, entSole), {
          decision: "approved",
        });
        expect(lastPassed.decidedItemIds).toEqual([]);
        expect(
          (await itemsOf(passedExt.id)).map((item) => [item.status, item.cancel_reason]),
        ).toEqual([
          ["cancelled", "term_passed"],
          ["cancelled", "term_passed"],
        ]);
        const primaryAfterPassed = await tdb.ownerDb
          .selectFrom("bundle_grant")
          .select("expires_at")
          .where("id", "=", primaryGrant.id)
          .executeTakeFirstOrThrow();
        expect(primaryAfterPassed.expires_at?.toISOString()).toBe(keptExpiry.toISOString());

        // Closing a package cancels its own pending extension items (including on shared grants),
        // without touching a pending extension of another active package on the same shared grant.
        const otherExt = await requestBundleExtension(
          tdb.appDb,
          holder,
          Number(secondaryGrant.id),
          {
            requestedUntil: new Date(start + 25 * DAY).toISOString(),
            justification: JUSTIFICATION,
          },
          { clock, notify, outbox },
        );
        await revokeBundleGrant(
          tdb.appDb,
          admin,
          Number(primaryGrant.id),
          { comment: "Closing primary package" },
          { clock, outbox, notify },
        );
        expect((await itemsOf(otherExt.id)).map((item) => item.status)).toEqual(["pending"]);
        await decide(ownerA, itemOf(otherExt, entShared), {
          decision: "rejected",
          comment: "Cancel other",
        });

        // Finish the sole grant's revocation so primary can be re-granted for the shared cancellation check.
        await tdb.ownerDb
          .updateTable("access_grant")
          .set({ status: "revoked", revoked_at: clock.now(), revoke_reason: "manual" })
          .where("person_id", "=", String(holder.personId))
          .where("entitlement_id", "=", entSole)
          .where("status", "=", "revoking")
          .execute();

        // Re-grant primary and verify closing it cancels its own pending extension on the shared grant.
        const primaryAgain = await request(holder, primaryBundle);
        await decide(ownerA, itemOf(primaryAgain, entShared), { decision: "approved" });
        await decide(ownerB, itemOf(primaryAgain, entSole), { decision: "approved" });
        const activeAgain = (await bundleGrantsOf(holder)).find(
          (row) => row.bundle_id === String(primaryBundle) && row.status === "active",
        );
        if (!activeAgain) throw new Error("Primary package was not re-granted");
        await tdb.ownerDb
          .updateTable("access_grant")
          .set({ status: "active" })
          .where("person_id", "=", String(holder.personId))
          .where("status", "=", "pending")
          .execute();
        await tdb.ownerDb
          .updateTable("bundle_grant")
          .set({ expires_at: keptExpiry })
          .where("id", "=", activeAgain.id)
          .execute();
        const primaryExt = await requestBundleExtension(
          tdb.appDb,
          holder,
          Number(activeAgain.id),
          {
            requestedUntil: new Date(start + 25 * DAY).toISOString(),
            justification: JUSTIFICATION,
          },
          { clock, notify, outbox },
        );
        await revokeBundleGrant(
          tdb.appDb,
          admin,
          Number(activeAgain.id),
          { comment: "Closing active package with extension" },
          { clock, outbox, notify },
        );
        expect(
          (await itemsOf(primaryExt.id)).map((item) => [item.status, item.cancel_reason]),
        ).toEqual([
          ["cancelled", "grant_revoked"],
          ["cancelled", "grant_revoked"],
        ]);
        const closedReq = await tdb.ownerDb
          .selectFrom("request")
          .select("status")
          .where("id", "=", String(primaryExt.id))
          .executeTakeFirstOrThrow();
        expect(closedReq.status).toBe("cancelled");
        await assertSourceInvariants(tdb.ownerDb, LADDER);
      } finally {
        clock.set(new Date(start).toISOString());
      }
    });
  });

  describe("T13 recipient state", () => {
    it("masks conflicts and catalog markers of a recipient the caller may not see", async () => {
      const holder = await createUser("held");
      const pending = await createUser("pending");
      const entA = await createEntitlement({ owner: ownerA });
      const bundleId = await newBundle([entA]);
      const held = await request(holder, bundleId);
      await decide(ownerA, itemOf(held, entA), { decision: "approved" });
      const open = await request(pending, bundleId);

      await configure({ accessVisibility: "owners_admins", requestVisibility: "all" });
      for (const recipient of [holder, pending]) {
        const masked = await refusalOf(() => request(requester, bundleId, recipient));
        expect(masked.code).toBe("conflict");
        expect(masked.details).toEqual({ reason: "request_unavailable" });
      }
      const own = await refusalOf(() => request(holder, bundleId));
      expect(own.details?.reason).toBe("bundle_already_granted");
      const repeated = await refusalOf(() => request(pending, bundleId));
      expect(repeated.details).toMatchObject({ reason: "already_requested", requestId: open.id });

      await tdb.ownerDb
        .updateTable("access_grant")
        .set({ status: "active" })
        .where("person_id", "=", String(holder.personId))
        .execute();
      const visible = await listCatalogBundles(tdb.appDb, admin, { for: holder.personId });
      expect(visible.items.find((item) => item.id === bundleId)?.componentsHeld).toBe(1);

      await configure({ requestVisibility: "participants" });
      for (const recipient of [holder, pending]) {
        const catalog = await listCatalogBundles(tdb.appDb, requester, { for: recipient.personId });
        const entry = catalog.items.find((item) => item.id === bundleId);
        expect(entry).toBeDefined();
        expect(entry?.heldBundleGrantId).toBeUndefined();
        expect(entry?.pendingRequestId).toBeUndefined();
        expect(entry?.componentsHeld).toBe(0);
      }
      const ownCatalog = await listCatalogBundles(tdb.appDb, holder, {});
      expect(
        ownCatalog.items.find((item) => item.id === bundleId)?.heldBundleGrantId,
      ).toBeDefined();
      await configure({ accessVisibility: "all", requestVisibility: "all" });
    });

    it("derives package grant state from visible components for a non-holder non-admin viewer", async () => {
      const holder = await createUser("vis-state");
      const entVisible = await createEntitlement({ owner: ownerA });
      const entHidden = await createEntitlement({ owner: ownerB });
      const bundleId = await newBundle([entVisible, entHidden]);
      const detail = await request(holder, bundleId);
      await decide(ownerA, itemOf(detail, entVisible), { decision: "approved" });
      await decide(ownerB, itemOf(detail, entHidden), { decision: "approved" });
      const [bundleGrant] = await bundleGrantsOf(holder);
      if (!bundleGrant) throw new Error("The package was not granted");

      await tdb.ownerDb
        .updateTable("access_grant")
        .set({ status: "active" })
        .where("person_id", "=", String(holder.personId))
        .where("entitlement_id", "=", entVisible)
        .execute();
      await tdb.ownerDb
        .updateTable("access_grant")
        .set({ status: "failed" })
        .where("person_id", "=", String(holder.personId))
        .where("entitlement_id", "=", entHidden)
        .execute();

      await configure({ accessVisibility: "owners_admins" });
      try {
        const viewerRead = await getBundleGrant(tdb.appDb, ownerA, Number(bundleGrant.id), {
          clock,
        });
        expect(viewerRead.components.map((component) => component.entitlement.id)).toEqual([
          Number(entVisible),
        ]);
        expect(viewerRead.state).toBe("active");

        const holderRead = await getBundleGrant(tdb.appDb, holder, Number(bundleGrant.id), {
          clock,
        });
        expect(holderRead.state).toBe("partial_failed");
      } finally {
        await configure({ accessVisibility: "all" });
      }
    });
  });

  describe("service identity package requests", () => {
    it("exempts the owner from request_for_others and rejects derived-system components with the same code as regular requests", async () => {
      await configure({
        serviceIdentitiesEnabled: true,
        requestVisibility: "participants",
        requestForOthers: "admins",
      });
      try {
        const serviceIdentity = await createServiceIdentity(
          tdb.appDb,
          ownerA,
          {
            login: `svc-bundle-${++seq}`,
            fullName: "Bundle Service Identity",
            purpose: "CI access package test",
          },
          { clock },
        );
        await tdb.ownerDb
          .insertInto("external_account")
          .values({
            system_id: systemId,
            external_id: `gl-svc-${serviceIdentity.id}`,
            login: serviceIdentity.login,
            person_id: String(serviceIdentity.id),
          })
          .execute();
        const vpnSystemId = (
          await tdb.ownerDb
            .insertInto("target_system")
            .values({
              code: `req-vpn-${++seq}`,
              name: "Request VPN",
              connector_type: "vpn",
              mark: 1,
            })
            .returning("id")
            .executeTakeFirstOrThrow()
        ).id;
        await tdb.ownerDb
          .insertInto("external_account")
          .values({
            system_id: vpnSystemId,
            external_id: `vpn-svc-${serviceIdentity.id}`,
            login: serviceIdentity.login,
            person_id: String(serviceIdentity.id),
          })
          .execute();
        const vpnEntId = (
          await tdb.ownerDb
            .insertInto("entitlement")
            .values({
              system_id: vpnSystemId,
              code: `req-vpn-ent-${++seq}`,
              name: "VPN Endpoint",
              external_ref: JSON.stringify({ object: "wg0" }),
              approval_class: "standard",
              approvals_required: 1,
              term_policy: "fixed",
              default_term_days: 30,
              max_term_days: 90,
            })
            .returning("id")
            .executeTakeFirstOrThrow()
        ).id;
        const linkedGitLabEntId = await createEntitlement({ owner: ownerB });
        const derivedBundleId = await newBundle([linkedGitLabEntId, vpnEntId]);
        const linkedOnlyBundleId = await newBundle([linkedGitLabEntId]);

        const regularRefusal = await refusalOf(() =>
          createRequest(
            tdb.appDb,
            ownerA,
            {
              beneficiaryId: serviceIdentity.id,
              justification: JUSTIFICATION,
              items: [{ entitlementId: Number(vpnEntId) }],
            },
            { clock, notify, outbox },
          ),
        );
        const bundleRefusal = await refusalOf(() =>
          createBundleRequest(
            tdb.appDb,
            ownerA,
            {
              beneficiaryId: serviceIdentity.id,
              bundleId: derivedBundleId,
              justification: JUSTIFICATION,
            },
            { clock, notify, outbox },
          ),
        );
        expect(bundleRefusal.code).toBe(regularRefusal.code);
        expect(bundleRefusal.details?.reason).toBe(regularRefusal.details?.reason);
        expect(bundleRefusal.details?.reason).toBe("service_account_missing");

        const strangerRefusal = await refusalOf(() =>
          createBundleRequest(
            tdb.appDb,
            requester,
            {
              beneficiaryId: serviceIdentity.id,
              bundleId: linkedOnlyBundleId,
              justification: JUSTIFICATION,
            },
            { clock, notify, outbox },
          ),
        );
        expect(strangerRefusal.code).toBe("forbidden");
        expect(strangerRefusal.details?.reason).toBe("request_for_others_closed");

        const allowed = await createBundleRequest(
          tdb.appDb,
          ownerA,
          {
            beneficiaryId: serviceIdentity.id,
            bundleId: linkedOnlyBundleId,
            justification: JUSTIFICATION,
          },
          { clock, notify, outbox },
        );
        expect(allowed.beneficiary.id).toBe(serviceIdentity.id);
        expect(allowed.bundle?.id).toBe(linkedOnlyBundleId);
      } finally {
        await configure({
          serviceIdentitiesEnabled: false,
          requestVisibility: "all",
          requestForOthers: "all",
        });
      }
    });
  });
});
