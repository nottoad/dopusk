import { expect } from "bun:test";
import type { DopuskDatabase } from "@dopusk/db";
import { sql } from "kysely";

// I1: an open grant has a live source. I2: a closed one has none. I3: the grant row holds the union
// of its live sources; a source without a level holds the entitlement's default, a level off the
// ladder ranks below the ladder and no level at all below that. I6: the live sources of a package
// grant hold access of its own person, and a revoked package grant holds none.
export async function assertSourceInvariants(
  db: DopuskDatabase,
  ladder: readonly string[],
): Promise<void> {
  const violations = await sql<{ id: string; rule: string }>`
    WITH ranked AS (
      SELECT s.*, coalesce(s.level, e.external_ref->>'level') AS held_level
        FROM access_grant_source s
        JOIN access_grant g ON g.id = s.grant_id
        JOIN entitlement e ON e.id = g.entitlement_id
       WHERE s.released_at IS NULL
    ), live AS (
      SELECT g.id,
             count(s.id) AS sources,
             bool_or(s.id IS NOT NULL AND s.expires_at IS NULL) AS perpetual,
             max(s.expires_at) AS latest,
             bool_and(s.level IS NULL) AS no_level,
             (array_agg(s.held_level
                ORDER BY CASE WHEN s.held_level IS NULL THEN -2
                              ELSE coalesce(array_position(${ladder}::text[], s.held_level), 0) - 1
                         END DESC, s.id)
                FILTER (WHERE s.id IS NOT NULL))[1] AS top_level
        FROM access_grant g
        LEFT JOIN ranked s ON s.grant_id = g.id
       GROUP BY g.id
    )
    SELECT g.id, 'I1' AS rule FROM access_grant g JOIN live USING (id)
     WHERE g.status IN ('pending', 'active', 'failed') AND live.sources = 0
    UNION ALL
    SELECT g.id, 'I2' FROM access_grant g JOIN live USING (id)
     WHERE g.status IN ('revoking', 'revoked') AND live.sources > 0
    UNION ALL
    SELECT g.id, 'I3' FROM access_grant g JOIN live USING (id)
     WHERE g.status IN ('pending', 'active', 'failed') AND live.sources > 0 AND (
           g.expires_at IS DISTINCT FROM (CASE WHEN live.perpetual THEN NULL ELSE live.latest END)
        OR g.level IS DISTINCT FROM (CASE WHEN live.no_level THEN NULL ELSE live.top_level END))
    UNION ALL
    SELECT b.id, 'I6' FROM bundle_grant b
      JOIN access_grant_source s ON s.bundle_grant_id = b.id AND s.released_at IS NULL
      JOIN access_grant g ON g.id = s.grant_id
     WHERE b.status = 'revoked' OR g.person_id <> b.person_id
  `.execute(db);
  expect(violations.rows).toEqual([]);
}
