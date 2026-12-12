import { NOTIFY_EMAIL_CHANNEL, type NotifyConfig, resolveNotifyChannel } from "@dopusk/config";
import {
  AppError,
  type DbId,
  type EnqueueOptions,
  enqueueOutboxTask,
  validateOutboxPayload,
} from "@dopusk/core";
import type { DB } from "@dopusk/db";
import type { Transaction } from "kysely";
import type { PgBoss } from "pg-boss";
import { plainAddress } from "./email";
import {
  EMAIL_ONLY_EVENTS,
  type NotificationPayloadMap,
  type NotifyEventInput,
  parseNotificationPayload,
  visibilitySubjectOf,
} from "./events";

export interface NotifyDeps extends EnqueueOptions {
  readonly boss: PgBoss;
  readonly config?: { readonly notify: NotifyConfig };
  readonly defaultChannel?: string;
}

// `emails` counts the email rows written by this call; `unrouted` means no channel row.
export type NotifyResult =
  | {
      readonly status: "enqueued";
      readonly notificationId: string;
      readonly taskId: string;
      readonly channel: string;
      readonly emails: number;
    }
  | {
      readonly status: "duplicate";
      readonly dedupeKey: string;
      readonly channel: string;
      readonly emails: number;
    }
  | {
      readonly status: "unrouted";
      readonly dedupeKey: string;
      readonly emails: number;
    };

export interface Notifier {
  notify: (trx: Transaction<DB>, event: NotifyEventInput) => Promise<NotifyResult>;
}

function resolveChannelName(event: NotifyEventInput, deps: NotifyDeps): string | undefined {
  if (event.channel !== undefined) {
    const trimmed = event.channel.trim();
    if (trimmed === "") {
      throw new AppError("validation", "Notification channel must not be empty", {
        issues: [{ path: "channel", message: "Must not be empty" }],
      });
    }
    return trimmed;
  }
  if (deps.config) {
    return resolveNotifyChannel(deps.config.notify, event.event)?.name;
  }
  return deps.defaultChannel;
}

export async function notify(
  trx: Transaction<DB>,
  event: NotifyEventInput,
  deps: NotifyDeps,
): Promise<NotifyResult> {
  const dedupeKey = event.dedupeKey.trim();
  if (dedupeKey === "") {
    throw new AppError("validation", "Notification dedupeKey must not be empty", {
      issues: [{ path: "dedupeKey", message: "Must not be empty" }],
    });
  }

  const parsedPayload = parseNotificationPayload(event.event, event.payload);
  const safePayload = validateOutboxPayload(parsedPayload);

  const channel = EMAIL_ONLY_EVENTS.includes(event.event)
    ? undefined
    : resolveChannelName(event, deps);
  const channelOutcome: ChannelOutcome =
    channel === undefined
      ? { status: "unrouted", dedupeKey }
      : await writeChannelRow(trx, event, channel, safePayload, dedupeKey, deps);
  const emails = await writeEmailRows(trx, event, parsedPayload, dedupeKey, deps);
  return { ...channelOutcome, emails };
}

type ChannelOutcome =
  | Omit<Extract<NotifyResult, { status: "enqueued" }>, "emails">
  | Omit<Extract<NotifyResult, { status: "duplicate" }>, "emails">
  | Omit<Extract<NotifyResult, { status: "unrouted" }>, "emails">;

async function resolveChannelRecipientId(
  trx: Transaction<DB>,
  recipientId: DbId | null | undefined,
): Promise<string | null> {
  if (recipientId === undefined || recipientId === null) {
    return null;
  }
  const id = String(recipientId);
  const row = await trx
    .selectFrom("person")
    .select(["id", "kind", "owner_id"])
    .where("id", "=", id)
    .executeTakeFirst();
  if (row?.kind === "service" && row.owner_id !== null) {
    return row.owner_id;
  }
  return id;
}

// Notifications addressed to an owned service identity are routed to its human owner.
async function resolveEmailRecipientIds(
  trx: Transaction<DB>,
  personIds: readonly string[],
): Promise<string[]> {
  if (personIds.length === 0) {
    return [];
  }
  const rows = await trx
    .selectFrom("person")
    .select(["id", "kind", "owner_id"])
    .where("id", "in", [...personIds])
    .execute();
  const byId = new Map(rows.map((row) => [row.id, row]));
  const resolved = new Set<string>();
  for (const id of personIds) {
    const row = byId.get(id);
    if (!row) {
      continue;
    }
    if (row.kind === "service" && row.owner_id !== null) {
      resolved.add(row.owner_id);
    } else {
      resolved.add(row.id);
    }
  }
  return [...resolved];
}

async function writeChannelRow(
  trx: Transaction<DB>,
  event: NotifyEventInput,
  channel: string,
  payload: ReturnType<typeof validateOutboxPayload>,
  dedupeKey: string,
  deps: NotifyDeps,
): Promise<ChannelOutcome> {
  const recipientId = await resolveChannelRecipientId(trx, event.recipientId);
  const inserted = await trx
    .insertInto("notification")
    .values({
      event: event.event,
      recipient_id: recipientId,
      channel,
      dedupe_key: dedupeKey,
      payload,
      status: "pending",
    })
    .onConflict((oc) => oc.column("dedupe_key").doNothing())
    .returningAll()
    .executeTakeFirst();

  if (!inserted) {
    return {
      status: "duplicate",
      dedupeKey,
      channel,
    };
  }

  const task = await enqueueOutboxTask(
    trx,
    deps.boss,
    {
      operation: "notify",
      notificationId: inserted.id,
    },
    deps,
  );

  return {
    status: "enqueued",
    notificationId: inserted.id,
    taskId: task.id,
    channel,
  };
}

// One row and one task per mailbox, so a failure for one address never repeats the others.
async function writeEmailRows(
  trx: Transaction<DB>,
  event: NotifyEventInput,
  payload: NotificationPayloadMap[NotifyEventInput["event"]],
  dedupeKey: string,
  deps: NotifyDeps,
): Promise<number> {
  const personIds = [...new Set((event.recipients ?? []).map(String))];
  if (
    !deps.config?.notify.email?.enabled ||
    personIds.length === 0 ||
    visibilitySubjectOf(event.event, payload) === undefined
  ) {
    return 0;
  }

  const resolvedIds = await resolveEmailRecipientIds(trx, personIds);
  if (resolvedIds.length === 0) {
    return 0;
  }

  const people = await trx
    .selectFrom("person")
    .select(["id", "email"])
    .where("id", "in", resolvedIds)
    .where("status", "=", "active")
    .orderBy("id")
    .execute();

  // People sharing an address get one email. The key names the mailbox, so a repeat sends
  // nothing new; the row keeps all of them, and the worker decides who may still see it.
  const mailboxes = new Map<string, [string, ...string[]]>();
  for (const person of people) {
    const address = plainAddress(person.email)?.toLowerCase();
    if (address === undefined) {
      continue;
    }
    const sharing = mailboxes.get(address);
    if (sharing) {
      sharing.push(person.id);
    } else {
      mailboxes.set(address, [person.id]);
    }
  }
  if (mailboxes.size === 0) {
    return 0;
  }

  const rows = await trx
    .insertInto("notification")
    .values(
      [...mailboxes].map(([address, sharing]) => ({
        event: event.event,
        recipient_id: sharing[0],
        channel: NOTIFY_EMAIL_CHANNEL,
        dedupe_key: `${dedupeKey}:email:${address}`,
        payload: validateOutboxPayload({ ...payload, mailbox: { address, personIds: sharing } }),
        status: "pending" as const,
      })),
    )
    .onConflict((oc) => oc.column("dedupe_key").doNothing())
    .returning("id")
    .execute();

  for (const row of rows) {
    await enqueueOutboxTask(trx, deps.boss, { operation: "notify", notificationId: row.id }, deps);
  }
  return rows.length;
}

export function createNotifier(deps: NotifyDeps): Notifier {
  return {
    notify: (trx, event) => notify(trx, event, deps),
  };
}
