-- Кандидат ID: D.2.01.83 (закрепить в реестре на этапе 7 плана Фазы 3).
-- Фаза 3, этап 4а: решения о требованиях к координатору в зонах ЗПО (phase-3-domain-decisions.md §3.5).
--
-- Таблица только дополняется: изменение решения это новая версия той же зоны направления.
-- Темы зоны обязаны входить в исключительную или разделяемую компетенцию направления (ст. 4.0.5);
-- проверка повторяет сервисную, чтобы прямой SQL не присвоил чужую ЗПО. Смежная компетенция не допускается.
-- decided_by без внешнего ключа, как в журнале аудита: история переживает удаление участника.

CREATE TABLE IF NOT EXISTS direction_decisions (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  direction_id    UUID NOT NULL REFERENCES directions(id) ON DELETE RESTRICT,
  zone_id         VARCHAR(200) NOT NULL CHECK (btrim(zone_id) <> '' AND zone_id = btrim(zone_id)),
  version         INT NOT NULL CHECK (version >= 1),
  supersedes_id   UUID UNIQUE REFERENCES direction_decisions(id),
  competence_kind VARCHAR(16) NOT NULL CHECK (competence_kind IN ('exclusive', 'shared')),
  zone_topics     JSONB NOT NULL CHECK (jsonb_typeof(zone_topics) = 'array' AND zone_topics <> '[]'::jsonb),
  title           VARCHAR(256) NOT NULL CHECK (btrim(title) <> ''),
  document_ref    VARCHAR(512) NOT NULL CHECK (btrim(document_ref) <> ''),
  requirements    JSONB NOT NULL CHECK (jsonb_typeof(requirements) = 'object'),
  permit_ids      JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(permit_ids) = 'array'),
  decided_by      UUID NOT NULL,
  decided_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT direction_decisions_version UNIQUE (direction_id, zone_id, version),
  CONSTRAINT direction_decisions_chain CHECK ((version = 1) = (supersedes_id IS NULL))
);

CREATE OR REPLACE FUNCTION direction_decisions_check_insert() RETURNS trigger AS $$
DECLARE
  zone JSONB;
BEGIN
  SELECT CASE NEW.competence_kind WHEN 'exclusive' THEN d.zone_exclusive ELSE d.zone_shared END
    INTO zone FROM directions d WHERE d.id = NEW.direction_id;
  IF zone IS NULL OR NOT zone @> NEW.zone_topics THEN
    RAISE EXCEPTION 'direction_decision_outside_zpo' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.supersedes_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM direction_decisions p
     WHERE p.id = NEW.supersedes_id AND p.direction_id = NEW.direction_id
       AND p.zone_id = NEW.zone_id AND p.version = NEW.version - 1
  ) THEN
    RAISE EXCEPTION 'direction_decision_bad_chain' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION direction_decisions_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'direction_decisions_append_only';
END $$ LANGUAGE plpgsql;

CREATE TRIGGER direction_decisions_insert BEFORE INSERT ON direction_decisions
  FOR EACH ROW EXECUTE FUNCTION direction_decisions_check_insert();
CREATE TRIGGER direction_decisions_no_change BEFORE UPDATE OR DELETE ON direction_decisions
  FOR EACH ROW EXECUTE FUNCTION direction_decisions_immutable();
CREATE TRIGGER direction_decisions_no_truncate BEFORE TRUNCATE ON direction_decisions
  FOR EACH STATEMENT EXECUTE FUNCTION direction_decisions_immutable();
