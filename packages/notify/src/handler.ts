import {
  type AppConfig,
  getConfigSecretValues,
  NOTIFY_EMAIL_CHANNEL,
  parseMailbox,
  redactSecrets,
} from "@dopusk/config";
import {
  canPersonSee,
  type OutboxOperationRegistration,
  plainNotificationAddress,
  readDefaultLanguage,
  TaskError,
  type VisibilitySubject,
  type WorkerLogger,
} from "@dopusk/core";
import { parseLocale } from "@dopusk/i18n";
import { getMeter } from "@dopusk/observability";
import { type CreateAdapterOptions, createNotificationAdapter, type FetchFn } from "./adapters";
import { type EmailMailbox, mailboxOf, renderEmail } from "./email";
import { visibilitySubjectOf } from "./events";
import { renderNotification } from "./render";
import { createSmtpSender, type EmailSender } from "./smtp";

const EMAIL_ADAPTER = "smtp";

export interface NotifyMetricLabels {
  readonly event: string;
  readonly channel: string;
  readonly adapter: string;
}

export interface NotifyMetricsRecorder {
  onSent?: (labels: NotifyMetricLabels) => void;
  onFailed?: (labels: NotifyMetricLabels) => void;
}

export interface CreateNotifyHandlerDeps {
  readonly config: AppConfig;
  readonly fetch?: FetchFn;
  readonly logger?: WorkerLogger;
  readonly metrics?: NotifyMetricsRecorder;
  readonly secretValues?: readonly string[];
  readonly requestTimeoutMs?: number;
  readonly emailSender?: EmailSender;
}

export function createNotifyOutboxHandler(
  deps: CreateNotifyHandlerDeps,
): OutboxOperationRegistration<"notify"> {
  const meter = getMeter();
  const sentCounter = meter.createCounter("notifications_sent", {
    description: "Total number of delivered notifications",
  });
  const failedCounter = meter.createCounter("notifications_failed", {
    description: "Total number of failed notification deliveries",
  });

  const secretValues = [...getConfigSecretValues(deps.config), ...(deps.secretValues ?? [])].filter(
    (value) => value.trim() !== "",
  );

  const logger: WorkerLogger = deps.logger ?? {
    info: (message, details) => console.info(`[notify] ${message}`, details ?? ""),
    error: (message, details) => console.error(`[notify] ${message}`, details ?? ""),
  };

  const invalidPayload = (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    return new TaskError(
      "permanent",
      `Invalid notification payload: ${redactSecrets(message, secretValues)}`,
      { code: "invalid_notification_payload" },
    );
  };

  const resolveChannelConfig = (channelName: string) =>
    deps.config.notify.channels.find((channel) => channel.name === channelName);

  let emailSender: EmailSender | undefined = deps.emailSender;
  const resolveEmailSender = (): EmailSender => {
    if (emailSender) return emailSender;
    const email = deps.config.notify.email;
    if (!email?.enabled || email.from === undefined || email.smtp === undefined) {
      throw new TaskError("permanent", "Email delivery is not enabled", {
        code: "channel_not_configured",
      });
    }
    emailSender = createSmtpSender(
      { from: email.from, smtp: email.smtp },
      { password: deps.config.secrets.smtpPassword },
    );
    return emailSender;
  };

  return {
    execute: async (task, ctx) => {
      const row = await ctx.db
        .selectFrom("notification")
        .selectAll()
        .where("id", "=", task.notificationId)
        .executeTakeFirst();

      if (!row) {
        throw new TaskError("permanent", `Notification ${task.notificationId} not found`, {
          code: "notification_not_found",
        });
      }

      if (row.status === "sent") {
        return {
          status: "already_sent",
          channel: row.channel,
        };
      }

      if (row.channel === NOTIFY_EMAIL_CHANNEL) {
        const sender = resolveEmailSender();
        let mailbox: EmailMailbox;
        let subject: VisibilitySubject | undefined;
        try {
          mailbox = mailboxOf(row.payload);
          subject = visibilitySubjectOf(row.event, row.payload);
        } catch (error) {
          throw invalidPayload(error);
        }

        const people = await ctx.db
          .selectFrom("person")
          .leftJoin("auth_user", "auth_user.person_id", "person.id")
          .select([
            "person.id",
            "person.email",
            "person.status",
            "person.full_name",
            "auth_user.locale",
          ])
          .where("person.id", "in", mailbox.personIds)
          .orderBy("person.id")
          .execute();
        const reachable = people.flatMap((person) => {
          const address = plainNotificationAddress(person.email);
          return person.status === "active" &&
            address !== undefined &&
            address.toLowerCase() === mailbox.address
            ? [{ ...person, address }]
            : [];
        });
        if (reachable.length === 0) {
          throw new TaskError("permanent", `Recipient of notification ${row.id} is unavailable`, {
            code: "recipient_unavailable",
          });
        }

        // Rights change while the task waits: the email goes out only if someone at this
        // address may still see the request or the access.
        let recipient: (typeof reachable)[number] | undefined;
        if (subject !== undefined) {
          for (const person of reachable) {
            if (await canPersonSee(ctx.db, person.id, subject, ctx.clock.now())) {
              recipient = person;
              break;
            }
          }
        }
        if (!recipient) {
          throw new TaskError(
            "permanent",
            `Recipient of notification ${row.id} may not see its subject`,
            { code: "recipient_not_entitled" },
          );
        }

        let email: ReturnType<typeof renderEmail>;
        try {
          email = renderEmail(
            renderNotification({
              event: row.event,
              payload: row.payload,
              channel: row.channel,
              baseUrl: deps.config.app.baseUrl,
              locale: parseLocale(recipient.locale) ?? (await readDefaultLanguage(ctx.db, logger)),
              occurredAt: row.created_at,
            }),
          );
        } catch (error) {
          throw invalidPayload(error);
        }

        const fromDomain = parseMailbox(deps.config.notify.email?.from ?? "")?.address.split(
          "@",
        )[1];
        await sender.send(
          {
            to: { address: recipient.address, name: recipient.full_name },
            ...email,
            messageId: `<notification.${row.id}@${fromDomain ?? "localhost"}>`,
            headers: {
              "Auto-Submitted": "auto-generated",
              "X-Auto-Response-Suppress": "All",
            },
          },
          ctx.signal,
        );

        await ctx.db
          .updateTable("notification")
          .set({ status: "sent", sent_at: ctx.clock.now() })
          .where("id", "=", row.id)
          .where("status", "!=", "sent")
          .execute();

        const labels = { event: row.event, channel: row.channel, adapter: EMAIL_ADAPTER };
        sentCounter.add(1, labels);
        deps.metrics?.onSent?.(labels);

        return { status: "sent", channel: row.channel, adapter: EMAIL_ADAPTER };
      }

      const channelConfig = resolveChannelConfig(row.channel);
      if (!channelConfig) {
        throw new TaskError("permanent", `Unknown notification channel "${row.channel}"`, {
          code: "channel_not_configured",
        });
      }

      let locale: Awaited<ReturnType<typeof readDefaultLanguage>>;
      try {
        locale = await readDefaultLanguage(ctx.db, logger);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new TaskError(
          "retryable",
          `Cannot read the default language: ${redactSecrets(message, secretValues)}`,
          { code: "setting_read_failed", cause: error },
        );
      }

      let rendered: ReturnType<typeof renderNotification>;
      try {
        rendered = renderNotification({
          event: row.event,
          payload: row.payload,
          channel: row.channel,
          baseUrl: deps.config.app.baseUrl,
          locale,
          occurredAt: row.created_at,
        });
      } catch (error) {
        throw invalidPayload(error);
      }

      const webhookUrl = deps.config.secrets.notifyWebhooks?.[channelConfig.name];
      const adapterOptions: CreateAdapterOptions = {
        webhookUrl,
        fetch: deps.fetch,
        logger,
        secretValues,
        requestTimeoutMs: deps.requestTimeoutMs,
      };
      const adapter = createNotificationAdapter(channelConfig, adapterOptions);

      await adapter.send(rendered, ctx.signal);

      await ctx.db
        .updateTable("notification")
        .set({
          status: "sent",
          sent_at: ctx.clock.now(),
        })
        .where("id", "=", row.id)
        .where("status", "!=", "sent")
        .execute();

      const labels = {
        event: row.event,
        channel: row.channel,
        adapter: channelConfig.adapter,
      };
      sentCounter.add(1, labels);
      deps.metrics?.onSent?.(labels);

      return {
        status: "sent",
        channel: row.channel,
        adapter: channelConfig.adapter,
      };
    },
    onFailure: async (trx, task, error) => {
      const row = await trx
        .selectFrom("notification")
        .select(["id", "event", "channel", "status", "recipient_id"])
        .where("id", "=", task.notificationId)
        .executeTakeFirst();

      if (!row) {
        return;
      }

      const updated = await trx
        .updateTable("notification")
        .set({ status: "failed" })
        .where("id", "=", row.id)
        .where("status", "=", "pending")
        .returning("id")
        .executeTakeFirst();

      if (!updated) {
        return;
      }

      const channelConfig = resolveChannelConfig(row.channel);
      const adapterName =
        row.channel === NOTIFY_EMAIL_CHANNEL
          ? EMAIL_ADAPTER
          : (channelConfig?.adapter ?? "unknown");
      const safeErrorMessage = redactSecrets(error.message, secretValues);

      logger.error("Notification delivery failed", {
        notificationId: row.id,
        event: row.event,
        channel: row.channel,
        adapter: adapterName,
        ...(row.channel === NOTIFY_EMAIL_CHANNEL && row.recipient_id !== null
          ? { personId: row.recipient_id }
          : {}),
        kind: error.kind,
        ...(error.code ? { code: error.code } : {}),
        message: safeErrorMessage,
      });

      const labels = {
        event: row.event,
        channel: row.channel,
        adapter: adapterName,
      };
      failedCounter.add(1, labels);
      deps.metrics?.onFailed?.(labels);
    },
  };
}
