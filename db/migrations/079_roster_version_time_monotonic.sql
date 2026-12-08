-- 079: время версии ростера монотонно по смене (Фаза 2, этап 4').
-- Кандидат ID: D.2.01.79 (закрепить в реестре на этапе 7 плана фазы 2).
--
-- Зачем. ТЗ Фазы 2 §3.7 требует восстанавливать состав смены на момент времени:
-- «кто стоял на позиции в момент T» это версия ростера, действовавшая в T. Для этого
-- время создания версий должно строго возрастать вместе с их номерами.
-- Раньше created_at получал значение по умолчанию now(), то есть момент НАЧАЛА транзакции.
-- Версия 3, созданная транзакцией, начатой раньше транзакции версии 2, получала бы время
-- раньше версии 2, и «состав на момент T» стал бы неоднозначным.
--
-- Что делает миграция. Триггер версии под блокировкой смены (она уже берётся для проверки
-- номера) назначает created_at = max(текущее время сервера, время предыдущей версии + 1 мкс).
-- Время версии теперь назначает БД, а не вызывающий: явно переданное значение перезаписывается.
-- Существующие версии не меняются (триггер срабатывает только на вставку).
--
-- Идемпотентна: CREATE OR REPLACE.

CREATE OR REPLACE FUNCTION roster_versions_before_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  st      TEXT;
  cur     INTEGER;
  prev_at TIMESTAMPTZ;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('roster_shift:' || NEW.shift_id::text, 0));
  SELECT status INTO st FROM shifts WHERE id = NEW.shift_id;
  IF st IS DISTINCT FROM 'planned' THEN
    RAISE EXCEPTION 'roster_shift_not_planned: a roster version needs a planned (not cancelled) shift'
      USING ERRCODE = '23514';
  END IF;
  SELECT COALESCE(max(version), 0), max(created_at) INTO cur, prev_at
    FROM roster_versions WHERE shift_id = NEW.shift_id;
  IF NEW.version <> cur + 1 THEN
    RAISE EXCEPTION 'roster_version_conflict: expected version %, got %', cur + 1, NEW.version
      USING ERRCODE = '23514';
  END IF;
  -- Время версии: момент фиксации под блокировкой, строго позже предыдущей версии.
  NEW.created_at := GREATEST(clock_timestamp(), COALESCE(prev_at + INTERVAL '1 microsecond', clock_timestamp()));
  RETURN NEW;
END;
$$;
