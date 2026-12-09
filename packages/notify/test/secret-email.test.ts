import { expect, it } from "bun:test";
import { translate } from "@dopusk/i18n";
import { createTestDatabase } from "@dopusk/testing";
import { createSecretEmailSender } from "../src/index";
import { parseMail, startFakeSmtp } from "../testing/index";

const TO = "person@example.com";
const FROM = "noreply@example.com";
const MESSAGE_ID = "<profile-1@example.com>";
const PROFILE =
  "[Interface]\nPrivateKey = fixture-client-key\n\n[Peer]\nPresharedKey = fixture-psk\n";
const QR_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR1sAAAAASUVORK5CYII=",
  "base64",
);

it("sends the profile and tunnel QR as MIME attachments and preserves notification rows", async () => {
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

    const cases = [
      { locale: "en", protocol: "wg", name: "WireGuard", filename: "vpn.conf", profile: PROFILE },
      { locale: "ru", protocol: "awg", name: "AmneziaWG", filename: "vpn.conf", profile: PROFILE },
      { locale: "zh", protocol: "wg", name: "WireGuard", filename: "vpn.conf", profile: PROFILE },
      { locale: "ja", protocol: "awg", name: "AmneziaWG", filename: "vpn.conf", profile: PROFILE },
      {
        locale: "ru",
        protocol: "ovpn",
        name: "OpenVPN",
        filename: "vpn.ovpn",
        profile: "client\n<key>\nfixture-client-key\n</key>\n",
      },
    ] as const;
    for (const { locale, protocol, name, filename, profile } of cases) {
      await sender.sendVpnProfile(
        { to: TO, locale, protocol, profile, qrPng: QR_PNG, messageId: MESSAGE_ID },
        new AbortController().signal,
      );

      const received = smtp.mails.at(-1);
      expect(received?.recipients).toEqual([`<${TO}>`]);
      const data = received?.data ?? "";
      const mail = parseMail(data);
      const plain = mail.parts.find((part) => part.contentType === "text/plain")?.text;
      const html = mail.parts.find((part) => part.contentType === "text/html")?.text;
      expect(mail.headers["message-id"]).toBe(MESSAGE_ID);
      expect(mail.subject).toBe(translate(locale, "email.vpnProfile.subject", { protocol: name }));
      expect(plain).toContain(translate(locale, "email.vpnProfile.body", { protocol: name }));
      expect(html).toContain(`<html lang="${locale}">`);
      expect(plain).not.toContain("fixture-client-key");
      expect(html).not.toContain("fixture-client-key");
      expect(plain).not.toContain("fixture-psk");
      expect(html).not.toContain("fixture-psk");
      expect(data).toContain(`Content-Disposition: attachment; filename=${filename}`);
      expect(mail.parts.find((part) => part.contentType === "application/octet-stream")?.text).toBe(
        profile,
      );
      const tunnel = protocol !== "ovpn";
      expect(html?.includes('src="cid:vpn-profile-qr"')).toBe(tunnel);
      expect(data.includes("Content-ID: <vpn-profile-qr>")).toBe(tunnel);
      expect(mail.parts.some((part) => part.contentType === "image/png")).toBe(tunnel);
      expect(data.replaceAll("\r\n", "").includes(QR_PNG.toString("base64"))).toBe(tunnel);
    }

    expect(smtp.mails).toHaveLength(cases.length);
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
