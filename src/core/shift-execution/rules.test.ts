// Фаза 5, этап 2 — unit: блокеры готовности смены.
// Кандидат ID: C.0.48.03.

import { describe, expect, it } from 'vitest';

import { matchingVerdict, readinessBlockers, type ReadinessFacts } from './rules.js';

const item: ReadinessFacts['items'][number] = {
  taskId: 't', participantId: 'w', inRoster: true, matching: 'match', openDependencies: 0, planConfirmed: true, planStale: false,
};
const ok = (over: Partial<ReadinessFacts> = {}): ReadinessFacts => ({
  shiftStatus: 'planned', now: new Date('2099-01-01T05:00:00Z'), endsAt: new Date('2099-01-01T10:00:00Z'),
  rosterConfirmed: true, coordinator: { participantId: 'c', hasMandate: true, eligibility: 'eligible', hasAssignment: true },
  workOrderState: 'accepted', items: [item], ...over,
});
const codes = (over: Partial<ReadinessFacts>): string[] => readinessBlockers(ok(over)).map((b) => b.code);

describe('готовность смены', () => {
  it('без пробелов блокеров нет; опоздание внутри интервала не мешает', () => {
    expect(codes({})).toEqual([]);
    expect(codes({ now: new Date('2099-01-01T09:59:00Z') })).toEqual([]);
    expect(codes({ now: new Date('2099-01-01T10:00:00Z') })).toEqual(['shift_interval_over']);
  });
  it('каждое условие блокирует само по себе', () => {
    expect(codes({ shiftStatus: 'closed' })).toEqual(['shift_state']);
    expect(codes({ rosterConfirmed: false })).toEqual(['roster_not_confirmed']);
    expect(codes({ workOrderState: 'needs_reconfirmation' })).toEqual(['work_order_not_accepted']);
    expect(codes({ items: [] })).toEqual(['work_order_empty']);
    const c = ok().coordinator;
    expect(codes({ coordinator: { ...c, participantId: null } })).toEqual(['coordinator_missing']);
    expect(codes({ coordinator: { ...c, hasMandate: false } })).toEqual(['coordinator_mandate_missing']);
    expect(codes({ coordinator: { ...c, eligibility: 'needs_review' } })).toEqual(['coordinator_not_eligible']);
    expect(codes({ coordinator: { ...c, hasAssignment: false } })).toEqual(['coordinator_assignment_missing']);
  });
  it('по работам: неизвестное не проходит', () => {
    const one = (p: Partial<typeof item>): string[] => codes({ items: [{ ...item, ...p }] });
    expect(one({ matching: 'unknown' })).toEqual(['matching_not_passed']);
    expect(one({ matching: 'partial' })).toEqual(['matching_not_passed']);
    expect(one({ participantId: null })).toEqual(['performer_missing']);
    expect(one({ inRoster: false })).toEqual(['performer_not_in_roster']);
    expect(one({ openDependencies: 1 })).toEqual(['dependency_open']);
    expect(one({ planConfirmed: false })).toEqual(['day_plan_not_confirmed']);
    expect(one({ planStale: true })).toEqual(['day_plan_stale']);
  });
});

describe('соответствие квалификации', () => {
  it('без проверяемых требований неизвестно', () => {
    expect(matchingVerdict(0, 'match')).toBe('unknown');
    expect(matchingVerdict(2, 'match')).toBe('match');
    expect(matchingVerdict(2, 'partial')).toBe('partial');
  });
});
