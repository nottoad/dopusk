--
-- PostgreSQL database dump
--


-- Dumped from database version 18.6 (Debian 18.6-1.pgdg13+2)
-- Dumped by pg_dump version 18.6 (Debian 18.6-1.pgdg13+2)

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: dopusk_audit; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA dopusk_audit;


--
-- Name: advance_head(); Type: FUNCTION; Schema: dopusk_audit; Owner: -
--

CREATE FUNCTION dopusk_audit.advance_head() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
    BEGIN
      UPDATE dopusk_audit.chain_head
      SET chain_position = NEW.chain_position, event_id = NEW.id, event_hash = NEW.event_hash
      WHERE singleton AND chain_position < NEW.chain_position;
      RETURN NULL;
    END
    $$;


--
-- Name: first_broken_event(); Type: FUNCTION; Schema: dopusk_audit; Owner: -
--

CREATE FUNCTION dopusk_audit.first_broken_event() RETURNS bigint
    LANGUAGE plpgsql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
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
    $$;


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: audit_event; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.audit_event (
    id bigint NOT NULL,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL,
    actor_kind text NOT NULL,
    actor_id bigint,
    actor_login text NOT NULL,
    action text NOT NULL,
    object_type text NOT NULL,
    object_id bigint,
    correlation_id uuid,
    details jsonb DEFAULT '{}'::jsonb NOT NULL,
    chain_position bigint DEFAULT 0 NOT NULL,
    previous_event_id bigint,
    previous_hash bytea,
    event_hash bytea DEFAULT '\x'::bytea NOT NULL,
    CONSTRAINT audit_event_actor_kind_check CHECK ((actor_kind = ANY (ARRAY['user'::text, 'system'::text, 'agent'::text]))),
    CONSTRAINT audit_event_chain_position_check CHECK ((chain_position > 0)),
    CONSTRAINT audit_event_event_hash_check CHECK ((octet_length(event_hash) = 32)),
    CONSTRAINT audit_event_previous_hash_check CHECK (((previous_hash IS NULL) OR (octet_length(previous_hash) = 32)))
);


--
-- Name: hash_event(public.audit_event); Type: FUNCTION; Schema: dopusk_audit; Owner: -
--

CREATE FUNCTION dopusk_audit.hash_event(event public.audit_event) RETURNS bytea
    LANGUAGE sql IMMUTABLE STRICT
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
      SELECT pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.jsonb_build_array(
        event.id, extract(epoch FROM event.occurred_at), event.actor_kind,
        event.actor_id, event.actor_login, event.action, event.object_type, event.object_id,
        event.correlation_id, event.details, event.chain_position, event.previous_event_id,
        pg_catalog.encode(event.previous_hash, 'hex')
      )::pg_catalog.text, 'UTF8'))
    $$;


--
-- Name: prepare_event(); Type: FUNCTION; Schema: dopusk_audit; Owner: -
--

CREATE FUNCTION dopusk_audit.prepare_event() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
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
    $$;


--
-- Name: audit_event_append_only(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.audit_event_append_only() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
    BEGIN
      RAISE EXCEPTION 'audit_event is append-only';
    END;
    $$;


--
-- Name: revoke_agent_tokens_for_person(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.revoke_agent_tokens_for_person() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
    BEGIN
      UPDATE public.agent_token SET revoked_at = CURRENT_TIMESTAMP
       WHERE person_id = NEW.id AND revoked_at IS NULL;
      RETURN NEW;
    END;
    $$;


--
-- Name: revoke_agent_tokens_for_user(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.revoke_agent_tokens_for_user() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
    BEGIN
      UPDATE public.agent_token SET revoked_at = CURRENT_TIMESTAMP
       WHERE auth_user_id = NEW.id AND revoked_at IS NULL;
      RETURN NEW;
    END;
    $$;


--
-- Name: chain_head; Type: TABLE; Schema: dopusk_audit; Owner: -
--

CREATE TABLE dopusk_audit.chain_head (
    singleton boolean DEFAULT true NOT NULL,
    chain_position bigint NOT NULL,
    event_id bigint,
    event_hash bytea,
    CONSTRAINT chain_head_check CHECK ((((chain_position = 0) AND (event_id IS NULL) AND (event_hash IS NULL)) OR ((chain_position > 0) AND (event_id IS NOT NULL) AND (event_hash IS NOT NULL) AND (octet_length(event_hash) = 32)))),
    CONSTRAINT chain_head_singleton_check CHECK (singleton)
);


--
-- Name: access_bundle; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.access_bundle (
    id bigint NOT NULL,
    code text NOT NULL,
    name text NOT NULL,
    description text,
    details text,
    is_requestable boolean DEFAULT false NOT NULL,
    revision integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    retired_at timestamp with time zone,
    CONSTRAINT access_bundle_description_check CHECK ((char_length(description) <= 200)),
    CONSTRAINT access_bundle_details_check CHECK ((char_length(details) <= 4000))
);


--
-- Name: access_bundle_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.access_bundle ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.access_bundle_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: access_bundle_item; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.access_bundle_item (
    bundle_id bigint NOT NULL,
    entitlement_id bigint NOT NULL,
    level text
);


--
-- Name: access_grant; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.access_grant (
    id bigint NOT NULL,
    person_id bigint NOT NULL,
    entitlement_id bigint NOT NULL,
    request_item_id bigint,
    origin text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    valid_from timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone,
    revoked_at timestamp with time zone,
    revoke_reason text,
    level text,
    CONSTRAINT access_grant_check CHECK (((expires_at IS NULL) OR (expires_at > valid_from))),
    CONSTRAINT access_grant_check1 CHECK (((status = 'revoked'::text) = (revoked_at IS NOT NULL))),
    CONSTRAINT access_grant_check2 CHECK (((origin = 'request'::text) = (request_item_id IS NOT NULL))),
    CONSTRAINT access_grant_origin_check CHECK ((origin = ANY (ARRAY['request'::text, 'import'::text, 'bootstrap'::text]))),
    CONSTRAINT access_grant_revoke_reason_check CHECK ((revoke_reason = ANY (ARRAY['expired'::text, 'manual'::text, 'given_up'::text, 'offboarding'::text]))),
    CONSTRAINT access_grant_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'active'::text, 'revoking'::text, 'revoked'::text, 'failed'::text])))
);


--
-- Name: access_grant_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.access_grant ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.access_grant_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: access_grant_source; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.access_grant_source (
    id bigint NOT NULL,
    grant_id bigint NOT NULL,
    bundle_grant_id bigint,
    request_item_id bigint,
    level text,
    expires_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    released_at timestamp with time zone,
    release_reason text,
    CONSTRAINT access_grant_source_check CHECK (((released_at IS NULL) = (release_reason IS NULL))),
    CONSTRAINT access_grant_source_release_reason_check CHECK ((release_reason = ANY (ARRAY['expired'::text, 'manual'::text, 'given_up'::text, 'offboarding'::text])))
);


--
-- Name: access_grant_source_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.access_grant_source ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.access_grant_source_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: admin_login_token; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.admin_login_token (
    id uuid NOT NULL,
    user_id text NOT NULL,
    token_hash text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    used_at timestamp with time zone,
    created_by text NOT NULL,
    CONSTRAINT admin_login_token_check CHECK ((isfinite(created_at) AND isfinite(expires_at) AND (expires_at > created_at) AND (expires_at <= (created_at + '01:00:00'::interval)))),
    CONSTRAINT admin_login_token_check1 CHECK (((used_at IS NULL) OR (isfinite(used_at) AND (used_at >= created_at)))),
    CONSTRAINT admin_login_token_created_by_check CHECK ((btrim(created_by) <> ''::text)),
    CONSTRAINT admin_login_token_token_hash_check CHECK ((token_hash ~ '^[0-9a-f]{64}$'::text))
);


--
-- Name: agent_token; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.agent_token (
    id uuid NOT NULL,
    person_id bigint NOT NULL,
    auth_user_id text NOT NULL,
    token_hash text NOT NULL,
    scopes text[] NOT NULL,
    created_at timestamp with time zone NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    revoked_at timestamp with time zone,
    label text,
    CONSTRAINT agent_token_check CHECK ((isfinite(created_at) AND isfinite(expires_at) AND (expires_at > created_at) AND (expires_at <= (created_at + '2160:00:00'::interval)))),
    CONSTRAINT agent_token_label_check CHECK (((label IS NULL) OR ((char_length(btrim(label)) >= 1) AND (char_length(btrim(label)) <= 64)))),
    CONSTRAINT agent_token_scopes_check CHECK (((array_ndims(scopes) = 1) AND ((cardinality(scopes) >= 1) AND (cardinality(scopes) <= 5)) AND (scopes <@ ARRAY['mcp:read'::text, 'mcp:request'::text, 'mcp:approve'::text, 'mcp:drift'::text, 'mcp:offboard'::text]))),
    CONSTRAINT agent_token_token_hash_check CHECK ((token_hash ~ '^[0-9a-f]{64}$'::text))
);


--
-- Name: application; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.application (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    slug text NOT NULL,
    name text NOT NULL,
    mark text,
    description text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT application_mark_check CHECK (((mark IS NULL) OR (((char_length(mark) >= 1) AND (char_length(mark) <= 32)) AND (mark ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?$'::text)))),
    CONSTRAINT application_slug_check CHECK ((((char_length(slug) >= 1) AND (char_length(slug) <= 64)) AND (slug ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?$'::text)))
);


--
-- Name: approval; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.approval (
    id bigint NOT NULL,
    request_item_id bigint NOT NULL,
    step smallint DEFAULT 1 NOT NULL,
    approver_id bigint NOT NULL,
    decision text NOT NULL,
    comment text,
    decided_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT approval_decision_check CHECK ((decision = ANY (ARRAY['approved'::text, 'rejected'::text]))),
    CONSTRAINT approval_step_check CHECK ((step = ANY (ARRAY[1, 2])))
);


--
-- Name: approval_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.approval ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.approval_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: audit_event_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.audit_event ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.audit_event_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: auth_account; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.auth_account (
    id text NOT NULL,
    user_id text NOT NULL,
    provider_id text NOT NULL,
    account_id text NOT NULL,
    scope text,
    access_token text,
    refresh_token text,
    id_token text,
    access_token_expires_at timestamp with time zone,
    refresh_token_expires_at timestamp with time zone,
    password text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT auth_account_check CHECK ((num_nonnulls(access_token, refresh_token, id_token, password) = 0))
);


--
-- Name: auth_session; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.auth_session (
    id text NOT NULL,
    user_id text NOT NULL,
    token text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    ip_address text,
    user_agent text,
    impersonated_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: auth_user; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.auth_user (
    id text NOT NULL,
    name text NOT NULL,
    email text NOT NULL,
    email_verified boolean DEFAULT false NOT NULL,
    image text,
    role text DEFAULT 'user'::text NOT NULL,
    banned boolean DEFAULT false NOT NULL,
    ban_reason text,
    ban_expires timestamp with time zone,
    person_id bigint,
    locale text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    theme text DEFAULT 'system'::text NOT NULL,
    CONSTRAINT auth_user_locale_check CHECK ((locale = ANY (ARRAY['en'::text, 'ru'::text, 'zh'::text, 'ja'::text]))),
    CONSTRAINT auth_user_theme_check CHECK ((theme = ANY (ARRAY['light'::text, 'dark'::text, 'system'::text])))
);


--
-- Name: auth_verification; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.auth_verification (
    id text NOT NULL,
    identifier text NOT NULL,
    value text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: bundle_grant; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.bundle_grant (
    id bigint NOT NULL,
    person_id bigint NOT NULL,
    bundle_id bigint NOT NULL,
    request_id bigint NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    valid_from timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone,
    revoked_at timestamp with time zone,
    revoke_reason text,
    CONSTRAINT bundle_grant_check CHECK (((expires_at IS NULL) OR (expires_at > valid_from))),
    CONSTRAINT bundle_grant_check1 CHECK (((status = 'revoked'::text) = (revoked_at IS NOT NULL))),
    CONSTRAINT bundle_grant_check2 CHECK (((status = 'revoked'::text) = (revoke_reason IS NOT NULL))),
    CONSTRAINT bundle_grant_revoke_reason_check CHECK ((revoke_reason = ANY (ARRAY['expired'::text, 'manual'::text, 'given_up'::text, 'offboarding'::text]))),
    CONSTRAINT bundle_grant_status_check CHECK ((status = ANY (ARRAY['active'::text, 'revoked'::text])))
);


--
-- Name: bundle_grant_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.bundle_grant ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.bundle_grant_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: credential_pickup; Type: TABLE; Schema: public; Owner: -
--

CREATE UNLOGGED TABLE public.credential_pickup (
    credential_id bigint NOT NULL,
    owner_person_id bigint NOT NULL,
    sealed bytea NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    CONSTRAINT credential_pickup_expires_at_check CHECK (isfinite(expires_at)),
    CONSTRAINT credential_pickup_sealed_check CHECK (((octet_length(sealed) >= 1150) AND (octet_length(sealed) <= 16384)))
)
WITH (autovacuum_vacuum_threshold='0', autovacuum_vacuum_scale_factor='0', toast.autovacuum_vacuum_threshold='0', toast.autovacuum_vacuum_scale_factor='0');


--
-- Name: database_password_order; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.database_password_order (
    id bigint NOT NULL,
    external_account_id bigint NOT NULL,
    person_id bigint NOT NULL,
    grant_id bigint NOT NULL,
    task_id bigint NOT NULL,
    access_period bigint NOT NULL,
    write_key uuid,
    ordered_at timestamp with time zone NOT NULL,
    issued_at timestamp with time zone,
    delivered_at timestamp with time zone,
    closed_at timestamp with time zone,
    reason text NOT NULL,
    CONSTRAINT database_password_order_access_period_check CHECK ((access_period >= 0)),
    CONSTRAINT database_password_order_closed_at_check CHECK (((closed_at IS NULL) OR isfinite(closed_at))),
    CONSTRAINT database_password_order_delivered_at_check CHECK (((delivered_at IS NULL) OR isfinite(delivered_at))),
    CONSTRAINT database_password_order_issued_at_check CHECK (((issued_at IS NULL) OR isfinite(issued_at))),
    CONSTRAINT database_password_order_ordered_at_check CHECK (isfinite(ordered_at)),
    CONSTRAINT database_password_order_reason_check CHECK ((reason = ANY (ARRAY['password_first'::text, 'password_reissue'::text])))
);


--
-- Name: database_password_order_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.database_password_order ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.database_password_order_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: database_password_pickup; Type: TABLE; Schema: public; Owner: -
--

CREATE UNLOGGED TABLE public.database_password_pickup (
    order_id bigint NOT NULL,
    owner_person_id bigint NOT NULL,
    sealed bytea NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    CONSTRAINT database_password_pickup_expires_at_check CHECK (isfinite(expires_at)),
    CONSTRAINT database_password_pickup_sealed_check CHECK (((octet_length(sealed) >= 1150) AND (octet_length(sealed) <= 16384)))
)
WITH (autovacuum_vacuum_threshold='0', autovacuum_vacuum_scale_factor='0', toast.autovacuum_vacuum_threshold='0', toast.autovacuum_vacuum_scale_factor='0');


--
-- Name: drift_event; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.drift_event (
    id bigint NOT NULL,
    run_id bigint NOT NULL,
    entitlement_id bigint,
    kind text NOT NULL,
    external_account_id bigint,
    grant_id bigint,
    detected_at timestamp with time zone DEFAULT now() NOT NULL,
    resolved_at timestamp with time zone,
    resolution text,
    details jsonb DEFAULT '{}'::jsonb NOT NULL,
    last_error text,
    CONSTRAINT drift_event_check CHECK ((((kind = 'extra'::text) AND (entitlement_id IS NOT NULL) AND (external_account_id IS NOT NULL) AND (grant_id IS NULL)) OR ((kind = 'missing'::text) AND (entitlement_id IS NOT NULL) AND (grant_id IS NOT NULL)) OR ((kind = 'object'::text) AND (entitlement_id IS NOT NULL) AND (external_account_id IS NULL) AND (grant_id IS NULL)) OR ((kind = 'account'::text) AND (entitlement_id IS NULL) AND (external_account_id IS NOT NULL) AND (grant_id IS NULL)) OR ((kind = 'direct_role'::text) AND (entitlement_id IS NULL) AND (external_account_id IS NOT NULL) AND (grant_id IS NULL)))),
    CONSTRAINT drift_event_check1 CHECK (((resolved_at IS NULL) = (resolution IS NULL))),
    CONSTRAINT drift_event_check2 CHECK (((resolution IS DISTINCT FROM 'accepted'::text) OR (kind = ANY (ARRAY['extra'::text, 'missing'::text])))),
    CONSTRAINT drift_event_kind_check CHECK ((kind = ANY (ARRAY['extra'::text, 'missing'::text, 'object'::text, 'account'::text, 'direct_role'::text]))),
    CONSTRAINT drift_event_resolution_check CHECK ((resolution = ANY (ARRAY['enforced'::text, 'accepted'::text, 'disappeared'::text])))
);


--
-- Name: drift_event_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.drift_event ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.drift_event_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: entitlement; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.entitlement (
    id bigint NOT NULL,
    system_id bigint NOT NULL,
    code text NOT NULL,
    name text NOT NULL,
    description text,
    external_ref jsonb NOT NULL,
    approval_class text DEFAULT 'standard'::text NOT NULL,
    term_policy text DEFAULT 'class'::text NOT NULL,
    default_term_days integer,
    max_term_days integer,
    approvals_required smallint,
    is_requestable boolean DEFAULT true NOT NULL,
    reconcile_mode text DEFAULT 'observe'::text NOT NULL,
    revision integer DEFAULT 1 NOT NULL,
    retired_at timestamp with time zone,
    details text,
    managed_by text DEFAULT 'dopusk'::text NOT NULL,
    tags text[] DEFAULT '{}'::text[] NOT NULL,
    link text,
    link_mode text DEFAULT 'auto'::text NOT NULL,
    application_id uuid,
    CONSTRAINT entitlement_approval_class_check CHECK ((approval_class = ANY (ARRAY['standard'::text, 'privileged'::text]))),
    CONSTRAINT entitlement_approvals_required_check CHECK ((approvals_required = ANY (ARRAY[1, 2]))),
    CONSTRAINT entitlement_check CHECK (((term_policy = 'fixed'::text) = ((default_term_days IS NOT NULL) AND (max_term_days IS NOT NULL)))),
    CONSTRAINT entitlement_check1 CHECK (((default_term_days IS NULL) OR ((default_term_days > 0) AND (default_term_days <= max_term_days)))),
    CONSTRAINT entitlement_details_check CHECK ((char_length(details) <= 4000)),
    CONSTRAINT entitlement_external_ref_check CHECK ((external_ref ? 'object'::text)),
    CONSTRAINT entitlement_link_check CHECK (((link IS NULL) OR ((char_length(link) <= 2048) AND (link ~ '^https?://'::text)))),
    CONSTRAINT entitlement_link_mode_check CHECK ((link_mode = ANY (ARRAY['auto'::text, 'manual'::text, 'none'::text]))),
    CONSTRAINT entitlement_managed_by_check CHECK ((managed_by = ANY (ARRAY['dopusk'::text, 'leads'::text]))),
    CONSTRAINT entitlement_managed_by_reconcile_mode_check CHECK (((managed_by = 'dopusk'::text) OR (reconcile_mode <> 'enforce'::text))),
    CONSTRAINT entitlement_manual_link_check CHECK (((link_mode = 'manual'::text) = (link IS NOT NULL))),
    CONSTRAINT entitlement_reconcile_mode_check CHECK ((reconcile_mode = ANY (ARRAY['off'::text, 'observe'::text, 'enforce'::text]))),
    CONSTRAINT entitlement_tags_check CHECK (((cardinality(tags) <= 10) AND (array_position(tags, NULL::text) IS NULL) AND (array_position(tags, ''::text) IS NULL))),
    CONSTRAINT entitlement_term_policy_check CHECK ((term_policy = ANY (ARRAY['class'::text, 'fixed'::text, 'perpetual'::text])))
);


--
-- Name: entitlement_cover; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.entitlement_cover (
    entitlement_id bigint NOT NULL,
    covered_id bigint NOT NULL,
    mode text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by bigint,
    CONSTRAINT entitlement_cover_check CHECK ((entitlement_id <> covered_id)),
    CONSTRAINT entitlement_cover_mode_check CHECK ((mode = ANY (ARRAY['add'::text, 'remove'::text])))
);


--
-- Name: entitlement_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.entitlement ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.entitlement_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: entitlement_owner; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.entitlement_owner (
    entitlement_id bigint NOT NULL,
    person_id bigint NOT NULL,
    assigned_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: external_account; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.external_account (
    id bigint NOT NULL,
    system_id bigint NOT NULL,
    external_id text NOT NULL,
    login text,
    person_id bigint,
    created_by_dopusk boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    disabled_at timestamp with time zone,
    synced_email text,
    person_imported_at timestamp with time zone,
    CONSTRAINT external_account_person_imported_check CHECK (((person_imported_at IS NULL) OR (person_id IS NOT NULL)))
);


--
-- Name: external_account_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.external_account ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.external_account_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: external_object; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.external_object (
    id bigint NOT NULL,
    system_id bigint NOT NULL,
    kind text NOT NULL,
    external_id text NOT NULL,
    parent_external_id text DEFAULT ''::text NOT NULL,
    name text,
    attrs jsonb DEFAULT '{}'::jsonb NOT NULL,
    seen_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT external_object_kind_check CHECK ((kind = ANY (ARRAY['group'::text, 'role'::text, 'account'::text, 'membership'::text])))
);


--
-- Name: external_object_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.external_object ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.external_object_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: governance_request; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.governance_request (
    id bigint NOT NULL,
    kind text NOT NULL,
    status text NOT NULL,
    entitlement_id bigint,
    system_id bigint,
    previous_mode text,
    target_mode text,
    expected_revision integer,
    payload jsonb NOT NULL,
    summary jsonb NOT NULL,
    contains_own_account boolean DEFAULT false NOT NULL,
    initiated_by bigint NOT NULL,
    decided_by bigint,
    decided_at timestamp with time zone,
    decision_note text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT governance_request_decision_check CHECK ((((status = 'pending'::text) = (decided_at IS NULL)) AND ((decided_by IS NULL) = (decided_at IS NULL)) AND ((decision_note IS NULL) OR (status <> 'pending'::text)))),
    CONSTRAINT governance_request_kind_check CHECK ((kind = ANY (ARRAY['reconcile_mode'::text, 'system_ceiling'::text, 'member_import'::text]))),
    CONSTRAINT governance_request_mode_change_check CHECK ((((previous_mode IS NULL) AND (target_mode IS NULL)) OR ((previous_mode IS NOT NULL) AND (target_mode IS NOT NULL) AND (previous_mode <> target_mode)))),
    CONSTRAINT governance_request_own_account_check CHECK (((kind = 'member_import'::text) OR (NOT contains_own_account))),
    CONSTRAINT governance_request_payload_check CHECK ((jsonb_typeof(payload) = 'object'::text)),
    CONSTRAINT governance_request_previous_mode_check CHECK ((previous_mode = ANY (ARRAY['enforce'::text, 'observe'::text, 'off'::text]))),
    CONSTRAINT governance_request_revision_check CHECK ((((kind = 'reconcile_mode'::text) AND (expected_revision IS NOT NULL) AND (expected_revision > 0)) OR ((kind <> 'reconcile_mode'::text) AND (expected_revision IS NULL)))),
    CONSTRAINT governance_request_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'approved'::text, 'rejected'::text, 'cancelled'::text]))),
    CONSTRAINT governance_request_summary_check CHECK ((jsonb_typeof(summary) = 'object'::text)),
    CONSTRAINT governance_request_target_check CHECK ((((kind = 'reconcile_mode'::text) AND (entitlement_id IS NOT NULL) AND (system_id IS NULL) AND (previous_mode IS NOT NULL) AND (target_mode IS NOT NULL)) OR ((kind = 'system_ceiling'::text) AND (entitlement_id IS NULL) AND (system_id IS NOT NULL) AND (previous_mode IS NOT NULL) AND (target_mode IS NOT NULL) AND (previous_mode = ANY (ARRAY['off'::text, 'observe'::text])) AND (target_mode = ANY (ARRAY['off'::text, 'observe'::text]))) OR ((kind = 'member_import'::text) AND (entitlement_id IS NULL) AND (system_id IS NOT NULL) AND (previous_mode IS NULL) AND (target_mode IS NULL)))),
    CONSTRAINT governance_request_target_mode_check CHECK ((target_mode = ANY (ARRAY['enforce'::text, 'observe'::text, 'off'::text])))
);


--
-- Name: governance_request_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.governance_request ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.governance_request_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: kysely_migration; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.kysely_migration (
    name character varying(255) NOT NULL,
    "timestamp" character varying(255) NOT NULL
);


--
-- Name: kysely_migration_lock; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.kysely_migration_lock (
    id character varying(255) NOT NULL,
    is_locked integer DEFAULT 0 NOT NULL
);


--
-- Name: mcp_idempotency; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.mcp_idempotency (
    credential_id uuid NOT NULL,
    tool_name text NOT NULL,
    idempotency_key text NOT NULL,
    request_hash text NOT NULL,
    response_json jsonb NOT NULL,
    created_at timestamp with time zone NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    CONSTRAINT mcp_idempotency_check CHECK ((isfinite(created_at) AND isfinite(expires_at) AND (expires_at > created_at))),
    CONSTRAINT mcp_idempotency_idempotency_key_check CHECK ((idempotency_key ~ '^[A-Za-z0-9._:-]{8,128}$'::text)),
    CONSTRAINT mcp_idempotency_request_hash_check CHECK ((request_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT mcp_idempotency_response_json_check CHECK ((jsonb_typeof(response_json) = 'object'::text)),
    CONSTRAINT mcp_idempotency_tool_name_check CHECK ((tool_name ~ '^[a-z_]{1,64}$'::text))
);


--
-- Name: notification; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.notification (
    id bigint NOT NULL,
    event text NOT NULL,
    recipient_id bigint,
    channel text NOT NULL,
    dedupe_key text NOT NULL,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    sent_at timestamp with time zone,
    CONSTRAINT notification_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'sent'::text, 'failed'::text])))
);


--
-- Name: notification_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.notification ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.notification_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: offboarding_plan; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.offboarding_plan (
    id bigint NOT NULL,
    person_id bigint NOT NULL,
    status text NOT NULL,
    justification text NOT NULL,
    effective_at timestamp with time zone,
    ownership_transfer jsonb,
    initiated_by bigint NOT NULL,
    approved_by bigint,
    approved_at timestamp with time zone,
    closed_by bigint,
    closed_at timestamp with time zone,
    closing_note text,
    blocked_reason text,
    blocked_person_id bigint,
    blocked_at timestamp with time zone,
    request_id bigint,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT offboarding_plan_approval_check CHECK ((((approved_by IS NULL) = (approved_at IS NULL)) AND ((status <> ALL (ARRAY['pending_approval'::text, 'rejected'::text])) OR (approved_at IS NULL)))),
    CONSTRAINT offboarding_plan_blocked_check CHECK ((((blocked_reason IS NULL) = (blocked_at IS NULL)) AND ((blocked_reason IS NULL) OR (status = 'scheduled'::text)) AND ((blocked_person_id IS NULL) OR (blocked_reason = ANY (ARRAY['successor_disabled'::text, 'successor_merged'::text]))))),
    CONSTRAINT offboarding_plan_blocked_reason_check CHECK ((blocked_reason = ANY (ARRAY['last_admin'::text, 'successor_disabled'::text, 'successor_merged'::text, 'transfer_invalid'::text]))),
    CONSTRAINT offboarding_plan_closing_check CHECK ((((status = ANY (ARRAY['pending_approval'::text, 'scheduled'::text])) = (closed_at IS NULL)) AND ((closed_by IS NULL) OR (status = ANY (ARRAY['rejected'::text, 'cancelled'::text]))) AND ((closing_note IS NULL) OR (status = ANY (ARRAY['rejected'::text, 'cancelled'::text]))))),
    CONSTRAINT offboarding_plan_effective_check CHECK (((status <> 'scheduled'::text) OR (effective_at IS NOT NULL))),
    CONSTRAINT offboarding_plan_justification_check CHECK ((btrim(justification) <> ''::text)),
    CONSTRAINT offboarding_plan_ownership_transfer_check CHECK ((jsonb_typeof(ownership_transfer) = 'object'::text)),
    CONSTRAINT offboarding_plan_request_check CHECK (((status = 'completed'::text) = (request_id IS NOT NULL))),
    CONSTRAINT offboarding_plan_status_check CHECK ((status = ANY (ARRAY['pending_approval'::text, 'scheduled'::text, 'completed'::text, 'rejected'::text, 'cancelled'::text])))
);


--
-- Name: offboarding_plan_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.offboarding_plan ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.offboarding_plan_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: outbox_task; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.outbox_task (
    id bigint NOT NULL,
    operation text NOT NULL,
    grant_id bigint,
    person_id bigint,
    system_id bigint,
    entitlement_id bigint,
    notification_id bigint,
    drift_event_id bigint,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    idempotency_key text NOT NULL,
    status text DEFAULT 'queued'::text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    last_error text,
    result jsonb,
    requested_by bigint,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    finished_at timestamp with time zone,
    CONSTRAINT outbox_task_check CHECK ((((operation = ANY (ARRAY['sync_grant'::text, 'issue_vpn_profile'::text, 'issue_credential'::text, 'issue_database_password'::text])) AND (num_nonnulls(grant_id) = 1) AND (num_nonnulls(person_id, system_id, entitlement_id, notification_id, drift_event_id) = 0)) OR ((operation = ANY (ARRAY['ensure_account'::text, 'disable_account'::text, 'issue_ssh_certificate'::text, 'enable_account'::text])) AND (num_nonnulls(person_id, system_id) = 2) AND (num_nonnulls(grant_id, entitlement_id, notification_id, drift_event_id) = 0)) OR ((operation = 'apply_entitlement'::text) AND (num_nonnulls(entitlement_id) = 1) AND (num_nonnulls(grant_id, person_id, system_id, notification_id, drift_event_id) = 0)) OR ((operation = ANY (ARRAY['refresh_snapshot'::text, 'check_connection'::text, 'remove_account_access'::text])) AND (num_nonnulls(system_id) = 1) AND (num_nonnulls(grant_id, person_id, entitlement_id, notification_id, drift_event_id) = 0)) OR ((operation = 'notify'::text) AND (num_nonnulls(notification_id) = 1) AND (num_nonnulls(grant_id, person_id, system_id, entitlement_id, drift_event_id) = 0)) OR ((operation = 'resolve_drift'::text) AND (num_nonnulls(drift_event_id) = 1) AND (num_nonnulls(grant_id, person_id, system_id, entitlement_id, notification_id) = 0)))),
    CONSTRAINT outbox_task_operation_check CHECK ((operation = ANY (ARRAY['sync_grant'::text, 'issue_vpn_profile'::text, 'issue_credential'::text, 'issue_database_password'::text, 'ensure_account'::text, 'disable_account'::text, 'issue_ssh_certificate'::text, 'enable_account'::text, 'apply_entitlement'::text, 'refresh_snapshot'::text, 'check_connection'::text, 'remove_account_access'::text, 'notify'::text, 'resolve_drift'::text]))),
    CONSTRAINT outbox_task_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'done'::text, 'failed'::text])))
);


--
-- Name: outbox_task_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.outbox_task ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.outbox_task_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: person; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.person (
    id bigint NOT NULL,
    login text NOT NULL,
    full_name text NOT NULL,
    email text,
    title text,
    team text,
    kind text DEFAULT 'employee'::text NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    disabled_at timestamp with time zone,
    merged_into bigint,
    owner_id bigint,
    purpose text,
    CONSTRAINT person_check CHECK (((status = 'disabled'::text) = (disabled_at IS NOT NULL))),
    CONSTRAINT person_kind_check CHECK ((kind = ANY (ARRAY['employee'::text, 'guest'::text, 'legacy'::text, 'service'::text]))),
    CONSTRAINT person_merged_into_check CHECK (((merged_into IS NULL) OR ((merged_into <> id) AND (status = 'disabled'::text)))),
    CONSTRAINT person_owner_check CHECK (((owner_id IS NULL) OR ((kind = 'service'::text) AND (owner_id <> id)))),
    CONSTRAINT person_purpose_check CHECK (((purpose IS NULL) OR ((owner_id IS NOT NULL) AND ((char_length(btrim(purpose)) >= 1) AND (char_length(btrim(purpose)) <= 500))))),
    CONSTRAINT person_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'active'::text, 'disabled'::text])))
);


--
-- Name: person_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.person ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.person_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: recertification_campaign; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.recertification_campaign (
    id bigint NOT NULL,
    title text NOT NULL,
    scope_kind text NOT NULL,
    system_id bigint,
    entitlement_id bigint,
    status text DEFAULT 'open'::text NOT NULL,
    due_at timestamp with time zone NOT NULL,
    created_by_person_id bigint,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    completed_at timestamp with time zone,
    cancelled_at timestamp with time zone,
    CONSTRAINT recertification_campaign_closing_check CHECK ((((status = 'open'::text) AND (completed_at IS NULL) AND (cancelled_at IS NULL)) OR ((status = 'completed'::text) AND (completed_at IS NOT NULL) AND (cancelled_at IS NULL)) OR ((status = 'cancelled'::text) AND (cancelled_at IS NOT NULL) AND (completed_at IS NULL)))),
    CONSTRAINT recertification_campaign_scope_check CHECK ((((scope_kind = 'all'::text) AND (num_nonnulls(system_id, entitlement_id) = 0)) OR ((scope_kind = 'system'::text) AND (system_id IS NOT NULL) AND (entitlement_id IS NULL)) OR ((scope_kind = 'entitlement'::text) AND (entitlement_id IS NOT NULL) AND (system_id IS NULL)))),
    CONSTRAINT recertification_campaign_scope_kind_check CHECK ((scope_kind = ANY (ARRAY['all'::text, 'system'::text, 'entitlement'::text]))),
    CONSTRAINT recertification_campaign_status_check CHECK ((status = ANY (ARRAY['open'::text, 'completed'::text, 'cancelled'::text])))
);


--
-- Name: recertification_campaign_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.recertification_campaign ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.recertification_campaign_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: recertification_item; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.recertification_item (
    id bigint NOT NULL,
    campaign_id bigint NOT NULL,
    grant_id bigint NOT NULL,
    person_id bigint NOT NULL,
    entitlement_id bigint NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    decided_by_person_id bigint,
    decided_at timestamp with time zone,
    decision_note text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT recertification_item_decided_at_check CHECK (((status = 'pending'::text) = (decided_at IS NULL))),
    CONSTRAINT recertification_item_decider_check CHECK (((status = ANY (ARRAY['confirmed'::text, 'revoked'::text])) = (decided_by_person_id IS NOT NULL))),
    CONSTRAINT recertification_item_note_check CHECK (((decision_note IS NULL) OR (status = ANY (ARRAY['confirmed'::text, 'revoked'::text])))),
    CONSTRAINT recertification_item_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'confirmed'::text, 'revoked'::text, 'skipped'::text])))
);


--
-- Name: recertification_item_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.recertification_item ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.recertification_item_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: reconcile_run; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.reconcile_run (
    id bigint NOT NULL,
    system_id bigint NOT NULL,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    finished_at timestamp with time zone,
    status text DEFAULT 'running'::text NOT NULL,
    ceiling text NOT NULL,
    entitlements_checked integer DEFAULT 0 NOT NULL,
    extra_found integer DEFAULT 0 NOT NULL,
    missing_found integer DEFAULT 0 NOT NULL,
    enforced integer DEFAULT 0 NOT NULL,
    error text,
    object_found integer DEFAULT 0 NOT NULL,
    account_found integer DEFAULT 0 NOT NULL,
    direct_role_found integer DEFAULT 0 NOT NULL,
    CONSTRAINT reconcile_run_ceiling_check CHECK ((ceiling = ANY (ARRAY['off'::text, 'observe'::text, 'enforce'::text]))),
    CONSTRAINT reconcile_run_status_check CHECK ((status = ANY (ARRAY['running'::text, 'done'::text, 'failed'::text])))
);


--
-- Name: reconcile_run_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.reconcile_run ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.reconcile_run_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: request; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.request (
    id bigint NOT NULL,
    kind text DEFAULT 'access'::text NOT NULL,
    author_id bigint NOT NULL,
    beneficiary_id bigint NOT NULL,
    justification text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    closed_at timestamp with time zone,
    archived_at timestamp with time zone,
    bundle_id bigint,
    CONSTRAINT request_bundle_kind_check CHECK (((bundle_id IS NULL) OR (kind = 'access'::text))),
    CONSTRAINT request_kind_check CHECK ((kind = ANY (ARRAY['access'::text, 'onboarding'::text, 'offboarding'::text]))),
    CONSTRAINT request_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'in_progress'::text, 'completed'::text, 'rejected'::text, 'cancelled'::text, 'failed'::text])))
);


--
-- Name: request_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.request ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.request_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: request_item; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.request_item (
    id bigint NOT NULL,
    request_id bigint NOT NULL,
    entitlement_id bigint NOT NULL,
    kind text DEFAULT 'grant'::text NOT NULL,
    grant_id bigint,
    requested_until timestamp with time zone,
    status text DEFAULT 'pending'::text NOT NULL,
    cancel_reason text,
    level text,
    peer_approval boolean DEFAULT false NOT NULL,
    CONSTRAINT request_item_cancel_reason_check CHECK ((cancel_reason = ANY (ARRAY['author_cancelled'::text, 'retired'::text, 'auto_cancel_timeout'::text, 'offboarding'::text, 'term_passed'::text, 'already_granted'::text, 'grant_revoked'::text, 'bundle_closed'::text]))),
    CONSTRAINT request_item_check CHECK (((status = 'cancelled'::text) = (cancel_reason IS NOT NULL))),
    CONSTRAINT request_item_check1 CHECK (((kind = ANY (ARRAY['extension'::text, 'level'::text, 'revocation'::text])) = (grant_id IS NOT NULL))),
    CONSTRAINT request_item_kind_check CHECK ((kind = ANY (ARRAY['grant'::text, 'extension'::text, 'level'::text, 'revocation'::text]))),
    CONSTRAINT request_item_level_check CHECK (((kind <> 'level'::text) OR (level IS NOT NULL))),
    CONSTRAINT request_item_peer_approval_check CHECK ((((NOT peer_approval) OR (kind = ANY (ARRAY['level'::text, 'revocation'::text]))) AND ((kind <> 'revocation'::text) OR peer_approval))),
    CONSTRAINT request_item_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'approved'::text, 'rejected'::text, 'cancelled'::text, 'provisioned'::text, 'failed'::text])))
);


--
-- Name: request_item_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.request_item ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.request_item_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: service_credential; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.service_credential (
    id bigint NOT NULL,
    grant_id bigint NOT NULL,
    external_account_id bigint NOT NULL,
    external_id text NOT NULL,
    issued_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    delivered_at timestamp with time zone,
    revoked_at timestamp with time zone,
    issued_by bigint,
    CONSTRAINT service_credential_delivered_at_check CHECK (((delivered_at IS NULL) OR isfinite(delivered_at))),
    CONSTRAINT service_credential_expires_at_check CHECK (isfinite(expires_at)),
    CONSTRAINT service_credential_external_id_check CHECK ((btrim(external_id) <> ''::text)),
    CONSTRAINT service_credential_issued_at_check CHECK (isfinite(issued_at)),
    CONSTRAINT service_credential_revoked_at_check CHECK (((revoked_at IS NULL) OR isfinite(revoked_at)))
);


--
-- Name: service_credential_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.service_credential ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.service_credential_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: setting; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.setting (
    key text NOT NULL,
    value jsonb NOT NULL,
    revision integer DEFAULT 1 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_by bigint
);


--
-- Name: ssh_certificate; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ssh_certificate (
    serial bigint NOT NULL,
    system_id bigint NOT NULL,
    person_id bigint NOT NULL,
    task_id bigint NOT NULL,
    ca_fingerprint text NOT NULL,
    key_type text NOT NULL,
    key_fingerprint text NOT NULL,
    public_key text NOT NULL,
    principals text[] NOT NULL,
    key_id text NOT NULL,
    valid_after timestamp with time zone NOT NULL,
    valid_before timestamp with time zone NOT NULL,
    certificate text NOT NULL,
    issued_at timestamp with time zone NOT NULL,
    CONSTRAINT ssh_certificate_check CHECK ((valid_before > valid_after)),
    CONSTRAINT ssh_certificate_principals_check CHECK ((cardinality(principals) > 0))
);


--
-- Name: ssh_certificate_grant; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ssh_certificate_grant (
    serial bigint NOT NULL,
    grant_id bigint NOT NULL
);


--
-- Name: ssh_certificate_serial_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.ssh_certificate_serial_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: system_owner; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.system_owner (
    system_id bigint NOT NULL,
    person_id bigint NOT NULL,
    assigned_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: target_system; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.target_system (
    id bigint NOT NULL,
    code text NOT NULL,
    name text NOT NULL,
    connector_type text NOT NULL,
    mark smallint NOT NULL,
    icon bytea,
    icon_type text,
    icon_at timestamp with time zone,
    source text DEFAULT 'config'::text NOT NULL,
    panel_status text,
    reconcile_ceiling text,
    panel_connection_json jsonb,
    panel_scope_json jsonb,
    panel_secret_refs_json jsonb,
    last_checked_at timestamp with time zone,
    last_check_ok boolean,
    revision integer DEFAULT 1 NOT NULL,
    CONSTRAINT target_system_check CHECK ((num_nonnulls(icon, icon_type, icon_at) = ANY (ARRAY[0, 3]))),
    CONSTRAINT target_system_icon_check CHECK ((octet_length(icon) <= 65536)),
    CONSTRAINT target_system_icon_type_check CHECK ((icon_type = ANY (ARRAY['image/png'::text, 'image/x-icon'::text]))),
    CONSTRAINT target_system_mark_check CHECK (((mark >= 0) AND (mark <= 11))),
    CONSTRAINT target_system_panel_connector_type_check CHECK (((source <> 'panel'::text) OR (connector_type = ANY (ARRAY['gitlab'::text, 'github'::text, 'google-workspace'::text, 'tailscale'::text, 'headscale'::text])))),
    CONSTRAINT target_system_panel_shape_check CHECK (((((source = 'config'::text) AND (panel_status IS NULL) AND (reconcile_ceiling IS NULL) AND (panel_connection_json IS NULL) AND (panel_scope_json IS NULL) AND (panel_secret_refs_json IS NULL) AND (last_checked_at IS NULL) AND (last_check_ok IS NULL)) OR ((source = 'panel'::text) AND (panel_status IS NOT NULL) AND (reconcile_ceiling IS NOT NULL) AND (jsonb_typeof(panel_connection_json) = 'object'::text) AND (jsonb_typeof(panel_secret_refs_json) = 'object'::text) AND ((panel_scope_json IS NULL) OR (jsonb_typeof(panel_scope_json) = 'object'::text)) AND (num_nonnulls(last_checked_at, last_check_ok) = ANY (ARRAY[0, 2])) AND ((panel_status <> 'enabled'::text) OR (last_checked_at IS NOT NULL)))) IS TRUE)),
    CONSTRAINT target_system_panel_status_check CHECK ((panel_status = ANY (ARRAY['draft'::text, 'enabled'::text, 'disabled'::text]))),
    CONSTRAINT target_system_reconcile_ceiling_check CHECK ((reconcile_ceiling = ANY (ARRAY['off'::text, 'observe'::text]))),
    CONSTRAINT target_system_revision_check CHECK ((revision > 0)),
    CONSTRAINT target_system_source_check CHECK ((source = ANY (ARRAY['config'::text, 'panel'::text])))
);


--
-- Name: target_system_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.target_system ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.target_system_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: vpn_device; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.vpn_device (
    id bigint NOT NULL,
    grant_id bigint NOT NULL,
    person_id bigint NOT NULL,
    system_id bigint NOT NULL,
    endpoint text NOT NULL,
    protocol text NOT NULL,
    name text NOT NULL,
    origin text NOT NULL,
    public_key text,
    address inet,
    cert_serial text,
    certificate text,
    cert_not_after timestamp with time zone,
    cert_issuer text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    delivered_at timestamp with time zone,
    revoked_at timestamp with time zone,
    CONSTRAINT vpn_device_active_imported_openvpn_check CHECK (((protocol <> 'openvpn'::text) OR (origin <> 'imported'::text) OR (revoked_at IS NOT NULL) OR ((NULLIF(btrim(cert_serial), ''::text) IS NOT NULL) AND (cert_not_after IS NOT NULL) AND (NULLIF(btrim(cert_issuer), ''::text) IS NOT NULL)))),
    CONSTRAINT vpn_device_check CHECK (((protocol = 'openvpn'::text) = (address IS NULL))),
    CONSTRAINT vpn_device_check1 CHECK (((protocol = 'openvpn'::text) OR (cert_serial IS NULL))),
    CONSTRAINT vpn_device_check2 CHECK (((protocol = 'openvpn'::text) OR (public_key ~ '^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$'::text))),
    CONSTRAINT vpn_device_check3 CHECK (((cert_serial IS NULL) = (cert_not_after IS NULL))),
    CONSTRAINT vpn_device_check4 CHECK (((certificate IS NULL) OR (cert_serial IS NOT NULL))),
    CONSTRAINT vpn_device_check5 CHECK (((origin = 'imported'::text) OR ((certificate IS NULL) = (cert_serial IS NULL)))),
    CONSTRAINT vpn_device_check6 CHECK (((origin = ANY (ARRAY['emailed'::text, 'browser'::text])) OR (delivered_at IS NULL))),
    CONSTRAINT vpn_device_emailed_openvpn_check CHECK (((protocol <> 'openvpn'::text) OR (origin <> ALL (ARRAY['emailed'::text, 'browser'::text])) OR (cert_serial IS NOT NULL))),
    CONSTRAINT vpn_device_name_check CHECK (((char_length(name) >= 1) AND (char_length(name) <= 64))),
    CONSTRAINT vpn_device_origin_check CHECK ((origin = ANY (ARRAY['browser'::text, 'own_key'::text, 'emailed'::text, 'imported'::text]))),
    CONSTRAINT vpn_device_peer_origin_check CHECK (((protocol = 'openvpn'::text) OR (origin = ANY (ARRAY['emailed'::text, 'browser'::text, 'imported'::text])))),
    CONSTRAINT vpn_device_protocol_check CHECK ((protocol = ANY (ARRAY['wireguard'::text, 'amneziawg'::text, 'openvpn'::text]))),
    CONSTRAINT vpn_device_public_key_required_check CHECK (((public_key IS NOT NULL) OR ((protocol = 'openvpn'::text) AND (origin = 'imported'::text))))
);


--
-- Name: vpn_device_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.vpn_device ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.vpn_device_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: vpn_profile_pickup; Type: TABLE; Schema: public; Owner: -
--

CREATE UNLOGGED TABLE public.vpn_profile_pickup (
    device_id bigint NOT NULL,
    person_id bigint NOT NULL,
    sealed bytea NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    CONSTRAINT vpn_profile_pickup_sealed_check CHECK (((octet_length(sealed) >= 1150) AND (octet_length(sealed) <= 16384)))
)
WITH (autovacuum_vacuum_threshold='0', autovacuum_vacuum_scale_factor='0', toast.autovacuum_vacuum_threshold='0', toast.autovacuum_vacuum_scale_factor='0');


--
-- Name: yandex_mdb_creation_claim; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.yandex_mdb_creation_claim (
    system_id bigint NOT NULL,
    person_id bigint NOT NULL,
    name text NOT NULL,
    attempt_key uuid NOT NULL,
    operation_id text
);


--
-- Name: yandex_mdb_password_state; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.yandex_mdb_password_state (
    external_account_id bigint NOT NULL,
    cluster_id text NOT NULL,
    name text NOT NULL,
    role_oid bigint,
    access_period bigint DEFAULT 0 NOT NULL,
    sessions_ended boolean DEFAULT true NOT NULL,
    deferred_entitlement_ids bigint[] DEFAULT '{}'::bigint[] NOT NULL,
    end_requested boolean DEFAULT false NOT NULL,
    end_role text,
    write_key uuid,
    operation_id text,
    write_kind text,
    write_login boolean,
    write_outcome text,
    CONSTRAINT yandex_mdb_password_state_access_period_check CHECK ((access_period >= 0)),
    CONSTRAINT yandex_mdb_password_state_check CHECK ((((write_key IS NULL) AND (operation_id IS NULL) AND (write_kind IS NULL) AND (write_login IS NULL) AND (write_outcome IS NULL)) OR ((write_key IS NOT NULL) AND (write_kind IS NOT NULL) AND (write_outcome IS NOT NULL) AND (((write_kind = 'issue'::text) AND (write_login IS NULL)) OR ((write_kind = 'enable'::text) AND (write_login IS TRUE)) OR ((write_kind = 'end'::text) AND (write_login IS FALSE)))))),
    CONSTRAINT yandex_mdb_password_state_deferred_entitlement_ids_check CHECK ((array_position(deferred_entitlement_ids, NULL::bigint) IS NULL)),
    CONSTRAINT yandex_mdb_password_state_role_oid_check CHECK (((role_oid >= 1) AND (role_oid <= '4294967295'::bigint))),
    CONSTRAINT yandex_mdb_password_state_write_kind_check CHECK ((write_kind = ANY (ARRAY['enable'::text, 'end'::text, 'issue'::text]))),
    CONSTRAINT yandex_mdb_password_state_write_outcome_check CHECK ((write_outcome = ANY (ARRAY['pending'::text, 'succeeded'::text, 'failed'::text])))
);


--
-- Name: chain_head chain_head_pkey; Type: CONSTRAINT; Schema: dopusk_audit; Owner: -
--

ALTER TABLE ONLY dopusk_audit.chain_head
    ADD CONSTRAINT chain_head_pkey PRIMARY KEY (singleton);


--
-- Name: access_bundle access_bundle_code_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.access_bundle
    ADD CONSTRAINT access_bundle_code_key UNIQUE (code);


--
-- Name: access_bundle_item access_bundle_item_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.access_bundle_item
    ADD CONSTRAINT access_bundle_item_pkey PRIMARY KEY (bundle_id, entitlement_id);


--
-- Name: access_bundle access_bundle_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.access_bundle
    ADD CONSTRAINT access_bundle_pkey PRIMARY KEY (id);


--
-- Name: access_grant access_grant_id_entitlement_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.access_grant
    ADD CONSTRAINT access_grant_id_entitlement_id_key UNIQUE (id, entitlement_id);


--
-- Name: access_grant access_grant_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.access_grant
    ADD CONSTRAINT access_grant_pkey PRIMARY KEY (id);


--
-- Name: access_grant access_grant_request_item_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.access_grant
    ADD CONSTRAINT access_grant_request_item_id_key UNIQUE (request_item_id);


--
-- Name: access_grant_source access_grant_source_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.access_grant_source
    ADD CONSTRAINT access_grant_source_pkey PRIMARY KEY (id);


--
-- Name: admin_login_token admin_login_token_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.admin_login_token
    ADD CONSTRAINT admin_login_token_pkey PRIMARY KEY (id);


--
-- Name: admin_login_token admin_login_token_token_hash_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.admin_login_token
    ADD CONSTRAINT admin_login_token_token_hash_key UNIQUE (token_hash);


--
-- Name: agent_token agent_token_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_token
    ADD CONSTRAINT agent_token_pkey PRIMARY KEY (id);


--
-- Name: agent_token agent_token_token_hash_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_token
    ADD CONSTRAINT agent_token_token_hash_key UNIQUE (token_hash);


--
-- Name: application application_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.application
    ADD CONSTRAINT application_pkey PRIMARY KEY (id);


--
-- Name: application application_slug_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.application
    ADD CONSTRAINT application_slug_key UNIQUE (slug);


--
-- Name: approval approval_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.approval
    ADD CONSTRAINT approval_pkey PRIMARY KEY (id);


--
-- Name: approval approval_request_item_id_approver_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.approval
    ADD CONSTRAINT approval_request_item_id_approver_id_key UNIQUE (request_item_id, approver_id);


--
-- Name: approval approval_request_item_id_step_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.approval
    ADD CONSTRAINT approval_request_item_id_step_key UNIQUE (request_item_id, step);


--
-- Name: audit_event audit_event_chain_position_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.audit_event
    ADD CONSTRAINT audit_event_chain_position_key UNIQUE (chain_position);


--
-- Name: audit_event audit_event_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.audit_event
    ADD CONSTRAINT audit_event_pkey PRIMARY KEY (id);


--
-- Name: auth_account auth_account_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_account
    ADD CONSTRAINT auth_account_pkey PRIMARY KEY (id);


--
-- Name: auth_account auth_account_provider_id_account_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_account
    ADD CONSTRAINT auth_account_provider_id_account_id_key UNIQUE (provider_id, account_id);


--
-- Name: auth_session auth_session_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_session
    ADD CONSTRAINT auth_session_pkey PRIMARY KEY (id);


--
-- Name: auth_session auth_session_token_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_session
    ADD CONSTRAINT auth_session_token_key UNIQUE (token);


--
-- Name: auth_user auth_user_email_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_user
    ADD CONSTRAINT auth_user_email_key UNIQUE (email);


--
-- Name: auth_user auth_user_person_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_user
    ADD CONSTRAINT auth_user_person_id_key UNIQUE (person_id);


--
-- Name: auth_user auth_user_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_user
    ADD CONSTRAINT auth_user_pkey PRIMARY KEY (id);


--
-- Name: auth_verification auth_verification_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_verification
    ADD CONSTRAINT auth_verification_pkey PRIMARY KEY (id);


--
-- Name: bundle_grant bundle_grant_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bundle_grant
    ADD CONSTRAINT bundle_grant_pkey PRIMARY KEY (id);


--
-- Name: credential_pickup credential_pickup_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.credential_pickup
    ADD CONSTRAINT credential_pickup_pkey PRIMARY KEY (credential_id);


--
-- Name: database_password_order database_password_order_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.database_password_order
    ADD CONSTRAINT database_password_order_pkey PRIMARY KEY (id);


--
-- Name: database_password_order database_password_order_task_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.database_password_order
    ADD CONSTRAINT database_password_order_task_id_key UNIQUE (task_id);


--
-- Name: database_password_pickup database_password_pickup_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.database_password_pickup
    ADD CONSTRAINT database_password_pickup_pkey PRIMARY KEY (order_id);


--
-- Name: drift_event drift_event_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.drift_event
    ADD CONSTRAINT drift_event_pkey PRIMARY KEY (id);


--
-- Name: entitlement_cover entitlement_cover_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.entitlement_cover
    ADD CONSTRAINT entitlement_cover_pkey PRIMARY KEY (entitlement_id, covered_id);


--
-- Name: entitlement_owner entitlement_owner_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.entitlement_owner
    ADD CONSTRAINT entitlement_owner_pkey PRIMARY KEY (entitlement_id, person_id);


--
-- Name: entitlement entitlement_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.entitlement
    ADD CONSTRAINT entitlement_pkey PRIMARY KEY (id);


--
-- Name: entitlement entitlement_system_id_code_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.entitlement
    ADD CONSTRAINT entitlement_system_id_code_key UNIQUE (system_id, code);


--
-- Name: external_account external_account_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.external_account
    ADD CONSTRAINT external_account_pkey PRIMARY KEY (id);


--
-- Name: external_account external_account_system_id_external_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.external_account
    ADD CONSTRAINT external_account_system_id_external_id_key UNIQUE (system_id, external_id);


--
-- Name: external_object external_object_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.external_object
    ADD CONSTRAINT external_object_pkey PRIMARY KEY (id);


--
-- Name: external_object external_object_system_id_kind_parent_external_id_external__key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.external_object
    ADD CONSTRAINT external_object_system_id_kind_parent_external_id_external__key UNIQUE (system_id, kind, parent_external_id, external_id);


--
-- Name: governance_request governance_request_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.governance_request
    ADD CONSTRAINT governance_request_pkey PRIMARY KEY (id);


--
-- Name: kysely_migration_lock kysely_migration_lock_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.kysely_migration_lock
    ADD CONSTRAINT kysely_migration_lock_pkey PRIMARY KEY (id);


--
-- Name: kysely_migration kysely_migration_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.kysely_migration
    ADD CONSTRAINT kysely_migration_pkey PRIMARY KEY (name);


--
-- Name: mcp_idempotency mcp_idempotency_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.mcp_idempotency
    ADD CONSTRAINT mcp_idempotency_pkey PRIMARY KEY (credential_id, tool_name, idempotency_key);


--
-- Name: notification notification_dedupe_key_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.notification
    ADD CONSTRAINT notification_dedupe_key_key UNIQUE (dedupe_key);


--
-- Name: notification notification_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.notification
    ADD CONSTRAINT notification_pkey PRIMARY KEY (id);


--
-- Name: offboarding_plan offboarding_plan_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.offboarding_plan
    ADD CONSTRAINT offboarding_plan_pkey PRIMARY KEY (id);


--
-- Name: outbox_task outbox_task_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outbox_task
    ADD CONSTRAINT outbox_task_pkey PRIMARY KEY (id);


--
-- Name: person person_login_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.person
    ADD CONSTRAINT person_login_key UNIQUE (login);


--
-- Name: person person_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.person
    ADD CONSTRAINT person_pkey PRIMARY KEY (id);


--
-- Name: recertification_campaign recertification_campaign_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.recertification_campaign
    ADD CONSTRAINT recertification_campaign_pkey PRIMARY KEY (id);


--
-- Name: recertification_item recertification_item_campaign_grant_uq; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.recertification_item
    ADD CONSTRAINT recertification_item_campaign_grant_uq UNIQUE (campaign_id, grant_id);


--
-- Name: recertification_item recertification_item_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.recertification_item
    ADD CONSTRAINT recertification_item_pkey PRIMARY KEY (id);


--
-- Name: reconcile_run reconcile_run_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.reconcile_run
    ADD CONSTRAINT reconcile_run_pkey PRIMARY KEY (id);


--
-- Name: request_item request_item_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.request_item
    ADD CONSTRAINT request_item_pkey PRIMARY KEY (id);


--
-- Name: request_item request_item_request_id_entitlement_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.request_item
    ADD CONSTRAINT request_item_request_id_entitlement_id_key UNIQUE (request_id, entitlement_id);


--
-- Name: request request_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.request
    ADD CONSTRAINT request_pkey PRIMARY KEY (id);


--
-- Name: service_credential service_credential_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.service_credential
    ADD CONSTRAINT service_credential_pkey PRIMARY KEY (id);


--
-- Name: setting setting_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.setting
    ADD CONSTRAINT setting_pkey PRIMARY KEY (key);


--
-- Name: ssh_certificate_grant ssh_certificate_grant_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ssh_certificate_grant
    ADD CONSTRAINT ssh_certificate_grant_pkey PRIMARY KEY (serial, grant_id);


--
-- Name: ssh_certificate ssh_certificate_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ssh_certificate
    ADD CONSTRAINT ssh_certificate_pkey PRIMARY KEY (serial);


--
-- Name: ssh_certificate ssh_certificate_task_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ssh_certificate
    ADD CONSTRAINT ssh_certificate_task_id_key UNIQUE (task_id);


--
-- Name: system_owner system_owner_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.system_owner
    ADD CONSTRAINT system_owner_pkey PRIMARY KEY (system_id, person_id);


--
-- Name: target_system target_system_code_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.target_system
    ADD CONSTRAINT target_system_code_key UNIQUE (code);


--
-- Name: target_system target_system_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.target_system
    ADD CONSTRAINT target_system_pkey PRIMARY KEY (id);


--
-- Name: vpn_device vpn_device_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.vpn_device
    ADD CONSTRAINT vpn_device_pkey PRIMARY KEY (id);


--
-- Name: vpn_profile_pickup vpn_profile_pickup_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.vpn_profile_pickup
    ADD CONSTRAINT vpn_profile_pickup_pkey PRIMARY KEY (device_id);


--
-- Name: yandex_mdb_creation_claim yandex_mdb_creation_claim_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.yandex_mdb_creation_claim
    ADD CONSTRAINT yandex_mdb_creation_claim_pkey PRIMARY KEY (system_id, name);


--
-- Name: yandex_mdb_creation_claim yandex_mdb_creation_claim_system_id_person_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.yandex_mdb_creation_claim
    ADD CONSTRAINT yandex_mdb_creation_claim_system_id_person_id_key UNIQUE (system_id, person_id);


--
-- Name: yandex_mdb_password_state yandex_mdb_password_state_cluster_id_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.yandex_mdb_password_state
    ADD CONSTRAINT yandex_mdb_password_state_cluster_id_name_key UNIQUE (cluster_id, name);


--
-- Name: yandex_mdb_password_state yandex_mdb_password_state_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.yandex_mdb_password_state
    ADD CONSTRAINT yandex_mdb_password_state_pkey PRIMARY KEY (external_account_id);


--
-- Name: access_bundle_item_entitlement_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX access_bundle_item_entitlement_idx ON public.access_bundle_item USING btree (entitlement_id);


--
-- Name: access_grant_entitlement_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX access_grant_entitlement_idx ON public.access_grant USING btree (entitlement_id) WHERE (status = 'active'::text);


--
-- Name: access_grant_expiry_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX access_grant_expiry_idx ON public.access_grant USING btree (expires_at) WHERE ((status = 'active'::text) AND (expires_at IS NOT NULL));


--
-- Name: access_grant_open_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX access_grant_open_uq ON public.access_grant USING btree (person_id, entitlement_id) WHERE (status = ANY (ARRAY['pending'::text, 'active'::text, 'revoking'::text]));


--
-- Name: access_grant_source_bundle_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX access_grant_source_bundle_uq ON public.access_grant_source USING btree (bundle_grant_id, grant_id) WHERE (bundle_grant_id IS NOT NULL);


--
-- Name: access_grant_source_direct_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX access_grant_source_direct_uq ON public.access_grant_source USING btree (grant_id) WHERE (bundle_grant_id IS NULL);


--
-- Name: access_grant_source_due_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX access_grant_source_due_idx ON public.access_grant_source USING btree (expires_at) WHERE ((released_at IS NULL) AND (expires_at IS NOT NULL));


--
-- Name: access_grant_source_live_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX access_grant_source_live_idx ON public.access_grant_source USING btree (grant_id) WHERE (released_at IS NULL);


--
-- Name: admin_login_token_expires_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX admin_login_token_expires_idx ON public.admin_login_token USING btree (expires_at) WHERE (used_at IS NULL);


--
-- Name: admin_login_token_user_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX admin_login_token_user_idx ON public.admin_login_token USING btree (user_id);


--
-- Name: agent_token_auth_user_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX agent_token_auth_user_idx ON public.agent_token USING btree (auth_user_id);


--
-- Name: agent_token_person_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX agent_token_person_idx ON public.agent_token USING btree (person_id);


--
-- Name: audit_event_correlation_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX audit_event_correlation_idx ON public.audit_event USING btree (correlation_id) WHERE (correlation_id IS NOT NULL);


--
-- Name: audit_event_object_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX audit_event_object_idx ON public.audit_event USING btree (object_type, object_id);


--
-- Name: audit_event_time_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX audit_event_time_idx ON public.audit_event USING btree (occurred_at DESC);


--
-- Name: auth_account_user_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX auth_account_user_idx ON public.auth_account USING btree (user_id);


--
-- Name: auth_session_user_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX auth_session_user_idx ON public.auth_session USING btree (user_id);


--
-- Name: auth_verification_identifier_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX auth_verification_identifier_idx ON public.auth_verification USING btree (identifier);


--
-- Name: bundle_grant_expiry_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX bundle_grant_expiry_idx ON public.bundle_grant USING btree (expires_at) WHERE ((status = 'active'::text) AND (expires_at IS NOT NULL));


--
-- Name: bundle_grant_open_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX bundle_grant_open_uq ON public.bundle_grant USING btree (person_id, bundle_id) WHERE (status = 'active'::text);


--
-- Name: bundle_grant_person_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX bundle_grant_person_idx ON public.bundle_grant USING btree (person_id);


--
-- Name: database_password_order_account_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX database_password_order_account_idx ON public.database_password_order USING btree (external_account_id);


--
-- Name: database_password_order_grant_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX database_password_order_grant_idx ON public.database_password_order USING btree (grant_id);


--
-- Name: database_password_order_open_account_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX database_password_order_open_account_uq ON public.database_password_order USING btree (external_account_id) WHERE ((delivered_at IS NULL) AND (closed_at IS NULL));


--
-- Name: database_password_order_person_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX database_password_order_person_idx ON public.database_password_order USING btree (person_id);


--
-- Name: drift_event_open_account_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX drift_event_open_account_uq ON public.drift_event USING btree (external_account_id) WHERE ((resolved_at IS NULL) AND (kind = 'account'::text));


--
-- Name: drift_event_open_direct_role_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX drift_event_open_direct_role_uq ON public.drift_event USING btree (external_account_id) WHERE ((resolved_at IS NULL) AND (kind = 'direct_role'::text));


--
-- Name: drift_event_open_extra_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX drift_event_open_extra_uq ON public.drift_event USING btree (entitlement_id, external_account_id) WHERE ((resolved_at IS NULL) AND (kind = 'extra'::text));


--
-- Name: drift_event_open_missing_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX drift_event_open_missing_uq ON public.drift_event USING btree (grant_id) WHERE ((resolved_at IS NULL) AND (kind = 'missing'::text));


--
-- Name: drift_event_open_object_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX drift_event_open_object_uq ON public.drift_event USING btree (entitlement_id) WHERE ((resolved_at IS NULL) AND (kind = 'object'::text));


--
-- Name: entitlement_application_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX entitlement_application_id_idx ON public.entitlement USING btree (application_id) WHERE (application_id IS NOT NULL);


--
-- Name: entitlement_cover_covered_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX entitlement_cover_covered_idx ON public.entitlement_cover USING btree (covered_id);


--
-- Name: entitlement_object_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX entitlement_object_uq ON public.entitlement USING btree (system_id, ((external_ref ->> 'object'::text)));


--
-- Name: entitlement_tags_gin_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX entitlement_tags_gin_idx ON public.entitlement USING gin (tags);


--
-- Name: external_account_person_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX external_account_person_uq ON public.external_account USING btree (system_id, person_id) WHERE (person_id IS NOT NULL);


--
-- Name: governance_request_pending_entitlement_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX governance_request_pending_entitlement_uq ON public.governance_request USING btree (entitlement_id) WHERE ((status = 'pending'::text) AND (kind = 'reconcile_mode'::text));


--
-- Name: governance_request_pending_system_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX governance_request_pending_system_uq ON public.governance_request USING btree (system_id) WHERE ((status = 'pending'::text) AND (kind = 'system_ceiling'::text));


--
-- Name: governance_request_status_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX governance_request_status_id_idx ON public.governance_request USING btree (status, id DESC);


--
-- Name: mcp_idempotency_expires_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX mcp_idempotency_expires_idx ON public.mcp_idempotency USING btree (expires_at);


--
-- Name: offboarding_plan_due_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX offboarding_plan_due_idx ON public.offboarding_plan USING btree (effective_at) WHERE ((status = 'scheduled'::text) AND (blocked_reason IS NULL));


--
-- Name: offboarding_plan_open_person_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX offboarding_plan_open_person_uq ON public.offboarding_plan USING btree (person_id) WHERE (status = ANY (ARRAY['pending_approval'::text, 'scheduled'::text]));


--
-- Name: offboarding_plan_person_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX offboarding_plan_person_idx ON public.offboarding_plan USING btree (person_id, created_at DESC);


--
-- Name: outbox_task_entitlement_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX outbox_task_entitlement_idx ON public.outbox_task USING btree (entitlement_id, id DESC) WHERE (entitlement_id IS NOT NULL);


--
-- Name: outbox_task_idempotency_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX outbox_task_idempotency_uq ON public.outbox_task USING btree (idempotency_key) WHERE (status = 'queued'::text);


--
-- Name: outbox_task_person_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX outbox_task_person_idx ON public.outbox_task USING btree (person_id, id DESC) WHERE (person_id IS NOT NULL);


--
-- Name: person_email_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX person_email_uq ON public.person USING btree (email) WHERE ((email IS NOT NULL) AND (kind = ANY (ARRAY['employee'::text, 'guest'::text])));


--
-- Name: person_owner_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX person_owner_idx ON public.person USING btree (owner_id) WHERE (owner_id IS NOT NULL);


--
-- Name: recertification_campaign_entitlement_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX recertification_campaign_entitlement_idx ON public.recertification_campaign USING btree (entitlement_id);


--
-- Name: recertification_campaign_scope_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX recertification_campaign_scope_created_idx ON public.recertification_campaign USING btree (scope_kind, created_at DESC);


--
-- Name: recertification_item_campaign_status_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX recertification_item_campaign_status_idx ON public.recertification_item USING btree (campaign_id, status);


--
-- Name: recertification_item_entitlement_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX recertification_item_entitlement_idx ON public.recertification_item USING btree (entitlement_id) WHERE (status = 'pending'::text);


--
-- Name: reconcile_run_system_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX reconcile_run_system_idx ON public.reconcile_run USING btree (system_id, started_at DESC);


--
-- Name: request_beneficiary_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX request_beneficiary_idx ON public.request USING btree (beneficiary_id, created_at DESC);


--
-- Name: request_bundle_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX request_bundle_idx ON public.request USING btree (bundle_id) WHERE (bundle_id IS NOT NULL);


--
-- Name: request_item_grant_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX request_item_grant_idx ON public.request_item USING btree (grant_id) WHERE (grant_id IS NOT NULL);


--
-- Name: request_item_open_change_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX request_item_open_change_uq ON public.request_item USING btree (grant_id) WHERE ((grant_id IS NOT NULL) AND (status = ANY (ARRAY['pending'::text, 'approved'::text])));


--
-- Name: request_item_pending_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX request_item_pending_idx ON public.request_item USING btree (entitlement_id) WHERE (status = 'pending'::text);


--
-- Name: service_credential_account_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX service_credential_account_idx ON public.service_credential USING btree (external_account_id);


--
-- Name: service_credential_active_grant_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX service_credential_active_grant_uq ON public.service_credential USING btree (grant_id) WHERE (revoked_at IS NULL);


--
-- Name: service_credential_grant_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX service_credential_grant_idx ON public.service_credential USING btree (grant_id);


--
-- Name: ssh_certificate_person_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ssh_certificate_person_idx ON public.ssh_certificate USING btree (person_id, serial DESC);


--
-- Name: ssh_certificate_system_validity_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ssh_certificate_system_validity_idx ON public.ssh_certificate USING btree (system_id, valid_before);


--
-- Name: vpn_device_active_address_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX vpn_device_active_address_uq ON public.vpn_device USING btree (system_id, endpoint, address) WHERE (revoked_at IS NULL);


--
-- Name: vpn_device_active_grant_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX vpn_device_active_grant_idx ON public.vpn_device USING btree (grant_id) WHERE (revoked_at IS NULL);


--
-- Name: vpn_device_active_public_key_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX vpn_device_active_public_key_uq ON public.vpn_device USING btree (system_id, endpoint, public_key) WHERE (revoked_at IS NULL);


--
-- Name: vpn_device_cert_issuer_serial_uq; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX vpn_device_cert_issuer_serial_uq ON public.vpn_device USING btree (cert_issuer, cert_serial) NULLS NOT DISTINCT WHERE (cert_serial IS NOT NULL);


--
-- Name: vpn_device_person_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX vpn_device_person_idx ON public.vpn_device USING btree (person_id);


--
-- Name: person agent_token_person_deactivated; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER agent_token_person_deactivated AFTER UPDATE OF status ON public.person FOR EACH ROW WHEN (((old.status = 'active'::text) AND (new.status <> 'active'::text))) EXECUTE FUNCTION public.revoke_agent_tokens_for_person();


--
-- Name: auth_user agent_token_user_changed; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER agent_token_user_changed AFTER UPDATE OF banned, ban_expires, person_id ON public.auth_user FOR EACH ROW WHEN (((old.person_id IS DISTINCT FROM new.person_id) OR (new.banned AND ((NOT old.banned) OR (old.ban_expires IS DISTINCT FROM new.ban_expires))))) EXECUTE FUNCTION public.revoke_agent_tokens_for_user();


--
-- Name: audit_event audit_event_chain_advance; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER audit_event_chain_advance AFTER INSERT ON public.audit_event FOR EACH ROW EXECUTE FUNCTION dopusk_audit.advance_head();


--
-- Name: audit_event audit_event_chain_prepare; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER audit_event_chain_prepare BEFORE INSERT ON public.audit_event FOR EACH ROW EXECUTE FUNCTION dopusk_audit.prepare_event();


--
-- Name: audit_event audit_event_no_change; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER audit_event_no_change BEFORE DELETE OR UPDATE ON public.audit_event FOR EACH ROW EXECUTE FUNCTION public.audit_event_append_only();


--
-- Name: audit_event audit_event_no_truncate; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER audit_event_no_truncate BEFORE TRUNCATE ON public.audit_event FOR EACH STATEMENT EXECUTE FUNCTION public.audit_event_append_only();


--
-- Name: access_bundle_item access_bundle_item_bundle_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.access_bundle_item
    ADD CONSTRAINT access_bundle_item_bundle_id_fkey FOREIGN KEY (bundle_id) REFERENCES public.access_bundle(id) ON DELETE CASCADE;


--
-- Name: access_bundle_item access_bundle_item_entitlement_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.access_bundle_item
    ADD CONSTRAINT access_bundle_item_entitlement_id_fkey FOREIGN KEY (entitlement_id) REFERENCES public.entitlement(id);


--
-- Name: access_grant access_grant_entitlement_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.access_grant
    ADD CONSTRAINT access_grant_entitlement_id_fkey FOREIGN KEY (entitlement_id) REFERENCES public.entitlement(id);


--
-- Name: access_grant access_grant_person_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.access_grant
    ADD CONSTRAINT access_grant_person_id_fkey FOREIGN KEY (person_id) REFERENCES public.person(id);


--
-- Name: access_grant access_grant_request_item_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.access_grant
    ADD CONSTRAINT access_grant_request_item_id_fkey FOREIGN KEY (request_item_id) REFERENCES public.request_item(id);


--
-- Name: access_grant_source access_grant_source_bundle_grant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.access_grant_source
    ADD CONSTRAINT access_grant_source_bundle_grant_id_fkey FOREIGN KEY (bundle_grant_id) REFERENCES public.bundle_grant(id);


--
-- Name: access_grant_source access_grant_source_grant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.access_grant_source
    ADD CONSTRAINT access_grant_source_grant_id_fkey FOREIGN KEY (grant_id) REFERENCES public.access_grant(id);


--
-- Name: access_grant_source access_grant_source_request_item_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.access_grant_source
    ADD CONSTRAINT access_grant_source_request_item_id_fkey FOREIGN KEY (request_item_id) REFERENCES public.request_item(id);


--
-- Name: admin_login_token admin_login_token_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.admin_login_token
    ADD CONSTRAINT admin_login_token_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.auth_user(id) ON DELETE CASCADE;


--
-- Name: agent_token agent_token_auth_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_token
    ADD CONSTRAINT agent_token_auth_user_id_fkey FOREIGN KEY (auth_user_id) REFERENCES public.auth_user(id) ON DELETE CASCADE;


--
-- Name: agent_token agent_token_person_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.agent_token
    ADD CONSTRAINT agent_token_person_id_fkey FOREIGN KEY (person_id) REFERENCES public.person(id) ON DELETE CASCADE;


--
-- Name: approval approval_approver_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.approval
    ADD CONSTRAINT approval_approver_id_fkey FOREIGN KEY (approver_id) REFERENCES public.person(id);


--
-- Name: approval approval_request_item_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.approval
    ADD CONSTRAINT approval_request_item_id_fkey FOREIGN KEY (request_item_id) REFERENCES public.request_item(id) ON DELETE CASCADE;


--
-- Name: auth_account auth_account_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_account
    ADD CONSTRAINT auth_account_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.auth_user(id) ON DELETE CASCADE;


--
-- Name: auth_session auth_session_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_session
    ADD CONSTRAINT auth_session_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.auth_user(id) ON DELETE CASCADE;


--
-- Name: auth_user auth_user_person_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.auth_user
    ADD CONSTRAINT auth_user_person_id_fkey FOREIGN KEY (person_id) REFERENCES public.person(id);


--
-- Name: bundle_grant bundle_grant_bundle_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bundle_grant
    ADD CONSTRAINT bundle_grant_bundle_id_fkey FOREIGN KEY (bundle_id) REFERENCES public.access_bundle(id);


--
-- Name: bundle_grant bundle_grant_person_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bundle_grant
    ADD CONSTRAINT bundle_grant_person_id_fkey FOREIGN KEY (person_id) REFERENCES public.person(id);


--
-- Name: bundle_grant bundle_grant_request_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.bundle_grant
    ADD CONSTRAINT bundle_grant_request_id_fkey FOREIGN KEY (request_id) REFERENCES public.request(id);


--
-- Name: credential_pickup credential_pickup_credential_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.credential_pickup
    ADD CONSTRAINT credential_pickup_credential_id_fkey FOREIGN KEY (credential_id) REFERENCES public.service_credential(id);


--
-- Name: credential_pickup credential_pickup_owner_person_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.credential_pickup
    ADD CONSTRAINT credential_pickup_owner_person_id_fkey FOREIGN KEY (owner_person_id) REFERENCES public.person(id);


--
-- Name: database_password_order database_password_order_external_account_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.database_password_order
    ADD CONSTRAINT database_password_order_external_account_id_fkey FOREIGN KEY (external_account_id) REFERENCES public.external_account(id);


--
-- Name: database_password_order database_password_order_grant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.database_password_order
    ADD CONSTRAINT database_password_order_grant_id_fkey FOREIGN KEY (grant_id) REFERENCES public.access_grant(id);


--
-- Name: database_password_order database_password_order_person_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.database_password_order
    ADD CONSTRAINT database_password_order_person_id_fkey FOREIGN KEY (person_id) REFERENCES public.person(id);


--
-- Name: database_password_order database_password_order_task_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.database_password_order
    ADD CONSTRAINT database_password_order_task_id_fkey FOREIGN KEY (task_id) REFERENCES public.outbox_task(id);


--
-- Name: database_password_pickup database_password_pickup_order_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.database_password_pickup
    ADD CONSTRAINT database_password_pickup_order_id_fkey FOREIGN KEY (order_id) REFERENCES public.database_password_order(id);


--
-- Name: database_password_pickup database_password_pickup_owner_person_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.database_password_pickup
    ADD CONSTRAINT database_password_pickup_owner_person_id_fkey FOREIGN KEY (owner_person_id) REFERENCES public.person(id);


--
-- Name: drift_event drift_event_entitlement_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.drift_event
    ADD CONSTRAINT drift_event_entitlement_id_fkey FOREIGN KEY (entitlement_id) REFERENCES public.entitlement(id);


--
-- Name: drift_event drift_event_external_account_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.drift_event
    ADD CONSTRAINT drift_event_external_account_id_fkey FOREIGN KEY (external_account_id) REFERENCES public.external_account(id);


--
-- Name: drift_event drift_event_grant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.drift_event
    ADD CONSTRAINT drift_event_grant_id_fkey FOREIGN KEY (grant_id) REFERENCES public.access_grant(id);


--
-- Name: drift_event drift_event_run_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.drift_event
    ADD CONSTRAINT drift_event_run_id_fkey FOREIGN KEY (run_id) REFERENCES public.reconcile_run(id);


--
-- Name: entitlement entitlement_application_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.entitlement
    ADD CONSTRAINT entitlement_application_id_fkey FOREIGN KEY (application_id) REFERENCES public.application(id) ON DELETE SET NULL;


--
-- Name: entitlement_cover entitlement_cover_covered_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.entitlement_cover
    ADD CONSTRAINT entitlement_cover_covered_id_fkey FOREIGN KEY (covered_id) REFERENCES public.entitlement(id) ON DELETE CASCADE;


--
-- Name: entitlement_cover entitlement_cover_created_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.entitlement_cover
    ADD CONSTRAINT entitlement_cover_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.person(id);


--
-- Name: entitlement_cover entitlement_cover_entitlement_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.entitlement_cover
    ADD CONSTRAINT entitlement_cover_entitlement_id_fkey FOREIGN KEY (entitlement_id) REFERENCES public.entitlement(id) ON DELETE CASCADE;


--
-- Name: entitlement_owner entitlement_owner_entitlement_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.entitlement_owner
    ADD CONSTRAINT entitlement_owner_entitlement_id_fkey FOREIGN KEY (entitlement_id) REFERENCES public.entitlement(id) ON DELETE CASCADE;


--
-- Name: entitlement_owner entitlement_owner_person_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.entitlement_owner
    ADD CONSTRAINT entitlement_owner_person_id_fkey FOREIGN KEY (person_id) REFERENCES public.person(id);


--
-- Name: entitlement entitlement_system_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.entitlement
    ADD CONSTRAINT entitlement_system_id_fkey FOREIGN KEY (system_id) REFERENCES public.target_system(id);


--
-- Name: external_account external_account_person_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.external_account
    ADD CONSTRAINT external_account_person_id_fkey FOREIGN KEY (person_id) REFERENCES public.person(id);


--
-- Name: external_account external_account_system_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.external_account
    ADD CONSTRAINT external_account_system_id_fkey FOREIGN KEY (system_id) REFERENCES public.target_system(id);


--
-- Name: external_object external_object_system_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.external_object
    ADD CONSTRAINT external_object_system_id_fkey FOREIGN KEY (system_id) REFERENCES public.target_system(id);


--
-- Name: governance_request governance_request_decided_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.governance_request
    ADD CONSTRAINT governance_request_decided_by_fkey FOREIGN KEY (decided_by) REFERENCES public.person(id);


--
-- Name: governance_request governance_request_entitlement_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.governance_request
    ADD CONSTRAINT governance_request_entitlement_id_fkey FOREIGN KEY (entitlement_id) REFERENCES public.entitlement(id);


--
-- Name: governance_request governance_request_initiated_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.governance_request
    ADD CONSTRAINT governance_request_initiated_by_fkey FOREIGN KEY (initiated_by) REFERENCES public.person(id);


--
-- Name: governance_request governance_request_system_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.governance_request
    ADD CONSTRAINT governance_request_system_id_fkey FOREIGN KEY (system_id) REFERENCES public.target_system(id);


--
-- Name: mcp_idempotency mcp_idempotency_credential_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.mcp_idempotency
    ADD CONSTRAINT mcp_idempotency_credential_id_fkey FOREIGN KEY (credential_id) REFERENCES public.agent_token(id) ON DELETE CASCADE;


--
-- Name: notification notification_recipient_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.notification
    ADD CONSTRAINT notification_recipient_id_fkey FOREIGN KEY (recipient_id) REFERENCES public.person(id);


--
-- Name: offboarding_plan offboarding_plan_approved_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.offboarding_plan
    ADD CONSTRAINT offboarding_plan_approved_by_fkey FOREIGN KEY (approved_by) REFERENCES public.person(id);


--
-- Name: offboarding_plan offboarding_plan_blocked_person_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.offboarding_plan
    ADD CONSTRAINT offboarding_plan_blocked_person_id_fkey FOREIGN KEY (blocked_person_id) REFERENCES public.person(id);


--
-- Name: offboarding_plan offboarding_plan_closed_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.offboarding_plan
    ADD CONSTRAINT offboarding_plan_closed_by_fkey FOREIGN KEY (closed_by) REFERENCES public.person(id);


--
-- Name: offboarding_plan offboarding_plan_initiated_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.offboarding_plan
    ADD CONSTRAINT offboarding_plan_initiated_by_fkey FOREIGN KEY (initiated_by) REFERENCES public.person(id);


--
-- Name: offboarding_plan offboarding_plan_person_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.offboarding_plan
    ADD CONSTRAINT offboarding_plan_person_id_fkey FOREIGN KEY (person_id) REFERENCES public.person(id);


--
-- Name: offboarding_plan offboarding_plan_request_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.offboarding_plan
    ADD CONSTRAINT offboarding_plan_request_id_fkey FOREIGN KEY (request_id) REFERENCES public.request(id);


--
-- Name: outbox_task outbox_task_drift_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outbox_task
    ADD CONSTRAINT outbox_task_drift_event_id_fkey FOREIGN KEY (drift_event_id) REFERENCES public.drift_event(id);


--
-- Name: outbox_task outbox_task_entitlement_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outbox_task
    ADD CONSTRAINT outbox_task_entitlement_id_fkey FOREIGN KEY (entitlement_id) REFERENCES public.entitlement(id);


--
-- Name: outbox_task outbox_task_grant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outbox_task
    ADD CONSTRAINT outbox_task_grant_id_fkey FOREIGN KEY (grant_id) REFERENCES public.access_grant(id);


--
-- Name: outbox_task outbox_task_notification_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outbox_task
    ADD CONSTRAINT outbox_task_notification_id_fkey FOREIGN KEY (notification_id) REFERENCES public.notification(id);


--
-- Name: outbox_task outbox_task_person_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outbox_task
    ADD CONSTRAINT outbox_task_person_id_fkey FOREIGN KEY (person_id) REFERENCES public.person(id);


--
-- Name: outbox_task outbox_task_requested_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outbox_task
    ADD CONSTRAINT outbox_task_requested_by_fkey FOREIGN KEY (requested_by) REFERENCES public.person(id);


--
-- Name: outbox_task outbox_task_system_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.outbox_task
    ADD CONSTRAINT outbox_task_system_id_fkey FOREIGN KEY (system_id) REFERENCES public.target_system(id);


--
-- Name: person person_merged_into_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.person
    ADD CONSTRAINT person_merged_into_fkey FOREIGN KEY (merged_into) REFERENCES public.person(id);


--
-- Name: person person_owner_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.person
    ADD CONSTRAINT person_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES public.person(id);


--
-- Name: recertification_campaign recertification_campaign_created_by_person_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.recertification_campaign
    ADD CONSTRAINT recertification_campaign_created_by_person_id_fkey FOREIGN KEY (created_by_person_id) REFERENCES public.person(id);


--
-- Name: recertification_campaign recertification_campaign_entitlement_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.recertification_campaign
    ADD CONSTRAINT recertification_campaign_entitlement_id_fkey FOREIGN KEY (entitlement_id) REFERENCES public.entitlement(id) ON DELETE CASCADE;


--
-- Name: recertification_campaign recertification_campaign_system_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.recertification_campaign
    ADD CONSTRAINT recertification_campaign_system_id_fkey FOREIGN KEY (system_id) REFERENCES public.target_system(id);


--
-- Name: recertification_item recertification_item_campaign_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.recertification_item
    ADD CONSTRAINT recertification_item_campaign_id_fkey FOREIGN KEY (campaign_id) REFERENCES public.recertification_campaign(id) ON DELETE CASCADE;


--
-- Name: recertification_item recertification_item_decided_by_person_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.recertification_item
    ADD CONSTRAINT recertification_item_decided_by_person_id_fkey FOREIGN KEY (decided_by_person_id) REFERENCES public.person(id);


--
-- Name: recertification_item recertification_item_entitlement_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.recertification_item
    ADD CONSTRAINT recertification_item_entitlement_id_fkey FOREIGN KEY (entitlement_id) REFERENCES public.entitlement(id);


--
-- Name: recertification_item recertification_item_grant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.recertification_item
    ADD CONSTRAINT recertification_item_grant_id_fkey FOREIGN KEY (grant_id) REFERENCES public.access_grant(id);


--
-- Name: recertification_item recertification_item_person_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.recertification_item
    ADD CONSTRAINT recertification_item_person_id_fkey FOREIGN KEY (person_id) REFERENCES public.person(id);


--
-- Name: reconcile_run reconcile_run_system_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.reconcile_run
    ADD CONSTRAINT reconcile_run_system_id_fkey FOREIGN KEY (system_id) REFERENCES public.target_system(id);


--
-- Name: request request_author_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.request
    ADD CONSTRAINT request_author_id_fkey FOREIGN KEY (author_id) REFERENCES public.person(id);


--
-- Name: request request_beneficiary_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.request
    ADD CONSTRAINT request_beneficiary_id_fkey FOREIGN KEY (beneficiary_id) REFERENCES public.person(id);


--
-- Name: request request_bundle_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.request
    ADD CONSTRAINT request_bundle_id_fkey FOREIGN KEY (bundle_id) REFERENCES public.access_bundle(id);


--
-- Name: request_item request_item_entitlement_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.request_item
    ADD CONSTRAINT request_item_entitlement_id_fkey FOREIGN KEY (entitlement_id) REFERENCES public.entitlement(id);


--
-- Name: request_item request_item_grant_fk; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.request_item
    ADD CONSTRAINT request_item_grant_fk FOREIGN KEY (grant_id, entitlement_id) REFERENCES public.access_grant(id, entitlement_id);


--
-- Name: request_item request_item_request_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.request_item
    ADD CONSTRAINT request_item_request_id_fkey FOREIGN KEY (request_id) REFERENCES public.request(id) ON DELETE CASCADE;


--
-- Name: service_credential service_credential_external_account_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.service_credential
    ADD CONSTRAINT service_credential_external_account_id_fkey FOREIGN KEY (external_account_id) REFERENCES public.external_account(id);


--
-- Name: service_credential service_credential_grant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.service_credential
    ADD CONSTRAINT service_credential_grant_id_fkey FOREIGN KEY (grant_id) REFERENCES public.access_grant(id);


--
-- Name: service_credential service_credential_issued_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.service_credential
    ADD CONSTRAINT service_credential_issued_by_fkey FOREIGN KEY (issued_by) REFERENCES public.person(id);


--
-- Name: setting setting_updated_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.setting
    ADD CONSTRAINT setting_updated_by_fkey FOREIGN KEY (updated_by) REFERENCES public.person(id);


--
-- Name: ssh_certificate_grant ssh_certificate_grant_grant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ssh_certificate_grant
    ADD CONSTRAINT ssh_certificate_grant_grant_id_fkey FOREIGN KEY (grant_id) REFERENCES public.access_grant(id);


--
-- Name: ssh_certificate_grant ssh_certificate_grant_serial_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ssh_certificate_grant
    ADD CONSTRAINT ssh_certificate_grant_serial_fkey FOREIGN KEY (serial) REFERENCES public.ssh_certificate(serial);


--
-- Name: ssh_certificate ssh_certificate_person_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ssh_certificate
    ADD CONSTRAINT ssh_certificate_person_id_fkey FOREIGN KEY (person_id) REFERENCES public.person(id);


--
-- Name: ssh_certificate ssh_certificate_system_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ssh_certificate
    ADD CONSTRAINT ssh_certificate_system_id_fkey FOREIGN KEY (system_id) REFERENCES public.target_system(id);


--
-- Name: ssh_certificate ssh_certificate_task_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ssh_certificate
    ADD CONSTRAINT ssh_certificate_task_id_fkey FOREIGN KEY (task_id) REFERENCES public.outbox_task(id);


--
-- Name: system_owner system_owner_person_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.system_owner
    ADD CONSTRAINT system_owner_person_id_fkey FOREIGN KEY (person_id) REFERENCES public.person(id);


--
-- Name: system_owner system_owner_system_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.system_owner
    ADD CONSTRAINT system_owner_system_id_fkey FOREIGN KEY (system_id) REFERENCES public.target_system(id) ON DELETE CASCADE;


--
-- Name: vpn_device vpn_device_grant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.vpn_device
    ADD CONSTRAINT vpn_device_grant_id_fkey FOREIGN KEY (grant_id) REFERENCES public.access_grant(id);


--
-- Name: vpn_device vpn_device_person_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.vpn_device
    ADD CONSTRAINT vpn_device_person_id_fkey FOREIGN KEY (person_id) REFERENCES public.person(id);


--
-- Name: vpn_device vpn_device_system_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.vpn_device
    ADD CONSTRAINT vpn_device_system_id_fkey FOREIGN KEY (system_id) REFERENCES public.target_system(id);


--
-- Name: vpn_profile_pickup vpn_profile_pickup_device_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.vpn_profile_pickup
    ADD CONSTRAINT vpn_profile_pickup_device_id_fkey FOREIGN KEY (device_id) REFERENCES public.vpn_device(id);


--
-- Name: vpn_profile_pickup vpn_profile_pickup_person_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.vpn_profile_pickup
    ADD CONSTRAINT vpn_profile_pickup_person_id_fkey FOREIGN KEY (person_id) REFERENCES public.person(id);


--
-- Name: yandex_mdb_creation_claim yandex_mdb_creation_claim_person_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.yandex_mdb_creation_claim
    ADD CONSTRAINT yandex_mdb_creation_claim_person_id_fkey FOREIGN KEY (person_id) REFERENCES public.person(id);


--
-- Name: yandex_mdb_creation_claim yandex_mdb_creation_claim_system_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.yandex_mdb_creation_claim
    ADD CONSTRAINT yandex_mdb_creation_claim_system_id_fkey FOREIGN KEY (system_id) REFERENCES public.target_system(id);


--
-- Name: yandex_mdb_password_state yandex_mdb_password_state_external_account_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.yandex_mdb_password_state
    ADD CONSTRAINT yandex_mdb_password_state_external_account_id_fkey FOREIGN KEY (external_account_id) REFERENCES public.external_account(id) ON DELETE CASCADE;


--
-- Name: FUNCTION advance_head(); Type: ACL; Schema: dopusk_audit; Owner: -
--

REVOKE ALL ON FUNCTION dopusk_audit.advance_head() FROM PUBLIC;


--
-- Name: TABLE audit_event; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT ON TABLE public.audit_event TO dopusk_app;


--
-- Name: FUNCTION prepare_event(); Type: ACL; Schema: dopusk_audit; Owner: -
--

REVOKE ALL ON FUNCTION dopusk_audit.prepare_event() FROM PUBLIC;


--
-- Name: TABLE access_bundle; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.access_bundle TO dopusk_app;


--
-- Name: SEQUENCE access_bundle_id_seq; Type: ACL; Schema: public; Owner: -
--

GRANT USAGE ON SEQUENCE public.access_bundle_id_seq TO dopusk_app;


--
-- Name: TABLE access_bundle_item; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.access_bundle_item TO dopusk_app;


--
-- Name: TABLE access_grant; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.access_grant TO dopusk_app;


--
-- Name: SEQUENCE access_grant_id_seq; Type: ACL; Schema: public; Owner: -
--

GRANT USAGE ON SEQUENCE public.access_grant_id_seq TO dopusk_app;


--
-- Name: TABLE access_grant_source; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.access_grant_source TO dopusk_app;


--
-- Name: SEQUENCE access_grant_source_id_seq; Type: ACL; Schema: public; Owner: -
--

GRANT USAGE ON SEQUENCE public.access_grant_source_id_seq TO dopusk_app;


--
-- Name: TABLE admin_login_token; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.admin_login_token TO dopusk_app;


--
-- Name: TABLE agent_token; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.agent_token TO dopusk_app;


--
-- Name: TABLE application; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.application TO dopusk_app;


--
-- Name: TABLE approval; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.approval TO dopusk_app;


--
-- Name: SEQUENCE approval_id_seq; Type: ACL; Schema: public; Owner: -
--

GRANT USAGE ON SEQUENCE public.approval_id_seq TO dopusk_app;


--
-- Name: SEQUENCE audit_event_id_seq; Type: ACL; Schema: public; Owner: -
--

GRANT USAGE ON SEQUENCE public.audit_event_id_seq TO dopusk_app;


--
-- Name: TABLE auth_account; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.auth_account TO dopusk_app;


--
-- Name: TABLE auth_session; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.auth_session TO dopusk_app;


--
-- Name: TABLE auth_user; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.auth_user TO dopusk_app;


--
-- Name: TABLE auth_verification; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.auth_verification TO dopusk_app;


--
-- Name: TABLE bundle_grant; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.bundle_grant TO dopusk_app;


--
-- Name: SEQUENCE bundle_grant_id_seq; Type: ACL; Schema: public; Owner: -
--

GRANT USAGE ON SEQUENCE public.bundle_grant_id_seq TO dopusk_app;


--
-- Name: TABLE credential_pickup; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.credential_pickup TO dopusk_app;


--
-- Name: TABLE database_password_order; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.database_password_order TO dopusk_app;


--
-- Name: SEQUENCE database_password_order_id_seq; Type: ACL; Schema: public; Owner: -
--

GRANT USAGE ON SEQUENCE public.database_password_order_id_seq TO dopusk_app;


--
-- Name: TABLE database_password_pickup; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.database_password_pickup TO dopusk_app;


--
-- Name: TABLE drift_event; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.drift_event TO dopusk_app;


--
-- Name: SEQUENCE drift_event_id_seq; Type: ACL; Schema: public; Owner: -
--

GRANT USAGE ON SEQUENCE public.drift_event_id_seq TO dopusk_app;


--
-- Name: TABLE entitlement; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.entitlement TO dopusk_app;


--
-- Name: TABLE entitlement_cover; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.entitlement_cover TO dopusk_app;


--
-- Name: SEQUENCE entitlement_id_seq; Type: ACL; Schema: public; Owner: -
--

GRANT USAGE ON SEQUENCE public.entitlement_id_seq TO dopusk_app;


--
-- Name: TABLE entitlement_owner; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.entitlement_owner TO dopusk_app;


--
-- Name: TABLE external_account; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.external_account TO dopusk_app;


--
-- Name: SEQUENCE external_account_id_seq; Type: ACL; Schema: public; Owner: -
--

GRANT USAGE ON SEQUENCE public.external_account_id_seq TO dopusk_app;


--
-- Name: TABLE external_object; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.external_object TO dopusk_app;


--
-- Name: SEQUENCE external_object_id_seq; Type: ACL; Schema: public; Owner: -
--

GRANT USAGE ON SEQUENCE public.external_object_id_seq TO dopusk_app;


--
-- Name: TABLE governance_request; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.governance_request TO dopusk_app;


--
-- Name: SEQUENCE governance_request_id_seq; Type: ACL; Schema: public; Owner: -
--

GRANT USAGE ON SEQUENCE public.governance_request_id_seq TO dopusk_app;


--
-- Name: TABLE kysely_migration; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT ON TABLE public.kysely_migration TO dopusk_app;


--
-- Name: TABLE mcp_idempotency; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.mcp_idempotency TO dopusk_app;


--
-- Name: TABLE notification; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.notification TO dopusk_app;


--
-- Name: SEQUENCE notification_id_seq; Type: ACL; Schema: public; Owner: -
--

GRANT USAGE ON SEQUENCE public.notification_id_seq TO dopusk_app;


--
-- Name: TABLE offboarding_plan; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.offboarding_plan TO dopusk_app;


--
-- Name: SEQUENCE offboarding_plan_id_seq; Type: ACL; Schema: public; Owner: -
--

GRANT USAGE ON SEQUENCE public.offboarding_plan_id_seq TO dopusk_app;


--
-- Name: TABLE outbox_task; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.outbox_task TO dopusk_app;


--
-- Name: SEQUENCE outbox_task_id_seq; Type: ACL; Schema: public; Owner: -
--

GRANT USAGE ON SEQUENCE public.outbox_task_id_seq TO dopusk_app;


--
-- Name: TABLE person; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.person TO dopusk_app;


--
-- Name: SEQUENCE person_id_seq; Type: ACL; Schema: public; Owner: -
--

GRANT USAGE ON SEQUENCE public.person_id_seq TO dopusk_app;


--
-- Name: TABLE recertification_campaign; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.recertification_campaign TO dopusk_app;


--
-- Name: SEQUENCE recertification_campaign_id_seq; Type: ACL; Schema: public; Owner: -
--

GRANT USAGE ON SEQUENCE public.recertification_campaign_id_seq TO dopusk_app;


--
-- Name: TABLE recertification_item; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.recertification_item TO dopusk_app;


--
-- Name: SEQUENCE recertification_item_id_seq; Type: ACL; Schema: public; Owner: -
--

GRANT USAGE ON SEQUENCE public.recertification_item_id_seq TO dopusk_app;


--
-- Name: TABLE reconcile_run; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.reconcile_run TO dopusk_app;


--
-- Name: SEQUENCE reconcile_run_id_seq; Type: ACL; Schema: public; Owner: -
--

GRANT USAGE ON SEQUENCE public.reconcile_run_id_seq TO dopusk_app;


--
-- Name: TABLE request; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.request TO dopusk_app;


--
-- Name: SEQUENCE request_id_seq; Type: ACL; Schema: public; Owner: -
--

GRANT USAGE ON SEQUENCE public.request_id_seq TO dopusk_app;


--
-- Name: TABLE request_item; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.request_item TO dopusk_app;


--
-- Name: SEQUENCE request_item_id_seq; Type: ACL; Schema: public; Owner: -
--

GRANT USAGE ON SEQUENCE public.request_item_id_seq TO dopusk_app;


--
-- Name: TABLE service_credential; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.service_credential TO dopusk_app;


--
-- Name: SEQUENCE service_credential_id_seq; Type: ACL; Schema: public; Owner: -
--

GRANT USAGE ON SEQUENCE public.service_credential_id_seq TO dopusk_app;


--
-- Name: TABLE setting; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.setting TO dopusk_app;


--
-- Name: TABLE ssh_certificate; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT ON TABLE public.ssh_certificate TO dopusk_app;


--
-- Name: TABLE ssh_certificate_grant; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT ON TABLE public.ssh_certificate_grant TO dopusk_app;


--
-- Name: SEQUENCE ssh_certificate_serial_seq; Type: ACL; Schema: public; Owner: -
--

GRANT USAGE ON SEQUENCE public.ssh_certificate_serial_seq TO dopusk_app;


--
-- Name: TABLE system_owner; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.system_owner TO dopusk_app;


--
-- Name: TABLE target_system; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.target_system TO dopusk_app;


--
-- Name: SEQUENCE target_system_id_seq; Type: ACL; Schema: public; Owner: -
--

GRANT USAGE ON SEQUENCE public.target_system_id_seq TO dopusk_app;


--
-- Name: TABLE vpn_device; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.vpn_device TO dopusk_app;


--
-- Name: SEQUENCE vpn_device_id_seq; Type: ACL; Schema: public; Owner: -
--

GRANT USAGE ON SEQUENCE public.vpn_device_id_seq TO dopusk_app;


--
-- Name: TABLE vpn_profile_pickup; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.vpn_profile_pickup TO dopusk_app;


--
-- Name: TABLE yandex_mdb_creation_claim; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.yandex_mdb_creation_claim TO dopusk_app;


--
-- Name: TABLE yandex_mdb_password_state; Type: ACL; Schema: public; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.yandex_mdb_password_state TO dopusk_app;


--
-- PostgreSQL database dump complete
--
