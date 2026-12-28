-- Кандидат ID: D.2.01.86.
-- Фаза 4, этап 3: связь производственных блоков личного плана со сменой и версией наряда (§17.2).
-- Один план на человека и локальную дату сохраняется. Старые блоки остаются без связи.

ALTER TABLE participant_day_plans ADD COLUMN IF NOT EXISTS prepared_by UUID;

ALTER TABLE participant_day_blocks
  ADD COLUMN IF NOT EXISTS shift_id UUID REFERENCES shifts(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS work_order_version_id UUID REFERENCES work_order_versions(id) ON DELETE RESTRICT;

ALTER TABLE participant_day_blocks DROP CONSTRAINT IF EXISTS chk_pdb_shift_link;
ALTER TABLE participant_day_blocks ADD CONSTRAINT chk_pdb_shift_link CHECK (
  (shift_id IS NULL) = (work_order_version_id IS NULL) AND (shift_id IS NULL OR kind = 'production'));

CREATE OR REPLACE FUNCTION participant_day_blocks_check_link() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.shift_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM work_order_versions v JOIN work_orders w ON w.id = v.work_order_id
     WHERE v.id = NEW.work_order_version_id AND w.shift_id = NEW.shift_id
  ) THEN
    RAISE EXCEPTION 'day_block_link_invalid' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_participant_day_blocks_link ON participant_day_blocks;
CREATE TRIGGER trg_participant_day_blocks_link BEFORE INSERT OR UPDATE ON participant_day_blocks
  FOR EACH ROW EXECUTE FUNCTION participant_day_blocks_check_link();
