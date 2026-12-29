// Фаза 4, этап 5б — подписи состояний наряда, причин повторного подтверждения и отказов.
// Только отображение: права и актуальность проверяет сервер.
// Кандидат ID: F.4.99.40.

import { errorText } from './work-cells';

export type WorkOrderState = 'draft' | 'submitted' | 'accepted' | 'needs_reconfirmation';

export interface WorkOrder {
  versionId: string;
  version: number;
  state: WorkOrderState;
  acceptedBy: string | null;
  items: Array<{ taskId: string; participantId: string | null }>;
}

export const STATE_LABELS: Record<WorkOrderState, string> = {
  draft: 'Черновик',
  submitted: 'Ждёт принятия',
  accepted: 'Принят',
  needs_reconfirmation: 'Нужно принять заново: состав смены изменился',
};

const ISSUES: Record<string, string> = {
  roster_changed: 'изменился состав смены',
  tasks_changed: 'изменились ваши задачи в наряде',
  shift_rescheduled: 'смену перенесли',
  shift_cancelled: 'смену отменили',
};

export function issueText(reasons: readonly string[]): string {
  return reasons.map((r) => ISSUES[r] ?? r).join('; ');
}

const FAILURES: Record<string, string> = {
  work_order_forbidden: 'Нарядом смены управляют её координатор, архитектор и совет',
  work_order_version_conflict: 'Наряд уже изменён: обновите страницу',
  work_order_not_accepted: 'Сначала наряд нужно принять',
  work_order_wrong_state: 'Действие не подходит к состоянию наряда',
  roster_changed: 'Состав смены изменился: сохраните новую версию наряда',
  participant_not_in_roster: 'Исполнитель должен быть в составе смены',
  task_not_allowed: 'Задачи берутся из направления ячейки, пакеты не допускаются',
  task_not_assigned: 'Задача не назначена этому участнику в наряде',
  task_already_planned: 'Задача уже запланирована на этот день из другой смены',
  day_plan_over_available: 'План превышает доступное время участника',
  day_plan_closed: 'План на этот день закрыт',
  day_plan_sources_changed: 'Наряд, состав или время смены изменились: план нужно подготовить заново',
};

export function workOrderError(e: unknown): string {
  const reason = (e as { details?: { reason?: unknown } } | null)?.details?.reason;
  return (typeof reason === 'string' ? FAILURES[reason] : undefined) ?? errorText(e);
}
