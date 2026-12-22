import { sql } from "kysely";
import { AUDIT_ACTION, AUDIT_OBJECT_TYPE } from "../audit/actions";

// The audit journal distinguishes manual links from snapshot and drift links. A link a connector
// moved to another ID of the same account stays manual if it was.
export const hasManualAccountLink = sql<boolean>`coalesce((
  select action = ${AUDIT_ACTION.EXTERNAL_ACCOUNT_LINKED}
    and (
      details @> jsonb_build_object('method', 'manual', 'personId', external_account.person_id)
      or details @> jsonb_build_object(
        'method', 'connector_resolved',
        'preservedManualLink', true,
        'personId', external_account.person_id
      )
    )
  from audit_event
  where object_type = ${AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT}
    and object_id = external_account.id
    and action in (${AUDIT_ACTION.EXTERNAL_ACCOUNT_LINKED}, ${AUDIT_ACTION.EXTERNAL_ACCOUNT_UNLINKED})
  order by id desc
  limit 1
), false)`;
