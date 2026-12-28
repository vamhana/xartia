// Фаза 4 — unit: состояние наряда смены.
// Кандидат ID: C.0.44.03.

import { describe, expect, it } from 'vitest';

import { workOrderState } from './rules.js';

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
