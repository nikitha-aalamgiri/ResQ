-- ==============================================================================
-- Migration: 007_location_source.sql
-- Remembers how the place in an SOS was found:
--   gps     - the phone's GPS
--   pin     - the person placed the pin by hand
--   words   - no pin, only a typed address or landmark
--   unknown - every SOS from before this migration, or from an old app version
--
-- Needs migration 006. Run it BEFORE the new server code goes live: the older server
-- code keeps working after it, but the new code cannot save an SOS without it.
--
-- All or nothing: if any line fails, nothing is changed. If the SQL Editor shows an
-- error, run ROLLBACK; and nothing was saved. Running it a second time is harmless.
-- ==============================================================================
BEGIN;

-- ==== STEP 1: is 006 there? ===================================================
DO $$ BEGIN
  IF to_regclass('public.sos_requests') IS NULL OR NOT EXISTS (
    SELECT 1 FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = 'create_sos'
  ) THEN
    RAISE EXCEPTION 'MIGRATION_007_STOPPED: run 006_sos_source_of_truth.sql first.';
  END IF;
END $$;

-- ==== STEP 2: the new column ==================================================
-- The default fills every existing row with "unknown" and changes nothing else in it.
ALTER TABLE public.sos_requests ADD COLUMN IF NOT EXISTS location_source text NOT NULL DEFAULT 'unknown'
    CHECK (location_source IN ('gps', 'pin', 'words', 'unknown'));

-- ==== STEP 3: replace create_sos ==============================================
-- A new parameter makes a NEW function in Postgres, next to the old one. Supabase could
-- then not tell which one a call means, and no SOS would be saved. So the old one is
-- removed here, in the same transaction. The default keeps older server code working.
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

-- Dropping it also dropped its access rules. Only the server may call it.
REVOKE ALL ON FUNCTION
  public.create_sos(uuid, uuid, text, text, text, text, integer, boolean, text, double precision, double precision, text, text, text)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  public.create_sos(uuid, uuid, text, text, text, text, integer, boolean, text, double precision, double precision, text, text, text)
TO service_role;

-- Tell the Supabase API to notice the new column and function now.
NOTIFY pgrst, 'reload schema';

COMMIT;
