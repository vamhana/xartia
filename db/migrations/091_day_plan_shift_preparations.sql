-- Кандидат ID: D.2.01.91.
-- Исправление K-122: подготовка личного плана учитывается по каждой смене, а не одним временем на план.
-- Обратного заполнения нет намеренно: по старым записям нельзя узнать, какую смену готовили повторно,
-- поэтому прежние пометки остаются открытыми до новой подготовки этой смены.

CREATE TABLE IF NOT EXISTS day_plan_shift_preparations (
  day_plan_id UUID NOT NULL REFERENCES participant_day_plans(id) ON DELETE CASCADE,
  shift_id    UUID NOT NULL REFERENCES shifts(id) ON DELETE RESTRICT,
  prepared_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  prepared_by UUID NOT NULL,
  PRIMARY KEY (day_plan_id, shift_id)
);

-- K-123: пометки не удаляются отдельно от самого плана (каскад при удалении плана остаётся).
CREATE OR REPLACE FUNCTION day_plan_reconfirmations_keep() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM participant_day_plans p WHERE p.id = OLD.day_plan_id) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'day_plan_history_immutable' USING ERRCODE = '23514';
END $$;

DROP TRIGGER IF EXISTS trg_day_plan_reconfirmations_no_delete ON day_plan_reconfirmations;
CREATE TRIGGER trg_day_plan_reconfirmations_no_delete BEFORE DELETE ON day_plan_reconfirmations
  FOR EACH ROW EXECUTE FUNCTION day_plan_reconfirmations_keep();
DROP TRIGGER IF EXISTS trg_day_plan_reconfirmations_no_truncate ON day_plan_reconfirmations;
CREATE TRIGGER trg_day_plan_reconfirmations_no_truncate BEFORE TRUNCATE ON day_plan_reconfirmations
  FOR EACH STATEMENT EXECUTE FUNCTION day_plan_reconfirmations_keep();
