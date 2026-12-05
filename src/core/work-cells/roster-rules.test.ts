import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { ConflictError, ValidationError } from '../errors.js';

import {
  applyRosterChanges,
  emptyRoster,
  hasEffectiveChange,
  isPositionKey,
  parseRosterChanges,
  POSITION_KEYS,
  rosterDiff,
  summarizeRoster,
  WORKER_POSITION_KEYS,
  type PositionState,
} from './roster-rules.js';
import { mapShiftDbError } from './shift-rules.js';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';

const filled = (over: Record<string, string | null>): PositionState[] =>
  emptyRoster().map((p) => ({ ...p, participantId: over[p.positionKey] ?? null }));

describe('positions', () => {
  it('has exactly six positions: the coordinator and five workers, in canonical order', () => {
    expect(POSITION_KEYS).toEqual(['coordinator', 'worker_1', 'worker_2', 'worker_3', 'worker_4', 'worker_5']);
    expect(WORKER_POSITION_KEYS).toHaveLength(5);
    expect(WORKER_POSITION_KEYS).not.toContain('coordinator');
  });

  it('does not model an OTK or a learner position (they are not roster positions)', () => {
    for (const bad of ['otk', 'OTK', 'learner', 'student', 'worker_6', 'worker_0', 'Coordinator', '', 'worker_1 ']) {
      expect(isPositionKey(bad), bad).toBe(false);
    }
    expect(isPositionKey(undefined)).toBe(false);
    expect(isPositionKey(null)).toBe(false);
    expect(isPositionKey(1)).toBe(false);
  });

  it('keeps TypeScript and migration 078 in step on the set of positions', () => {
    const sql = readFileSync(
      fileURLToPath(new URL('../../../db/migrations/078_shift_rosters.sql', import.meta.url)), 'utf8',
    ).replace(/--.*$/gm, '');
    const check = /position_key IN \(([^)]*)\)/.exec(sql)?.[1] ?? '';
    const inSql = [...check.matchAll(/'([a-z_0-9]+)'/g)].map((m) => m[1]);
    expect([...inSql].sort()).toEqual([...POSITION_KEYS].sort());
    expect(sql).toMatch(/ARRAY\['coordinator', 'worker_1', 'worker_2', 'worker_3', 'worker_4', 'worker_5'\]/);
  });
});

describe('emptyRoster', () => {
  it('contains every position explicitly, all vacant, no phantom participants', () => {
    const r = emptyRoster();
    expect(r.map((p) => p.positionKey)).toEqual([...POSITION_KEYS]);
    expect(r.every((p) => p.participantId === null && p.vacancyReason === null)).toBe(true);
  });
});

describe('parseRosterChanges', () => {
  it('parses assignments and a removal with a vacancy reason', () => {
    const r = parseRosterChanges([
      { position: 'worker_1', participantId: A },
      { position: 'worker_2', participantId: null, vacancyReason: '  заболел  ' },
      { position: 'coordinator', participantId: null },
    ]);
    expect(r).toEqual([
      { positionKey: 'worker_1', participantId: A, vacancyReason: null },
      { positionKey: 'worker_2', participantId: null, vacancyReason: 'заболел' },
      { positionKey: 'coordinator', participantId: null, vacancyReason: null },
    ]);
  });

  it.each([
    ['not an array', {}],
    ['empty list', []],
    ['null item', [null]],
    ['array item', [[]]],
    ['unknown position', [{ position: 'worker_6', participantId: A }]],
    ['missing position', [{ participantId: A }]],
    ['missing participantId', [{ position: 'worker_1' }]],
    ['undefined participantId', [{ position: 'worker_1', participantId: undefined }]],
    ['participantId not a UUID', [{ position: 'worker_1', participantId: 'abc' }]],
    ['participantId number', [{ position: 'worker_1', participantId: 5 }]],
    ['duplicate position', [{ position: 'worker_1', participantId: A }, { position: 'worker_1', participantId: B }]],
    ['reason with a participant', [{ position: 'worker_1', participantId: A, vacancyReason: 'x' }]],
    ['blank reason', [{ position: 'worker_1', participantId: null, vacancyReason: '  ' }]],
    ['non-string reason', [{ position: 'worker_1', participantId: null, vacancyReason: 3 }]],
  ])('rejects %s', (_name, input) => {
    expect(() => parseRosterChanges(input)).toThrowError(ValidationError);
  });

  it('explicitly allows an absent vacancyReason and an explicit null', () => {
    expect(() => parseRosterChanges([{ position: 'worker_1', participantId: null, vacancyReason: null }])).not.toThrow();
  });
});

describe('applyRosterChanges', () => {
  it('assigns participants and leaves unlisted positions untouched', () => {
    const next = applyRosterChanges(filled({ worker_1: A }), parseRosterChanges([
      { position: 'coordinator', participantId: B }, { position: 'worker_2', participantId: C },
    ]));
    expect(next.map((p) => p.participantId)).toEqual([B, A, C, null, null, null]);
  });

  it('always returns all six positions in canonical order', () => {
    const next = applyRosterChanges(emptyRoster(), parseRosterChanges([{ position: 'worker_5', participantId: A }]));
    expect(next.map((p) => p.positionKey)).toEqual([...POSITION_KEYS]);
  });

  it('rejects a participant on two positions, including the coordinator and a worker (one shift)', () => {
    expect(() => applyRosterChanges(emptyRoster(), parseRosterChanges([
      { position: 'coordinator', participantId: A }, { position: 'worker_3', participantId: A },
    ]))).toThrowError(ValidationError);
    expect(() => applyRosterChanges(filled({ worker_1: A }), parseRosterChanges([
      { position: 'worker_2', participantId: A },
    ]))).toThrowError(/two positions/);
  });

  it('allows swapping two people in one step', () => {
    const next = applyRosterChanges(filled({ worker_1: A, worker_2: B }), parseRosterChanges([
      { position: 'worker_1', participantId: B }, { position: 'worker_2', participantId: A },
    ]));
    expect([next[1]?.participantId, next[2]?.participantId]).toEqual([B, A]);
  });

  it('moving a person from one position to another frees the old one explicitly', () => {
    const next = applyRosterChanges(filled({ worker_1: A }), parseRosterChanges([
      { position: 'worker_1', participantId: null, vacancyReason: 'перевод' },
      { position: 'worker_4', participantId: A },
    ]));
    expect(next[1]).toEqual({ positionKey: 'worker_1', participantId: null, vacancyReason: 'перевод' });
    expect(next[4]?.participantId).toBe(A);
  });

  it('drops a stale vacancy reason when the position becomes filled', () => {
    const vacant = emptyRoster().map((p) => (p.positionKey === 'worker_1' ? { ...p, vacancyReason: 'ждём' } : p));
    const next = applyRosterChanges(vacant, parseRosterChanges([{ position: 'worker_1', participantId: A }]));
    expect(next[1]).toEqual({ positionKey: 'worker_1', participantId: A, vacancyReason: null });
  });

  it('keeps the invariant itself: a filled position never carries a vacancy reason, even for hand-built changes', () => {
    const next = applyRosterChanges(emptyRoster(), [
      { positionKey: 'worker_1', participantId: A, vacancyReason: 'не должно сохраниться' },
    ]);
    expect(next[1]).toEqual({ positionKey: 'worker_1', participantId: A, vacancyReason: null });
  });

  it('does not mutate its input', () => {
    const cur = filled({ worker_1: A });
    const copy = JSON.stringify(cur);
    applyRosterChanges(cur, parseRosterChanges([{ position: 'worker_2', participantId: B }]));
    expect(JSON.stringify(cur)).toBe(copy);
  });

  it('refuses a current roster that lacks a position (corrupt snapshot)', () => {
    expect(() => applyRosterChanges(emptyRoster().slice(1), [])).toThrowError(/missing position/);
  });
});

describe('rosterDiff and hasEffectiveChange', () => {
  it('lists only positions that changed, from and to', () => {
    const prev = filled({ worker_1: A, worker_2: B });
    const next = filled({ worker_1: A, worker_2: C, worker_3: B });
    expect(rosterDiff(prev, next)).toEqual([
      { positionKey: 'worker_2', fromParticipantId: B, toParticipantId: C, vacancyReason: null },
      { positionKey: 'worker_3', fromParticipantId: null, toParticipantId: B, vacancyReason: null },
    ]);
    expect(hasEffectiveChange(prev, next)).toBe(true);
  });

  it('reports no change for identical rosters', () => {
    const r = filled({ worker_1: A });
    expect(rosterDiff(r, r)).toEqual([]);
    expect(hasEffectiveChange(r, filled({ worker_1: A }))).toBe(false);
  });

  it('counts a changed vacancy reason on an empty position as a change', () => {
    const prev = emptyRoster();
    const next = prev.map((p) => (p.positionKey === 'worker_1' ? { ...p, vacancyReason: 'ждём человека' } : p));
    expect(rosterDiff(prev, next)).toEqual([
      { positionKey: 'worker_1', fromParticipantId: null, toParticipantId: null, vacancyReason: 'ждём человека' },
    ]);
  });

  it('describes the first version against an empty roster', () => {
    expect(rosterDiff(emptyRoster(), filled({ coordinator: A }))).toEqual([
      { positionKey: 'coordinator', fromParticipantId: null, toParticipantId: A, vacancyReason: null },
    ]);
  });
});

describe('summarizeRoster: exact composition and deficit', () => {
  it('an empty roster has five vacant workers and no coordinator', () => {
    expect(summarizeRoster(emptyRoster())).toEqual({
      coordinatorFilled: false, filledWorkers: 0, vacantWorkers: 5, vacantPositions: [...POSITION_KEYS],
    });
  });

  it('does not count the coordinator among the five workers', () => {
    const s = summarizeRoster(filled({ coordinator: A, worker_1: B, worker_5: C }));
    expect(s).toEqual({
      coordinatorFilled: true, filledWorkers: 2, vacantWorkers: 3,
      vacantPositions: ['worker_2', 'worker_3', 'worker_4'],
    });
  });

  it('a full roster has no deficit', () => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f'].map((x, i) => `${String(i + 1).repeat(8)}-1111-4111-8111-111111111111${x}`.slice(0, 36));
    const full = POSITION_KEYS.map((positionKey, i) => ({ positionKey, participantId: ids[i] as string, vacancyReason: null }));
    expect(summarizeRoster(full)).toEqual({
      coordinatorFilled: true, filledWorkers: 5, vacantWorkers: 0, vacantPositions: [],
    });
  });

  it('workers and vacancies always add up to five', () => {
    for (const roster of [emptyRoster(), filled({ worker_2: A }), filled({ coordinator: A, worker_1: B, worker_2: C })]) {
      const s = summarizeRoster(roster);
      expect(s.filledWorkers + s.vacantWorkers).toBe(5);
    }
  });
});

describe('mapShiftDbError for roster reasons', () => {
  it.each([
    'roster_shift_not_planned', 'roster_version_conflict', 'roster_incomplete',
    'roster_time_conflict', 'roster_confirmation_invalid',
  ])('maps %s from a trigger message to a ConflictError with that reason', (reason) => {
    const err = mapShiftDbError(new Error(`${reason}: details`));
    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).details).toMatchObject({ reason });
  });
});

describe('migration 078 keeps the owner’s decisions', () => {
  const sql = readFileSync(
    fileURLToPath(new URL('../../../db/migrations/078_shift_rosters.sql', import.meta.url)), 'utf8',
  ).replace(/--.*$/gm, '');

  it('does not store requirements on positions (requirements come from the task plan)', () => {
    const positions = /CREATE TABLE IF NOT EXISTS roster_positions \(([\s\S]*?)\n\);/.exec(sql)?.[1] ?? '';
    const columns = positions.split('\n').map((l) => /^\s{2}([a-z_]+)\s+[A-Z]/.exec(l)?.[1]).filter(Boolean);
    expect(columns).toEqual(['id', 'roster_version_id', 'position_key', 'participant_id', 'vacancy_reason']);
  });

  it('never touches the legacy cell tables', () => {
    expect(sql).not.toMatch(/\b(ALTER|DROP|INSERT INTO|UPDATE|DELETE FROM)\s+(TABLE\s+)?(IF EXISTS\s+)?(cells|cell_members)\b/i);
    expect(sql).not.toMatch(/\bREFERENCES\s+(cells|cell_members)\b/);
  });

  it('uses half-open intervals for the cross-shift conflict and ignores cancelled shifts', () => {
    expect(sql).toMatch(/tstzrange\(s2\.starts_at, s2\.ends_at, '\[\)'\) && tstzrange\(s_start, s_end, '\[\)'\)/);
    expect(sql).toMatch(/s2\.status <> 'cancelled'/);
  });

  it('looks only at the current (latest) version of the other roster', () => {
    expect(sql).toMatch(/rv\.version = \(SELECT max\(v\.version\) FROM roster_versions v WHERE v\.shift_id = s2\.id\)/);
  });
});
