// Фаза 4 — unit: состояние наряда смены.
// Кандидат ID: C.0.44.03.

import { describe, expect, it } from 'vitest';

import { sourceReasons, workOrderState } from './rules.js';

describe('состояние наряда смены', () => {
  it('принятие устаревает при смене ростера', () => {
    expect(workOrderState('accepted', 'a', 'a')).toBe('accepted');
    expect(workOrderState('accepted', 'a', 'b')).toBe('needs_reconfirmation');
  });
  it('непринятые версии сохраняют статус', () => {
    expect(workOrderState('draft', 'a', 'b')).toBe('draft');
    expect(workOrderState('submitted', 'a', 'b')).toBe('submitted');
  });
});

describe('причины повторного подтверждения', () => {
  const base = { basisRosterId: 'r', currentRosterId: 'r', basisTasks: ['a', 'b'], currentTasks: ['b', 'a'], shiftCancelled: false };
  it('порядок задач не имеет значения', () => {
    expect(sourceReasons(base)).toEqual([]);
  });
  it('называет каждую причину', () => {
    expect(sourceReasons({ ...base, currentTasks: ['a'] })).toEqual(['tasks_changed']);
    expect(sourceReasons({ ...base, currentTasks: ['a', 'c'] })).toEqual(['tasks_changed']);
    expect(sourceReasons({ ...base, currentRosterId: 'r2', shiftCancelled: true }))
      .toEqual(['shift_cancelled', 'roster_changed']);
  });
});
