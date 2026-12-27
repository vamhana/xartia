// Фаза 3, этап 5 — unit: окна назначений координатора.
// Кандидат ID: C.0.05.17 (закрепить в реестре на этапе 7 плана Фазы 3).

import { describe, expect, it } from 'vitest';

import { overlaps, windowProblem } from './coordinator-assignment-rules.js';

const at = (h: number): Date => new Date(Date.UTC(2099, 0, 1, h));
const span = (a: number, b: number): { startsAt: Date; endsAt: Date } => ({ startsAt: at(a), endsAt: at(b) });
const shift = span(6, 10);

describe('окна назначений координатора', () => {
  it('касание концами не является пересечением', () => {
    expect(overlaps(span(4, 6), shift)).toBe(false);
    expect(overlaps(span(10, 11), shift)).toBe(false);
    expect(overlaps(span(9, 11), shift)).toBe(true);
  });
  it('подготовка только до смены', () => {
    expect(windowProblem('shift_preparation', span(4, 6), shift)).toBeNull();
    expect(windowProblem('shift_preparation', span(11, 12), shift)).toBe('preparation_must_end_before_shift');
    expect(windowProblem('shift_preparation', span(5, 7), shift)).toBe('assignment_window_overlaps_shift');
  });
  it('покрытие сигналов не пересекает смену', () => {
    expect(windowProblem('signal_coverage', span(11, 12), shift)).toBeNull();
    expect(windowProblem('signal_coverage', span(7, 8), shift)).toBe('assignment_window_overlaps_shift');
    expect(windowProblem('signal_coverage', span(12, 12), shift)).toBe('assignment_window_empty');
  });
});
