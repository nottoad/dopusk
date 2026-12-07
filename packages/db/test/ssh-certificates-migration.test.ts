import { afterAll, beforeAll, expect, it } from "bun:test";
import { createTestDatabase, type TestDatabase } from "@dopusk/testing";
import { grantAppRolePrivileges } from "../src/index";
import { down, up } from "../src/migrations/017_ssh_certificates";

let tdb: TestDatabase;

beforeAll(async () => {
  tdb = await createTestDatabase();
}, 120_000);

afterAll(async () => {
  await tdb?.stop();
}, 60_000);

it("keeps SSH records append-only, checks the task subject and principals, and rolls back 017", async () => {
  const { appDb, ownerDb } = tdb;
  const { id: personId } = await appDb
    .insertInto("person")
    .values({
      login: "certificate-holder",
      full_name: "Certificate holder",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const { id: systemId } = await appDb
    .insertInto("target_system")
    .values({
      code: "ssh-test",
      name: "SSH test",
      connector_type: "ssh-ca",
      mark: 0,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const insertTask = () =>
    appDb
      .insertInto("outbox_task")
      .values({
        operation: "issue_ssh_certificate",
        person_id: personId,
        system_id: systemId,
        idempotency_key: "ssh-test",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

  await expect(
    appDb
      .insertInto("outbox_task")
      .values({
        operation: "issue_ssh_certificate",
        system_id: systemId,
        idempotency_key: "ssh-test-missing-holder",
      })
      .execute(),
  ).rejects.toMatchObject({ constraint: "outbox_task_check" });
  const { id: taskId } = await insertTask();
  const { rows } = await tdb.appPool.query<{ serial: string }>(
    "SELECT nextval('ssh_certificate_serial_seq') AS serial",
  );
  const row = rows[0];
  if (!row) throw new Error("SSH serial not allocated");
  const { serial } = row;
  const certificate = {
    serial,
    person_id: personId,
    system_id: systemId,
    task_id: taskId,
    ca_fingerprint: "test-ca",
    key_type: "ssh-ed25519",
    key_fingerprint: "test-key",
    public_key: "public fixture",
    key_id: `dopusk:certificate-holder:${serial}`,
    certificate: "certificate fixture",
    issued_at: "2026-06-01T12:00:00Z",
    valid_after: "2026-06-01T11:55:00Z",
    valid_before: "2026-06-01T12:05:00Z",
  };
  await expect(
    appDb
      .insertInto("ssh_certificate")
      .values({ ...certificate, principals: [] })
      .execute(),
  ).rejects.toMatchObject({ code: "23514" });
  await appDb
    .insertInto("ssh_certificate")
    .values({ ...certificate, principals: ["lab.deploy"] })
    .execute();
  await grantAppRolePrivileges(ownerDb);
  await expect(
    appDb
      .updateTable("ssh_certificate")
      .set({ certificate: "modified" })
      .where("serial", "=", serial)
      .execute(),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    appDb.deleteFrom("ssh_certificate_grant").where("serial", "=", serial).execute(),
  ).rejects.toMatchObject({ code: "42501" });

  await ownerDb.transaction().execute((trx) => down(trx));
  try {
    await expect(insertTask()).rejects.toMatchObject({ code: "23514" });
    expect(
      await appDb
        .selectFrom("outbox_task")
        .select("id")
        .where("id", "=", taskId)
        .executeTakeFirst(),
    ).toBeUndefined();
  } finally {
    await ownerDb.transaction().execute((trx) => up(trx));
  }
  expect((await insertTask()).id).not.toBe(taskId);
});
