// Фаза 3, этап 6б — показ мандата Coordinator: остаток срока, открытые предложения, причины отказа.
// Только отображение: права и пригодность проверяет сервер.
// Кандидат ID: F.4.99.38 (закрепить в реестре на этапе 7 плана Фазы 3).

export interface CoordinatorMandate {
  id: string;
  function: string;
  holderId: string;
  status: 'proposed' | 'active' | 'expired' | 'revoked';
  expiresAt: string;
  offerExpiresAt: string | null;
  scope: { directionId?: string; zoneId?: string; cells?: { workCellIds?: string[] } } | null;
}

export function timeLeft(until: string, now: Date = new Date()): string {
  const minutes = Math.floor((new Date(until).getTime() - now.getTime()) / 60_000);
  if (!(minutes > 0)) { return 'срок истёк'; }
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  if (days > 0) { return `осталось ${days} дн ${hours} ч`; }
  return hours > 0 ? `осталось ${hours} ч ${minutes % 60} мин` : `осталось ${minutes} мин`;
}

/** Действующие мандаты и предложения, на которые ещё можно ответить. */
export function currentMandates(list: readonly CoordinatorMandate[], now: Date = new Date()): CoordinatorMandate[] {
  return list.filter((m) => m.function === 'COORDINATOR' && (
    (m.status === 'active' && new Date(m.expiresAt) > now)
    || (m.status === 'proposed' && m.offerExpiresAt !== null && new Date(m.offerExpiresAt) > now)
  ));
}

export function coversCell(m: CoordinatorMandate, workCellId: string): boolean {
  return m.scope?.cells?.workCellIds?.includes(workCellId) ?? false;
}

const GROUPS: Record<string, string> = { subject: 'предметные', coordination: 'координационные', otk: 'ОТК' };

const REASONS: Record<string, string> = {
  missing_atom_requirement: 'не заданы требования',
  requirement_not_ready: 'требование каталога ещё не утверждено',
  direction_decision_not_recorded: 'нет решения направления о требованиях',
  availability_unknown: 'нет личного плана на ближайшие семь дней',
  profile_gap: 'не хватает подтверждённого уровня или допуска',
  profile_stale: 'подтверждение устарело',
  role_conflict: 'роль несовместима с действующим мандатом',
  zone_decision_not_found: 'по зоне нет решения о требованиях',
  zone_outside_zpo: 'зона не входит в ответственность направления',
  direction_not_active: 'направление не действует',
  work_cell_outside_scope: 'ячейка не относится к направлению',
  legacy_cell_outside_scope: 'ячейка не относится к направлению',
};

interface Failure {
  message?: unknown;
  details?: { reason?: unknown; eligibility?: { reasons?: Array<{ code: string; group?: string }> } };
}

const FAILURES: Record<string, string> = {
  coordinator_offer_requires_architect_or_council: 'Предлагать мандат могут только архитектор и совет',
  coordinator_offer_expired: 'Срок ответа на предложение истёк',
};

/** Текст отказа для человека: при непригодности перечисляет причины без повторов. */
export function coordinatorError(e: unknown): string {
  const err = e as Failure | null;
  const reasons = err?.details?.eligibility?.reasons;
  if (reasons && reasons.length > 0) {
    const lines = reasons.map((r) => `${REASONS[r.code] ?? r.code}${r.group ? ` (${GROUPS[r.group] ?? r.group})` : ''}`);
    return `Проверка пригодности не пройдена: ${[...new Set(lines)].join('; ')}.`;
  }
  const reason = typeof err?.details?.reason === 'string' ? FAILURES[err.details.reason] : undefined;
  if (reason) { return reason; }
  return typeof err?.message === 'string' && err.message !== '' ? err.message : 'Не удалось выполнить запрос';
}
