import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import {
  createOutboxRegistry,
  createWorkerRunner,
  enqueueOutboxTask,
  TaskError,
  type WorkerLogger,
} from "@dopusk/core";
import { createApiBoss, createWorkerBoss, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import type { Locale } from "@dopusk/i18n";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { sql } from "kysely";
import { createNotifyOutboxHandler, type NotifyMetricLabels } from "../src/index";
import { type FakeSmtp, parseMail, type ReceivedMail, startFakeSmtp } from "../testing/index";

type NotifyHandler = ReturnType<typeof createNotifyOutboxHandler>;
type NotifyTask = Parameters<NotifyHandler["execute"]>[0];

const SMTP_USER = "mailer";
const SMTP_PASSWORD = "smtp-pass-7f3a9c";
const FROM_ADDRESS = "noreply@example.com";

interface ConfigOptions {
  readonly port: number;
  readonly enabled?: boolean;
  readonly user?: string;
  readonly password?: string;
}

function makeConfig(options: ConfigOptions): AppConfig {
  const smtpUser = options.user !== undefined ? `\n      user: ${options.user}` : "";
  return loadConfig(
    {
      DOPUSK_DATABASE_URL: "postgres://unused.example.com/db",
      ...(options.password !== undefined ? { DOPUSK_SMTP_PASSWORD: options.password } : {}),
    },
    {
      profile: "worker",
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
notify:
  channels:
    - name: ops
      adapter: none
  routes:
    "*": ops
  email:
    enabled: ${options.enabled ?? true}
    from: "dopusk <${FROM_ADDRESS}>"
    smtp:
      host: 127.0.0.1
      port: ${options.port}
      security: none${smtpUser}
`,
    },
  );
}

function makeTask(notificationId: string): NotifyTask {
  return {
    id: "1",
    operation: "notify",
    grantId: null,
    personId: null,
    systemId: null,
    entitlementId: null,
    notificationId,
    driftEventId: null,
    payload: {},
    idempotencyKey: `notify:${notificationId}`,
    status: "queued",
    attempts: 0,
    lastError: null,
    result: null,
    requestedBy: null,
    createdAt: new Date("2026-11-27T12:40:05.000Z"),
    finishedAt: null,
  };
}

const RU_BODY = "Получатель: Elena Sokolova, срок: бессрочно. Проверьте в\u00a0«Моих доступах».";
const EN_BODY = "Recipient: Elena Sokolova, duration: no expiry. Check it in My access.";
const ZH_BODY = "接收人：Elena Sokolova，有效期：长期有效。";
const JA_BODY = "対象者：Elena Sokolova、期間：無期限。";

const GRANT_PAYLOAD = {
  resource: "Grafana Editor",
  recipientName: "Elena Sokolova",
  expiresAt: null,
};

describe("@dopusk/notify email delivery over SMTP", () => {
  let tdb: TestDatabase;
  let smtp: FakeSmtp | undefined;
  let seq = 0;
  const clock = new ManualClock("2026-11-27T12:40:05.000Z");
  const signal = new AbortController().signal;

  // Each email is about an access its recipient holds, so the recipient may see it.
  let entitlementId: string;
  const grantOf = new Map<string, string>();

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
    const system = await tdb.ownerDb
      .insertInto("target_system")
      .values({ code: "mail-sys", name: "Mail System", connector_type: "keycloak", mark: 1 })
      .returning("id")
      .executeTakeFirstOrThrow();
    entitlementId = (
      await tdb.ownerDb
        .insertInto("entitlement")
        .values({
          system_id: system.id,
          code: "grafana-editor",
          name: "Grafana Editor",
          external_ref: JSON.stringify({ object: "/grafana-editor" }),
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
  }, 120_000);

  afterAll(async () => {
    await tdb?.stop();
  }, 60_000);

  afterEach(async () => {
    await smtp?.stop();
    smtp = undefined;
    await tdb.ownerDb.deleteFrom("setting").where("key", "=", "defaultLanguage").execute();
  });

  async function addPerson(
    input: {
      email?: string | null;
      status?: "pending" | "active" | "disabled";
      locale?: Locale;
      name?: string;
    } = {},
  ): Promise<string> {
    seq += 1;
    const status = input.status ?? "active";
    const email = input.email === undefined ? `person${seq}@example.com` : input.email;
    const person = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: `person${seq}`,
        full_name: input.name ?? `Person ${seq}`,
        email,
        status,
        disabled_at: status === "disabled" ? new Date("2026-11-01T00:00:00.000Z") : null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    if (input.locale !== undefined) {
      await tdb.ownerDb
        .insertInto("auth_user")
        .values({
          id: `user-${seq}`,
          name: `Person ${seq}`,
          email: `login${seq}@example.com`,
          person_id: person.id,
          locale: input.locale,
        })
        .execute();
    }
    return String(person.id);
  }

  async function heldGrant(personId: string): Promise<string> {
    const known = grantOf.get(personId);
    if (known !== undefined) return known;
    const grant = await tdb.ownerDb
      .insertInto("access_grant")
      .values({
        person_id: personId,
        entitlement_id: entitlementId,
        origin: "import",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    grantOf.set(personId, grant.id);
    return grant.id;
  }

  // The row names the mailbox the person had when the event was written.
  async function addNotification(
    recipientId: string,
    payload: Record<string, string | null> = GRANT_PAYLOAD,
  ): Promise<string> {
    seq += 1;
    const grantId = await heldGrant(recipientId);
    const { email } = await tdb.ownerDb
      .selectFrom("person")
      .select("email")
      .where("id", "=", recipientId)
      .executeTakeFirstOrThrow();
    const address = (email ?? `person${seq}@example.com`).toLowerCase();
    const row = await tdb.ownerDb
      .insertInto("notification")
      .values({
        event: "grant.active",
        recipient_id: recipientId,
        channel: "email",
        dedupe_key: `grant.active:email:${seq}`,
        payload: { ...payload, grantId, mailbox: { address, personIds: [recipientId] } },
        status: "pending",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return String(row.id);
  }

  async function statusOf(id: string): Promise<string> {
    const row = await tdb.ownerDb
      .selectFrom("notification")
      .select("status")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    return row.status;
  }

  function runHandler(config: AppConfig) {
    const sent: NotifyMetricLabels[] = [];
    const failed: NotifyMetricLabels[] = [];
    const logs: unknown[] = [];
    const handler = createNotifyOutboxHandler({
      config,
      logger: {
        info: (message, details) => logs.push({ message, details }),
        error: (message, details) => logs.push({ message, details }),
      },
      metrics: { onSent: (labels) => sent.push(labels), onFailed: (labels) => failed.push(labels) },
    });
    const ctx = {
      db: tdb.appDb,
      clock,
      signal,
      attempt: 1,
      retryCount: 0,
      retryLimit: 10,
    };
    return {
      sent,
      failed,
      logs,
      execute: (notificationId: string, attemptSignal = signal) =>
        handler.execute(makeTask(notificationId), { ...ctx, signal: attemptSignal }),
      fail: (notificationId: string, error: TaskError) =>
        tdb.appDb.transaction().execute(
          (trx) =>
            handler.onFailure?.(
              trx,
              makeTask(notificationId),
              {
                kind: error.kind,
                message: error.message,
                ...(error.code ? { code: error.code } : {}),
              },
              { clock },
            ) ?? Promise.resolve(),
        ),
    };
  }

  async function taskError(promise: Promise<unknown>): Promise<TaskError> {
    try {
      await promise;
    } catch (error) {
      if (error instanceof TaskError) return error;
      throw error;
    }
    throw new Error("Expected the handler to fail with a TaskError");
  }

  function onlyMail(server: FakeSmtp): ReceivedMail {
    expect(server.mails).toHaveLength(1);
    const mail = server.mails[0];
    if (!mail) throw new Error("No mail received");
    return mail;
  }

  it("delivers one message with text and HTML parts in the recipient's language", async () => {
    smtp = await startFakeSmtp();
    const config = makeConfig({ port: smtp.port });
    const run = runHandler(config);
    const ru = await addPerson({
      locale: "ru",
      email: "elena@example.com",
      name: "Elena Sokolova",
    });
    const en = await addPerson({ locale: "en", email: "oleg@example.com" });
    const ruId = await addNotification(ru);
    const enId = await addNotification(en);

    expect(await run.execute(ruId)).toEqual({ status: "sent", channel: "email", adapter: "smtp" });
    await run.execute(enId);

    expect(smtp.mails).toHaveLength(2);
    const [ruMail, enMail] = smtp.mails.map((mail) => parseMail(mail.data));
    expect(smtp.mails[0]?.recipients).toEqual(["<elena@example.com>"]);
    expect(smtp.mails[0]?.from).toBe(`<${FROM_ADDRESS}>`);

    expect(ruMail?.contentType).toBe("multipart/alternative");
    expect(ruMail?.parts.map((part) => part.contentType)).toEqual(["text/plain", "text/html"]);
    expect(ruMail?.subject).toBe("Доступ выдан: Grafana Editor");
    expect(ruMail?.parts[0]?.text).toContain("Доступ выдан: Grafana Editor");
    expect(ruMail?.parts[0]?.text).toContain("Открыть мои доступы: https://dopusk.example.com/");
    expect(ruMail?.parts[1]?.text).toContain('<html lang="ru">');
    expect(ruMail?.parts[0]?.text).toContain(RU_BODY);
    expect(ruMail?.parts[0]?.text).not.toContain("Recipient:");
    expect(ruMail?.parts[1]?.text).toContain("Получатель: Elena Sokolova, срок: бессрочно.");

    expect(enMail?.subject).toBe("Access granted: Grafana Editor");
    expect(enMail?.parts[0]?.text).toContain("Open My access: https://dopusk.example.com/");
    expect(enMail?.parts[1]?.text).toContain('<html lang="en">');
    expect(enMail?.parts[0]?.text).toContain(EN_BODY);
    expect(enMail?.parts[0]?.text).not.toContain("Получатель:");
    expect(enMail?.parts[1]?.text).toContain("Recipient: Elena Sokolova, duration: no expiry.");

    expect(ruMail?.headers["auto-submitted"]).toBe("auto-generated");
    expect(ruMail?.headers["x-auto-response-suppress"]).toBe("All");
    expect(ruMail?.headers["message-id"]).toBe(`<notification.${ruId}@example.com>`);
    expect(await statusOf(ruId)).toBe("sent");
    expect(run.sent).toEqual([
      { event: "grant.active", channel: "email", adapter: "smtp" },
      { event: "grant.active", channel: "email", adapter: "smtp" },
    ]);

    expect(await run.execute(ruId)).toEqual({ status: "already_sent", channel: "email" });
    expect(smtp.mails).toHaveLength(2);
  });

  it("falls back to the default language for a person without a user", async () => {
    smtp = await startFakeSmtp();
    const run = runHandler(makeConfig({ port: smtp.port }));
    const person = await addPerson();

    await run.execute(await addNotification(person));
    const enMail = parseMail(onlyMail(smtp).data);
    expect(enMail.subject).toBe("Access granted: Grafana Editor");
    expect(enMail.parts[0]?.text).toContain(EN_BODY);
    expect(enMail.parts[0]?.text).not.toContain("Получатель:");

    await tdb.ownerDb
      .insertInto("setting")
      .values({ key: "defaultLanguage", value: JSON.stringify("ru") })
      .execute();
    await run.execute(await addNotification(person));
    expect(smtp.mails).toHaveLength(2);
    const ruMail = parseMail(smtp.mails[1]?.data ?? "");
    expect(ruMail.subject).toBe("Доступ выдан: Grafana Editor");
    expect(ruMail.parts[0]?.text).toContain(RU_BODY);

    await tdb.ownerDb
      .updateTable("setting")
      .set({ value: JSON.stringify("zh") })
      .where("key", "=", "defaultLanguage")
      .execute();
    await run.execute(await addNotification(person));
    expect(smtp.mails).toHaveLength(3);
    const zhMail = parseMail(smtp.mails[2]?.data ?? "");
    expect(zhMail.subject).toBe("已授予权限：Grafana Editor");
    expect(zhMail.parts[0]?.text).toContain(ZH_BODY);
    expect(zhMail.parts[1]?.text).toContain('<html lang="zh">');
  });

  it("delivers in Chinese and Japanese with the language of the profile in the HTML root", async () => {
    smtp = await startFakeSmtp();
    const run = runHandler(makeConfig({ port: smtp.port }));
    const zh = await addPerson({ locale: "zh", email: "ming@example.com" });
    const ja = await addPerson({ locale: "ja", email: "sakura@example.com" });

    expect(await run.execute(await addNotification(zh))).toEqual({
      status: "sent",
      channel: "email",
      adapter: "smtp",
    });
    await run.execute(await addNotification(ja));

    const [zhMail, jaMail] = smtp.mails.map((mail) => parseMail(mail.data));
    expect(zhMail?.subject).toBe("已授予权限：Grafana Editor");
    expect(zhMail?.parts[0]?.text).toContain(ZH_BODY);
    expect(zhMail?.parts[0]?.text).not.toContain("Recipient:");
    expect(zhMail?.parts[1]?.text).toContain(ZH_BODY);
    expect(zhMail?.parts[1]?.text).toContain('<html lang="zh">');
    expect(jaMail?.subject).toBe("アクセスを付与しました：Grafana Editor");
    expect(jaMail?.parts[0]?.text).toContain(JA_BODY);
    expect(jaMail?.parts[0]?.text).not.toContain("Recipient:");
    expect(jaMail?.parts[1]?.text).toContain(JA_BODY);
    expect(jaMail?.parts[1]?.text).toContain('<html lang="ja">');
  });

  it("escapes every slot in the HTML and keeps the subject on one line", async () => {
    smtp = await startFakeSmtp();
    const run = runHandler(makeConfig({ port: smtp.port }));
    const person = await addPerson({ locale: "en" });
    const hostile = 'Editor <script>alert("x")</script> & co\r\nBcc: victim@example.org';

    await run.execute(
      await addNotification(person, {
        ...GRANT_PAYLOAD,
        resource: hostile,
        recipientName: "<b>E</b>",
      }),
    );

    const mail = onlyMail(smtp);
    expect(mail.recipients).toHaveLength(1);
    const parsed = parseMail(mail.data);
    expect(parsed.headers.bcc).toBeUndefined();
    expect(parsed.subject).not.toMatch(/[\r\n]/);
    const html = parsed.parts.find((part) => part.contentType === "text/html")?.text ?? "";
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<b>E</b>");
    expect(html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; co");
    expect(html).toContain("&lt;b&gt;E&lt;/b&gt;");
    expect(html).not.toMatch(
      /<(img|link|style|script|iframe|object|embed|video|audio)\b|src=|url\(/i,
    );
    expect([...html.matchAll(/href="([^"]*)"/g)].map((match) => match[1])).toEqual([
      "https://dopusk.example.com/access",
    ]);
  });

  it("authenticates with the password from the environment", async () => {
    smtp = await startFakeSmtp({ auth: { user: SMTP_USER, password: SMTP_PASSWORD } });
    const run = runHandler(
      makeConfig({ port: smtp.port, user: SMTP_USER, password: SMTP_PASSWORD }),
    );

    await run.execute(await addNotification(await addPerson({ locale: "en" })));

    const mail = onlyMail(smtp);
    expect(mail.authUser).toBe(SMTP_USER);
    expect(mail.authPassword).toBe(SMTP_PASSWORD);
  });

  it("does not open a connection when the person cannot receive mail", async () => {
    smtp = await startFakeSmtp();
    const run = runHandler(makeConfig({ port: smtp.port }));
    const recipients = [
      await addPerson({ email: null }),
      await addPerson({ status: "pending" }),
      await addPerson({ status: "disabled" }),
      await addPerson({ email: "not an address" }),
    ];

    for (const recipient of recipients) {
      const failure = await taskError(run.execute(await addNotification(recipient)));
      expect(failure.kind).toBe("permanent");
      expect(failure.code).toBe("recipient_unavailable");
    }
    // The person moved to another address while the email waited: the old mailbox gets nothing.
    const moved = await addPerson({ locale: "en" });
    const movedId = await addNotification(moved);
    await tdb.ownerDb
      .updateTable("person")
      .set({ email: "moved@example.com" })
      .where("id", "=", moved)
      .execute();
    expect(await taskError(run.execute(movedId))).toMatchObject({ code: "recipient_unavailable" });
    expect(smtp.connections).toBe(0);
  });

  it("classifies SMTP failures by the reply code and reports only the class and the code", async () => {
    let caseNo = 0;
    const cases: ReadonlyArray<{
      name: string;
      server: Parameters<typeof startFakeSmtp>[0];
      password?: string;
      kind: "retryable" | "permanent";
      code: string;
      replyCode: number;
    }> = [
      {
        name: "4xx",
        server: { rcptReply: (rcpt) => `451 4.3.0 try later for ${rcpt}` },
        kind: "retryable",
        code: "smtp_unavailable",
        replyCode: 451,
      },
      {
        name: "5xx",
        server: { rcptReply: (rcpt) => `550 5.1.1 no such user ${rcpt}` },
        kind: "permanent",
        code: "smtp_rejected",
        replyCode: 550,
      },
      {
        name: "authentication",
        server: { auth: { user: SMTP_USER, password: "another-secret-1b2c" } },
        password: SMTP_PASSWORD,
        kind: "permanent",
        code: "smtp_auth_failed",
        replyCode: 535,
      },
      {
        name: "temporary authentication failure",
        server: {
          auth: { user: SMTP_USER, password: SMTP_PASSWORD },
          authReply: () => "454 4.7.0 Temporary authentication failure",
        },
        password: SMTP_PASSWORD,
        kind: "retryable",
        code: "smtp_unavailable",
        replyCode: 454,
      },
    ];

    for (const failureCase of cases) {
      smtp = await startFakeSmtp(failureCase.server);
      const run = runHandler(
        makeConfig({
          port: smtp.port,
          ...(failureCase.password !== undefined
            ? { user: SMTP_USER, password: failureCase.password }
            : {}),
        }),
      );
      caseNo += 1;
      const address = `case${caseNo}.reader@example.com`;
      const person = await addPerson({ email: address });
      const failure = await taskError(run.execute(await addNotification(person)));

      expect([failureCase.name, failure.kind, failure.code, failure.message]).toEqual([
        failureCase.name,
        failureCase.kind,
        failureCase.code,
        `SMTP delivery failed: ${failureCase.code} ${failureCase.replyCode}`,
      ]);
      expect(failure.message).not.toContain(address);
      expect(smtp.mails).toHaveLength(0);
      await smtp.stop();
    }
  });

  it("keeps a reply that echoes the credentials out of the error, the task record and the log", async () => {
    smtp = await startFakeSmtp({
      auth: { user: SMTP_USER, password: SMTP_PASSWORD },
      authReply: (command) => `535 5.7.8 Authentication failed for ${command}`,
    });
    const config = makeConfig({ port: smtp.port, user: SMTP_USER, password: SMTP_PASSWORD });
    const logs: unknown[] = [];
    const logger: WorkerLogger = {
      info: (message, details) => logs.push({ message, details }),
      error: (message, details) => logs.push({ message, details }),
    };
    const registry = createOutboxRegistry().register(
      "notify",
      createNotifyOutboxHandler({ config, logger }),
    );
    const apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();
    const runner = createWorkerRunner({
      db: tdb.appDb,
      boss: createWorkerBoss(tdb.appUrl),
      clock,
      registry,
      logger,
      pollingIntervalSeconds: 0.5,
    });
    await runner.start();

    try {
      const id = await addNotification(await addPerson({ locale: "en" }));
      const task = await tdb.appDb
        .transaction()
        .execute((trx) =>
          enqueueOutboxTask(trx, apiBoss, { operation: "notify", notificationId: id }),
        );

      const deadline = Date.now() + 20_000;
      while ((await statusOf(id)) !== "failed") {
        if (Date.now() > deadline) throw new Error("The notify task did not fail in time");
        await Bun.sleep(100);
      }

      const record = await tdb.ownerDb
        .selectFrom("outbox_task")
        .select(["status", "last_error", "result"])
        .where("id", "=", task.id)
        .executeTakeFirstOrThrow();
      const jobs = await sql<{ output: unknown }>`
        SELECT output FROM pgboss.job WHERE name = 'notify' AND data->>'taskId' = ${task.id}
      `.execute(tdb.ownerDb);

      expect(record).toEqual({
        status: "failed",
        last_error: "SMTP delivery failed: smtp_auth_failed 535",
        result: { kind: "permanent", code: "smtp_auth_failed" },
      });
      const stored = JSON.stringify({ record, jobs: jobs.rows, logs });
      expect(stored).toContain("smtp_auth_failed 535");
      const plain = Buffer.from(`\0${SMTP_USER}\0${SMTP_PASSWORD}`).toString("base64");
      for (const leak of [
        SMTP_USER,
        SMTP_PASSWORD,
        plain,
        Buffer.from(SMTP_USER).toString("base64"),
        Buffer.from(SMTP_PASSWORD).toString("base64"),
        "AUTH",
      ]) {
        expect(stored).not.toContain(leak);
      }
    } finally {
      await runner.stop();
      await apiBoss.stop();
    }
  }, 60_000);

  it("does not start a send for an attempt that is already cancelled", async () => {
    smtp = await startFakeSmtp();
    const run = runHandler(makeConfig({ port: smtp.port }));
    const id = await addNotification(await addPerson({ locale: "en" }));

    const failure = await taskError(run.execute(id, AbortSignal.abort()));
    expect(failure.kind).toBe("retryable");
    expect(await statusOf(id)).toBe("pending");

    await run.execute(id);
    expect(smtp.mails).toHaveLength(1);
    expect(smtp.connections).toBe(1);
  });

  it("retries an unreachable server and marks the row failed with a log and a metric when retries end", async () => {
    smtp = await startFakeSmtp();
    const closedPort = smtp.port;
    await smtp.stop();
    smtp = undefined;

    const run = runHandler(makeConfig({ port: closedPort }));
    const address = "retry@example.com";
    const person = await addPerson({ email: address, locale: "en" });
    const id = await addNotification(person);

    const failure = await taskError(run.execute(id));
    expect(failure.kind).toBe("retryable");
    expect(failure.code).toBe("smtp_unavailable");
    expect(await statusOf(id)).toBe("pending");

    await run.fail(id, failure);

    expect(await statusOf(id)).toBe("failed");
    expect(run.failed).toEqual([{ event: "grant.active", channel: "email", adapter: "smtp" }]);
    const logged = JSON.stringify(run.logs);
    expect(logged).toContain("Notification delivery failed");
    expect(logged).toContain(`"personId":"${person}"`);
    expect(logged).not.toContain(address);
  });

  it("does nothing with email rows while email is disabled", async () => {
    smtp = await startFakeSmtp();
    const run = runHandler(makeConfig({ port: smtp.port, enabled: false }));
    const id = await addNotification(await addPerson({ locale: "en" }));

    const failure = await taskError(run.execute(id));
    expect(failure.kind).toBe("permanent");
    expect(failure.code).toBe("channel_not_configured");
    expect(smtp.connections).toBe(0);
  });
});
