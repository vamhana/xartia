// Фаза 3 — чистые правила недельного мандата Coordinator (без БД и Redis).
// Кандидат ID: C.0.05.07 (закрепить в реестре на этапе 7 плана Фазы 3).

/** Срок действия принятого мандата: ровно 168 часов от принятия (контракт v0.2, §18.1 ТЗ). */
export const COORDINATOR_TERM_HOURS = 168;

/** Конец действия мандата, принятого в момент `acceptedAt`. */
export function coordinatorTermEnd(acceptedAt: Date): Date {
  return new Date(acceptedAt.getTime() + COORDINATOR_TERM_HOURS * 3_600_000);
}
