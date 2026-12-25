-- ID: D.2.01.82 (закрепить в реестре на этапе 7 плана Фазы 3).
-- Фаза 3, этап 3: история мандата и защита мандата Coordinator на уровне БД.
-- Требует миграцию 081 (значение статуса 'proposed' и новые колонки).
--
-- 1. mandate_events: история мандата, которую нельзя переписать. Строка mandates изменяема (статус,
--    срок), а ТЗ требует хранить неизменяемо, на каком основании мандат выдан, принят, отозван или
--    истёк (§8.5). Снимок результата проверки пригодности пишется в payload события.
--    * Событие существующего мандата нельзя изменить или удалить, таблицу нельзя очистить (TRUNCATE).
--    * История исчезает только вместе с самим мандатом (ON DELETE CASCADE, как rotations): так прежние
--      скрипты, которые в конце удаляют созданные мандаты (около 25 тестовых), продолжают работать;
--      приложение мандаты не удаляет.
--    * actor_id без внешнего ключа, как в журнале аудита: история переживает удаление участника.
--      NULL означает системное действие (фоновое истечение).
-- 2. Мандаты COORDINATOR, созданные общим путём (POST /mandates) до этой миграции, силы не имели
--    (роли в enum не было) и не прошли предложение и принятие. Чтобы они не стали действующими
--    после добавления роли, активные из них отзываются, событие содержит причину.
-- 3. mandates_coordinator_shape: мандат COORDINATOR либо предложение (срок ответа обязателен,
--    принятия ещё нет), либо принятый (valid_from = accepted_at, срок ровно 168 часов), либо
--    отклонённое или просроченное предложение и закрытые прежние записи.
-- 4. Не более одного мандата COORDINATOR в состояниях active и proposed на участника.
--
-- Историю пишет сервис в той же транзакции, что и изменение статуса.

CREATE TABLE IF NOT EXISTS mandate_events (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- seq даёт устойчивый порядок: события одной транзакции имеют одинаковое created_at.
  seq        BIGINT GENERATED ALWAYS AS IDENTITY,
  mandate_id UUID NOT NULL REFERENCES mandates(id) ON DELETE CASCADE,
  event_type VARCHAR(16) NOT NULL
             CHECK (event_type IN ('created', 'proposed', 'accepted', 'declined', 'lapsed',
                                   'expired', 'revoked', 'rotated')),
  actor_id   UUID,
  reason     TEXT,
  payload    JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_mandate_events_mandate ON mandate_events (mandate_id, seq);

COMMENT ON TABLE mandate_events IS 'Неизменяемая история мандатов (Фаза 3). actor_id NULL это системное действие';

-- Защита построчная: UPDATE запрещён всегда, DELETE разрешён только тогда, когда мандата уже нет
-- (каскадное удаление вместе с мандатом). Прямое удаление события существующего мандата отклоняется.
CREATE OR REPLACE FUNCTION mandate_events_row_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM mandates WHERE id = OLD.mandate_id) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'work_append_only: % is append-only (% not allowed)', TG_TABLE_NAME, TG_OP
    USING ERRCODE = '23514';
END;
$$;

DROP TRIGGER IF EXISTS trg_mandate_events_no_update ON mandate_events;
CREATE TRIGGER trg_mandate_events_no_update
  BEFORE UPDATE OR DELETE ON mandate_events
  FOR EACH ROW EXECUTE FUNCTION mandate_events_row_guard();

-- work_append_only_guard() создана миграцией 077 и не зависит от таблицы (сообщение берёт имя из TG_TABLE_NAME).
DROP TRIGGER IF EXISTS trg_mandate_events_no_truncate ON mandate_events;
CREATE TRIGGER trg_mandate_events_no_truncate
  BEFORE TRUNCATE ON mandate_events
  FOR EACH STATEMENT EXECUTE FUNCTION work_append_only_guard();

-- 2. Обезвреживание прежних активных мандатов COORDINATOR без принятия.
WITH legacy AS (
  UPDATE mandates
     SET status = 'revoked'
   WHERE function = 'COORDINATOR' AND status = 'active' AND accepted_at IS NULL
  RETURNING id
)
INSERT INTO mandate_events (mandate_id, event_type, actor_id, reason, payload)
SELECT id, 'revoked', NULL, 'legacy_coordinator_mandate_without_offer',
       jsonb_build_object('migration', '082')
  FROM legacy;

-- 3. Форма мандата COORDINATOR.
ALTER TABLE mandates
  ADD CONSTRAINT mandates_coordinator_shape CHECK (
    function <> 'COORDINATOR'
    OR (status = 'proposed' AND accepted_at IS NULL AND valid_from IS NULL
        AND offer_expires_at IS NOT NULL AND expires_at = offer_expires_at)
    OR (accepted_at IS NOT NULL AND valid_from = accepted_at
        AND expires_at - accepted_at = INTERVAL '168 hours')
    OR (accepted_at IS NULL AND status IN ('revoked', 'expired'))
  );

-- 4. Один открытый мандат COORDINATOR на участника.
CREATE UNIQUE INDEX IF NOT EXISTS uq_mandates_coordinator_open
  ON mandates (holder_id)
  WHERE function = 'COORDINATOR' AND status IN ('active', 'proposed');

-- Поиск просроченных предложений фоновой задачей.
CREATE INDEX IF NOT EXISTS idx_mandates_offer_expires
  ON mandates (offer_expires_at)
  WHERE status = 'proposed';
