-- Разовая уборка следов смоуков test-work-cells-shifts.ts, test-shift-rosters.ts и test-coordinator-mandates.ts (мандаты).
--
-- Зачем. Смоуки фиксируют данные (параллельные сценарии иначе не проверить): рабочие ячейки,
-- смены, версии ростера, задачу-маркер и участников «smoke-roster-N». Сами они чистят за собой,
-- только если пользователь БД суперпользователь (смены и ростеры неизменяемы триггерами). На
-- dev-БД с обычным пользователем следы копятся. Это безопасно (смоуки перезапускаемы), но
-- их можно убрать одним запуском ЭТОГО файла.
--
-- Требования: запуск ПОД СУПЕРПОЛЬЗОВАТЕЛЕМ (файл сам откажется иначе). Удаляются только строки
-- с маркерами смоуков: задачи с описанием 'smoke-work-cells' / 'smoke-roster' / 'smoke-wcapi' и всё, что на них
-- опирается, участники с именем 'smoke-roster-%', фикстурные атомы CYB.ATOM.92xx. Если на
-- участников смоука ссылаются строки вне маркированных смен, файл останавливается, ничего не удалив.
--
-- Запуск, например:
--   docker exec -i <контейнер-postgres> psql -U postgres -d <база> < scripts/cleanup-work-cells-smoke.sql
--
-- НЕ запускать на production-базе.

BEGIN;

DO $$
BEGIN
  IF current_setting('is_superuser') <> 'on' THEN
    RAISE EXCEPTION 'нужен суперпользователь БД (неизменяемые таблицы чистятся только при отключённых триггерах)';
  END IF;
END
$$;

SET LOCAL session_replication_role = 'replica';

CREATE TEMP TABLE _smk_tasks   ON COMMIT DROP AS SELECT id FROM tasks WHERE description IN ('smoke-work-cells', 'smoke-roster', 'smoke-wcapi');
CREATE TEMP TABLE _smk_cells   ON COMMIT DROP AS SELECT id FROM work_cells WHERE task_id IN (SELECT id FROM _smk_tasks);
CREATE TEMP TABLE _smk_shifts  ON COMMIT DROP AS SELECT id FROM shifts WHERE work_cell_id IN (SELECT id FROM _smk_cells);
CREATE TEMP TABLE _smk_vers    ON COMMIT DROP AS SELECT id FROM roster_versions WHERE shift_id IN (SELECT id FROM _smk_shifts);
CREATE TEMP TABLE _smk_people  ON COMMIT DROP AS SELECT id FROM participants WHERE name LIKE 'smoke-roster-%';

-- Предохранитель: участники смоука не должны фигурировать вне маркированных смен.
DO $$
DECLARE
  stray INTEGER;
BEGIN
  SELECT count(*) INTO stray FROM roster_positions rp
   WHERE rp.participant_id IN (SELECT id FROM _smk_people)
     AND rp.roster_version_id NOT IN (SELECT id FROM _smk_vers);
  IF stray > 0 THEN
    RAISE EXCEPTION 'участники смоука стоят в % позициях ростеров вне маркированных смен: уборка остановлена', stray;
  END IF;
  SELECT count(*) INTO stray FROM shifts s
   WHERE s.created_by IN (SELECT id FROM _smk_people) AND s.id NOT IN (SELECT id FROM _smk_shifts);
  IF stray > 0 THEN
    RAISE EXCEPTION 'участники смоука создали % смен вне маркированных ячеек: уборка остановлена', stray;
  END IF;
END
$$;

DELETE FROM roster_confirmations WHERE roster_version_id IN (SELECT id FROM _smk_vers);
DELETE FROM roster_positions     WHERE roster_version_id IN (SELECT id FROM _smk_vers);
DELETE FROM roster_versions      WHERE id IN (SELECT id FROM _smk_vers);
DELETE FROM shift_events         WHERE shift_id IN (SELECT id FROM _smk_shifts);
DELETE FROM shifts               WHERE id IN (SELECT id FROM _smk_shifts);
DELETE FROM work_cells           WHERE id IN (SELECT id FROM _smk_cells);
DELETE FROM task_profiles        WHERE task_id IN (SELECT id FROM _smk_tasks);
DELETE FROM passport_assessments WHERE participant_id IN (SELECT id FROM _smk_people) OR atom_id LIKE 'CYB.ATOM.92__';
DELETE FROM person_atom_states   WHERE participant_id IN (SELECT id FROM _smk_people) OR atom_id LIKE 'CYB.ATOM.92__';
DELETE FROM competency_atoms     WHERE atom_id LIKE 'CYB.ATOM.92__';
DELETE FROM participants         WHERE id IN (SELECT id FROM _smk_people);
DELETE FROM tasks                WHERE id IN (SELECT id FROM _smk_tasks);

-- Мандаты и история смоука test-coordinator-mandates.ts (Фаза 3). Участники «smoke-cm-…» остаются:
-- на них ссылается журнал аудита. История мандатов неизменяема триггерами, но в режиме replica они не срабатывают.
CREATE TEMP TABLE _smk_cm_people ON COMMIT DROP AS SELECT id FROM participants WHERE name LIKE 'smoke-cm-%';
CREATE TEMP TABLE _smk_cm_mandates ON COMMIT DROP AS SELECT id FROM mandates WHERE holder_id IN (SELECT id FROM _smk_cm_people);
DELETE FROM mandate_events WHERE mandate_id IN (SELECT id FROM _smk_cm_mandates);
DELETE FROM rotations      WHERE mandate_id IN (SELECT id FROM _smk_cm_mandates) OR successor_id IN (SELECT id FROM _smk_cm_people);
DELETE FROM cooldowns      WHERE participant_id IN (SELECT id FROM _smk_cm_people);
DELETE FROM mandates       WHERE id IN (SELECT id FROM _smk_cm_mandates);

COMMIT;
