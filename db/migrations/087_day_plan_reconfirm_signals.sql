-- Кандидат ID: D.2.01.87.
-- Фаза 4, этап 4: пометки «план нужно подтвердить заново» и сигналы участника по плану (§5.6, §5.7).

ALTER TABLE participant_day_plans ADD COLUMN IF NOT EXISTS prepared_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS day_plan_reconfirmations (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  day_plan_id  UUID NOT NULL REFERENCES participant_day_plans(id) ON DELETE CASCADE,
  shift_id     UUID NOT NULL REFERENCES shifts(id) ON DELETE RESTRICT,
  reasons      TEXT[] NOT NULL CHECK (cardinality(reasons) > 0),
  plan_version INT NOT NULL,
  caused_by    UUID NOT NULL,
  -- clock_timestamp: время события, а не начала транзакции (сравнивается с prepared_at).
  created_at   TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS idx_day_plan_reconfirmations_plan
  ON day_plan_reconfirmations (day_plan_id, shift_id, created_at);

CREATE TABLE IF NOT EXISTS day_plan_signals (
  signal_id             UUID PRIMARY KEY REFERENCES signals(id) ON DELETE CASCADE,
  day_plan_id           UUID NOT NULL REFERENCES participant_day_plans(id) ON DELETE CASCADE,
  plan_version          INT NOT NULL,
  participant_id        UUID NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  shift_id              UUID REFERENCES shifts(id) ON DELETE RESTRICT,
  work_order_version_id UUID REFERENCES work_order_versions(id) ON DELETE RESTRICT,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION day_plan_history_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'day_plan_history_immutable' USING ERRCODE = '23514';
END $$;

DROP TRIGGER IF EXISTS trg_day_plan_reconfirmations_no_update ON day_plan_reconfirmations;
CREATE TRIGGER trg_day_plan_reconfirmations_no_update BEFORE UPDATE ON day_plan_reconfirmations
  FOR EACH ROW EXECUTE FUNCTION day_plan_history_immutable();
DROP TRIGGER IF EXISTS trg_day_plan_signals_no_update ON day_plan_signals;
CREATE TRIGGER trg_day_plan_signals_no_update BEFORE UPDATE ON day_plan_signals
  FOR EACH ROW EXECUTE FUNCTION day_plan_history_immutable();
