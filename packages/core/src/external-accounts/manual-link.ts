import { type Expression, type RawBuilder, sql } from "kysely";
import { AUDIT_ACTION, AUDIT_OBJECT_TYPE } from "../audit/actions";

// The audit journal distinguishes manual links from snapshot and drift links. A link a connector
// moved to another ID of the same account stays manual if it was, and a merge moves an account
// without rewriting the journal, so a link made for anyone merged into the holder, directly or
// through earlier merges, still counts.
export function hasManualAccountLinkFor(
  personId: Expression<string> | RawBuilder<unknown>,
): RawBuilder<boolean> {
  return sql<boolean>`coalesce((
    select action = ${AUDIT_ACTION.EXTERNAL_ACCOUNT_LINKED}
      and (
        details ->> 'method' = 'manual'
        or (
          details ->> 'method' = 'connector_resolved'
          and details @> '{"preservedManualLink": true}'::jsonb
        )
      )
      and (details ->> 'personId')::bigint in (
        with recursive merged_sources(id) as (
          select ${personId}::bigint
          union
          select p.id from person p inner join merged_sources m on p.merged_into = m.id
        )
        select merged_sources.id from merged_sources
      )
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
