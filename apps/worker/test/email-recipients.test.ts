import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import type { Connector } from "@dopusk/connector-kit";
import { FakeConnector } from "@dopusk/connector-kit/testing";
import {
  type Actor,
  autoCancelRequests,
  cancelRequest,
  cancelRequestItem,
  createOnboarding,
  createOutbox,
  createRequest,
  decideRequestItemWithExtension,
  type OutboxService,
  requestExtension,
  retireEntitlement,
  revokeGrant,
  updateAdminSettings,
} from "@dopusk/core";
import {
  createApiBoss,
  createWorkerBoss,
  grantAppRolePrivileges,
  migratePgBoss,
  syncTargetSystems,
} from "@dopusk/db";
import { createNotifier, type Notifier } from "@dopusk/notify";
import { type FakeSmtp, parseMail, startFakeSmtp } from "@dopusk/notify/testing";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import { REMINDERS_SCHEDULE } from "../src/handlers/reminders";
import { createWorker, type WorkerRuntime } from "../src/index";

// Who gets each request and access event by email (docs/ARCHITECTURE.md),
// from the use case through the worker to the mailbox. Submission and decisions on a
// regular request are covered in packages/notify/test/participants-delivery.test.ts.

type UserActor = Extract<Actor, { kind: "user" }>;

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_KEYCLOAK_CLIENT_SECRET: "worker-email-kc-secret-value",
};

const testYaml = (smtpPort: number) => `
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
      clientId: dopusk-svc
    secrets:
      clientSecretEnv: DOPUSK_KEYCLOAK_CLIENT_SECRET
    reconcileCeiling: enforce
notify:
  channels:
    - name: ops
      adapter: none
  routes:
    "*": ops
  email:
    enabled: true
    from: "dopusk <noreply@example.com>"
    smtp:
      host: 127.0.0.1
      port: ${smtpPort}
      security: none
outbox:
  retryLimit: 1
  retryDelay: 1s
  retryDelayMax: 1s
`;

const DAY_MS = 86_400_000;
const address = (login: string) => `<${login}@example.com>`;

describe("worker email recipients of request and access events", () => {
  let tdb: TestDatabase;
  let smtp: FakeSmtp;
  let config: AppConfig;
  let apiBoss: PgBoss;
  let worker: WorkerRuntime;
  let outbox: OutboxService;
  let notifier: Notifier;
  const clock = new ManualClock("2026-11-02T10:00:00.000Z");
  const connector = new FakeConnector({
    accounts: [
      { externalId: "u-author", login: "mail.author" },
      { externalId: "u-recipient", login: "mail.recipient" },
    ],
  });

  let systemId: string;
  let admin: UserActor;
  let owner: UserActor;
  let author: UserActor;
  let recipient: UserActor;
  let settingsRevision = 1;

  const notify: Notifier["notify"] = (trx, event) => notifier.notify(trx, event);

  async function addActor(login: string, role: "admin" | "user"): Promise<UserActor> {
    const person = await tdb.ownerDb
      .insertInto("person")
      .values({ login, full_name: login, email: `${login}@example.com`, status: "active" })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.ownerDb
      .insertInto("auth_user")
      .values({
        id: `mail-${login}`,
        name: login,
        email: `${login}@example.com`,
        role,
        person_id: person.id,
        locale: "en",
      })
      .execute();
    return {
      kind: "user",
      userId: `mail-${login}`,
      personId: Number(person.id),
      login,
      role,
      locale: "en",
    };
  }

  // An access owned by `owner`; admins approve it as well.
  async function addEntitlement(
    code: string,
    approvalClass: "standard" | "privileged" = "standard",
  ): Promise<number> {
    const row = await tdb.ownerDb
      .insertInto("entitlement")
      .values({
        system_id: systemId,
        code,
        name: code,
        external_ref: JSON.stringify({ object: `/${code}` }),
        approval_class: approvalClass,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.ownerDb
      .insertInto("entitlement_owner")
      .values({ entitlement_id: row.id, person_id: String(owner.personId) })
      .execute();
    connector.groups.set(`/${code}`, code);
    return Number(row.id);
  }

  async function addGrant(holder: UserActor, entitlementId: number, inDays: number) {
    const grant = await tdb.ownerDb
      .insertInto("access_grant")
      .values({
        person_id: String(holder.personId),
        entitlement_id: String(entitlementId),
        origin: "import",
        status: "active",
        valid_from: new Date(clock.now().getTime() - 30 * DAY_MS),
        expires_at: new Date(clock.now().getTime() + inDays * DAY_MS),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return Number(grant.id);
  }

  function requestFor(beneficiary: UserActor | undefined, entitlementIds: readonly number[]) {
    return createRequest(
      tdb.appDb,
      author,
      {
        beneficiaryId: beneficiary?.personId,
        justification: "Dashboards for the project",
        items: entitlementIds.map((entitlementId) => ({ entitlementId, perpetual: true })),
      },
      { clock, notify },
    );
  }

  function extend(holder: UserActor, grantId: number) {
    return requestExtension(
      tdb.appDb,
      holder,
      grantId,
      {
        requestedUntil: new Date(clock.now().getTime() + 60 * DAY_MS).toISOString(),
        justification: "The project goes on",
      },
      { clock, notify },
    );
  }

  function decideExtension(itemId: number) {
    return decideRequestItemWithExtension(
      tdb.appDb,
      owner,
      itemId,
      { decision: "approved" },
      { clock, outbox, notify },
      notify,
    );
  }

  async function setStandardMode(standardMode: "owner_or_admin" | "owner_then_admin") {
    const updated = await updateAdminSettings(
      tdb.appDb,
      admin,
      { settings: { approvals: { standardMode } }, revision: settingsRevision },
      { clock },
    );
    settingsRevision = updated.revision;
  }

  // Waits until the worker has run every queued task and every email has left.
  async function settled(): Promise<void> {
    const deadline = Date.now() + 30_000;
    for (;;) {
      const [tasks, emails] = await Promise.all([
        tdb.ownerDb
          .selectFrom("outbox_task")
          .select((eb) => eb.fn.countAll<string>().as("count"))
          .where("status", "=", "queued")
          .executeTakeFirstOrThrow(),
        tdb.ownerDb
          .selectFrom("notification")
          .select((eb) => eb.fn.countAll<string>().as("count"))
          .where("status", "=", "pending")
          .executeTakeFirstOrThrow(),
      ]);
      if (Number(tasks.count) === 0 && Number(emails.count) === 0) return;
      if (Date.now() > deadline) throw new Error("The worker did not finish in time");
      await Bun.sleep(100);
    }
  }

  // The emails in the mailbox for one event: [event key, addressee], told apart by Message-ID.
  async function received(event: string): Promise<Array<[string, string]>> {
    await settled();
    const mails = smtp.mails.map((mail) => ({
      id: /<notification\.(\d+)@/.exec(parseMail(mail.data).headers["message-id"] ?? "")?.[1] ?? "",
      to: mail.recipients.join(","),
    }));
    if (mails.length === 0) return [];
    const rows = await tdb.ownerDb
      .selectFrom("notification")
      .select(["id", "event", "dedupe_key"])
      .where(
        "id",
        "in",
        mails.map((mail) => mail.id),
      )
      .execute();
    const rowById = new Map(rows.map((row) => [row.id, row]));
    return mails
      .flatMap((mail): Array<[string, string]> => {
        const row = rowById.get(mail.id);
        return row?.event === event ? [[row.dedupe_key.split(":email:")[0] ?? "", mail.to]] : [];
      })
      .sort((x, y) => `${x[0]} ${x[1]}`.localeCompare(`${y[0]} ${y[1]}`, "en", { numeric: true }));
  }

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
    smtp = await startFakeSmtp();
    config = loadConfig(TEST_ENV, { profile: "worker", yaml: testYaml(smtp.port) });
    await syncTargetSystems(tdb.appDb, config.systems);
    systemId = (
      await tdb.appDb
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "keycloak")
        .executeTakeFirstOrThrow()
    ).id;

    admin = await addActor("mail.admin", "admin");
    await addActor("mail.admin2", "admin");
    owner = await addActor("mail.owner", "user");
    author = await addActor("mail.author", "user");
    recipient = await addActor("mail.recipient", "user");
    await tdb.ownerDb
      .insertInto("external_account")
      .values([
        {
          system_id: systemId,
          external_id: "u-author",
          login: "mail.author",
          person_id: String(author.personId),
        },
        {
          system_id: systemId,
          external_id: "u-recipient",
          login: "mail.recipient",
          person_id: String(recipient.personId),
        },
      ])
      .execute();

    apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();
    outbox = createOutbox({ boss: apiBoss, outboxConfig: config.outbox });
    notifier = createNotifier({ boss: apiBoss, config, outboxConfig: config.outbox });

    const workerBoss = createWorkerBoss(tdb.appUrl, {
      superviseIntervalSeconds: 1,
      monitorIntervalSeconds: 1,
    });
    worker = createWorker({
      config,
      db: tdb.appDb,
      clock,
      boss: workerBoss,
      resolveConnector: (): Connector => connector,
      port: 0,
      pollingIntervalSeconds: 0.5,
      localConcurrency: 8,
    });
    await worker.start();
  }, 120_000);

  afterAll(async () => {
    await worker?.stop().catch(() => {});
    await apiBoss?.stop().catch(() => {});
    await smtp?.stop();
    await tdb?.stop();
  }, 60_000);

  afterEach(async () => {
    await settled();
    smtp.mails.length = 0;
  });

  it("tells the recipient of a request for someone else that the author cancelled an item, and nobody for oneself", async () => {
    const first = await addEntitlement("mail-cancel-a");
    const second = await addEntitlement("mail-cancel-b");
    const forOther = await requestFor(recipient, [first, second]);
    const [firstItem, secondItem] = forOther.items.map((item) => item.id);
    await cancelRequestItem(tdb.appDb, author, firstItem ?? 0, {}, { clock, notify });
    await cancelRequest(tdb.appDb, author, forOther.id, {}, { clock, notify });
    const forSelf = await requestFor(undefined, [first]);
    await cancelRequest(tdb.appDb, author, forSelf.id, {}, { clock, notify });

    expect(await received("item.cancelled_by_requester")).toEqual([
      [`item.cancelled_by_requester:${firstItem}`, address("mail.recipient")],
      [`item.cancelled_by_requester:${secondItem}`, address("mail.recipient")],
    ]);
  }, 60_000);

  it("reminds the holder alone of an expiring access from the worker schedule", async () => {
    const grantId = await addGrant(recipient, await addEntitlement("mail-reminder"), 7);

    const jobId = await worker.boss.send(REMINDERS_SCHEDULE, {});
    const deadline = Date.now() + 15_000;
    while ((await worker.boss.getJobById(REMINDERS_SCHEDULE, jobId ?? ""))?.state !== "completed") {
      if (Date.now() > deadline) throw new Error("The reminders job did not complete in time");
      await Bun.sleep(50);
    }

    const reminders = await received("grant.expiry_reminder");
    expect(
      reminders.filter(([key]) => key.startsWith(`grant.expiry_reminder:${grantId}:`)),
    ).toEqual([
      [
        `grant.expiry_reminder:${grantId}:7:${new Date(clock.now().getTime() + 7 * DAY_MS).toISOString()}`,
        address("mail.recipient"),
      ],
    ]);
  }, 60_000);

  it("emails the holder and the item author when an access becomes active, and the holder when it is revoked", async () => {
    const request = await requestFor(recipient, [await addEntitlement("mail-grant")]);
    await decideRequestItemWithExtension(
      tdb.appDb,
      admin,
      request.items[0]?.id ?? 0,
      { decision: "approved" },
      { clock, outbox, notify },
      notify,
    );
    await settled();
    const grant = await tdb.ownerDb
      .selectFrom("access_grant")
      .select(["id", "status"])
      .where("request_item_id", "=", String(request.items[0]?.id))
      .executeTakeFirstOrThrow();
    expect(grant.status).toBe("active");

    expect(await received("grant.active")).toEqual([
      [`grant.active:${grant.id}`, address("mail.author")],
      [`grant.active:${grant.id}`, address("mail.recipient")],
    ]);

    await revokeGrant(
      tdb.appDb,
      admin,
      Number(grant.id),
      { comment: "The project is over" },
      { clock, outbox, notify },
    );
    expect(await received("grant.revoked")).toEqual([
      [`grant.revoked:${grant.id}`, address("mail.recipient")],
    ]);
  }, 60_000);

  it("asks the approvers of an extension but not its holder, and tells the holder about the decision", async () => {
    const grantId = await addGrant(recipient, await addEntitlement("mail-extend"), 10);

    const extension = await extend(recipient, grantId);
    const itemId = extension.items[0]?.id ?? 0;
    expect(await received("request.awaiting_approval")).toEqual([
      [`request.awaiting_approval:${itemId}:1`, address("mail.admin")],
      [`request.awaiting_approval:${itemId}:1`, address("mail.admin2")],
      [`request.awaiting_approval:${itemId}:1`, address("mail.owner")],
    ]);

    await decideExtension(itemId);
    expect(await received("item.approved")).toEqual([
      [`item.approved:${itemId}`, address("mail.recipient")],
    ]);
  }, 60_000);

  it("tells the holder that an extension was cancelled because the access is no longer active", async () => {
    const grantId = await addGrant(recipient, await addEntitlement("mail-extend-revoked"), 10);
    const extension = await extend(recipient, grantId);
    const itemId = extension.items[0]?.id ?? 0;
    await tdb.ownerDb
      .updateTable("access_grant")
      .set({ status: "revoking", revoke_reason: "manual" })
      .where("id", "=", String(grantId))
      .execute();

    await expect(decideExtension(itemId)).rejects.toMatchObject({ code: "conflict" });

    expect(await received("extension.cancelled_grant_revoked")).toEqual([
      [`extension.cancelled_grant_revoked:${itemId}`, address("mail.recipient")],
    ]);
  }, 60_000);

  it("tells the author, not the recipient, that a retired access cancelled their items", async () => {
    const entitlementId = await addEntitlement("mail-retired");
    const forOther = await requestFor(recipient, [entitlementId]);
    const extension = await extend(author, await addGrant(author, entitlementId, 10));
    const { revision } = await tdb.ownerDb
      .selectFrom("entitlement")
      .select("revision")
      .where("id", "=", String(entitlementId))
      .executeTakeFirstOrThrow();

    await retireEntitlement(
      tdb.appDb,
      admin,
      entitlementId,
      { revision },
      { clock, config, schemas: {}, outbox, notify },
    );

    expect(await received("item.cancelled_retired")).toEqual([
      [`item.cancelled_retired:${forOther.items[0]?.id}`, address("mail.author")],
    ]);
    expect(await received("extension.cancelled_retired")).toEqual([
      [`extension.cancelled_retired:${extension.items[0]?.id}`, address("mail.author")],
    ]);
  }, 60_000);

  it("asks the admins at the second step once the owner has approved the first", async () => {
    await setStandardMode("owner_then_admin");
    try {
      const request = await requestFor(recipient, [await addEntitlement("mail-two-steps")]);
      const itemId = request.items[0]?.id ?? 0;
      await decideRequestItemWithExtension(
        tdb.appDb,
        owner,
        itemId,
        { decision: "approved" },
        { clock, outbox, notify },
        notify,
      );

      expect(await received("request.awaiting_approval")).toEqual([
        [`request.awaiting_approval:${itemId}:1`, address("mail.owner")],
        [`request.awaiting_approval:${itemId}:2`, address("mail.admin")],
        [`request.awaiting_approval:${itemId}:2`, address("mail.admin2")],
      ]);
    } finally {
      await setStandardMode("owner_or_admin");
    }
  }, 60_000);

  it("asks the approvers of each onboarding item, never its author", async () => {
    const privileged = await addEntitlement("mail-onboarding-priv", "privileged");
    const standard = await addEntitlement("mail-onboarding-std");
    const onboarding = await createOnboarding(
      tdb.appDb,
      admin,
      {
        login: "mail.newcomer",
        fullName: "Mail Newcomer",
        email: "mail.newcomer@example.com",
        kind: "employee",
        justification: "New backend developer",
        items: [{ entitlementId: privileged }, { entitlementId: standard, perpetual: true }],
      },
      { config, clock, notify },
    );
    const itemOf = (entitlementId: number) =>
      onboarding.items.find((item) => item.entitlement.id === entitlementId)?.id;

    expect(await received("request.awaiting_approval")).toEqual([
      [`request.awaiting_approval:${itemOf(privileged)}:1`, address("mail.admin2")],
      [`request.awaiting_approval:${itemOf(standard)}:1`, address("mail.admin2")],
      [`request.awaiting_approval:${itemOf(standard)}:1`, address("mail.owner")],
    ]);
  }, 60_000);

  // Last: it moves the clock past the auto-cancel period.
  it("tells the author that a request without decisions was cancelled automatically", async () => {
    const request = await requestFor(recipient, [await addEntitlement("mail-auto-cancel")]);
    clock.advanceBy(15 * DAY_MS);

    await autoCancelRequests(tdb.appDb, { clock, notify });

    const cancelled = await received("request.auto_cancelled");
    expect(cancelled.filter(([key]) => key === `request.auto_cancelled:${request.id}`)).toEqual([
      [`request.auto_cancelled:${request.id}`, address("mail.author")],
    ]);
  }, 60_000);
});
