import { type Kysely, sql } from "kysely";
import { grantAppRolePrivileges } from "../roles";

export async function up<T>(db: Kysely<T>): Promise<void> {
  // A request of kind 'offboarding' exists only once the person is disabled; a plan is what
  // waits for approval or for its date before that, so request invariants stay untouched.
  await sql`
    CREATE TABLE offboarding_plan (
      id                  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      person_id           bigint NOT NULL REFERENCES person (id),
      status              text NOT NULL
        CHECK (status IN ('pending_approval', 'scheduled', 'completed', 'rejected', 'cancelled')),
      justification       text NOT NULL CHECK (btrim(justification) <> ''),
      effective_at        timestamptz,
      ownership_transfer  jsonb CHECK (jsonb_typeof(ownership_transfer) = 'object'),
      initiated_by        bigint NOT NULL REFERENCES person (id),
      approved_by         bigint REFERENCES person (id),
      approved_at         timestamptz,
      closed_by           bigint REFERENCES person (id),
      closed_at           timestamptz,
      closing_note        text,
      blocked_reason      text
        CHECK (blocked_reason IN ('last_admin', 'successor_disabled', 'successor_merged', 'transfer_invalid')),
      blocked_person_id   bigint REFERENCES person (id),
      blocked_at          timestamptz,
      request_id          bigint REFERENCES request (id),
      created_at          timestamptz NOT NULL DEFAULT now(),
      updated_at          timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT offboarding_plan_effective_check CHECK (
        status <> 'scheduled' OR effective_at IS NOT NULL
      ),
      CONSTRAINT offboarding_plan_approval_check CHECK (
        (approved_by IS NULL) = (approved_at IS NULL)
        AND (status NOT IN ('pending_approval', 'rejected') OR approved_at IS NULL)
      ),
      CONSTRAINT offboarding_plan_closing_check CHECK (
        (status IN ('pending_approval', 'scheduled')) = (closed_at IS NULL)
        AND (closed_by IS NULL OR status IN ('rejected', 'cancelled'))
        AND (closing_note IS NULL OR status IN ('rejected', 'cancelled'))
      ),
      CONSTRAINT offboarding_plan_request_check CHECK (
        (status = 'completed') = (request_id IS NOT NULL)
      ),
      CONSTRAINT offboarding_plan_blocked_check CHECK (
        (blocked_reason IS NULL) = (blocked_at IS NULL)
        AND (blocked_reason IS NULL OR status = 'scheduled')
        AND (blocked_person_id IS NULL OR blocked_reason IN ('successor_disabled', 'successor_merged'))
      )
    )
  `.execute(db);

  await sql`
    CREATE UNIQUE INDEX offboarding_plan_open_person_uq
      ON offboarding_plan (person_id)
      WHERE status IN ('pending_approval', 'scheduled');
    CREATE INDEX offboarding_plan_due_idx
      ON offboarding_plan (effective_at)
      WHERE status = 'scheduled' AND blocked_reason IS NULL;
    CREATE INDEX offboarding_plan_person_idx ON offboarding_plan (person_id, created_at DESC)
  `.execute(db);

  await grantAppRolePrivileges(db);
}

export async function down<T>(db: Kysely<T>): Promise<void> {
  await sql`DROP TABLE offboarding_plan`.execute(db);
}
