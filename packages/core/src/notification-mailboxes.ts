import { parseMailbox } from "@dopusk/config";
import type { DB } from "@dopusk/db";
import type { Kysely, Transaction } from "kysely";

export function plainNotificationAddress(email: string | null | undefined): string | undefined {
  const mailbox = email ? parseMailbox(email) : undefined;
  return mailbox !== undefined && mailbox.name === undefined ? mailbox.address : undefined;
}

export async function resolveNotificationMailboxes(
  db: Kysely<DB> | Transaction<DB>,
  personIds: readonly string[],
): Promise<Map<string, [string, ...string[]]>> {
  if (personIds.length === 0) return new Map();
  const rows = await db
    .selectFrom("person")
    .select(["id", "kind", "owner_id"])
    .where("id", "in", [...personIds])
    .execute();
  const byId = new Map(rows.map((row) => [row.id, row]));
  const resolved = new Set<string>();
  for (const id of personIds) {
    const row = byId.get(id);
    if (row) resolved.add(row.kind === "service" && row.owner_id !== null ? row.owner_id : row.id);
  }
  if (resolved.size === 0) return new Map();
  const people = await db
    .selectFrom("person")
    .select(["id", "email"])
    .where("id", "in", [...resolved])
    .where("status", "=", "active")
    .orderBy("id")
    .execute();
  const mailboxes = new Map<string, [string, ...string[]]>();
  for (const person of people) {
    const address = plainNotificationAddress(person.email)?.toLowerCase();
    if (!address) continue;
    const sharing = mailboxes.get(address);
    if (sharing) sharing.push(person.id);
    else mailboxes.set(address, [person.id]);
  }
  return mailboxes;
}
