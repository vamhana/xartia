// Фаза 3, этап 4а — чистые правила проверки пригодности координатора (phase-3-domain-decisions.md §3.6).
// Отображает профиль Фазы 1 и установленные факты в семь статусов ТЗ §8.1. Без БД.
// Кандидат ID: C.0.05.09 (закрепить в реестре на этапе 7 плана Фазы 3).

import type { CoordinatorCapabilityProfile } from '../passport/coordinator-capability-profile.js';

import type { EligibilityReason, EligibilityStatus } from './coordinator-eligibility-contract.js';

export interface EligibilityFacts {
  /** Причины, по которым сама область мандата неверна. */
  scopeProblems: EligibilityReason[];
  /** Причины несовместимости с действующими мандатами участника. */
  conflicts: EligibilityReason[];
  /** null, если профиль не из чего считать (нет решения о зоне). */
  profile: Pick<CoordinatorCapabilityProfile, 'status' | 'gaps' | 'reviewItems'> | null;
  availabilityKnown: boolean;
}

function isOnlyStale(gap: CoordinatorCapabilityProfile['gaps'][number]['gap']): boolean {
  const reasons = Object.values(gap.dimensionReasons ?? {});
  return reasons.length > 0 && reasons.every((r) => r === 'stale_or_unverified');
}

/**
 * Приоритет: scope_mismatch, conflict, needs_review, ineligible, stale, eligible.
 * `load_exceeded` на этапе 4а не выдаётся: числовых максимумов нет (ТЗ §8.4), а интервалы обязанностей
 * появятся с назначениями на этапе 5. В `reasons` возвращаются все причины.
 */
export function decideEligibility(facts: EligibilityFacts): { status: EligibilityStatus; reasons: EligibilityReason[] } {
  const review: EligibilityReason[] = (facts.profile?.reviewItems ?? []).map((i) => ({ ...i }));
  const gaps = facts.profile?.gaps ?? [];
  if (!facts.availabilityKnown) { review.push({ code: 'availability_unknown' }); }
  const hard = gaps.filter((g) => !isOnlyStale(g.gap));
  const stale = gaps.filter((g) => isOnlyStale(g.gap));
  const reasons: EligibilityReason[] = [
    ...facts.scopeProblems,
    ...facts.conflicts,
    ...review,
    ...hard.map((g) => ({ code: 'profile_gap', group: g.group, gap: g.gap })),
    ...stale.map((g) => ({ code: 'profile_stale', group: g.group, gap: g.gap })),
  ];

  let status: EligibilityStatus = 'eligible';
  if (facts.scopeProblems.length > 0) { status = 'scope_mismatch'; }
  else if (facts.conflicts.length > 0) { status = 'conflict'; }
  else if (facts.profile === null || review.length > 0) { status = 'needs_review'; }
  else if (hard.length > 0) { status = 'ineligible'; }
  else if (stale.length > 0) { status = 'stale'; }
  return { status, reasons };
}
