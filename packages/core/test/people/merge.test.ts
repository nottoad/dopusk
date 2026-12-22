import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { ConnectorSchemaMap } from "@dopusk/connector-kit";
import { FAKE_CONNECTOR_SCHEMA } from "@dopusk/connector-kit/testing";
import type { PersonMergeBlocker } from "@dopusk/contract";
import type { DopuskDatabase } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { sql } from "kysely";
import {
  type Actor,
  type AppError,
  AUDIT_ACTION,
  changeManualAccountLink,
  evaluateOidcSignIn,
  getPersonCard,
  listPeople,
  type MergePersonOptions,
  mergePersons,
  previewPersonMerge,
} from "../../src/index";
import { runSystemReconcile } from "../../src/reconcile";

const IDENTITY_SYSTEM = "merge-idp";
const ADMIN_LOGIN = "merge.admin";
const clock = new ManualClock("2026-12-07T12:00:00.000Z");
const SSH_PUBLIC_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICPvTsncn4W5IrbtklgZR25SzHG5mOFy7Ldr9ahTNEp1";

type PersonSeed = {
  email?: string | null;
  title?: string | null;
  team?: string | null;
  kind?: "employee" | "guest" | "legacy" | "service";
  status?: "pending" | "active" | "disabled";
};

const connectorSchemas: ConnectorSchemaMap = {
  "merge-ext-a": { ...FAKE_CONNECTOR_SCHEMA, accountDirectory: "external" },
  "merge-ext-b": { ...FAKE_CONNECTOR_SCHEMA, accountDirectory: "external" },
  "merge-ssh": { ...FAKE_CONNECTOR_SCHEMA, accountDirectory: "derived" },
  "merge-vpn": { ...FAKE_CONNECTOR_SCHEMA, accountDirectory: "derived" },
};

const NO_REFERENCES = {
  accounts: 0,
  grants: 0,
  bundleGrants: 0,
  requestAuthors: 0,
  requestBeneficiaries: 0,
  approvals: 0,
  entitlementOwners: 0,
  systemOwners: 0,
  notifications: 0,
  outboxPeople: 0,
  outboxRequesters: 0,
  settings: 0,
  covers: 0,
  sshCertificates: 0,
  vpnDevices: 0,
  vpnPickups: 0,
  recertificationCampaigns: 0,
  recertificationHolders: 0,
  recertificationDeciders: 0,
};

async function refusalOf(run: () => Promise<unknown>): Promise<AppError> {
  return run().then(
    () => {
      throw new Error("Expected the action to be refused");
    },
    (caught: unknown) => caught as AppError,
  );
}

describe("admin merges one person into another", () => {
  let tdb: TestDatabase;
  let db: DopuskDatabase;
  let admin: Actor;
  let adminPersonId: number;
  const systems = {} as Record<"extA" | "extB" | "vpn" | "ssh" | "identity", string>;

  beforeAll(async () => {
    tdb = await createTestDatabase();
    db = tdb.ownerDb;
    for (const [key, code, type] of [
      ["extA", "merge-ext-a", "gitlab"],
      ["extB", "merge-ext-b", "github"],
      ["vpn", "merge-vpn", "vpn"],
      ["ssh", "merge-ssh", "ssh-ca"],
      ["identity", IDENTITY_SYSTEM, "keycloak"],
    ] as const) {
      const row = await db
        .insertInto("target_system")
        .values({ code, name: code, connector_type: type, mark: 0 })
        .returning("id")
        .executeTakeFirstOrThrow();
      systems[key] = row.id;
    }
    adminPersonId = Number(await seedPerson(ADMIN_LOGIN));
    admin = {
      kind: "user",
      userId: "merge-admin",
      personId: adminPersonId,
      login: ADMIN_LOGIN,
      role: "admin",
      locale: "en",
    };
  }, 120_000);

  afterAll(async () => {
    await tdb?.stop();
  }, 60_000);

  const options = (): MergePersonOptions => ({
    connectorSchemas,
    signInSystems: [IDENTITY_SYSTEM],
    clock,
  });

  async function seedPerson(login: string, seed: PersonSeed = {}): Promise<string> {
    const status = seed.status ?? "active";
    const row = await db
      .insertInto("person")
      .values({
        login,
        full_name: login,
        email: seed.email ?? null,
        title: seed.title ?? null,
        team: seed.team ?? null,
        kind: seed.kind ?? "employee",
        status,
        ...(status === "disabled" ? { disabled_at: new Date("2026-12-01T00:00:00.000Z") } : {}),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return row.id;
  }

  async function seedAccount(
    system: string,
    externalId: string,
    personId: string | null,
    syncedEmail: string | null = null,
  ): Promise<string> {
    const row = await db
      .insertInto("external_account")
      .values({
        system_id: system,
        external_id: externalId,
        login: externalId,
        person_id: personId,
        synced_email: syncedEmail,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return row.id;
  }

  async function seedEntitlement(system: string, code: string): Promise<string> {
    const row = await db
      .insertInto("entitlement")
      .values({ system_id: system, code, name: code, external_ref: { object: `/${code}` } })
      .returning("id")
      .executeTakeFirstOrThrow();
    return row.id;
  }

  async function seedGrant(
    personId: string,
    entitlementId: string,
    status: "active" | "pending" | "revoking" | "revoked" | "failed" = "active",
  ): Promise<string> {
    const row = await db
      .insertInto("access_grant")
      .values({
        person_id: personId,
        entitlement_id: entitlementId,
        origin: "import",
        status,
        valid_from: clock.now(),
        ...(status === "revoked" ? { revoked_at: clock.now(), revoke_reason: "manual" } : {}),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return row.id;
  }

  async function seedRequest(
    authorId: string,
    beneficiaryId: string,
    entitlementId: string,
    state: "closed" | "pending-item" | "approved-item" = "closed",
  ): Promise<{ requestId: string; itemId: string }> {
    const open = state !== "closed";
    const request = await db
      .insertInto("request")
      .values({
        author_id: authorId,
        beneficiary_id: beneficiaryId,
        justification: "Merge fixture",
        status: open ? "in_progress" : "completed",
        created_at: clock.now(),
        ...(open ? {} : { closed_at: clock.now() }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const item = await db
      .insertInto("request_item")
      .values({
        request_id: request.id,
        entitlement_id: entitlementId,
        kind: "grant",
        status:
          state === "closed" ? "provisioned" : state === "pending-item" ? "pending" : "approved",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return { requestId: request.id, itemId: item.id };
  }

  async function seedApproval(itemId: string, approverId: string, step: 1 | 2): Promise<void> {
    await db
      .insertInto("approval")
      .values({
        request_item_id: itemId,
        approver_id: approverId,
        decision: "approved",
        step,
        decided_at: clock.now(),
      })
      .execute();
  }

  async function seedSignInUser(id: string, personId: string): Promise<void> {
    await db
      .insertInto("auth_user")
      .values({
        id,
        name: id,
        email: `${id}@example.com`,
        role: "user",
        person_id: personId,
        locale: "en",
      })
      .execute();
  }

  async function seedTask(
    operation: "ensure_account" | "issue_ssh_certificate" | "sync_grant",
    subject: { personId: string; systemId: string } | { grantId: string; personId: string },
    status: "queued" | "done" | "failed" = "done",
  ): Promise<string> {
    const row = await db
      .insertInto("outbox_task")
      .values({
        operation,
        status,
        idempotency_key: `merge:${crypto.randomUUID()}`,
        ...("grantId" in subject
          ? { grant_id: subject.grantId }
          : { person_id: subject.personId, system_id: subject.systemId }),
        requested_by: subject.personId,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return row.id;
  }

  async function seedSnapshotObject(
    system: string,
    kind: "account" | "group" | "membership",
    externalId: string,
    parentExternalId = "",
    attrs: string | Record<string, unknown> = "{}",
  ): Promise<void> {
    await db
      .insertInto("external_object")
      .values({
        system_id: system,
        kind,
        parent_external_id: parentExternalId,
        external_id: externalId,
        name: externalId,
        attrs: typeof attrs === "string" ? attrs : JSON.stringify(attrs),
        seen_at: clock.now(),
      })
      .execute();
  }

  function personRow(id: string) {
    return db.selectFrom("person").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
  }

  async function countRows(table: "outbox_task" | "audit_event"): Promise<number> {
    const row = await db
      .selectFrom(table)
      .select((eb) => eb.fn.countAll<string>().as("count"))
      .executeTakeFirstOrThrow();
    return Number(row.count);
  }

  function syncedEmailOf(externalId: string) {
    return db
      .selectFrom("external_account")
      .select("synced_email")
      .where("system_id", "=", systems.identity)
      .where("external_id", "=", externalId)
      .executeTakeFirstOrThrow();
  }

  // A first sign-in by an identity account whose address the provider has not confirmed.
  function signIn(sub: string) {
    return evaluateOidcSignIn(tdb.appDb, {
      action: "create-user",
      sub,
      emailVerified: false,
      identitySystem: IDENTITY_SYSTEM,
      clock,
    });
  }

  function mergeEvents(personId: string) {
    return db
      .selectFrom("audit_event")
      .selectAll()
      .where("action", "=", "person.merged")
      .where("object_id", "=", personId)
      .orderBy("id")
      .execute();
  }

  function reconcile(system: string) {
    return runSystemReconcile(tdb.appDb, system, {
      clock,
      ceiling: "observe",
      notify: async () => {},
    });
  }

  function openDrifts() {
    return db.selectFrom("drift_event").select("id").where("resolved_at", "is", null).execute();
  }

  async function countReference(table: string, column: string, personId: string): Promise<number> {
    const row = await sql<{ count: string }>`
      SELECT count(*)::text AS count FROM ${sql.table(table)} WHERE ${sql.ref(column)} = ${personId}
    `.execute(db);
    return Number(row.rows[0]?.count ?? 0);
  }

  // Rows that still point at a person, one count per column that references person.id.
  async function referencesTo(personId: string): Promise<typeof NO_REFERENCES> {
    const count = (table: string, column: string) => countReference(table, column, personId);
    const [
      accounts,
      grants,
      bundleGrants,
      requestAuthors,
      requestBeneficiaries,
      approvals,
      entitlementOwners,
      systemOwners,
      notifications,
      outboxPeople,
      outboxRequesters,
      settings,
      covers,
      sshCertificates,
      vpnDevices,
      vpnPickups,
      recertificationCampaigns,
      recertificationHolders,
      recertificationDeciders,
    ] = await Promise.all([
      count("external_account", "person_id"),
      count("access_grant", "person_id"),
      count("bundle_grant", "person_id"),
      count("request", "author_id"),
      count("request", "beneficiary_id"),
      count("approval", "approver_id"),
      count("entitlement_owner", "person_id"),
      count("system_owner", "person_id"),
      count("notification", "recipient_id"),
      count("outbox_task", "person_id"),
      count("outbox_task", "requested_by"),
      count("setting", "updated_by"),
      count("entitlement_cover", "created_by"),
      count("ssh_certificate", "person_id"),
      count("vpn_device", "person_id"),
      count("vpn_profile_pickup", "person_id"),
      count("recertification_campaign", "created_by_person_id"),
      count("recertification_item", "person_id"),
      count("recertification_item", "decided_by_person_id"),
    ]);
    return {
      accounts,
      grants,
      bundleGrants,
      requestAuthors,
      requestBeneficiaries,
      approvals,
      entitlementOwners,
      systemOwners,
      notifications,
      outboxPeople,
      outboxRequesters,
      settings,
      covers,
      sshCertificates,
      vpnDevices,
      vpnPickups,
      recertificationCampaigns,
      recertificationHolders,
      recertificationDeciders,
    };
  }

  // Everything a merge of the two could change, for "nothing changed" checks.
  async function stateOf(targetId: string, sourceId: string) {
    const ids = [targetId, sourceId];
    const [
      people,
      accounts,
      grants,
      bundleGrants,
      requests,
      approvals,
      entitlementOwners,
      systemOwners,
      notifications,
      tasks,
      settings,
      covers,
      sshCertificates,
      vpnDevices,
      vpnPickups,
    ] = await Promise.all([
      db.selectFrom("person").selectAll().where("id", "in", ids).orderBy("id").execute(),
      db
        .selectFrom("external_account")
        .selectAll()
        .where("person_id", "in", ids)
        .orderBy("id")
        .execute(),
      db
        .selectFrom("access_grant")
        .selectAll()
        .where("person_id", "in", ids)
        .orderBy("id")
        .execute(),
      db
        .selectFrom("bundle_grant")
        .selectAll()
        .where("person_id", "in", ids)
        .orderBy("id")
        .execute(),
      db
        .selectFrom("request")
        .selectAll()
        .where((eb) => eb.or([eb("author_id", "in", ids), eb("beneficiary_id", "in", ids)]))
        .orderBy("id")
        .execute(),
      db.selectFrom("approval").selectAll().where("approver_id", "in", ids).orderBy("id").execute(),
      db
        .selectFrom("entitlement_owner")
        .selectAll()
        .where("person_id", "in", ids)
        .orderBy("entitlement_id")
        .execute(),
      db
        .selectFrom("system_owner")
        .selectAll()
        .where("person_id", "in", ids)
        .orderBy("system_id")
        .execute(),
      db
        .selectFrom("notification")
        .selectAll()
        .where("recipient_id", "in", ids)
        .orderBy("id")
        .execute(),
      db
        .selectFrom("outbox_task")
        .selectAll()
        .where((eb) => eb.or([eb("person_id", "in", ids), eb("requested_by", "in", ids)]))
        .orderBy("id")
        .execute(),
      db.selectFrom("setting").selectAll().where("updated_by", "in", ids).orderBy("key").execute(),
      db
        .selectFrom("entitlement_cover")
        .selectAll()
        .where("created_by", "in", ids)
        .orderBy("entitlement_id")
        .execute(),
      db
        .selectFrom("ssh_certificate")
        .selectAll()
        .where("person_id", "in", ids)
        .orderBy("serial")
        .execute(),
      db.selectFrom("vpn_device").selectAll().where("person_id", "in", ids).orderBy("id").execute(),
      db
        .selectFrom("vpn_profile_pickup")
        .selectAll()
        .where("person_id", "in", ids)
        .orderBy("device_id")
        .execute(),
    ]);
    return {
      people,
      accounts,
      grants,
      bundleGrants,
      requests,
      approvals,
      entitlementOwners,
      systemOwners,
      notifications,
      tasks,
      settings,
      covers,
      sshCertificates,
      vpnDevices,
      vpnPickups,
    };
  }

  async function seedOffboardingPlan(row: {
    personId: string;
    initiatedBy: string;
    status: "pending_approval" | "scheduled" | "cancelled";
    effectiveAt?: Date;
    approvedBy?: string;
    closedBy?: string;
    blockedPersonId?: string;
  }): Promise<string> {
    const closed = row.status === "cancelled";
    const plan = await db
      .insertInto("offboarding_plan")
      .values({
        person_id: row.personId,
        status: row.status,
        justification: "Leaves the team",
        effective_at: row.effectiveAt ?? null,
        initiated_by: row.initiatedBy,
        approved_by: row.approvedBy ?? null,
        approved_at: row.approvedBy ? clock.now() : null,
        closed_by: row.closedBy ?? null,
        closed_at: closed ? clock.now() : null,
        blocked_reason: row.blockedPersonId ? "successor_disabled" : null,
        blocked_person_id: row.blockedPersonId ?? null,
        blocked_at: row.blockedPersonId ? clock.now() : null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return plan.id;
  }

  async function expectRefused(
    pair: { target: string; source: string },
    blockers: PersonMergeBlocker[],
    actor: Actor = admin,
  ): Promise<void> {
    const before = await stateOf(pair.target, pair.source);
    const eventsBefore = await countRows("audit_event");

    const error = await refusalOf(() =>
      mergePersons(tdb.appDb, actor, Number(pair.target), Number(pair.source), options()),
    );

    expect(error).toMatchObject({
      code: "conflict",
      details: { reason: "merge_blocked", blockers },
    });
    expect(await stateOf(pair.target, pair.source)).toEqual(before);
    expect(await countRows("audit_event")).toBe(eventsBefore);
    expect(
      await previewPersonMerge(
        tdb.appDb,
        actor,
        Number(pair.target),
        Number(pair.source),
        options(),
      ),
    ).toMatchObject({ canMerge: false, blockers });
  }

  it("moves every reference of the source to the kept person in one transaction and leaves no drift", async () => {
    const kept = await seedPerson("merge.kept.all", { team: "Core" });
    const source = await seedPerson("merge.source.all", {
      email: "source.all@example.com",
      title: "Engineer",
    });
    const third = await seedPerson("merge.third.all");
    await seedAccount(systems.extA, "ext-a:source", source);
    await seedAccount(systems.extB, "ext-b:source", source);
    const read = await seedEntitlement(systems.extA, "all-read");
    const write = await seedEntitlement(systems.extA, "all-write");
    const shared = await seedEntitlement(systems.extA, "all-shared");
    const vpn = await seedEntitlement(systems.vpn, "all-vpn");
    const sourceRead = await seedGrant(source, read, "active");
    await seedGrant(source, write, "revoked");
    await seedGrant(kept, write, "revoked");
    const sourceVpn = await seedGrant(source, vpn, "revoked");
    // The system knows the source account as a member of /all-read.
    await seedSnapshotObject(systems.extA, "account", "ext-a:source");
    await seedSnapshotObject(systems.extA, "group", "/all-read");
    await seedSnapshotObject(systems.extA, "membership", "ext-a:source", "/all-read");
    // History: a closed request of the source and a decision by the source on a foreign item.
    await seedRequest(source, source, read);
    const foreign = await seedRequest(third, third, shared);
    await seedApproval(foreign.itemId, source, 1);
    // Ownership: two rows move, the one both hold is dropped.
    await db
      .insertInto("entitlement_owner")
      .values([
        { entitlement_id: write, person_id: source },
        { entitlement_id: shared, person_id: source },
        { entitlement_id: shared, person_id: kept },
      ])
      .execute();
    await db
      .insertInto("system_owner")
      .values({ system_id: systems.extB, person_id: source })
      .execute();
    await db
      .insertInto("notification")
      .values({
        event: "merge.fixture",
        channel: "log",
        dedupe_key: "merge:all",
        recipient_id: source,
        status: "sent",
      })
      .execute();
    await seedTask("ensure_account", { personId: source, systemId: systems.extA });
    await seedTask("sync_grant", { grantId: sourceRead, personId: source });
    await db
      .insertInto("setting")
      .values({ key: "merge.all", value: {}, updated_by: source })
      .execute();
    await db
      .insertInto("entitlement_cover")
      .values({ entitlement_id: read, covered_id: write, mode: "add", created_by: source })
      .execute();
    const sshTask = await seedTask("issue_ssh_certificate", {
      personId: source,
      systemId: systems.ssh,
    });
    await db
      .insertInto("ssh_certificate")
      .values({
        serial: "9007199254740999",
        task_id: sshTask,
        system_id: systems.ssh,
        person_id: source,
        key_type: "ssh-ed25519",
        key_fingerprint: "SHA256:merge-key",
        ca_fingerprint: "SHA256:merge-ca",
        public_key: SSH_PUBLIC_KEY,
        principals: ["lab.deploy"],
        key_id: "dopusk:merge:9007199254740999",
        valid_after: clock.now(),
        valid_before: new Date(clock.now().getTime() + 3_600_000),
        certificate: "example certificate",
        issued_at: clock.now(),
      })
      .execute();
    const device = await db
      .insertInto("vpn_device")
      .values({
        grant_id: sourceVpn,
        person_id: source,
        system_id: systems.vpn,
        endpoint: "wg",
        protocol: "wireguard",
        name: "Source device",
        origin: "emailed",
        public_key: Buffer.alloc(32, 7).toString("base64"),
        address: "192.0.2.10",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("vpn_profile_pickup")
      .values({
        device_id: device.id,
        person_id: source,
        sealed: Buffer.alloc(1200, 1),
        expires_at: clock.now(),
      })
      .execute();

    // Recertification history: a campaign of the source, the task of its own grant and a decision
    // on a closed grant of a third person.
    const thirdWrite = await seedGrant(third, write, "revoked");
    const campaign = await db
      .insertInto("recertification_campaign")
      .values({
        title: "merge.all",
        scope_kind: "all",
        due_at: clock.now(),
        created_by_person_id: source,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("recertification_item")
      .values([
        {
          campaign_id: campaign.id,
          grant_id: sourceRead,
          person_id: source,
          entitlement_id: read,
        },
        {
          campaign_id: campaign.id,
          grant_id: thirdWrite,
          person_id: third,
          entitlement_id: write,
          status: "confirmed",
          decided_by_person_id: source,
          decided_at: clock.now(),
        },
      ])
      .execute();

    expect(await reconcile(systems.extA)).toMatchObject({
      status: "done",
      extraFound: 0,
      missingFound: 0,
    });
    const tasksBefore = await countRows("outbox_task");
    const eventsBefore = await countRows("audit_event");

    const result = await mergePersons(tdb.appDb, admin, Number(kept), Number(source), options());

    expect(result).toEqual({
      canMerge: true,
      blockers: [],
      moves: { accounts: 2, grants: 3, bundleGrants: 0, requests: 1, approvals: 1, owners: 2 },
    });
    expect(await referencesTo(source)).toEqual({ ...NO_REFERENCES, sshCertificates: 1 });
    expect(await referencesTo(kept)).toEqual({
      ...NO_REFERENCES,
      accounts: 2,
      grants: 4,
      requestAuthors: 1,
      requestBeneficiaries: 1,
      approvals: 1,
      entitlementOwners: 2,
      systemOwners: 1,
      notifications: 1,
      outboxPeople: 2,
      outboxRequesters: 3,
      settings: 1,
      covers: 1,
      vpnDevices: 1,
      vpnPickups: 1,
      recertificationCampaigns: 1,
      recertificationHolders: 1,
      recertificationDeciders: 1,
    });
    expect(await personRow(source)).toMatchObject({
      status: "disabled",
      merged_into: kept,
      disabled_at: clock.now(),
      email: null,
    });
    expect(await personRow(kept)).toMatchObject({
      status: "active",
      merged_into: null,
      email: "source.all@example.com",
      title: "Engineer",
      team: "Core",
    });
    const sharedOwners = await db
      .selectFrom("entitlement_owner")
      .select("person_id")
      .where("entitlement_id", "=", shared)
      .execute();
    expect(sharedOwners).toEqual([{ person_id: kept }]);

    // Nothing was queued and the journal only gained the one merge event.
    expect(await countRows("outbox_task")).toBe(tasksBefore);
    const events = await mergeEvents(kept);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      action: "person.merged",
      object_type: "person",
      object_id: kept,
      actor_kind: "user",
      actor_id: String(adminPersonId),
      actor_login: ADMIN_LOGIN,
      details: {
        login: "merge.kept.all",
        mergedPersonId: Number(source),
        mergedLogin: "merge.source.all",
        moved: { accounts: 2, grants: 3, bundleGrants: 0, requests: 1, approvals: 1, owners: 2 },
        before: { email: null, title: null },
        after: { email: "source.all@example.com", title: "Engineer" },
      },
    });
    expect(await countRows("audit_event")).toBe(eventsBefore + 1);

    // The next reconcile sees the same memberships and the same grants.
    expect(await reconcile(systems.extA)).toMatchObject({
      status: "done",
      extraFound: 0,
      missingFound: 0,
    });
    expect(await openDrifts()).toEqual([]);
  });

  it("keeps the kept person's own profile and never takes an address a third person holds", async () => {
    const own = await seedPerson("merge.kept.own-profile", {
      email: "own.kept@example.com",
      title: "Analyst",
      team: "Data",
    });
    const ownSource = await seedPerson("merge.source.own-profile", {
      email: "own.source@example.com",
      title: "Engineer",
      team: "Core",
    });
    await mergePersons(tdb.appDb, admin, Number(own), Number(ownSource), options());
    expect(await personRow(own)).toMatchObject({
      email: "own.kept@example.com",
      title: "Analyst",
      team: "Data",
    });
    expect((await personRow(ownSource)).email).toBeNull();

    // The address belongs to a third employee; the source shares it as a legacy person.
    const holder = await seedPerson("merge.third.holder", { email: "holder.third@example.com" });
    const kept = await seedPerson("merge.kept.legacy-source");
    const legacy = await seedPerson("merge.source.legacy", {
      email: "holder.third@example.com",
      kind: "legacy",
    });
    await mergePersons(tdb.appDb, admin, Number(kept), Number(legacy), options());
    expect(await personRow(kept)).toMatchObject({ email: null, status: "active" });
    expect(await personRow(legacy)).toMatchObject({ email: null, merged_into: kept });
    expect((await personRow(holder)).email).toBe("holder.third@example.com");

    // Even when nobody holds the address, a legacy or service source never fills A's empty email.
    for (const kind of ["legacy", "service"] as const) {
      const address = `${kind}.only@example.com`;
      const noEmail = await seedPerson(`merge.kept.${kind}-no-fill`);
      const nonEmployee = await seedPerson(`merge.source.${kind}-no-fill`, {
        email: address,
        kind,
      });
      await mergePersons(tdb.appDb, admin, Number(noEmail), Number(nonEmployee), options());
      expect(await personRow(noEmail)).toMatchObject({ email: null, status: "active" });
      expect(await personRow(nonEmployee)).toMatchObject({ email: null, merged_into: noEmail });
      expect(
        await evaluateOidcSignIn(tdb.appDb, {
          action: "create-user",
          email: address,
          emailVerified: true,
          clock,
        }),
      ).toEqual({ allowed: false, reason: "registration_closed" });
    }
  });

  it("refuses when both people have an account in one system and lists each shared system", async () => {
    const target = await seedPerson("merge.kept.same-system");
    const source = await seedPerson("merge.source.same-system");
    for (const system of [systems.extA, systems.extB]) {
      await seedAccount(system, `${system}:same-system:kept`, target);
      await seedAccount(system, `${system}:same-system:source`, source);
    }
    await expectRefused({ target, source }, [
      { reason: "merge_same_system_account", systemCode: "merge-ext-a" },
      { reason: "merge_same_system_account", systemCode: "merge-ext-b" },
    ]);
  });

  it("refuses when both people hold an open grant for one access", async () => {
    const target = await seedPerson("merge.kept.grant-conflict");
    const source = await seedPerson("merge.source.grant-conflict");
    const first = await seedEntitlement(systems.extA, "conflict-first");
    const second = await seedEntitlement(systems.extB, "conflict-second");
    const closed = await seedEntitlement(systems.extA, "conflict-closed");
    await seedGrant(target, first, "active");
    const sourceFirst = await seedGrant(source, first, "revoking");
    await seedGrant(target, second, "pending");
    await seedGrant(source, second, "active");
    await seedGrant(target, closed, "revoked");
    await seedGrant(source, closed, "revoked");
    await expectRefused({ target, source }, [
      { reason: "merge_open_grant_conflict", entitlementId: Number(first) },
      { reason: "merge_open_grant_conflict", entitlementId: Number(second) },
      { reason: "merge_in_progress", grantId: Number(sourceFirst) },
    ]);
  });

  it("refuses when the source has a sign-in user", async () => {
    const target = await seedPerson("merge.kept.sign-in");
    const source = await seedPerson("merge.source.sign-in");
    await seedSignInUser("merge-source-user", source);
    await expectRefused({ target, source }, [{ reason: "merge_source_has_sign_in" }]);
  });

  it("refuses while access changes of the source are still in flight", async () => {
    const target = await seedPerson("merge.kept.in-flight");
    const source = await seedPerson("merge.source.in-flight");
    const pendingEnt = await seedEntitlement(systems.extA, "in-flight-pending");
    const revokingEnt = await seedEntitlement(systems.extA, "in-flight-revoking");
    const activeEnt = await seedEntitlement(systems.extA, "in-flight-active");
    const pending = await seedGrant(source, pendingEnt, "pending");
    const revoking = await seedGrant(source, revokingEnt, "revoking");
    const active = await seedGrant(source, activeEnt, "active");
    const personTask = await seedTask(
      "ensure_account",
      { personId: source, systemId: systems.extA },
      "queued",
    );
    const grantTask = await seedTask("sync_grant", { grantId: active, personId: source }, "queued");
    // A finished and a failed task block nothing.
    await seedTask("ensure_account", { personId: source, systemId: systems.extB }, "failed");
    await seedTask("sync_grant", { grantId: active, personId: target }, "done");
    await expectRefused({ target, source }, [
      { reason: "merge_in_progress", grantId: Number(pending) },
      { reason: "merge_in_progress", grantId: Number(revoking) },
      { reason: "merge_in_progress", taskId: Number(personTask) },
      { reason: "merge_in_progress", taskId: Number(grantTask) },
    ]);
  });

  it("refuses while the source has an open request as author or as beneficiary", async () => {
    const target = await seedPerson("merge.kept.open-request");
    const source = await seedPerson("merge.source.open-request");
    const third = await seedPerson("merge.third.open-request");
    const entitlement = await seedEntitlement(systems.extA, "open-request");
    const authored = await seedRequest(source, source, entitlement, "pending-item");
    const received = await seedRequest(third, source, entitlement, "pending-item");
    await seedRequest(source, target, entitlement);
    await expectRefused({ target, source }, [
      { reason: "merge_open_request", requestId: Number(authored.requestId) },
      { reason: "merge_open_request", requestId: Number(received.requestId) },
    ]);
  });

  it("refuses when both people decided the same request item", async () => {
    const target = await seedPerson("merge.kept.same-item");
    const source = await seedPerson("merge.source.same-item");
    const third = await seedPerson("merge.third.same-item");
    const entitlement = await seedEntitlement(systems.extA, "same-item");
    const shared = await seedRequest(third, third, entitlement);
    const separate = await seedRequest(third, third, entitlement);
    await seedApproval(shared.itemId, target, 1);
    await seedApproval(shared.itemId, source, 2);
    await seedApproval(separate.itemId, source, 1);
    await expectRefused({ target, source }, [
      { reason: "merge_same_item_decision", requestItemId: Number(shared.itemId) },
    ]);
  });

  it("refuses an open grant of the source in a system that names accounts after the person", async () => {
    const target = await seedPerson("merge.kept.derived");
    const source = await seedPerson("merge.source.derived");
    const open = await seedEntitlement(systems.vpn, "derived-open");
    const closed = await seedEntitlement(systems.vpn, "derived-closed");
    const grant = await seedGrant(source, open, "active");
    await seedGrant(source, closed, "revoked");
    await seedAccount(systems.vpn, "vpn:derived-open", source);
    await expectRefused({ target, source }, [
      { reason: "merge_derived_account_grant", grantId: Number(grant) },
    ]);
  });

  it("refuses an account row of the source in a derived system when it holds no open grant", async () => {
    const target = await seedPerson("merge.kept.derived-row");
    const source = await seedPerson("merge.source.derived-row");
    const closed = await seedEntitlement(systems.vpn, "derived-row-closed");
    await seedGrant(source, closed, "revoked");
    const account = await seedAccount(systems.vpn, "vpn:derived-row", source);
    await expectRefused({ target, source }, [
      { reason: "merge_derived_account_row", accountId: Number(account) },
    ]);
  });

  it("refuses when the source owns a resource with a pending item the kept person asked for or receives", async () => {
    const target = await seedPerson("merge.kept.owner-request");
    const source = await seedPerson("merge.source.owner-request");
    const third = await seedPerson("merge.third.owner-request");
    const itemOwned = await seedEntitlement(systems.extA, "owner-item");
    const systemScoped = await seedEntitlement(systems.extB, "owner-system");
    const closedItem = await seedEntitlement(systems.extA, "owner-closed");
    const approvedItem = await seedEntitlement(systems.extA, "owner-approved");
    await db
      .insertInto("entitlement_owner")
      .values([
        { entitlement_id: itemOwned, person_id: source },
        { entitlement_id: closedItem, person_id: source },
        { entitlement_id: approvedItem, person_id: source },
      ])
      .execute();
    await db
      .insertInto("system_owner")
      .values({ system_id: systems.extB, person_id: source })
      .execute();
    const authored = await seedRequest(target, target, itemOwned, "pending-item");
    const received = await seedRequest(third, target, systemScoped, "pending-item");
    await seedRequest(third, third, itemOwned, "pending-item");
    await seedRequest(target, target, approvedItem, "approved-item");
    await seedRequest(target, target, closedItem);
    await expectRefused({ target, source }, [
      { reason: "merge_owner_request_conflict", requestId: Number(authored.requestId) },
      { reason: "merge_owner_request_conflict", requestId: Number(received.requestId) },
    ]);
  });

  it("refuses a disabled kept person and a disabled source with open grants, active bundles, ownerships or active service identities", async () => {
    const active = await seedPerson("merge.kept.disabled");
    const disabledTarget = await seedPerson("merge.kept.off", { status: "disabled" });
    await expectRefused({ target: disabledTarget, source: active }, [
      { reason: "merge_person_disabled", personId: Number(disabledTarget) },
    ]);

    for (const grantStatus of ["pending", "active", "revoking"] as const) {
      const withGrant = await seedPerson(`merge.source.off-grant-${grantStatus}`, {
        status: "disabled",
      });
      const grantId = await seedGrant(
        withGrant,
        await seedEntitlement(systems.extA, `off-grant-${grantStatus}`),
        grantStatus,
      );
      await expectRefused(
        { target: active, source: withGrant },
        grantStatus === "active"
          ? [{ reason: "merge_person_disabled", personId: Number(withGrant) }]
          : [
              { reason: "merge_in_progress", grantId: Number(grantId) },
              { reason: "merge_person_disabled", personId: Number(withGrant) },
            ],
      );
    }

    const withActiveBundle = await seedPerson("merge.source.off-bundle", { status: "disabled" });
    const bundleEnt = await seedEntitlement(systems.extA, "off-bundle-ent");
    const bundleReq = await seedRequest(withActiveBundle, withActiveBundle, bundleEnt);
    const bundleRow = await db
      .insertInto("access_bundle")
      .values({ code: "merge-off-active-bundle", name: "Merge Off Active Bundle" })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("bundle_grant")
      .values({
        person_id: withActiveBundle,
        bundle_id: bundleRow.id,
        request_id: bundleReq.requestId,
        status: "active",
        valid_from: clock.now(),
      })
      .execute();
    await expectRefused({ target: active, source: withActiveBundle }, [
      { reason: "merge_person_disabled", personId: Number(withActiveBundle) },
    ]);

    // Ownership left on a disabled person would wake up on the kept person.
    const entitlementOwner = await seedPerson("merge.source.off-entitlement-owner", {
      status: "disabled",
    });
    await db
      .insertInto("entitlement_owner")
      .values({
        entitlement_id: await seedEntitlement(systems.extA, "off-owned"),
        person_id: entitlementOwner,
      })
      .execute();
    await expectRefused({ target: active, source: entitlementOwner }, [
      { reason: "merge_person_disabled", personId: Number(entitlementOwner) },
    ]);

    const systemOwner = await seedPerson("merge.source.off-system-owner", { status: "disabled" });
    await db
      .insertInto("system_owner")
      .values({ system_id: systems.extB, person_id: systemOwner })
      .execute();
    await expectRefused({ target: active, source: systemOwner }, [
      { reason: "merge_person_disabled", personId: Number(systemOwner) },
    ]);

    const withActiveServiceIdentity = await seedPerson("merge.source.off-active-si", {
      status: "disabled",
    });
    await db
      .insertInto("person")
      .values({
        login: "merge.off.active.si.bot",
        full_name: "Merge Off Active SI",
        kind: "service",
        status: "active",
        owner_id: withActiveServiceIdentity,
        purpose: "CI",
      })
      .execute();
    await expectRefused({ target: active, source: withActiveServiceIdentity }, [
      { reason: "merge_person_disabled", personId: Number(withActiveServiceIdentity) },
    ]);
  });

  it("refuses while either person has an offboarding waiting for approval or its date", async () => {
    const target = await seedPerson("merge.kept.open-plan");
    const source = await seedPerson("merge.source.open-plan");
    const keptPlan = await seedOffboardingPlan({
      personId: target,
      initiatedBy: String(adminPersonId),
      status: "scheduled",
      effectiveAt: new Date("2026-12-31T00:00:00.000Z"),
    });
    const sourcePlan = await seedOffboardingPlan({
      personId: source,
      initiatedBy: String(adminPersonId),
      status: "pending_approval",
    });
    await expectRefused({ target, source }, [
      { reason: "merge_open_offboarding", planId: Number(keptPlan) },
      { reason: "merge_open_offboarding", planId: Number(sourcePlan) },
    ]);
  });

  it("moves the people named in offboarding plans to the kept person", async () => {
    const target = await seedPerson("merge.kept.plan-rows");
    const source = await seedPerson("merge.source.plan-rows", { status: "disabled" });
    const third = await seedPerson("merge.third.plan-rows");
    const closed = await seedOffboardingPlan({
      personId: source,
      initiatedBy: source,
      status: "cancelled",
      approvedBy: source,
      closedBy: source,
    });
    const held = await seedOffboardingPlan({
      personId: third,
      initiatedBy: source,
      status: "scheduled",
      effectiveAt: new Date("2026-12-31T00:00:00.000Z"),
      blockedPersonId: source,
    });

    await mergePersons(tdb.appDb, admin, Number(target), Number(source), options());

    const rows = await db
      .selectFrom("offboarding_plan")
      .select(["id", "person_id", "initiated_by", "approved_by", "closed_by", "blocked_person_id"])
      .where("id", "in", [closed, held])
      .orderBy("id")
      .execute();
    expect(rows).toEqual([
      {
        id: closed,
        person_id: target,
        initiated_by: target,
        approved_by: target,
        closed_by: target,
        blocked_person_id: null,
      },
      {
        id: held,
        person_id: third,
        initiated_by: target,
        approved_by: null,
        closed_by: null,
        blocked_person_id: target,
      },
    ]);
  });

  it("merges a disabled source (empty or with accounts, sign-in user, and closed grants) into an active kept person", async () => {
    const target = await seedPerson("merge.kept.off-empty", {
      email: "off-empty.kept@example.com",
    });
    const source = await seedPerson("merge.source.off-empty", { status: "disabled" });
    const third = await seedPerson("merge.third.off-empty");
    const entitlement = await seedEntitlement(systems.extA, "off-empty");
    // The source holds no account and no grant, only history.
    await seedRequest(source, source, entitlement);
    const foreign = await seedRequest(third, third, entitlement);
    await seedApproval(foreign.itemId, source, 1);

    const preview = await previewPersonMerge(
      tdb.appDb,
      admin,
      Number(target),
      Number(source),
      options(),
    );

    expect(preview).toEqual({
      canMerge: true,
      blockers: [],
      moves: { accounts: 0, grants: 0, bundleGrants: 0, requests: 1, approvals: 1, owners: 0 },
    });
    expect(await mergePersons(tdb.appDb, admin, Number(target), Number(source), options())).toEqual(
      preview,
    );

    expect(await referencesTo(source)).toEqual(NO_REFERENCES);
    expect(await referencesTo(target)).toEqual({
      ...NO_REFERENCES,
      requestAuthors: 1,
      requestBeneficiaries: 1,
      approvals: 1,
    });
    expect(await personRow(source)).toMatchObject({
      status: "disabled",
      merged_into: target,
      disabled_at: clock.now(),
      email: null,
    });
    expect(await personRow(target)).toMatchObject({
      status: "active",
      merged_into: null,
      email: "off-empty.kept@example.com",
    });
    const events = await mergeEvents(target);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      object_id: target,
      details: {
        mergedPersonId: Number(source),
        moved: { accounts: 0, grants: 0, bundleGrants: 0, requests: 1, approvals: 1, owners: 0 },
      },
    });

    // A disabled source with accounts (same system, derived, untrusted sign-in), a sign-in user,
    // and closed grants merges while keeping its accounts and sign-in user attached to the source.
    await seedAccount(systems.identity, "idp:off-kept", target, "off-empty.kept@example.com");
    await seedAccount(systems.extA, "ext-a:off-kept", target);
    const offboarded = await seedPerson("merge.source.off-accounts", { status: "disabled" });
    await seedAccount(systems.identity, "idp:off-source", offboarded, "off-source@example.com");
    await seedAccount(systems.extA, "ext-a:off-source", offboarded);
    await seedAccount(systems.ssh, "ssh:off-source", offboarded);
    await seedSignInUser("merge-off-source-user", offboarded);
    const closedEntRevoked = await seedEntitlement(systems.extA, "off-closed-revoked");
    const closedEntFailed = await seedEntitlement(systems.extB, "off-closed-failed");
    const revokedGrantId = await seedGrant(offboarded, closedEntRevoked, "revoked");
    const failedGrantId = await seedGrant(offboarded, closedEntFailed, "failed");
    const closedBundleReq = await seedRequest(offboarded, offboarded, closedEntRevoked);
    const closedBundle = await db
      .insertInto("access_bundle")
      .values({ code: "merge-off-closed-bundle", name: "Merge Off Closed Bundle" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const closedBundleGrant = await db
      .insertInto("bundle_grant")
      .values({
        person_id: offboarded,
        bundle_id: closedBundle.id,
        request_id: closedBundleReq.requestId,
        status: "revoked",
        valid_from: clock.now(),
        revoked_at: clock.now(),
        revoke_reason: "offboarding",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const offPreview = await previewPersonMerge(
      tdb.appDb,
      admin,
      Number(target),
      Number(offboarded),
      options(),
    );
    expect(offPreview).toEqual({
      canMerge: true,
      blockers: [],
      moves: { accounts: 0, grants: 2, bundleGrants: 1, requests: 1, approvals: 0, owners: 0 },
    });
    expect(
      await mergePersons(tdb.appDb, admin, Number(target), Number(offboarded), options()),
    ).toEqual(offPreview);

    expect(await referencesTo(offboarded)).toEqual({
      ...NO_REFERENCES,
      accounts: 3,
    });
    expect((await syncedEmailOf("idp:off-source")).synced_email).toBe("off-source@example.com");
    const authUserRow = await db
      .selectFrom("auth_user")
      .select("person_id")
      .where("id", "=", "merge-off-source-user")
      .executeTakeFirstOrThrow();
    expect(authUserRow.person_id).toBe(offboarded);
    expect(
      await evaluateOidcSignIn(tdb.appDb, {
        action: "sign-in",
        userId: "merge-off-source-user",
        email: "merge-off-source-user@example.com",
        emailVerified: true,
        identitySystem: IDENTITY_SYSTEM,
        clock,
      }),
    ).toEqual({ allowed: false, reason: "person_disabled" });
    await db
      .updateTable("external_account")
      .set({ created_by_dopusk: true })
      .where("system_id", "=", systems.identity)
      .where("external_id", "=", "idp:off-source")
      .execute();
    expect(await signIn("idp:off-source")).toEqual({
      allowed: false,
      reason: "person_disabled",
    });

    const movedClosedGrants = await db
      .selectFrom("access_grant")
      .select(["id", "person_id", "status"])
      .where("id", "in", [revokedGrantId, failedGrantId])
      .orderBy("id")
      .execute();
    expect(movedClosedGrants).toEqual([
      { id: revokedGrantId, person_id: target, status: "revoked" },
      { id: failedGrantId, person_id: target, status: "failed" },
    ]);
    const movedClosedBundle = await db
      .selectFrom("bundle_grant")
      .select(["id", "person_id", "status"])
      .where("id", "=", closedBundleGrant.id)
      .executeTakeFirstOrThrow();
    expect(movedClosedBundle).toEqual({
      id: closedBundleGrant.id,
      person_id: target,
      status: "revoked",
    });
  });

  it("never merges a person that was already merged into another", async () => {
    const first = await seedPerson("merge.kept.merged-twice");
    const second = await seedPerson("merge.kept.merged-twice-elsewhere");
    const source = await seedPerson("merge.source.merged-twice");
    await mergePersons(tdb.appDb, admin, Number(first), Number(source), options());

    await expectRefused({ target: second, source }, [
      { reason: "merge_person_disabled", personId: Number(source) },
    ]);
    expect(await personRow(source)).toMatchObject({ status: "disabled", merged_into: first });
  });

  it("refuses the administrator's own person on either side", async () => {
    const other = await seedPerson("merge.source.self");
    await expectRefused({ target: String(adminPersonId), source: other }, [
      { reason: "own_account", personId: adminPersonId },
    ]);
    await expectRefused({ target: other, source: String(adminPersonId) }, [
      { reason: "own_account", personId: adminPersonId },
    ]);
  });

  it("lists every broken rule of one pair in rule order and changes nothing", async () => {
    const target = String(adminPersonId);
    const source = await seedPerson("merge.source.everything", {
      kind: "legacy",
      status: "active",
      email: "everything.source@example.com",
    });
    const third = await seedPerson("merge.third.everything");
    await seedAccount(systems.extA, "everything:kept", target);
    await seedAccount(systems.extA, "everything:source", source);
    const derivedAccount = await seedAccount(systems.ssh, "ssh:everything", source);
    const conflict = await seedEntitlement(systems.extA, "everything-conflict");
    const inFlight = await seedEntitlement(systems.extA, "everything-in-flight");
    const derived = await seedEntitlement(systems.vpn, "everything-derived");
    const owned = await seedEntitlement(systems.extB, "everything-owned");
    const decidedEntitlement = await seedEntitlement(systems.extA, "everything-decided");
    const identityImported = await seedEntitlement(systems.identity, "everything-identity");
    await seedGrant(target, conflict, "active");
    await seedGrant(source, conflict, "active");
    const inFlightGrant = await seedGrant(source, inFlight, "pending");
    const derivedGrant = await seedGrant(source, derived, "active");
    await seedGrant(source, identityImported, "active");
    const untrustedAccount = await seedAccount(systems.identity, "idp:everything", source);
    const personTask = await seedTask(
      "ensure_account",
      { personId: source, systemId: systems.extA },
      "queued",
    );
    await seedSignInUser("merge-everything-user", source);
    const openRequest = await seedRequest(source, third, inFlight, "pending-item");
    const ownedRequest = await seedRequest(third, target, owned, "pending-item");
    const decided = await seedRequest(third, third, decidedEntitlement);
    await seedApproval(decided.itemId, target, 1);
    await seedApproval(decided.itemId, source, 2);
    await db
      .insertInto("system_owner")
      .values({ system_id: systems.extB, person_id: source })
      .execute();

    await expectRefused({ target, source }, [
      { reason: "merge_same_system_account", systemCode: "merge-ext-a" },
      { reason: "merge_open_grant_conflict", entitlementId: Number(conflict) },
      { reason: "merge_source_has_sign_in" },
      { reason: "merge_in_progress", grantId: Number(inFlightGrant) },
      { reason: "merge_in_progress", taskId: Number(personTask) },
      { reason: "merge_open_request", requestId: Number(openRequest.requestId) },
      { reason: "merge_same_item_decision", requestItemId: Number(decided.itemId) },
      { reason: "merge_derived_account_grant", grantId: Number(derivedGrant) },
      { reason: "merge_derived_account_row", accountId: Number(derivedAccount) },
      { reason: "merge_owner_request_conflict", requestId: Number(ownedRequest.requestId) },
      { reason: "merge_identity_link_untrusted", accountId: Number(untrustedAccount) },
      { reason: "own_account", personId: adminPersonId },
    ]);

    // When the same source is disabled, its accounts and sign-in stay on the source and stop
    // firing account/sign-in blockers while open grants, tasks, requests, ownerships and
    // merge_person_disabled still fire in rule order.
    await db
      .updateTable("person")
      .set({ status: "disabled", disabled_at: clock.now() })
      .where("id", "=", source)
      .execute();
    await expectRefused({ target, source }, [
      { reason: "merge_open_grant_conflict", entitlementId: Number(conflict) },
      { reason: "merge_in_progress", grantId: Number(inFlightGrant) },
      { reason: "merge_in_progress", taskId: Number(personTask) },
      { reason: "merge_open_request", requestId: Number(openRequest.requestId) },
      { reason: "merge_same_item_decision", requestItemId: Number(decided.itemId) },
      { reason: "merge_derived_account_grant", grantId: Number(derivedGrant) },
      { reason: "merge_owner_request_conflict", requestId: Number(ownedRequest.requestId) },
      { reason: "merge_person_disabled", personId: Number(source) },
      { reason: "own_account", personId: adminPersonId },
    ]);
  });

  it("shows the same moves and the same blockers in the preview as the merge gives", async () => {
    const target = await seedPerson("merge.kept.preview");
    const source = await seedPerson("merge.source.preview");
    const third = await seedPerson("merge.third.preview");
    await seedAccount(systems.extA, "preview:source", source);
    await seedAccount(systems.extB, "preview:source-too", source);
    const read = await seedEntitlement(systems.extA, "preview-read");
    const owned = await seedEntitlement(systems.extA, "preview-owned");
    await seedGrant(source, read, "active");
    await seedRequest(source, source, read);
    const foreign = await seedRequest(third, third, read);
    const keptForeign = await seedRequest(third, third, owned);
    const keptForeignExtra = await seedRequest(third, third, read);
    await seedApproval(foreign.itemId, source, 1);
    await seedApproval(keptForeign.itemId, target, 1);
    await seedApproval(keptForeignExtra.itemId, target, 1);
    await db
      .insertInto("entitlement_owner")
      .values([
        { entitlement_id: owned, person_id: source },
        { entitlement_id: owned, person_id: target },
      ])
      .execute();

    const preview = await previewPersonMerge(
      tdb.appDb,
      admin,
      Number(target),
      Number(source),
      options(),
    );

    expect(preview).toEqual({
      canMerge: true,
      blockers: [],
      moves: { accounts: 2, grants: 1, bundleGrants: 0, requests: 1, approvals: 1, owners: 0 },
    });
    expect(await mergePersons(tdb.appDb, admin, Number(target), Number(source), options())).toEqual(
      preview,
    );

    const blocked = await seedPerson("merge.source.preview-blocked");
    const entitlement = await seedEntitlement(systems.extB, "preview-blocked");
    await seedGrant(target, entitlement, "active");
    await seedGrant(blocked, entitlement, "active");
    const blockedPreview = await previewPersonMerge(
      tdb.appDb,
      admin,
      Number(target),
      Number(blocked),
      options(),
    );
    const error = await refusalOf(() =>
      mergePersons(tdb.appDb, admin, Number(target), Number(blocked), options()),
    );

    expect(blockedPreview).toMatchObject({
      canMerge: false,
      blockers: [{ reason: "merge_open_grant_conflict", entitlementId: Number(entitlement) }],
    });
    expect(error).toMatchObject({
      code: "conflict",
      details: { reason: "merge_blocked", blockers: blockedPreview.blockers },
    });
  });

  it("keeps a sign-in link trusted when the merge would have made it untrusted", async () => {
    // (1) The kept person's identity link is trusted through its absent address.
    const kept = await seedPerson("merge.kept.link-kept");
    const keptSource = await seedPerson("merge.source.link-kept", {
      email: "link.kept@example.com",
    });
    const keptImport = await seedEntitlement(systems.identity, "link-kept-import");
    await seedGrant(kept, keptImport, "active");
    await seedAccount(systems.identity, "idp:link-kept", kept);
    expect(await signIn("idp:link-kept")).toEqual({
      allowed: true,
      matchedStep: "external_account",
      personId: kept,
    });
    await mergePersons(tdb.appDb, admin, Number(kept), Number(keptSource), options());
    expect(await personRow(kept)).toMatchObject({ email: "link.kept@example.com" });
    expect((await syncedEmailOf("idp:link-kept")).synced_email).toBe("link.kept@example.com");
    expect(await signIn("idp:link-kept")).toEqual({
      allowed: true,
      matchedStep: "external_account",
      personId: kept,
    });

    // (2) The identity link of the source was trusted through its absent address or its mark.
    for (const [name, sourceEmail, mark] of [
      ["moved", null, null],
      ["marked", "link.marked@example.com", "link.marked@example.com"],
    ] as const) {
      const target = await seedPerson(`merge.kept.link-${name}`, {
        email: `link.${name}.kept@example.com`,
      });
      const source = await seedPerson(`merge.source.link-${name}`, { email: sourceEmail });
      const imported = await seedEntitlement(systems.identity, `link-${name}-import`);
      await seedGrant(source, imported, "active");
      await seedAccount(systems.identity, `idp:link-${name}`, source, mark);
      expect(await signIn(`idp:link-${name}`)).toMatchObject({ allowed: true, personId: source });

      await mergePersons(tdb.appDb, admin, Number(target), Number(source), options());

      expect((await syncedEmailOf(`idp:link-${name}`)).synced_email).toBe(
        `link.${name}.kept@example.com`,
      );
      expect(await signIn(`idp:link-${name}`)).toEqual({
        allowed: true,
        matchedStep: "external_account",
        personId: target,
      });
    }

    // (3) Even when the snapshot also confirmed the address, the mark is updated so later
    // unconfirmed address changes keep working.
    const verifiedTarget = await seedPerson("merge.kept.link-verified-and-marked", {
      email: "link.verified.kept@example.com",
    });
    const verifiedSource = await seedPerson("merge.source.link-verified-and-marked", {
      email: "link.verified.source@example.com",
    });
    const verifiedImport = await seedEntitlement(systems.identity, "link-verified-import");
    await seedGrant(verifiedSource, verifiedImport, "active");
    await seedAccount(
      systems.identity,
      "idp:link-verified-and-marked",
      verifiedSource,
      "link.verified.source@example.com",
    );
    await seedSnapshotObject(systems.identity, "account", "idp:link-verified-and-marked", "", {
      emailVerified: true,
    });

    await mergePersons(tdb.appDb, admin, Number(verifiedTarget), Number(verifiedSource), options());

    expect((await syncedEmailOf("idp:link-verified-and-marked")).synced_email).toBe(
      "link.verified.kept@example.com",
    );
    await db
      .updateTable("external_object")
      .set({ attrs: "{}" })
      .where("system_id", "=", systems.identity)
      .where("kind", "=", "account")
      .where("external_id", "=", "idp:link-verified-and-marked")
      .execute();
    expect(await signIn("idp:link-verified-and-marked")).toEqual({
      allowed: true,
      matchedStep: "external_account",
      personId: verifiedTarget,
    });
  });

  it("preserves people-import trust and refuses a merge that would increase it", async () => {
    const target = await seedPerson("merge.people-import.target", {
      email: "people-import.target@example.com",
    });
    const source = await seedPerson("merge.people-import.source");
    const account = await seedAccount(systems.identity, "idp:people-import", source);
    await db
      .updateTable("external_account")
      .set({ person_imported_at: clock.now() })
      .where("id", "=", account)
      .execute();
    expect(await signIn("idp:people-import")).toMatchObject({ allowed: true, personId: source });
    await mergePersons(tdb.appDb, admin, Number(target), Number(source), options());
    expect((await syncedEmailOf("idp:people-import")).synced_email).toBe(
      "people-import.target@example.com",
    );
    expect(await signIn("idp:people-import")).toMatchObject({ allowed: true, personId: target });

    await seedPerson("merge.people-import.email-owner", {
      email: "people-import.shared@example.com",
    });
    const empty = await seedPerson("merge.people-import.empty");
    const untrusted = await seedPerson("merge.people-import.untrusted", {
      email: "people-import.shared@example.com",
      kind: "legacy",
    });
    const untrustedAccount = await seedAccount(
      systems.identity,
      "idp:people-import-untrusted",
      untrusted,
    );
    await db
      .updateTable("external_account")
      .set({ person_imported_at: clock.now() })
      .where("id", "=", untrustedAccount)
      .execute();
    expect(await signIn("idp:people-import-untrusted")).toEqual({
      allowed: false,
      reason: "registration_closed",
    });
    await expectRefused({ target: empty, source: untrusted }, [
      { reason: "merge_identity_link_untrusted", accountId: Number(untrustedAccount) },
    ]);
  });

  it("never makes a sign-in link trusted that was untrusted before the merge", async () => {
    const target = await seedPerson("merge.kept.link-untrusted", {
      email: "link.untrusted.kept@example.com",
    });
    // An address set another way than from the account's confirmed snapshot never matches the mark.
    const source = await seedPerson("merge.source.link-untrusted", {
      email: "link.untrusted.source@example.com",
    });
    const imported = await seedEntitlement(systems.identity, "link-untrusted-import");
    await seedGrant(source, imported, "active");
    await seedAccount(systems.identity, "idp:link-untrusted", source);
    expect(await signIn("idp:link-untrusted")).toEqual({
      allowed: false,
      reason: "registration_closed",
    });

    await mergePersons(tdb.appDb, admin, Number(target), Number(source), options());

    expect((await syncedEmailOf("idp:link-untrusted")).synced_email).toBeNull();
    expect(await signIn("idp:link-untrusted")).toEqual({
      allowed: false,
      reason: "registration_closed",
    });
  });

  it("refuses when merging would make an untrusted sign-in link trusted", async () => {
    // A third employee holds the address, so the kept person remains without an address.
    await seedPerson("merge.third.untrusted-kept", { email: "untrusted.shared@example.com" });
    const target = await seedPerson("merge.kept.untrusted-no-address");
    const source = await seedPerson("merge.source.untrusted-legacy", {
      email: "untrusted.shared@example.com",
      kind: "legacy",
    });
    const imported = await seedEntitlement(systems.identity, "link-untrusted-held-import");
    await seedGrant(source, imported, "active");
    const account = await seedAccount(systems.identity, "idp:link-untrusted-held", source);
    expect(await signIn("idp:link-untrusted-held")).toEqual({
      allowed: false,
      reason: "registration_closed",
    });

    await expectRefused({ target, source }, [
      { reason: "merge_identity_link_untrusted", accountId: Number(account) },
    ]);
    expect(await signIn("idp:link-untrusted-held")).toEqual({
      allowed: false,
      reason: "registration_closed",
    });
  });

  it("refuses new trust for another sign-in provider while leaving other systems alone", async () => {
    const mergeOptions = { ...options(), signInSystems: [IDENTITY_SYSTEM, "merge-ext-a"] };
    await seedPerson("merge.provider.email-owner", { email: "provider.shared@example.com" });
    const target = await seedPerson("merge.provider.empty");
    const source = await seedPerson("merge.provider.untrusted", {
      email: "provider.shared@example.com",
      kind: "legacy",
    });
    const account = await seedAccount(systems.extA, "provider:untrusted", source);
    await db
      .updateTable("external_account")
      .set({ person_imported_at: clock.now() })
      .where("id", "=", account)
      .execute();
    const preview = await previewPersonMerge(
      tdb.appDb,
      admin,
      Number(target),
      Number(source),
      mergeOptions,
    );
    expect(preview.blockers).toContainEqual({
      reason: "merge_identity_link_untrusted",
      accountId: Number(account),
    });
    const error = await refusalOf(() =>
      mergePersons(tdb.appDb, admin, Number(target), Number(source), mergeOptions),
    );
    expect(error.details).toMatchObject({ reason: "merge_blocked", blockers: preview.blockers });

    const otherTarget = await seedPerson("merge.nonprovider.empty");
    const otherSource = await seedPerson("merge.nonprovider.untrusted", {
      email: "provider.shared@example.com",
      kind: "legacy",
    });
    const otherAccount = await seedAccount(systems.extB, "nonprovider:untrusted", otherSource);
    await db
      .updateTable("external_account")
      .set({ person_imported_at: clock.now() })
      .where("id", "=", otherAccount)
      .execute();
    expect(
      (
        await previewPersonMerge(
          tdb.appDb,
          admin,
          Number(otherTarget),
          Number(otherSource),
          mergeOptions,
        )
      ).canMerge,
    ).toBe(true);
    await mergePersons(tdb.appDb, admin, Number(otherTarget), Number(otherSource), mergeOptions);
  });

  it("preserves trusted links for every sign-in provider in the same merge", async () => {
    const mergeOptions = { ...options(), signInSystems: [IDENTITY_SYSTEM, "merge-ext-a"] };
    const target = await seedPerson("merge.providers.target", {
      email: "providers.target@example.com",
    });
    const source = await seedPerson("merge.providers.source", {
      email: "providers.source@example.com",
    });
    const identity = await seedAccount(
      systems.identity,
      "providers:identity",
      source,
      "providers.source@example.com",
    );
    const provider = await seedAccount(
      systems.extA,
      "providers:second",
      source,
      "providers.source@example.com",
    );
    const nonProvider = await seedAccount(
      systems.extB,
      "providers:non-provider",
      source,
      "providers.source@example.com",
    );
    await db
      .updateTable("external_account")
      .set({ person_imported_at: clock.now() })
      .where("id", "in", [identity, provider, nonProvider])
      .execute();
    await mergePersons(tdb.appDb, admin, Number(target), Number(source), mergeOptions);
    const links = await db
      .selectFrom("external_account")
      .select(["id", "person_id", "synced_email"])
      .where("id", "in", [identity, provider, nonProvider])
      .orderBy("id")
      .execute();
    expect(links).toEqual([
      { id: identity, person_id: target, synced_email: "providers.target@example.com" },
      { id: provider, person_id: target, synced_email: "providers.target@example.com" },
      { id: nonProvider, person_id: target, synced_email: "providers.source@example.com" },
    ]);
  });

  // Signs in through "merge-ext-a", where an administrator may link accounts by hand.
  async function seedManualLink(
    externalId: string,
    personId: string,
    attrs: Record<string, unknown> = {},
  ) {
    const account = await seedAccount(systems.extA, externalId, null);
    await seedSnapshotObject(systems.extA, "account", externalId, "", attrs);
    await changeManualAccountLink(tdb.appDb, admin, Number(account), Number(personId), "link", {
      identitySystem: IDENTITY_SYSTEM,
      clock,
    });
    return account;
  }

  it("refuses to move a manual sign-in link that the merge would make trusted", async () => {
    const mergeOptions = { ...options(), signInSystems: [IDENTITY_SYSTEM, "merge-ext-a"] };
    const target = await seedPerson("merge.manual.target");
    const source = await seedPerson("merge.manual.source");
    const account = await seedManualLink("manual:source", source, { emailVerified: true });

    const error = await refusalOf(() =>
      mergePersons(tdb.appDb, admin, Number(target), Number(source), mergeOptions),
    );
    expect(error.details).toMatchObject({
      reason: "merge_blocked",
      blockers: [{ reason: "merge_identity_link_untrusted", accountId: Number(account) }],
    });

    // The kept person's own manual link gains no trust, so it does not block a merge.
    const holder = await seedPerson("merge.manual.holder");
    const copy = await seedPerson("merge.manual.copy");
    await seedManualLink("manual:holder", holder, { emailVerified: true });
    await mergePersons(tdb.appDb, admin, Number(holder), Number(copy), mergeOptions);
  });

  it("does not rewrite a manual link mark, which would trust it after the merge", async () => {
    const mergeOptions = { ...options(), signInSystems: [IDENTITY_SYSTEM, "merge-ext-a"] };
    const target = await seedPerson("merge.manual-mark.target", {
      email: "manual-mark.target@example.com",
    });
    const source = await seedPerson("merge.manual-mark.source");
    const imported = await seedEntitlement(systems.extA, "manual-mark-import");
    await seedGrant(source, imported, "active");
    const account = await seedManualLink("manual:mark", source);

    await mergePersons(tdb.appDb, admin, Number(target), Number(source), mergeOptions);

    expect(
      await db
        .selectFrom("external_account")
        .select(["person_id", "synced_email"])
        .where("id", "=", account)
        .executeTakeFirstOrThrow(),
    ).toEqual({ person_id: target, synced_email: null });
    expect(
      await evaluateOidcSignIn(tdb.appDb, {
        action: "create-user",
        sub: "manual:mark",
        emailVerified: false,
        identitySystem: "merge-ext-a",
        clock,
      }),
    ).toEqual({ allowed: false, reason: "registration_closed" });
  });

  it("keeps a manual link manual across two merges until it is unlinked", async () => {
    const mergeOptions = { ...options(), signInSystems: [IDENTITY_SYSTEM, "merge-ext-a"] };
    const first = await seedPerson("merge.chain.first");
    const second = await seedPerson("merge.chain.second");
    const kept = await seedPerson("merge.chain.kept");
    const account = await seedManualLink("manual:chain", first);
    await mergePersons(tdb.appDb, admin, Number(second), Number(first), mergeOptions);
    await mergePersons(tdb.appDb, admin, Number(kept), Number(second), mergeOptions);
    // A later snapshot confirms the address of the account.
    await db
      .updateTable("external_object")
      .set({ attrs: JSON.stringify({ emailVerified: true }) })
      .where("system_id", "=", systems.extA)
      .where("external_id", "=", "manual:chain")
      .execute();
    const signInThroughSecondProvider = () =>
      evaluateOidcSignIn(tdb.appDb, {
        action: "create-user",
        sub: "manual:chain",
        emailVerified: false,
        identitySystem: "merge-ext-a",
        clock,
      });
    const cardAccount = async () =>
      (await getPersonCard(tdb.appDb, admin, Number(kept), { clock })).accounts?.find(
        (item) => item.id === Number(account),
      );

    expect(await signInThroughSecondProvider()).toEqual({
      allowed: false,
      reason: "registration_closed",
    });
    expect(await cardAccount()).toMatchObject({ manualLink: true });

    await changeManualAccountLink(tdb.appDb, admin, Number(account), Number(kept), "unlink", {
      identitySystem: IDENTITY_SYSTEM,
      clock,
    });
    // Linked again without a manual event, as a snapshot links an account.
    await db
      .updateTable("external_account")
      .set({ person_id: kept })
      .where("id", "=", account)
      .execute();

    expect(await cardAccount()).toMatchObject({ id: Number(account) });
    expect((await cardAccount())?.manualLink).toBeUndefined();
    expect(await signInThroughSecondProvider()).toEqual({
      allowed: true,
      matchedStep: "external_account",
      personId: kept,
    });
  });

  it("answers validation, not_found and forbidden before changing anything", async () => {
    const person = await seedPerson("merge.kept.guards");
    const eventsBefore = await countRows("audit_event");
    const user: Actor = {
      kind: "user",
      userId: "merge-plain-user",
      personId: Number(person),
      login: "merge.kept.guards",
      role: "user",
      locale: "en",
    };

    expect(
      await refusalOf(() =>
        mergePersons(tdb.appDb, admin, Number(person), Number(person), options()),
      ),
    ).toMatchObject({ code: "validation" });
    expect(
      await refusalOf(() => mergePersons(tdb.appDb, admin, Number(person), 999_999_999, options())),
    ).toMatchObject({ code: "not_found" });
    expect(
      await refusalOf(() =>
        previewPersonMerge(tdb.appDb, user, Number(person), 999_999_999, options()),
      ),
    ).toMatchObject({ code: "forbidden", details: { reason: "admin_required" } });
    expect(await countRows("audit_event")).toBe(eventsBefore);
    expect(await personRow(person)).toMatchObject({ status: "active", merged_into: null });
  });

  it("hides merged people from listPeople by default and exposes mergedInto when requested and on getPersonCard", async () => {
    const kept = await seedPerson("merge.read.kept", {
      title: "Staff Engineer",
      team: "Platform",
    });
    const source = await seedPerson("merge.read.source", {
      kind: "legacy",
    });
    const offboarded = await seedPerson("merge.read.offboarded", {
      status: "disabled",
    });

    await mergePersons(tdb.appDb, admin, Number(kept), Number(source), options());

    const defaultList = await listPeople(tdb.appDb, admin, { q: "merge.read." });
    expect(defaultList.items.map((item) => item.id).sort()).toEqual(
      [Number(kept), Number(offboarded)].sort(),
    );

    const disabledOnly = await listPeople(tdb.appDb, admin, {
      q: "merge.read.",
      status: "disabled",
    });
    expect(disabledOnly.items.map((item) => item.id)).toEqual([Number(offboarded)]);

    const withMerged = await listPeople(tdb.appDb, admin, {
      q: "merge.read.",
      includeMerged: true,
    });
    const mergedItem = withMerged.items.find((item) => item.id === Number(source));
    expect(mergedItem).toMatchObject({
      id: Number(source),
      status: "disabled",
      mergedInto: {
        id: Number(kept),
        login: "merge.read.kept",
        fullName: "merge.read.kept",
        kind: "employee",
        status: "active",
        title: "Staff Engineer",
        team: "Platform",
      },
    });
    const keptItem = withMerged.items.find((item) => item.id === Number(kept));
    expect(keptItem?.mergedInto).toBeUndefined();

    const mergedCard = await getPersonCard(tdb.appDb, admin, Number(source), { clock });
    expect(mergedCard.person.mergedInto).toEqual(mergedItem?.mergedInto);

    const keptCard = await getPersonCard(tdb.appDb, admin, Number(kept), { clock });
    expect(keptCard.person.mergedInto).toBeUndefined();
  });

  it("transfers owned service identities on merge and rejects merging an owned service identity with merge_service_identity", async () => {
    const kept = await seedPerson("merge.si.kept", { email: "merge.si.kept@example.com" });
    const source = await seedPerson("merge.si.source");
    const serviceIdentity = (
      await db
        .insertInto("person")
        .values({
          login: "merge.si.bot",
          full_name: "Merge CI Bot",
          kind: "service",
          status: "active",
          owner_id: source,
          purpose: "CI deployments",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

    // Merging an owned service identity (either as source or as kept target) is refused.
    await expectRefused({ target: kept, source: serviceIdentity }, [
      { reason: "merge_service_identity", personId: Number(serviceIdentity) },
    ]);
    await expectRefused({ target: serviceIdentity, source: kept }, [
      { reason: "merge_service_identity", personId: Number(serviceIdentity) },
    ]);

    // Merging source into kept moves owner_id and records service_identity.owner_changed.
    const preview = await previewPersonMerge(
      tdb.appDb,
      admin,
      Number(kept),
      Number(source),
      options(),
    );
    expect(preview).toMatchObject({ canMerge: true, blockers: [], moves: { owners: 1 } });

    const merged = await mergePersons(tdb.appDb, admin, Number(kept), Number(source), options());
    expect(merged).toMatchObject({ canMerge: true, blockers: [], moves: { owners: 1 } });

    const updatedSi = await db
      .selectFrom("person")
      .select(["owner_id", "status"])
      .where("id", "=", serviceIdentity)
      .executeTakeFirstOrThrow();
    expect(updatedSi).toEqual({ owner_id: kept, status: "active" });

    const ownerChanged = await db
      .selectFrom("audit_event")
      .select("details")
      .where("action", "=", AUDIT_ACTION.SERVICE_IDENTITY_OWNER_CHANGED)
      .where("object_id", "=", serviceIdentity)
      .executeTakeFirstOrThrow();
    expect(ownerChanged.details).toMatchObject({
      personId: Number(serviceIdentity),
      source: "merge",
      before: { ownerId: Number(source) },
      after: { ownerId: Number(kept) },
    });
  });
});
