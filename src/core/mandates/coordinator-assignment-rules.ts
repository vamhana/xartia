// Фаза 3, этап 5 — чистые правила окна назначения координатора (phase-3-domain-decisions.md §3.7). Без БД.
// Кандидат ID: C.0.05.14 (закрепить в реестре на этапе 7 плана Фазы 3).

export const ASSIGNMENT_KINDS = ['shift_preparation', 'signal_coverage'] as const;
export type AssignmentKind = (typeof ASSIGNMENT_KINDS)[number];

export interface Interval { startsAt: Date; endsAt: Date }

/** Полуинтервалы [start, end): касание концами пересечением не считается. */
export function overlaps(a: Interval, b: Interval): boolean {
  return a.startsAt.getTime() < b.endsAt.getTime() && b.startsAt.getTime() < a.endsAt.getTime();
}

/** Код нарушения или null. Подготовка заканчивается до смены; покрытие сигналов может идти во время смены. */
export function windowProblem(kind: AssignmentKind, window: Interval, shift: Interval): string | null {
  if (window.endsAt.getTime() <= window.startsAt.getTime()) { return 'assignment_window_empty'; }
  if (kind === 'shift_preparation') {
    if (overlaps(window, shift)) { return 'assignment_window_overlaps_shift'; }
    if (window.endsAt.getTime() > shift.startsAt.getTime()) { return 'preparation_must_end_before_shift'; }
  }
  return null;
}
