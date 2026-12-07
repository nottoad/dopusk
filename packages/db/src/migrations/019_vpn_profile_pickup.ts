import { type Kysely, sql } from "kysely";

export async function up<T>(db: Kysely<T>): Promise<void> {
  await sql`
    ALTER TABLE vpn_device
      DROP CONSTRAINT vpn_device_peer_origin_check,
      DROP CONSTRAINT vpn_device_check6,
      DROP CONSTRAINT vpn_device_emailed_openvpn_check,
      ADD CONSTRAINT vpn_device_peer_origin_check
        CHECK (protocol = 'openvpn' OR origin IN ('emailed', 'browser', 'imported')),
      ADD CONSTRAINT vpn_device_check6
        CHECK (origin IN ('emailed', 'browser') OR delivered_at IS NULL),
      ADD CONSTRAINT vpn_device_emailed_openvpn_check
        CHECK (protocol <> 'openvpn' OR origin NOT IN ('emailed', 'browser') OR cert_serial IS NOT NULL)
  `.execute(db);

  await sql`
    CREATE UNLOGGED TABLE vpn_profile_pickup (
      device_id bigint PRIMARY KEY REFERENCES vpn_device (id),
      person_id bigint NOT NULL REFERENCES person (id),
      sealed bytea NOT NULL CHECK (octet_length(sealed) BETWEEN 1150 AND 16384),
      expires_at timestamptz NOT NULL
    ) WITH (
      autovacuum_vacuum_threshold = 0,
      autovacuum_vacuum_scale_factor = 0,
      toast.autovacuum_vacuum_threshold = 0,
      toast.autovacuum_vacuum_scale_factor = 0
    )
  `.execute(db);
}

export async function down<T>(db: Kysely<T>): Promise<void> {
  await sql`DROP TABLE vpn_profile_pickup`.execute(db);
  await sql`
    ALTER TABLE vpn_device
      DROP CONSTRAINT vpn_device_peer_origin_check,
      DROP CONSTRAINT vpn_device_check6,
      DROP CONSTRAINT vpn_device_emailed_openvpn_check,
      ADD CONSTRAINT vpn_device_peer_origin_check
        CHECK (protocol = 'openvpn' OR origin IN ('emailed', 'imported')),
      ADD CONSTRAINT vpn_device_check6
        CHECK (origin = 'emailed' OR delivered_at IS NULL),
      ADD CONSTRAINT vpn_device_emailed_openvpn_check
        CHECK (protocol <> 'openvpn' OR origin <> 'emailed' OR cert_serial IS NOT NULL)
  `.execute(db);
}
