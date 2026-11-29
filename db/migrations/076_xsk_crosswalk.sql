-- ============================================================================
-- 076 — Crosswalk XSK ↔ CYB.ATOM: версионированные связи и журнал решений
--       (Фаза 1, этап 6b; §4.3 плана xartia-core-implementation).
--
-- Модель (many-to-many, версии обеих сторон):
--   xsk_atom_crosswalk_links      — НЕИЗМЕНЯЕМЫЕ факты связи: версия каталога XSK
--                                   + Skill ID, Atom ID + версия атома, тип связи,
--                                   scope, основание, источник, инициатор.
--   xsk_atom_crosswalk_decisions  — НЕИЗМЕНЯЕМЫЙ журнал решений: candidate →
--                                   in_review → approved | rejected; кто, когда,
--                                   по какой процедуре, номер решения по связи.
--   xsk_atom_match_reviews        — результат «прямого соответствия нет»
--                                   (no_direct_match): НЕ связь, а итог рассмотрения.
--   xsk_atom_crosswalk_current    — представление: текущее состояние связи и
--                                   признак действия (см. ниже).
--
-- Принципы:
--   * Состояние = последнее решение журнала. Старые решения не переписываются.
--   * Тип связи — закрытый словарь: refines | overlaps | contextualizes.
--   * scope в фазе 1 один: 'catalog' (расширять только осознанным изменением).
--   * «Истекла» ВЫЧИСЛЯЕТСЯ: утверждённая связь действует (is_effective) только
--     пока версия атома равна версии в связи, атом не deprecated, а версия
--     каталога XSK в связи равна последней импортированной. При смене версии
--     нужна новая связь/новое решение; прошлое не трогаем.
--   * Только is_effective = true вправе влиять на Matching, назначение, допуски.
--     Candidate / in_review / rejected / expired не влияют никуда. На этапе 6b
--     связь не читает НИ ОДИН потребитель (закреплено тестом).
--   * Правила переходов и запрет «инициатор утверждает свою связь» зашиты в
--     триггер БД: их нельзя обойти ни одним путём записи.
--
-- Ничего не создаётся автоматически: предварительные ссылки из документов
-- атомов не импортируются (этап 6c, только как candidate).
--
-- Транзакцию открывает раннер (scripts/migrate.ts). Идемпотентна.
-- ============================================================================

CREATE TABLE IF NOT EXISTS xsk_atom_crosswalk_links (
  id                   UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  xsk_catalog_version  VARCHAR(16) NOT NULL,
  xsk_skill_id         VARCHAR(16) NOT NULL,
  atom_id              TEXT        NOT NULL REFERENCES competency_atoms(atom_id) ON DELETE RESTRICT,
  atom_version         VARCHAR(16) NOT NULL,
  relation_type        TEXT        NOT NULL,
  scope                TEXT        NOT NULL DEFAULT 'catalog',
  basis                TEXT        NOT NULL,
  source               TEXT        NOT NULL,
  created_by           UUID        REFERENCES participants(id) ON DELETE RESTRICT,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (xsk_catalog_version, xsk_skill_id)
    REFERENCES xsk_skills(catalog_version, skill_id) ON DELETE RESTRICT,
  CONSTRAINT uq_xsk_crosswalk_link
    UNIQUE (xsk_catalog_version, xsk_skill_id, atom_id, atom_version, relation_type),
  CONSTRAINT chk_xsk_crosswalk_relation
    CHECK (relation_type IN ('refines', 'overlaps', 'contextualizes')),
  CONSTRAINT chk_xsk_crosswalk_scope CHECK (scope = 'catalog'),
  CONSTRAINT chk_xsk_crosswalk_basis CHECK (length(btrim(basis)) > 0),
  CONSTRAINT chk_xsk_crosswalk_source CHECK (length(btrim(source)) > 0),
  CONSTRAINT chk_xsk_crosswalk_creator
    CHECK (created_by IS NOT NULL OR source LIKE 'import:%')
);

CREATE INDEX IF NOT EXISTS idx_xsk_crosswalk_links_atom
  ON xsk_atom_crosswalk_links (atom_id);
CREATE INDEX IF NOT EXISTS idx_xsk_crosswalk_links_skill
  ON xsk_atom_crosswalk_links (xsk_catalog_version, xsk_skill_id);

CREATE TABLE IF NOT EXISTS xsk_atom_crosswalk_decisions (
  id                UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  link_id           UUID        NOT NULL REFERENCES xsk_atom_crosswalk_links(id) ON DELETE RESTRICT,
  decision_version  INTEGER     NOT NULL,
  state             TEXT        NOT NULL,
  decided_by        UUID        REFERENCES participants(id) ON DELETE RESTRICT,
  decided_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  rationale         TEXT        NOT NULL,
  procedure         TEXT        NOT NULL DEFAULT 'catalog_governance',
  CONSTRAINT uq_xsk_crosswalk_decision_version UNIQUE (link_id, decision_version),
  CONSTRAINT chk_xsk_crosswalk_state
    CHECK (state IN ('candidate', 'in_review', 'approved', 'rejected')),
  CONSTRAINT chk_xsk_crosswalk_rationale CHECK (length(btrim(rationale)) > 0),
  CONSTRAINT chk_xsk_crosswalk_decider
    CHECK (decided_by IS NOT NULL OR state = 'candidate')
);

CREATE INDEX IF NOT EXISTS idx_xsk_crosswalk_decisions_link
  ON xsk_atom_crosswalk_decisions (link_id, decision_version DESC);

CREATE TABLE IF NOT EXISTS xsk_atom_match_reviews (
  id                   UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  atom_id              TEXT        NOT NULL REFERENCES competency_atoms(atom_id) ON DELETE RESTRICT,
  atom_version         VARCHAR(16) NOT NULL,
  xsk_catalog_version  VARCHAR(16) NOT NULL REFERENCES xsk_catalog_versions(catalog_version) ON DELETE RESTRICT,
  outcome              TEXT        NOT NULL DEFAULT 'no_direct_match',
  rationale            TEXT        NOT NULL,
  decided_by           UUID        NOT NULL REFERENCES participants(id) ON DELETE RESTRICT,
  decided_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_xsk_match_review UNIQUE (atom_id, atom_version, xsk_catalog_version),
  CONSTRAINT chk_xsk_match_outcome CHECK (outcome = 'no_direct_match'),
  CONSTRAINT chk_xsk_match_rationale CHECK (length(btrim(rationale)) > 0)
);

COMMENT ON TABLE xsk_atom_crosswalk_links IS
  'Неизменяемые факты связи XSK↔атом (версии обеих сторон). Состояние — в xsk_atom_crosswalk_decisions.';
COMMENT ON TABLE xsk_atom_crosswalk_decisions IS
  'Неизменяемый журнал решений по связи; состояние = последнее решение.';
COMMENT ON TABLE xsk_atom_match_reviews IS
  'Итог рассмотрения «прямого соответствия XSK нет» для версии атома. Это НЕ связь и не заполняется догадкой.';

-- ── Неизменяемость ───────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION xsk_crosswalk_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'crosswalk records are append-only (% on %)', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'check_violation';
END
$$;

DROP TRIGGER IF EXISTS trg_xsk_crosswalk_links_ro ON xsk_atom_crosswalk_links;
CREATE TRIGGER trg_xsk_crosswalk_links_ro
  BEFORE UPDATE OR DELETE ON xsk_atom_crosswalk_links
  FOR EACH ROW EXECUTE FUNCTION xsk_crosswalk_append_only();
DROP TRIGGER IF EXISTS trg_xsk_crosswalk_links_ro_trunc ON xsk_atom_crosswalk_links;
CREATE TRIGGER trg_xsk_crosswalk_links_ro_trunc
  BEFORE TRUNCATE ON xsk_atom_crosswalk_links
  FOR EACH STATEMENT EXECUTE FUNCTION xsk_crosswalk_append_only();

DROP TRIGGER IF EXISTS trg_xsk_crosswalk_decisions_ro ON xsk_atom_crosswalk_decisions;
CREATE TRIGGER trg_xsk_crosswalk_decisions_ro
  BEFORE UPDATE OR DELETE ON xsk_atom_crosswalk_decisions
  FOR EACH ROW EXECUTE FUNCTION xsk_crosswalk_append_only();
DROP TRIGGER IF EXISTS trg_xsk_crosswalk_decisions_ro_trunc ON xsk_atom_crosswalk_decisions;
CREATE TRIGGER trg_xsk_crosswalk_decisions_ro_trunc
  BEFORE TRUNCATE ON xsk_atom_crosswalk_decisions
  FOR EACH STATEMENT EXECUTE FUNCTION xsk_crosswalk_append_only();

DROP TRIGGER IF EXISTS trg_xsk_match_reviews_ro ON xsk_atom_match_reviews;
CREATE TRIGGER trg_xsk_match_reviews_ro
  BEFORE UPDATE OR DELETE ON xsk_atom_match_reviews
  FOR EACH ROW EXECUTE FUNCTION xsk_crosswalk_append_only();
DROP TRIGGER IF EXISTS trg_xsk_match_reviews_ro_trunc ON xsk_atom_match_reviews;
CREATE TRIGGER trg_xsk_match_reviews_ro_trunc
  BEFORE TRUNCATE ON xsk_atom_match_reviews
  FOR EACH STATEMENT EXECUTE FUNCTION xsk_crosswalk_append_only();

-- ── Правила решений: переходы и запрет самоутверждения ───────────────────
-- Допустимые переходы (зеркало ALLOWED_TRANSITIONS в xsk-crosswalk-rules.ts):
--   (нет)      → candidate
--   candidate  → in_review | rejected
--   in_review  → approved | rejected | candidate   (candidate = возврат на доработку)
--   approved   → rejected                           (отзыв)
--   rejected   → candidate                          (повторное открытие)
-- Решения по одной связи сериализуются блокировкой строки связи.
CREATE OR REPLACE FUNCTION xsk_crosswalk_decision_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  link_creator UUID;
  prev_state   TEXT;
  prev_version INTEGER;
  link_found   BOOLEAN;
BEGIN
  SELECT created_by, TRUE INTO link_creator, link_found
    FROM xsk_atom_crosswalk_links WHERE id = NEW.link_id FOR UPDATE;
  IF link_found IS NOT TRUE THEN
    RAISE EXCEPTION 'crosswalk_link_not_found: %', NEW.link_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  SELECT state, decision_version INTO prev_state, prev_version
    FROM xsk_atom_crosswalk_decisions
   WHERE link_id = NEW.link_id
   ORDER BY decision_version DESC LIMIT 1;

  NEW.decision_version := COALESCE(prev_version, 0) + 1;

  IF prev_state IS NULL THEN
    IF NEW.state <> 'candidate' THEN
      RAISE EXCEPTION 'crosswalk_transition_not_allowed: first decision must be candidate, got %', NEW.state
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NOT (
       (prev_state = 'candidate' AND NEW.state IN ('in_review', 'rejected'))
    OR (prev_state = 'in_review' AND NEW.state IN ('approved', 'rejected', 'candidate'))
    OR (prev_state = 'approved'  AND NEW.state = 'rejected')
    OR (prev_state = 'rejected'  AND NEW.state = 'candidate')
  ) THEN
    RAISE EXCEPTION 'crosswalk_transition_not_allowed: % -> %', prev_state, NEW.state
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.state = 'approved' AND NEW.decided_by IS NOT NULL AND NEW.decided_by = link_creator THEN
    RAISE EXCEPTION 'crosswalk_self_approval: the initiator cannot approve their own link'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END
$$;

DROP TRIGGER IF EXISTS trg_xsk_crosswalk_decision_guard ON xsk_atom_crosswalk_decisions;
CREATE TRIGGER trg_xsk_crosswalk_decision_guard
  BEFORE INSERT ON xsk_atom_crosswalk_decisions
  FOR EACH ROW EXECUTE FUNCTION xsk_crosswalk_decision_guard();

-- ── Текущее состояние и признак действия ─────────────────────────────────
-- is_effective: единственный признак, по которому связь вправе влиять на
-- Matching/назначение/допуски (потребителей на этапе 6b нет).
-- lifecycle_state: approved, у которой версии устарели, показывается как expired.
CREATE OR REPLACE VIEW xsk_atom_crosswalk_current AS
SELECT
  l.id,
  l.xsk_catalog_version,
  l.xsk_skill_id,
  l.atom_id,
  l.atom_version,
  l.relation_type,
  l.scope,
  l.basis,
  l.source,
  l.created_by,
  l.created_at,
  d.state                AS state,
  d.decision_version     AS decision_version,
  d.decided_by           AS decided_by,
  d.decided_at           AS decided_at,
  d.rationale            AS decision_rationale,
  d.procedure            AS decision_procedure,
  ca.version             AS current_atom_version,
  ca.status              AS atom_status,
  (l.atom_version = ca.version)                                     AS atom_version_current,
  (l.xsk_catalog_version = lc.catalog_version)                      AS catalog_version_current,
  (d.state = 'approved'
     AND l.atom_version = ca.version
     AND ca.status <> 'deprecated'
     AND l.xsk_catalog_version = lc.catalog_version)                AS is_effective,
  CASE
    WHEN d.state = 'approved'
         AND NOT (l.atom_version = ca.version
                  AND ca.status <> 'deprecated'
                  AND l.xsk_catalog_version = lc.catalog_version)
      THEN 'expired'
    ELSE d.state
  END                                                               AS lifecycle_state
FROM xsk_atom_crosswalk_links l
JOIN LATERAL (
  SELECT state, decision_version, decided_by, decided_at, rationale, procedure
    FROM xsk_atom_crosswalk_decisions
   WHERE link_id = l.id
   ORDER BY decision_version DESC
   LIMIT 1
) d ON TRUE
JOIN competency_atoms ca ON ca.atom_id = l.atom_id
LEFT JOIN LATERAL (
  SELECT catalog_version
    FROM xsk_catalog_versions
   ORDER BY imported_at DESC, catalog_version DESC
   LIMIT 1
) lc ON TRUE;
