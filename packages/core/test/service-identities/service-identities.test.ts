import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { GITLAB_CONNECTOR_SCHEMA } from "@dopusk/connector-gitlab/schema";
import { KUBERNETES_CONNECTOR_SCHEMA } from "@dopusk/connector-kubernetes/schema";
import { POSTGRES_CONNECTOR_SCHEMA } from "@dopusk/connector-postgres/schema";
import {
  createApiBoss,
  type DopuskDatabase,
  grantAppRolePrivileges,
  migratePgBoss,
} from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import {
  type Actor,
  AUDIT_ACTION,
  approversOf,
  canPersonSee,
  createOutbox,
  createRequest,
  createServiceIdentity,
  decideRequestItemWithExtension,
  evaluateOidcSignIn,
  getPersonCard,
  getRequestDetail,
  listAdminServiceIdentities,
  listMyGrants,
  listMyServiceIdentities,
  listPendingApprovals,
  listRequests,
  type OutboxService,
  retireMyServiceIdentity,
  retireServiceIdentityAsAdmin,
  revokeGrant,
  setServiceIdentityOwner,
  updateAdminSettings,
} from "../../src/index";

type UserActor = Extract<Actor, { kind: "user" }>;
type AgentActor = Extract<Actor, { kind: "agent" }>;

const noopNotify = async () => {};

describe("service identities (R1 core)", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let boss: PgBoss;
  let outbox: OutboxService;
  const clock = new ManualClock("2026-12-10T10:00:00.000Z");

  let admin: UserActor;
  let ownerA: UserActor;
  let ownerB: UserActor;
  let guestOwner: UserActor;
  let outsider: UserActor;

  let keycloakSystemId: string;
  let githubSystemId: string;
  let gitlabSystemId: string;
  let postgresSystemId: string;
  let k8sSystemId: string;

  let gitlabEntId: number;
  let postgresEntId: number;
  let k8sEntId: number;
  let settingsRevision = 1;

  async function seedUser(
    login: string,
    role: "admin" | "user",
    kind: "employee" | "guest" | "legacy" | "service" = "employee",
  ): Promise<UserActor> {
    const person = await db
      .insertInto("person")
      .values({
        login,
        full_name: login,
        email: kind === "employee" || kind === "guest" ? `${login}@example.com` : null,
        kind,
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const userId = `u-${login}`;
    await db
      .insertInto("auth_user")
      .values({
        id: userId,
        name: login,
        email: `${login}@example.com`,
        email_verified: true,
        role,
        person_id: person.id,
        locale: "en",
      })
      .execute();
    return {
      kind: "user",
      userId,
      personId: Number(person.id),
      login,
      role,
      locale: "en",
    };
  }

  async function saveSettings(
    patch: Parameters<typeof updateAdminSettings>[2]["settings"],
  ): Promise<void> {
    const updated = await updateAdminSettings(
      db,
      admin,
      { settings: patch, revision: settingsRevision },
      { clock },
    );
    settingsRevision = updated.revision;
  }

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;
    await migratePgBoss(testDb.url);
    await grantAppRolePrivileges(testDb.ownerDb);
    boss = createApiBoss(testDb.appUrl);
    await boss.start();
    outbox = createOutbox({ boss });

    const systems = await db
      .insertInto("target_system")
      .values([
        { code: "keycloak", name: "Keycloak", connector_type: "keycloak", mark: 0 },
        { code: "github", name: "GitHub", connector_type: "github", mark: 1 },
        { code: "gitlab", name: "GitLab", connector_type: "gitlab", mark: 2 },
        { code: "postgres", name: "PostgreSQL", connector_type: "postgres", mark: 3 },
        { code: "k8s", name: "Kubernetes", connector_type: "kubernetes", mark: 4 },
      ])
      .returning(["id", "code"])
      .execute();
    const sysByCode = new Map(systems.map((s) => [s.code, s.id]));
    const requireSys = (code: string) => {
      const found = sysByCode.get(code);
      if (!found) throw new Error(`Missing seeded system ${code}`);
      return found;
    };
    keycloakSystemId = requireSys("keycloak");
    githubSystemId = requireSys("github");
    gitlabSystemId = requireSys("gitlab");
    postgresSystemId = requireSys("postgres");
    k8sSystemId = requireSys("k8s");

    admin = await seedUser("si.admin", "admin");
    ownerA = await seedUser("si.owner.a", "user");
    ownerB = await seedUser("si.owner.b", "user");
    guestOwner = await seedUser("si.guest", "user", "guest");
    outsider = await seedUser("si.outsider", "user");

    const seedEnt = async (systemId: string, code: string) =>
      Number(
        (
          await db
            .insertInto("entitlement")
            .values({
              system_id: systemId,
              code,
              name: code,
              external_ref: JSON.stringify({ object: `/${code}` }),
              approval_class: "standard",
              is_requestable: true,
            })
            .returning("id")
            .executeTakeFirstOrThrow()
        ).id,
      );
    gitlabEntId = await seedEnt(gitlabSystemId, "gl-app");
    postgresEntId = await seedEnt(postgresSystemId, "pg-ro");
    k8sEntId = await seedEnt(k8sSystemId, "k8s-dev");

    await db
      .insertInto("entitlement_owner")
      .values([
        { entitlement_id: String(gitlabEntId), person_id: String(ownerA.personId) },
        { entitlement_id: String(postgresEntId), person_id: String(ownerB.personId) },
      ])
      .execute();
  }, 120_000);

  afterAll(async () => {
    await boss?.stop();
    await testDb?.stop();
  }, 60_000);

  it("criterion 2: gates creation behind serviceIdentitiesEnabled, restricts callers to active employee/guest with auth_user, and audits atomically", async () => {
    const countBefore = Number(
      (
        await db
          .selectFrom("person")
          .select((eb) => eb.fn.countAll<string>().as("c"))
          .executeTakeFirstOrThrow()
      ).c,
    );

    await expect(
      createServiceIdentity(
        db,
        ownerA,
        { login: "bot-off", fullName: "Bot Off", purpose: "CI deploy" },
        { clock },
      ),
    ).rejects.toMatchObject({
      code: "forbidden",
      details: { reason: "service_identities_disabled" },
    });

    const countAfterRefusal = Number(
      (
        await db
          .selectFrom("person")
          .select((eb) => eb.fn.countAll<string>().as("c"))
          .executeTakeFirstOrThrow()
      ).c,
    );
    expect(countAfterRefusal).toBe(countBefore);

    await saveSettings({ serviceIdentitiesEnabled: true });

    const created = await createServiceIdentity(
      db,
      ownerA,
      { login: "ci-deployer", fullName: "CI Deployer", purpose: "Runs deployment pipelines" },
      { clock },
    );
    expect(created).toMatchObject({
      login: "ci-deployer",
      fullName: "CI Deployer",
      status: "active",
      purpose: "Runs deployment pipelines",
      owner: { id: ownerA.personId, login: ownerA.login },
    });

    const row = await db
      .selectFrom("person")
      .select(["kind", "status", "email", "owner_id", "purpose"])
      .where("id", "=", String(created.id))
      .executeTakeFirstOrThrow();
    expect(row).toEqual({
      kind: "service",
      status: "active",
      email: null,
      owner_id: String(ownerA.personId),
      purpose: "Runs deployment pipelines",
    });

    const authUser = await db
      .selectFrom("auth_user")
      .select("id")
      .where("person_id", "=", String(created.id))
      .executeTakeFirst();
    expect(authUser).toBeUndefined();

    const auditEvent = await db
      .selectFrom("audit_event")
      .select(["action", "object_type", "object_id", "details"])
      .where("action", "=", AUDIT_ACTION.SERVICE_IDENTITY_CREATED)
      .where("object_id", "=", String(created.id))
      .executeTakeFirst();
    expect(auditEvent).toMatchObject({
      action: "service_identity.created",
      object_type: "person",
      object_id: String(created.id),
      details: { ownerId: ownerA.personId, purpose: "Runs deployment pipelines" },
    });

    // Active guest with auth_user is also allowed.
    const guestCreated = await createServiceIdentity(
      db,
      guestOwner,
      { login: "guest-bot", fullName: "Guest Bot", purpose: "Contractor sync" },
      { clock },
    );
    expect(guestCreated.owner?.id).toBe(guestOwner.personId);

    // Service or legacy caller, or caller without auth_user, is rejected.
    const serviceActor = await seedUser("si.svc.caller", "user", "service");
    await expect(
      createServiceIdentity(
        db,
        serviceActor,
        { login: "nested-bot", fullName: "Nested", purpose: "Not allowed" },
        { clock },
      ),
    ).rejects.toMatchObject({ code: "forbidden", details: { reason: "owner_not_eligible" } });

    const legacyActor = await seedUser("si.legacy.caller", "user", "legacy");
    await expect(
      createServiceIdentity(
        db,
        legacyActor,
        { login: "legacy-bot", fullName: "Legacy", purpose: "Not allowed" },
        { clock },
      ),
    ).rejects.toMatchObject({ code: "forbidden", details: { reason: "owner_not_eligible" } });

    const noAuthPerson = await db
      .insertInto("person")
      .values({ login: "si.no.auth", full_name: "No Auth", kind: "employee", status: "active" })
      .returning("id")
      .executeTakeFirstOrThrow();
    await expect(
      createServiceIdentity(
        db,
        {
          kind: "user",
          userId: "u-nonexistent",
          personId: Number(noAuthPerson.id),
          login: "si.no.auth",
          role: "user",
        },
        { login: "noauth-bot", fullName: "NoAuth", purpose: "Not allowed" },
        { clock },
      ),
    ).rejects.toMatchObject({ code: "forbidden", details: { reason: "owner_not_eligible" } });

    const myList = await listMyServiceIdentities(db, ownerA);
    expect(myList.items.map((item) => item.id)).toContain(created.id);
  });

  it("criterion 3: rejects service, disabled, and merged owners, and rejects assigning an owner to a service person with auth_user", async () => {
    const ownerlessSvc = await db
      .insertInto("person")
      .values({
        login: "imported-svc",
        full_name: "Imported Svc",
        kind: "service",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const adminList = await listAdminServiceIdentities(db, admin, {});
    const listedOwnerless = adminList.items.find((item) => item.id === Number(ownerlessSvc.id));
    expect(listedOwnerless).toBeDefined();
    expect(listedOwnerless?.owner).toBeUndefined();

    const yearZeroCursor = Buffer.from(
      JSON.stringify({ createdAt: "0000-01-01T00:00:00.000000Z", id: "1" }),
      "utf8",
    ).toString("base64url");
    await expect(
      listAdminServiceIdentities(db, admin, { cursor: yearZeroCursor }),
    ).rejects.toMatchObject({ code: "validation" });

    const anotherSvc = await db
      .insertInto("person")
      .values({ login: "another-svc", full_name: "Another Svc", kind: "service", status: "active" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const disabledEmp = await db
      .insertInto("person")
      .values({
        login: "disabled-emp",
        full_name: "Disabled",
        kind: "employee",
        status: "disabled",
        disabled_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const mergedEmp = await db
      .insertInto("person")
      .values({
        login: "merged-emp",
        full_name: "Merged",
        kind: "employee",
        status: "disabled",
        disabled_at: clock.now(),
        merged_into: String(ownerA.personId),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    for (const badOwnerId of [anotherSvc.id, disabledEmp.id, mergedEmp.id]) {
      await expect(
        setServiceIdentityOwner(
          db,
          admin,
          Number(ownerlessSvc.id),
          { ownerId: Number(badOwnerId) },
          { clock },
        ),
      ).rejects.toMatchObject({ code: "conflict", details: { reason: "owner_not_eligible" } });
    }

    // Service person with an auth_user cannot receive an owner.
    const svcWithSignIn = await seedUser("svc-with-auth", "user", "service");
    await expect(
      setServiceIdentityOwner(
        db,
        admin,
        svcWithSignIn.personId,
        { ownerId: ownerA.personId },
        { clock },
      ),
    ).rejects.toMatchObject({
      code: "conflict",
      details: { reason: "service_identity_has_sign_in" },
    });

    // Valid owner assignment works and writes audit.
    const assigned = await setServiceIdentityOwner(
      db,
      admin,
      Number(ownerlessSvc.id),
      { ownerId: ownerB.personId },
      { clock },
    );
    expect(assigned.owner?.id).toBe(ownerB.personId);

    const auditEvent = await db
      .selectFrom("audit_event")
      .select(["details"])
      .where("action", "=", AUDIT_ACTION.SERVICE_IDENTITY_OWNER_CHANGED)
      .where("object_id", "=", ownerlessSvc.id)
      .executeTakeFirst();
    expect(auditEvent?.details).toMatchObject({
      source: "admin",
      before: { ownerId: null },
      after: { ownerId: ownerB.personId },
    });
  });

  it("criterion 4: blocks OIDC and GitHub sign-in to an owned service identity without creating auth_user, while ownerless service still signs in", async () => {
    const owned = await createServiceIdentity(
      db,
      ownerA,
      { login: "owned-signin-bot", fullName: "Owned SignIn Bot", purpose: "API integration" },
      { clock },
    );
    await db
      .insertInto("external_account")
      .values([
        {
          system_id: keycloakSystemId,
          external_id: "kc-owned-svc",
          login: "owned-signin-bot",
          person_id: String(owned.id),
          created_by_dopusk: true,
        },
        {
          system_id: githubSystemId,
          external_id: "gh-owned-svc",
          login: "owned-signin-bot",
          person_id: String(owned.id),
          created_by_dopusk: true,
        },
      ])
      .execute();

    const oidcDecision = await evaluateOidcSignIn(db, {
      action: "create-user",
      providerId: "keycloak",
      sub: "kc-owned-svc",
      email: "owned-signin-bot@example.com",
      emailVerified: true,
      emailTrust: "claim",
      identitySystem: "keycloak",
      clock,
    });
    expect(oidcDecision).toEqual({ allowed: false, reason: "service_identity" });

    const githubDecision = await evaluateOidcSignIn(db, {
      action: "create-user",
      providerId: "github",
      sub: "gh-owned-svc",
      email: "owned-signin-bot@example.com",
      emailVerified: true,
      emailTrust: "never",
      identitySystem: "github",
      clock,
    });
    expect(githubDecision).toEqual({ allowed: false, reason: "service_identity" });

    const authUser = await db
      .selectFrom("auth_user")
      .select("id")
      .where("person_id", "=", String(owned.id))
      .executeTakeFirst();
    expect(authUser).toBeUndefined();

    // Service person without an owner signs in as before.
    const ownerless = await db
      .insertInto("person")
      .values({
        login: "legacy-ownerless-svc",
        full_name: "Ownerless Svc",
        kind: "service",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("external_account")
      .values({
        system_id: keycloakSystemId,
        external_id: "kc-ownerless-svc",
        login: "legacy-ownerless-svc",
        person_id: ownerless.id,
        created_by_dopusk: true,
      })
      .execute();

    const ownerlessDecision = await evaluateOidcSignIn(db, {
      action: "create-user",
      providerId: "keycloak",
      sub: "kc-ownerless-svc",
      email: "ownerless@example.com",
      emailVerified: true,
      emailTrust: "claim",
      identitySystem: "keycloak",
      clock,
    });
    expect(ownerlessDecision).toEqual({
      allowed: true,
      matchedStep: "external_account",
      personId: ownerless.id,
    });
  });

  it("criterion 5: lets owner request for own S without requestForOthers, and rejects missing account and derived systems with service_account_missing before locks and writes", async () => {
    await saveSettings({ requestForOthers: "admins", requestVisibility: "participants" });

    const svc = await createServiceIdentity(
      db,
      ownerA,
      { login: "req-bot", fullName: "Request Bot", purpose: "Repo access" },
      { clock },
    );
    await db
      .insertInto("external_account")
      .values([
        {
          system_id: gitlabSystemId,
          external_id: "gl-bot-1",
          login: "req-bot",
          person_id: String(svc.id),
          created_by_dopusk: false,
        },
        {
          system_id: k8sSystemId,
          external_id: "k8s-bot-1",
          login: "req-bot",
          person_id: String(svc.id),
          created_by_dopusk: false,
        },
      ])
      .execute();

    // System without linked account (postgres) and derived system (k8s) are rejected BEFORE row locks or writes.
    const requestsBefore = Number(
      (
        await db
          .selectFrom("request")
          .select((eb) => eb.fn.countAll<string>().as("c"))
          .executeTakeFirstOrThrow()
      ).c,
    );

    // Hold a FOR UPDATE lock on the service identity row in another transaction to prove refusal precedes locking.
    await db.transaction().execute(async (lockTrx) => {
      await lockTrx
        .selectFrom("person")
        .select("id")
        .where("id", "=", String(svc.id))
        .forUpdate()
        .executeTakeFirstOrThrow();

      await expect(
        createRequest(
          db,
          ownerA,
          {
            beneficiaryId: svc.id,
            justification: "Need DB",
            items: [{ entitlementId: postgresEntId }],
          },
          { clock, notify: noopNotify },
        ),
      ).rejects.toMatchObject({ code: "conflict", details: { reason: "service_account_missing" } });

      await expect(
        createRequest(
          db,
          ownerA,
          {
            beneficiaryId: svc.id,
            justification: "Need K8s",
            items: [{ entitlementId: k8sEntId }],
          },
          { clock, notify: noopNotify },
        ),
      ).rejects.toMatchObject({ code: "conflict", details: { reason: "service_account_missing" } });
    });

    const requestsAfterRefusal = Number(
      (
        await db
          .selectFrom("request")
          .select((eb) => eb.fn.countAll<string>().as("c"))
          .executeTakeFirstOrThrow()
      ).c,
    );
    expect(requestsAfterRefusal).toBe(requestsBefore);

    // Owner submits request for own S on a system where S has a linked account even with requestForOthers=admins & participants visibility.
    // Even with autoApproveOwnerRequests enabled and ownerA owning gitlabEntId, auto-approval is skipped for own S.
    await saveSettings({ approvals: { autoApproveOwnerRequests: true } });
    let createdReq: Awaited<ReturnType<typeof createRequest>>;
    try {
      createdReq = await createRequest(
        db,
        ownerA,
        {
          beneficiaryId: svc.id,
          justification: "Need GitLab repo",
          items: [{ entitlementId: gitlabEntId }],
        },
        { clock, outbox, notify: noopNotify },
      );
    } finally {
      await saveSettings({ approvals: { autoApproveOwnerRequests: false } });
    }
    expect(createdReq.beneficiary.id).toBe(svc.id);
    expect(createdReq.items).toHaveLength(1);
    expect(createdReq.items[0]?.status).toBe("pending");
  });

  it("criterion 6: excludes owner from approval pool and blocks owner from deciding own S items via HTTP and MCP (own_request)", async () => {
    const svc = await createServiceIdentity(
      db,
      ownerA,
      { login: "sod-bot", fullName: "SoD Bot", purpose: "Check SoD" },
      { clock },
    );
    await db
      .insertInto("external_account")
      .values({
        system_id: gitlabSystemId,
        external_id: "gl-sod-bot",
        login: "sod-bot",
        person_id: String(svc.id),
        created_by_dopusk: false,
      })
      .execute();

    // Admin (not ownerA) submits the request so ownerA is neither author nor beneficiary — only S's owner.
    const req = await createRequest(
      db,
      admin,
      {
        beneficiaryId: svc.id,
        justification: "Admin opens request for S",
        items: [{ entitlementId: gitlabEntId }],
      },
      { clock, notify: noopNotify },
    );
    const firstItem = req.items[0];
    if (!firstItem) throw new Error("Expected request item");
    const itemId = firstItem.id;

    // ownerA owns gitlabEntId, yet must NOT be in the eligible approval pool.
    const pool = await approversOf(db, itemId, { clock });
    expect(pool.eligiblePersonIds).not.toContain(ownerA.personId);

    const queue = await listPendingApprovals(db, ownerA, {}, { clock });
    expect(queue.items.some((entry) => entry.itemId === itemId)).toBe(false);

    // Direct user session decision (HTTP path) is refused with own_request.
    await expect(
      decideRequestItemWithExtension(
        db,
        ownerA,
        itemId,
        { decision: "approved" },
        { clock, outbox, notify: noopNotify },
        noopNotify,
      ),
    ).rejects.toMatchObject({ code: "forbidden", details: { reason: "own_request" } });

    // Delegated agent decision (MCP path) is also refused with own_request.
    const agentOfOwnerA: AgentActor = {
      kind: "agent",
      agentId: crypto.randomUUID(),
      personId: ownerA.personId,
      login: ownerA.login,
      role: ownerA.role,
    };
    await expect(
      decideRequestItemWithExtension(
        db,
        agentOfOwnerA,
        itemId,
        { decision: "approved" },
        { clock, outbox, notify: noopNotify },
        noopNotify,
      ),
    ).rejects.toMatchObject({ code: "forbidden", details: { reason: "own_request" } });
  });

  it("criterion 7: lets owner view S grants and requests under strict visibility and giveUp S grants, while outsider sees unchanged responses", async () => {
    await saveSettings({ accessVisibility: "admins", requestVisibility: "participants" });

    const svc = await createServiceIdentity(
      db,
      ownerA,
      { login: "vis-bot", fullName: "Visibility Bot", purpose: "Check visibility" },
      { clock },
    );
    await db
      .insertInto("external_account")
      .values([
        {
          system_id: gitlabSystemId,
          external_id: "gl-vis-bot",
          login: "vis-bot",
          person_id: String(svc.id),
          created_by_dopusk: false,
        },
        {
          system_id: postgresSystemId,
          external_id: "pg-vis-bot",
          login: "vis-bot",
          person_id: String(svc.id),
          created_by_dopusk: false,
        },
      ])
      .execute();

    // Admin creates a request for S on an entitlement ownerA does NOT own, so visibility relies strictly on owner_id.
    const req = await createRequest(
      db,
      admin,
      {
        beneficiaryId: svc.id,
        justification: "Admin request for visibility test",
        items: [{ entitlementId: postgresEntId }],
      },
      { clock, notify: noopNotify },
    );

    const grant = await db
      .insertInto("access_grant")
      .values({
        person_id: String(svc.id),
        entitlement_id: String(postgresEntId),
        origin: "import",
        status: "active",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const ownGrant = await db
      .insertInto("access_grant")
      .values({
        person_id: String(ownerA.personId),
        entitlement_id: String(postgresEntId),
        origin: "import",
        status: "active",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    // Owner sees S's grants via listMyGrants (with holder) while own grant omits holder.
    const mine = await listMyGrants(db, ownerA, {}, { clock });
    const svcItem = mine.items.find((g) => g.id === Number(grant.id));
    const ownItem = mine.items.find((g) => g.id === Number(ownGrant.id));
    expect(svcItem?.holder).toMatchObject({ id: svc.id, login: "vis-bot", kind: "service" });
    expect(ownItem).toBeDefined();
    expect(ownItem?.holder).toBeUndefined();

    // Owner sees S's grants and request via visibility, person card, and request list.
    expect(await canPersonSee(db, ownerA.personId, { grantId: grant.id }, clock.now())).toBe(true);
    expect(await canPersonSee(db, ownerA.personId, { requestId: req.id }, clock.now())).toBe(true);
    const ownerCard = await getPersonCard(db, ownerA, svc.id, { clock });
    expect(ownerCard.accessVisible).toBe(true);
    expect(ownerCard.grants.map((g) => g.id)).toContain(Number(grant.id));
    const ownerReqs = await listRequests(db, ownerA, {});
    expect(ownerReqs.items.map((r) => r.id)).toContain(req.id);
    const ownerReqDetail = await getRequestDetail(db, ownerA, req.id, "keycloak", clock);
    expect(ownerReqDetail.id).toBe(req.id);
    expect(ownerReqDetail.beneficiary.id).toBe(svc.id);

    // Outsider gets the exact restricted responses as before.
    expect(await canPersonSee(db, outsider.personId, { grantId: grant.id }, clock.now())).toBe(
      false,
    );
    expect(await canPersonSee(db, outsider.personId, { requestId: req.id }, clock.now())).toBe(
      false,
    );
    await expect(getRequestDetail(db, outsider, req.id, "keycloak", clock)).rejects.toMatchObject({
      code: "forbidden",
      details: { reason: "visibility" },
    });
    const outsiderCard = await getPersonCard(db, outsider, svc.id, { clock });
    expect(outsiderCard.accessVisible).toBe(false);
    expect(outsiderCard.grants).toEqual([]);
    const outsiderMine = await listMyGrants(db, outsider, {}, { clock });
    expect(outsiderMine.items.some((g) => g.id === Number(grant.id))).toBe(false);
    await expect(
      revokeGrant(
        db,
        outsider,
        Number(grant.id),
        { giveUp: true },
        { clock, outbox, notify: noopNotify },
      ),
    ).rejects.toMatchObject({ code: "forbidden", details: { reason: "revoke_not_allowed" } });

    // Owner gives up S's grant -> revoking with given_up.
    const revoked = await revokeGrant(
      db,
      ownerA,
      Number(grant.id),
      { giveUp: true },
      { clock, outbox, notify: noopNotify },
    );
    expect(revoked).toMatchObject({
      id: Number(grant.id),
      status: "revoking",
      revokeReason: "given_up",
    });
  });

  it("criterion 8: retires S for owner or admin (disabled, grants revoking, offboarding request, audit) and returns 404 for another owner's S", async () => {
    await saveSettings({ offboardingRequiresApproval: true });

    const svcA = await createServiceIdentity(
      db,
      ownerA,
      { login: "retire-a", fullName: "Retire A", purpose: "Owner retires" },
      { clock },
    );
    const grantA = await db
      .insertInto("access_grant")
      .values({
        person_id: String(svcA.id),
        entitlement_id: String(gitlabEntId),
        origin: "import",
        status: "active",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const retireOptions = {
      clock,
      outbox,
      connectorSchemas: {
        gitlab: GITLAB_CONNECTOR_SCHEMA,
        postgres: POSTGRES_CONNECTOR_SCHEMA,
        k8s: KUBERNETES_CONNECTOR_SCHEMA,
      },
      notify: noopNotify,
    };

    // Another owner gets 404.
    await expect(
      retireMyServiceIdentity(db, ownerB, svcA.id, {}, retireOptions),
    ).rejects.toMatchObject({ code: "not_found" });

    // Owner retires S immediately even when offboardingRequiresApproval is true.
    const retiredByOwner = await retireMyServiceIdentity(
      db,
      ownerA,
      svcA.id,
      { justification: "No longer needed" },
      retireOptions,
    );
    expect(retiredByOwner.kind).toBe("offboarding");
    expect(retiredByOwner.beneficiary.id).toBe(svcA.id);

    const rowA = await db
      .selectFrom("person")
      .select(["status", "disabled_at"])
      .where("id", "=", String(svcA.id))
      .executeTakeFirstOrThrow();
    expect(rowA.status).toBe("disabled");
    expect(rowA.disabled_at).not.toBeNull();

    const grantRowA = await db
      .selectFrom("access_grant")
      .select(["status", "revoke_reason"])
      .where("id", "=", grantA.id)
      .executeTakeFirstOrThrow();
    expect(grantRowA).toEqual({ status: "revoking", revoke_reason: "offboarding" });

    const retiredAuditA = await db
      .selectFrom("audit_event")
      .select(["action", "object_type", "object_id", "details"])
      .where("action", "=", AUDIT_ACTION.SERVICE_IDENTITY_RETIRED)
      .where("object_id", "=", String(svcA.id))
      .executeTakeFirst();
    expect(retiredAuditA).toMatchObject({
      action: "service_identity.retired",
      object_type: "person",
      object_id: String(svcA.id),
      details: { ownerId: ownerA.personId, requestId: retiredByOwner.id },
    });

    // Admin retires another owner's S.
    const svcB = await createServiceIdentity(
      db,
      ownerB,
      { login: "retire-b", fullName: "Retire B", purpose: "Admin retires" },
      { clock },
    );
    const retiredByAdmin = await retireServiceIdentityAsAdmin(
      db,
      admin,
      svcB.id,
      { justification: "Admin cleanup" },
      retireOptions,
    );
    expect(retiredByAdmin.kind).toBe("offboarding");
    expect(retiredByAdmin.beneficiary.id).toBe(svcB.id);
    const rowB = await db
      .selectFrom("person")
      .select("status")
      .where("id", "=", String(svcB.id))
      .executeTakeFirstOrThrow();
    expect(rowB.status).toBe("disabled");
  });
});
