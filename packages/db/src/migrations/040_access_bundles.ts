import { type Kysely, sql } from "kysely";
import { grantAppRolePrivileges } from "../roles";

export async function up<T>(db: Kysely<T>): Promise<void> {
  await sql`
    CREATE TABLE access_bundle (
      id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      code           text NOT NULL UNIQUE,
      name           text NOT NULL,
      description    text CHECK (char_length(description) <= 200),
      details        text CHECK (char_length(details) <= 4000),
      is_requestable boolean NOT NULL DEFAULT false,
      revision       integer NOT NULL DEFAULT 1,
      created_at     timestamptz NOT NULL DEFAULT now(),
      retired_at     timestamptz
    )
  `.execute(db);

  await sql`
    CREATE TABLE access_bundle_item (
      bundle_id      bigint NOT NULL REFERENCES access_bundle (id) ON DELETE CASCADE,
      entitlement_id bigint NOT NULL REFERENCES entitlement (id),
      level          text,
      PRIMARY KEY (bundle_id, entitlement_id)
    )
  `.execute(db);
  await sql`
    CREATE INDEX access_bundle_item_entitlement_idx ON access_bundle_item (entitlement_id)
  `.execute(db);

  await sql`
    CREATE TABLE bundle_grant (
      id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      person_id     bigint NOT NULL REFERENCES person (id),
      bundle_id     bigint NOT NULL REFERENCES access_bundle (id),
      request_id    bigint NOT NULL REFERENCES request (id),
      status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
      valid_from    timestamptz NOT NULL DEFAULT now(),
      expires_at    timestamptz,
      revoked_at    timestamptz,
      revoke_reason text CHECK (revoke_reason IN ('expired', 'manual', 'given_up', 'offboarding')),
      CHECK (expires_at IS NULL OR expires_at > valid_from),
      CHECK ((status = 'revoked') = (revoked_at IS NOT NULL)),
      CHECK ((status = 'revoked') = (revoke_reason IS NOT NULL))
    )
  `.execute(db);
  await sql`
    CREATE UNIQUE INDEX bundle_grant_open_uq ON bundle_grant (person_id, bundle_id)
      WHERE status = 'active';
    CREATE INDEX bundle_grant_expiry_idx ON bundle_grant (expires_at)
      WHERE status = 'active' AND expires_at IS NOT NULL;
    CREATE INDEX bundle_grant_person_idx ON bundle_grant (person_id)
  `.execute(db);

  await sql`
    CREATE TABLE access_grant_source (
      id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      grant_id        bigint NOT NULL REFERENCES access_grant (id),
      bundle_grant_id bigint REFERENCES bundle_grant (id),
      request_item_id bigint REFERENCES request_item (id),
      level           text,
      expires_at      timestamptz,
      created_at      timestamptz NOT NULL DEFAULT now(),
      released_at     timestamptz,
      release_reason  text CHECK (release_reason IN ('expired', 'manual', 'given_up', 'offboarding')),
      CHECK ((released_at IS NULL) = (release_reason IS NULL))
    )
  `.execute(db);
  await sql`
    CREATE UNIQUE INDEX access_grant_source_direct_uq ON access_grant_source (grant_id)
      WHERE bundle_grant_id IS NULL;
    CREATE UNIQUE INDEX access_grant_source_bundle_uq ON access_grant_source (bundle_grant_id, grant_id)
      WHERE bundle_grant_id IS NOT NULL;
    CREATE INDEX access_grant_source_live_idx ON access_grant_source (grant_id)
      WHERE released_at IS NULL;
    CREATE INDEX access_grant_source_due_idx ON access_grant_source (expires_at)
      WHERE released_at IS NULL AND expires_at IS NOT NULL
  `.execute(db);

  await sql`
    ALTER TABLE request
      ADD COLUMN bundle_id bigint REFERENCES access_bundle (id),
      ADD CONSTRAINT request_bundle_kind_check CHECK (bundle_id IS NULL OR kind = 'access')
  `.execute(db);
  await sql`
    CREATE INDEX request_bundle_idx ON request (bundle_id) WHERE bundle_id IS NOT NULL
  `.execute(db);

  await sql`
    ALTER TABLE request_item
      DROP CONSTRAINT request_item_cancel_reason_check,
      ADD CONSTRAINT request_item_cancel_reason_check CHECK (cancel_reason IN (
        'author_cancelled', 'retired', 'auto_cancel_timeout', 'offboarding', 'term_passed',
        'already_granted', 'grant_revoked', 'bundle_closed'
      ))
  `.execute(db);

  // Every grant that still holds the right gets the direct source it was created with.
  await sql`
    INSERT INTO access_grant_source (grant_id, request_item_id, level, expires_at, created_at)
    SELECT id, request_item_id, level, expires_at, valid_from
      FROM access_grant
     WHERE status IN ('pending', 'active', 'failed')
  `.execute(db);

  await grantAppRolePrivileges(db);
}

export async function down<T>(db: Kysely<T>): Promise<void> {
  const closed = await sql<{ count: string }>`
    SELECT count(*) AS count FROM request_item WHERE cancel_reason = 'bundle_closed'
  `.execute(db);
  const count = Number(closed.rows[0]?.count ?? 0);
  if (count > 0) {
    throw new Error(
      `Cannot roll back 040_access_bundles: ${count} request item(s) were cancelled with reason "bundle_closed", which the previous schema does not allow`,
    );
  }

  await sql`
    ALTER TABLE request_item
      DROP CONSTRAINT request_item_cancel_reason_check,
      ADD CONSTRAINT request_item_cancel_reason_check CHECK (cancel_reason IN (
        'author_cancelled', 'retired', 'auto_cancel_timeout', 'offboarding', 'term_passed',
        'already_granted', 'grant_revoked'
      ))
  `.execute(db);
  await sql`DROP INDEX request_bundle_idx`.execute(db);
  await sql`
    ALTER TABLE request
      DROP CONSTRAINT request_bundle_kind_check,
      DROP COLUMN bundle_id
  `.execute(db);
  await sql`
    DROP TABLE access_grant_source, bundle_grant, access_bundle_item, access_bundle
  `.execute(db);
}
