-- ==============================================================================
-- Migration: 006_sos_source_of_truth.sql
-- Makes PostgreSQL the only home of SOS requests and their status history.
--
-- For a database that was set up BEFORE this file existed. A fresh install gets the
-- same result from schema.sql + rls.sql and does not need it.
--
-- All or nothing: everything runs in one transaction, so if any line fails, nothing
-- is changed. If the SQL Editor shows an error, run ROLLBACK; and nothing was saved.
-- Running it a second time is harmless, until 007 has run. After that it stops by itself.
-- ==============================================================================
BEGIN;

-- After 007 this file would bring back the old create_sos next to the new one, and then
-- no SOS could be saved. (Added with 007. It changes nothing for a database that ran 006.)
DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = to_regclass('public.sos_requests') AND attname = 'location_source' AND NOT attisdropped
  ) THEN
    RAISE EXCEPTION 'MIGRATION_006_NOT_NEEDED: this database is already newer (007). Nothing was changed.';
  END IF;
END $$;

-- Nobody may add or change an SOS while this runs. Reading may wait a moment too.
LOCK TABLE public.sos_requests, public.sos_status_log IN SHARE ROW EXCLUSIVE MODE;

-- ==== STEP 1: one list of status names ========================================
-- open -> WAITING, assigned -> ACCEPTED, in_progress -> ON_THE_WAY, resolved -> RESOLVED.
-- "cancelled" goes away. If a row uses it, stop: a person has to decide about that row.
DO $$
DECLARE
  v_unknown text;
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_enum
    WHERE enumtypid = 'public.sos_status'::regtype AND enumlabel = 'open'
  ) THEN
    SELECT string_agg(id || ' (' || status::text || ')', ', ') INTO v_unknown
    FROM public.sos_requests
    WHERE status::text NOT IN ('open', 'assigned', 'in_progress', 'resolved');
    IF v_unknown IS NOT NULL THEN
      RAISE EXCEPTION 'MIGRATION_006_STOPPED: no new status name for: %', v_unknown;
    END IF;

    -- Postgres will not change a column type while a trigger or a policy uses it.
    -- Both are created again in steps 2 and 3.
    DROP TRIGGER IF EXISTS trg_guard_sos_status ON public.sos_requests;
    DROP POLICY IF EXISTS "Responders can view open or self-assigned SOS requests" ON public.sos_requests;
    ALTER TABLE public.sos_requests ALTER COLUMN status DROP DEFAULT;

    ALTER TYPE public.sos_status RENAME TO sos_status_old;
    CREATE TYPE public.sos_status AS ENUM
      ('WAITING', 'ACCEPTED', 'ON_THE_WAY', 'ARRIVED', 'RESCUED', 'RESOLVED');

    ALTER TABLE public.sos_requests ALTER COLUMN status TYPE public.sos_status USING (
      CASE status::text
        WHEN 'open' THEN 'WAITING'
        WHEN 'assigned' THEN 'ACCEPTED'
        WHEN 'in_progress' THEN 'ON_THE_WAY'
        WHEN 'resolved' THEN 'RESOLVED'
      END
    )::public.sos_status;
    ALTER TABLE public.sos_requests ALTER COLUMN status SET DEFAULT 'WAITING';

    DROP TYPE public.sos_status_old;
  END IF;

  -- The history used free text. It now uses the same list.
  IF (SELECT atttypid FROM pg_attribute
      WHERE attrelid = 'public.sos_status_log'::regclass AND attname = 'status') = 'text'::regtype THEN
    SELECT string_agg(DISTINCT status, ', ') INTO v_unknown
    FROM public.sos_status_log
    WHERE upper(status) NOT IN ('OPEN', 'ASSIGNED', 'IN_PROGRESS',
      'WAITING', 'ACCEPTED', 'ON_THE_WAY', 'ARRIVED', 'RESCUED', 'RESOLVED');
    IF v_unknown IS NOT NULL THEN
      RAISE EXCEPTION 'MIGRATION_006_STOPPED: no new status name in the history for: %', v_unknown;
    END IF;

    ALTER TABLE public.sos_status_log ALTER COLUMN status TYPE public.sos_status USING (
      CASE upper(status)
        WHEN 'OPEN' THEN 'WAITING'
        WHEN 'ASSIGNED' THEN 'ACCEPTED'
        WHEN 'IN_PROGRESS' THEN 'ON_THE_WAY'
        ELSE upper(status)
      END
    )::public.sos_status;
  END IF;
END $$;

-- ==== STEP 2: status guard ====================================================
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

-- ==== STEP 3: access rule =====================================================
DROP POLICY IF EXISTS "Responders can view open or self-assigned SOS requests" ON public.sos_requests;
DROP POLICY IF EXISTS "Responders can view waiting or self-assigned SOS requests" ON public.sos_requests;
CREATE POLICY "Responders can view waiting or self-assigned SOS requests"
ON public.sos_requests FOR SELECT
USING (
  public.is_responder() AND (status = 'WAITING' OR assigned_responder_id = auth.uid())
);

-- ==== STEP 4: new columns =====================================================
-- client_request_id is made on the phone. UNIQUE means the same SOS sent twice is one row.
ALTER TABLE public.sos_requests ADD COLUMN IF NOT EXISTS client_request_id uuid;
ALTER TABLE public.sos_requests ADD COLUMN IF NOT EXISTS anyone_injured boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX IF NOT EXISTS idx_sos_client_request_id ON public.sos_requests(client_request_id);

ALTER TABLE public.sos_status_log ADD COLUMN IF NOT EXISTS changed_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL;
ALTER TABLE public.sos_status_log ADD COLUMN IF NOT EXISTS photo_url text;

ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS language text CHECK (language IN ('en', 'te', 'hi'));

-- ==== STEP 5: SOS IDs =========================================================
CREATE OR REPLACE FUNCTION public.generate_sos_id()
RETURNS text
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  RETURN 'FQ' || nextval('public.sos_id_seq')::text;
END;
$$;

-- Move the counter past the highest existing ID. It never moves backwards.
-- ALTER SEQUENCE is undone by a rollback. setval() would not be.
DO $$
DECLARE
  v_highest bigint;
  v_next bigint;
BEGIN
  SELECT max(substring(id FROM '^FQ([0-9]{1,15})$')::bigint) INTO v_highest FROM public.sos_requests;
  SELECT CASE WHEN is_called THEN last_value + 1 ELSE last_value END INTO v_next FROM public.sos_id_seq;
  IF v_highest >= v_next THEN
    EXECUTE format('ALTER SEQUENCE public.sos_id_seq RESTART WITH %s', v_highest + 1);
  END IF;
END $$;

-- ==== STEP 6: the four functions the server uses ==============================
-- Each one saves the SOS and its history row together, so one never exists without
-- the other. They run with the rights of the caller, and only the server may call them.
-- They answer {"result": "OK" or a reason, "sos": the row}.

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
  p_landmark text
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
      people_count, anyone_injured, special_needs, latitude, longitude, address, landmark
    ) VALUES (
      p_client_request_id, p_citizen_id, p_citizen_name, p_citizen_phone,
      p_priority::public.priority_level, p_emergency_type,
      p_people_count, p_anyone_injured, p_special_needs, p_latitude, p_longitude, p_address, p_landmark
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
  public.create_sos(uuid, uuid, text, text, text, text, integer, boolean, text, double precision, double precision, text, text),
  public.claim_sos(text, uuid, text, text, jsonb),
  public.assign_sos(text, uuid, uuid, uuid, text, text, jsonb),
  public.update_sos_status(text, text, uuid, boolean, text, text, jsonb)
FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  public.guard_sos_status_transition(),
  public.generate_sos_id(),
  public.create_sos(uuid, uuid, text, text, text, text, integer, boolean, text, double precision, double precision, text, text),
  public.claim_sos(text, uuid, text, text, jsonb),
  public.assign_sos(text, uuid, uuid, uuid, text, text, jsonb),
  public.update_sos_status(text, text, uuid, boolean, text, text, jsonb)
TO service_role;

-- ==== STEP 7: a first history row for every SOS that has none =================
INSERT INTO public.sos_status_log (sos_id, status, message, created_at)
SELECT s.id, s.status, 'History starts here. Earlier changes were not recorded.', s.updated_at
FROM public.sos_requests s
WHERE NOT EXISTS (SELECT 1 FROM public.sos_status_log l WHERE l.sos_id = s.id);

-- ==== STEP 8: photo bucket ====================================================
-- Left alone if it already exists. Public: anyone who has a photo's link can open it.
INSERT INTO storage.buckets (id, name, public)
VALUES ('sos-photos', 'sos-photos', true)
ON CONFLICT (id) DO NOTHING;

-- Tell the Supabase API to notice the new columns and functions now.
NOTIFY pgrst, 'reload schema';

COMMIT;
