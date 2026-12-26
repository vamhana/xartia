// Фаза 3, этап 4а — unit: отображение фактов в статусы пригодности и их приоритет.
// Кандидат ID: C.0.05.12 (закрепить в реестре на этапе 7 плана Фазы 3).

import { describe, expect, it } from 'vitest';

import { decideEligibility, type EligibilityFacts } from './coordinator-eligibility-rules.js';

type Profile = NonNullable<EligibilityFacts['profile']>;

const gap = (reasons: Record<string, string>): Profile['gaps'][number] => ({
  group: 'subject',
  gap: {
    atomId: 'CYB.ATOM.0001', role: 'executor', missingDimensions: [], critical: false,
    reason: 'missing_dimensions', dimensionReasons: reasons,
  } as unknown as Profile['gaps'][number]['gap'],
});
const profile = (p: Partial<Profile> = {}): Profile => ({ status: 'ready', gaps: [], reviewItems: [], ...p });
const facts = (f: Partial<EligibilityFacts> = {}): EligibilityFacts => ({
  scopeProblems: [], conflicts: [], profile: profile(), availabilityKnown: true, ...f,
});
const status = (f: Partial<EligibilityFacts>): string => decideEligibility(facts(f)).status;

const stale = gap({ knowledge: 'stale_or_unverified' });
const low = gap({ knowledge: 'below_minimum' });
const review = [{ code: 'missing_atom_requirement' as const, group: 'otk' as const }];

describe('decideEligibility', () => {
  it('допускает только при полном отсутствии причин', () => {
    expect(decideEligibility(facts())).toEqual({ status: 'eligible', reasons: [] });
  });
  it('неизвестное не считается подтверждением', () => {
    expect(status({ profile: null })).toBe('needs_review');
    expect(status({ availabilityKnown: false })).toBe('needs_review');
    expect(status({ profile: profile({ reviewItems: review }) })).toBe('needs_review');
  });
  it('различает устаревшее подтверждение и нехватку уровня', () => {
    expect(status({ profile: profile({ gaps: [stale] }) })).toBe('stale');
    expect(status({ profile: profile({ gaps: [low] }) })).toBe('ineligible');
    expect(status({ profile: profile({ gaps: [stale, low] }) })).toBe('ineligible');
    expect(status({ profile: profile({ gaps: [gap({ knowledge: 'stale_or_unverified', skill: 'not_assessed' })] }) })).toBe('ineligible');
    expect(status({ profile: profile({ gaps: [gap({})] }) })).toBe('ineligible');
  });
  it('соблюдает приоритет и возвращает все причины', () => {
    const all = facts({
      scopeProblems: [{ code: 's' }], conflicts: [{ code: 'c' }], availabilityKnown: false,
      profile: profile({ reviewItems: review, gaps: [low, stale] }),
    });
    const r = decideEligibility(all);
    expect(r.status).toBe('scope_mismatch');
    expect(r.reasons.map((x) => x.code)).toEqual(
      ['s', 'c', 'missing_atom_requirement', 'availability_unknown', 'profile_gap', 'profile_stale'],
    );
    expect(decideEligibility({ ...all, scopeProblems: [] }).status).toBe('conflict');
    expect(decideEligibility({ ...all, scopeProblems: [], conflicts: [] }).status).toBe('needs_review');
  });
});
