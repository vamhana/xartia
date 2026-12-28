// Фаза 4 — вычисляемое состояние версии наряда смены. Без БД.
// Кандидат ID: C.0.44.01.

export type StoredStatus = 'draft' | 'submitted' | 'accepted';
export type WorkOrderState = StoredStatus | 'needs_reconfirmation';

/** Принятие действует только для той версии ростера, на которой его дали. */
export function workOrderState(status: StoredStatus, versionRosterId: string, currentRosterId: string): WorkOrderState {
  return status === 'accepted' && versionRosterId !== currentRosterId ? 'needs_reconfirmation' : status;
}
