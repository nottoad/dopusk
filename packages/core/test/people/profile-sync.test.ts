import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { loadConfig } from "@dopusk/config";
import type { ExternalObject } from "@dopusk/connector-kit";
import { createApiBoss, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { KyselyPlugin, QueryId } from "kysely";
import { sql } from "kysely";
import {
  applySystemSnapshot,
  createOutbox,
  createRequest,
  evaluateOidcSignIn,
  resendInvite,
  syncSignInPersonProfile,
  updatePerson,
} from "../../src/index";
import { syncPersonProfiles } from "../../src/people/sync";
import { holdTransaction, openNamedDb, waitForLockWait } from "../locks";

const IDENTITY_SYSTEM = "keycloak-idp";

interface PersonSeed {
  login: string;
  fullName?: string;
  email?: string | null;
  title?: string | null;
  team?: string | null;
  kind?: "employee" | "guest" | "legacy" | "service";
  disabled?: boolean;
}

// Runs the hook right after the sync's "is this address held by another person" read returns,
// before it writes, so a competing writer can claim the address in that window.
function afterOwnershipCheck(hook: () => Promise<void>): KyselyPlugin {
  const checks = new Set<QueryId>();
  return {
    transformQuery({ node, queryId }) {
      const query = JSON.stringify(node);
      if (
        node.kind === "SelectQueryNode" &&
        query.includes('"name":"person"') &&
        query.includes('"name":"email"') &&
        query.includes('"employee"')
      ) {
        checks.add(queryId);
      }
      return node;
    },
    async transformResult({ result, queryId }) {
      if (checks.delete(queryId)) {
        await hook();
      }
      return result;
    },
  };
}

function pauseAfterPersonLock(personId: string, hook: () => Promise<void>): KyselyPlugin {
  const queries = new Set<QueryId>();
  return {
    transformQuery({ node, queryId }) {
      const query = JSON.stringify(node);
      if (
        node.kind === "SelectQueryNode" &&
        query.includes('"name":"person"') &&
        query.includes('"modifier":"ForUpdate"')
      ) {
        queries.add(queryId);
      }
      return node;
    },
    async transformResult({ result, queryId }) {
      if (queries.delete(queryId) && result.rows.some((row) => row.id === personId)) {
        await hook();
      }
      return result;
    },
  };
}

describe("person profile follows the identity provider account on every snapshot", () => {
  let tdb: TestDatabase;
  let systemId: string;
  const clock = new ManualClock("2026-12-07T10:00:00.000Z");

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
    const system = await tdb.ownerDb
      .insertInto("target_system")
      .values({ code: IDENTITY_SYSTEM, name: "Keycloak IdP", connector_type: "keycloak", mark: 0 })
      .returning("id")
      .executeTakeFirstOrThrow();
    systemId = system.id;
  }, 120_000);

  afterAll(async () => {
    await tdb?.stop();
  }, 60_000);

  async function seedLinkedPerson(externalId: string, seed: PersonSeed): Promise<string> {
    const person = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: seed.login,
        full_name: seed.fullName ?? seed.login,
        email: seed.email ?? null,
        title: seed.title ?? null,
        team: seed.team ?? null,
        kind: seed.kind ?? "employee",
        status: seed.disabled ? "disabled" : "active",
        disabled_at: seed.disabled ? new Date("2026-11-01T00:00:00.000Z") : null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: systemId,
        external_id: externalId,
        login: seed.login,
        person_id: person.id,
        created_by_dopusk: false,
      })
      .execute();
    return person.id;
  }

  function account(externalId: string, attrs: Record<string, unknown>): ExternalObject {
    return {
      kind: "account",
      externalId,
      name: externalId,
      attrs: { login: externalId, ...attrs },
    };
  }

  async function snapshot(
    accounts: ExternalObject[],
    extra: { nameFormat?: "lastFirst" | "firstLast" } = {},
  ) {
    const input = {
      systemId,
      systemCode: IDENTITY_SYSTEM,
      identitySystemCode: IDENTITY_SYSTEM,
      objects: accounts,
      membersByGroup: new Map(),
      clock,
      ...extra,
    };
    return applySystemSnapshot(tdb.appDb, input);
  }

  async function personOf(id: string) {
    return tdb.ownerDb
      .selectFrom("person")
      .select(["email", "full_name", "title", "team"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
  }

  async function syncedEmailOf(externalId: string): Promise<string | null> {
    const row = await tdb.ownerDb
      .selectFrom("external_account")
      .select("synced_email")
      .where("system_id", "=", systemId)
      .where("external_id", "=", externalId)
      .executeTakeFirstOrThrow();
    return row.synced_email;
  }

  async function profileEvents(personId: string) {
    return tdb.ownerDb
      .selectFrom("audit_event")
      .selectAll()
      .where("action", "=", "person.updated")
      .where("object_type", "=", "person")
      .where("object_id", "=", personId)
      .orderBy("id")
      .execute();
  }

  async function changedFields(personId: string): Promise<string[]> {
    const events = await profileEvents(personId);
    expect(events).toHaveLength(1);
    const details = events[0]?.details as { after?: Record<string, unknown> } | undefined;
    return Object.keys(details?.after ?? {});
  }

  it("writes a confirmed address that appeared later and records one system person.updated event", async () => {
    const personId = await seedLinkedPerson("kc-late", { login: "pat.late", fullName: "Pat Late" });

    await snapshot([account("kc-late", { email: "Pat.Late@Example.com", emailVerified: true })]);

    expect((await personOf(personId)).email).toBe("pat.late@example.com");
    expect(await syncedEmailOf("kc-late")).toBe("pat.late@example.com");
    const events = await profileEvents(personId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      actor_kind: "system",
      actor_login: "system",
      details: {
        login: "pat.late",
        source: "identity_account",
        systemCode: IDENTITY_SYSTEM,
        accountExternalId: "kc-late",
        before: { email: null },
        after: { email: "pat.late@example.com" },
      },
    });
  });

  it("replaces a stale address with the confirmed one from the account", async () => {
    const personId = await seedLinkedPerson("kc-moved", {
      login: "mo.moved",
      email: "old.address@example.com",
    });

    await snapshot([
      account("kc-moved", { email: "new.address@example.com", emailVerified: true }),
    ]);

    expect((await personOf(personId)).email).toBe("new.address@example.com");
    const events = await profileEvents(personId);
    expect(events).toHaveLength(1);
    expect(events[0]?.details).toMatchObject({
      before: { email: "old.address@example.com" },
      after: { email: "new.address@example.com" },
    });
  });

  it("never copies an unverified or empty address and never matches a person by it", async () => {
    const unverifiedId = await seedLinkedPerson("kc-unverified", {
      login: "una.unverified",
      email: "keep.una@example.com",
      fullName: "Una Unverified",
    });
    const emptyId = await seedLinkedPerson("kc-empty", {
      login: "emi.empty",
      email: "keep.emi@example.com",
      fullName: "Emi Empty",
    });
    const absentId = await seedLinkedPerson("kc-absent", { login: "abe.absent" });
    await tdb.ownerDb
      .insertInto("person")
      .values({ login: "holder-of-unverified", full_name: "Holder", email: "held@example.com" })
      .execute();

    // Every account also changes its name, so an event proves the sync ran for that person.
    await snapshot([
      account("kc-unverified", {
        email: "unverified.new@example.com",
        emailVerified: false,
        firstName: "Una",
        lastName: "Renamed",
      }),
      account("kc-empty", {
        email: "  ",
        emailVerified: true,
        firstName: "Emi",
        lastName: "Renamed",
      }),
      account("kc-absent", { emailVerified: true, firstName: "Abe", lastName: "Renamed" }),
      account("kc-matches-by-unverified-email", {
        email: "held@example.com",
        emailVerified: false,
      }),
    ]);

    expect((await personOf(unverifiedId)).email).toBe("keep.una@example.com");
    expect((await personOf(emptyId)).email).toBe("keep.emi@example.com");
    expect((await personOf(absentId)).email).toBeNull();
    for (const [id, name] of [
      [unverifiedId, "Renamed Una"],
      [emptyId, "Renamed Emi"],
      [absentId, "Renamed Abe"],
    ] as const) {
      expect((await personOf(id)).full_name).toBe(name);
      expect(await changedFields(id)).toEqual(["fullName"]);
    }
    const unmatched = await tdb.ownerDb
      .selectFrom("external_account")
      .select("person_id")
      .where("system_id", "=", systemId)
      .where("external_id", "=", "kc-matches-by-unverified-email")
      .executeTakeFirstOrThrow();
    expect(unmatched.person_id).toBeNull();
  });

  it("skips an address that belongs to another person without failing the snapshot", async () => {
    const owner = await tdb.ownerDb
      .insertInto("person")
      .values({ login: "taken.owner", full_name: "Taken Owner", email: "taken@example.com" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const personId = await seedLinkedPerson("kc-conflict", {
      login: "cora.conflict",
      fullName: "Cora Conflict",
    });
    const otherId = await seedLinkedPerson("kc-after-conflict", { login: "olly.other" });

    const result = await snapshot([
      account("kc-conflict", {
        email: "Taken@Example.com",
        emailVerified: true,
        firstName: "Cora",
        lastName: "Renamed",
      }),
      account("kc-after-conflict", { email: "olly.other@example.com", emailVerified: true }),
    ]);

    expect(result.counts).toMatchObject({ peopleUpdated: 2, peopleEmailConflicts: 1 });
    expect((await personOf(personId)).email).toBeNull();
    expect(await syncedEmailOf("kc-conflict")).toBeNull();
    expect((await personOf(personId)).full_name).toBe("Renamed Cora");
    expect((await personOf(owner.id)).email).toBe("taken@example.com");
    expect((await personOf(otherId)).email).toBe("olly.other@example.com");
    expect(await changedFields(personId)).toEqual(["fullName"]);
  });

  it("does not write audit events when a repeated snapshot changes nothing", async () => {
    const personId = await seedLinkedPerson("kc-repeat", { login: "rita.repeat" });
    const accounts = [
      account("kc-repeat", {
        email: "rita.repeat@example.com",
        emailVerified: true,
        firstName: "Rita",
        lastName: "Repeat",
        title: "Analyst",
        team: "Data",
      }),
    ];

    const first = await snapshot(accounts);
    const second = await snapshot(accounts);

    expect(first.counts.peopleUpdated).toBe(1);
    expect(second.counts.peopleUpdated).toBe(0);
    expect(await profileEvents(personId)).toHaveLength(1);
  });

  it("writes the full name by the connection name format and keeps it when the account has no name", async () => {
    const lastFirstId = await seedLinkedPerson("kc-name-a", { login: "name.a", fullName: "Old A" });
    const firstLastId = await seedLinkedPerson("kc-name-b", { login: "name.b", fullName: "Old B" });
    const nameless = await seedLinkedPerson("kc-name-c", { login: "name.c", fullName: "Old C" });
    const names = { firstName: "Anna", lastName: "Ivanova" };

    await snapshot([account("kc-name-a", names), account("kc-name-c", { email: "" })]);
    await snapshot([account("kc-name-b", names)], { nameFormat: "firstLast" });

    expect((await personOf(lastFirstId)).full_name).toBe("Ivanova Anna");
    expect((await personOf(firstLastId)).full_name).toBe("Anna Ivanova");
    expect((await personOf(nameless)).full_name).toBe("Old C");
    expect((await profileEvents(lastFirstId))[0]?.details).toMatchObject({
      before: { fullName: "Old A" },
      after: { fullName: "Ivanova Anna" },
    });
    expect(await profileEvents(nameless)).toHaveLength(0);
  });

  it("deduplicates equal firstName and lastName on snapshot and leaves ordinary names untouched", async () => {
    const equalId = await seedLinkedPerson("kc-dup-equal", {
      login: "svc.sync",
      fullName: "svc-sync svc-sync",
      kind: "service",
    });
    const caseSpaceId = await seedLinkedPerson("kc-dup-case", {
      login: "svc.audit",
      fullName: "Svc-Audit SVC-AUDIT",
      kind: "service",
    });
    const internalWsId = await seedLinkedPerson("kc-dup-ws", {
      login: "svc.runner",
      fullName: "Bot Runner bot runner",
      kind: "service",
    });
    const firstLastDupId = await seedLinkedPerson("kc-dup-fl", {
      login: "svc.fl",
      fullName: "svc-fl svc-fl",
      kind: "service",
    });
    const singleFirstId = await seedLinkedPerson("kc-single-first", {
      login: "solo.first",
      fullName: "Old First",
    });
    const singleLastId = await seedLinkedPerson("kc-single-last", {
      login: "solo.last",
      fullName: "Old Last",
    });
    const ordinaryLastFirstId = await seedLinkedPerson("kc-ord-lf", {
      login: "elena.lf",
      fullName: "Petrova Elena",
    });
    const ordinaryFirstLastId = await seedLinkedPerson("kc-ord-fl", {
      login: "dmitry.fl",
      fullName: "Dmitry Sokolov",
    });
    const prefixDiffId = await seedLinkedPerson("kc-prefix-diff", {
      login: "prefix.diff",
      fullName: "Old Prefix",
    });

    await snapshot([
      account("kc-dup-equal", { firstName: "svc-sync", lastName: "svc-sync" }),
      account("kc-dup-case", { firstName: "  Svc-Audit  ", lastName: "  SVC-AUDIT\t" }),
      account("kc-dup-ws", { firstName: "  Bot   Runner  ", lastName: "bot runner" }),
      account("kc-single-first", { firstName: "SoloFirst", lastName: "   " }),
      account("kc-single-last", { firstName: " ", lastName: "SoloLast" }),
      account("kc-ord-lf", { firstName: "Elena", lastName: "Petrova" }),
      account("kc-prefix-diff", { firstName: "Anna", lastName: "Ann" }),
    ]);
    await snapshot(
      [
        account("kc-dup-fl", { firstName: "  svc-fl ", lastName: "SVC-FL" }),
        account("kc-ord-fl", { firstName: "Dmitry", lastName: "Sokolov" }),
      ],
      { nameFormat: "firstLast" },
    );

    expect((await personOf(equalId)).full_name).toBe("svc-sync");
    expect((await personOf(caseSpaceId)).full_name).toBe("Svc-Audit");
    expect((await personOf(internalWsId)).full_name).toBe("Bot Runner");
    expect((await personOf(firstLastDupId)).full_name).toBe("svc-fl");
    expect((await personOf(singleFirstId)).full_name).toBe("SoloFirst");
    expect((await personOf(singleLastId)).full_name).toBe("SoloLast");
    expect((await personOf(ordinaryLastFirstId)).full_name).toBe("Petrova Elena");
    expect((await personOf(ordinaryFirstLastId)).full_name).toBe("Dmitry Sokolov");
    expect((await personOf(prefixDiffId)).full_name).toBe("Ann Anna");

    expect((await profileEvents(equalId))[0]?.details).toMatchObject({
      before: { fullName: "svc-sync svc-sync" },
      after: { fullName: "svc-sync" },
    });
    expect((await profileEvents(caseSpaceId))[0]?.details).toMatchObject({
      before: { fullName: "Svc-Audit SVC-AUDIT" },
      after: { fullName: "Svc-Audit" },
    });
    expect(await profileEvents(ordinaryLastFirstId)).toHaveLength(0);
    expect(await profileEvents(ordinaryFirstLastId)).toHaveLength(0);

    const repeat = await snapshot([
      account("kc-dup-equal", { firstName: "svc-sync", lastName: "svc-sync" }),
    ]);
    expect(repeat.counts.peopleUpdated).toBe(0);
    expect(await profileEvents(equalId)).toHaveLength(1);
  });

  it("audits filling an empty title and team but leaves a filled one alone", async () => {
    const emptyId = await seedLinkedPerson("kc-fill-a", { login: "fill.a" });
    const filledId = await seedLinkedPerson("kc-fill-b", { login: "fill.b", title: "Keep Title" });

    await snapshot([
      account("kc-fill-a", { title: "Engineer", team: "Core" }),
      account("kc-fill-b", { title: "Other Title", team: "Platform" }),
    ]);

    expect(await personOf(emptyId)).toMatchObject({ title: "Engineer", team: "Core" });
    expect((await profileEvents(emptyId))[0]?.details).toMatchObject({
      source: "identity_account",
      before: { title: null, team: null },
      after: { title: "Engineer", team: "Core" },
    });
    expect(await personOf(filledId)).toMatchObject({ title: "Keep Title", team: "Platform" });
    expect((await profileEvents(filledId))[0]?.details).toMatchObject({
      before: { team: null },
      after: { team: "Platform" },
    });
  });

  it("does not touch a disabled person", async () => {
    const personId = await seedLinkedPerson("kc-disabled", {
      login: "dan.disabled",
      fullName: "Dan Disabled",
      disabled: true,
    });

    const result = await snapshot([
      account("kc-disabled", {
        email: "dan.disabled@example.com",
        emailVerified: true,
        firstName: "Dan",
        lastName: "Renamed",
        title: "Engineer",
        team: "Core",
      }),
    ]);

    expect(result.counts.peopleUpdated).toBe(0);
    expect(await personOf(personId)).toEqual({
      email: null,
      full_name: "Dan Disabled",
      title: null,
      team: null,
    });
    expect(await profileEvents(personId)).toHaveLength(0);
  });

  it("keeps the snapshot and the other fields when another writer takes the address after the check", async () => {
    const personId = await seedLinkedPerson("kc-race", { login: "rae.race", fullName: "Rae Race" });
    let raced = false;
    const racedDb = tdb.appDb.withPlugin(
      afterOwnershipCheck(async () => {
        if (raced) return;
        raced = true;
        await tdb.ownerDb
          .insertInto("person")
          .values({ login: "late.owner", full_name: "Late Owner", email: "raced@example.com" })
          .execute();
      }),
    );

    const result = await applySystemSnapshot(racedDb, {
      systemId,
      systemCode: IDENTITY_SYSTEM,
      identitySystemCode: IDENTITY_SYSTEM,
      objects: [
        account("kc-race", {
          login: "rae.race",
          email: "raced@example.com",
          emailVerified: true,
          firstName: "Rae",
          lastName: "Renamed",
        }),
      ],
      membersByGroup: new Map(),
      clock,
    });

    expect(raced).toBe(true);
    expect(result.counts).toMatchObject({ peopleUpdated: 1, peopleEmailConflicts: 1 });
    expect(await personOf(personId)).toMatchObject({ email: null, full_name: "Renamed Rae" });
    expect(await changedFields(personId)).toEqual(["fullName"]);
    const owner = await tdb.ownerDb
      .selectFrom("person")
      .select("email")
      .where("login", "=", "late.owner")
      .executeTakeFirstOrThrow();
    expect(owner.email).toBe("raced@example.com");
    const stored = await tdb.ownerDb
      .selectFrom("external_object")
      .select("external_id")
      .where("system_id", "=", systemId)
      .where("external_id", "=", "kc-race")
      .execute();
    expect(stored).toHaveLength(1);
  });

  it("does not wait for unrelated people or people in a non-identity system", async () => {
    await seedLinkedPerson("kc-quiet-candidate", {
      login: "quiet.candidate",
      fullName: "Quiet Candidate",
    });
    const unrelated = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "quiet.unrelated",
        full_name: "Unrelated Person",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const otherSystem = await tdb.ownerDb
      .insertInto("target_system")
      .values({
        code: "quiet-other",
        name: "Other System",
        connector_type: "gitlab",
        mark: 0,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const otherPerson = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "quiet.other",
        full_name: "Other Person",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: otherSystem.id,
        external_id: "quiet-other-account",
        person_id: otherPerson.id,
        created_by_dopusk: false,
      })
      .execute();
    const blockerDb = openNamedDb(tdb.appUrl, "quiet-unrelated-blocker");
    const snapshotDb = openNamedDb(tdb.appUrl, "quiet-unrelated-snapshot");
    const blocker = holdTransaction(blockerDb, async (trx) => {
      await trx
        .selectFrom("person")
        .select("id")
        .where("id", "in", [unrelated.id, otherPerson.id])
        .orderBy("id")
        .forUpdate()
        .execute();
    });
    let pending: ReturnType<typeof applySystemSnapshot> | undefined;
    try {
      await blocker.held;
      for (const [id, code, externalId] of [
        [systemId, IDENTITY_SYSTEM, "quiet-non-candidate"],
        [otherSystem.id, "quiet-other", "quiet-other-account"],
      ] as const) {
        let settled = false;
        pending = applySystemSnapshot(snapshotDb, {
          systemId: id,
          systemCode: code,
          identitySystemCode: IDENTITY_SYSTEM,
          objects: [account(externalId, {})],
          membersByGroup: new Map(),
          clock,
        });
        void pending.then(
          () => {
            settled = true;
          },
          () => {
            settled = true;
          },
        );
        expect(
          await waitForLockWait({
            observer: tdb.ownerDb,
            waiter: "quiet-unrelated-snapshot",
            blocker: "quiet-unrelated-blocker",
            settled: () => settled,
          }),
        ).toBe("settled");
        await pending;
      }
    } finally {
      blocker.release();
      await Promise.allSettled([blocker.done, pending]);
      await Promise.all([blockerDb.destroy(), snapshotDb.destroy()]);
    }
  }, 30_000);

  it("waits for an administrator edit before synchronizing and leaves a repeat unchanged", async () => {
    const externalId = "kc-admin-first";
    const personId = await seedLinkedPerson(externalId, {
      login: "admin.first",
      fullName: "Idp Name",
    });
    const adminDb = openNamedDb(tdb.appUrl, "admin-first-writer");
    const snapshotDb = openNamedDb(tdb.appUrl, "admin-first-snapshot");
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markHeld: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      markHeld = resolve;
    });
    const admin = updatePerson(
      adminDb.withPlugin(
        pauseAfterPersonLock(personId, async () => {
          markHeld();
          await gate;
        }),
      ),
      {
        kind: "user",
        userId: "admin-first",
        personId: 999,
        login: "admin.first.user",
        role: "admin",
      },
      Number(personId),
      { fullName: "Admin Edit" },
      { clock },
    );
    let pending: ReturnType<typeof applySystemSnapshot> | undefined;
    const input = {
      systemId,
      systemCode: IDENTITY_SYSTEM,
      identitySystemCode: IDENTITY_SYSTEM,
      objects: [account(externalId, { firstName: "Idp", lastName: "Name" })],
      membersByGroup: new Map(),
      nameFormat: "firstLast" as const,
      clock,
    };
    try {
      await Promise.race([held, admin]);
      let settled = false;
      pending = applySystemSnapshot(snapshotDb, input);
      void pending.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "admin-first-snapshot",
          blocker: "admin-first-writer",
          settled: () => settled,
        }),
      ).toBe("waited");
      release();
      await admin;
      expect((await pending).counts.peopleUpdated).toBe(1);
      expect((await personOf(personId)).full_name).toBe("Idp Name");
      expect((await profileEvents(personId)).map((event) => event.actor_kind)).toEqual([
        "user",
        "system",
      ]);
      expect((await applySystemSnapshot(snapshotDb, input)).counts.peopleUpdated).toBe(0);
      expect(await profileEvents(personId)).toHaveLength(2);
    } finally {
      release();
      await Promise.allSettled([admin, pending]);
      await Promise.all([adminDb.destroy(), snapshotDb.destroy()]);
    }
  }, 30_000);

  it("normalizes mixed-case email on direct syncPersonProfiles calls so imported first sign-in still matches", async () => {
    const personId = await seedLinkedPerson("kc-direct-mix", {
      login: "mix.direct",
      fullName: "Mix Direct",
    });
    const entitlement = await tdb.ownerDb
      .insertInto("entitlement")
      .values({
        system_id: systemId,
        code: "kc-direct-mix-ent",
        name: "Direct Mix Entitlement",
        external_ref: JSON.stringify({ object: "/direct-mix" }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.ownerDb
      .insertInto("access_grant")
      .values({
        person_id: personId,
        entitlement_id: entitlement.id,
        origin: "import",
        status: "active",
        valid_from: clock.now(),
      })
      .execute();

    const item = {
      personId,
      systemCode: IDENTITY_SYSTEM,
      accountExternalId: "kc-direct-mix",
      profile: {
        email: "  Mix.User@Example.COM  ",
        fullName: null,
        title: null,
        team: null,
      },
    };
    const first = await tdb.appDb
      .transaction()
      .execute((trx) => syncPersonProfiles(trx, [item], { clock }));
    const second = await tdb.appDb
      .transaction()
      .execute((trx) => syncPersonProfiles(trx, [item], { clock }));

    expect(first).toEqual({ updated: 1, emailConflicts: 0 });
    expect(second).toEqual({ updated: 0, emailConflicts: 0 });
    expect((await personOf(personId)).email).toBe("mix.user@example.com");
    expect(await syncedEmailOf("kc-direct-mix")).toBe("mix.user@example.com");
    expect(await profileEvents(personId)).toHaveLength(1);
    expect(
      await evaluateOidcSignIn(tdb.appDb, {
        action: "create-user",
        sub: "kc-direct-mix",
        email: "new.unverified@example.com",
        emailVerified: false,
        identitySystem: IDENTITY_SYSTEM,
        clock,
      }),
    ).toEqual({
      allowed: true,
      matchedStep: "external_account",
      personId,
    });
  });

  it("locks person before external_account when syncing a changed active profile", async () => {
    const personId = await seedLinkedPerson("kc-lock-order", {
      login: "lock.order",
      fullName: "Old Lock",
      email: "old.lock@example.com",
    });

    const blockerDb = openNamedDb(tdb.appUrl, "profile-sync-person-blocker");
    const snapshotDb = openNamedDb(tdb.appUrl, "profile-sync-snapshot", { lockTimeoutMs: 3_000 });

    let markPersonLocked: () => void = () => {};
    const personLocked = new Promise<void>((resolve) => {
      markPersonLocked = resolve;
    });
    let releaseProceed: () => void = () => {};
    const proceedGate = new Promise<void>((resolve) => {
      releaseProceed = resolve;
    });

    const blocker = blockerDb.transaction().execute(async (trx) => {
      await trx
        .selectFrom("person")
        .select("id")
        .where("id", "=", personId)
        .forUpdate()
        .executeTakeFirstOrThrow();
      markPersonLocked();
      await proceedGate;
      // Mirrors ensure_account / resend_invite / offboardPerson: person -> external_account.
      await trx
        .selectFrom("external_account")
        .select("id")
        .where("system_id", "=", systemId)
        .where("person_id", "=", personId)
        .forUpdate()
        .execute();
    });

    let snapshotSettled = false;
    let pendingSnapshot:
      | Promise<PromiseSettledResult<Awaited<ReturnType<typeof snapshot>>>>
      | undefined;
    try {
      await Promise.race([personLocked, blocker]);

      pendingSnapshot = Promise.allSettled([
        applySystemSnapshot(snapshotDb, {
          systemId,
          systemCode: IDENTITY_SYSTEM,
          identitySystemCode: IDENTITY_SYSTEM,
          objects: [
            account("kc-lock-order", {
              login: "lock.order",
              email: "new.lock@example.com",
              emailVerified: true,
              firstName: "New",
              lastName: "Lock",
            }),
          ],
          membersByGroup: new Map(),
          clock,
        }),
      ]).then(([outcome]) => {
        snapshotSettled = true;
        return outcome;
      });

      const wait = await waitForLockWait({
        observer: tdb.ownerDb,
        waiter: "profile-sync-snapshot",
        blocker: "profile-sync-person-blocker",
        settled: () => snapshotSettled,
      });
      expect(wait).toBe("waited");

      // Plain pre-reads hold AccessShareLock; FOR UPDATE or DML on external_account would hold
      // RowShareLock / RowExclusiveLock.
      const heldExternalAccountLocks = await sql<{ mode: string }>`
        SELECT l.mode
        FROM pg_locks l
        JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE a.application_name = 'profile-sync-snapshot'
          AND l.granted
          AND l.relation = 'external_account'::regclass
          AND l.mode <> 'AccessShareLock'
      `.execute(tdb.ownerDb);
      expect(heldExternalAccountLocks.rows).toEqual([]);

      releaseProceed();
      await blocker;
      const outcome = await pendingSnapshot;
      expect(outcome).toMatchObject({
        status: "fulfilled",
        value: { counts: { peopleUpdated: 1 } },
      });
      expect((await personOf(personId)).email).toBe("new.lock@example.com");
    } finally {
      releaseProceed();
      await Promise.allSettled([blocker, pendingSnapshot]);
      await Promise.all([blockerDb.destroy(), snapshotDb.destroy()]);
    }
  }, 30_000);

  it("serializes an administrator edit after the snapshot reads an unchanged profile", async () => {
    const externalId = "kc-profile-read-race";
    const personId = await seedLinkedPerson(externalId, {
      login: "profile.read.race",
      fullName: "Idp Name",
    });
    const changedPersonId = await seedLinkedPerson("kc-profile-read-other", {
      login: "profile.read.other",
      fullName: "Old Name",
    });
    const snapshotDb = openNamedDb(tdb.appUrl, "profile-read-snapshot");
    const adminDb = openNamedDb(tdb.appUrl, "profile-read-admin", { lockTimeoutMs: 8_000 });
    let markRead: () => void = () => {};
    const profileRead = new Promise<void>((resolve) => {
      markRead = resolve;
    });
    let releaseRead: () => void = () => {};
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const reads = new Map<QueryId, boolean>();
    let profileReads = 0;
    const plugin: KyselyPlugin = {
      transformQuery({ node, queryId }) {
        const query = JSON.stringify(node);
        if (
          node.kind === "SelectQueryNode" &&
          query.includes('"name":"person"') &&
          query.includes('"name":"full_name"') &&
          query.includes('"name":"status"')
        ) {
          reads.set(
            queryId,
            query.includes('"modifier":"ForUpdate"') ||
              query.includes('"modifier":"ForNoKeyUpdate"'),
          );
        }
        return node;
      },
      async transformResult({ result, queryId }) {
        const locked = reads.get(queryId);
        reads.delete(queryId);
        if (locked !== undefined && result.rows.some((row) => row.id === personId)) {
          profileReads += 1;
          if (locked || profileReads === 2) {
            markRead();
            await readGate;
          }
        }
        return result;
      },
    };
    const pendingSnapshot = applySystemSnapshot(snapshotDb.withPlugin(plugin), {
      systemId,
      systemCode: IDENTITY_SYSTEM,
      identitySystemCode: IDENTITY_SYSTEM,
      objects: [
        account(externalId, { firstName: "Idp", lastName: "Name" }),
        account("kc-profile-read-other", { firstName: "New", lastName: "Name" }),
      ],
      membersByGroup: new Map(),
      nameFormat: "firstLast",
      clock,
    });
    let pendingAdmin: ReturnType<typeof updatePerson> | undefined;
    try {
      await Promise.race([profileRead, pendingSnapshot]);
      let adminSettled = false;
      pendingAdmin = updatePerson(
        adminDb,
        {
          kind: "user",
          userId: "profile-read-admin",
          personId: 999,
          login: "profile.read.admin",
          role: "admin",
        },
        Number(personId),
        { fullName: "Admin Edit" },
        { clock },
      );
      void pendingAdmin.then(
        () => {
          adminSettled = true;
        },
        () => {
          adminSettled = true;
        },
      );
      const wait = await waitForLockWait({
        observer: tdb.ownerDb,
        waiter: "profile-read-admin",
        blocker: "profile-read-snapshot",
        settled: () => adminSettled,
      });
      expect(wait).toBe("waited");
      releaseRead();
      const result = await pendingSnapshot;
      await pendingAdmin;
      expect(result.counts.peopleUpdated).toBe(1);
      expect((await personOf(changedPersonId)).full_name).toBe("New Name");
      expect((await personOf(personId)).full_name).toBe("Admin Edit");
      expect((await profileEvents(personId)).at(-1)?.actor_kind).toBe("user");
    } finally {
      releaseRead();
      await Promise.allSettled([pendingSnapshot, pendingAdmin]);
      await Promise.all([snapshotDb.destroy(), adminDb.destroy()]);
    }
  }, 30_000);

  it("completes resendInvite while the snapshot waits for its person", async () => {
    const externalId = "kc-resend-fk";
    const personId = await seedLinkedPerson(externalId, {
      login: "resend.fk",
      fullName: "Resend Fk",
    });
    const config = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: IDENTITY_SYSTEM,
        DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
        DOPUSK_AUTH_SECRET: "core-resend-session-secret-32bytes",
        DOPUSK_OIDC_CLIENT_SECRET: "core-resend-oidc-secret-value",
      },
      {
        profile: "api",
        yaml: `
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
  identitySystem: keycloak-idp
systems:
  - code: keycloak-idp
    name: Keycloak IdP
    type: keycloak
    connection:
      baseUrl: https://idp.example.com
      realm: main
    secrets:
      clientSecret: KC_RESEND_TEST_SECRET
    reconcileCeiling: observe
`,
      },
    );
    const boss = createApiBoss(tdb.url);
    await boss.start();
    const writerDb = openNamedDb(tdb.appUrl, "resend-fk-writer");
    const snapshotDb = openNamedDb(tdb.appUrl, "resend-fk-snapshot");
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markHeld: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      markHeld = resolve;
    });
    const writer = resendInvite(
      writerDb.withPlugin(
        pauseAfterPersonLock(personId, async () => {
          markHeld();
          await gate;
        }),
      ),
      {
        kind: "user",
        userId: "resend-fk",
        personId: Number(personId),
        login: "resend.fk",
        role: "admin",
      },
      Number(personId),
      { config, outbox: createOutbox({ boss }), clock },
    );
    let pending: ReturnType<typeof applySystemSnapshot> | undefined;
    try {
      await Promise.race([held, writer]);
      let settled = false;
      pending = applySystemSnapshot(snapshotDb, {
        systemId,
        systemCode: IDENTITY_SYSTEM,
        identitySystemCode: IDENTITY_SYSTEM,
        objects: [account(externalId, {})],
        membersByGroup: new Map(),
        clock,
      });
      void pending.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "resend-fk-snapshot",
          blocker: "resend-fk-writer",
          settled: () => settled,
        }),
      ).toBe("waited");
      release();
      const [invite, result] = await Promise.all([writer, pending]);
      expect(invite.taskId).toBeGreaterThan(0);
      expect(result.counts.peopleUpdated).toBe(0);
    } finally {
      release();
      await Promise.allSettled([writer, pending]);
      await Promise.all([writerDb.destroy(), snapshotDb.destroy(), boss.stop()]);
    }
  }, 30_000);

  it("completes a request while the snapshot holds its author and waits for its beneficiary", async () => {
    const authorId = await seedLinkedPerson("kc-request-fk-author", {
      login: "request.fk.author",
      fullName: "Request Author",
    });
    const beneficiaryId = await seedLinkedPerson("kc-request-fk-beneficiary", {
      login: "request.fk.beneficiary",
      fullName: "Request Beneficiary",
    });
    expect(Number(authorId)).toBeLessThan(Number(beneficiaryId));
    const entitlement = await tdb.ownerDb
      .insertInto("entitlement")
      .values({
        system_id: systemId,
        code: "request-fk-ent",
        name: "Request FK Entitlement",
        external_ref: JSON.stringify({ object: "/request-fk-ent" }),
        is_requestable: true,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const writerDb = openNamedDb(tdb.appUrl, "request-fk-writer");
    const snapshotDb = openNamedDb(tdb.appUrl, "request-fk-snapshot");
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markHeld: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      markHeld = resolve;
    });
    const writer = createRequest(
      writerDb.withPlugin(
        pauseAfterPersonLock(beneficiaryId, async () => {
          markHeld();
          await gate;
        }),
      ),
      {
        kind: "user",
        userId: "request-fk",
        personId: Number(authorId),
        login: "request.fk.author",
        role: "admin",
      },
      {
        beneficiaryId: Number(beneficiaryId),
        justification: "Project work",
        items: [{ entitlementId: Number(entitlement.id), perpetual: true }],
      },
      { clock, notify: async () => {} },
    );
    let pending: ReturnType<typeof applySystemSnapshot> | undefined;
    try {
      await Promise.race([held, writer]);
      let settled = false;
      pending = applySystemSnapshot(snapshotDb, {
        systemId,
        systemCode: IDENTITY_SYSTEM,
        identitySystemCode: IDENTITY_SYSTEM,
        objects: [account("kc-request-fk-author", {}), account("kc-request-fk-beneficiary", {})],
        membersByGroup: new Map(),
        clock,
      });
      void pending.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "request-fk-snapshot",
          blocker: "request-fk-writer",
          settled: () => settled,
        }),
      ).toBe("waited");
      release();
      const [request, result] = await Promise.all([writer, pending]);
      expect(request.id).toBeGreaterThan(0);
      expect(result.counts.peopleUpdated).toBe(0);
    } finally {
      release();
      await Promise.allSettled([writer, pending]);
      await Promise.all([writerDb.destroy(), snapshotDb.destroy()]);
    }
  }, 30_000);

  it.each(["profile-change", "new-link"] as const)(
    "re-evaluates %s under locks after waiting on external_account",
    async (scenario) => {
      const externalId = scenario === "profile-change" ? "kc-toctou-profile" : "kc-toctou-link";
      const login = scenario === "profile-change" ? "toctou.profile" : "toctou.link";
      const oldEmail =
        scenario === "profile-change"
          ? "old.toctou.profile@example.com"
          : "old.toctou.link@example.com";
      const newEmail =
        scenario === "profile-change"
          ? "new.toctou.profile@example.com"
          : "new.toctou.link@example.com";

      const { id: personId } = await tdb.ownerDb
        .insertInto("person")
        .values({
          login,
          full_name: scenario === "profile-change" ? "Idp Name" : "Old Name",
          email: oldEmail,
          status: "active",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const { id: accountId } = await tdb.ownerDb
        .insertInto("external_account")
        .values({
          system_id: systemId,
          external_id: externalId,
          person_id: scenario === "profile-change" ? personId : null,
          login,
          created_by_dopusk: false,
        })
        .returning("id")
        .executeTakeFirstOrThrow();

      const blockerDb = openNamedDb(tdb.appUrl, "profile-sync-toctou-writer");
      const snapshotDb = openNamedDb(tdb.appUrl, "profile-sync-toctou-snapshot", {
        lockTimeoutMs: 8_000,
      });
      const adminDb = openNamedDb(tdb.appUrl, "profile-sync-toctou-admin", {
        lockTimeoutMs: 8_000,
      });
      try {
        let updateLink: (() => Promise<unknown>) | undefined;
        const blocker = holdTransaction(blockerDb, async (trx) => {
          if (scenario === "new-link") {
            await trx
              .selectFrom("person")
              .select("id")
              .where("id", "=", personId)
              .forUpdate()
              .executeTakeFirstOrThrow();
            updateLink = () =>
              trx
                .updateTable("external_account")
                .set({ person_id: personId })
                .where("id", "=", accountId)
                .execute();
          }
          await trx
            .selectFrom("external_account")
            .select("id")
            .where("id", "=", accountId)
            .forUpdate()
            .executeTakeFirstOrThrow();
        });

        let pendingSnapshot: ReturnType<typeof applySystemSnapshot> | undefined;
        let pendingAdmin: ReturnType<typeof updatePerson> | undefined;
        try {
          await blocker.held;
          pendingSnapshot = applySystemSnapshot(snapshotDb, {
            systemId,
            systemCode: IDENTITY_SYSTEM,
            identitySystemCode: IDENTITY_SYSTEM,
            objects: [
              account(externalId, {
                login,
                firstName: "Idp",
                lastName: "Name",
                email: newEmail,
                emailVerified: scenario === "new-link",
              }),
            ],
            membersByGroup: new Map(),
            nameFormat: "firstLast",
            clock,
          });
          let snapshotSettled = false;
          void pendingSnapshot.then(
            () => {
              snapshotSettled = true;
            },
            () => {
              snapshotSettled = true;
            },
          );

          const wait = await waitForLockWait({
            observer: tdb.ownerDb,
            waiter: "profile-sync-toctou-snapshot",
            blocker: "profile-sync-toctou-writer",
            settled: () => snapshotSettled,
          });
          expect(wait).toBe("waited");

          if (scenario === "profile-change") {
            let adminSettled = false;
            pendingAdmin = updatePerson(
              adminDb,
              {
                kind: "user",
                userId: "toctou-admin",
                personId: 999,
                login: "toctou.admin",
                role: "admin",
              },
              Number(personId),
              { fullName: "Admin Edit" },
              { clock },
            );
            void pendingAdmin.then(
              () => {
                adminSettled = true;
              },
              () => {
                adminSettled = true;
              },
            );
            const adminWait = await waitForLockWait({
              observer: tdb.ownerDb,
              waiter: "profile-sync-toctou-admin",
              blocker: "profile-sync-toctou-snapshot",
              settled: () => adminSettled,
            });
            expect(adminWait).toBe("waited");
          } else {
            expect(updateLink).toBeDefined();
            await updateLink?.();
          }

          blocker.release();
          await blocker.done;
          const { counts } = await pendingSnapshot;
          await pendingAdmin;
          const person = await personOf(personId);
          const accountRow = await tdb.ownerDb
            .selectFrom("external_account")
            .select(["person_id", "synced_email"])
            .where("id", "=", accountId)
            .executeTakeFirstOrThrow();
          const events = await profileEvents(personId);

          expect(counts.peopleUpdated).toBe(scenario === "new-link" ? 1 : 0);
          expect(person.full_name).toBe(scenario === "new-link" ? "Idp Name" : "Admin Edit");
          expect(person.email).toBe(scenario === "new-link" ? newEmail : oldEmail);
          expect(accountRow.person_id).toBe(personId);
          expect(accountRow.synced_email).toBe(scenario === "new-link" ? newEmail : null);
          expect(events.at(-1)?.actor_kind).toBe(scenario === "new-link" ? "system" : "user");
        } finally {
          blocker.release();
          await Promise.allSettled([blocker.done, pendingSnapshot, pendingAdmin]);
        }
      } finally {
        await Promise.all([blockerDb.destroy(), snapshotDb.destroy(), adminDb.destroy()]);
      }
    },
    30_000,
  );

  it("syncs verified email, full name, synced_email, and auth_user on OIDC sign-in with real PostgreSQL constraints", async () => {
    const personId = await seedLinkedPerson("kc-signin-pg", {
      login: "sign.pg",
      fullName: "Old Pg",
      email: null,
    });
    await tdb.ownerDb
      .insertInto("auth_user")
      .values({
        id: "u-signin-pg",
        name: "Old Pg",
        email: "stale.pg@example.com",
        email_verified: false,
        role: "user",
        banned: false,
        person_id: personId,
        locale: "en",
      })
      .execute();

    // Verified sign-in updates person, synced_email, and auth_user, and records one system audit event.
    const first = await syncSignInPersonProfile(tdb.appDb, {
      personId,
      userId: "u-signin-pg",
      identitySystem: IDENTITY_SYSTEM,
      providerSystem: IDENTITY_SYSTEM,
      sub: "kc-signin-pg",
      email: "Fresh.Pg@Example.com",
      emailVerified: true,
      givenName: "Olga",
      familyName: "Smirnova",
      clock,
    });
    expect(first).toEqual({ updated: 1, emailConflicts: 0, authUserUpdated: true });
    expect(await personOf(personId)).toMatchObject({
      email: "fresh.pg@example.com",
      full_name: "Smirnova Olga",
    });
    expect(await syncedEmailOf("kc-signin-pg")).toBe("fresh.pg@example.com");
    expect(
      await tdb.ownerDb
        .selectFrom("auth_user")
        .select(["email", "email_verified", "name"])
        .where("id", "=", "u-signin-pg")
        .executeTakeFirstOrThrow(),
    ).toEqual({
      email: "fresh.pg@example.com",
      email_verified: true,
      name: "Smirnova Olga",
    });
    const eventsAfterFirst = await profileEvents(personId);
    expect(eventsAfterFirst).toHaveLength(1);
    expect(eventsAfterFirst[0]?.details).toMatchObject({
      source: "oidc_sign_in",
      systemCode: IDENTITY_SYSTEM,
      accountExternalId: "kc-signin-pg",
      before: { email: null, fullName: "Old Pg" },
      after: { email: "fresh.pg@example.com", fullName: "Smirnova Olga" },
    });

    // Repeat sign-in with no changes writes zero audit events.
    const repeat = await syncSignInPersonProfile(tdb.appDb, {
      personId,
      userId: "u-signin-pg",
      identitySystem: IDENTITY_SYSTEM,
      providerSystem: IDENTITY_SYSTEM,
      sub: "kc-signin-pg",
      email: "fresh.pg@example.com",
      emailVerified: true,
      givenName: "Olga",
      familyName: "Smirnova",
      clock,
    });
    expect(repeat).toEqual({ updated: 0, emailConflicts: 0, authUserUpdated: false });
    expect(await profileEvents(personId)).toHaveLength(1);

    // When a snapshot already updated person.email ahead of sign-in, sign-in catches auth_user up without extra audit.
    await snapshot([
      account("kc-signin-pg", {
        email: "snapshot.first@example.com",
        emailVerified: true,
        firstName: "Olga",
        lastName: "Smirnova",
      }),
    ]);
    expect(await profileEvents(personId)).toHaveLength(2);
    const catchUp = await syncSignInPersonProfile(tdb.appDb, {
      personId,
      userId: "u-signin-pg",
      identitySystem: IDENTITY_SYSTEM,
      providerSystem: IDENTITY_SYSTEM,
      sub: "kc-signin-pg",
      email: "snapshot.first@example.com",
      emailVerified: true,
      givenName: "Olga",
      familyName: "Smirnova",
      clock,
    });
    expect(catchUp).toEqual({ updated: 0, emailConflicts: 0, authUserUpdated: true });
    expect(
      (
        await tdb.ownerDb
          .selectFrom("auth_user")
          .select("email")
          .where("id", "=", "u-signin-pg")
          .executeTakeFirstOrThrow()
      ).email,
    ).toBe("snapshot.first@example.com");
    expect(await profileEvents(personId)).toHaveLength(2);

    // Email held by another employee does not fail sign-in, preserves existing email, and still syncs name.
    await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "taken.pg",
        full_name: "Taken Pg",
        email: "taken.pg@example.com",
        kind: "employee",
        status: "active",
      })
      .execute();
    const conflicted = await syncSignInPersonProfile(tdb.appDb, {
      personId,
      userId: "u-signin-pg",
      identitySystem: IDENTITY_SYSTEM,
      providerSystem: IDENTITY_SYSTEM,
      sub: "kc-signin-pg",
      email: "taken.pg@example.com",
      emailVerified: true,
      givenName: "Olga",
      familyName: "Orlova",
      clock,
    });
    expect(conflicted).toEqual({ updated: 1, emailConflicts: 1, authUserUpdated: true });
    expect(await personOf(personId)).toMatchObject({
      email: "snapshot.first@example.com",
      full_name: "Orlova Olga",
    });
    expect(
      await tdb.ownerDb
        .selectFrom("auth_user")
        .select(["email", "name"])
        .where("id", "=", "u-signin-pg")
        .executeTakeFirstOrThrow(),
    ).toEqual({
      email: "snapshot.first@example.com",
      name: "Orlova Olga",
    });

    // Disabled and merged people (including their auth_user) are never touched.
    const disabledId = await seedLinkedPerson("kc-signin-disabled", {
      login: "disabled.pg",
      fullName: "Disabled Pg",
      email: "disabled.pg@example.com",
      disabled: true,
    });
    await tdb.ownerDb
      .insertInto("auth_user")
      .values({
        id: "u-signin-disabled",
        name: "Disabled Pg",
        email: "stale.disabled@example.com",
        email_verified: false,
        role: "user",
        banned: true,
        person_id: disabledId,
        locale: "en",
      })
      .execute();
    const disabledSync = await syncSignInPersonProfile(tdb.appDb, {
      personId: disabledId,
      userId: "u-signin-disabled",
      identitySystem: IDENTITY_SYSTEM,
      providerSystem: IDENTITY_SYSTEM,
      sub: "kc-signin-disabled",
      email: "disabled.pg@example.com",
      emailVerified: true,
      givenName: "Disabled",
      familyName: "Changed",
      clock,
    });
    expect(disabledSync).toEqual({ updated: 0, emailConflicts: 0, authUserUpdated: false });
    expect(await personOf(disabledId)).toMatchObject({
      email: "disabled.pg@example.com",
      full_name: "Disabled Pg",
    });
    expect(
      await tdb.ownerDb
        .selectFrom("auth_user")
        .select(["email", "email_verified", "name"])
        .where("id", "=", "u-signin-disabled")
        .executeTakeFirstOrThrow(),
    ).toEqual({
      email: "stale.disabled@example.com",
      email_verified: false,
      name: "Disabled Pg",
    });
    expect(await profileEvents(disabledId)).toHaveLength(0);

    const mergedId = await seedLinkedPerson("kc-signin-merged", {
      login: "merged.pg",
      fullName: "Merged Pg",
      disabled: true,
    });
    await tdb.ownerDb
      .updateTable("person")
      .set({ merged_into: personId })
      .where("id", "=", mergedId)
      .execute();
    const mergedSync = await syncSignInPersonProfile(tdb.appDb, {
      personId: mergedId,
      identitySystem: IDENTITY_SYSTEM,
      providerSystem: IDENTITY_SYSTEM,
      sub: "kc-signin-merged",
      email: "merged.new@example.com",
      emailVerified: true,
      givenName: "Merged",
      familyName: "Changed",
      clock,
    });
    expect(mergedSync).toEqual({ updated: 0, emailConflicts: 0, authUserUpdated: false });
    expect(await personOf(mergedId)).toMatchObject({ email: null, full_name: "Merged Pg" });
    expect(await profileEvents(mergedId)).toHaveLength(0);

    // Another person's linked identity account (sub owned by a different personId) never syncs caller's profile.
    await seedLinkedPerson("kc-signin-other-owner", {
      login: "other.owner.pg",
      fullName: "Other Owner",
      email: "other.owner@example.com",
    });
    const callerPerson = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "caller.other.pg",
        full_name: "Caller Original",
        email: null,
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.ownerDb
      .insertInto("auth_user")
      .values({
        id: "u-signin-caller",
        name: "Caller Original",
        email: "caller.orig@example.com",
        email_verified: false,
        role: "user",
        banned: false,
        person_id: callerPerson.id,
        locale: "en",
      })
      .execute();
    const foreignSubSync = await syncSignInPersonProfile(tdb.appDb, {
      personId: callerPerson.id,
      userId: "u-signin-caller",
      identitySystem: IDENTITY_SYSTEM,
      providerSystem: IDENTITY_SYSTEM,
      sub: "kc-signin-other-owner",
      email: "caller.hijack@example.com",
      emailVerified: true,
      givenName: "Hijack",
      familyName: "Attempt",
      clock,
    });
    expect(foreignSubSync).toEqual({ updated: 0, emailConflicts: 0, authUserUpdated: false });
    expect(await personOf(callerPerson.id)).toMatchObject({
      email: null,
      full_name: "Caller Original",
    });
    expect(await syncedEmailOf("kc-signin-other-owner")).toBeNull();
    expect(
      await tdb.ownerDb
        .selectFrom("auth_user")
        .select(["email", "email_verified", "name"])
        .where("id", "=", "u-signin-caller")
        .executeTakeFirstOrThrow(),
    ).toEqual({
      email: "caller.orig@example.com",
      email_verified: false,
      name: "Caller Original",
    });
    expect(await profileEvents(callerPerson.id)).toHaveLength(0);

    // Unverified claim (or emailTrust: never) matching person.email never flips auth_user.email_verified to true.
    const unverifiedSameId = await seedLinkedPerson("kc-signin-unverified-same", {
      login: "unverified.same.pg",
      fullName: "Same Unverified",
      email: "same.unverified@example.com",
    });
    await tdb.ownerDb
      .insertInto("auth_user")
      .values({
        id: "u-signin-unverified-same",
        name: "Same Unverified",
        email: "same.unverified@example.com",
        email_verified: false,
        role: "user",
        banned: false,
        person_id: unverifiedSameId,
        locale: "en",
      })
      .execute();
    const unverifiedSameSync = await syncSignInPersonProfile(tdb.appDb, {
      personId: unverifiedSameId,
      userId: "u-signin-unverified-same",
      identitySystem: IDENTITY_SYSTEM,
      providerSystem: IDENTITY_SYSTEM,
      sub: "kc-signin-unverified-same",
      email: "same.unverified@example.com",
      emailVerified: false,
      givenName: "Same",
      familyName: "Renamed",
      clock,
    });
    expect(unverifiedSameSync).toEqual({ updated: 1, emailConflicts: 0, authUserUpdated: true });
    expect(await personOf(unverifiedSameId)).toMatchObject({
      email: "same.unverified@example.com",
      full_name: "Renamed Same",
    });
    expect(
      await tdb.ownerDb
        .selectFrom("auth_user")
        .select(["email", "email_verified", "name"])
        .where("id", "=", "u-signin-unverified-same")
        .executeTakeFirstOrThrow(),
    ).toEqual({
      email: "same.unverified@example.com",
      email_verified: false,
      name: "Renamed Same",
    });

    const neverTrustSameSync = await syncSignInPersonProfile(tdb.appDb, {
      personId: unverifiedSameId,
      userId: "u-signin-unverified-same",
      identitySystem: IDENTITY_SYSTEM,
      providerSystem: IDENTITY_SYSTEM,
      sub: "kc-signin-unverified-same",
      email: "same.unverified@example.com",
      emailVerified: true,
      emailTrust: "never",
      givenName: "Same",
      familyName: "Renamed",
      clock,
    });
    expect(neverTrustSameSync).toEqual({ updated: 0, emailConflicts: 0, authUserUpdated: false });
    expect(
      (
        await tdb.ownerDb
          .selectFrom("auth_user")
          .select("email_verified")
          .where("id", "=", "u-signin-unverified-same")
          .executeTakeFirstOrThrow()
      ).email_verified,
    ).toBe(false);
  });

  it("canonicalizes non-ASCII/NFD emails on profile sync and detects canonical conflicts", async () => {
    const holderId = await seedLinkedPerson("kc-unicode-holder", {
      login: "unicode.holder",
      email: "jos\u00E9@example.com",
    });
    const personId = await seedLinkedPerson("kc-unicode-sync", {
      login: "unicode.sync",
      email: null,
    });

    const conflictResult = await snapshot([
      account("kc-unicode-sync", {
        email: "\t\u00A0Jose\u0301@Example.COM\r\n",
        emailVerified: true,
      }),
    ]);
    expect(conflictResult.counts).toMatchObject({ peopleEmailConflicts: 1 });
    expect((await personOf(personId)).email).toBeNull();
    expect((await personOf(holderId)).email).toBe("jos\u00E9@example.com");

    const updatedResult = await snapshot([
      account("kc-unicode-sync", {
        email: " T\u0308om@Example.COM ",
        emailVerified: true,
      }),
    ]);
    expect(updatedResult.counts).toMatchObject({ peopleUpdated: 1, peopleEmailConflicts: 0 });
    expect((await personOf(personId)).email).toBe("\u1E97om@example.com");
    expect(await syncedEmailOf("kc-unicode-sync")).toBe("\u1E97om@example.com");
  });
});
