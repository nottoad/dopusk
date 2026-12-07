import { type Kysely, sql } from "kysely";
import { grantAppRolePrivileges } from "../roles";

export async function up<T>(db: Kysely<T>): Promise<void> {
  await sql`
    CREATE TABLE entitlement_cover (
      entitlement_id bigint NOT NULL REFERENCES entitlement (id) ON DELETE CASCADE,
      covered_id bigint NOT NULL REFERENCES entitlement (id) ON DELETE CASCADE,
      mode text NOT NULL CHECK (mode IN ('add', 'remove')),
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by bigint REFERENCES person (id),
      PRIMARY KEY (entitlement_id, covered_id),
      CHECK (entitlement_id <> covered_id)
    )
  `.execute(db);
  await sql`CREATE INDEX entitlement_cover_covered_idx ON entitlement_cover (covered_id)`.execute(
    db,
  );
  await grantAppRolePrivileges(db);
}

export async function down<T>(db: Kysely<T>): Promise<void> {
  await sql`DROP TABLE entitlement_cover`.execute(db);
}
