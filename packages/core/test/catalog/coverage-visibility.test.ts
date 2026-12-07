import { afterAll, beforeAll, expect, it } from "bun:test";
import type { DopuskDatabase } from "@dopusk/db";
import { createTestDatabase, type TestDatabase } from "@dopusk/testing";
import {
  type Actor,
  createRequest,
  getRequestTimelineDetail,
  getSettingsState,
  listCatalog,
  updateAdminSettings,
} from "../../src/index";

type UserActor = Extract<Actor, { kind: "user" }>;

let testDb: TestDatabase;
let db: DopuskDatabase;
let admin: UserActor;
let sourceOwner: UserActor;
let targetOwner: UserActor;
let recipient: UserActor;
let targets: { id: number; covered: { by: { id: number; name: string }; source: string } }[];

async function seedActor(login: string, role: UserActor["role"] = "user"): Promise<UserActor> {
  const person = await db
    .insertInto("person")
    .values({ login, full_name: login, kind: "employee", status: "active" })
    .returning("id")
    .executeTakeFirstOrThrow();
  return { kind: "user", userId: login, personId: Number(person.id), login, role, locale: "en" };
}

beforeAll(async () => {
  testDb = await createTestDatabase();
  db = testDb.appDb;
  admin = await seedActor("coverage-admin", "admin");
  sourceOwner = await seedActor("coverage-source-owner");
  targetOwner = await seedActor("coverage-target-owner");
  recipient = await seedActor("coverage-recipient");
  await db
    .insertInto("setting")
    .values({
      key: "hierarchy",
      value: JSON.stringify({
        levels: [["viewer"], ["admin"]],
        systems: { keycloak: { patterns: ["{app}-{role}"] } },
      }),
    })
    .execute();

  targets = [];
  for (const fixture of [
    { type: "keycloak", parent: "/sample-admin", child: "/sample-viewer", source: "name" },
    { type: "gitlab", parent: "group:sample", child: "project:sample/app", source: "structure" },
  ]) {
    const system = await db
      .insertInto("target_system")
      .values({ code: fixture.type, name: fixture.type, connector_type: fixture.type, mark: 1 })
      .returning("id")
      .executeTakeFirstOrThrow();
    const entitlements = await db
      .insertInto("entitlement")
      .values(
        [fixture.parent, fixture.child].map((object, index) => ({
          system_id: system.id,
          code: index === 0 ? "parent" : "child",
          name: object,
          external_ref: JSON.stringify({
            object,
            ...(fixture.type === "gitlab" ? { level: "maintainer", maxLevel: "maintainer" } : {}),
          }),
          approval_class: "standard",
          is_requestable: true,
        })),
      )
      .returning(["id", "code", "name"])
      .execute();
    const parent = entitlements.find(({ code }) => code === "parent");
    const child = entitlements.find(({ code }) => code === "child");
    if (!parent || !child) throw new Error("Missing coverage fixture");

    await db
      .insertInto("entitlement_owner")
      .values([
        { entitlement_id: parent.id, person_id: String(sourceOwner.personId) },
        { entitlement_id: child.id, person_id: String(targetOwner.personId) },
      ])
      .execute();
    await db
      .insertInto("access_grant")
      .values({
        entitlement_id: parent.id,
        person_id: String(recipient.personId),
        origin: "import",
        status: "active",
        level: fixture.type === "gitlab" ? "maintainer" : null,
      })
      .execute();
    targets.push({
      id: Number(child.id),
      covered: { by: { id: Number(parent.id), name: parent.name }, source: fixture.source },
    });
  }
}, 120_000);

afterAll(async () => {
  await testDb?.stop();
}, 60_000);

it("shows structural and name coverage only to viewers of the covering access", async () => {
  let revision = 1;
  for (const accessVisibility of ["all", "owners_admins", "admins"] as const) {
    const updated = await updateAdminSettings(db, admin, {
      settings: { accessVisibility },
      revision,
    });
    revision = updated.revision;

    for (const [actor, maySee] of [
      [admin, true],
      [recipient, true],
      [sourceOwner, accessVisibility !== "admins"],
      [targetOwner, accessVisibility === "all"],
    ] as const) {
      const { items } = await listCatalog(db, actor, { for: recipient.personId });
      for (const target of targets) {
        const item = items.find(({ id }) => id === target.id);
        expect(item).toBeDefined();
        if (maySee) {
          expect(item).toMatchObject({ covered: target.covered });
        } else {
          expect(item).not.toHaveProperty("covered");
        }
      }
    }
  }
});

it("requires justification for visible coverage and masks hidden inherited-level conflicts", async () => {
  const { revision } = await getSettingsState(db);
  await updateAdminSettings(db, admin, {
    settings: {
      accessVisibility: "owners_admins",
      requestForOthers: "all",
      justification: "privileged",
    },
    revision,
  });
  const named = targets.find(({ covered }) => covered.source === "name");
  const structural = targets.find(({ covered }) => covered.source === "structure");
  if (!named || !structural) throw new Error("Missing coverage fixture");

  const options = { notify: async () => undefined };
  const input = {
    beneficiaryId: recipient.personId,
    items: [{ entitlementId: named.id, perpetual: true }],
  };
  await expect(createRequest(db, sourceOwner, input, options)).rejects.toMatchObject({
    code: "validation",
    details: { issues: [{ path: "justification" }] },
  });
  const request = await createRequest(db, targetOwner, input, options);
  expect(request.items[0]).not.toHaveProperty("covered");
  const timelineOptions = { identitySystemCode: "keycloak" };
  const hidden = await getRequestTimelineDetail(db, targetOwner, request.id, timelineOptions);
  expect(hidden.items[0]).not.toHaveProperty("covered");
  const visible = await getRequestTimelineDetail(db, recipient, request.id, timelineOptions);
  expect(visible.items[0]).toMatchObject({ covered: named.covered });

  const lowerLevel = {
    ...input,
    items: [{ entitlementId: structural.id, level: "reporter", perpetual: true }],
  };
  await expect(createRequest(db, targetOwner, lowerLevel, options)).rejects.toMatchObject({
    code: "conflict",
    details: { reason: "request_unavailable" },
  });
  await expect(createRequest(db, admin, lowerLevel, options)).rejects.toMatchObject({
    code: "conflict",
    details: {
      reason: "level_below_inherited",
      issues: [{ path: "items.0.level", message: "level_below_inherited" }],
    },
  });
  const equalLevel = await createRequest(
    db,
    admin,
    {
      ...lowerLevel,
      justification: "The project needs separate access",
      items: [{ entitlementId: structural.id, level: "maintainer", perpetual: true }],
    },
    options,
  );
  expect(equalLevel.items[0]).toMatchObject({
    covered: { ...structural.covered, level: "maintainer" },
  });
});
