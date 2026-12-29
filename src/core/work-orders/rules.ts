// Фаза 4 — вычисляемое состояние версии наряда смены. Без БД.
// Кандидат ID: C.0.44.01.

export type StoredStatus = 'draft' | 'submitted' | 'accepted';
export type WorkOrderState = StoredStatus | 'needs_reconfirmation';

export type ReconfirmReason = 'roster_changed' | 'tasks_changed' | 'shift_rescheduled' | 'shift_cancelled';

/** Почему блоки плана по смене больше не соответствуют источникам (§17.3). Пусто: соответствуют. */
export function sourceReasons(facts: {
  basisRosterId: string;
  currentRosterId: string;
  basisTasks: readonly string[];
  currentTasks: readonly string[];
  shiftCancelled: boolean;
}): ReconfirmReason[] {
  const reasons: ReconfirmReason[] = [];
  if (facts.shiftCancelled) { reasons.push('shift_cancelled'); }
  if (facts.basisRosterId !== facts.currentRosterId) { reasons.push('roster_changed'); }
  const same = facts.basisTasks.length === facts.currentTasks.length
    && facts.basisTasks.every((t) => facts.currentTasks.includes(t));
  if (!same) { reasons.push('tasks_changed'); }
  return reasons;
}

/** Принятие действует только для той версии ростера, на которой его дали. */
export function workOrderState(status: StoredStatus, versionRosterId: string, currentRosterId: string): WorkOrderState {
  return status === 'accepted' && versionRosterId !== currentRosterId ? 'needs_reconfirmation' : status;
}
