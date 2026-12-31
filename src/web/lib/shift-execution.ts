// Фаза 5, этап 6б — какие действия показывать и как называть блокеры. Права и готовность проверяет сервер.
// Кандидат ID: F.4.99.42.

import { errorText, type Shift } from './work-cells';

export type ShiftAction = 'start' | 'pause' | 'resume' | 'stop' | 'close';

export const ACTION_LABELS: Record<ShiftAction, string> = {
  start: 'Начать смену', pause: 'Приостановить', resume: 'Возобновить', stop: 'Остановить', close: 'Закрыть смену',
};

/** Начинает, возобновляет и закрывает координатор; приостановить и остановить могут ещё архитектор и совет. */
export function availableActions(status: Shift['status'], isCoordinator: boolean, isAdmin: boolean): ShiftAction[] {
  const byStatus: Partial<Record<Shift['status'], ShiftAction[]>> = {
    planned: ['start'], in_progress: ['pause', 'stop', 'close'], paused: ['resume', 'stop', 'close'],
  };
  return (byStatus[status] ?? []).filter((a) => isCoordinator || (isAdmin && (a === 'pause' || a === 'stop')));
}

const BLOCKERS: Record<string, string> = {
  shift_state: 'состояние смены не позволяет начать',
  shift_interval_over: 'интервал смены закончился',
  roster_not_confirmed: 'состав смены не подтверждён',
  coordinator_missing: 'не назначен координатор',
  coordinator_mandate_missing: 'у координатора нет действующего мандата',
  coordinator_not_eligible: 'координатор не прошёл проверку пригодности',
  coordinator_assignment_missing: 'нет подготовки смены координатором',
  work_order_not_accepted: 'наряд не принят',
  work_order_empty: 'в наряде нет задач',
  dependency_open: 'не выполнена предшествующая задача',
  performer_missing: 'не назначен исполнитель',
  performer_not_in_roster: 'исполнитель не в составе смены',
  matching_not_passed: 'соответствие квалификации не подтверждено',
  day_plan_not_confirmed: 'личный план не подтверждён',
  day_plan_stale: 'личный план устарел',
};

export interface Blocker { code: string; participantId?: string; taskId?: string }

export function blockerText(b: Blocker, label: (id: string | null) => string): string {
  const who = b.participantId ? `: ${label(b.participantId)}` : '';
  return `${BLOCKERS[b.code] ?? b.code}${who}`;
}

const FAILURES: Record<string, string> = {
  shift_action_forbidden: 'Это действие выполняет координатор смены',
  shift_too_early: 'Смена ещё не началась по расписанию',
  shift_interval_over: 'Интервал смены закончился: нужна новая смена',
  shift_wrong_state: 'Действие не подходит к состоянию смены',
  shift_not_ready: 'Смена не готова: запросите проверку готовности',
  shift_not_finished: 'Отчёт формируется после закрытия, остановки или отмены',
  shift_report_forbidden: 'Отчёт доступен координатору смены, архитектору и совету',
};

export function executionError(e: unknown): string {
  const reason = (e as { details?: { reason?: unknown } } | null)?.details?.reason;
  return (typeof reason === 'string' ? FAILURES[reason] : undefined) ?? errorText(e);
}
