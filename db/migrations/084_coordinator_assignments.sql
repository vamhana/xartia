-- Кандидат ID: D.2.01.84 (закрепить в реестре на этапе 7 плана Фазы 3).
-- Фаза 3, этап 5: ссылка на мандат в позиции ростера и назначения координатора (§3.7).
--
-- Внешнего ключа на mandates нет намеренно: позиции ростера и назначения это история, которую
-- нельзя менять каскадом. Соответствие мандату проверяется триггером в момент вставки.
-- Правила окон относительно смены и пересечения проверяет сервис под блокировкой участника.

ALTER TABLE roster_positions ADD COLUMN IF NOT EXISTS mandate_id UUID;

CREATE OR REPLACE FUNCTION roster_positions_check_mandate() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.mandate_id IS NOT NULL AND (NEW.position_key <> 'coordinator' OR NOT EXISTS (
    SELECT 1 FROM mandates m
     WHERE m.id = NEW.mandate_id AND m.function = 'COORDINATOR' AND m.status = 'active'
       AND m.holder_id = NEW.participant_id
  )) THEN
    RAISE EXCEPTION 'roster_mandate_invalid' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_roster_positions_check_mandate ON roster_positions;
CREATE TRIGGER trg_roster_positions_check_mandate BEFORE INSERT ON roster_positions
  FOR EACH ROW EXECUTE FUNCTION roster_positions_check_mandate();

CREATE TABLE IF NOT EXISTS coordinator_assignments (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  mandate_id     UUID NOT NULL,
  participant_id UUID NOT NULL REFERENCES participants(id) ON DELETE RESTRICT,
  kind           VARCHAR(24) NOT NULL CHECK (kind IN ('shift_preparation', 'signal_coverage')),
  shift_id       UUID NOT NULL REFERENCES shifts(id) ON DELETE RESTRICT,
  starts_at      TIMESTAMPTZ NOT NULL,
  ends_at        TIMESTAMPTZ NOT NULL,
  status         VARCHAR(16) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'cancelled')),
  reason         TEXT NOT NULL CHECK (length(btrim(reason)) > 0),
  created_by     UUID NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  cancelled_by   UUID,
  cancelled_at   TIMESTAMPTZ,
  cancel_reason  TEXT,
  CONSTRAINT coordinator_assignments_window CHECK (ends_at > starts_at),
  CONSTRAINT coordinator_assignments_cancel CHECK (
    (status = 'cancelled') = (cancelled_by IS NOT NULL AND cancelled_at IS NOT NULL
      AND cancel_reason IS NOT NULL AND length(btrim(cancel_reason)) > 0))
);
CREATE INDEX IF NOT EXISTS idx_coordinator_assignments_participant
  ON coordinator_assignments (participant_id, starts_at) WHERE status = 'active';

CREATE OR REPLACE FUNCTION coordinator_assignments_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'active' OR NOT EXISTS (
      SELECT 1 FROM mandates m JOIN shifts s ON s.id = NEW.shift_id
       WHERE m.id = NEW.mandate_id AND m.function = 'COORDINATOR' AND m.status = 'active'
         AND m.holder_id = NEW.participant_id AND s.status = 'planned'
         AND m.scope -> 'cells' -> 'workCellIds' ? s.work_cell_id::text
         AND m.valid_from <= NEW.starts_at AND m.expires_at >= NEW.ends_at
    ) THEN
      RAISE EXCEPTION 'coordinator_assignment_outside_mandate' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  -- Разрешён единственный переход: отмена действующего назначения без изменения остального.
  IF TG_OP = 'UPDATE' AND OLD.status = 'active' AND NEW.status = 'cancelled'
     AND (to_jsonb(NEW) - ARRAY['status', 'cancelled_by', 'cancelled_at', 'cancel_reason'])
       = (to_jsonb(OLD) - ARRAY['status', 'cancelled_by', 'cancelled_at', 'cancel_reason']) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'coordinator_assignments_immutable' USING ERRCODE = '23514';
END $$;

DROP TRIGGER IF EXISTS trg_coordinator_assignments_guard ON coordinator_assignments;
CREATE TRIGGER trg_coordinator_assignments_guard BEFORE INSERT OR UPDATE OR DELETE ON coordinator_assignments
  FOR EACH ROW EXECUTE FUNCTION coordinator_assignments_guard();
DROP TRIGGER IF EXISTS trg_coordinator_assignments_no_truncate ON coordinator_assignments;
CREATE TRIGGER trg_coordinator_assignments_no_truncate BEFORE TRUNCATE ON coordinator_assignments
  FOR EACH STATEMENT EXECUTE FUNCTION coordinator_assignments_guard();
