import {
  IAM_SUBJECT_AMBIGUOUS_SNAPSHOT_KEY,
  IAM_SUBJECT_ID_SNAPSHOT_KEY,
} from "@dopusk/connector-keycloak/schema";
import { sql } from "kysely";
import { TaskError } from "../outbox";
import type { SnapshotDb } from "./query";

export type IamSubjectRefusal =
  | "no_active_account"
  | "subject_missing"
  | "subject_ambiguous"
  | "subject_invalid"
  | "subject_duplicated";

export type IamSubjectResolution =
  | { readonly subjectId: string }
  | { readonly refusal: IamSubjectRefusal };

// 1 to 63 bytes of visible ASCII without ":".
const IAM_SUBJECT_ID_PATTERN = /^[!-9;-~]{1,63}$/;

// The ID of the person from the last stored snapshot of the sign-in system. There is no fallback:
// the caller either gets this exact value or a refusal.
export async function resolveIamSubject(
  db: SnapshotDb,
  input: {
    readonly personId: string | number;
    readonly signInSystemCode: string;
    // Reads the attribute of the linked account even when it is disabled or marked off in the
    // snapshot: a reactivated person is `active` before the sign-in account is restored.
    readonly anyAccountState?: boolean;
  },
): Promise<IamSubjectResolution> {
  // One statement: a snapshot replaced between two reads could hide the other holder of the ID.
  const account = await db
    .selectFrom("external_account")
    .innerJoin("target_system", "target_system.id", "external_account.system_id")
    .innerJoin("external_object", (join) =>
      join
        .onRef("external_object.system_id", "=", "external_account.system_id")
        .onRef("external_object.external_id", "=", "external_account.external_id")
        .on("external_object.kind", "=", "account")
        .on("external_object.parent_external_id", "=", ""),
    )
    .select((eb) => {
      const own = sql`${sql.ref("external_object.attrs")} -> ${IAM_SUBJECT_ID_SNAPSHOT_KEY}::text`;
      const held = [
        sql`jsonb_build_object(${IAM_SUBJECT_ID_SNAPSHOT_KEY}::text, ${own})`,
        sql`jsonb_build_object(${IAM_SUBJECT_AMBIGUOUS_SNAPSHOT_KEY}::text, jsonb_build_array(${own}))`,
      ];
      return [
        "external_object.attrs",
        // Unlinked and disabled accounts count too: any of them may be the real holder of the ID.
        eb
          .exists(
            eb
              .selectFrom("external_object as holder")
              .select("holder.id")
              .whereRef("holder.system_id", "=", "external_account.system_id")
              .where("holder.kind", "=", "account")
              .where("holder.parent_external_id", "=", "")
              .whereRef("holder.external_id", "!=", "external_account.external_id")
              .where((inner) =>
                inner.or(held.map((value) => sql<boolean>`${sql.ref("holder.attrs")} @> ${value}`)),
              ),
          )
          .as("duplicated"),
      ];
    })
    .where("target_system.code", "=", input.signInSystemCode)
    .where("external_account.person_id", "=", String(input.personId))
    .$if(input.anyAccountState !== true, (query) =>
      query
        .where("external_account.disabled_at", "is", null)
        .where(sql<boolean>`${sql.ref("external_object.attrs")} @> '{"enabled": true}'::jsonb`),
    )
    .executeTakeFirst();

  if (!account) {
    return { refusal: "no_active_account" };
  }
  const attrs =
    account.attrs !== null && typeof account.attrs === "object" && !Array.isArray(account.attrs)
      ? account.attrs
      : {};
  if (attrs[IAM_SUBJECT_AMBIGUOUS_SNAPSHOT_KEY] !== undefined) {
    return { refusal: "subject_ambiguous" };
  }
  const subjectId = attrs[IAM_SUBJECT_ID_SNAPSHOT_KEY];
  if (typeof subjectId !== "string") {
    return { refusal: "subject_missing" };
  }
  if (!IAM_SUBJECT_ID_PATTERN.test(subjectId)) {
    return { refusal: "subject_invalid" };
  }
  return account.duplicated ? { refusal: "subject_duplicated" } : { subjectId };
}

// Without a federation, an account named by the IAM subject ID is created, granted and enabled only
// under the ID the resolver returns now. Revocation and disabling use the stored name and never
// call this.
export async function requireIamSubject(
  db: SnapshotDb,
  input: {
    readonly personId: string;
    readonly signInSystemCode: string | undefined;
    readonly accountName?: string;
    readonly anyAccountState?: boolean;
  },
): Promise<string> {
  const resolution: IamSubjectResolution =
    input.signInSystemCode === undefined
      ? { refusal: "no_active_account" }
      : await resolveIamSubject(db, {
          personId: input.personId,
          signInSystemCode: input.signInSystemCode,
          ...(input.anyAccountState === true ? { anyAccountState: true } : {}),
        });
  if ("refusal" in resolution) {
    throw new TaskError(
      "permanent",
      `No usable IAM subject ID for person ${input.personId}: ${resolution.refusal}`,
      {
        code:
          resolution.refusal === "subject_duplicated"
            ? "yandex_mdb_iam_subject_conflict"
            : "yandex_mdb_iam_subject_missing",
      },
    );
  }
  if (input.accountName !== undefined && input.accountName !== resolution.subjectId) {
    throw new TaskError(
      "permanent",
      `The account of person ${input.personId} is not named by their IAM subject ID`,
      { code: "yandex_mdb_iam_subject_conflict" },
    );
  }
  return resolution.subjectId;
}
