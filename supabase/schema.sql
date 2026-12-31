-- ==============================================================================
-- ResQ Flood Emergency Response Platform: Database Schema
-- Compatible with Supabase PostgreSQL
-- ==============================================================================

-- An older database must be upgraded first. Stop before changing anything.
DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_enum WHERE enumtypid = to_regtype('public.sos_status') AND enumlabel = 'open'
  ) THEN
    RAISE EXCEPTION 'OLD_DATABASE: run migrations/006_sos_source_of_truth.sql first.';
  END IF;
END $$;

-- 1. Enable Required Extensions
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- Note: the auth schema and auth.users belong to Supabase. Never create them here.

-- Close new tables and sequences by default. Some Supabase projects open every new
-- table to anon and authenticated automatically; this turns that off, so a table is
-- reachable from the browser only if rls.sql grants it. The server keeps full access.
-- Applies to objects created by the role running this file (postgres in SQL Editor).
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO service_role;

-- 2. Enumerated Types
DO $$ BEGIN
  CREATE TYPE user_role AS ENUM ('citizen', 'responder', 'admin');
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
  CREATE TYPE severity_level AS ENUM ('critical', 'high', 'medium', 'low');
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
  CREATE TYPE priority_level AS ENUM ('critical', 'high', 'medium', 'low');
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
  -- The only list of rescue stages, in order. The app uses the same names.
  CREATE TYPE sos_status AS ENUM ('WAITING', 'ACCEPTED', 'ON_THE_WAY', 'ARRIVED', 'RESCUED', 'RESOLVED');
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
  CREATE TYPE shelter_status AS ENUM ('open', 'near_capacity', 'full', 'closed');
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;

DO $$ BEGIN
  CREATE TYPE road_status AS ENUM ('impassable', 'waterlogged', 'caution', 'clear');
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;

-- 3. SOS Sequence and Identifier Generator (e.g. FQ1024)
CREATE SEQUENCE IF NOT EXISTS sos_id_seq START WITH 1024 INCREMENT BY 1;

CREATE OR REPLACE FUNCTION public.generate_sos_id()
RETURNS text
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  RETURN 'FQ' || nextval('public.sos_id_seq')::text;
END;
$$;

-- 4. Timestamp Automatic Updater
CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- ==============================================================================
-- 5. Core Tables
-- ==============================================================================

-- Table: profiles (Extends auth.users with operational roles & agency details)
CREATE TABLE IF NOT EXISTS profiles (
  id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  role user_role NOT NULL DEFAULT 'citizen',
  full_name text NOT NULL,
  phone text,
  email text,
  agency_name text, -- e.g. NDRF, GHMC DRF, SDRF
  is_available boolean NOT NULL DEFAULT true,
  current_lat double precision,
  current_lng double precision,
  phone_verified boolean NOT NULL DEFAULT false,
  sms_enabled boolean NOT NULL DEFAULT true,
  language text CHECK (language IN ('en', 'te', 'hi')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Table: sos_requests (Distress requests from citizens; deterministic FQ sequence ID)
CREATE TABLE IF NOT EXISTS sos_requests (
  id text PRIMARY KEY DEFAULT generate_sos_id(),
  client_request_id uuid,       -- made on the phone, so the same SOS sent twice is one row
  citizen_id uuid REFERENCES profiles(id) ON DELETE SET NULL,
  citizen_name text NOT NULL,
  citizen_phone text NOT NULL,
  priority priority_level NOT NULL DEFAULT 'high',
  status sos_status NOT NULL DEFAULT 'WAITING',
  emergency_type text NOT NULL, -- e.g. 'Trapped in House', 'Medical Emergency', 'Roof Rescue'
  people_count integer NOT NULL DEFAULT 1 CHECK (people_count > 0),
  anyone_injured boolean NOT NULL DEFAULT false,
  special_needs text,           -- e.g. 'Elderly, Infant, Diabetic'
  latitude double precision NOT NULL,   -- 'NaN' = no pin was given, only the words in address
  longitude double precision NOT NULL,
  location_source text NOT NULL DEFAULT 'unknown'  -- how the place was found
    CHECK (location_source IN ('gps', 'pin', 'words', 'unknown')),
  address text NOT NULL,
  landmark text,
  assigned_responder_id uuid REFERENCES profiles(id) ON DELETE SET NULL,
  responder_notes text,
  photo_url text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);

-- For a database made before migration 007. On a new one this changes nothing.
ALTER TABLE sos_requests ADD COLUMN IF NOT EXISTS location_source text NOT NULL DEFAULT 'unknown'
    CHECK (location_source IN ('gps', 'pin', 'words', 'unknown'));

-- Table: sos_status_log (Audit trail & lifecycle milestones for distress incidents)
CREATE TABLE IF NOT EXISTS sos_status_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sos_id text NOT NULL REFERENCES sos_requests(id) ON DELETE CASCADE,
  status sos_status NOT NULL,
  message text NOT NULL,
  changed_by uuid REFERENCES profiles(id) ON DELETE SET NULL,
  photo_url text,
  responder_info jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_sos_status_log_sos_id ON sos_status_log(sos_id);

-- Table: flood_zones (Monitored inundation areas with GeoJSON boundaries)
CREATE TABLE IF NOT EXISTS flood_zones (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  zone_code text UNIQUE NOT NULL, -- e.g. 'FZ-HYD-01'
  name text NOT NULL,
  severity severity_level NOT NULL DEFAULT 'medium',
  water_level_meters numeric(4,2) NOT NULL DEFAULT 0.00,
  danger_threshold_meters numeric(4,2) NOT NULL DEFAULT 2.50,
  evacuation_status text NOT NULL DEFAULT 'Monitoring',
  description text,
  boundary_geojson jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Table: safe_zones (High-ground safe sectors and elevated assembly points)
CREATE TABLE IF NOT EXISTS safe_zones (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  elevation_meters numeric(6,2) DEFAULT 540.00,
  capacity integer DEFAULT 1000,
  area text NOT NULL,
  geometry jsonb NOT NULL,
  description text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Table: shelters (Designated relief shelters with capacity & occupancy metrics)
CREATE TABLE IF NOT EXISTS shelters (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  address text NOT NULL,
  latitude double precision NOT NULL,
  longitude double precision NOT NULL,
  capacity integer NOT NULL CHECK (capacity > 0),
  occupancy integer NOT NULL DEFAULT 0 CHECK (occupancy >= 0),
  status shelter_status NOT NULL DEFAULT 'open',
  contact_person text NOT NULL,
  contact_phone text NOT NULL,
  supplies jsonb NOT NULL DEFAULT '{"food": true, "water": true, "medical": true, "power_backup": true}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Table: hospitals (Emergency triage and trauma facilities)
CREATE TABLE IF NOT EXISTS hospitals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  address text NOT NULL,
  latitude double precision NOT NULL,
  longitude double precision NOT NULL,
  emergency_available boolean NOT NULL DEFAULT true,
  icu_beds_available integer NOT NULL DEFAULT 0 CHECK (icu_beds_available >= 0),
  general_beds_available integer NOT NULL DEFAULT 0 CHECK (general_beds_available >= 0),
  ambulance_available boolean NOT NULL DEFAULT true,
  contact_phone text NOT NULL,
  phone text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Table: blocked_roads (Impassable or waterlogged road segments)
CREATE TABLE IF NOT EXISTS blocked_roads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  road_name text NOT NULL,
  area text NOT NULL,
  status road_status NOT NULL DEFAULT 'impassable',
  severity severity_level NOT NULL DEFAULT 'high',
  latitude double precision NOT NULL,
  longitude double precision NOT NULL,
  reason text NOT NULL,
  reported_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Table: alerts (Broadcast emergency warnings issued by command center)
CREATE TABLE IF NOT EXISTS alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL,
  message text NOT NULL,
  severity severity_level NOT NULL DEFAULT 'high',
  affected_areas text[] NOT NULL DEFAULT '{}',
  is_active boolean NOT NULL DEFAULT true,
  issued_by uuid REFERENCES profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz
);

-- Table: notifications (User-directed alerts and lifecycle updates)
CREATE TABLE IF NOT EXISTS notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  title text NOT NULL,
  message text NOT NULL,
  type text NOT NULL DEFAULT 'sos_update',
  is_read boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Table: sms_logs (Outbound SMS notification audit log for SOS lifecycle)
CREATE TABLE IF NOT EXISTS sms_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid REFERENCES profiles(id) ON DELETE SET NULL,
  sos_id text REFERENCES sos_requests(id) ON DELETE SET NULL,
  phone_masked text NOT NULL,
  event_type text NOT NULL,
  provider text NOT NULL,
  provider_request_id text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed', 'skipped')),
  error_code text,
  created_at timestamptz DEFAULT now(),
  sent_at timestamptz
);

-- ==============================================================================
-- 6. Indexes for Performance
-- ==============================================================================
CREATE INDEX IF NOT EXISTS idx_profiles_role ON profiles(role);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sos_client_request_id ON sos_requests(client_request_id);
CREATE INDEX IF NOT EXISTS idx_sos_status ON sos_requests(status);
CREATE INDEX IF NOT EXISTS idx_sos_priority ON sos_requests(priority);
CREATE INDEX IF NOT EXISTS idx_sos_citizen ON sos_requests(citizen_id);
CREATE INDEX IF NOT EXISTS idx_sos_assigned ON sos_requests(assigned_responder_id);
CREATE INDEX IF NOT EXISTS idx_flood_zones_severity ON flood_zones(severity);
CREATE INDEX IF NOT EXISTS idx_shelters_status ON shelters(status);
CREATE INDEX IF NOT EXISTS idx_blocked_roads_status ON blocked_roads(status);
CREATE INDEX IF NOT EXISTS idx_alerts_active ON alerts(is_active);
CREATE INDEX IF NOT EXISTS idx_notifications_user_read ON notifications(user_id, is_read);
CREATE INDEX IF NOT EXISTS idx_sms_logs_user_id ON sms_logs(user_id);
CREATE INDEX IF NOT EXISTS idx_sms_logs_sos_id ON sms_logs(sos_id);
CREATE INDEX IF NOT EXISTS idx_sms_logs_created_at_desc ON sms_logs(created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sms_logs_unique_pending_sent ON sms_logs(sos_id, event_type) WHERE status IN ('pending', 'sent');

-- ==============================================================================
-- 7. Update Triggers
-- ==============================================================================
DROP TRIGGER IF EXISTS trg_profiles_updated_at ON profiles;
CREATE TRIGGER trg_profiles_updated_at BEFORE UPDATE ON profiles
FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

DROP TRIGGER IF EXISTS trg_sos_updated_at ON sos_requests;
CREATE TRIGGER trg_sos_updated_at BEFORE UPDATE ON sos_requests
FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

DROP TRIGGER IF EXISTS trg_flood_zones_updated_at ON flood_zones;
CREATE TRIGGER trg_flood_zones_updated_at BEFORE UPDATE ON flood_zones
FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

DROP TRIGGER IF EXISTS trg_shelters_updated_at ON shelters;
CREATE TRIGGER trg_shelters_updated_at BEFORE UPDATE ON shelters
FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

DROP TRIGGER IF EXISTS trg_hospitals_updated_at ON hospitals;
CREATE TRIGGER trg_hospitals_updated_at BEFORE UPDATE ON hospitals
FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

DROP TRIGGER IF EXISTS trg_blocked_roads_updated_at ON blocked_roads;
CREATE TRIGGER trg_blocked_roads_updated_at BEFORE UPDATE ON blocked_roads
FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- ==============================================================================
-- 8. Enable Realtime Publications (Task 6)
-- ==============================================================================
-- Adds each table only if it is not already published, so this file can be re-run.
DO $$
DECLARE
  t text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    FOREACH t IN ARRAY ARRAY['sos_requests', 'alerts', 'notifications', 'sms_logs'] LOOP
      IF NOT EXISTS (
        SELECT 1 FROM pg_publication_tables
        WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = t
      ) THEN
        EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I', t);
      END IF;
    END LOOP;
  END IF;
END $$;

ALTER TABLE sos_requests REPLICA IDENTITY FULL;
ALTER TABLE alerts REPLICA IDENTITY FULL;
ALTER TABLE notifications REPLICA IDENTITY FULL;
ALTER TABLE sms_logs REPLICA IDENTITY FULL;

-- ==============================================================================
-- 9. Automatic Profile Creation on Supabase Auth Sign Up (Task 1)
-- ==============================================================================
-- raw_user_meta_data is written by the person signing up, so it is never trusted for
-- the role: every sign-up is a citizen. Promote responders and admins from the server
-- or the SQL Editor.
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger AS $$
BEGIN
  INSERT INTO public.profiles (id, email, full_name, phone, role)
  VALUES (
    new.id,
    new.email,
    COALESCE(
      NULLIF(trim(new.raw_user_meta_data->>'full_name'), ''),
      NULLIF(split_part(new.email, '@', 1), ''),
      'Citizen'
    ),
    COALESCE(NULLIF(trim(new.raw_user_meta_data->>'phone'), ''), NULLIF(new.phone, '')),
    'citizen'::public.user_role
  )
  ON CONFLICT (id) DO UPDATE SET
    email = EXCLUDED.email,
    phone = COALESCE(public.profiles.phone, EXCLUDED.phone);
  RETURN new;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = '';

-- OR REPLACE instead of DROP: we do not own auth.users, so we may not drop from it.
CREATE OR REPLACE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();

-- Role lock: only the server (service_role) or the SQL Editor (postgres) may set or
-- change a role. This is a second lock behind the grants in rls.sql, so a grant or
-- policy added by mistake later still cannot let a user promote themselves.
-- Must stay SECURITY INVOKER (the default), so current_user is the real caller.
CREATE OR REPLACE FUNCTION public.guard_profile_role()
RETURNS trigger AS $$
BEGIN
  IF current_user IN ('postgres', 'service_role', 'supabase_admin') THEN
    RETURN NEW;
  END IF;

  IF (TG_OP = 'INSERT' AND NEW.role <> 'citizen')
     OR (TG_OP = 'UPDATE' AND NEW.role IS DISTINCT FROM OLD.role) THEN
    RAISE EXCEPTION 'ROLE_CHANGE_FORBIDDEN: Only the server can set or change a role.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = '';

DROP TRIGGER IF EXISTS trg_guard_profile_role ON profiles;
CREATE TRIGGER trg_guard_profile_role
  BEFORE INSERT OR UPDATE ON profiles
  FOR EACH ROW EXECUTE FUNCTION public.guard_profile_role();

-- ==============================================================================
-- 10. SOS Status Guard
-- ==============================================================================
-- One step forward at a time. This is the last line of defence, even for the server.
CREATE OR REPLACE FUNCTION public.guard_sos_status_transition()
RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  v_order public.sos_status[] := enum_range(NULL::public.sos_status);
BEGIN
  IF NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;
  IF array_position(v_order, NEW.status) = array_position(v_order, OLD.status) + 1 THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'INVALID_STATUS_TRANSITION: Cannot change % from % to %', OLD.id, OLD.status, NEW.status;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_sos_status ON public.sos_requests;
CREATE TRIGGER trg_guard_sos_status
  BEFORE UPDATE OF status ON public.sos_requests
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_sos_status_transition();

-- ==============================================================================
-- 11. SOS Functions (how the server creates an SOS and changes its status)
-- ==============================================================================
-- Each one saves the SOS and its history row together, so one never exists without
-- the other. They run with the rights of the caller, and only the server may call them.
-- They answer {"result": "OK" or a reason, "sos": the row}.

-- Two versions of create_sos would make every call ambiguous, so the one from before
-- migration 007 goes first.
DROP FUNCTION IF EXISTS public.create_sos(uuid, uuid, text, text, text, text, integer, boolean, text, double precision, double precision, text, text);

CREATE OR REPLACE FUNCTION public.create_sos(
  p_client_request_id uuid,
  p_citizen_id uuid,
  p_citizen_name text,
  p_citizen_phone text,
  p_priority text,
  p_emergency_type text,
  p_people_count integer,
  p_anyone_injured boolean,
  p_special_needs text,
  p_latitude double precision,
  p_longitude double precision,
  p_address text,
  p_landmark text,
  p_location_source text DEFAULT 'unknown'
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  v_sos public.sos_requests;
BEGIN
  -- Looking first avoids using up an SOS number for a repeat.
  SELECT * INTO v_sos FROM public.sos_requests WHERE client_request_id = p_client_request_id;

  IF NOT FOUND THEN
    INSERT INTO public.sos_requests (
      client_request_id, citizen_id, citizen_name, citizen_phone, priority, emergency_type,
      people_count, anyone_injured, special_needs, latitude, longitude, address, landmark,
      location_source
    ) VALUES (
      p_client_request_id, p_citizen_id, p_citizen_name, p_citizen_phone,
      p_priority::public.priority_level, p_emergency_type,
      p_people_count, p_anyone_injured, p_special_needs, p_latitude, p_longitude, p_address, p_landmark,
      COALESCE(p_location_source, 'unknown')
    )
    ON CONFLICT (client_request_id) DO NOTHING
    RETURNING * INTO v_sos;

    IF FOUND THEN
      INSERT INTO public.sos_status_log (sos_id, status, message, changed_by)
      VALUES (v_sos.id, v_sos.status, 'SOS request received and waiting for a responder.', p_citizen_id);
      RETURN jsonb_build_object('result', 'OK', 'sos', to_jsonb(v_sos));
    END IF;

    -- The same request arrived twice at the same moment and the other one won.
    SELECT * INTO v_sos FROM public.sos_requests WHERE client_request_id = p_client_request_id;
  END IF;

  -- Never show one person's SOS to another.
  IF v_sos.citizen_id IS DISTINCT FROM p_citizen_id THEN
    RETURN jsonb_build_object('result', 'REQUEST_ID_IN_USE');
  END IF;
  RETURN jsonb_build_object('result', 'ALREADY_SAVED', 'sos', to_jsonb(v_sos));
END;
$$;

CREATE OR REPLACE FUNCTION public.claim_sos(
  p_sos_id text,
  p_responder_id uuid,
  p_notes text,
  p_message text,
  p_responder_info jsonb
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  v_sos public.sos_requests;
BEGIN
  -- One conditional update decides the winner. Postgres lets only one through.
  UPDATE public.sos_requests
  SET status = 'ACCEPTED', assigned_responder_id = p_responder_id, responder_notes = p_notes
  WHERE id = p_sos_id AND status = 'WAITING' AND assigned_responder_id IS NULL
  RETURNING * INTO v_sos;

  IF NOT FOUND THEN
    SELECT * INTO v_sos FROM public.sos_requests WHERE id = p_sos_id;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('result', 'NOT_FOUND');
    END IF;
    RETURN jsonb_build_object('result', 'CONFLICT', 'sos', to_jsonb(v_sos));
  END IF;

  INSERT INTO public.sos_status_log (sos_id, status, message, changed_by, responder_info)
  VALUES (v_sos.id, v_sos.status, p_message, p_responder_id, p_responder_info);
  RETURN jsonb_build_object('result', 'OK', 'sos', to_jsonb(v_sos));
END;
$$;

-- Assign, reassign or unassign (p_responder_id NULL). The status never changes here.
-- p_expected_responder_id is who the admin saw on the screen, so an admin cannot
-- overwrite a claim that happened a second earlier without knowing.
CREATE OR REPLACE FUNCTION public.assign_sos(
  p_sos_id text,
  p_responder_id uuid,
  p_expected_responder_id uuid,
  p_admin_id uuid,
  p_notes text,
  p_message text,
  p_responder_info jsonb
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  v_sos public.sos_requests;
  v_result text;
BEGIN
  SELECT * INTO v_sos FROM public.sos_requests WHERE id = p_sos_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('result', 'NOT_FOUND');
  END IF;

  v_result := CASE
    WHEN v_sos.status = 'RESOLVED' THEN 'CLOSED'
    WHEN v_sos.assigned_responder_id IS DISTINCT FROM p_expected_responder_id THEN 'CONFLICT'
    WHEN v_sos.assigned_responder_id IS NOT DISTINCT FROM p_responder_id THEN 'NO_CHANGE'
    -- A rescue that has started must always have a responder. Reassign it instead.
    WHEN p_responder_id IS NULL AND v_sos.status <> 'WAITING' THEN 'ALREADY_ACCEPTED'
    WHEN p_responder_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM public.profiles WHERE id = p_responder_id AND role = 'responder'
    ) THEN 'RESPONDER_NOT_FOUND'
  END;
  IF v_result IS NOT NULL THEN
    RETURN jsonb_build_object('result', v_result, 'sos', to_jsonb(v_sos));
  END IF;

  UPDATE public.sos_requests
  SET assigned_responder_id = p_responder_id, responder_notes = p_notes
  WHERE id = p_sos_id
  RETURNING * INTO v_sos;

  INSERT INTO public.sos_status_log (sos_id, status, message, changed_by, responder_info)
  VALUES (v_sos.id, v_sos.status, p_message, p_admin_id, p_responder_info);
  RETURN jsonb_build_object('result', 'OK', 'sos', to_jsonb(v_sos));
END;
$$;

-- p_next_status NULL adds a note to the history without changing the status.
CREATE OR REPLACE FUNCTION public.update_sos_status(
  p_sos_id text,
  p_next_status text,
  p_changed_by uuid,
  p_is_admin boolean,
  p_message text,
  p_photo_url text,
  p_responder_info jsonb
)
RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  v_sos public.sos_requests;
  v_order public.sos_status[] := enum_range(NULL::public.sos_status);
  v_next public.sos_status := p_next_status::public.sos_status;
  v_result text;
BEGIN
  -- FOR UPDATE makes a second change wait until this one is finished.
  SELECT * INTO v_sos FROM public.sos_requests WHERE id = p_sos_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('result', 'NOT_FOUND');
  END IF;

  v_result := CASE
    WHEN NOT p_is_admin AND v_sos.assigned_responder_id IS DISTINCT FROM p_changed_by THEN 'NOT_ASSIGNED'
    WHEN v_sos.status = 'RESOLVED' THEN 'CLOSED'
    WHEN v_next IS NOT NULL
      AND array_position(v_order, v_next) <> array_position(v_order, v_sos.status) + 1 THEN 'INVALID_TRANSITION'
    WHEN v_next IS NOT NULL AND v_sos.assigned_responder_id IS NULL THEN 'NO_RESPONDER'
  END;
  IF v_result IS NOT NULL THEN
    RETURN jsonb_build_object('result', v_result, 'sos', to_jsonb(v_sos));
  END IF;

  UPDATE public.sos_requests
  SET status = COALESCE(v_next, status),
      resolved_at = CASE WHEN v_next = 'RESOLVED' THEN now() ELSE resolved_at END,
      -- Keep the citizen's own photo. Later photos stay in the history.
      photo_url = COALESCE(photo_url, p_photo_url)
  WHERE id = p_sos_id
  RETURNING * INTO v_sos;

  INSERT INTO public.sos_status_log (sos_id, status, message, changed_by, photo_url, responder_info)
  VALUES (v_sos.id, v_sos.status, p_message, p_changed_by, p_photo_url, p_responder_info);
  RETURN jsonb_build_object('result', 'OK', 'sos', to_jsonb(v_sos));
END;
$$;

-- Postgres lets everyone call a new function, and Supabase may add its own grants.
-- Take all of that back, then let in only the server.
REVOKE ALL ON FUNCTION
  public.guard_sos_status_transition(),
  public.generate_sos_id(),
  public.create_sos(uuid, uuid, text, text, text, text, integer, boolean, text, double precision, double precision, text, text, text),
  public.claim_sos(text, uuid, text, text, jsonb),
  public.assign_sos(text, uuid, uuid, uuid, text, text, jsonb),
  public.update_sos_status(text, text, uuid, boolean, text, text, jsonb)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  public.guard_sos_status_transition(),
  public.generate_sos_id(),
  public.create_sos(uuid, uuid, text, text, text, text, integer, boolean, text, double precision, double precision, text, text, text),
  public.claim_sos(text, uuid, text, text, jsonb),
  public.assign_sos(text, uuid, uuid, uuid, text, text, jsonb),
  public.update_sos_status(text, text, uuid, boolean, text, text, jsonb)
TO service_role;

-- ==============================================================================
-- 12. Photo Bucket
-- ==============================================================================
-- Left alone if it already exists. Public: anyone who has a photo's link can open it.
INSERT INTO storage.buckets (id, name, public)
VALUES ('sos-photos', 'sos-photos', true)
ON CONFLICT (id) DO NOTHING;
