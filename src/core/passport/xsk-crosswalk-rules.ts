// Кандидат ID: C.1.16.04 (закрепить в реестре на этапе 8 плана фазы 1).
//
// Чистая (без БД) логика crosswalk XSK ↔ CYB.ATOM (Фаза 1, этап 6b; §4.3 плана).
// Правила переходов ЗЕРКАЛЯТ триггер xsk_crosswalk_decision_guard (миграция 076):
// сервис проверяет заранее ради понятных ошибок, а БД остаётся последним
// рубежом. Совпадение TS и SQL проверяется смоуком по всем парам состояний.
//
// Словарь типов связи (закрытый; синонимы запрещены):
//   refines        — атом уже навыка XSK или является его частью;
//   overlaps       — частичное пересечение, ни одно не вложено в другое;
//   contextualizes — навык XSK даёт контекст для атома, но не подменяет его.
// Отсутствие соответствия — нормальное состояние и не связь (см. no_direct_match
// в xsk_atom_match_reviews).
//
// Влиять на Matching, назначение и допуски вправе ТОЛЬКО связь с is_effective.

import { ConflictError, ValidationError } from '../errors.js';

export const CROSSWALK_RELATIONS = ['refines', 'overlaps', 'contextualizes'] as const;
export type CrosswalkRelation = (typeof CROSSWALK_RELATIONS)[number];

/** Машинный смысл типов связи (документация словаря, а не логика). */
export const CROSSWALK_RELATION_MEANING: Readonly<Record<CrosswalkRelation, string>> = {
  refines: 'atom_narrower_than_or_part_of_xsk',
  overlaps: 'partial_intersection',
  contextualizes: 'xsk_gives_context_no_substitution',
};

/** В фазе 1 единственный scope; расширять только осознанным изменением схемы. */
export const CROSSWALK_SCOPES = ['catalog'] as const;
export type CrosswalkScope = (typeof CROSSWALK_SCOPES)[number];

export const CROSSWALK_STATES = ['candidate', 'in_review', 'approved', 'rejected'] as const;
export type CrosswalkState = (typeof CROSSWALK_STATES)[number];

/** Состояние для показа: approved с устаревшими версиями выглядит как expired. */
export type CrosswalkLifecycleState = CrosswalkState | 'expired';

export const CROSSWALK_ROLES = ['FIRST_ARCHITECT', 'COUNCIL_MEMBER'] as const;

/**
 * Допустимые переходы. Первое решение по связи — всегда candidate.
 *   in_review → candidate  — возврат на доработку;
 *   approved  → rejected   — отзыв;
 *   rejected  → candidate  — повторное открытие.
 */
export const ALLOWED_TRANSITIONS: Readonly<Record<CrosswalkState, readonly CrosswalkState[]>> = {
  candidate: ['in_review', 'rejected'],
  in_review: ['approved', 'rejected', 'candidate'],
  approved: ['rejected'],
  rejected: ['candidate'],
};

export function canTransition(from: CrosswalkState | null, to: CrosswalkState): boolean {
  if (from === null) {
    return to === 'candidate';
  }
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export interface CandidateLinkInput {
  xskSkillId: string;
  atomId: string;
  relationType: string;
  basis: string;
  scope?: string;
  /** Происхождение связи; по умолчанию 'manual'. Импорты помечаются 'import:<источник>'. */
  source?: string;
}

const SKILL_ID_RE = /^XSK-\d{6}$/;
const ATOM_ID_RE = /^CYB\.ATOM\.\d{4}$/;

function requireText(v: unknown, field: string): string {
  if (typeof v !== 'string' || !v.trim()) {
    throw new ValidationError(`${field} must be non-empty string`);
  }
  return v;
}

/** Проверяет вход создания кандидатной связи (до обращения к БД). */
export function validateCandidateLinkInput(input: CandidateLinkInput): void {
  const skill = requireText(input.xskSkillId, 'xskSkillId');
  if (!SKILL_ID_RE.test(skill)) {
    throw new ValidationError('xskSkillId must look like XSK-000123');
  }
  const atom = requireText(input.atomId, 'atomId');
  if (!ATOM_ID_RE.test(atom)) {
    throw new ValidationError('atomId must look like CYB.ATOM.0001');
  }
  if (!(CROSSWALK_RELATIONS as readonly string[]).includes(input.relationType)) {
    throw new ValidationError(`relationType must be one of ${CROSSWALK_RELATIONS.join('|')}`);
  }
  requireText(input.basis, 'basis');
  if (input.scope !== undefined && !(CROSSWALK_SCOPES as readonly string[]).includes(input.scope)) {
    throw new ValidationError(`scope must be one of ${CROSSWALK_SCOPES.join('|')}`);
  }
  if (input.source !== undefined) {
    requireText(input.source, 'source');
  }
}

export function validateTransitionInput(toState: string, rationale: string): CrosswalkState {
  if (!(CROSSWALK_STATES as readonly string[]).includes(toState)) {
    throw new ValidationError(`state must be one of ${CROSSWALK_STATES.join('|')}`);
  }
  requireText(rationale, 'rationale');
  return toState as CrosswalkState;
}

export interface TransitionContext {
  from: CrosswalkState;
  to: CrosswalkState;
  actorId: string;
  /** Инициатор связи; null — связь создана импортом. */
  linkCreatedBy: string | null;
  linkAtomVersion: string;
  currentAtomVersion: string;
  atomStatus: string;
  linkCatalogVersion: string;
  latestCatalogVersion: string | null;
}

/**
 * Проверяет переход до записи. ConflictError несёт машинную причину в
 * details.reason:
 *   crosswalk_transition_not_allowed — такого перехода нет в матрице;
 *   crosswalk_self_approval          — инициатор пытается утвердить свою связь;
 *   crosswalk_stale_atom_version     — версия атома изменилась;
 *   crosswalk_stale_catalog_version  — вышла более новая версия каталога XSK;
 *   atom_deprecated                  — атом выведен из каталога.
 * Устаревшую связь можно только отклонить (закрыть), продвигать её нельзя:
 * для новых версий создаётся новая связь.
 */
export function assertTransitionAllowed(ctx: TransitionContext): void {
  if (!canTransition(ctx.from, ctx.to)) {
    throw new ConflictError(
      `Crosswalk transition ${ctx.from} -> ${ctx.to} is not allowed`,
      { reason: 'crosswalk_transition_not_allowed', from: ctx.from, to: ctx.to },
    );
  }
  if (ctx.to === 'approved' && ctx.linkCreatedBy !== null && ctx.linkCreatedBy === ctx.actorId) {
    throw new ConflictError('The initiator cannot approve their own crosswalk link', {
      reason: 'crosswalk_self_approval',
    });
  }
  if (ctx.to === 'rejected') {
    return;
  }
  if (ctx.atomStatus === 'deprecated') {
    throw new ConflictError('The atom is deprecated: the link can only be rejected', {
      reason: 'atom_deprecated',
    });
  }
  if (ctx.linkAtomVersion !== ctx.currentAtomVersion) {
    throw new ConflictError(
      `The atom version changed (${ctx.linkAtomVersion} -> ${ctx.currentAtomVersion}): create a new link`,
      { reason: 'crosswalk_stale_atom_version', link_atom_version: ctx.linkAtomVersion, current_atom_version: ctx.currentAtomVersion },
    );
  }
  if (ctx.latestCatalogVersion !== null && ctx.linkCatalogVersion !== ctx.latestCatalogVersion) {
    throw new ConflictError(
      `A newer XSK catalog is imported (${ctx.linkCatalogVersion} -> ${ctx.latestCatalogVersion}): create a new link`,
      { reason: 'crosswalk_stale_catalog_version', link_catalog_version: ctx.linkCatalogVersion, latest_catalog_version: ctx.latestCatalogVersion },
    );
  }
}

/** Преобразует ошибку триггера БД (crosswalk_*) в ConflictError с машинной причиной. */
export function mapCrosswalkDbError(error: unknown): unknown {
  const message = error instanceof Error ? error.message : '';
  const m = /^(crosswalk_[a-z_]+):/.exec(message);
  if (m) {
    return new ConflictError(message, { reason: m[1] });
  }
  return error;
}
