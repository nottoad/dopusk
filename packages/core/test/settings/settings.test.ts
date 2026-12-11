import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { type DopuskDatabase, syncTargetSystems } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import {
  type Actor,
  AppError,
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  DEFAULT_ADMIN_SETTINGS,
  getAdminSettings,
  getEffectiveSettings,
  getSettings,
  getSettingsState,
  readAgentsEnabled,
  readDefaultLanguage,
  readPeopleImportAuto,
  updateAdminSettings,
} from "../../src/index";

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_RECONCILE_CEILING: "observe",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "test-settings-session-secret-value",
  DOPUSK_OIDC_CLIENT_SECRET: "test-settings-oidc-secret-value",
  KC_SERVICE_SECRET: "test-kc-connector-secret-value",
};

const TEST_YAML = `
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
  identitySystem: keycloak
systems:
  - code: keycloak
    name: Keycloak
    type: keycloak
    connection:
      baseUrl: https://idp.example.com
      realm: main
    secrets:
      clientSecret: KC_SERVICE_SECRET
    reconcileCeiling: enforce
    mark: 3
`;

function makeTestConfig(): AppConfig {
  return loadConfig(TEST_ENV, { profile: "none", yaml: TEST_YAML });
}

describe("core settings", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  const clock = new ManualClock("2026-06-15T12:00:00.000Z");

  let adminActor: Actor;
  let secondAdminActor: Actor;
  let ownerActor: Actor;
  let regularActor: Actor;
  let systemId: string;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;

    const config = makeTestConfig();
    await syncTargetSystems(db, config.systems);
    const sys = await db
      .selectFrom("target_system")
      .select(["id"])
      .where("code", "=", "keycloak")
      .executeTakeFirstOrThrow();
    systemId = sys.id;

    await db
      .updateTable("target_system")
      .set({
        icon: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
        icon_type: "image/png",
        icon_at: new Date("2026-06-14T10:00:00.000Z"),
      })
      .where("id", "=", systemId)
      .execute();

    const seedPerson = async (login: string, fullName: string, email: string) =>
      db
        .insertInto("person")
        .values({ login, full_name: fullName, email, kind: "employee", status: "active" })
        .returning(["id"])
        .executeTakeFirstOrThrow();

    const pAdmin1 = await seedPerson("admin.one", "Admin One", "admin.one@example.com");
    const pAdmin2 = await seedPerson("admin.two", "Admin Two", "admin.two@example.com");
    const pOwner = await seedPerson("owner.one", "Owner One", "owner.one@example.com");
    const pRegular = await seedPerson("user.one", "User One", "user.one@example.com");

    const ent = await db
      .insertInto("entitlement")
      .values({
        system_id: systemId,
        code: "devs",
        name: "Developers",
        external_ref: JSON.stringify({ object: "/devs" }),
      })
      .returning(["id"])
      .executeTakeFirstOrThrow();

    await db
      .insertInto("entitlement_owner")
      .values({ entitlement_id: ent.id, person_id: pOwner.id })
      .execute();

    adminActor = {
      kind: "user",
      userId: "u-admin-1",
      personId: Number(pAdmin1.id),
      login: "admin.one",
      role: "admin",
      locale: "en",
    };
    secondAdminActor = {
      kind: "user",
      userId: "u-admin-2",
      personId: Number(pAdmin2.id),
      login: "admin.two",
      role: "admin",
      locale: "en",
    };
    ownerActor = {
      kind: "user",
      userId: "u-owner-1",
      personId: Number(pOwner.id),
      login: "owner.one",
      role: "user",
      locale: "en",
    };
    regularActor = {
      kind: "user",
      userId: "u-regular-1",
      personId: Number(pRegular.id),
      login: "user.one",
      role: "user",
      locale: "en",
    };
  }, 120_000);

  afterAll(async () => {
    await testDb?.stop();
  }, 60_000);

  it("returns code defaults without setting rows, handles concurrent initial writes, persists updates with audit, and enforces validation & optimistic concurrency", async () => {
    const config = makeTestConfig();

    const initialCount = await db
      .selectFrom("setting")
      .select((eb) => eb.fn.count<string>("key").as("count"))
      .executeTakeFirstOrThrow();
    expect(Number(initialCount.count)).toBe(0);

    const defaultsInTrx = await db.transaction().execute((trx) => getSettings(trx));
    expect(defaultsInTrx).toEqual(DEFAULT_ADMIN_SETTINGS);
    expect(DEFAULT_ADMIN_SETTINGS.defaultLanguage).toBe("en");
    expect(await readDefaultLanguage(db)).toBe("en");
    expect(await getSettingsState(db)).toEqual({ settings: DEFAULT_ADMIN_SETTINGS, revision: 1 });

    // Non-admins cannot read or modify admin settings
    await expect(getAdminSettings(db, null, config)).rejects.toMatchObject({
      code: "unauthenticated",
    });
    await expect(getAdminSettings(db, regularActor, config)).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(getAdminSettings(db, ownerActor, config)).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(
      updateAdminSettings(db, regularActor, { settings: { autoCancelDays: 5 }, revision: 1 }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      updateAdminSettings(db, ownerActor, { settings: { autoCancelDays: 5 }, revision: 1 }),
    ).rejects.toMatchObject({ code: "forbidden" });

    // Read-only config summary exposes ceilings/marks/iconAt and zero secrets
    const adminView = await getAdminSettings(db, adminActor, config);
    expect(adminView.revision).toBe(1);
    expect(adminView.settings).toEqual(DEFAULT_ADMIN_SETTINGS);
    expect(adminView.config).toEqual({
      systems: [
        {
          code: "keycloak",
          name: "Keycloak",
          type: "keycloak",
          reconcileCeiling: "enforce",
          effectiveCeiling: "observe",
          mark: 3,
          iconAt: "2026-06-14T10:00:00.000Z",
        },
      ],
      notifyChannels: [],
      identitySystem: "keycloak",
      reconcileCeiling: "observe",
    });
    const configJson = JSON.stringify(adminView.config);
    expect(configJson).not.toContain("KC_SERVICE_SECRET");
    expect(configJson).not.toContain("test-kc-connector-secret-value");
    expect(configJson).not.toContain("test-settings-session-secret-value");
    expect(configJson).not.toContain("test-settings-oidc-secret-value");
    expect(configJson).not.toContain("postgres://");

    // Concurrent initial updates at revision 1: only one succeeds, the other gets stale_revision
    const [raceA, raceB] = await Promise.allSettled([
      updateAdminSettings(
        db,
        adminActor,
        { settings: { autoCancelDays: 7 }, revision: 1 },
        { clock, correlationId: "11111111-1111-4111-8111-111111111111" },
      ),
      updateAdminSettings(
        db,
        secondAdminActor,
        { settings: { autoCancelDays: 10 }, revision: 1 },
        { clock, correlationId: "22222222-2222-4222-8222-222222222222" },
      ),
    ]);
    const fulfilled = [raceA, raceB].filter((r) => r.status === "fulfilled");
    const rejected = [raceA, raceB].filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    expect(fulfilled).toHaveLength(1);
    expect([7, 10]).toContain(fulfilled[0]?.value.settings.autoCancelDays ?? -1);
    expect(rejected).toHaveLength(1);
    const raceReason = rejected[0]?.reason;
    expect(raceReason).toBeInstanceOf(AppError);
    if (!(raceReason instanceof AppError)) {
      throw new Error("Expected AppError rejection");
    }
    expect(raceReason.code).toBe("conflict");
    expect(raceReason.details).toMatchObject({ reason: "stale_revision" });

    // Stale revision rejected explicitly
    await expect(
      updateAdminSettings(
        db,
        adminActor,
        { settings: { requestVisibility: "participants" }, revision: 1 },
        { clock },
      ),
    ).rejects.toMatchObject({
      code: "conflict",
      details: { reason: "stale_revision", currentRevision: 2 },
    });

    // Validation rejections carry exact field paths
    const assertValidationPath = async (payload: unknown, expectedPathFragment: string) => {
      try {
        await updateAdminSettings(
          db,
          adminActor,
          payload as Parameters<typeof updateAdminSettings>[2],
          { clock },
        );
        throw new Error(`Expected validation error for ${expectedPathFragment}`);
      } catch (err) {
        expect(err).toBeInstanceOf(AppError);
        const appErr = err as AppError;
        expect(appErr.code).toBe("validation");
        const issues = appErr.details?.issues as Array<{ path: string; message: string }>;
        expect(Array.isArray(issues)).toBe(true);
        expect(issues.some((issue) => issue.path.includes(expectedPathFragment))).toBe(true);
      }
    };

    await assertValidationPath(
      { settings: { approvals: { privilegedRequired: 3 } }, revision: 2 },
      "privilegedRequired",
    );
    await assertValidationPath({ settings: { autoCancelDays: -1 }, revision: 2 }, "autoCancelDays");
    await assertValidationPath(
      { settings: { extensionWindowDays: 0 }, revision: 2 },
      "extensionWindowDays",
    );
    await assertValidationPath(
      { settings: { extensionWindowDays: 366 }, revision: 2 },
      "extensionWindowDays",
    );
    await assertValidationPath(
      { settings: { defaultLanguage: "de" }, revision: 2 },
      "defaultLanguage",
    );
    await assertValidationPath(
      { settings: { recertificationEnabled: "yes" }, revision: 2 },
      "recertificationEnabled",
    );
    await assertValidationPath(
      { settings: { recertificationPeriodDays: 0 }, revision: 2 },
      "recertificationPeriodDays",
    );
    await assertValidationPath(
      { settings: { recertificationPeriodDays: 3651 }, revision: 2 },
      "recertificationPeriodDays",
    );
    await assertValidationPath(
      { settings: { recertificationDueDays: 366 }, revision: 2 },
      "recertificationDueDays",
    );
    await assertValidationPath(
      { settings: { terms: { privileged: { maxDays: 10 } } }, revision: 2 },
      "terms.privileged.maxDays",
    );
    await assertValidationPath(
      { settings: { terms: { privileged: { defaultDays: 120 } } }, revision: 2 },
      "terms.privileged.defaultDays",
    );
    await assertValidationPath(
      { settings: { terms: { standard: { perpetualDefault: false } } }, revision: 2 },
      "terms.standard.defaultDays",
    );
    await assertValidationPath({ settings: {}, revision: 2 }, "settings");

    // Partial update persists, updates effective settings, and records before/after audit event
    clock.advanceBy(60_000);
    const updated = await updateAdminSettings(
      db,
      adminActor,
      {
        settings: {
          accessVisibility: "owners_admins",
          requestVisibility: "participants",
          approvals: { standardMode: "owner_then_admin", privilegedRequired: 2 },
          justification: "privileged",
          requestForOthers: "owners_admins",
          terms: {
            privileged: { defaultDays: 14, maxDays: 60 },
          },
        },
        revision: 2,
      },
      { clock, correlationId: "33333333-3333-4333-8333-333333333333" },
    );

    expect(updated.revision).toBe(3);
    expect(updated.settings.terms.privileged).toEqual({
      perpetualDefault: false,
      defaultDays: 14,
      maxDays: 60,
      reminderDays: [14, 7, 1],
    });

    const freshRead = await db.transaction().execute((trx) => getSettings(trx));
    expect(freshRead).toEqual(updated.settings);

    const auditRows = await db
      .selectFrom("audit_event")
      .select(["action", "object_type", "actor_login", "correlation_id", "details"])
      .where("correlation_id", "=", "33333333-3333-4333-8333-333333333333")
      .execute();
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]?.action).toBe(AUDIT_ACTION.SETTINGS_CHANGED);
    expect(auditRows[0]?.object_type).toBe(AUDIT_OBJECT_TYPE.SETTING);
    expect(auditRows[0]?.actor_login).toBe("admin.one");
    expect(auditRows[0]?.details).toMatchObject({
      revision: 3,
      before: {
        accessVisibility: "all",
        requestVisibility: "all",
        approvals: { standardMode: "owner_or_admin", privilegedRequired: 1 },
        justification: "always",
        requestForOthers: "all",
        terms: {
          standard: { perpetualDefault: true, reminderDays: [14, 7, 1] },
          privileged: {
            perpetualDefault: false,
            defaultDays: 30,
            maxDays: 90,
            reminderDays: [14, 7, 1],
          },
        },
      },
      after: {
        accessVisibility: "owners_admins",
        requestVisibility: "participants",
        approvals: { standardMode: "owner_then_admin", privilegedRequired: 2 },
        justification: "privileged",
        requestForOthers: "owners_admins",
        terms: {
          standard: { perpetualDefault: true, reminderDays: [14, 7, 1] },
          privileged: {
            perpetualDefault: false,
            defaultDays: 14,
            maxDays: 60,
            reminderDays: [14, 7, 1],
          },
        },
      },
    });

    // Effective settings reflect role & ownership for requestForOthers = owners_admins
    const effRegular = await getEffectiveSettings(db, regularActor);
    const effOwner = await getEffectiveSettings(db, ownerActor);
    const effAdmin = await getEffectiveSettings(db, adminActor);
    expect(effRegular.requestForOthers).toBe(false);
    expect(effOwner.requestForOthers).toBe(true);
    expect(effAdmin.requestForOthers).toBe(true);
    expect(effRegular.justificationRequired).toEqual({ standard: false, privileged: true });
    expect(effRegular.terms.privileged).toEqual({
      perpetualDefault: false,
      defaultDays: 14,
      maxDays: 60,
    });
    expect(effRegular.accessVisibility).toBe("owners_admins");
    expect(effRegular.requestVisibility).toBe("participants");

    // Switch requestForOthers to admins only -> owner becomes false
    await updateAdminSettings(
      db,
      adminActor,
      { settings: { requestForOthers: "admins" }, revision: 3 },
      { clock },
    );
    expect((await getEffectiveSettings(db, ownerActor)).requestForOthers).toBe(false);
    expect((await getEffectiveSettings(db, adminActor)).requestForOthers).toBe(true);
  }, 60_000);

  it("defaults defaultLanguage to English on a fresh installation and preserves an existing stored setting", async () => {
    const config = makeTestConfig();
    await testDb.ownerDb.deleteFrom("setting").where("key", "=", "defaultLanguage").execute();

    expect((await getSettings(db)).defaultLanguage).toBe("en");
    expect((await getSettingsState(db)).settings.defaultLanguage).toBe("en");
    expect((await getAdminSettings(db, adminActor, config)).settings.defaultLanguage).toBe("en");
    expect(await readDefaultLanguage(db)).toBe("en");

    // Simulate an existing installation that has "ru" stored in `setting`.
    const { revision } = await getSettingsState(db);
    await updateAdminSettings(
      db,
      adminActor,
      { settings: { defaultLanguage: "ru" }, revision },
      { clock },
    );

    expect((await getSettings(db)).defaultLanguage).toBe("ru");
    expect((await getSettingsState(db)).settings.defaultLanguage).toBe("ru");
    expect((await getAdminSettings(db, adminActor, config)).settings.defaultLanguage).toBe("ru");
    expect(await readDefaultLanguage(db)).toBe("ru");

    for (const locale of ["zh", "ja"] as const) {
      const { revision } = await getSettingsState(db);
      await updateAdminSettings(
        db,
        adminActor,
        { settings: { defaultLanguage: locale }, revision },
        { clock },
      );
      expect((await getSettings(db)).defaultLanguage).toBe(locale);
      expect((await getAdminSettings(db, adminActor, config)).settings.defaultLanguage).toBe(
        locale,
      );
      expect(await readDefaultLanguage(db)).toBe(locale);
    }
  }, 60_000);

  it("keeps agents off by default and stores the switch", async () => {
    await testDb.ownerDb.deleteFrom("setting").where("key", "=", "agentsEnabled").execute();
    expect(await getSettings(db)).toMatchObject({ agentsEnabled: false });
    expect(await readAgentsEnabled(db)).toBe(false);

    const { revision } = await getSettingsState(db);
    const updated = await updateAdminSettings(
      db,
      adminActor,
      { settings: { agentsEnabled: true }, revision },
      { clock },
    );
    expect(updated.settings.agentsEnabled).toBe(true);
    expect(await readAgentsEnabled(db)).toBe(true);

    // An unreadable stored value keeps agents off instead of failing the caller.
    await testDb.ownerDb
      .updateTable("setting")
      .set({ value: JSON.stringify("yes") })
      .where("key", "=", "agentsEnabled")
      .execute();
    expect(await readAgentsEnabled(db)).toBe(false);
    await testDb.ownerDb.deleteFrom("setting").where("key", "=", "agentsEnabled").execute();
  }, 60_000);

  it("keeps recertification off by default and stores its switch and periods", async () => {
    const defaults = {
      recertificationEnabled: false,
      recertificationPeriodDays: 90,
      recertificationDueDays: 14,
    };
    await testDb.ownerDb.deleteFrom("setting").where("key", "in", Object.keys(defaults)).execute();
    expect(await getSettings(db)).toMatchObject(defaults);

    const { revision } = await getSettingsState(db);
    const updated = await updateAdminSettings(
      db,
      adminActor,
      {
        settings: {
          recertificationEnabled: true,
          recertificationPeriodDays: 30,
          recertificationDueDays: 7,
        },
        revision,
      },
      { clock },
    );
    expect(updated.settings).toMatchObject({
      recertificationEnabled: true,
      recertificationPeriodDays: 30,
      recertificationDueDays: 7,
    });
    expect(await getSettings(db)).toMatchObject({
      recertificationEnabled: true,
      recertificationPeriodDays: 30,
      recertificationDueDays: 7,
    });
    // Only the patched key is touched: the other two keep their stored values.
    const next = await updateAdminSettings(
      db,
      adminActor,
      { settings: { recertificationEnabled: false }, revision: updated.revision },
      { clock },
    );
    expect(next.settings).toMatchObject({
      recertificationEnabled: false,
      recertificationPeriodDays: 30,
      recertificationDueDays: 7,
    });
  }, 60_000);

  it("keeps peopleImportAuto off by default, notifies settings.changed, and fails closed on invalid value", async () => {
    await testDb.ownerDb.deleteFrom("setting").where("key", "=", "peopleImportAuto").execute();
    expect(await getSettings(db)).toMatchObject({ peopleImportAuto: false });
    expect(await readPeopleImportAuto(db)).toBe(false);

    const notified: string[] = [];
    const { revision } = await getSettingsState(db);
    const updated = await updateAdminSettings(
      db,
      adminActor,
      { settings: { peopleImportAuto: true }, revision },
      {
        clock,
        notify: async (_trx, event) => {
          notified.push(event.event);
        },
      },
    );
    expect(updated.settings.peopleImportAuto).toBe(true);
    expect(await readPeopleImportAuto(db)).toBe(true);
    expect(notified).toEqual(["settings.changed"]);

    await testDb.ownerDb
      .updateTable("setting")
      .set({ value: JSON.stringify("yes") })
      .where("key", "=", "peopleImportAuto")
      .execute();
    expect(await readPeopleImportAuto(db)).toBe(false);
    await testDb.ownerDb.deleteFrom("setting").where("key", "=", "peopleImportAuto").execute();
  }, 60_000);
});
