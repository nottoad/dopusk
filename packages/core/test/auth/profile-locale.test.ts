import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { Locale } from "@dopusk/contract";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { getActorForSession, getMe, updateMyProfile } from "../../src/index";

const clock = new ManualClock("2026-11-27T12:40:05.000Z");
const LANGUAGES = ["en", "ru", "zh", "ja"] as const satisfies readonly Locale[];

describe("profile language", () => {
  let tdb: TestDatabase;
  let seq = 0;

  beforeAll(async () => {
    tdb = await createTestDatabase();
  }, 120_000);

  afterAll(async () => {
    await tdb?.stop();
  }, 60_000);

  async function addUser(locale: Locale): Promise<string> {
    seq += 1;
    const person = await tdb.appDb
      .insertInto("person")
      .values({ login: `speaker-${seq}`, full_name: `Speaker ${seq}` })
      .returning("id")
      .executeTakeFirstOrThrow();
    const user = await tdb.appDb
      .insertInto("auth_user")
      .values({
        id: `speaker-${seq}`,
        name: `Speaker ${seq}`,
        email: `speaker-${seq}@example.com`,
        person_id: person.id,
        locale,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return user.id;
  }

  const actorOf = async (userId: string) => {
    const actor = await getActorForSession(tdb.appDb, userId, clock);
    if (!actor || actor.kind !== "user") throw new Error("Missing user actor");
    return actor;
  };

  it.each(LANGUAGES)(
    "hands the %s language of the profile to the session and the profile",
    async (locale) => {
      const actor = await actorOf(await addUser(locale));
      expect(actor.locale).toBe(locale);
      expect((await getMe(tdb.appDb, actor)).locale).toBe(locale);
    },
  );

  it.each(["zh", "ja"] as const)(
    "applies %s chosen in the panel to the next session",
    async (locale) => {
      const userId = await addUser("en");
      const profile = await updateMyProfile(tdb.appDb, await actorOf(userId), { locale }, clock);
      expect(profile.locale).toBe(locale);
      expect((await actorOf(userId)).locale).toBe(locale);
    },
  );
});
