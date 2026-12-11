import { type Kysely, sql } from "kysely";
import { grantAppRolePrivileges } from "../roles";

export async function up<T>(db: Kysely<T>): Promise<void> {
  await sql`
    CREATE TABLE governance_request (
      id                    bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      kind                  text NOT NULL
        CHECK (kind IN ('reconcile_mode', 'system_ceiling', 'member_import')),
      status                text NOT NULL
        CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
      entitlement_id        bigint REFERENCES entitlement (id),
      system_id             bigint REFERENCES target_system (id),
      previous_mode         text CHECK (previous_mode IN ('enforce', 'observe', 'off')),
      target_mode           text CHECK (target_mode IN ('enforce', 'observe', 'off')),
      expected_revision     integer,
      payload               jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
      summary               jsonb NOT NULL CHECK (jsonb_typeof(summary) = 'object'),
      contains_own_account  boolean NOT NULL DEFAULT false,
      initiated_by          bigint NOT NULL REFERENCES person (id),
      decided_by            bigint REFERENCES person (id),
      decided_at            timestamptz,
      decision_note         text,
      created_at            timestamptz NOT NULL DEFAULT now(),
      updated_at            timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT governance_request_target_check CHECK (
        (kind = 'reconcile_mode'
          AND entitlement_id IS NOT NULL AND system_id IS NULL
          AND previous_mode IS NOT NULL AND target_mode IS NOT NULL)
        OR (kind = 'system_ceiling'
          AND entitlement_id IS NULL AND system_id IS NOT NULL
          AND previous_mode IS NOT NULL AND target_mode IS NOT NULL
          AND previous_mode IN ('off', 'observe') AND target_mode IN ('off', 'observe'))
        OR (kind = 'member_import'
          AND entitlement_id IS NULL AND system_id IS NOT NULL
          AND previous_mode IS NULL AND target_mode IS NULL)
      ),
      CONSTRAINT governance_request_mode_change_check CHECK (
        (previous_mode IS NULL AND target_mode IS NULL)
        OR (previous_mode IS NOT NULL AND target_mode IS NOT NULL AND previous_mode <> target_mode)
      ),
      CONSTRAINT governance_request_revision_check CHECK (
        (kind = 'reconcile_mode' AND expected_revision IS NOT NULL AND expected_revision > 0)
        OR (kind <> 'reconcile_mode' AND expected_revision IS NULL)
      ),
      CONSTRAINT governance_request_own_account_check CHECK (
        kind = 'member_import' OR NOT contains_own_account
      ),
      CONSTRAINT governance_request_decision_check CHECK (
        (status = 'pending') = (decided_at IS NULL)
        AND (decided_by IS NULL) = (decided_at IS NULL)
        AND (decision_note IS NULL OR status <> 'pending')
      )
    )
  `.execute(db);

  await sql`
    CREATE UNIQUE INDEX governance_request_pending_entitlement_uq
      ON governance_request (entitlement_id)
      WHERE status = 'pending' AND kind = 'reconcile_mode';
    CREATE UNIQUE INDEX governance_request_pending_system_uq
      ON governance_request (system_id)
      WHERE status = 'pending' AND kind = 'system_ceiling';
    CREATE INDEX governance_request_status_id_idx ON governance_request (status, id DESC)
  `.execute(db);

  await grantAppRolePrivileges(db);
}

export async function down<T>(db: Kysely<T>): Promise<void> {
  await sql`DROP TABLE governance_request`.execute(db);
}
