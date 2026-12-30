-- Кандидат ID: D.2.01.88.
-- Фаза 5, этапы 1-2: состояния исполнения смены и журнал проверок готовности.
-- Переходы: planned -> in_progress | cancelled; in_progress <-> paused; in_progress|paused -> stopped | closed.
-- cancelled, stopped и closed окончательны. Интервал меняется только у запланированной смены.

ALTER TABLE shifts DROP CONSTRAINT IF EXISTS shifts_status_check;
ALTER TABLE shifts ADD CONSTRAINT shifts_status_check
  CHECK (status IN ('planned', 'cancelled', 'in_progress', 'paused', 'stopped', 'closed'));

ALTER TABLE shift_events DROP CONSTRAINT IF EXISTS shift_events_event_type_check;
ALTER TABLE shift_events ADD CONSTRAINT shift_events_event_type_check CHECK (
  event_type IN ('created', 'rescheduled', 'cancelled', 'started', 'paused', 'resumed', 'stopped', 'closed'));
ALTER TABLE shift_events DROP CONSTRAINT IF EXISTS shift_events_shape;
ALTER TABLE shift_events ADD CONSTRAINT shift_events_shape CHECK (
  (event_type = 'created' AND old_starts_at IS NULL AND old_ends_at IS NULL
     AND new_starts_at IS NOT NULL AND new_ends_at IS NOT NULL)
  OR (event_type = 'rescheduled' AND old_starts_at IS NOT NULL AND old_ends_at IS NOT NULL
     AND new_starts_at IS NOT NULL AND new_ends_at IS NOT NULL)
  OR (event_type = 'cancelled' AND old_starts_at IS NOT NULL AND old_ends_at IS NOT NULL
     AND new_starts_at IS NULL AND new_ends_at IS NULL)
  OR (event_type IN ('started', 'paused', 'resumed', 'stopped', 'closed')
     AND old_starts_at IS NULL AND old_ends_at IS NULL AND new_starts_at IS NULL AND new_ends_at IS NULL));

CREATE OR REPLACE FUNCTION shift_transition_event(old_status TEXT, new_status TEXT) RETURNS TEXT
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN old_status = 'planned' AND new_status = 'cancelled' THEN 'cancelled'
    WHEN old_status = 'planned' AND new_status = 'in_progress' THEN 'started'
    WHEN old_status = 'in_progress' AND new_status = 'paused' THEN 'paused'
    WHEN old_status = 'paused' AND new_status = 'in_progress' THEN 'resumed'
    WHEN old_status IN ('in_progress', 'paused') AND new_status = 'stopped' THEN 'stopped'
    WHEN old_status IN ('in_progress', 'paused') AND new_status = 'closed' THEN 'closed'
  END
$$;

CREATE OR REPLACE FUNCTION shifts_execution_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status AND OLD.status <> 'cancelled'
     AND shift_transition_event(OLD.status, NEW.status) IS NULL THEN
    RAISE EXCEPTION 'shift_transition_forbidden: % -> %', OLD.status, NEW.status USING ERRCODE = '23514';
  END IF;
  IF OLD.status NOT IN ('planned', 'cancelled')
     AND (NEW.starts_at IS DISTINCT FROM OLD.starts_at OR NEW.ends_at IS DISTINCT FROM OLD.ends_at) THEN
    RAISE EXCEPTION 'shift_interval_fixed: a started shift keeps its interval' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_shifts_execution_guard ON shifts;
CREATE TRIGGER trg_shifts_execution_guard BEFORE UPDATE ON shifts
  FOR EACH ROW EXECUTE FUNCTION shifts_execution_guard();

CREATE OR REPLACE FUNCTION shifts_require_history() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  needed TEXT;
BEGIN
  IF TG_OP = 'INSERT' THEN
    needed := 'created';
  ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
    needed := shift_transition_event(OLD.status, NEW.status);
  ELSIF NEW.starts_at IS DISTINCT FROM OLD.starts_at OR NEW.ends_at IS DISTINCT FROM OLD.ends_at THEN
    needed := 'rescheduled';
  ELSE
    RETURN NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM shift_events e
                  WHERE e.shift_id = NEW.id AND e.event_type = needed AND e.created_at = now()) THEN
    RAISE EXCEPTION 'shift_history_missing: change of shift % requires a "%" history event in the same transaction', NEW.id, needed
      USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;

CREATE TABLE IF NOT EXISTS shift_readiness_checks (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  seq                   BIGINT GENERATED ALWAYS AS IDENTITY,
  shift_id              UUID NOT NULL REFERENCES shifts(id) ON DELETE RESTRICT,
  roster_version_id     UUID NOT NULL REFERENCES roster_versions(id) ON DELETE RESTRICT,
  work_order_version_id UUID REFERENCES work_order_versions(id) ON DELETE RESTRICT,
  verdict               VARCHAR(16) NOT NULL CHECK (verdict IN ('ready', 'not_ready')),
  blockers              JSONB NOT NULL CHECK (jsonb_typeof(blockers) = 'array'),
  checked_by            UUID NOT NULL,
  checked_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT shift_readiness_verdict CHECK ((verdict = 'ready') = (blockers = '[]'::jsonb))
);
CREATE INDEX IF NOT EXISTS idx_shift_readiness_shift ON shift_readiness_checks (shift_id, seq);

DROP TRIGGER IF EXISTS trg_shift_readiness_no_change ON shift_readiness_checks;
CREATE TRIGGER trg_shift_readiness_no_change BEFORE UPDATE OR DELETE ON shift_readiness_checks
  FOR EACH ROW EXECUTE FUNCTION work_append_only_guard();
DROP TRIGGER IF EXISTS trg_shift_readiness_no_truncate ON shift_readiness_checks;
CREATE TRIGGER trg_shift_readiness_no_truncate BEFORE TRUNCATE ON shift_readiness_checks
  FOR EACH STATEMENT EXECUTE FUNCTION work_append_only_guard();
