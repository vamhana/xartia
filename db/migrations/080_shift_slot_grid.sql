-- ID: D.2.01.80 (закрепить в реестре на этапе 7 плана Фазы 3).
-- Фаза 2.1 (решение владельца D1 от 2026-12-19, ТЗ Фазы 3): сетка фиксированных смен.
--
-- Расписание состоит из четырёх слотов в сутках UTC по 4 часа: 00:00–04:00, 06:00–10:00,
-- 12:00–16:00, 18:00–22:00. Между слотами два часа перехода: он получается сам, соседние слоты
-- разделены двумя часами, отдельной проверки не требует. Лимит «не более 4 смен в сутки» этим
-- становится структурным: пятого слота в сутках нет. Триггер лимита (077) и EXCLUDE остаются как
-- вторая линия защиты и от гонок не отказываются.
--
-- Ограничение создаётся NOT VALID. Так миграция не падает на уже существующих сменах произвольной
-- длины (в тестовых данных Фазы 2 они были): ограничение действует для всех НОВЫХ и ИЗМЕНЯЕМЫХ
-- строк, а старые не проверяются. PostgreSQL проверяет CHECK у любой обновляемой строки, поэтому
-- отменённые смены из проверки исключены: иначе старую смену вне сетки нельзя было бы даже
-- отменить. Вне сетки допустима только отменённая смена (она ничего не занимает).
--
-- В конце миграция пробует VALIDATE. Если вне сетки остались неотменённые смены, VALIDATE не
-- проходит, миграция сообщает об этом (NOTICE) и ограничение остаётся NOT VALID: оно по-прежнему
-- защищает новые данные. Найти нарушителей:
--   SELECT id, work_cell_id, starts_at, ends_at FROM shifts
--    WHERE status <> 'cancelled' AND NOT (
--          date_part('hour', starts_at AT TIME ZONE 'UTC') IN (0, 6, 12, 18)
--      AND date_part('minute', starts_at AT TIME ZONE 'UTC') = 0
--      AND date_part('second', starts_at AT TIME ZONE 'UTC') = 0
--      AND ends_at - starts_at = INTERVAL '4 hours');
-- После переноса их в слоты (rescheduleShift) или отмены: ALTER TABLE shifts VALIDATE CONSTRAINT shifts_slot_grid;
--
-- Выражение использует только неизменяемые операции: AT TIME ZONE 'UTC' над timestamptz и разность
-- двух timestamptz (timestamptz_mi), никаких зависимостей от пояса сессии.

ALTER TABLE shifts
  ADD CONSTRAINT shifts_slot_grid CHECK (
    status = 'cancelled'
    OR (
      date_part('hour', starts_at AT TIME ZONE 'UTC') IN (0, 6, 12, 18)
      AND date_part('minute', starts_at AT TIME ZONE 'UTC') = 0
      AND date_part('second', starts_at AT TIME ZONE 'UTC') = 0
      AND ends_at - starts_at = INTERVAL '4 hours'
    )
  ) NOT VALID;

COMMENT ON CONSTRAINT shifts_slot_grid ON shifts IS
  'Неотменённая смена занимает один из четырёх слотов суток UTC: начало в 00, 06, 12 или 18 часов, длительность 4 часа (D1, Фаза 2.1)';

DO $$
BEGIN
  ALTER TABLE shifts VALIDATE CONSTRAINT shifts_slot_grid;
  RAISE NOTICE 'shifts_slot_grid: проверка пройдена, все неотменённые смены лежат в слотах';
EXCEPTION WHEN check_violation THEN
  RAISE NOTICE 'shifts_slot_grid остаётся NOT VALID: есть неотменённые смены вне сетки слотов; перенесите или отмените их и выполните VALIDATE CONSTRAINT (запрос нарушителей в заголовке миграции)';
END
$$;
