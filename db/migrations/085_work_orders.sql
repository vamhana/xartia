-- Кандидат ID: D.2.01.85.
-- Фаза 4, этапы 1-2: общий наряд конкретной смены (межфазовый контракт §17.1).
--
-- Старые cell_daily_plans не меняются: они привязаны к cells и дате, смены принадлежат work_cells.
-- Версия наряда неизменяема по содержанию; разрешены только переходы draft -> submitted -> accepted.
-- «Заменён» и «нужно подтвердить заново» не хранятся, а вычисляются по номеру версии и версии ростера.

CREATE TABLE IF NOT EXISTS work_orders (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  shift_id   UUID NOT NULL UNIQUE REFERENCES shifts(id) ON DELETE RESTRICT,
  created_by UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS work_order_versions (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  work_order_id     UUID NOT NULL REFERENCES work_orders(id) ON DELETE RESTRICT,
  version           INT NOT NULL CHECK (version >= 1),
  roster_version_id UUID NOT NULL REFERENCES roster_versions(id) ON DELETE RESTRICT,
  status            VARCHAR(16) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'submitted', 'accepted')),
  reason            TEXT NOT NULL CHECK (length(btrim(reason)) > 0),
  prepared_by       UUID NOT NULL,
  prepared_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  submitted_by      UUID,
  submitted_at      TIMESTAMPTZ,
  accepted_by       UUID,
  accepted_at       TIMESTAMPTZ,
  CONSTRAINT work_order_versions_number UNIQUE (work_order_id, version),
  CONSTRAINT work_order_versions_submitted CHECK ((status = 'draft') = (submitted_at IS NULL)),
  CONSTRAINT work_order_versions_accepted CHECK (
    (status = 'accepted') = (accepted_at IS NOT NULL AND accepted_by IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS work_order_items (
  version_id     UUID NOT NULL REFERENCES work_order_versions(id) ON DELETE RESTRICT,
  task_id        UUID NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  participant_id UUID REFERENCES participants(id) ON DELETE RESTRICT,
  sort_order     INT NOT NULL CHECK (sort_order >= 0),
  PRIMARY KEY (version_id, task_id)
);

CREATE OR REPLACE FUNCTION work_order_versions_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' OR NOT EXISTS (
      SELECT 1 FROM roster_versions rv JOIN work_orders w ON w.shift_id = rv.shift_id
       WHERE rv.id = NEW.roster_version_id AND w.id = NEW.work_order_id
    ) THEN
      RAISE EXCEPTION 'work_order_version_invalid' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.status = 'draft' AND NEW.status = 'submitted'
       AND (to_jsonb(NEW) - ARRAY['status', 'submitted_by', 'submitted_at'])
         = (to_jsonb(OLD) - ARRAY['status', 'submitted_by', 'submitted_at']) THEN
      RETURN NEW;
    END IF;
    IF OLD.status = 'submitted' AND NEW.status = 'accepted'
       AND (to_jsonb(NEW) - ARRAY['status', 'accepted_by', 'accepted_at'])
         = (to_jsonb(OLD) - ARRAY['status', 'accepted_by', 'accepted_at']) THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'work_order_immutable' USING ERRCODE = '23514';
END $$;

CREATE OR REPLACE FUNCTION work_order_rows_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' AND TG_TABLE_NAME = 'work_order_items' THEN
    IF EXISTS (SELECT 1 FROM work_order_versions v WHERE v.id = NEW.version_id AND v.status = 'draft') THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'work_order_immutable' USING ERRCODE = '23514';
END $$;

CREATE TRIGGER trg_work_order_versions_guard BEFORE INSERT OR UPDATE OR DELETE ON work_order_versions
  FOR EACH ROW EXECUTE FUNCTION work_order_versions_guard();
CREATE TRIGGER trg_work_order_items_guard BEFORE INSERT OR UPDATE OR DELETE ON work_order_items
  FOR EACH ROW EXECUTE FUNCTION work_order_rows_guard();
CREATE TRIGGER trg_work_orders_guard BEFORE UPDATE OR DELETE ON work_orders
  FOR EACH ROW EXECUTE FUNCTION work_order_rows_guard();
CREATE TRIGGER trg_work_order_versions_no_truncate BEFORE TRUNCATE ON work_order_versions
  FOR EACH STATEMENT EXECUTE FUNCTION work_order_rows_guard();
CREATE TRIGGER trg_work_order_items_no_truncate BEFORE TRUNCATE ON work_order_items
  FOR EACH STATEMENT EXECUTE FUNCTION work_order_rows_guard();
