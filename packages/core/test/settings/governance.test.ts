import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { DopuskDatabase } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { type Actor, getSettingsState, updateAdminSettings } from "../../src/index";

let testDb: TestDatabase;
let db: DopuskDatabase;
let admin: Actor;
const clock = new ManualClock("2026-06-15T12:00:00.000Z");

async function addAdmin(login: string): Promise<Actor> {
  const email = `${login}@example.com`;
  const person = await db
    .insertInto("person")
    .values({
      login,
      full_name: login,
      email,
      kind: "employee",
      status: "active",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const userId = `user-${login}`;
  await db
    .insertInto("auth_user")
    .values({
      id: userId,
      name: login,
      email,
      email_verified: true,
      role: "admin",
      banned: false,
      person_id: person.id,
      locale: "en",
    })
    .execute();
  return { kind: "user", userId, personId: Number(person.id), login, role: "admin" };
}

beforeAll(async () => {
  testDb = await createTestDatabase();
  db = testDb.appDb;
  admin = await addAdmin("first.admin");
}, 120_000);
afterAll(async () => {
  await testDb?.stop();
}, 60_000);

describe("governance settings", () => {
  it("refuses activation with one active admin and accepts it with two", async () => {
    const initial = await getSettingsState(db);
    expect(initial.settings).toMatchObject({
      reconcileModeRequiresApproval: false,
      memberImportApproval: "off",
    });
    const input = {
      revision: initial.revision,
      settings: { reconcileModeRequiresApproval: true, memberImportApproval: "all" },
    } as Parameters<typeof updateAdminSettings>[2];
    await expect(updateAdminSettings(db, admin, input, { clock })).rejects.toMatchObject({
      code: "conflict",
    });
    await db
      .insertInto("auth_user")
      .values({
        id: "orphan-admin",
        name: "orphan",
        email: "orphan@example.com",
        email_verified: true,
        role: "admin",
        banned: false,
        person_id: null,
        locale: "en",
      })
      .execute();
    await expect(updateAdminSettings(db, admin, input, { clock })).rejects.toMatchObject({
      code: "conflict",
    });
    await addAdmin("second.admin");
    const saved = await updateAdminSettings(db, admin, input, { clock });
    expect(saved.settings).toMatchObject({
      reconcileModeRequiresApproval: true,
      memberImportApproval: "all",
    });
  });
});
