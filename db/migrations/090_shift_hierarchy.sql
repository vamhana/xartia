-- Кандидат ID: D.2.01.90.
-- Фаза 5, этап 5: явные связи дочерних смен и неизменяемые версии сводного отчёта (§9, §19.4).

CREATE TABLE IF NOT EXISTS shift_children (
  child_shift_id  UUID PRIMARY KEY REFERENCES shifts(id) ON DELETE RESTRICT,
  parent_shift_id UUID NOT NULL REFERENCES shifts(id) ON DELETE RESTRICT,
  required        BOOLEAN NOT NULL DEFAULT true,
  added_by        UUID NOT NULL,
  added_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT shift_children_self CHECK (child_shift_id <> parent_shift_id)
);
CREATE INDEX IF NOT EXISTS idx_shift_children_parent ON shift_children (parent_shift_id);

-- Набор дочерних смен фиксируется до старта родительской; циклы запрещены.
CREATE OR REPLACE FUNCTION shift_children_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  parent UUID := CASE WHEN TG_OP = 'DELETE' THEN OLD.parent_shift_id ELSE NEW.parent_shift_id END;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'shift_children_immutable' USING ERRCODE = '23514';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('shift_hierarchy', 0));
  IF NOT EXISTS (SELECT 1 FROM shifts WHERE id = parent AND status = 'planned' FOR SHARE) THEN
    RAISE EXCEPTION 'shift_children_fixed' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF EXISTS (
    WITH RECURSIVE up(id) AS (
      SELECT NEW.parent_shift_id
      UNION
      SELECT c.parent_shift_id FROM shift_children c JOIN up ON c.child_shift_id = up.id
    )
    SELECT 1 FROM up WHERE id = NEW.child_shift_id
  ) THEN
    RAISE EXCEPTION 'shift_children_cycle' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_shift_children_guard ON shift_children;
CREATE TRIGGER trg_shift_children_guard BEFORE INSERT OR UPDATE OR DELETE ON shift_children
  FOR EACH ROW EXECUTE FUNCTION shift_children_guard();

CREATE TABLE IF NOT EXISTS shift_aggregate_reports (
  id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  shift_id  UUID NOT NULL REFERENCES shifts(id) ON DELETE RESTRICT,
  version   INT NOT NULL CHECK (version >= 1),
  state     VARCHAR(8) NOT NULL CHECK (state IN ('partial', 'complete')),
  reason    TEXT NOT NULL CHECK (length(btrim(reason)) > 0),
  snapshot  JSONB NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
  built_by  UUID NOT NULL,
  built_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT shift_aggregate_reports_version UNIQUE (shift_id, version)
);
DROP TRIGGER IF EXISTS trg_shift_aggregate_reports_no_change ON shift_aggregate_reports;
CREATE TRIGGER trg_shift_aggregate_reports_no_change BEFORE UPDATE OR DELETE ON shift_aggregate_reports
  FOR EACH ROW EXECUTE FUNCTION work_append_only_guard();
DROP TRIGGER IF EXISTS trg_shift_aggregate_reports_no_truncate ON shift_aggregate_reports;
CREATE TRIGGER trg_shift_aggregate_reports_no_truncate BEFORE TRUNCATE ON shift_aggregate_reports
  FOR EACH STATEMENT EXECUTE FUNCTION work_append_only_guard();
