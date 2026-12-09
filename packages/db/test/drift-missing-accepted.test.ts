import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createTestDatabase, type TestDatabase } from "@dopusk/testing";
import { sql } from "kysely";
import { down, up } from "../src/migrations/032_drift_missing_accepted";

type DriftKind = "extra" | "missing" | "object" | "account" | "direct_role";

const RESOLVED_AT = new Date("2026-12-01T09:00:00Z");

describe("032_drift_missing_accepted migration", () => {
  let tdb: TestDatabase;
  let runId: string;
  let entitlementId: string;
  let accountId: string;
  let grantSeq = 0;

  beforeAll(async () => {
    tdb = await createTestDatabase();
    const person = await tdb.ownerDb
      .insertInto("person")
      .values({ login: "alice", full_name: "Alice Example" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const system = await tdb.ownerDb
      .insertInto("target_system")
      .values({ code: "gitlab", name: "GitLab", connector_type: "gitlab", mark: 0 })
      .returning("id")
      .executeTakeFirstOrThrow();
    const account = await tdb.ownerDb
      .insertInto("external_account")
      .values({ system_id: system.id, external_id: "ext-alice", person_id: person.id })
      .returning("id")
      .executeTakeFirstOrThrow();
    const entitlement = await tdb.ownerDb
      .insertInto("entitlement")
      .values({
        system_id: system.id,
        code: "dev",
        name: "Developers",
        external_ref: JSON.stringify({ object: "group:dev" }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const run = await tdb.ownerDb
      .insertInto("reconcile_run")
      .values({ system_id: system.id, ceiling: "observe" })
      .returning("id")
      .executeTakeFirstOrThrow();
    accountId = account.id;
    entitlementId = entitlement.id;
    runId = run.id;
  }, 120_000);

  afterAll(async () => {
    await tdb?.stop();
  }, 60_000);

  // `missing` needs its own grant: one open drift item per grant is unique.
  async function openDrift(kind: DriftKind): Promise<string> {
    const base = { run_id: runId };
    const row =
      kind === "extra"
        ? { ...base, kind, entitlement_id: entitlementId, external_account_id: accountId }
        : kind === "missing"
          ? { ...base, kind, entitlement_id: entitlementId, grant_id: await newGrant() }
          : kind === "object"
            ? { ...base, kind, entitlement_id: entitlementId }
            : { ...base, kind, external_account_id: accountId };
    const inserted = await tdb.ownerDb
      .insertInto("drift_event")
      .values(row)
      .returning("id")
      .executeTakeFirstOrThrow();
    return inserted.id;
  }

  async function newGrant(): Promise<string> {
    grantSeq += 1;
    const person = await tdb.ownerDb
      .insertInto("person")
      .values({ login: `holder-${grantSeq}`, full_name: `Holder ${grantSeq}` })
      .returning("id")
      .executeTakeFirstOrThrow();
    const grant = await tdb.ownerDb
      .insertInto("access_grant")
      .values({
        person_id: person.id,
        entitlement_id: entitlementId,
        origin: "import",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return grant.id;
  }

  const resolve = (id: string, resolution: "accepted" | "disappeared") =>
    tdb.appDb
      .updateTable("drift_event")
      .set({ resolved_at: RESOLVED_AT, resolution })
      .where("id", "=", id)
      .execute();

  const constraintDefinition = async (): Promise<string> => {
    const result = await sql<{ def: string }>`
      SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conrelid = 'drift_event'::regclass AND conname = 'drift_event_check2'
    `.execute(tdb.ownerDb);
    return result.rows[0]?.def ?? "";
  };

  it.each(["extra", "missing"] as const)("allows accepting an open %s item", async (kind) => {
    const id = await openDrift(kind);
    await resolve(id, "accepted");
    const row = await tdb.appDb
      .selectFrom("drift_event")
      .select("resolution")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(row.resolution).toBe("accepted");
  });

  it.each(["object", "account", "direct_role"] as const)(
    "still rejects accepting an open %s item",
    async (kind) => {
      const id = await openDrift(kind);
      await expect(resolve(id, "accepted")).rejects.toMatchObject({
        code: "23514",
        constraint: "drift_event_check2",
      });
      await resolve(id, "disappeared");
    },
  );

  it("rolls back to extra-only acceptance, keeps accepted missing history as disappeared, and applies again", async () => {
    const missingId = await openDrift("missing");
    await resolve(missingId, "accepted");
    const extraId = await openDrift("extra");
    await resolve(extraId, "accepted");
    const upDefinition = await constraintDefinition();

    await tdb.ownerDb.transaction().execute((trx) => down(trx));
    try {
      const rows = await sql<{ id: string; resolution: string }>`
        SELECT id, resolution FROM drift_event WHERE id IN (${missingId}, ${extraId}) ORDER BY id
      `.execute(tdb.ownerDb);
      expect(rows.rows).toEqual([
        { id: missingId, resolution: "disappeared" },
        { id: extraId, resolution: "accepted" },
      ]);
      expect(await constraintDefinition()).not.toBe(upDefinition);

      const openMissing = await openDrift("missing");
      await expect(resolve(openMissing, "accepted")).rejects.toMatchObject({
        code: "23514",
        constraint: "drift_event_check2",
      });
      await resolve(openMissing, "disappeared");
    } finally {
      await tdb.ownerDb.transaction().execute((trx) => up(trx));
    }

    expect(await constraintDefinition()).toBe(upDefinition);
    const reopened = await openDrift("missing");
    await resolve(reopened, "accepted");
  });
});
