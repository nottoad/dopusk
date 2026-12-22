import { type Expression, type RawBuilder, sql } from "kysely";
import { AUDIT_ACTION, AUDIT_OBJECT_TYPE } from "../audit/actions";

// The audit journal distinguishes manual links from snapshot and drift links.
export function hasManualAccountLinkFor(
  personId: Expression<string> | RawBuilder<unknown>,
): RawBuilder<boolean> {
  // The bigint cast keeps a bound id a JSON number, as the journal stores it.
  return sql<boolean>`coalesce((
    select action = ${AUDIT_ACTION.EXTERNAL_ACCOUNT_LINKED}
      and details @> jsonb_build_object('method', 'manual', 'personId', ${personId}::bigint)
    from audit_event
    where object_type = ${AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT}
      and object_id = external_account.id
      and action in (
        ${AUDIT_ACTION.EXTERNAL_ACCOUNT_LINKED}, ${AUDIT_ACTION.EXTERNAL_ACCOUNT_UNLINKED}
      )
    order by id desc
    limit 1
  ), false)`;
}

export const hasManualAccountLink = hasManualAccountLinkFor(sql.ref("external_account.person_id"));
