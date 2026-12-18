import { describe, expect, it } from 'vitest';

import {
  buildRosterChange,
  coordinatorOf,
  editRights,
  errorText,
  formatUtc,
  isoToUtcInput,
  utcInputToIso,
  type RosterVersion,
} from './work-cells';

const U1 = '11111111-1111-4111-8111-111111111111';
const U2 = '22222222-2222-4222-8222-222222222222';

function roster(over: Partial<RosterVersion> = {}): RosterVersion {
  return {
    id: 'r', shiftId: 's', version: 3, createdBy: U1, reason: 'x', createdAt: '2098-04-01T00:00:00.000Z',
    positions: [
      { id: 'p0', positionKey: 'coordinator', participantId: U1, vacancyReason: null },
      { id: 'p1', positionKey: 'worker_1', participantId: null, vacancyReason: null },
    ],
    summary: { coordinatorFilled: true, filledWorkers: 0, vacantWorkers: 5, vacantPositions: ['worker_1'] },
    confirmation: null, isCurrent: true, ...over,
  };
}

describe('время (UTC)', () => {
  it('formatUtc показывает UTC', () => {
    expect(formatUtc('2098-04-01T06:05:00+02:00')).toBe('2098-04-01 04:05 UTC');
    expect(formatUtc('не дата')).toBe('не дата');
  });
  it('utcInputToIso принимает только корректное «YYYY-MM-DDTHH:mm» и читает его как UTC', () => {
    expect(utcInputToIso('2098-04-01T06:00')).toBe('2098-04-01T06:00:00Z');
    expect(utcInputToIso('2098-04-01')).toBeNull();
    expect(utcInputToIso('2098-02-31T06:00')).toBeNull();
    expect(utcInputToIso('2098-04-01T25:00')).toBeNull();
    expect(utcInputToIso('')).toBeNull();
  });
  it('isoToUtcInput обратен utcInputToIso', () => {
    expect(isoToUtcInput('2098-04-01T06:00:00.000Z')).toBe('2098-04-01T06:00');
    expect(utcInputToIso(isoToUtcInput('2098-04-01T06:00:00.000Z'))).toBe('2098-04-01T06:00:00Z');
  });
});

describe('editRights', () => {
  const base = { shiftStatus: 'planned' as const, roster: roster() };
  it('координатор текущей версии меняет состав и подтверждает, но не позицию координатора', () => {
    expect(editRights({ ...base, isAdmin: false, userId: U1 })).toEqual({
      canEdit: true, canEditCoordinator: false, canManageShift: false, canConfirm: true,
    });
  });
  it('архитектор и совет управляют всем, но подтверждает только координатор', () => {
    expect(editRights({ ...base, isAdmin: true, userId: U2 })).toEqual({
      canEdit: true, canEditCoordinator: true, canManageShift: true, canConfirm: false,
    });
  });
  it('посторонний и участник без роли координатора ничего не меняют', () => {
    expect(editRights({ ...base, isAdmin: false, userId: U2 })).toEqual({
      canEdit: false, canEditCoordinator: false, canManageShift: false, canConfirm: false,
    });
    expect(editRights({ ...base, isAdmin: false, userId: null }).canEdit).toBe(false);
  });
  it('у отменённой смены и у неактуальной версии управления нет', () => {
    expect(editRights({ ...base, shiftStatus: 'cancelled', isAdmin: true, userId: U1 })).toEqual({
      canEdit: false, canEditCoordinator: false, canManageShift: false, canConfirm: false,
    });
    expect(editRights({ ...base, roster: roster({ isCurrent: false }), isAdmin: true, userId: U1 }).canEdit).toBe(false);
  });
  it('подтверждённую версию повторно не подтверждают', () => {
    const confirmed = roster({ confirmation: { id: 'c', confirmedBy: U1, confirmedAt: '2098-04-01T01:00:00.000Z' } });
    expect(editRights({ shiftStatus: 'planned', roster: confirmed, isAdmin: false, userId: U1 }).canConfirm).toBe(false);
  });
  it('coordinatorOf', () => {
    expect(coordinatorOf(roster())).toBe(U1);
    expect(coordinatorOf({ positions: [] })).toBeNull();
  });
});

describe('buildRosterChange', () => {
  it('собирает тело с expected_version и причиной', () => {
    const r = buildRosterChange({ version: 3 }, { position: 'worker_2', participantId: U2 }, ' замена ');
    expect(r).toEqual({ ok: true, body: { expected_version: 3, reason: 'замена', changes: [{ position: 'worker_2', participant_id: U2 }] } });
  });
  it('освобождение несёт причину вакансии только при снятии', () => {
    const r = buildRosterChange({ version: 3 }, { position: 'worker_1', participantId: null, vacancyReason: ' болен ' }, 'болезнь');
    expect(r).toEqual({ ok: true, body: { expected_version: 3, reason: 'болезнь', changes: [{ position: 'worker_1', participant_id: null, vacancy_reason: 'болен' }] } });
    const withReasonButAssigned = buildRosterChange({ version: 3 }, { position: 'worker_1', participantId: U2, vacancyReason: 'x' }, 'r');
    expect(withReasonButAssigned.ok && JSON.stringify(withReasonButAssigned.body)).not.toContain('vacancy_reason');
  });
  it('требует причину и корректный UUID', () => {
    expect(buildRosterChange({ version: 1 }, { position: 'worker_1', participantId: U2 }, '  ').ok).toBe(false);
    expect(buildRosterChange({ version: 1 }, { position: 'worker_1', participantId: 'abc' }, 'r').ok).toBe(false);
  });
});

describe('errorText', () => {
  it('известные причины по-русски', () => {
    expect(errorText({ message: 'x', details: { reason: 'coordinator_position_requires_admin' } })).toContain('архитектор');
    expect(errorText({ message: 'not_authorized' })).toContain('координатор');
  });
  it('прочее как сообщил сервер, иначе общий текст', () => {
    expect(errorText({ message: 'Roster version is stale' })).toBe('Roster version is stale');
    expect(errorText(null)).toBe('Не удалось выполнить запрос');
    expect(errorText({ message: '' })).toBe('Не удалось выполнить запрос');
  });
});
