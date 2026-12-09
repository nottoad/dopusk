import { type Kysely, sql } from "kysely";
import { grantAppRolePrivileges } from "../roles";

export async function up<T>(db: Kysely<T>): Promise<void> {
  await sql`
    CREATE TABLE recertification_campaign (
      id                    bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      title                 text NOT NULL,
      scope_kind            text NOT NULL CHECK (scope_kind IN ('all', 'system', 'entitlement')),
      system_id             bigint REFERENCES target_system (id),
      entitlement_id        bigint REFERENCES entitlement (id) ON DELETE CASCADE,
      status                text NOT NULL DEFAULT 'open'
        CHECK (status IN ('open', 'completed', 'cancelled')),
      due_at                timestamptz NOT NULL,
      created_by_person_id  bigint REFERENCES person (id),
      created_at            timestamptz NOT NULL DEFAULT now(),
      completed_at          timestamptz,
      cancelled_at          timestamptz,
      CONSTRAINT recertification_campaign_scope_check CHECK (
           (scope_kind = 'all' AND num_nonnulls(system_id, entitlement_id) = 0)
        OR (scope_kind = 'system' AND system_id IS NOT NULL AND entitlement_id IS NULL)
        OR (scope_kind = 'entitlement' AND entitlement_id IS NOT NULL AND system_id IS NULL)
      ),
      CONSTRAINT recertification_campaign_closing_check CHECK (
           (status = 'open' AND completed_at IS NULL AND cancelled_at IS NULL)
        OR (status = 'completed' AND completed_at IS NOT NULL AND cancelled_at IS NULL)
        OR (status = 'cancelled' AND cancelled_at IS NOT NULL AND completed_at IS NULL)
      )
    )
  `.execute(db);

  await sql`
    CREATE INDEX recertification_campaign_scope_created_idx
      ON recertification_campaign (scope_kind, created_at DESC);
    CREATE INDEX recertification_campaign_entitlement_idx
      ON recertification_campaign (entitlement_id)
  `.execute(db);

  await sql`
    CREATE TABLE recertification_item (
      id                     bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      campaign_id            bigint NOT NULL REFERENCES recertification_campaign (id) ON DELETE CASCADE,
      grant_id               bigint NOT NULL REFERENCES access_grant (id),
      person_id              bigint NOT NULL REFERENCES person (id),
      entitlement_id         bigint NOT NULL REFERENCES entitlement (id),
      status                 text NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'confirmed', 'revoked', 'skipped')),
      decided_by_person_id   bigint REFERENCES person (id),
      decided_at             timestamptz,
      decision_note          text,
      created_at             timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT recertification_item_campaign_grant_uq UNIQUE (campaign_id, grant_id),
      CONSTRAINT recertification_item_decider_check CHECK (
        (status IN ('confirmed', 'revoked')) = (decided_by_person_id IS NOT NULL)
      ),
      CONSTRAINT recertification_item_decided_at_check CHECK (
        (status = 'pending') = (decided_at IS NULL)
      ),
      CONSTRAINT recertification_item_note_check CHECK (
        decision_note IS NULL OR status IN ('confirmed', 'revoked')
      )
    )
  `.execute(db);

  await sql`
    CREATE INDEX recertification_item_campaign_status_idx
      ON recertification_item (campaign_id, status);
    CREATE INDEX recertification_item_entitlement_idx
      ON recertification_item (entitlement_id)
      WHERE status = 'pending'
  `.execute(db);

  await grantAppRolePrivileges(db);
}

export async function down<T>(db: Kysely<T>): Promise<void> {
  await sql`DROP TABLE recertification_item, recertification_campaign`.execute(db);
}
