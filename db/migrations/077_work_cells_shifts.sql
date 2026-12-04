-- 077: рабочие ячейки и смены (Фаза 2, этап 2).
-- Кандидат ID: D.2.01.77 (закрепить в реестре на этапе 7 плана фазы 2).
--
-- Решения владельца (phase-2-domain-decisions.md):
--   * рабочая ячейка создаётся под задачу, постоянных участников у неё нет;
--   * рабочие ячейки живут РЯДОМ с прежними `cells` и заменяют их через
--     переход (вывод прежней модели в Фазе 10): поэтому отдельная таблица
--     `work_cells`, а прежние `cells`, `cell_members`, `participants.cell_id`
--     и десять таблиц с внешними ключами на `cells` НЕ ТРОГАЮТСЯ;
--   * смена это абсолютный интервал [start, end) (timestamptz); участники из
--     разных часовых поясов работают одновременно; пояса на смене нет.
--
-- Допущение, которое ждёт подтверждения владельца (не скрытое, а явное):
--   «сутки» для лимита «не более 4 смен» = календарные сутки UTC по моменту
--   НАЧАЛА смены. Правило живёт в одной функции shift_utc_day(); при другом
--   решении меняется только она (и перепроверяются существующие данные).
--
-- Инварианты на уровне БД (а не только в сервисе):
--   * смены одной ячейки не пересекаются (EXCLUDE, полуинтервал [start, end),
--     отменённые не учитываются);
--   * не более 4 неотменённых смен одной ячейки за сутки UTC; защита от гонок:
--     advisory-блокировка на (ячейка, сутки) внутри триггера;
--   * смена не удаляется (только отмена), отменённая смена окончательна;
--     ячейка, автор и основание неизменны;
--   * история append-only; каждое изменение смены обязано сопровождаться
--     событием истории В ТОЙ ЖЕ транзакции (отложенный триггер).
--
-- Что намеренно НЕ делается здесь: слоты и ростеры (этап 3), наряды (этап 4),
-- готовность (этап 5), права доступа (Фаза 3), максимальная длительность смены
-- и любые нормы нагрузки (нужен отдельный DEC).
--
-- Идемпотентна: IF NOT EXISTS / CREATE OR REPLACE / DROP TRIGGER IF EXISTS.

CREATE EXTENSION IF NOT EXISTS btree_gist;

-- ─────────────────────────────────────────────────────────────────────
-- Рабочая ячейка (под задачу)
-- ─────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS work_cells (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id      UUID NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  direction_id UUID NOT NULL REFERENCES directions(id) ON DELETE RESTRICT,
  -- Жизненный цикл рабочей ячейки уточняется Фазами 3 и 8.
  status       VARCHAR(16) NOT NULL DEFAULT 'active'
               CHECK (status IN ('active', 'closed')),
  created_by   UUID NOT NULL REFERENCES participants(id) ON DELETE RESTRICT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_work_cells_task ON work_cells (task_id);
CREATE INDEX IF NOT EXISTS idx_work_cells_direction ON work_cells (direction_id);

-- ─────────────────────────────────────────────────────────────────────
-- Правило «сутки» для лимита смен (единственное место правила)
-- ─────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION shift_utc_day(ts TIMESTAMPTZ) RETURNS DATE
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS
$$ SELECT (ts AT TIME ZONE 'UTC')::date $$;

-- ─────────────────────────────────────────────────────────────────────
-- Смена
-- ─────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS shifts (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  work_cell_id UUID NOT NULL REFERENCES work_cells(id) ON DELETE RESTRICT,
  starts_at    TIMESTAMPTZ NOT NULL,
  ends_at      TIMESTAMPTZ NOT NULL,
  -- planned / cancelled; дальнейшие состояния (идёт, завершена) вводит Фаза 5.
  status       VARCHAR(16) NOT NULL DEFAULT 'planned'
               CHECK (status IN ('planned', 'cancelled')),
  basis        TEXT NOT NULL CHECK (length(btrim(basis)) > 0),
  created_by   UUID NOT NULL REFERENCES participants(id) ON DELETE RESTRICT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT shifts_interval_check CHECK (starts_at < ends_at),
  CONSTRAINT shifts_no_overlap EXCLUDE USING gist (
    work_cell_id WITH =,
    tstzrange(starts_at, ends_at, '[)') WITH &&
  ) WHERE (status <> 'cancelled')
);

CREATE INDEX IF NOT EXISTS idx_shifts_cell_start ON shifts (work_cell_id, starts_at);

-- История смены (append-only)
CREATE TABLE IF NOT EXISTS shift_events (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- seq даёт устойчивый порядок: события одной транзакции имеют одинаковое created_at.
  seq           BIGINT GENERATED ALWAYS AS IDENTITY,
  shift_id      UUID NOT NULL REFERENCES shifts(id) ON DELETE RESTRICT,
  event_type    VARCHAR(16) NOT NULL
                CHECK (event_type IN ('created', 'rescheduled', 'cancelled')),
  actor_id      UUID NOT NULL REFERENCES participants(id) ON DELETE RESTRICT,
  reason        TEXT NOT NULL CHECK (length(btrim(reason)) > 0),
  old_starts_at TIMESTAMPTZ,
  old_ends_at   TIMESTAMPTZ,
  new_starts_at TIMESTAMPTZ,
  new_ends_at   TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT shift_events_shape CHECK (
    (event_type = 'created'
       AND old_starts_at IS NULL AND old_ends_at IS NULL
       AND new_starts_at IS NOT NULL AND new_ends_at IS NOT NULL)
    OR (event_type = 'rescheduled'
       AND old_starts_at IS NOT NULL AND old_ends_at IS NOT NULL
       AND new_starts_at IS NOT NULL AND new_ends_at IS NOT NULL)
    OR (event_type = 'cancelled'
       AND old_starts_at IS NOT NULL AND old_ends_at IS NOT NULL
       AND new_starts_at IS NULL AND new_ends_at IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_shift_events_shift ON shift_events (shift_id, seq);

-- ─────────────────────────────────────────────────────────────────────
-- Лимит «не более 4 смен за сутки» (с блокировкой от гонок)
-- ─────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION shifts_enforce_day_limit() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  cnt INTEGER;
BEGIN
  IF NEW.status = 'cancelled' THEN
    RETURN NEW;
  END IF;
  -- Параллельные вставки одной ячейки и суток выстраиваются в очередь;
  -- блокировка снимается в конце транзакции, и следующая видит уже
  -- зафиксированные смены (новый снимок на каждый оператор).
  PERFORM pg_advisory_xact_lock(hashtextextended(
    'shift_day:' || NEW.work_cell_id::text || ':' || shift_utc_day(NEW.starts_at)::text, 0));
  SELECT count(*) INTO cnt
    FROM shifts s
   WHERE s.work_cell_id = NEW.work_cell_id
     AND s.status <> 'cancelled'
     AND shift_utc_day(s.starts_at) = shift_utc_day(NEW.starts_at)
     AND s.id <> NEW.id;
  IF cnt >= 4 THEN
    RAISE EXCEPTION 'shift_day_limit: at most 4 shifts per work cell per UTC day'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_shifts_day_limit ON shifts;
CREATE TRIGGER trg_shifts_day_limit
  BEFORE INSERT OR UPDATE OF starts_at, status, work_cell_id ON shifts
  FOR EACH ROW EXECUTE FUNCTION shifts_enforce_day_limit();

-- ─────────────────────────────────────────────────────────────────────
-- Неизменяемость смены: нельзя удалить, нельзя менять ячейку/автора/основание,
-- отменённая смена окончательна, отмену нельзя «развернуть».
-- ─────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION shifts_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'shift_immutable: shifts are never deleted, cancel instead'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.work_cell_id IS DISTINCT FROM OLD.work_cell_id
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.basis IS DISTINCT FROM OLD.basis THEN
    RAISE EXCEPTION 'shift_immutable: id, work cell, author, basis and creation time are fixed'
      USING ERRCODE = '23514';
  END IF;
  IF OLD.status = 'cancelled'
     AND (NEW.status IS DISTINCT FROM OLD.status
          OR NEW.starts_at IS DISTINCT FROM OLD.starts_at
          OR NEW.ends_at IS DISTINCT FROM OLD.ends_at) THEN
    RAISE EXCEPTION 'shift_cancelled_final: a cancelled shift cannot be changed'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_shifts_guard ON shifts;
CREATE TRIGGER trg_shifts_guard
  BEFORE UPDATE OR DELETE ON shifts
  FOR EACH ROW EXECUTE FUNCTION shifts_guard();

CREATE OR REPLACE FUNCTION work_append_only_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'work_append_only: % is append-only (% not allowed)', TG_TABLE_NAME, TG_OP
    USING ERRCODE = '23514';
END;
$$;

DROP TRIGGER IF EXISTS trg_shift_events_no_update ON shift_events;
CREATE TRIGGER trg_shift_events_no_update
  BEFORE UPDATE OR DELETE ON shift_events
  FOR EACH ROW EXECUTE FUNCTION work_append_only_guard();

DROP TRIGGER IF EXISTS trg_shift_events_no_truncate ON shift_events;
CREATE TRIGGER trg_shift_events_no_truncate
  BEFORE TRUNCATE ON shift_events
  FOR EACH STATEMENT EXECUTE FUNCTION work_append_only_guard();

-- TRUNCATE смен отдельного триггера не требует: обычный TRUNCATE shifts невозможен
-- (на таблицу ссылается shift_events), а TRUNCATE ... CASCADE и TRUNCATE shifts, shift_events
-- затрагивают shift_events и останавливаются триггером выше.
-- Лишний триггер был бы мёртвым кодом: мутационная проверка его удаления ничего не меняла.
DROP TRIGGER IF EXISTS trg_shifts_no_truncate ON shifts;

-- ─────────────────────────────────────────────────────────────────────
-- История обязательна: любое создание/перенос/отмена смены должно иметь
-- событие в той же транзакции (created_at события = момент начала транзакции).
-- Проверка отложена до COMMIT, чтобы сервис мог вставить смену и событие
-- в любом порядке внутри одной транзакции.
-- ─────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION shifts_require_history() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  needed TEXT;
BEGIN
  IF TG_OP = 'INSERT' THEN
    needed := 'created';
  ELSIF NEW.status = 'cancelled' AND OLD.status <> 'cancelled' THEN
    needed := 'cancelled';
  ELSIF NEW.starts_at IS DISTINCT FROM OLD.starts_at
        OR NEW.ends_at IS DISTINCT FROM OLD.ends_at THEN
    needed := 'rescheduled';
  ELSE
    RETURN NULL;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM shift_events e
     WHERE e.shift_id = NEW.id
       AND e.event_type = needed
       AND e.created_at = now()
  ) THEN
    RAISE EXCEPTION 'shift_history_missing: change of shift % requires a "%" history event in the same transaction', NEW.id, needed
      USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_shifts_require_history ON shifts;
CREATE CONSTRAINT TRIGGER trg_shifts_require_history
  AFTER INSERT OR UPDATE ON shifts
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION shifts_require_history();
