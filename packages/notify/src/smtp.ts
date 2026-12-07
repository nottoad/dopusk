import { type Mailbox, parseMailbox, type SmtpSecurity } from "@dopusk/config";
import { TaskError } from "@dopusk/core";
import nodemailer, { type Transporter } from "nodemailer";

export interface EmailAttachment {
  readonly filename: string;
  readonly content: Buffer;
  readonly contentType: string;
  readonly cid?: string;
}

interface EmailMessage {
  readonly to: Mailbox;
  readonly subject: string;
  readonly text: string;
  readonly html: string;
  readonly messageId: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly attachments?: readonly EmailAttachment[];
}

export interface EmailSender {
  send: (message: EmailMessage, signal: AbortSignal) => Promise<void>;
}

export interface SmtpSenderConfig {
  readonly from: string;
  readonly smtp: {
    readonly host: string;
    readonly port: number;
    readonly security: SmtpSecurity;
    readonly user?: string;
  };
}

export interface CreateSmtpSenderOptions {
  readonly password?: string;
  readonly connectionTimeoutMs?: number;
  readonly socketTimeoutMs?: number;
}

const DEFAULT_CONNECTION_TIMEOUT_MS = 10_000;
const DEFAULT_SOCKET_TIMEOUT_MS = 30_000;

// nodemailer reports one code for a closed port and an untrusted certificate alike.
const TLS_TRUST_FAILURE = /certificate|self[- ]signed|hostname\/ip does not match/i;

interface SmtpFailure {
  readonly kind: "retryable" | "permanent";
  readonly code: "smtp_unavailable" | "smtp_rejected" | "smtp_auth_failed";
}

function readStringField(error: unknown, field: string): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const value = (error as Record<string, unknown>)[field];
  return typeof value === "string" ? value : undefined;
}

function readResponseCode(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const value = (error as Record<string, unknown>).responseCode;
  return typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599
    ? value
    : undefined;
}

function classifySmtpError(error: unknown): SmtpFailure {
  const code = readStringField(error, "code");
  const message = error instanceof Error ? error.message : "";
  const responseCode = readResponseCode(error);

  // A 4xx reply is transient for every command, AUTH included (454).
  if (responseCode !== undefined && responseCode >= 400 && responseCode < 500) {
    return { kind: "retryable", code: "smtp_unavailable" };
  }
  if (code === "EAUTH") {
    return { kind: "permanent", code: "smtp_auth_failed" };
  }
  if (responseCode !== undefined && responseCode >= 500) {
    return { kind: "permanent", code: "smtp_rejected" };
  }
  if (code === "ETLS" || code === "EENVELOPE" || code === "EMESSAGE") {
    return { kind: "permanent", code: "smtp_rejected" };
  }
  if (code === "ESOCKET" && TLS_TRUST_FAILURE.test(message)) {
    return { kind: "permanent", code: "smtp_rejected" };
  }
  return { kind: "retryable", code: "smtp_unavailable" };
}

// The server reply may echo the AUTH exchange, so no part of it leaves the sender.
function describeFailure(failure: SmtpFailure, error: unknown): string {
  const responseCode = readResponseCode(error);
  return responseCode === undefined ? failure.code : `${failure.code} ${responseCode}`;
}

function createTransport(config: SmtpSenderConfig, options: CreateSmtpSenderOptions): Transporter {
  const { smtp } = config;
  if (smtp.user !== undefined && options.password === undefined) {
    throw new TaskError("permanent", "SMTP user is configured but the password is missing", {
      code: "smtp_not_configured",
    });
  }
  return nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.security === "tls",
    requireTLS: smtp.security === "starttls",
    ignoreTLS: smtp.security === "none",
    ...(smtp.user !== undefined && options.password !== undefined
      ? { auth: { user: smtp.user, pass: options.password } }
      : {}),
    connectionTimeout: options.connectionTimeoutMs ?? DEFAULT_CONNECTION_TIMEOUT_MS,
    greetingTimeout: options.connectionTimeoutMs ?? DEFAULT_CONNECTION_TIMEOUT_MS,
    socketTimeout: options.socketTimeoutMs ?? DEFAULT_SOCKET_TIMEOUT_MS,
  });
}

export function createSmtpSender(
  config: SmtpSenderConfig,
  options: CreateSmtpSenderOptions = {},
): EmailSender {
  const from = parseMailbox(config.from);
  if (!from) {
    throw new TaskError("permanent", "Email sender address is invalid", {
      code: "smtp_not_configured",
    });
  }

  // One transport per process; it opens no connection until the first send.
  let transport: Transporter | undefined;

  return {
    send: async (message, signal) => {
      transport ??= createTransport(config, options);

      try {
        if (signal.aborted) throw new Error("Delivery aborted");
        // nodemailer cannot cancel a transfer: after an abort it finishes in the background,
        // and a retry may send a copy with the same Message-ID (at-least-once delivery).
        const delivery = transport.sendMail({
          from,
          to: message.to,
          subject: message.subject,
          text: message.text,
          html: message.html,
          messageId: message.messageId,
          headers: { ...message.headers },
          attachments: message.attachments && [...message.attachments],
        });
        const aborted = new Promise<never>((_, reject) => {
          signal.addEventListener("abort", () => reject(new Error("Delivery aborted")), {
            once: true,
          });
        });
        // The race may leave the delivery rejecting after the abort already settled.
        delivery.catch(() => {});
        await Promise.race([delivery, aborted]);
      } catch (error) {
        const failure = classifySmtpError(error);
        throw new TaskError(
          failure.kind,
          `SMTP delivery failed: ${describeFailure(failure, error)}`,
          { code: failure.code },
        );
      }
    },
  };
}
