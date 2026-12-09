import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { type Actor, createOutbox, requestOffboarding } from "@dopusk/core";
import { createApiBoss, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import {
  createOffboardingExecuteSchedule,
  OFFBOARDING_EXECUTE_CRON,
  OFFBOARDING_EXECUTE_SCHEDULE,
} from "../src/handlers/offboarding";

function makeConfig(dbUrl: string): AppConfig {
  return loadConfig(
    {
      DOPUSK_ENV: "test",
      DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
      DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
      DOPUSK_DATABASE_URL: dbUrl,
    },
    {
      profile: "worker",
      yaml: [
        "app:",
        "  baseUrl: https://dopusk.example.com",
        "auth:",
        "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
        "  identitySystem: keycloak",
        "systems: []",
        "",
      ].join("\n"),
    },
  );
}

const DAY = 24 * 60 * 60_000;

describe("worker offboarding execution schedule", () => {
  let tdb: TestDatabase;
  let boss: PgBoss;
  let admin: Actor;
  const clock = new ManualClock("2026-12-08T10:00:00.000Z");
  let seq = 0;

  const context = (data?: unknown) => ({
    db: tdb.appDb,
    clock,
    signal: new AbortController().signal,
    ...(data !== undefined ? { data } : {}),
  });

  async function scheduledLeaver(): Promise<{
    personId: string;
    planId: number;
    effectiveAt: string;
  }> {
    seq += 1;
    const person = await tdb.ownerDb
      .insertInto("person")
      .values({ login: `sched.leaver.${seq}`, full_name: `Leaver ${seq}`, kind: "employee" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const effectiveAt = new Date(clock.now().getTime() + DAY).toISOString();
    const plan = await requestOffboarding(
      tdb.appDb,
      admin,
      Number(person.id),
      { justification: "Leaves the team", effectiveAt },
      { clock, outbox: createOutbox({ boss }), connectorSchemas: {}, boss },
    );
    if ("kind" in plan) throw new Error("expected a plan");
    return { personId: person.id, planId: plan.id, effectiveAt };
  }

  const statusOf = async (personId: string) =>
    (
      await tdb.ownerDb
        .selectFrom("person")
        .select("status")
        .where("id", "=", personId)
        .executeTakeFirstOrThrow()
    ).status;

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
    boss = createApiBoss(tdb.url);
    await boss.start();
    for (const login of ["sched.admin1", "sched.admin2"]) {
      const person = await tdb.ownerDb
        .insertInto("person")
        .values({ login, full_name: login, kind: "employee" })
        .returning("id")
        .executeTakeFirstOrThrow();
      await tdb.ownerDb
        .insertInto("auth_user")
        .values({
          id: `u-${login}`,
          name: login,
          email: `${login}@example.com`,
          email_verified: true,
          role: "admin",
          banned: false,
          person_id: person.id,
          locale: "en",
        })
        .execute();
      if (login === "sched.admin1") {
        admin = {
          kind: "user",
          userId: `u-${login}`,
          personId: Number(person.id),
          login,
          role: "admin",
          locale: "en",
        };
      }
    }
  }, 120_000);

  afterAll(async () => {
    await boss?.stop().catch(() => {});
    await tdb?.stop();
  }, 60_000);

  it("registers a per-minute safety sweep on the queue that carries the delayed jobs", () => {
    const schedule = createOffboardingExecuteSchedule({ config: makeConfig(tdb.url), boss });
    expect(schedule.name).toBe(OFFBOARDING_EXECUTE_SCHEDULE);
    expect(schedule.cron).toBe(OFFBOARDING_EXECUTE_CRON);
  });

  it("builds the schedule for a configuration whose connection its connector rejects", () => {
    const config = makeConfig(tdb.url);
    const rejected = {
      ...config,
      systems: [
        {
          code: "ssh-rejected",
          name: "ssh-rejected",
          type: "ssh-ca",
          reconcileCeiling: "off" as const,
          connection: { caAlgorithm: "ssh-mldsa44-ed25519" },
          secrets: {},
        },
      ],
    };

    expect(() => createOffboardingExecuteSchedule({ config: rejected, boss })).not.toThrow();
  });

  it("sweeps due plans on a cron run and leaves the ones not yet due", async () => {
    const schedule = createOffboardingExecuteSchedule({ config: makeConfig(tdb.url), boss });
    const due = await scheduledLeaver();
    const later = await scheduledLeaver();

    await schedule.handler(context({}));
    expect(await statusOf(due.personId)).toBe("active");

    clock.advanceBy(DAY + 60_000);
    await tdb.ownerDb
      .updateTable("offboarding_plan")
      .set({ effective_at: new Date(clock.now().getTime() + DAY) })
      .where("id", "=", String(later.planId))
      .execute();
    await schedule.handler(context({}));

    expect(await statusOf(due.personId)).toBe("disabled");
    expect(await statusOf(later.personId)).toBe("active");
  });

  it("runs the plan of a delayed job and ignores a job queued for a date the plan has left", async () => {
    const schedule = createOffboardingExecuteSchedule({ config: makeConfig(tdb.url), boss });
    const moved = await scheduledLeaver();
    const kept = await scheduledLeaver();

    // Due by the clock, but at a different date than the stale job was queued for.
    const newDate = new Date(new Date(moved.effectiveAt).getTime() + 60_000);
    await tdb.ownerDb
      .updateTable("offboarding_plan")
      .set({ effective_at: newDate })
      .where("id", "=", String(moved.planId))
      .execute();
    clock.advanceBy(DAY + 60_000);

    await schedule.handler(context({ planId: moved.planId, effectiveAt: moved.effectiveAt }));
    expect(await statusOf(moved.personId)).toBe("active");

    await schedule.handler(context({ planId: kept.planId, effectiveAt: kept.effectiveAt }));
    expect(await statusOf(kept.personId)).toBe("disabled");
  });

  it("treats a payload without a usable plan as a plain sweep instead of failing the job", async () => {
    const schedule = createOffboardingExecuteSchedule({ config: makeConfig(tdb.url), boss });
    const leaver = await scheduledLeaver();
    clock.advanceBy(DAY + 60_000);

    await schedule.handler(context({ planId: "x", effectiveAt: leaver.effectiveAt }));
    expect(await statusOf(leaver.personId)).toBe("disabled");
  });
});
