import { type Kysely, sql } from "kysely";

export async function up<T>(db: Kysely<T>): Promise<void> {
  await sql`CREATE SCHEMA dopusk_audit`.execute(db);

  await sql`
    CREATE TABLE dopusk_audit.chain_head (
      singleton pg_catalog.bool PRIMARY KEY DEFAULT true CHECK (singleton),
      chain_position pg_catalog.int8 NOT NULL,
      event_id pg_catalog.int8,
      event_hash pg_catalog.bytea,
      CHECK (
        (chain_position = 0 AND event_id IS NULL AND event_hash IS NULL)
        OR (
          chain_position > 0 AND event_id IS NOT NULL AND event_hash IS NOT NULL
          AND pg_catalog.octet_length(event_hash) = 32
        )
      )
    )
  `.execute(db);

  await sql`
    ALTER TABLE public.audit_event
      ADD COLUMN chain_position pg_catalog.int8,
      ADD COLUMN previous_event_id pg_catalog.int8,
      ADD COLUMN previous_hash pg_catalog.bytea,
      ADD COLUMN event_hash pg_catalog.bytea
  `.execute(db);

  await sql`
    CREATE FUNCTION dopusk_audit.hash_event(event public.audit_event) RETURNS pg_catalog.bytea
    LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp AS $$
      SELECT pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.jsonb_build_array(
        event.id, extract(epoch FROM event.occurred_at), event.actor_kind,
        event.actor_id, event.actor_login, event.action, event.object_type, event.object_id,
        event.correlation_id, event.details, event.chain_position, event.previous_event_id,
        pg_catalog.encode(event.previous_hash, 'hex')
      )::pg_catalog.text, 'UTF8'))
    $$
  `.execute(db);

  // The ALTER TABLE lock excludes all other sessions until the migration commits.
  await sql`ALTER TABLE public.audit_event DISABLE TRIGGER audit_event_no_change`.execute(db);
  await sql`
    DO $$
    DECLARE
      event public.audit_event%ROWTYPE;
      last_position pg_catalog.int8 := 0;
      last_id pg_catalog.int8;
      last_hash pg_catalog.bytea;
    BEGIN
      FOR event IN SELECT * FROM public.audit_event ORDER BY id LOOP
        event.chain_position := last_position + 1;
        event.previous_event_id := last_id;
        event.previous_hash := last_hash;
        event.event_hash := dopusk_audit.hash_event(event);

        UPDATE public.audit_event
        SET chain_position = event.chain_position, previous_event_id = event.previous_event_id,
            previous_hash = event.previous_hash, event_hash = event.event_hash
        WHERE id = event.id;

        last_position := event.chain_position;
        last_id := event.id;
        last_hash := event.event_hash;
      END LOOP;

      INSERT INTO dopusk_audit.chain_head (chain_position, event_id, event_hash)
      VALUES (last_position, last_id, last_hash);
    END
    $$
  `.execute(db);
  await sql`ALTER TABLE public.audit_event ENABLE TRIGGER audit_event_no_change`.execute(db);

  // Defaults allow callers to omit these columns and fail the checks if the trigger is absent.
  await sql`
    ALTER TABLE public.audit_event
      ALTER COLUMN chain_position SET NOT NULL,
      ALTER COLUMN chain_position SET DEFAULT 0,
      ALTER COLUMN event_hash SET NOT NULL,
      ALTER COLUMN event_hash SET DEFAULT ''::pg_catalog.bytea,
      ADD UNIQUE (chain_position),
      ADD CHECK (chain_position > 0),
      ADD CHECK (pg_catalog.octet_length(event_hash) = 32),
      ADD CHECK (previous_hash IS NULL OR pg_catalog.octet_length(previous_hash) = 32)
  `.execute(db);

  await sql`
    CREATE FUNCTION dopusk_audit.prepare_event() RETURNS pg_catalog.trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    DECLARE
      head dopusk_audit.chain_head%ROWTYPE;
      prior public.audit_event%ROWTYPE;
    BEGIN
      SELECT * INTO STRICT head FROM dopusk_audit.chain_head WHERE singleton FOR UPDATE;

      -- Earlier rows from a multi-row INSERT are visible before its AFTER triggers run.
      SELECT * INTO prior FROM public.audit_event
      WHERE chain_position > head.chain_position ORDER BY chain_position DESC LIMIT 1;
      IF FOUND THEN
        head.chain_position := prior.chain_position;
        head.event_id := prior.id;
        head.event_hash := prior.event_hash;
      END IF;

      NEW.chain_position := head.chain_position + 1;
      NEW.previous_event_id := head.event_id;
      NEW.previous_hash := head.event_hash;
      NEW.event_hash := dopusk_audit.hash_event(NEW);
      RETURN NEW;
    END
    $$
  `.execute(db);

  await sql`
    CREATE FUNCTION dopusk_audit.advance_head() RETURNS pg_catalog.trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    BEGIN
      UPDATE dopusk_audit.chain_head
      SET chain_position = NEW.chain_position, event_id = NEW.id, event_hash = NEW.event_hash
      WHERE singleton AND chain_position < NEW.chain_position;
      RETURN NULL;
    END
    $$
  `.execute(db);

  await sql`
    REVOKE EXECUTE ON FUNCTION dopusk_audit.prepare_event(), dopusk_audit.advance_head() FROM PUBLIC
  `.execute(db);

  await sql`
    CREATE TRIGGER audit_event_chain_prepare BEFORE INSERT ON public.audit_event
    FOR EACH ROW EXECUTE FUNCTION dopusk_audit.prepare_event()
  `.execute(db);
  await sql`
    CREATE TRIGGER audit_event_chain_advance AFTER INSERT ON public.audit_event
    FOR EACH ROW EXECUTE FUNCTION dopusk_audit.advance_head()
  `.execute(db);

  await sql`
    CREATE FUNCTION dopusk_audit.first_broken_event() RETURNS pg_catalog.int8
    LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $$
    DECLARE
      head dopusk_audit.chain_head%ROWTYPE;
      tail public.audit_event%ROWTYPE;
      broken_id pg_catalog.int8;
    BEGIN
      SELECT * INTO STRICT head FROM dopusk_audit.chain_head WHERE singleton;

      SELECT CASE
        WHEN chain_position > prior_position + 1 AND previous_event_id IS DISTINCT FROM prior_id
          THEN coalesce(previous_event_id, id)
        ELSE id
      END INTO broken_id
      FROM (
        SELECT id, chain_position, previous_event_id, previous_hash, event_hash,
          dopusk_audit.hash_event(event) AS computed_hash,
          pg_catalog.lag(chain_position, 1, 0::pg_catalog.int8) OVER chain AS prior_position,
          pg_catalog.lag(id) OVER chain AS prior_id,
          pg_catalog.lag(event_hash) OVER chain AS prior_hash
        FROM public.audit_event AS event
        WINDOW chain AS (ORDER BY chain_position)
      ) AS events
      WHERE chain_position <> prior_position + 1
        OR previous_event_id IS DISTINCT FROM prior_id
        OR previous_hash IS DISTINCT FROM prior_hash
        OR event_hash IS DISTINCT FROM computed_hash
      ORDER BY chain_position LIMIT 1;

      IF FOUND THEN
        RETURN broken_id;
      END IF;

      SELECT * INTO tail FROM public.audit_event ORDER BY chain_position DESC LIMIT 1;
      IF head.chain_position <> coalesce(tail.chain_position, 0)
        OR head.event_id IS DISTINCT FROM tail.id
        OR head.event_hash IS DISTINCT FROM tail.event_hash THEN
        RETURN coalesce(head.event_id, tail.id);
      END IF;

      RETURN NULL;
    END
    $$
  `.execute(db);
}

export async function down<T>(db: Kysely<T>): Promise<void> {
  await sql`DROP TRIGGER audit_event_chain_advance ON public.audit_event`.execute(db);
  await sql`DROP TRIGGER audit_event_chain_prepare ON public.audit_event`.execute(db);
  await sql`DROP FUNCTION dopusk_audit.first_broken_event()`.execute(db);
  await sql`DROP FUNCTION dopusk_audit.advance_head()`.execute(db);
  await sql`DROP FUNCTION dopusk_audit.prepare_event()`.execute(db);
  await sql`DROP FUNCTION dopusk_audit.hash_event(public.audit_event)`.execute(db);
  await sql`DROP TABLE dopusk_audit.chain_head`.execute(db);
  await sql`DROP SCHEMA dopusk_audit`.execute(db);
  await sql`
    ALTER TABLE public.audit_event
      DROP COLUMN chain_position,
      DROP COLUMN previous_event_id,
      DROP COLUMN previous_hash,
      DROP COLUMN event_hash
  `.execute(db);
}
