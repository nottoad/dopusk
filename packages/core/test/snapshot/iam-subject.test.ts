import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { ExternalObject } from "@dopusk/connector-kit";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { applySystemSnapshot, resolveIamSubject } from "../../src/index";

const SIGN_IN = "signin";
const OTHER = "other-keycloak";

describe("IAM subject ID of a person from the sign-in snapshot", () => {
  let tdb: TestDatabase;
  const systemIds = new Map<string, string>();
  const clock = new ManualClock("2026-12-01T10:00:00.000Z");

  beforeAll(async () => {
    tdb = await createTestDatabase();
    for (const code of [SIGN_IN, OTHER]) {
      const system = await tdb.ownerDb
        .insertInto("target_system")
        .values({ code, name: code, connector_type: "keycloak", mark: 0 })
        .returning("id")
        .executeTakeFirstOrThrow();
      systemIds.set(code, system.id);
    }
  }, 120_000);

  afterAll(async () => {
    await tdb?.stop();
  }, 60_000);

  async function addPerson(login: string): Promise<{ id: string; email: string }> {
    const email = `${login}@example.com`;
    const person = await tdb.ownerDb
      .insertInto("person")
      .values({ login, full_name: login, email, status: "active" })
      .returning("id")
      .executeTakeFirstOrThrow();
    return { id: person.id, email };
  }

  // An account with an email is linked to its person by the snapshot itself; one without stays unlinked.
  function account(
    externalId: string,
    email: string | null,
    attrs: Record<string, unknown> = {},
  ): ExternalObject {
    return {
      kind: "account",
      externalId,
      name: externalId,
      attrs: {
        enabled: true,
        ...(email === null ? {} : { email, emailVerified: true }),
        ...attrs,
      },
    };
  }

  async function snapshot(objects: ExternalObject[], systemCode = SIGN_IN): Promise<void> {
    await applySystemSnapshot(tdb.appDb, {
      systemId: systemIds.get(systemCode) ?? "",
      systemCode,
      identitySystemCode: SIGN_IN,
      objects,
      membersByGroup: new Map(),
      clock,
    });
  }

  function resolve(person: { id: string }) {
    return resolveIamSubject(tdb.appDb, { personId: person.id, signInSystemCode: SIGN_IN });
  }

  it("returns the value of the linked account in its exact case, not the login of the person", async () => {
    const person = await addPerson("alex.doe");
    await snapshot([
      account("kc-alex", person.email, { yandexIamSubjectId: "Aj3MixedCaseSubject" }),
    ]);

    expect(await resolve(person)).toEqual({ subjectId: "Aj3MixedCaseSubject" });
  });

  it("refuses without an active linked account in the last snapshot of the sign-in system", async () => {
    const nobody = await addPerson("no-account");
    const gone = await addPerson("gone");
    const disabledAtSource = await addPerson("disabled-at-source");
    const disabledByDopusk = await addPerson("disabled-by-dopusk");
    const elsewhere = await addPerson("linked-elsewhere");
    await snapshot([account("kc-gone", gone.email, { yandexIamSubjectId: "GoneSubject" })]);
    await snapshot([
      account("kc-off", disabledAtSource.email, {
        enabled: false,
        yandexIamSubjectId: "OffSubject",
      }),
      account("kc-blocked", disabledByDopusk.email, { yandexIamSubjectId: "BlockedSubject" }),
    ]);
    await tdb.ownerDb
      .updateTable("external_account")
      .set({ disabled_at: clock.now() })
      .where("external_id", "=", "kc-blocked")
      .execute();
    await snapshot(
      [account("kc-elsewhere", elsewhere.email, { yandexIamSubjectId: "ElsewhereSubject" })],
      OTHER,
    );

    for (const person of [nobody, gone, disabledAtSource, disabledByDopusk, elsewhere]) {
      expect(await resolve(person)).toEqual({ refusal: "no_active_account" });
    }
  });

  it("refuses a missing, ambiguous or unusable value", async () => {
    const person = await addPerson("unusable");
    const resolveWith = async (attrs: Record<string, unknown>) => {
      await snapshot([account("kc-unusable", person.email, attrs)]);
      return resolve(person);
    };

    expect(await resolveWith({})).toEqual({ refusal: "subject_missing" });
    expect(await resolveWith({ yandexIamSubjectIdAmbiguous: ["First", "Second"] })).toEqual({
      refusal: "subject_ambiguous",
    });
    for (const value of [
      "",
      "two words",
      " padded ",
      "subjéct",
      "federatedUser:abc",
      "a".repeat(64),
    ]) {
      expect(await resolveWith({ yandexIamSubjectId: value })).toEqual({
        refusal: "subject_invalid",
      });
    }
    expect(await resolveWith({ yandexIamSubjectId: "a".repeat(63) })).toEqual({
      subjectId: "a".repeat(63),
    });
  });

  it("refuses an ID that another account of the sign-in system holds, linked or not", async () => {
    const owner = await addPerson("owner");
    const second = await addPerson("second");
    const own = account("kc-owner", owner.email, { yandexIamSubjectId: "SharedSubject" });

    for (const other of [
      account("kc-unlinked", null, { yandexIamSubjectId: "SharedSubject" }),
      account("kc-unlinked-off", null, { enabled: false, yandexIamSubjectId: "SharedSubject" }),
      account("kc-several", null, {
        yandexIamSubjectIdAmbiguous: ["SharedSubject", "AnotherSubject"],
      }),
      account("kc-second", second.email, { yandexIamSubjectId: "SharedSubject" }),
    ]) {
      await snapshot([own, other]);
      expect(await resolve(owner)).toEqual({ refusal: "subject_duplicated" });
    }
    expect(await resolve(second)).toEqual({ refusal: "subject_duplicated" });

    await snapshot([own, account("kc-case", null, { yandexIamSubjectId: "sharedsubject" })]);
    await snapshot([account("other-1", null, { yandexIamSubjectId: "SharedSubject" })], OTHER);
    expect(await resolve(owner)).toEqual({ subjectId: "SharedSubject" });
  });
});
