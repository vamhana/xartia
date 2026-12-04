import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { ConflictError, ValidationError } from '../errors.js';

import {
  intervalsOverlap,
  MAX_SHIFTS_PER_UTC_DAY,
  mapShiftDbError,
  parseInstant,
  parseShiftInterval,
  requireText,
  requireUuid,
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
    expect(() => parseShiftInterval('2026-12-01T00:00:00Z', '2026-12-01T05:00:00+02:00')).not.toThrow();
  });

  it('allows a shift that crosses midnight and does not cap the duration', () => {
    expect(() => parseShiftInterval('2026-12-01T22:00:00Z', '2026-12-02T02:00:00Z')).not.toThrow();
    expect(() => parseShiftInterval('2026-12-01T00:00:00Z', '2026-12-30T00:00:00Z')).not.toThrow();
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
