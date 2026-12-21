import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { ConflictError, ValidationError } from '../errors.js';

import {
  assertOnSlotGrid,
  intervalsOverlap,
  MAX_SHIFTS_PER_UTC_DAY,
  mapShiftDbError,
  parseInstant,
  parseShiftInterval,
  requireText,
  requireUuid,
  SHIFT_SLOT_HOURS,
  SHIFT_SLOT_START_HOURS_UTC,
  slotInterval,
  slotOf,
  utcDayOf,
} from './shift-rules.js';

const iv = (s: string, e: string): { startsAt: Date; endsAt: Date } =>
  ({ startsAt: new Date(s), endsAt: new Date(e) });

describe('parseInstant', () => {
  it('accepts ISO 8601 with Z and with numeric offsets, resolving to the same absolute instant', () => {
    const z = parseInstant('2026-12-01T00:00:00Z', 'f');
    const plus2 = parseInstant('2026-12-01T02:00:00+02:00', 'f');
    const minus5 = parseInstant('2026-11-30T19:00:00-05:00', 'f');
    expect(plus2.getTime()).toBe(z.getTime());
    expect(minus5.getTime()).toBe(z.getTime());
  });

  it('accepts minutes-only and fractional-second forms', () => {
    expect(parseInstant('2026-12-01T06:00Z', 'f').toISOString()).toBe('2026-12-01T06:00:00.000Z');
    expect(parseInstant('2026-12-01T06:00:00.250Z', 'f').toISOString()).toBe('2026-12-01T06:00:00.250Z');
  });

  it('rejects a local time without an explicit offset (no silent normalization)', () => {
    for (const bad of ['2026-12-01T06:00:00', '2026-12-01 06:00:00', '2026-12-01T06:00']) {
      expect(() => parseInstant(bad, 'startsAt'), bad).toThrowError(ValidationError);
    }
  });

  it('rejects impossible calendar values instead of rolling them over', () => {
    for (const bad of [
      '2026-02-30T10:00:00Z', '2026-13-01T10:00:00Z', '2026-12-32T10:00:00Z',
      '2026-12-01T24:00:00Z', '2026-12-01T10:60:00Z', '2026-12-01T10:00:60Z',
      '2026-12-01T10:00:00+24:00', '2026-12-01T10:00:00+02:60', '2026-00-10T10:00:00Z',
    ]) {
      expect(() => parseInstant(bad, 'f'), bad).toThrowError(ValidationError);
    }
  });

  it('accepts 29 February only in a leap year', () => {
    expect(parseInstant('2028-02-29T10:00:00Z', 'f').toISOString()).toBe('2028-02-29T10:00:00.000Z');
    expect(() => parseInstant('2027-02-29T10:00:00Z', 'f')).toThrowError(ValidationError);
  });

  it('rejects non-string, non-date input', () => {
    for (const bad of [undefined, null, 0, 1764547200000, {}, [], true]) {
      expect(() => parseInstant(bad, 'f')).toThrowError(ValidationError);
    }
  });

  it('accepts a valid Date and rejects an invalid one', () => {
    expect(parseInstant(new Date('2026-12-01T00:00:00Z'), 'f').toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(() => parseInstant(new Date('nope'), 'f')).toThrowError(ValidationError);
  });

  it('names the offending field in the error', () => {
    expect(() => parseInstant('x', 'endsAt')).toThrowError(/endsAt/);
  });
});

describe('parseShiftInterval', () => {
  it('accepts start earlier than end', () => {
    const r = parseShiftInterval('2026-12-01T00:00:00Z', '2026-12-01T04:00:00Z');
    expect(r.endsAt.getTime() - r.startsAt.getTime()).toBe(4 * 3600_000);
  });

  it('rejects equal and reversed bounds', () => {
    expect(() => parseShiftInterval('2026-12-01T04:00:00Z', '2026-12-01T04:00:00Z')).toThrowError(ValidationError);
    expect(() => parseShiftInterval('2026-12-01T05:00:00Z', '2026-12-01T04:00:00Z')).toThrowError(ValidationError);
  });

  it('compares absolute instants, not wall-clock text (same moment, different offsets)', () => {
    expect(() => parseShiftInterval('2026-12-01T04:00:00+02:00', '2026-12-01T02:00:00Z')).toThrowError(ValidationError);
    expect(() => parseShiftInterval('2026-12-01T00:00:00Z', '2026-12-01T06:00:00+02:00')).not.toThrow();
  });

  it('accepts each of the four UTC slots, also when written with another offset', () => {
    for (const [s, e] of [
      ['00:00', '04:00'], ['06:00', '10:00'], ['12:00', '16:00'], ['18:00', '22:00'],
    ] as const) {
      expect(() => parseShiftInterval(`2026-12-01T${s}:00Z`, `2026-12-01T${e}:00Z`)).not.toThrow();
    }
    expect(() => parseShiftInterval('2026-12-01T02:00:00+02:00', '2026-12-01T06:00:00+02:00')).not.toThrow();
    expect(() => parseShiftInterval('2026-12-01T21:00:00-03:00', '2026-12-02T01:00:00-03:00')).not.toThrow();
  });

  it('rejects an interval that is not exactly one slot (start off the grid, wrong length, midnight crossing)', () => {
    for (const [s, e] of [
      ['01:00', '05:00'], ['03:00', '07:00'], ['04:00', '08:00'], ['22:00', '23:00'],
      ['00:00', '06:00'], ['06:00', '09:00'], ['12:00', '20:00'], ['00:30', '04:30'],
    ] as const) {
      expect(() => parseShiftInterval(`2026-12-01T${s}:00Z`, `2026-12-01T${e}:00Z`), `${s}-${e}`).toThrowError(ValidationError);
    }
    expect(() => parseShiftInterval('2026-12-01T22:00:00Z', '2026-12-02T02:00:00Z')).toThrowError(ValidationError);
    expect(() => parseShiftInterval('2026-12-01T00:00:00Z', '2026-12-30T00:00:00Z')).toThrowError(ValidationError);
  });

  it('rejects seconds and fractions of a second even on a slot boundary', () => {
    expect(() => parseShiftInterval('2026-12-01T00:00:01Z', '2026-12-01T04:00:01Z')).toThrowError(ValidationError);
    expect(() => parseShiftInterval('2026-12-01T00:00:00.500Z', '2026-12-01T04:00:00.500Z')).toThrowError(ValidationError);
  });

  it('reports the grid violation as a field error on startsAt', () => {
    try {
      parseShiftInterval('2026-12-01T01:00:00Z', '2026-12-01T05:00:00Z');
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ValidationError);
      expect(JSON.stringify((e as ValidationError).details)).toContain('startsAt');
    }
  });
});

describe('slot grid: slotOf, slotInterval, assertOnSlotGrid', () => {
  it('there are exactly four slots of four hours with a two-hour transition between them', () => {
    expect([...SHIFT_SLOT_START_HOURS_UTC]).toEqual([0, 6, 12, 18]);
    expect(SHIFT_SLOT_HOURS).toBe(4);
    const starts = [...SHIFT_SLOT_START_HOURS_UTC];
    for (let i = 0; i < 3; i++) {
      expect(starts[i + 1]! - starts[i]! - SHIFT_SLOT_HOURS).toBe(2);
    }
    expect(24 - starts[3]! - SHIFT_SLOT_HOURS + starts[0]!).toBe(2);
  });

  it('slotOf numbers slots 1-4 and returns null for every other moment', () => {
    expect(['00', '06', '12', '18'].map((h) => slotOf(new Date(`2026-12-01T${h}:00:00Z`)))).toEqual([1, 2, 3, 4]);
    for (const h of ['01', '04', '05', '10', '11', '17', '22', '23']) {
      expect(slotOf(new Date(`2026-12-01T${h}:00:00Z`)), h).toBeNull();
    }
    expect(slotOf(new Date('2026-12-01T06:30:00Z'))).toBeNull();
    expect(slotOf(new Date('2026-12-01T06:00:00.001Z'))).toBeNull();
    expect(slotOf(new Date('invalid'))).toBeNull();
  });

  it('slotInterval and slotOf are inverse; every interval is one slot long', () => {
    for (const slot of [1, 2, 3, 4] as const) {
      const i = slotInterval('2098-03-10', slot);
      expect(slotOf(i.startsAt)).toBe(slot);
      expect(i.endsAt.getTime() - i.startsAt.getTime()).toBe(4 * 3600_000);
      expect(assertOnSlotGrid(i)).toBe(slot);
    }
    expect(slotInterval('2098-03-10', 4).endsAt.toISOString()).toBe('2098-03-10T22:00:00.000Z');
  });

  it('slotInterval rejects a non-existent date and an unknown slot', () => {
    expect(() => slotInterval('2098-02-30', 1)).toThrowError(ValidationError);
    expect(() => slotInterval('2098-3-10', 1)).toThrowError(ValidationError);
    expect(() => slotInterval('2098-03-10', 5 as never)).toThrowError(ValidationError);
    expect(() => slotInterval('2098-03-10', 0 as never)).toThrowError(ValidationError);
  });

  it('a shift never crosses midnight in UTC: the last slot ends at 22:00', () => {
    for (const slot of [1, 2, 3, 4] as const) {
      const i = slotInterval('2098-03-10', slot);
      expect(utcDayOf(i.startsAt)).toBe(utcDayOf(new Date(i.endsAt.getTime() - 1)));
    }
  });
});

describe('intervalsOverlap: half-open [start, end)', () => {
  it('treats adjacent shifts (end == next start) as not overlapping', () => {
    expect(intervalsOverlap(iv('2026-12-01T10:00Z', '2026-12-01T12:00Z'), iv('2026-12-01T12:00Z', '2026-12-01T14:00Z'))).toBe(false);
    expect(intervalsOverlap(iv('2026-12-01T12:00Z', '2026-12-01T14:00Z'), iv('2026-12-01T10:00Z', '2026-12-01T12:00Z'))).toBe(false);
  });

  it('detects partial overlap, containment and identical intervals (symmetric)', () => {
    const base = iv('2026-12-01T10:00Z', '2026-12-01T14:00Z');
    for (const other of [
      iv('2026-12-01T13:00Z', '2026-12-01T15:00Z'),
      iv('2026-12-01T09:00Z', '2026-12-01T11:00Z'),
      iv('2026-12-01T11:00Z', '2026-12-01T12:00Z'),
      iv('2026-12-01T08:00Z', '2026-12-01T16:00Z'),
      iv('2026-12-01T10:00Z', '2026-12-01T14:00Z'),
    ]) {
      expect(intervalsOverlap(base, other)).toBe(true);
      expect(intervalsOverlap(other, base)).toBe(true);
    }
  });

  it('detects an overlap across midnight and treats a gap as free', () => {
    expect(intervalsOverlap(iv('2026-12-01T22:00Z', '2026-12-02T02:00Z'), iv('2026-12-02T01:00Z', '2026-12-02T03:00Z'))).toBe(true);
    expect(intervalsOverlap(iv('2026-12-01T10:00Z', '2026-12-01T12:00Z'), iv('2026-12-01T12:00:00.001Z', '2026-12-01T14:00Z'))).toBe(false);
  });

  it('the four-shift example of the owner (0-4, 6-10, 12-16, 18-22) has no overlaps', () => {
    const shifts = [[0, 4], [6, 10], [12, 16], [18, 22]].map(([h1, h2]) =>
      iv(`2026-12-01T${String(h1).padStart(2, '0')}:00Z`, `2026-12-01T${String(h2).padStart(2, '0')}:00Z`));
    for (let i = 0; i < shifts.length; i++) {
      for (let j = i + 1; j < shifts.length; j++) {
        expect(intervalsOverlap(shifts[i]!, shifts[j]!)).toBe(false);
      }
    }
  });

  it('the same moment in different time zones overlaps (participants work simultaneously)', () => {
    // 0:00–4:00 UTC и 2:00–6:00 при +02:00 (= 00:00–04:00 UTC) это один и тот же интервал.
    const utc = parseShiftInterval('2026-12-01T00:00:00Z', '2026-12-01T04:00:00Z');
    const plus2 = parseShiftInterval('2026-12-01T02:00:00+02:00', '2026-12-01T06:00:00+02:00');
    expect(plus2.startsAt.getTime()).toBe(utc.startsAt.getTime());
    expect(intervalsOverlap(utc, plus2)).toBe(true);
  });
});

describe('utcDayOf', () => {
  it('returns the UTC calendar day of the start moment', () => {
    expect(utcDayOf(new Date('2026-12-01T00:00:00Z'))).toBe('2026-12-01');
    expect(utcDayOf(new Date('2026-12-01T23:59:59.999Z'))).toBe('2026-12-01');
  });

  it('is independent of the offset the instant was written with', () => {
    // 01:00 при +03:00 это 22:00 UTC предыдущих суток
    expect(utcDayOf(parseInstant('2026-06-01T01:00:00+03:00', 'f'))).toBe('2026-05-31');
    expect(utcDayOf(parseInstant('2026-05-31T22:00:00-02:00', 'f'))).toBe('2026-06-01');
  });

  it('assigns a midnight-crossing shift to the day it starts', () => {
    expect(utcDayOf(new Date('2026-12-01T22:00:00Z'))).toBe('2026-12-01');
  });
});

describe('requireText', () => {
  it('trims and returns non-empty text', () => {
    expect(requireText('  основание  ', 'basis')).toBe('основание');
  });
  it('rejects blank and non-string values', () => {
    for (const bad of ['', '   ', '\n\t', undefined, null, 5]) {
      expect(() => requireText(bad, 'basis')).toThrowError(ValidationError);
    }
  });
});

describe('requireUuid', () => {
  it('accepts a UUID in any case and returns it unchanged', () => {
    const u = '5d3bb1f6-6a3a-401c-9d3d-0f1609787837';
    expect(requireUuid(u, 'id')).toBe(u);
    expect(requireUuid(u.toUpperCase(), 'id')).toBe(u.toUpperCase());
  });
  it('rejects anything else, naming the field', () => {
    for (const bad of ['', 'abc', '5d3bb1f6-6a3a-401c-9d3d-0f160978783', '5d3bb1f66a3a401c9d3d0f1609787837', undefined, null, 7, {}]) {
      expect(() => requireUuid(bad, 'workCellId'), String(bad)).toThrowError(/workCellId/);
    }
  });
});

describe('mapShiftDbError', () => {
  it('maps the exclusion constraint to shift_overlap', () => {
    const err = mapShiftDbError({ code: '23P01', constraint: 'shifts_no_overlap', message: 'conflicting key' });
    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).details).toMatchObject({ reason: 'shift_overlap' });
  });

  it('maps the slot grid check constraint to shift_not_on_slot_grid', () => {
    const err = mapShiftDbError({ code: '23514', constraint: 'shifts_slot_grid', message: 'violates check constraint' });
    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).details).toMatchObject({ reason: 'shift_not_on_slot_grid' });
    const other = { code: '23514', constraint: 'shifts_interval_check', message: 'x' };
    expect(mapShiftDbError(other)).toBe(other);
  });

  it.each(['shift_day_limit', 'shift_immutable', 'shift_cancelled_final', 'shift_history_missing', 'work_append_only'])(
    'maps the trigger message prefix %s to a ConflictError with that reason', (reason) => {
      const err = mapShiftDbError(new Error(`${reason}: some detail`));
      expect(err).toBeInstanceOf(ConflictError);
      expect((err as ConflictError).details).toMatchObject({ reason });
    },
  );

  it('leaves unrelated errors and a different exclusion constraint untouched', () => {
    const other = new Error('connection reset');
    expect(mapShiftDbError(other)).toBe(other);
    const x = { code: '23P01', constraint: 'something_else', message: 'x' };
    expect(mapShiftDbError(x)).toBe(x);
    expect(mapShiftDbError(null)).toBeNull();
    expect(mapShiftDbError('boom')).toBe('boom');
  });
});

describe('the rules stay in step with migration 077', () => {
  const sql = readFileSync(
    fileURLToPath(new URL('../../../db/migrations/077_work_cells_shifts.sql', import.meta.url)), 'utf8',
  );
  const code = sql.replace(/--.*$/gm, '');

  it('uses the same per-day limit in the trigger', () => {
    expect(MAX_SHIFTS_PER_UTC_DAY).toBe(4);
    expect(code).toMatch(new RegExp(`cnt >= ${MAX_SHIFTS_PER_UTC_DAY}\\b`));
  });

  it('defines the "day" as the UTC calendar day in exactly one function', () => {
    expect(code).toMatch(/FUNCTION shift_utc_day\(ts TIMESTAMPTZ\)[\s\S]*?AT TIME ZONE 'UTC'\)::date/);
    expect(code.match(/AT TIME ZONE/g)).toHaveLength(1);
  });

  it('uses half-open intervals in the overlap constraint', () => {
    expect(code).toMatch(/tstzrange\(starts_at, ends_at, '\[\)'\) WITH &&/);
  });

  it('excludes cancelled shifts from the overlap constraint and from the day count', () => {
    expect(code).toMatch(/WHERE \(status <> 'cancelled'\)/);
    expect(code).toMatch(/s\.status <> 'cancelled'/);
  });

  it('does not introduce a time zone column or a duration cap on shifts', () => {
    const shiftsTable = /CREATE TABLE IF NOT EXISTS shifts \(([\s\S]*?)\n\);/.exec(code)?.[1] ?? '';
    const columns = shiftsTable.split('\n')
      .map((l) => /^\s{2}([a-z_]+)\s+[A-Z]/.exec(l)?.[1])
      .filter((c): c is string => c !== undefined);
    expect(columns).toEqual(
      ['id', 'work_cell_id', 'starts_at', 'ends_at', 'status', 'basis', 'created_by', 'created_at'],
    );
    expect(columns.some((c) => /timezone|time_zone|^tz$|duration/.test(c))).toBe(false);
  });

  it('never touches the legacy cell tables', () => {
    expect(code).not.toMatch(/\b(ALTER|DROP|INSERT INTO|UPDATE|DELETE FROM)\s+(TABLE\s+)?(IF EXISTS\s+)?(cells|cell_members)\b/i);
    expect(code).not.toMatch(/\bREFERENCES\s+(cells|cell_members)\b/);
  });
});

describe('the rules stay in step with migration 080 (slot grid)', () => {
  const sql = readFileSync(
    fileURLToPath(new URL('../../../db/migrations/080_shift_slot_grid.sql', import.meta.url)), 'utf8',
  );
  const code = sql.replace(/--.*$/gm, '');

  it('lists exactly the slot start hours of the TypeScript constant', () => {
    expect(code).toContain(`IN (${SHIFT_SLOT_START_HOURS_UTC.join(', ')})`);
  });

  it('fixes the duration at the slot length and demands whole minutes and seconds', () => {
    expect(code).toContain(`ends_at - starts_at = INTERVAL '${SHIFT_SLOT_HOURS} hours'`);
    expect(code).toMatch(/date_part\('minute', starts_at AT TIME ZONE 'UTC'\) = 0/);
    expect(code).toMatch(/date_part\('second', starts_at AT TIME ZONE 'UTC'\) = 0/);
  });

  it('is added as NOT VALID under the name used by mapShiftDbError, exempting only cancelled shifts', () => {
    expect(code).toMatch(/ADD CONSTRAINT shifts_slot_grid CHECK \(\s*status = 'cancelled'\s*OR/);
    expect(code).toMatch(/\) NOT VALID;/);
    expect(code).toMatch(/VALIDATE CONSTRAINT shifts_slot_grid/);
  });

  it('does not depend on the session time zone or on stable functions', () => {
    expect(code).not.toMatch(/now\(\)|current_setting|::timestamp\b|\+ INTERVAL/);
  });
});
