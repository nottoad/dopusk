import { externalRefSchema } from "@dopusk/contract";
import type { DB } from "@dopusk/db";
import { sql, type Transaction } from "kysely";
import { AppError } from "../errors";

export async function assertKeepsGitLabGroupOwner(
  trx: Transaction<DB>,
  grant: { entitlement_id: string; person_id: string },
): Promise<void> {
  const entitlement = await trx
    .selectFrom("entitlement")
    .innerJoin("target_system", "target_system.id", "entitlement.system_id")
    .select(["entitlement.system_id", "entitlement.external_ref", "target_system.connector_type"])
    .where("entitlement.id", "=", grant.entitlement_id)
    .executeTakeFirstOrThrow();
  if (entitlement.connector_type !== "gitlab") return;
  const ref = externalRefSchema.safeParse(entitlement.external_ref);
  if (!ref.success || !ref.data.object.startsWith("group:")) return;
  const path = ref.data.object.slice("group:".length);
  if (!path || path.includes("/")) return;

  const result = await sql<{ last_owner: boolean }>`
    SELECT EXISTS (
      SELECT 1 FROM external_object grp
      JOIN external_account holder ON holder.system_id = grp.system_id AND holder.person_id = ${grant.person_id}
      JOIN external_object member ON member.system_id = grp.system_id
        AND member.kind = 'membership' AND member.parent_external_id = grp.external_id
        AND member.external_id = holder.external_id
        AND member.attrs->'accessLevelCode' = '50'::jsonb
      WHERE grp.system_id = ${entitlement.system_id} AND grp.kind = 'group'
        AND grp.external_id = ${ref.data.object}
        AND NOT EXISTS (
          SELECT 1 FROM external_object other
          LEFT JOIN external_object account ON account.system_id = other.system_id
            AND account.kind = 'account' AND account.external_id = other.external_id
            AND account.parent_external_id = ''
          WHERE other.system_id = grp.system_id AND other.kind = 'membership'
            AND other.parent_external_id = grp.external_id AND other.external_id <> holder.external_id
            AND other.attrs->'accessLevelCode' = '50'::jsonb
            AND account.attrs->'bot' IS DISTINCT FROM 'true'::jsonb
        )
    ) AS last_owner
  `.execute(trx);
  if (result.rows[0]?.last_owner) {
    throw new AppError("conflict", "The top-level group has only one owner", {
      reason: "last_group_owner",
    });
  }
}
