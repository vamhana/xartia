// Кандидат ID: C.1.16.05 (закрепить в реестре на этапе 8 плана фазы 1).
//
// Сервис crosswalk XSK ↔ CYB.ATOM (Фаза 1, этап 6b; миграция 076).
//
//   * создавать связи, переводить их по состояниям и фиксировать «прямого
//     соответствия нет» вправе только FIRST_ARCHITECT и COUNCIL_MEMBER;
//   * инициатор не может утвердить свою связь (проверка и здесь, и в триггере БД);
//   * связь привязана к версии атома и к версии каталога XSK на момент создания;
//     при смене версии она перестаёт действовать (expired) и продвигаться не
//     может, создаётся новая;
//   * Matching, назначение и допуски читать этот модуль НЕ вправе (закреплено
//     тестом); будущий потребитель берёт ТОЛЬКО listEffectiveLinksForAtom.
//
// Все функции принимают необязательный ctx.client: тогда работают внутри уже
// открытой транзакции (так смоук проверяет настоящий код и откатывает следы).

import type { PoolClient, QueryResultRow } from 'pg';

import { query, transaction } from '../../lib/db.js';
import { newUUID } from '../../lib/id.js';
import { ConflictError, ForbiddenError, NotFoundError } from '../errors.js';

import { SKILL_COLUMNS, toSkill, type SkillRow, type XskSkillRecord } from './xsk-catalog.js';
import {
  CROSSWALK_ROLES,
  assertTransitionAllowed,
  mapCrosswalkDbError,
  validateCandidateLinkInput,
  validateTransitionInput,
  type CandidateLinkInput,
  type CrosswalkLifecycleState,
  type CrosswalkRelation,
  type CrosswalkScope,
  type CrosswalkState,
} from './xsk-crosswalk-rules.js';

export interface CrosswalkCtx {
  client?: PoolClient;
}

export interface XskCrosswalkLink {
  id: string;
  xskCatalogVersion: string;
  xskSkillId: string;
  atomId: string;
  atomVersion: string;
  relationType: CrosswalkRelation;
  scope: CrosswalkScope;
  basis: string;
  source: string;
  createdBy: string | null;
  createdAt: string;
  state: CrosswalkState;
  /** approved с устаревшими версиями показывается как expired. */
  lifecycleState: CrosswalkLifecycleState;
  decisionVersion: number;
  decidedBy: string | null;
  decidedAt: string;
  decisionRationale: string;
  decisionProcedure: string;
  currentAtomVersion: string;
  atomStatus: string;
  atomVersionCurrent: boolean;
  catalogVersionCurrent: boolean;
  /** Единственный признак, по которому связь вправе на что-то влиять. */
  isEffective: boolean;
}

export interface XskCrosswalkLinkDetail extends XskCrosswalkLink {
  /** Запись навыка XSK ИМЕННО той версии каталога, на которую указывает связь. */
  xskSkill: XskSkillRecord;
}

export interface XskCrosswalkDecision {
  id: string;
  linkId: string;
  decisionVersion: number;
  state: CrosswalkState;
  decidedBy: string | null;
  decidedAt: string;
  rationale: string;
  procedure: string;
}

export interface XskMatchReview {
  id: string;
  atomId: string;
  atomVersion: string;
  xskCatalogVersion: string;
  outcome: 'no_direct_match';
  rationale: string;
  decidedBy: string;
  decidedAt: string;
}

// ─────────────────────────────────────────────────────────────────────
// Вспомогательное
// ─────────────────────────────────────────────────────────────────────

async function rows<T extends QueryResultRow>(ctx: CrosswalkCtx | undefined, sql: string, params: unknown[] = []): Promise<T[]> {
  if (ctx?.client) {
    return (await ctx.client.query(sql, params)).rows as T[];
  }
  return query<T>(sql, params);
}

async function inTx<T>(ctx: CrosswalkCtx | undefined, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  if (ctx?.client) {
    return fn(ctx.client);
  }
  return transaction(fn);
}

async function requirePrivileged(c: PoolClient, actorId: string): Promise<void> {
  const r = await c.query<{ n: number }>(
    `SELECT COUNT(*)::int AS n
       FROM participant_roles pr
       JOIN roles r ON r.id = pr.role_id
      WHERE pr.participant_id = $1
        AND pr.status = 'active'
        AND (pr.valid_to IS NULL OR pr.valid_to > now())
        AND r.name = ANY($2::text[])`,
    [actorId, [...CROSSWALK_ROLES]],
  );
  if ((r.rows[0]?.n ?? 0) === 0) {
    throw new ForbiddenError(
      `Crosswalk can be changed only by ${CROSSWALK_ROLES.join(' or ')}`,
      { reason: 'crosswalk_forbidden' },
    );
  }
}

async function latestCatalogVersion(c: PoolClient): Promise<string | null> {
  const r = await c.query<{ catalog_version: string }>(
    `SELECT catalog_version FROM xsk_catalog_versions
      ORDER BY imported_at DESC, catalog_version DESC LIMIT 1`,
  );
  return r.rows[0]?.catalog_version ?? null;
}

interface LinkRow {
  id: string;
  xsk_catalog_version: string;
  xsk_skill_id: string;
  atom_id: string;
  atom_version: string;
  relation_type: CrosswalkRelation;
  scope: CrosswalkScope;
  basis: string;
  source: string;
  created_by: string | null;
  created_at: Date;
  state: CrosswalkState;
  decision_version: number;
  decided_by: string | null;
  decided_at: Date;
  decision_rationale: string;
  decision_procedure: string;
  current_atom_version: string;
  atom_status: string;
  atom_version_current: boolean;
  catalog_version_current: boolean;
  is_effective: boolean;
  lifecycle_state: CrosswalkLifecycleState;
}

function toLink(r: LinkRow): XskCrosswalkLink {
  return {
    id: r.id,
    xskCatalogVersion: r.xsk_catalog_version,
    xskSkillId: r.xsk_skill_id,
    atomId: r.atom_id,
    atomVersion: r.atom_version,
    relationType: r.relation_type,
    scope: r.scope,
    basis: r.basis,
    source: r.source,
    createdBy: r.created_by,
    createdAt: r.created_at.toISOString(),
    state: r.state,
    lifecycleState: r.lifecycle_state,
    decisionVersion: r.decision_version,
    decidedBy: r.decided_by,
    decidedAt: r.decided_at.toISOString(),
    decisionRationale: r.decision_rationale,
    decisionProcedure: r.decision_procedure,
    currentAtomVersion: r.current_atom_version,
    atomStatus: r.atom_status,
    atomVersionCurrent: r.atom_version_current,
    catalogVersionCurrent: r.catalog_version_current,
    isEffective: r.is_effective,
  };
}

const LINK_COLUMNS = `id, xsk_catalog_version, xsk_skill_id, atom_id, atom_version, relation_type,
  scope, basis, source, created_by, created_at, state, decision_version, decided_by, decided_at,
  decision_rationale, decision_procedure, current_atom_version, atom_status,
  atom_version_current, catalog_version_current, is_effective, lifecycle_state`;

async function loadLink(ctx: CrosswalkCtx | undefined, linkId: string): Promise<XskCrosswalkLink> {
  const found = await rows<LinkRow>(
    ctx, `SELECT ${LINK_COLUMNS} FROM xsk_atom_crosswalk_current WHERE id = $1`, [linkId],
  );
  if (!found[0]) {
    throw new NotFoundError('Crosswalk link', linkId);
  }
  return toLink(found[0]);
}

// ─────────────────────────────────────────────────────────────────────
// Связи
// ─────────────────────────────────────────────────────────────────────

/**
 * Создаёт кандидатную связь на ПОСЛЕДНЕЙ импортированной версии каталога XSK и
 * ТЕКУЩЕЙ версии атома. Кандидат ни на что не влияет.
 */
export async function createCandidateLink(
  actorId: string,
  input: CandidateLinkInput,
  ctx?: CrosswalkCtx,
): Promise<XskCrosswalkLink> {
  validateCandidateLinkInput(input);
  const id = await inTx(ctx, async (c) => {
    await requirePrivileged(c, actorId);

    const catalogVersion = await latestCatalogVersion(c);
    if (catalogVersion === null) {
      throw new ConflictError('The XSK catalog is not imported yet', { reason: 'xsk_catalog_not_imported' });
    }
    const skill = await c.query(
      'SELECT 1 FROM xsk_skills WHERE catalog_version = $1 AND skill_id = $2',
      [catalogVersion, input.xskSkillId],
    );
    if (skill.rowCount === 0) {
      throw new NotFoundError('XSK skill', input.xskSkillId);
    }
    const atom = (await c.query<{ version: string; status: string }>(
      'SELECT version, status FROM competency_atoms WHERE atom_id = $1', [input.atomId],
    )).rows[0];
    if (!atom) {
      throw new NotFoundError('Atom', input.atomId);
    }
    if (atom.status === 'deprecated') {
      throw new ConflictError(`Atom ${input.atomId} is deprecated`, { reason: 'atom_deprecated', atom_id: input.atomId });
    }

    const linkId = newUUID();
    const ins = await c.query<{ id: string }>(
      `INSERT INTO xsk_atom_crosswalk_links
         (id, xsk_catalog_version, xsk_skill_id, atom_id, atom_version,
          relation_type, scope, basis, source, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT ON CONSTRAINT uq_xsk_crosswalk_link DO NOTHING
       RETURNING id`,
      [linkId, catalogVersion, input.xskSkillId, input.atomId, atom.version,
        input.relationType, input.scope ?? 'catalog', input.basis, input.source ?? 'manual', actorId],
    );
    if (ins.rowCount === 0) {
      const existing = await c.query<{ id: string }>(
        `SELECT id FROM xsk_atom_crosswalk_links
          WHERE xsk_catalog_version = $1 AND xsk_skill_id = $2 AND atom_id = $3
            AND atom_version = $4 AND relation_type = $5`,
        [catalogVersion, input.xskSkillId, input.atomId, atom.version, input.relationType],
      );
      throw new ConflictError('This crosswalk link already exists', {
        reason: 'crosswalk_link_exists',
        link_id: existing.rows[0]?.id ?? null,
      });
    }
    try {
      await c.query(
        `INSERT INTO xsk_atom_crosswalk_decisions (link_id, state, decided_by, rationale)
         VALUES ($1, 'candidate', $2, $3)`,
        [linkId, actorId, input.basis],
      );
    } catch (e) {
      throw mapCrosswalkDbError(e);
    }
    return linkId;
  });
  return loadLink(ctx, id);
}

/**
 * Переводит связь в новое состояние. Каждый переход фиксируется решением в
 * журнале (кто, когда, обоснование); старые решения не меняются.
 */
export async function transitionLink(
  actorId: string,
  linkId: string,
  toState: string,
  rationale: string,
  ctx?: CrosswalkCtx,
): Promise<XskCrosswalkLink> {
  const to = validateTransitionInput(toState, rationale);
  await inTx(ctx, async (c) => {
    await requirePrivileged(c, actorId);
    // Сериализуем решения по одной связи (то же делает триггер БД).
    const locked = await c.query('SELECT 1 FROM xsk_atom_crosswalk_links WHERE id = $1 FOR UPDATE', [linkId]);
    if (locked.rowCount === 0) {
      throw new NotFoundError('Crosswalk link', linkId);
    }
    const current = (await c.query<LinkRow>(
      `SELECT ${LINK_COLUMNS} FROM xsk_atom_crosswalk_current WHERE id = $1`, [linkId],
    )).rows[0];
    if (!current) {
      throw new NotFoundError('Crosswalk link', linkId);
    }
    assertTransitionAllowed({
      from: current.state,
      to,
      actorId,
      linkCreatedBy: current.created_by,
      linkAtomVersion: current.atom_version,
      currentAtomVersion: current.current_atom_version,
      atomStatus: current.atom_status,
      linkCatalogVersion: current.xsk_catalog_version,
      latestCatalogVersion: await latestCatalogVersion(c),
    });
    try {
      await c.query(
        `INSERT INTO xsk_atom_crosswalk_decisions (link_id, state, decided_by, rationale)
         VALUES ($1, $2, $3, $4)`,
        [linkId, to, actorId, rationale],
      );
    } catch (e) {
      throw mapCrosswalkDbError(e);
    }
  });
  return loadLink(ctx, linkId);
}

/** Связь вместе с записью навыка XSK той версии каталога, на которую она указывает. */
export async function getLinkDetail(linkId: string, ctx?: CrosswalkCtx): Promise<XskCrosswalkLinkDetail> {
  const link = await loadLink(ctx, linkId);
  const skill = await rows<SkillRow>(
    ctx,
    `SELECT ${SKILL_COLUMNS} FROM xsk_skills WHERE catalog_version = $1 AND skill_id = $2`,
    [link.xskCatalogVersion, link.xskSkillId],
  );
  if (!skill[0]) {
    throw new NotFoundError('XSK skill', link.xskSkillId);
  }
  return { ...link, xskSkill: toSkill(skill[0]) };
}

/** Полный журнал решений по связи, от первого к последнему. */
export async function getLinkHistory(linkId: string, ctx?: CrosswalkCtx): Promise<XskCrosswalkDecision[]> {
  await loadLink(ctx, linkId);
  const found = await rows<{
    id: string; link_id: string; decision_version: number; state: CrosswalkState;
    decided_by: string | null; decided_at: Date; rationale: string; procedure: string;
  }>(
    ctx,
    `SELECT id, link_id, decision_version, state, decided_by, decided_at, rationale, procedure
       FROM xsk_atom_crosswalk_decisions WHERE link_id = $1 ORDER BY decision_version`,
    [linkId],
  );
  return found.map((d) => ({
    id: d.id, linkId: d.link_id, decisionVersion: d.decision_version, state: d.state,
    decidedBy: d.decided_by, decidedAt: d.decided_at.toISOString(),
    rationale: d.rationale, procedure: d.procedure,
  }));
}

export interface ListLinksOptions {
  atomId?: string;
  xskSkillId?: string;
  catalogVersion?: string;
  /** Состояние для показа: candidate | in_review | approved | rejected | expired. */
  lifecycleState?: CrosswalkLifecycleState;
  effectiveOnly?: boolean;
  limit?: number;
  offset?: number;
}

export async function listLinks(
  opts: ListLinksOptions,
  ctx?: CrosswalkCtx,
): Promise<{ items: XskCrosswalkLink[]; total: number }> {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 500);
  const offset = Math.max(opts.offset ?? 0, 0);
  const where = `($1::text IS NULL OR atom_id = $1)
    AND ($2::text IS NULL OR xsk_skill_id = $2)
    AND ($3::text IS NULL OR xsk_catalog_version = $3)
    AND ($4::text IS NULL OR lifecycle_state = $4)
    AND ($5::boolean IS NOT TRUE OR is_effective)`;
  const params = [
    opts.atomId ?? null, opts.xskSkillId ?? null, opts.catalogVersion ?? null,
    opts.lifecycleState ?? null, opts.effectiveOnly === true,
  ];
  const total = await rows<{ n: number }>(
    ctx, `SELECT count(*)::int AS n FROM xsk_atom_crosswalk_current WHERE ${where}`, params,
  );
  const found = await rows<LinkRow>(
    ctx,
    `SELECT ${LINK_COLUMNS} FROM xsk_atom_crosswalk_current WHERE ${where}
      ORDER BY created_at, id LIMIT $6 OFFSET $7`,
    [...params, limit, offset],
  );
  return { items: found.map(toLink), total: total[0]?.n ?? 0 };
}

/**
 * ЕДИНСТВЕННАЯ точка чтения для будущих потребителей (Matching, профиль
 * координатора): только утверждённые и действующие связи.
 */
export async function listEffectiveLinksForAtom(atomId: string, ctx?: CrosswalkCtx): Promise<XskCrosswalkLink[]> {
  return (await listLinks({ atomId, effectiveOnly: true, limit: 500 }, ctx)).items;
}

// ─────────────────────────────────────────────────────────────────────
// «Прямого соответствия нет»: не связь, а итог рассмотрения
// ─────────────────────────────────────────────────────────────────────

export async function recordNoDirectMatch(
  actorId: string,
  input: { atomId: string; rationale: string },
  ctx?: CrosswalkCtx,
): Promise<XskMatchReview> {
  if (typeof input.rationale !== 'string' || !input.rationale.trim()) {
    throw new ConflictError('rationale must be non-empty string', { reason: 'rationale_required' });
  }
  return inTx(ctx, async (c) => {
    await requirePrivileged(c, actorId);
    const catalogVersion = await latestCatalogVersion(c);
    if (catalogVersion === null) {
      throw new ConflictError('The XSK catalog is not imported yet', { reason: 'xsk_catalog_not_imported' });
    }
    const atom = (await c.query<{ version: string; status: string }>(
      'SELECT version, status FROM competency_atoms WHERE atom_id = $1', [input.atomId],
    )).rows[0];
    if (!atom) {
      throw new NotFoundError('Atom', input.atomId);
    }
    if (atom.status === 'deprecated') {
      throw new ConflictError(`Atom ${input.atomId} is deprecated`, { reason: 'atom_deprecated', atom_id: input.atomId });
    }
    const ins = await c.query<{
      id: string; atom_id: string; atom_version: string; xsk_catalog_version: string;
      outcome: 'no_direct_match'; rationale: string; decided_by: string; decided_at: Date;
    }>(
      `INSERT INTO xsk_atom_match_reviews
         (atom_id, atom_version, xsk_catalog_version, rationale, decided_by)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT ON CONSTRAINT uq_xsk_match_review DO NOTHING
       RETURNING id, atom_id, atom_version, xsk_catalog_version, outcome, rationale, decided_by, decided_at`,
      [input.atomId, atom.version, catalogVersion, input.rationale, actorId],
    );
    const r = ins.rows[0];
    if (!r) {
      throw new ConflictError('This atom version is already marked as having no direct XSK match', {
        reason: 'no_direct_match_exists',
      });
    }
    return {
      id: r.id, atomId: r.atom_id, atomVersion: r.atom_version,
      xskCatalogVersion: r.xsk_catalog_version, outcome: r.outcome,
      rationale: r.rationale, decidedBy: r.decided_by, decidedAt: r.decided_at.toISOString(),
    };
  });
}

export async function listNoDirectMatch(
  opts: { atomId?: string },
  ctx?: CrosswalkCtx,
): Promise<XskMatchReview[]> {
  const found = await rows<{
    id: string; atom_id: string; atom_version: string; xsk_catalog_version: string;
    outcome: 'no_direct_match'; rationale: string; decided_by: string; decided_at: Date;
  }>(
    ctx,
    `SELECT id, atom_id, atom_version, xsk_catalog_version, outcome, rationale, decided_by, decided_at
       FROM xsk_atom_match_reviews
      WHERE ($1::text IS NULL OR atom_id = $1)
      ORDER BY decided_at, id`,
    [opts.atomId ?? null],
  );
  return found.map((r) => ({
    id: r.id, atomId: r.atom_id, atomVersion: r.atom_version,
    xskCatalogVersion: r.xsk_catalog_version, outcome: r.outcome,
    rationale: r.rationale, decidedBy: r.decided_by, decidedAt: r.decided_at.toISOString(),
  }));
}
