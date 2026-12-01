// Кандидат ID: C.1.17.01 — остаётся кандидатом до проверки реестра ID (§16.4 фазы 1).
//
// CoordinatorCapabilityProfile — ВЫЧИСЛЯЕМАЯ ПРОЕКЦИЯ подтверждённых данных
// профессионального паспорта участника на заданную зону ответственности
// (§4.11, §16.1). Это не хранилище уровней и не способ получить допуск:
//   * профиль нигде не сохраняется и не даёт права назначения;
//     assignmentEnabled всегда false, автоназначение вне фазы 1;
//   * все требования проверяются тем же контрактом, что matchTask и
//     getCandidates (evaluateRequiredAtom, evaluatePermitGap); своих правил
//     допуска здесь нет (§16.2);
//   * неизвестное никогда не считается подтверждением: пустой или не
//     объявленный набор требований даёт missing_atom_requirement (в каталоге
//     пока нет атомов координационной деятельности и ОТК, §6.4), а не
//     «покрыто»; кандидат, draft, неутверждённые критерии, нерешённая
//     применимость и stale дают needs_review или gap, но не покрытие;
//   * решения о направлении/ЗПО в коде пока нигде не хранятся: пока вызывающий
//     не передал ссылки на принятые решения, профиль не может быть ready.
//
// Этот модуль чистый (без БД). Загрузка данных и происхождения — в
// coordinator-capability-profile-loader.ts. Происхождение (sources) только
// записывается и на статус и gaps не влияет (проверяется тестом).
//
// Статусы (по убыванию приоритета):
//   needs_review — есть что решить людям: не объявлен набор требований, нет
//                  ссылки на решение о направлении/ЗПО, атом/критерии/
//                  применимость не утверждены. Покрытие в этом случае не
//                  доказано, но gaps всё равно перечисляются;
//   has_gaps     — источники утверждены, но у участника не хватает уровня,
//                  свежего подтверждения или Permit;
//   ready        — все три набора объявлены и покрыты, Permit-ы действуют,
//                  решение о направлении/ЗПО указано.

import { ValidationError } from '../errors.js';

import { evaluatePermitGap, type PermitGapRow } from './permit-gap.js';
import {
  ROLE_CRITICAL,
  evaluateRequiredAtom,
  type EvaluatorAtom,
  type EvaluatorState,
} from './requirement-evaluator.js';
import { DIMENSIONS } from './types.js';
import type { Dimension, MatchGap, RequiredAtom } from './types.js';

/** Три набора требований зоны (§4.11). */
export const CAPABILITY_GROUPS = ['subject', 'coordination', 'otk'] as const;
export type CapabilityGroup = (typeof CAPABILITY_GROUPS)[number];

export interface CapabilityScope {
  /** Непрозрачный идентификатор зоны ответственности (задаёт вызывающий). */
  zoneId: string;
  /**
   * Требования по наборам: предметные атомы зоны, атомы координационной
   * деятельности, компетенции для соответствующего ОТК. Пустой или
   * отсутствующий набор означает «требование не объявлено».
   */
  requirements: Partial<Record<CapabilityGroup, readonly RequiredAtom[] | null>>;
  /** Permit-ы, обязательные для зоны. */
  permitIds?: readonly string[];
  /**
   * Ссылки на принятые решения о направлении/ЗПО. Хранилища таких решений в
   * коде пока нет; без ссылок профиль не может быть ready.
   */
  directionDecisionRefs?: readonly string[];
}

/** Строка каталога атома + версия (для записи происхождения). */
export interface CapabilityAtomSource extends EvaluatorAtom {
  version: string;
}

/** Действующая утверждённая связь XSK↔атом: только происхождение, не допуск. */
export interface XskLinkProvenance {
  linkId: string;
  atomId: string;
  atomVersion: string;
  xskSkillId: string;
  xskCatalogVersion: string;
  relationType: string;
}

export interface CapabilityProfileInput {
  scope: CapabilityScope;
  participantId: string;
  atoms: ReadonlyMap<string, CapabilityAtomSource>;
  /** atom_id → dimension → состояние участника. */
  states: ReadonlyMap<string, ReadonlyMap<Dimension, EvaluatorState>>;
  permitRows: readonly PermitGapRow[];
  /** atom_id → связи; влияют только на sources, не на статус и gaps. */
  xskLinks?: ReadonlyMap<string, readonly XskLinkProvenance[]>;
  now: Date;
}

export type CapabilityProfileStatus = 'ready' | 'needs_review' | 'has_gaps';

export type CapabilityReviewCode =
  | 'missing_atom_requirement'
  | 'direction_decision_not_recorded'
  | 'requirement_not_ready';

export interface CapabilityReviewItem {
  code: CapabilityReviewCode;
  group?: CapabilityGroup;
  atomId?: string;
  /** Для requirement_not_ready: исходный gap evaluator-а с машинными причинами. */
  gap?: MatchGap;
}

export interface CapabilityCoverageGap {
  group: CapabilityGroup | 'permit';
  gap: MatchGap;
}

export interface CapabilityGroupCoverage {
  declared: boolean;
  required: number;
  covered: number;
}

export interface CapabilityAtomVersionRef {
  atomId: string;
  version: string | null;
  atomStatus: string | null;
  criteriaStatus: string | null;
}

/** Паспортный факт, на котором держится вывод (§16.2). */
export interface PassportFactRef {
  atomId: string;
  dimension: Dimension;
  level: number | null;
  status: string | null;
  assessedAt: string | null;
}

export interface CoordinatorCapabilityProfile {
  zoneId: string;
  participantId: string;
  computedAt: string;
  status: CapabilityProfileStatus;
  coverage: Record<CapabilityGroup, CapabilityGroupCoverage>;
  gaps: CapabilityCoverageGap[];
  reviewItems: CapabilityReviewItem[];
  sources: {
    atoms: CapabilityAtomVersionRef[];
    passportFacts: PassportFactRef[];
    permitIds: string[];
    xskLinks: XskLinkProvenance[];
    directionDecisionRefs: string[];
  };
  /** Профиль не включает автоматическое назначение координатора (фаза 1). */
  assignmentEnabled: false;
}

/**
 * Gap evaluator-а, который означает «неутверждён сам источник требования»,
 * а не «у участника не хватает уровня»: это решают люди, а не участник.
 */
const REQUIREMENT_SIDE_REASONS: ReadonlySet<MatchGap['reason']> = new Set([
  'atom_not_found',
  'atom_not_approved',
  'criteria_not_approved',
  'assessment_criteria_invalid',
  'applicability_undetermined',
]);

export function isRequirementSideGap(gap: MatchGap): boolean {
  return REQUIREMENT_SIDE_REASONS.has(gap.reason);
}

function assertValidGroup(group: CapabilityGroup, reqs: readonly RequiredAtom[]): void {
  const seen = new Set<string>();
  for (const raw of reqs) {
    const r = raw as unknown as Record<string, unknown> | null;
    if (!r || typeof r !== 'object') {
      throw new ValidationError(`requirements.${group}[*] must be an object`);
    }
    const atomId = r['atom_id'];
    if (typeof atomId !== 'string' || !/^CYB\.ATOM\.\d{4}$/.test(atomId)) {
      throw new ValidationError(`requirements.${group}[*].atom_id must match CYB.ATOM.NNNN`);
    }
    if (seen.has(atomId)) {
      throw new ValidationError(`duplicate atom_id ${atomId} in requirements.${group}`);
    }
    seen.add(atomId);
    const role = r['role'];
    if (typeof role !== 'string' || !Object.prototype.hasOwnProperty.call(ROLE_CRITICAL, role)) {
      throw new ValidationError(
        `requirements.${group}[${atomId}].role must be one of ${Object.keys(ROLE_CRITICAL).join('|')}`,
      );
    }
    const min = r['min'];
    if (!min || typeof min !== 'object' || Array.isArray(min)) {
      throw new ValidationError(`requirements.${group}[${atomId}].min must be object`);
    }
    const entries = Object.entries(min as Record<string, unknown>);
    if (entries.length === 0) {
      throw new ValidationError(`requirements.${group}[${atomId}].min must have at least one dimension`);
    }
    for (const [dim, level] of entries) {
      if (!(DIMENSIONS as readonly string[]).includes(dim)) {
        throw new ValidationError(`requirements.${group}[${atomId}].min.${dim} is not a valid dimension`);
      }
      if (typeof level !== 'number' || !Number.isInteger(level) || level < 0 || level > 9) {
        throw new ValidationError(`requirements.${group}[${atomId}].min.${dim} must be integer 0..9`);
      }
    }
  }
}

function assertValidStrings(name: string, items: readonly string[]): void {
  for (const s of items) {
    if (typeof s !== 'string' || s.trim() === '') {
      throw new ValidationError(`${name}[*] must be a non-empty string`);
    }
  }
}

function declaredAtoms(scope: CapabilityScope, group: CapabilityGroup): readonly RequiredAtom[] {
  return scope.requirements[group] ?? [];
}

/** Атомы, на которые ссылается зона (для загрузки данных): без повторов, по возрастанию. */
export function collectScopeAtomIds(scope: CapabilityScope): string[] {
  const ids = new Set<string>();
  for (const g of CAPABILITY_GROUPS) {
    for (const r of declaredAtoms(scope, g)) {
      ids.add(r.atom_id);
    }
  }
  return [...ids].sort();
}

export function computeCoordinatorCapabilityProfile(
  input: CapabilityProfileInput,
): CoordinatorCapabilityProfile {
  const { scope, participantId, atoms, states, permitRows, now } = input;

  if (typeof scope.zoneId !== 'string' || scope.zoneId.trim() === '') {
    throw new ValidationError('scope.zoneId must be a non-empty string');
  }
  const permitIds = [...(scope.permitIds ?? [])];
  const directionDecisionRefs = [...(scope.directionDecisionRefs ?? [])];
  assertValidStrings('permitIds', permitIds);
  assertValidStrings('directionDecisionRefs', directionDecisionRefs);

  const coverage = {} as Record<CapabilityGroup, CapabilityGroupCoverage>;
  const gaps: CapabilityCoverageGap[] = [];
  const reviewItems: CapabilityReviewItem[] = [];

  for (const group of CAPABILITY_GROUPS) {
    const reqs = declaredAtoms(scope, group);
    if (reqs.length === 0) {
      // Неизвестное не равно покрытому: набор не объявлен.
      coverage[group] = { declared: false, required: 0, covered: 0 };
      reviewItems.push({ code: 'missing_atom_requirement', group });
      continue;
    }
    assertValidGroup(group, reqs);

    let covered = 0;
    for (const req of reqs) {
      const gap = evaluateRequiredAtom(req, atoms.get(req.atom_id), states.get(req.atom_id), now);
      if (gap === null) {
        covered++;
      } else if (isRequirementSideGap(gap)) {
        reviewItems.push({ code: 'requirement_not_ready', group, atomId: req.atom_id, gap });
      } else {
        gaps.push({ group, gap });
      }
    }
    coverage[group] = { declared: true, required: reqs.length, covered };
  }

  if (permitIds.length > 0) {
    const permitGap = evaluatePermitGap(permitIds, permitRows, now.getTime());
    if (permitGap) {
      gaps.push({ group: 'permit', gap: permitGap });
    }
  }

  if (directionDecisionRefs.length === 0) {
    reviewItems.push({ code: 'direction_decision_not_recorded' });
  }

  const status: CapabilityProfileStatus = reviewItems.length > 0
    ? 'needs_review'
    : gaps.length > 0
      ? 'has_gaps'
      : 'ready';

  // ── Происхождение: версии и факты, на которых держится вывод ──────────
  const atomIds = collectScopeAtomIds(scope);
  const atomRefs: CapabilityAtomVersionRef[] = atomIds.map((atomId) => {
    const a = atoms.get(atomId);
    return {
      atomId,
      version: a?.version ?? null,
      atomStatus: a?.status ?? null,
      criteriaStatus: a?.assessment_criteria?.status ?? null,
    };
  });

  const factKeys = new Map<string, PassportFactRef>();
  for (const group of CAPABILITY_GROUPS) {
    for (const req of declaredAtoms(scope, group)) {
      for (const dim of DIMENSIONS) {
        if (req.min[dim] === undefined) {continue;}
        const key = `${req.atom_id}|${dim}`;
        if (factKeys.has(key)) {continue;}
        const st = states.get(req.atom_id)?.get(dim);
        factKeys.set(key, {
          atomId: req.atom_id,
          dimension: dim,
          level: st?.level ?? null,
          status: st?.status ?? null,
          assessedAt: st?.assessedAt ? st.assessedAt.toISOString() : null,
        });
      }
    }
  }
  const dimOrder = (d: Dimension): number => DIMENSIONS.indexOf(d);
  const passportFacts = [...factKeys.values()].sort(
    (a, b) => a.atomId.localeCompare(b.atomId) || dimOrder(a.dimension) - dimOrder(b.dimension),
  );

  const xskLinks: XskLinkProvenance[] = [];
  for (const atomId of atomIds) {
    const links = [...(input.xskLinks?.get(atomId) ?? [])].sort((a, b) => a.linkId.localeCompare(b.linkId));
    xskLinks.push(...links);
  }

  return {
    zoneId: scope.zoneId,
    participantId,
    computedAt: now.toISOString(),
    status,
    coverage,
    gaps,
    reviewItems,
    sources: {
      atoms: atomRefs,
      passportFacts,
      permitIds: [...permitIds].sort(),
      xskLinks,
      directionDecisionRefs: [...directionDecisionRefs].sort(),
    },
    assignmentEnabled: false,
  };
}
