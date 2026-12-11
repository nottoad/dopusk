import type { DopuskDatabase } from "@dopusk/db";
import { isOwnerOfEntitlement, isUserBanned } from "./auth";
import type { DbId } from "./outbox";
import type { Caller } from "./requests/common";
import { canReadRequest } from "./requests/read";
import { getSettings } from "./settings";

export type VisibilitySubject = { readonly requestId: DbId } | { readonly grantId: DbId };

async function canCallerSee(
  db: DopuskDatabase,
  caller: Caller,
  subject: VisibilitySubject,
): Promise<boolean> {
  if ("requestId" in subject) {
    const request = await db
      .selectFrom("request")
      .selectAll()
      .where("id", "=", String(subject.requestId))
      .executeTakeFirst();
    return request !== undefined && canReadRequest(db, request, caller);
  }

  const grant = await db
    .selectFrom("access_grant")
    .innerJoin("person", "person.id", "access_grant.person_id")
    .leftJoin("request_item", "request_item.id", "access_grant.request_item_id")
    .select([
      "access_grant.person_id",
      "person.owner_id as holder_owner_id",
      "access_grant.entitlement_id",
      "request_item.request_id",
    ])
    .where("access_grant.id", "=", String(subject.grantId))
    .executeTakeFirst();
  if (!grant) {
    return false;
  }
  if (
    grant.person_id === String(caller.personId) ||
    grant.holder_owner_id === String(caller.personId)
  ) {
    return true;
  }
  // The request behind the access shows it to everyone who may read that request.
  if (
    grant.request_id !== null &&
    (await canCallerSee(db, caller, { requestId: grant.request_id }))
  ) {
    return true;
  }
  const { accessVisibility } = await getSettings(db);
  return (
    accessVisibility === "all" ||
    caller.isAdmin ||
    (accessVisibility === "owners_admins" &&
      (await isOwnerOfEntitlement(db, caller.personId, Number(grant.entitlement_id))))
  );
}

// Whether the panel would show the request or the access to this person now (docs/ARCHITECTURE.md).
// A user whose sign-in is blocked sees nothing.
export async function canPersonSee(
  db: DopuskDatabase,
  personId: DbId,
  subject: VisibilitySubject,
  now: Date,
): Promise<boolean> {
  const user = await db
    .selectFrom("auth_user")
    .select(["role", "banned", "ban_expires"])
    .where("person_id", "=", String(personId))
    .executeTakeFirst();
  if (user && isUserBanned(user.banned, user.ban_expires, now)) {
    return false;
  }
  return canCallerSee(db, { personId: Number(personId), isAdmin: user?.role === "admin" }, subject);
}
