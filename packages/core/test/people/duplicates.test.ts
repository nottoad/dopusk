import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import type { DopuskDatabase, JsonValue } from "@dopusk/db";
import { createTestDatabase, type TestDatabase } from "@dopusk/testing";
import { type Actor, type AppError, listDuplicatePersonSuggestions } from "../../src/index";

interface PersonSeed {
  fullName: string;
  email?: string | null;
  kind?: "employee" | "guest" | "legacy" | "service";
  status?: "pending" | "active" | "disabled";
  mergedInto?: string | null;
}

async function refusalOf(run: () => Promise<unknown>): Promise<AppError> {
  return run().then(
    () => {
      throw new Error("Expected the action to be refused");
    },
    (caught: unknown) => caught as AppError,
  );
}

describe("duplicate person merge suggestions (#284)", () => {
  let tdb: TestDatabase;
  let db: DopuskDatabase;
  let admin: Actor;
  let employee: Actor;
  const systems = {} as Record<"kc" | "gl" | "gh", string>;

  beforeAll(async () => {
    tdb = await createTestDatabase();
    db = tdb.ownerDb;

    for (const [key, code, type] of [
      ["kc", "dup-kc", "keycloak"],
      ["gl", "dup-gl", "gitlab"],
      ["gh", "dup-gh", "github"],
    ] as const) {
      const row = await db
        .insertInto("target_system")
        .values({ code, name: code, connector_type: type, mark: 0 })
        .returning("id")
        .executeTakeFirstOrThrow();
      systems[key] = row.id;
    }

    admin = {
      kind: "user",
      userId: "dup-admin",
      personId: 1,
      login: "dup.admin",
      role: "admin",
      locale: "en",
    };
    employee = {
      kind: "user",
      userId: "dup-user",
      personId: 2,
      login: "dup.user",
      role: "user",
      locale: "en",
    };
  }, 120_000);

  beforeEach(async () => {
    await db.deleteFrom("external_object").execute();
    await db.deleteFrom("external_account").execute();
    await db.deleteFrom("person").execute();
  });

  afterAll(async () => {
    await tdb?.stop();
  }, 60_000);

  async function seedPerson(login: string, seed: PersonSeed): Promise<number> {
    const status = seed.status ?? "active";
    const row = await db
      .insertInto("person")
      .values({
        login,
        full_name: seed.fullName,
        email: seed.email ?? null,
        kind: seed.kind ?? "employee",
        status,
        ...(status === "disabled" ? { disabled_at: new Date("2026-12-01T00:00:00.000Z") } : {}),
        ...(seed.mergedInto ? { merged_into: seed.mergedInto } : {}),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return Number(row.id);
  }

  async function seedLinkedAccount(
    systemId: string,
    externalId: string,
    personId: number | null,
    opts: { syncedEmail?: string | null; snapshotEmail?: JsonValue } = {},
  ): Promise<void> {
    await db
      .insertInto("external_account")
      .values({
        system_id: systemId,
        external_id: externalId,
        login: externalId,
        person_id: personId === null ? null : String(personId),
        synced_email: opts.syncedEmail ?? null,
      })
      .execute();

    if (opts.snapshotEmail !== undefined) {
      await db
        .insertInto("external_object")
        .values({
          system_id: systemId,
          kind: "account",
          external_id: externalId,
          parent_external_id: "",
          name: externalId,
          attrs: { email: opts.snapshotEmail },
        })
        .execute();
    }
  }

  it("refuses unauthenticated and non-admin callers", async () => {
    const unauthed = await refusalOf(() => listDuplicatePersonSuggestions(tdb.appDb, null));
    expect(unauthed.code).toBe("unauthenticated");

    const forbidden = await refusalOf(() => listDuplicatePersonSuggestions(tdb.appDb, employee));
    expect(forbidden.code).toBe("forbidden");
    expect(forbidden.details?.reason).toBe("admin_required");
  });

  it("matches cross-system external account emails and person.email vs external account email", async () => {
    const crossA = await seedPerson("cross.a", { fullName: "Marina Petrova", email: null });
    const crossB = await seedPerson("cross.b", {
      fullName: "M. Petrova",
      email: "other@example.com",
      kind: "guest",
    });
    await seedLinkedAccount(systems.gl, "gl-cross-a", crossA, {
      snapshotEmail: "  Marina.Petrova@Example.COM ",
    });
    await seedLinkedAccount(systems.gh, "gh-cross-b", crossB, {
      snapshotEmail: "marina.petrova@example.com",
    });

    const profileHolder = await seedPerson("profile.holder", {
      fullName: "Victor Orlov",
      email: "Victor.Orlov@Example.com",
    });
    const accountHolder = await seedPerson("account.holder", {
      fullName: "V. Orlov",
      email: null,
      status: "pending",
    });
    await seedLinkedAccount(systems.kc, "kc-account-holder", accountHolder, {
      syncedEmail: "victor.orlov@example.com",
    });

    const legacyMatch = await seedPerson("legacy.match", {
      fullName: "Victor Legacy",
      email: "VICTOR.ORLOV@example.com",
      kind: "legacy",
      status: "disabled",
    });

    // Self-accounts with the same email must never pair a person with themselves.
    const singlePerson = await seedPerson("single.person", {
      fullName: "Unique Person",
      email: "unique@example.com",
    });
    await seedLinkedAccount(systems.gl, "gl-single", singlePerson, {
      snapshotEmail: "unique@example.com",
    });
    await seedLinkedAccount(systems.gh, "gh-single", singlePerson, {
      snapshotEmail: "unique@example.com",
    });

    // Unlinked account with the same email must not create a pair.
    await seedLinkedAccount(systems.kc, "kc-unlinked", null, {
      snapshotEmail: "unique@example.com",
    });

    const result = await listDuplicatePersonSuggestions(tdb.appDb, admin);
    expect(
      result.items.map((item) => ({
        leftId: item.leftPerson.id,
        rightId: item.rightPerson.id,
        reasons: item.reasons,
        matchedEmails: item.matchedEmails,
      })),
    ).toEqual([
      {
        leftId: crossA,
        rightId: crossB,
        reasons: ["shared_email"],
        matchedEmails: ["marina.petrova@example.com"],
      },
      {
        leftId: profileHolder,
        rightId: accountHolder,
        reasons: ["shared_email"],
        matchedEmails: ["victor.orlov@example.com"],
      },
      {
        leftId: profileHolder,
        rightId: legacyMatch,
        reasons: ["shared_email"],
        matchedEmails: ["victor.orlov@example.com"],
      },
      {
        leftId: accountHolder,
        rightId: legacyMatch,
        reasons: ["shared_email"],
        matchedEmails: ["victor.orlov@example.com"],
      },
    ]);
  });

  it("normalizes full names, deduplicates combined pairs, and sorts deterministically", async () => {
    // Created first so its IDs are smaller, yet same_full_name-only must sort after shared_email.
    const nameOnlyA = await seedPerson("name.a", {
      fullName: "  Anna   Smirnova ",
      email: "anna.one@example.com",
    });
    const nameOnlyB = await seedPerson("name.b", {
      fullName: "anna smirnova",
      email: "anna.two@example.com",
      status: "disabled",
    });

    const emailOnlyA = await seedPerson("email.a", {
      fullName: "Boris Ivanov",
      email: "boris@example.com",
    });
    const emailOnlyB = await seedPerson("email.b", {
      fullName: "B. Ivanov",
      email: null,
    });
    await seedLinkedAccount(systems.gl, "gl-boris-b", emailOnlyB, {
      snapshotEmail: "BORIS@example.com",
    });

    const bothA = await seedPerson("both.a", {
      fullName: "Clara   Vogel",
      email: "clara.work@example.com",
    });
    const bothB = await seedPerson("both.b", {
      fullName: "clara vogel ",
      email: null,
    });
    await seedLinkedAccount(systems.gl, "gl-clara-a", bothA, {
      snapshotEmail: "clara.alt@example.com",
    });
    await seedLinkedAccount(systems.gh, "gh-clara-b", bothB, {
      snapshotEmail: "clara.work@example.com",
      syncedEmail: "clara.alt@example.com",
    });

    // Blank/whitespace names and non-string snapshot email must be ignored.
    const blankA = await seedPerson("blank.a", { fullName: "   " });
    const blankB = await seedPerson("blank.b", { fullName: "\t  " });
    await seedLinkedAccount(systems.gl, "gl-blank-a", blankA, { snapshotEmail: 42 });
    await seedLinkedAccount(systems.gh, "gh-blank-b", blankB, { snapshotEmail: 42 });

    const result = await listDuplicatePersonSuggestions(tdb.appDb, admin);
    expect(
      result.items.map((item) => ({
        leftId: item.leftPerson.id,
        rightId: item.rightPerson.id,
        reasons: item.reasons,
        matchedEmails: item.matchedEmails,
      })),
    ).toEqual([
      {
        leftId: bothA,
        rightId: bothB,
        reasons: ["shared_email", "same_full_name"],
        matchedEmails: ["clara.alt@example.com", "clara.work@example.com"],
      },
      {
        leftId: emailOnlyA,
        rightId: emailOnlyB,
        reasons: ["shared_email"],
        matchedEmails: ["boris@example.com"],
      },
      {
        leftId: nameOnlyA,
        rightId: nameOnlyB,
        reasons: ["same_full_name"],
        matchedEmails: [],
      },
    ]);
  });

  it("excludes merged people and service accounts", async () => {
    const active = await seedPerson("kept.person", {
      fullName: "Nikita Belov",
      email: "nikita@example.com",
    });
    const merged = await seedPerson("merged.person", {
      fullName: "Nikita Belov",
      email: null,
      status: "disabled",
      mergedInto: String(active),
    });
    await seedLinkedAccount(systems.gl, "gl-merged", merged, {
      snapshotEmail: "nikita@example.com",
    });

    const service = await seedPerson("svc.bot", {
      fullName: "Nikita Belov",
      email: "nikita@example.com",
      kind: "service",
    });
    await seedLinkedAccount(systems.gh, "gh-service", service, {
      snapshotEmail: "nikita@example.com",
    });

    const result = await listDuplicatePersonSuggestions(tdb.appDb, admin);
    expect(result.items).toEqual([]);
  });
});
