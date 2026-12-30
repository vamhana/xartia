// Фаза 2, этап 6′-б — типы ответов API рабочих ячеек и чистая логика интерфейса.
// Ничего не решает за сервер: права и правила проверяет API (src/api/work-cells/); здесь только то,
// что нужно, чтобы показать или скрыть элементы управления и собрать корректный запрос.

export const POSITION_KEYS = ['coordinator', 'worker_1', 'worker_2', 'worker_3', 'worker_4', 'worker_5'] as const;
export type PositionKey = (typeof POSITION_KEYS)[number];

export const POSITION_LABELS: Record<PositionKey, string> = {
  coordinator: 'Координатор',
  worker_1: 'Работник 1',
  worker_2: 'Работник 2',
  worker_3: 'Работник 3',
  worker_4: 'Работник 4',
  worker_5: 'Работник 5',
};

/** Роли, которым API разрешает запись (временный адаптер до мандатов Фазы 3). */
export const WORK_CELL_ADMIN_ROLES = ['FIRST_ARCHITECT', 'COUNCIL_MEMBER'] as const;

export interface WorkCell {
  id: string;
  taskId: string;
  directionId: string;
  status: 'active' | 'closed';
  createdBy: string;
  createdAt: string;
}

export interface Shift {
  id: string;
  workCellId: string;
  startsAt: string;
  endsAt: string;
  status: 'planned' | 'cancelled' | 'in_progress' | 'paused' | 'stopped' | 'closed';
  basis: string;
  createdBy: string;
  createdAt: string;
}

export interface ShiftEvent {
  id: string;
  seq: number;
  shiftId: string;
  eventType: 'created' | 'rescheduled' | 'cancelled' | 'started' | 'paused' | 'resumed' | 'stopped' | 'closed';
  actorId: string;
  reason: string;
  oldStartsAt: string | null;
  oldEndsAt: string | null;
  newStartsAt: string | null;
  newEndsAt: string | null;
  createdAt: string;
}

export interface RosterPosition {
  id: string;
  positionKey: PositionKey;
  participantId: string | null;
  vacancyReason: string | null;
}

export interface RosterConfirmation { id: string; confirmedBy: string; confirmedAt: string }

export interface RosterVersion {
  id: string;
  shiftId: string;
  version: number;
  createdBy: string;
  reason: string;
  createdAt: string;
  positions: RosterPosition[];
  summary: { coordinatorFilled: boolean; filledWorkers: number; vacantWorkers: number; vacantPositions: PositionKey[] };
  confirmation: RosterConfirmation | null;
  isCurrent: boolean;
}

export interface RosterChange {
  positionKey: PositionKey;
  fromParticipantId: string | null;
  toParticipantId: string | null;
  vacancyReason: string | null;
}

export interface RosterHistoryEntry {
  version: number;
  createdBy: string;
  reason: string;
  createdAt: string;
  changes: RosterChange[];
  confirmation: RosterConfirmation | null;
}

export interface Assignment {
  shiftId: string;
  workCellId: string;
  shiftStartsAt: string;
  shiftEndsAt: string;
  shiftStatus: string;
  positionKey: PositionKey;
  rosterVersion: number;
  rosterConfirmed: boolean;
}

export interface PlanCoverage {
  shiftId: string;
  rosterVersion: number;
  evaluatedAt: string;
  profile: { taskId: string; version: number; status: string; requiredAtomIds: string[]; permitIds: string[] } | null;
  positions: Array<{
    positionKey: PositionKey;
    participantId: string | null;
    atoms: Array<{ atomId: string; role: string; gap: { critical: boolean } | null }>;
    permitGap: { critical: boolean } | null;
  }>;
  advisory: true;
}

const pad = (n: number): string => String(n).padStart(2, '0');

/** «2098-04-01 06:00 UTC»: смены это абсолютные интервалы, а лимит четырёх смен считается по суткам UTC. */
export function formatUtc(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) { return iso; }
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

export function intervalText(startsAt: string, endsAt: string): string {
  return `${formatUtc(startsAt)} — ${formatUtc(endsAt)}`;
}

/** Номер слота суток UTC: 1 = 00:00–04:00, 2 = 06:00–10:00, 3 = 12:00–16:00, 4 = 18:00–22:00. */
export const SLOT_NUMBERS = [1, 2, 3, 4] as const;
export type SlotNumber = (typeof SLOT_NUMBERS)[number];
const SLOT_START_HOURS = [0, 6, 12, 18] as const;
/** Длительность слота, часы (зеркало ограничения БД `shifts_slot_grid`). */
export const SLOT_HOURS = 4;
const HOUR_MS = 3_600_000;

/** «Слот 2 · 06:00–10:00 UTC». */
export function slotLabel(slot: SlotNumber): string {
  const start = SLOT_START_HOURS[slot - 1] ?? 0;
  return `Слот ${slot} · ${pad(start)}:00–${pad(start + SLOT_HOURS)}:00 UTC`;
}

/** Интервал слота выбранных суток UTC (`date` в виде YYYY-MM-DD) в ISO с «Z»; null, если даты не существует. */
export function slotToInterval(date: string, slot: SlotNumber): { startsAt: string; endsAt: string } | null {
  const hour = SLOT_START_HOURS[slot - 1];
  const base = /^\d{4}-\d{2}-\d{2}$/.test(date) ? Date.parse(`${date}T00:00:00Z`) : Number.NaN;
  if (hour === undefined || Number.isNaN(base) || new Date(base).toISOString().slice(0, 10) !== date) { return null; }
  const start = base + hour * HOUR_MS;
  return { startsAt: new Date(start).toISOString(), endsAt: new Date(start + SLOT_HOURS * HOUR_MS).toISOString() };
}

/** Сутки и слот интервала смены; null для интервала вне сетки (старые данные). */
export function intervalToSlot(startsAt: string, endsAt: string): { date: string; slot: SlotNumber } | null {
  const s = Date.parse(startsAt);
  const e = Date.parse(endsAt);
  if (Number.isNaN(s) || Number.isNaN(e) || s % HOUR_MS !== 0 || e - s !== SLOT_HOURS * HOUR_MS) { return null; }
  const index = (SLOT_START_HOURS as readonly number[]).indexOf(new Date(s).getUTCHours());
  return index < 0 ? null : { date: new Date(s).toISOString().slice(0, 10), slot: SLOT_NUMBERS[index] as SlotNumber };
}

/** «2098-04-01 · Слот 2 · 06:00–10:00 UTC»; для интервала вне сетки полный интервал. */
export function shiftText(startsAt: string, endsAt: string): string {
  const slot = intervalToSlot(startsAt, endsAt);
  return slot ? `${slot.date} · ${slotLabel(slot.slot)}` : intervalText(startsAt, endsAt);
}

export function coordinatorOf(roster: Pick<RosterVersion, 'positions'>): string | null {
  return roster.positions.find((p) => p.positionKey === 'coordinator')?.participantId ?? null;
}

export interface EditRights {
  /** Показывать форму изменения состава. */
  canEdit: boolean;
  /** Можно менять позицию координатора (только архитектор и совет). */
  canEditCoordinator: boolean;
  /** Показывать перенос и отмену смены (только архитектор и совет). */
  canManageShift: boolean;
  /** Показывать подтверждение версии (только координатор версии, пока она не подтверждена). */
  canConfirm: boolean;
}

/** Подсказка для интерфейса; настоящую проверку делает API (403/409), повторять её здесь не нужно. */
export function editRights(input: {
  isAdmin: boolean;
  userId: string | null;
  shiftStatus: Shift['status'];
  roster: Pick<RosterVersion, 'positions' | 'isCurrent' | 'confirmation'>;
}): EditRights {
  const planned = input.shiftStatus === 'planned';
  const isCoordinator = input.userId !== null && coordinatorOf(input.roster) === input.userId;
  return {
    canEdit: planned && input.roster.isCurrent && (input.isAdmin || isCoordinator),
    canEditCoordinator: planned && input.roster.isCurrent && input.isAdmin,
    canManageShift: planned && input.isAdmin,
    canConfirm: planned && input.roster.isCurrent && isCoordinator && input.roster.confirmation === null,
  };
}

export interface RosterEdit {
  position: PositionKey;
  /** null освобождает позицию. */
  participantId: string | null;
  vacancyReason?: string;
}

/** Тело POST /shifts/:id/roster/changes. Возвращает текст ошибки, если форма заполнена неверно. */
export function buildRosterChange(
  roster: Pick<RosterVersion, 'version'>,
  edit: RosterEdit,
  reason: string,
): { ok: true; body: Record<string, unknown> } | { ok: false; error: string } {
  const why = reason.trim();
  if (why === '') { return { ok: false, error: 'Укажите причину изменения состава' }; }
  if (edit.participantId !== null && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(edit.participantId)) {
    return { ok: false, error: 'Выберите участника или введите его ID (UUID)' };
  }
  const vacancy = edit.vacancyReason?.trim() ?? '';
  return {
    ok: true,
    body: {
      expected_version: roster.version,
      reason: why,
      changes: [{
        position: edit.position,
        participant_id: edit.participantId,
        ...(edit.participantId === null && vacancy !== '' ? { vacancy_reason: vacancy } : {}),
      }],
    },
  };
}

const REASONS: Record<string, string> = {
  work_cell_write_requires_architect_or_council: 'Это действие доступно только архитектору и совету',
  coordinator_position_requires_admin: 'Позицию координатора меняют только архитектор и совет',
  not_authorized: 'Менять состав смены может её координатор, архитектор или совет',
  shift_read_requires_roster_membership: 'Смена доступна участникам её ростера, архитектору и совету',
  work_cell_read_requires_roster_membership: 'Ячейка доступна участникам её смен, архитектору и совету',
};

/** Понятный текст ошибки API: известные причины по-русски, остальное как сообщил сервер. */
export function errorText(e: unknown): string {
  const err = e as { message?: unknown; code?: unknown; details?: { reason?: unknown } } | null;
  const reason = typeof err?.details?.reason === 'string' ? err.details.reason : null;
  const message = typeof err?.message === 'string' ? err.message : null;
  const known = (reason !== null ? REASONS[reason] : undefined) ?? (message !== null ? REASONS[message] : undefined);
  if (known) { return known; }
  if (message !== null && message !== '') { return message; }
  return 'Не удалось выполнить запрос';
}
