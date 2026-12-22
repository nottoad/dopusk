import { afterAll, beforeAll, expect, test } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { driftListResponseSchema, personCardSchema } from "@dopusk/contract";
import { type Actor, applySystemSnapshot, runSystemReconcile } from "@dopusk/core";
import { type DopuskDatabase, syncTargetSystems } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { ApiApp } from "../src/index";
import { createTestApp } from "./app";
import { createIdleBoss } from "./boss";
import { blockOutboundNetwork } from "./offline";

blockOutboundNetwork();

const clock = new ManualClock("2026-12-04T08:00:00Z");
const base = "/api/admin/external-accounts";
const team = "team:example/engineering";

let testDb: TestDatabase;
let db: DopuskDatabase;
let app: ApiApp;
let config: AppConfig;
let githubId: string;
let keycloakId: string;
let adminId: number;
let personId: number;
let otherId: number;
let entitlementId: number;
let actor: Actor;
const ids = new Map<string, string>();

async function insertPerson(login: string): Promise<number> {
  const { id } = await db
    .insertInto("person")
    .values({ login, full_name: login, email: `${login}@example.com`, status: "active" })
    .returning("id")
    .executeTakeFirstOrThrow();
  return Number(id);
}

async function request(path: string, method = "GET", data?: Record<string, number>) {
  return app.handle(
    new Request(`http://localhost${path}`, {
      method,
      ...(data && { headers: { "content-type": "application/json" }, body: JSON.stringify(data) }),
    }),
  );
}

function linkPath(login: string) {
  return `${base}/${ids.get(login)}/link`;
}

function link(login: string, target = personId) {
  return request(linkPath(login), "POST", { personId: target });
}

function unlink(login: string, target = personId) {
  return request(`${linkPath(login)}?personId=${target}`, "DELETE");
}

beforeAll(async () => {
  testDb = await createTestDatabase();
  db = testDb.appDb;
  config = loadConfig(
    {
      DOPUSK_ENV: "test",
      DOPUSK_DATABASE_URL: testDb.appUrl,
      DOPUSK_AUTH_SECRET: "test-external-account-session-secret",
      DOPUSK_OIDC_CLIENT_SECRET: "test-external-account-oidc-secret",
    },
    {
      profile: "api",
      yaml: `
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
  - code: github
    name: GitHub
    type: github
    connection:
      org: example
      clientId: Iv1.example
      scope:
        teams: [engineering]
`,
    },
  );
  await syncTargetSystems(db, config.systems);
  const systems = await db.selectFrom("target_system").select(["id", "code"]).execute();
  githubId = systems.find(({ code }) => code === "github")?.id ?? "";
  keycloakId = systems.find(({ code }) => code === "keycloak")?.id ?? "";
  adminId = await insertPerson("admin");
  personId = await insertPerson("casey");
  otherId = await insertPerson("jordan");
  actor = {
    kind: "user",
    userId: "admin",
    personId: adminId,
    login: "admin",
    role: "admin",
    locale: "en",
  };
  app = createTestApp({
    boss: createIdleBoss(),
    config,
    db,
    clock,
    resolveActor: async () => actor,
  });

  const member = { externalId: "31", login: "gh-member" };
  const idpAccount = { externalId: "idp-subject", login: "idp-account" };
  const githubAccounts = [
    { externalId: "21", login: "gh-casey" },
    { externalId: "22", login: "gh-audit" },
    { externalId: "23", login: "gh-taken" },
    { externalId: "24", login: "gh-self" },
    { externalId: "25", login: "duplicate" },
    { externalId: "26", login: "Duplicate" },
    member,
  ];
  await applySystemSnapshot(db, {
    systemId: githubId,
    systemCode: "github",
    identitySystemCode: "keycloak",
    clock,
    objects: [
      { kind: "group", externalId: team, name: "Engineering", attrs: {} },
      ...githubAccounts.map(({ externalId, login }) => ({
        kind: "account" as const,
        externalId,
        name: login,
        attrs: { login, enabled: true },
      })),
    ],
    membersByGroup: new Map([[team, [{ account: member, attrs: { level: "member" } }]]]),
  });
  await applySystemSnapshot(db, {
    systemId: keycloakId,
    systemCode: "keycloak",
    identitySystemCode: "keycloak",
    clock,
    objects: [
      {
        kind: "account",
        externalId: idpAccount.externalId,
        name: idpAccount.login,
        attrs: { login: idpAccount.login, email: "outside@example.com", emailVerified: true },
      },
      {
        kind: "account",
        externalId: "another-subject",
        name: "gh-casey",
        attrs: { login: "gh-casey" },
      },
    ],
    membersByGroup: new Map(),
  });
  for (const { id, login } of await db
    .selectFrom("external_account")
    .select(["id", "login"])
    .execute()) {
    if (login) ids.set(login, id);
  }
  ids.set(
    "gh-casey",
    (
      await db
        .selectFrom("external_account")
        .select("id")
        .where("system_id", "=", githubId)
        .where("login", "=", "gh-casey")
        .executeTakeFirstOrThrow()
    ).id,
  );
  await db
    .updateTable("external_account")
    .set({ person_id: String(otherId) })
    .where("id", "=", ids.get("gh-taken") ?? "")
    .execute();
  entitlementId = Number(
    (
      await db
        .insertInto("entitlement")
        .values({
          system_id: githubId,
          code: "engineering",
          name: "Engineering",
          reconcile_mode: "observe",
          external_ref: JSON.stringify({ object: team, level: "member", maxLevel: "maintainer" }),
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id,
  );
}, 120_000);

afterAll(async () => {
  await testDb?.stop();
}, 60_000);

test("looks up an unlinked login within a system, links it, and removes that manual link", async () => {
  const response = await request(`${base}?system=github&login=GH-CASEY`);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    account: { id: Number(ids.get("gh-casey")), login: "gh-casey", externalId: "21" },
  });

  expect(await (await request(`${base}?system=github&login=missing`)).json()).toEqual({
    account: null,
  });

  expect((await link("gh-casey")).status).toBe(200);
  const card = personCardSchema.parse(await (await request(`/api/people/${personId}`)).json());
  expect(card.accounts).toMatchObject([{ id: Number(ids.get("gh-casey")), manualLink: true }]);

  expect((await unlink("gh-casey")).status).toBe(200);
  const updated = personCardSchema.parse(await (await request(`/api/people/${personId}`)).json());
  expect(updated.accounts).toEqual([]);
});

test("records both manual account changes and the administrator in the audit journal", async () => {
  await link("gh-audit");
  await unlink("gh-audit");
  const events = await db
    .selectFrom("audit_event")
    .select(["action", "actor_id", "details"])
    .where("object_type", "=", "external_account")
    .where("object_id", "=", ids.get("gh-audit") ?? "")
    .orderBy("id")
    .execute();
  expect(events).toMatchObject([
    { action: "external_account.linked", actor_id: String(adminId), details: { personId } },
    { action: "external_account.unlinked", actor_id: String(adminId), details: { personId } },
  ]);
});

test("rejects reassignment and preserves an existing non-manual link", async () => {
  const response = await link("gh-taken");
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ details: { reason: "account_linked" } });
  expect((await unlink("gh-taken", otherId)).status).toBe(409);
  const linked = await db
    .selectFrom("external_account")
    .select("person_id")
    .where("id", "=", ids.get("gh-taken") ?? "")
    .executeTakeFirstOrThrow();
  expect(linked.person_id).toBe(String(otherId));
});

test("manual GitHub linkage attributes drift and lets import create a grant without email", async () => {
  const previewPath = `/api/admin/catalog/import/members/preview?entitlement=${entitlementId}`;
  expect(await (await request(previewPath)).json()).toMatchObject({
    orphans: [{ externalId: "31", login: "gh-member" }],
  });
  await runSystemReconcile(db, githubId, { clock, ceiling: "observe" });
  await link("gh-member");
  const drift = driftListResponseSchema.parse(await (await request("/api/drift")).json());
  expect(drift.items).toMatchObject([
    {
      entitlement: { id: entitlementId },
      person: { id: personId },
      account: { login: "gh-member" },
    },
  ]);
  const result = await app.handle(
    new Request("http://localhost/api/admin/catalog/import/members/apply", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ entitlementIds: [entitlementId] }),
    }),
  );
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({ created: 1, orphans: [] });
  const grants = await db
    .selectFrom("access_grant")
    .select(["person_id", "level", "origin"])
    .where("entitlement_id", "=", String(entitlementId))
    .execute();
  expect(grants).toEqual([{ person_id: String(personId), level: "member", origin: "import" }]);
});

test("refuses to link or look up an account in the sign-in system", async () => {
  const result = await link("idp-account", otherId);
  expect(result.status).toBe(403);
  expect(await result.json()).toMatchObject({
    details: { reason: "identity_system_manual_link" },
  });

  const account = await db
    .selectFrom("external_account")
    .select("person_id")
    .where("id", "=", ids.get("idp-account") ?? "")
    .executeTakeFirstOrThrow();
  expect(account.person_id).toBeNull();

  const lookup = await request(`${base}?system=keycloak&login=idp-account`);
  expect(lookup.status).toBe(403);
  expect(await lookup.json()).toMatchObject({
    details: { reason: "identity_system_manual_link" },
  });
});

test("rejects ambiguous logins in the selected system", async () => {
  const lookup = await request(`${base}?system=github&login=duplicate`);
  expect(lookup.status).toBe(409);
  expect(await lookup.json()).toMatchObject({ details: { reason: "account_login_ambiguous" } });
});

test("an administrator cannot manually link an account to their own person", async () => {
  const result = await link("gh-self", adminId);
  expect(result.status).toBe(403);
  expect(await result.json()).toMatchObject({ details: { reason: "own_account" } });
});

test("exposes missingInSnapshot and identitySystem on person card and allows unlinking missing non-identity accounts only", async () => {
  const deletedPersonId = await insertPerson("deleted.holder");
  const inserted = await db
    .insertInto("external_account")
    .values([
      {
        system_id: githubId,
        external_id: "gh-deleted-99",
        login: "gh-deleted-holder",
        person_id: String(deletedPersonId),
        created_by_dopusk: true,
      },
      {
        system_id: keycloakId,
        external_id: "kc-deleted-99",
        login: "kc-deleted-holder",
        person_id: String(deletedPersonId),
        created_by_dopusk: true,
      },
    ])
    .returning(["id", "external_id"])
    .execute();

  const ghDeletedId = inserted.find((row) => row.external_id === "gh-deleted-99")?.id ?? "";
  const kcDeletedId = inserted.find((row) => row.external_id === "kc-deleted-99")?.id ?? "";

  const card = personCardSchema.parse(
    await (await request(`/api/people/${deletedPersonId}`)).json(),
  );
  const byExtId = new Map(card.accounts?.map((acc) => [acc.externalId, acc]));
  expect(byExtId.get("gh-deleted-99")).toMatchObject({ missingInSnapshot: true });
  expect(byExtId.get("gh-deleted-99")?.identitySystem).toBeUndefined();
  expect(byExtId.get("kc-deleted-99")).toMatchObject({
    missingInSnapshot: true,
    identitySystem: true,
  });

  // Identity system missing account stays fail-closed (403 identity_system_manual_link)
  const idpUnlink = await request(
    `${base}/${kcDeletedId}/link?personId=${deletedPersonId}`,
    "DELETE",
  );
  expect(idpUnlink.status).toBe(403);
  expect(await idpUnlink.json()).toMatchObject({
    details: { reason: "identity_system_manual_link" },
  });

  // Non-identity missing account can be unlinked and writes actor-attributed audit
  const ghUnlink = await request(
    `${base}/${ghDeletedId}/link?personId=${deletedPersonId}`,
    "DELETE",
  );
  expect(ghUnlink.status).toBe(200);
  expect(await ghUnlink.json()).toEqual({ id: Number(ghDeletedId) });

  const afterCard = personCardSchema.parse(
    await (await request(`/api/people/${deletedPersonId}`)).json(),
  );
  expect(afterCard.accounts?.map((acc) => acc.externalId)).toEqual(["kc-deleted-99"]);

  const auditRows = await db
    .selectFrom("audit_event")
    .select(["action", "actor_id", "details"])
    .where("object_type", "=", "external_account")
    .where("object_id", "=", ghDeletedId)
    .where("action", "=", "external_account.unlinked")
    .execute();
  expect(auditRows).toMatchObject([
    {
      action: "external_account.unlinked",
      actor_id: String(adminId),
      details: { method: "manual_missing", personId: deletedPersonId },
    },
  ]);
});

test("exposes canSelfUnlink on admin's own card and allows self-unlink only for missing non-identity accounts without open grants or queued tasks", async () => {
  const inserted = await db
    .insertInto("external_account")
    .values([
      {
        system_id: githubId,
        external_id: "gh-admin-missing",
        login: "admin-gh-missing",
        person_id: String(adminId),
        created_by_dopusk: true,
      },
      {
        system_id: keycloakId,
        external_id: "kc-admin-missing",
        login: "admin-kc-missing",
        person_id: String(adminId),
        created_by_dopusk: true,
      },
    ])
    .returning(["id", "external_id"])
    .execute();

  const ghAdminMissingId = inserted.find((row) => row.external_id === "gh-admin-missing")?.id ?? "";
  const kcAdminMissingId = inserted.find((row) => row.external_id === "kc-admin-missing")?.id ?? "";

  // Revoked grant does not block self-unlink
  const revokedGrant = await db
    .insertInto("access_grant")
    .values({
      person_id: String(adminId),
      entitlement_id: String(entitlementId),
      status: "revoked",
      origin: "import",
      valid_from: clock.now(),
      revoked_at: clock.now(),
      revoke_reason: "manual",
    })
    .returning("id")
    .executeTakeFirstOrThrow();

  // Active grant blocks self-unlink via API and hides canSelfUnlink
  const activeGrant = await db
    .insertInto("access_grant")
    .values({
      person_id: String(adminId),
      entitlement_id: String(entitlementId),
      status: "active",
      origin: "import",
      valid_from: clock.now(),
    })
    .returning("id")
    .executeTakeFirstOrThrow();

  const blockedCard = personCardSchema.parse(
    await (await request(`/api/people/${adminId}`)).json(),
  );
  const blockedGh = blockedCard.accounts?.find((acc) => acc.externalId === "gh-admin-missing");
  expect(blockedGh).toMatchObject({ missingInSnapshot: true });
  expect(blockedGh?.canSelfUnlink).toBeUndefined();

  const blockedDelete = await request(
    `${base}/${ghAdminMissingId}/link?personId=${adminId}`,
    "DELETE",
  );
  expect(blockedDelete.status).toBe(403);
  expect(await blockedDelete.json()).toMatchObject({ details: { reason: "own_account" } });

  await db.deleteFrom("access_grant").where("id", "=", activeGrant.id).execute();

  // Identity system own missing account -> 403 identity_system_manual_link
  const idpDelete = await request(`${base}/${kcAdminMissingId}/link?personId=${adminId}`, "DELETE");
  expect(idpDelete.status).toBe(403);
  expect(await idpDelete.json()).toMatchObject({
    details: { reason: "identity_system_manual_link" },
  });

  // Foreign, unlinked, and unknown accountIds with admin's own personId -> uniform 403 own_account (no 404/409 leak)
  const unlinkedAcc = await db
    .insertInto("external_account")
    .values({
      system_id: githubId,
      external_id: "gh-admin-unlinked-probe",
      login: "admin-unlinked-probe",
      person_id: null,
      created_by_dopusk: false,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  for (const probeAccountId of [ids.get("gh-taken") ?? "", unlinkedAcc.id, "999999"]) {
    const res = await request(`${base}/${probeAccountId}/link?personId=${adminId}`, "DELETE");
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ details: { reason: "own_account" } });
  }
  // On another person's card, an unknown accountId still returns 404
  const unknownOtherRes = await request(`${base}/999999/link?personId=${otherId}`, "DELETE");
  expect(unknownOtherRes.status).toBe(404);

  // Queued account task (ensure_account) blocks self-unlink via HTTP and hides canSelfUnlink
  const queuedTask = await db
    .insertInto("outbox_task")
    .values({
      operation: "ensure_account",
      person_id: String(adminId),
      system_id: githubId,
      status: "queued",
      idempotency_key: `api-self-unlink-ensure:${adminId}`,
      payload: JSON.stringify({}),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const taskBlockedCard = personCardSchema.parse(
    await (await request(`/api/people/${adminId}`)).json(),
  );
  expect(
    taskBlockedCard.accounts?.find((acc) => acc.externalId === "gh-admin-missing")?.canSelfUnlink,
  ).toBeUndefined();
  const taskBlockedDelete = await request(
    `${base}/${ghAdminMissingId}/link?personId=${adminId}`,
    "DELETE",
  );
  expect(taskBlockedDelete.status).toBe(403);
  expect(await taskBlockedDelete.json()).toMatchObject({ details: { reason: "own_account" } });
  await db.deleteFrom("outbox_task").where("id", "=", queuedTask.id).execute();

  // Unknown connector_type preserves missingInSnapshot and peer-unlink while failing closed for self-unlink
  const unknownSys = await db
    .insertInto("target_system")
    .values({
      code: "unknown-api-sys",
      name: "Unknown API System",
      connector_type: "unregistered_api_connector",
      mark: 5,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .insertInto("external_object")
    .values({
      system_id: unknownSys.id,
      kind: "account",
      external_id: "unk-api-other",
      parent_external_id: "",
      name: "other",
      attrs: JSON.stringify({ login: "other", enabled: true }),
      seen_at: clock.now(),
    })
    .execute();
  const [unknownAdminAcc, unknownPeerAcc] = await db
    .insertInto("external_account")
    .values([
      {
        system_id: unknownSys.id,
        external_id: "unk-api-admin",
        login: "admin-unk",
        person_id: String(adminId),
        created_by_dopusk: true,
      },
      {
        system_id: unknownSys.id,
        external_id: "unk-api-peer",
        login: "peer-unk",
        person_id: String(otherId),
        created_by_dopusk: true,
      },
    ])
    .returning("id")
    .execute();
  const unkCard = personCardSchema.parse(await (await request(`/api/people/${adminId}`)).json());
  const unkAccDto = unkCard.accounts?.find((acc) => acc.externalId === "unk-api-admin");
  expect(unkAccDto?.missingInSnapshot).toBe(true);
  expect(unkAccDto?.canSelfUnlink).toBeUndefined();
  const unkDelete = await request(
    `${base}/${unknownAdminAcc?.id}/link?personId=${adminId}`,
    "DELETE",
  );
  expect(unkDelete.status).toBe(403);
  expect(await unkDelete.json()).toMatchObject({ details: { reason: "own_account" } });

  const unkPeerCard = personCardSchema.parse(
    await (await request(`/api/people/${otherId}`)).json(),
  );
  const unkPeerDto = unkPeerCard.accounts?.find((acc) => acc.externalId === "unk-api-peer");
  expect(unkPeerDto?.missingInSnapshot).toBe(true);
  expect(unkPeerDto?.canSelfUnlink).toBeUndefined();
  const unkPeerDelete = await request(
    `${base}/${unknownPeerAcc?.id}/link?personId=${otherId}`,
    "DELETE",
  );
  expect(unkPeerDelete.status).toBe(200);
  expect(await unkPeerDelete.json()).toEqual({ id: Number(unknownPeerAcc?.id) });
  expect(
    (
      await db
        .selectFrom("external_account")
        .select("person_id")
        .where("id", "=", unknownPeerAcc?.id ?? "")
        .executeTakeFirstOrThrow()
    ).person_id,
  ).toBeNull();

  await db.deleteFrom("external_account").where("system_id", "=", unknownSys.id).execute();
  await db.deleteFrom("external_object").where("system_id", "=", unknownSys.id).execute();
  await db.deleteFrom("target_system").where("id", "=", unknownSys.id).execute();

  // Clean state (only revoked grant remains): GET /api/people/:adminId exposes canSelfUnlink: true
  const ownCard = personCardSchema.parse(await (await request(`/api/people/${adminId}`)).json());
  const ownByExtId = new Map(ownCard.accounts?.map((acc) => [acc.externalId, acc]));
  expect(ownByExtId.get("gh-admin-missing")).toMatchObject({
    missingInSnapshot: true,
    canSelfUnlink: true,
  });
  expect(ownByExtId.get("kc-admin-missing")).toMatchObject({
    missingInSnapshot: true,
    identitySystem: true,
  });
  expect(ownByExtId.get("kc-admin-missing")?.canSelfUnlink).toBeUndefined();

  // DELETE succeeds with 200 { id } and writes audit with method: "manual_missing"
  const selfDelete = await request(
    `${base}/${ghAdminMissingId}/link?personId=${adminId}`,
    "DELETE",
  );
  expect(selfDelete.status).toBe(200);
  expect(await selfDelete.json()).toEqual({ id: Number(ghAdminMissingId) });

  const afterCard = personCardSchema.parse(await (await request(`/api/people/${adminId}`)).json());
  expect(afterCard.accounts?.map((acc) => acc.externalId)).toEqual(["kc-admin-missing"]);

  const selfAudit = await db
    .selectFrom("audit_event")
    .select(["action", "actor_id", "details"])
    .where("object_type", "=", "external_account")
    .where("object_id", "=", ghAdminMissingId)
    .where("action", "=", "external_account.unlinked")
    .execute();
  expect(selfAudit).toMatchObject([
    {
      action: "external_account.unlinked",
      actor_id: String(adminId),
      details: { method: "manual_missing", personId: adminId },
    },
  ]);

  await db.deleteFrom("access_grant").where("id", "=", revokedGrant.id).execute();
});
