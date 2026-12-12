import { expect, it } from "bun:test";
import { createTestDatabase } from "@dopusk/testing";
import { createSecretEmailSender } from "../src/index";
import { parseMail, startFakeSmtp } from "../testing/index";

const TO = "person@example.com";
const FROM = "noreply@example.com";
const MESSAGE_ID = "<profile-1@example.com>";
const PROFILE =
  "[Interface]\nPrivateKey = fixture-client-key\n\n[Peer]\nPresharedKey = fixture-psk\n";
it("keeps VPN secrets out of the email body and preserves notification rows", async () => {
  const db = await createTestDatabase();
  const smtp = await startFakeSmtp();
  try {
    await db.ownerDb
      .insertInto("notification")
      .values({ event: "grant.active", channel: "email", dedupe_key: "fixture-email" })
      .execute();
    const before = await db.ownerDb.selectFrom("notification").selectAll().execute();
    const sender = createSecretEmailSender({
      env: "test",
      from: FROM,
      smtp: { host: "127.0.0.1", port: smtp.port, security: "none" },
    });

    await sender.sendVpnProfile(
      { to: TO, locale: "en", protocol: "wg", profile: PROFILE, messageId: MESSAGE_ID },
      new AbortController().signal,
    );

    expect(smtp.mails).toHaveLength(1);
    const mail = parseMail(smtp.mails[0]?.data ?? "");
    const body = mail.parts.filter((part) => part.contentType.startsWith("text/"));
    expect(body.length).toBeGreaterThan(0);
    for (const part of body) {
      expect(part.text).not.toContain("fixture-client-key");
      expect(part.text).not.toContain("fixture-psk");
    }
    expect(await db.ownerDb.selectFrom("notification").selectAll().execute()).toEqual(before);
  } finally {
    await smtp.stop();
    await db.stop();
  }
}, 120_000);

it("rejects insecure production SMTP before opening a connection", async () => {
  const smtp = await startFakeSmtp();
  try {
    const sender = createSecretEmailSender({
      env: "production",
      from: FROM,
      smtp: { host: "127.0.0.1", port: smtp.port, security: "none" },
    });

    await expect(
      sender.sendVpnProfile(
        { to: TO, locale: "en", protocol: "wg", profile: PROFILE, messageId: MESSAGE_ID },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ name: "TaskError", kind: "permanent", code: "smtp_insecure" });
    expect(smtp.connections).toBe(0);
    expect(smtp.mails).toHaveLength(0);
  } finally {
    await smtp.stop();
  }
});
