import { describe, expect, it } from 'vitest';

import {
  evaluatePermitGap,
  pickEffectiveValidUntil,
  type PermitGapRow,
} from './permit-gap.js';

const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);
const PAST = new Date(NOW - 86_400_000);
const FUTURE = new Date(NOW + 86_400_000);
const FAR_FUTURE = new Date(NOW + 10 * 86_400_000);

function row(
  permit_id: string,
  status: string,
  valid_until: Date | null = null,
  permit_valid_until: Date | null = null,
): PermitGapRow {
  return { permit_id, status, valid_until, permit_valid_until };
}

describe('pickEffectiveValidUntil', () => {
  it('returns null when both are unlimited', () => {
    expect(pickEffectiveValidUntil(null, null)).toBeNull();
  });
  it('returns the only defined date', () => {
    expect(pickEffectiveValidUntil(FUTURE, null)).toBe(FUTURE);
    expect(pickEffectiveValidUntil(null, FUTURE)).toBe(FUTURE);
  });
  it('returns the earlier of two dates', () => {
    expect(pickEffectiveValidUntil(FUTURE, FAR_FUTURE)).toBe(FUTURE);
    expect(pickEffectiveValidUntil(FAR_FUTURE, FUTURE)).toBe(FUTURE);
  });
});

describe('evaluatePermitGap', () => {
  it('is covered when no permits are required', () => {
    expect(evaluatePermitGap([], [], NOW)).toBeNull();
  });

  it('reports absent when the participant has no record for the permit', () => {
    const gap = evaluatePermitGap(['P1'], [], NOW);
    expect(gap).toEqual({
      atomId: null,
      permitId: 'P1',
      role: 'executor',
      missingDimensions: [],
      critical: true,
      reason: 'missing_permit',
      permitStatus: 'absent',
    });
  });

  it('does not use records of another permit', () => {
    expect(evaluatePermitGap(['P1'], [row('P2', 'active')], NOW)?.permitStatus).toBe('absent');
  });

  it('is covered by an unlimited active permit', () => {
    expect(evaluatePermitGap(['P1'], [row('P1', 'active')], NOW)).toBeNull();
  });

  it('is covered by an active permit that has not expired yet', () => {
    expect(evaluatePermitGap(['P1'], [row('P1', 'active', FUTURE, FAR_FUTURE)], NOW)).toBeNull();
  });

  it('reports expired when the participant record has expired', () => {
    expect(evaluatePermitGap(['P1'], [row('P1', 'active', PAST)], NOW)?.permitStatus).toBe('expired');
  });

  it('reports expired when the permit itself has expired', () => {
    expect(evaluatePermitGap(['P1'], [row('P1', 'active', null, PAST)], NOW)?.permitStatus).toBe('expired');
  });

  it('uses the earlier of the two valid_until dates', () => {
    expect(evaluatePermitGap(['P1'], [row('P1', 'active', FAR_FUTURE, PAST)], NOW)?.permitStatus).toBe('expired');
  });

  it('treats a permit that expires exactly now as still valid (strict comparison)', () => {
    expect(evaluatePermitGap(['P1'], [row('P1', 'active', new Date(NOW))], NOW)).toBeNull();
    expect(evaluatePermitGap(['P1'], [row('P1', 'active', new Date(NOW - 1))], NOW)?.permitStatus).toBe('expired');
  });

  it('reports expired when there is no active record but an expired one exists', () => {
    const rows = [row('P1', 'revoked'), row('P1', 'expired')];
    expect(evaluatePermitGap(['P1'], rows, NOW)?.permitStatus).toBe('expired');
  });

  it('reports revoked when only revoked records exist', () => {
    expect(evaluatePermitGap(['P1'], [row('P1', 'revoked')], NOW)?.permitStatus).toBe('revoked');
  });

  it('prefers an active record over older expired and revoked ones', () => {
    const rows = [row('P1', 'active'), row('P1', 'expired'), row('P1', 'revoked')];
    expect(evaluatePermitGap(['P1'], rows, NOW)).toBeNull();
  });

  it('takes the first active record (rows are ordered newest first)', () => {
    const rows = [row('P1', 'active', PAST), row('P1', 'active')];
    expect(evaluatePermitGap(['P1'], rows, NOW)?.permitStatus).toBe('expired');
  });

  it('returns the first uncovered permit in the required order', () => {
    const rows = [row('P1', 'active'), row('P3', 'revoked')];
    const gap = evaluatePermitGap(['P1', 'P2', 'P3'], rows, NOW);
    expect(gap?.permitId).toBe('P2');
    expect(gap?.permitStatus).toBe('absent');
  });

  it('is covered only when every required permit is covered', () => {
    const rows = [row('P1', 'active'), row('P2', 'active', FUTURE)];
    expect(evaluatePermitGap(['P1', 'P2'], rows, NOW)).toBeNull();
  });
});
