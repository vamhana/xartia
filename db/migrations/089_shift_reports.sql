-- Кандидат ID: D.2.01.89.
-- Фаза 5, этап 4: отчёт смены. Неизменяемые версии структурированного снимка (§8).
-- Ссылки на источники лежат внутри снимка: отчёт читается и после изменения текущих записей.

CREATE TABLE IF NOT EXISTS shift_reports (
  id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  shift_id  UUID NOT NULL REFERENCES shifts(id) ON DELETE RESTRICT,
  version   INT NOT NULL CHECK (version >= 1),
  reason    TEXT NOT NULL CHECK (length(btrim(reason)) > 0),
  snapshot  JSONB NOT NULL CHECK (jsonb_typeof(snapshot) = 'object'),
  built_by  UUID NOT NULL,
  built_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT shift_reports_version UNIQUE (shift_id, version)
);

DROP TRIGGER IF EXISTS trg_shift_reports_no_change ON shift_reports;
CREATE TRIGGER trg_shift_reports_no_change BEFORE UPDATE OR DELETE ON shift_reports
  FOR EACH ROW EXECUTE FUNCTION work_append_only_guard();
DROP TRIGGER IF EXISTS trg_shift_reports_no_truncate ON shift_reports;
CREATE TRIGGER trg_shift_reports_no_truncate BEFORE TRUNCATE ON shift_reports
  FOR EACH STATEMENT EXECUTE FUNCTION work_append_only_guard();
