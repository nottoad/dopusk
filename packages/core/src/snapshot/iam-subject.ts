import {
  IAM_SUBJECT_AMBIGUOUS_SNAPSHOT_KEY,
  IAM_SUBJECT_ID_SNAPSHOT_KEY,
} from "@dopusk/connector-keycloak/schema";
import { sql } from "kysely";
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
  input: { readonly personId: string | number; readonly signInSystemCode: string },
): Promise<IamSubjectResolution> {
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
    .select(["external_account.system_id", "external_account.external_id", "external_object.attrs"])
    .where("target_system.code", "=", input.signInSystemCode)
    .where("external_account.person_id", "=", String(input.personId))
    .where("external_account.disabled_at", "is", null)
    .where(sql<boolean>`${sql.ref("external_object.attrs")} @> '{"enabled": true}'::jsonb`)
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

  // Unlinked and disabled accounts count too: any of them may be the real holder of the ID.
  const duplicate = await db
    .selectFrom("external_object")
    .select("id")
    .where("system_id", "=", account.system_id)
    .where("kind", "=", "account")
    .where("parent_external_id", "=", "")
    .where("external_id", "!=", account.external_id)
    .where((eb) =>
      eb.or(
        [
          { [IAM_SUBJECT_ID_SNAPSHOT_KEY]: subjectId },
          { [IAM_SUBJECT_AMBIGUOUS_SNAPSHOT_KEY]: [subjectId] },
        ].map((held) => sql<boolean>`${sql.ref("attrs")} @> ${JSON.stringify(held)}::jsonb`),
      ),
    )
    .limit(1)
    .executeTakeFirst();

  return duplicate ? { refusal: "subject_duplicated" } : { subjectId };
}
