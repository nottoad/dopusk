import type { AppConfig } from "@dopusk/config";
import { plainNotificationAddress, TaskError } from "@dopusk/core";
import { type Locale, translate } from "@dopusk/i18n";
import { escapeHtml } from "./email";
import { type CreateSmtpSenderOptions, createSmtpSender, type SmtpSenderConfig } from "./smtp";

const PROTOCOL_NAMES = {
  wg: "WireGuard",
  awg: "AmneziaWG",
  ovpn: "OpenVPN",
} as const;

export interface VpnProfileEmail {
  readonly to: string;
  readonly locale: Locale;
  readonly protocol: keyof typeof PROTOCOL_NAMES;
  readonly profile: string;
  readonly qrPng?: Buffer;
  readonly messageId: string;
}

export function createSecretEmailSender(
  config: SmtpSenderConfig & { readonly env: AppConfig["env"] },
  options: CreateSmtpSenderOptions = {},
) {
  const sender = createSmtpSender(config, options);

  return {
    sendVpnProfile: async (message: VpnProfileEmail, signal: AbortSignal): Promise<void> => {
      if (config.env === "production" && config.smtp.security === "none") {
        throw new TaskError(
          "permanent",
          "VPN profile delivery requires SMTP with TLS or STARTTLS",
          {
            code: "smtp_insecure",
          },
        );
      }

      const { to, locale, protocol, profile, qrPng, messageId } = message;
      const address = plainNotificationAddress(to);
      if (address === undefined) {
        throw new TaskError("permanent", "VPN profile recipient is unavailable", {
          code: "recipient_unavailable",
        });
      }

      const params = { protocol: PROTOCOL_NAMES[protocol] };
      const subject = translate(locale, "email.vpnProfile.subject", params);
      const body = translate(locale, "email.vpnProfile.body", params);
      const keepPrivate = translate(locale, "email.vpnProfile.keepPrivate");
      const qr = qrPng && protocol !== "ovpn" ? qrPng : undefined;
      const qrCid = "vpn-profile-qr";

      await sender.send(
        {
          to: { address },
          subject,
          text: `${body}\n\n${keepPrivate}\n`,
          html:
            `<!doctype html><html lang="${locale}"><head><meta charset="utf-8">` +
            `<title>${escapeHtml(subject)}</title></head>` +
            `<body><p>${escapeHtml(body)}</p><p>${escapeHtml(keepPrivate)}</p>` +
            (qr ? `<p><img src="cid:${qrCid}" alt="${params.protocol} QR"></p>` : "") +
            "</body></html>",
          messageId,
          headers: {
            "Auto-Submitted": "auto-generated",
            "X-Auto-Response-Suppress": "All",
          },
          attachments: [
            {
              filename: protocol === "ovpn" ? "vpn.ovpn" : "vpn.conf",
              content: Buffer.from(profile, "utf8"),
              contentType: "application/octet-stream",
            },
            ...(qr
              ? [{ filename: "vpn.png", content: qr, contentType: "image/png", cid: qrCid }]
              : []),
          ],
        },
        signal,
      );
    },
  };
}
