-- 078: версионированный ростер смены (Фаза 2, этап 3).
-- Кандидат ID: D.2.01.78 (закрепить в реестре на этапе 7 плана фазы 2).
--
-- Решения владельца (phase-2-domain-decisions.md):
--   * постоянных участников у рабочей ячейки нет: состав это ростер КОНКРЕТНОЙ смены;
--   * требования к людям задаёт ПЛАН ЗАДАЧИ (профиль задачи) и проверяет паспорт;
--     позиции ростера универсальны и требований НЕ хранят (ТЗ §3.4);
--   * ученик не занимает рабочую позицию (привязка к плану исполнителя, Фаза 4).
--
-- Модель:
--   * позиций шесть: coordinator и worker_1..worker_5; координатор не входит
--     в пять рабочих; ОТК позицией ростера не является;
--   * каждое изменение состава создаёт НОВУЮ неизменяемую версию, в которой
--     всегда явно присутствуют все шесть позиций (незаполненная позиция это строка
--     с participant_id = NULL и необязательной причиной, фиктивных участников нет);
--   * подтверждение версии координатором это отдельная неизменяемая запись;
--     любое изменение состава после подтверждения создаёт новую версию, которой
--     нужно новое подтверждение.
--
-- Инварианты на уровне БД:
--   * версии идут подряд (1, 2, 3, ...) для смены; только неотменённая смена
--     получает новую версию;
--   * в версии ровно шесть позиций (отложенная проверка в конце транзакции);
--   * один участник занимает не более одной позиции в версии;
--   * участник не состоит в текущих ростерах двух пересекающихся смен
--     (полуинтервал [start, end), отменённые смены не учитываются). «Текущий» ростер
--     смены это её последняя версия. Проверка защищена блокировкой по участнику,
--     поэтому параллельные назначения не проскакивают; то же при переносе смены;
--   * подтвердить можно только текущую версию, и только участник, занимающий в ней
--     позицию координатора;
--   * версии, позиции и подтверждения append-only (нельзя править и удалять).
--
-- Что намеренно НЕ делается: недельный мандат и автоподбор по паспорту (Фаза 3),
-- проверка компетенций при постановке на позицию (Фазы 3-5), права на изменение
-- ростера (Фаза 3), ОТК и независимость (Фаза 7).
--
-- Идемпотентна: IF NOT EXISTS / CREATE OR REPLACE / DROP TRIGGER IF EXISTS.

-- ─────────────────────────────────────────────────────────────────────
-- Таблицы
-- ─────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS roster_versions (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  shift_id   UUID NOT NULL REFERENCES shifts(id) ON DELETE RESTRICT,
  version    INTEGER NOT NULL CHECK (version >= 1),
  created_by UUID NOT NULL REFERENCES participants(id) ON DELETE RESTRICT,
  reason     TEXT NOT NULL CHECK (length(btrim(reason)) > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT roster_versions_shift_version_key UNIQUE (shift_id, version)
);

CREATE TABLE IF NOT EXISTS roster_positions (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  roster_version_id UUID NOT NULL REFERENCES roster_versions(id) ON DELETE RESTRICT,
  position_key     VARCHAR(16) NOT NULL
                   CHECK (position_key IN ('coordinator', 'worker_1', 'worker_2',
                                           'worker_3', 'worker_4', 'worker_5')),
  participant_id   UUID REFERENCES participants(id) ON DELETE RESTRICT,
  vacancy_reason   TEXT CHECK (vacancy_reason IS NULL OR length(btrim(vacancy_reason)) > 0),
  CONSTRAINT roster_positions_vacancy CHECK (participant_id IS NULL OR vacancy_reason IS NULL),
  CONSTRAINT roster_positions_version_key UNIQUE (roster_version_id, position_key)
);

-- Один участник не занимает две позиции одной версии.
CREATE UNIQUE INDEX IF NOT EXISTS uq_roster_positions_participant
  ON roster_positions (roster_version_id, participant_id) WHERE participant_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_roster_positions_participant
  ON roster_positions (participant_id) WHERE participant_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS roster_confirmations (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  roster_version_id UUID NOT NULL UNIQUE REFERENCES roster_versions(id) ON DELETE RESTRICT,
  confirmed_by      UUID NOT NULL REFERENCES participants(id) ON DELETE RESTRICT,
  confirmed_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ─────────────────────────────────────────────────────────────────────
-- Блокировки участников: всегда в отсортированном порядке (против взаимных блокировок)
-- ─────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION roster_lock_participants(ids UUID[]) RETURNS VOID
LANGUAGE plpgsql AS $$
DECLARE
  pid UUID;
BEGIN
  FOR pid IN SELECT DISTINCT x FROM unnest(ids) AS x WHERE x IS NOT NULL ORDER BY x LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('roster_participant:' || pid::text, 0));
  END LOOP;
END;
$$;

-- Есть ли у участника в ТЕКУЩЕМ ростере другой неотменённой смены, пересекающейся
-- с заданным интервалом. Текущий ростер смены это её последняя версия.
CREATE OR REPLACE FUNCTION roster_participant_conflict(
  pid UUID, own_shift UUID, s_start TIMESTAMPTZ, s_end TIMESTAMPTZ
) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1
      FROM roster_positions rp
      JOIN roster_versions rv ON rv.id = rp.roster_version_id
      JOIN shifts s2 ON s2.id = rv.shift_id
     WHERE rp.participant_id = pid
       AND s2.id <> own_shift
       AND s2.status <> 'cancelled'
       AND rv.version = (SELECT max(v.version) FROM roster_versions v WHERE v.shift_id = s2.id)
       AND tstzrange(s2.starts_at, s2.ends_at, '[)') && tstzrange(s_start, s_end, '[)')
  )
$$;

-- ─────────────────────────────────────────────────────────────────────
-- Версия ростера: подряд идущие номера, только для неотменённой смены
-- ─────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION roster_versions_before_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  st  TEXT;
  cur INTEGER;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('roster_shift:' || NEW.shift_id::text, 0));
  SELECT status INTO st FROM shifts WHERE id = NEW.shift_id;
  IF st IS DISTINCT FROM 'planned' THEN
    RAISE EXCEPTION 'roster_shift_not_planned: a roster version needs a planned (not cancelled) shift'
      USING ERRCODE = '23514';
  END IF;
  SELECT COALESCE(max(version), 0) INTO cur FROM roster_versions WHERE shift_id = NEW.shift_id;
  IF NEW.version <> cur + 1 THEN
    RAISE EXCEPTION 'roster_version_conflict: expected version %, got %', cur + 1, NEW.version
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_roster_versions_before_insert ON roster_versions;
CREATE TRIGGER trg_roster_versions_before_insert
  BEFORE INSERT ON roster_versions
  FOR EACH ROW EXECUTE FUNCTION roster_versions_before_insert();

-- В версии ровно шесть разных позиций (проверка отложена до конца транзакции).
CREATE OR REPLACE FUNCTION roster_versions_require_six() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  n INTEGER;
BEGIN
  SELECT count(DISTINCT position_key) INTO n FROM roster_positions WHERE roster_version_id = NEW.id;
  IF n <> 6 OR (SELECT count(*) FROM roster_positions WHERE roster_version_id = NEW.id) <> 6 THEN
    RAISE EXCEPTION 'roster_incomplete: a roster version must contain exactly the six positions'
      USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_roster_versions_require_six ON roster_versions;
CREATE CONSTRAINT TRIGGER trg_roster_versions_require_six
  AFTER INSERT ON roster_versions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION roster_versions_require_six();

-- ─────────────────────────────────────────────────────────────────────
-- Позиция: нет конфликта участника с другой пересекающейся сменой
-- ─────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION roster_positions_before_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  sid UUID;
  s_start TIMESTAMPTZ;
  s_end   TIMESTAMPTZ;
BEGIN
  IF NEW.participant_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT rv.shift_id, s.starts_at, s.ends_at INTO sid, s_start, s_end
    FROM roster_versions rv JOIN shifts s ON s.id = rv.shift_id
   WHERE rv.id = NEW.roster_version_id;
  PERFORM roster_lock_participants(ARRAY[NEW.participant_id]);
  IF roster_participant_conflict(NEW.participant_id, sid, s_start, s_end) THEN
    RAISE EXCEPTION 'roster_time_conflict: participant % is already in the roster of an overlapping shift', NEW.participant_id
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_roster_positions_before_insert ON roster_positions;
CREATE TRIGGER trg_roster_positions_before_insert
  BEFORE INSERT ON roster_positions
  FOR EACH ROW EXECUTE FUNCTION roster_positions_before_insert();

-- Перенос смены не должен создавать конфликт у участников её текущего ростера.
CREATE OR REPLACE FUNCTION shifts_check_roster_on_reschedule() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  pids UUID[];
  pid  UUID;
BEGIN
  SELECT COALESCE(array_agg(rp.participant_id), ARRAY[]::UUID[]) INTO pids
    FROM roster_positions rp JOIN roster_versions rv ON rv.id = rp.roster_version_id
   WHERE rv.shift_id = NEW.id
     AND rv.version = (SELECT max(v.version) FROM roster_versions v WHERE v.shift_id = NEW.id)
     AND rp.participant_id IS NOT NULL;
  PERFORM roster_lock_participants(pids);
  FOREACH pid IN ARRAY pids LOOP
    IF roster_participant_conflict(pid, NEW.id, NEW.starts_at, NEW.ends_at) THEN
      RAISE EXCEPTION 'roster_time_conflict: participant % would overlap another shift after the change', pid
        USING ERRCODE = '23514';
    END IF;
  END LOOP;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_shifts_roster_on_reschedule ON shifts;
CREATE TRIGGER trg_shifts_roster_on_reschedule
  AFTER UPDATE OF starts_at, ends_at ON shifts
  FOR EACH ROW
  WHEN (OLD.starts_at IS DISTINCT FROM NEW.starts_at OR OLD.ends_at IS DISTINCT FROM NEW.ends_at)
  EXECUTE FUNCTION shifts_check_roster_on_reschedule();

-- ─────────────────────────────────────────────────────────────────────
-- Подтверждение: только текущей версии и только координатором этой версии
-- ─────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION roster_confirmations_before_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  sid   UUID;
  ver   INTEGER;
  cur   INTEGER;
  st    TEXT;
  coord UUID;
BEGIN
  SELECT shift_id, version INTO sid, ver FROM roster_versions WHERE id = NEW.roster_version_id;
  PERFORM pg_advisory_xact_lock(hashtextextended('roster_shift:' || sid::text, 0));
  SELECT status INTO st FROM shifts WHERE id = sid;
  SELECT max(version) INTO cur FROM roster_versions WHERE shift_id = sid;
  IF st IS DISTINCT FROM 'planned' OR ver IS DISTINCT FROM cur THEN
    RAISE EXCEPTION 'roster_confirmation_invalid: only the current version of a planned shift can be confirmed'
      USING ERRCODE = '23514';
  END IF;
  SELECT participant_id INTO coord FROM roster_positions
   WHERE roster_version_id = NEW.roster_version_id AND position_key = 'coordinator';
  IF coord IS NULL OR coord <> NEW.confirmed_by THEN
    RAISE EXCEPTION 'roster_confirmation_invalid: only the participant on the coordinator position of this version may confirm it'
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_roster_confirmations_before_insert ON roster_confirmations;
CREATE TRIGGER trg_roster_confirmations_before_insert
  BEFORE INSERT ON roster_confirmations
  FOR EACH ROW EXECUTE FUNCTION roster_confirmations_before_insert();

-- ─────────────────────────────────────────────────────────────────────
-- Append-only: версии, позиции и подтверждения не правятся и не удаляются.
-- TRUNCATE листовых таблиц блокируется своими триггерами; TRUNCATE roster_versions
-- без CASCADE невозможен (ссылки), с CASCADE затрагивает позиции и останавливается.
-- ─────────────────────────────────────────────────────────────────────
DROP TRIGGER IF EXISTS trg_roster_versions_no_update ON roster_versions;
CREATE TRIGGER trg_roster_versions_no_update
  BEFORE UPDATE OR DELETE ON roster_versions
  FOR EACH ROW EXECUTE FUNCTION work_append_only_guard();

DROP TRIGGER IF EXISTS trg_roster_positions_no_update ON roster_positions;
CREATE TRIGGER trg_roster_positions_no_update
  BEFORE UPDATE OR DELETE ON roster_positions
  FOR EACH ROW EXECUTE FUNCTION work_append_only_guard();

DROP TRIGGER IF EXISTS trg_roster_confirmations_no_update ON roster_confirmations;
CREATE TRIGGER trg_roster_confirmations_no_update
  BEFORE UPDATE OR DELETE ON roster_confirmations
  FOR EACH ROW EXECUTE FUNCTION work_append_only_guard();

DROP TRIGGER IF EXISTS trg_roster_positions_no_truncate ON roster_positions;
CREATE TRIGGER trg_roster_positions_no_truncate
  BEFORE TRUNCATE ON roster_positions
  FOR EACH STATEMENT EXECUTE FUNCTION work_append_only_guard();

DROP TRIGGER IF EXISTS trg_roster_confirmations_no_truncate ON roster_confirmations;
CREATE TRIGGER trg_roster_confirmations_no_truncate
  BEFORE TRUNCATE ON roster_confirmations
  FOR EACH STATEMENT EXECUTE FUNCTION work_append_only_guard();

-- ─────────────────────────────────────────────────────────────────────
-- Данные: у каждой уже существующей смены появляется пустая версия 1.
-- Один оператор DO: отложенная проверка «шесть позиций» срабатывает после вставки позиций.
-- ─────────────────────────────────────────────────────────────────────
DO $$
DECLARE
  s RECORD;
  vid UUID;
  k TEXT;
BEGIN
  FOR s IN
    SELECT sh.id, sh.created_by FROM shifts sh
     WHERE NOT EXISTS (SELECT 1 FROM roster_versions rv WHERE rv.shift_id = sh.id)
       AND sh.status = 'planned'
  LOOP
    INSERT INTO roster_versions (shift_id, version, created_by, reason)
    VALUES (s.id, 1, s.created_by, 'initial empty roster (migration 078)')
    RETURNING id INTO vid;
    FOREACH k IN ARRAY ARRAY['coordinator', 'worker_1', 'worker_2', 'worker_3', 'worker_4', 'worker_5'] LOOP
      INSERT INTO roster_positions (roster_version_id, position_key) VALUES (vid, k);
    END LOOP;
  END LOOP;
END;
$$;
