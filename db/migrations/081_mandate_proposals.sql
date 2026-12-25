-- ID: D.2.01.81 (закрепить в реестре на этапе 7 плана Фазы 3).
-- Фаза 3, этап 3 (решение владельца D3): предложение и принятие мандата.
--
-- Мандат Coordinator становится действующим только после явного принятия участником (контракт v0.2,
-- §18.1 ТЗ Фазы 3). Для этого нужны состояние «предложен» и три отметки времени:
--   * status = 'proposed': предложение выдано, прав не даёт (RBAC читает только 'active');
--   * valid_from: начало действия мандата (для Coordinator равно accepted_at; у прежних мандатов NULL,
--     начало это granted_at);
--   * accepted_at: когда участник принял предложение (у прежних мандатов NULL);
--   * offer_expires_at: до какого момента предложение можно принять. Срок задаёт выдающий явно:
--     ТЗ числа по умолчанию не называет.
-- Отказ и непринятие по сроку не вводят новых значений статуса: отказ это 'revoked', просроченное
-- предложение это 'expired'; различие хранится в событии истории (миграция 082).
--
-- Значение enum и его использование в одной транзакции нельзя (runner выполняет файл в транзакции),
-- поэтому ограничения и индексы, использующие 'proposed', вынесены в миграцию 082.

ALTER TYPE mandate_status_enum ADD VALUE IF NOT EXISTS 'proposed';

ALTER TABLE mandates
  ADD COLUMN IF NOT EXISTS valid_from       TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS accepted_at      TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS offer_expires_at TIMESTAMPTZ;

COMMENT ON COLUMN mandates.valid_from IS 'Начало действия мандата. Для Coordinator равно accepted_at; у прежних мандатов NULL (начало это granted_at)';
COMMENT ON COLUMN mandates.accepted_at IS 'Когда участник принял предложение мандата; NULL у прежних мандатов и у непринятых предложений';
COMMENT ON COLUMN mandates.offer_expires_at IS 'До какого момента предложение (status = proposed) можно принять; задаёт выдающий';
