// Кандидат ID: C.0.04.19 (закрепить в реестре на этапе 7 плана фазы 2).
//
// Чистые (без БД) правила ростера смены (Фаза 2, этап 3).
//
// Ростер это временный состав ОДНОЙ смены: шесть позиций, из них пять рабочих
// (worker_1..worker_5) и отдельная позиция coordinator. Названия позиций условные
// (ТЗ §3.4): позиция это место в конфигурации, а не профессия; требования к людям
// задаёт план задачи и проверяет паспорт. ОТК позицией ростера не является,
// ученик рабочей позиции не занимает (привязывается к плану исполнителя, Фаза 4).
//
// Незаполненная позиция явное состояние (participantId = null, необязательная
// причина); фиктивных участников и «исчезающих» позиций нет (ТЗ §3.5).

import { ValidationError } from '../errors.js';

import { requireUuid } from './shift-rules.js';

export const POSITION_KEYS = [
  'coordinator', 'worker_1', 'worker_2', 'worker_3', 'worker_4', 'worker_5',
] as const;
export type PositionKey = (typeof POSITION_KEYS)[number];

export const WORKER_POSITION_KEYS: readonly PositionKey[] = POSITION_KEYS.filter((k) => k !== 'coordinator');

export interface PositionState {
  positionKey: PositionKey;
  participantId: string | null;
  vacancyReason: string | null;
}

export interface ParsedPositionChange {
  positionKey: PositionKey;
  participantId: string | null;
  vacancyReason: string | null;
}

export interface RosterChange {
  positionKey: PositionKey;
  fromParticipantId: string | null;
  toParticipantId: string | null;
  /** Причина незаполненности итоговой позиции (если участник снят и причина указана). */
  vacancyReason: string | null;
}

export interface RosterSummary {
  coordinatorFilled: boolean;
  filledWorkers: number;
  vacantWorkers: number;
  /** Все незаполненные позиции, включая координатора, в каноническом порядке. */
  vacantPositions: PositionKey[];
}

export function isPositionKey(value: unknown): value is PositionKey {
  return typeof value === 'string' && (POSITION_KEYS as readonly string[]).includes(value);
}

/** Пустой ростер: все шесть позиций явно присутствуют и не заполнены. */
export function emptyRoster(): PositionState[] {
  return POSITION_KEYS.map((positionKey) => ({ positionKey, participantId: null, vacancyReason: null }));
}

/**
 * Разбирает изменения состава: непустой список; позиция из закрытого перечня и без повторов;
 * participantId это UUID либо null (снять участника); vacancyReason допустима только вместе с null.
 */
export function parseRosterChanges(input: unknown): ParsedPositionChange[] {
  if (!Array.isArray(input) || input.length === 0) {
    throw new ValidationError('changes must be a non-empty array');
  }
  const seen = new Set<string>();
  return input.map((raw, i) => {
    const item = raw as Record<string, unknown> | null;
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new ValidationError(`changes[${i}] must be an object`);
    }
    const position = item['position'];
    if (!isPositionKey(position)) {
      throw new ValidationError(`changes[${i}].position must be one of ${POSITION_KEYS.join(', ')}`);
    }
    if (seen.has(position)) {
      throw new ValidationError(`position ${position} is listed more than once`);
    }
    seen.add(position);
    if (!('participantId' in item) || item['participantId'] === undefined) {
      throw new ValidationError(`changes[${i}].participantId must be a UUID or null`);
    }
    const participantId = item['participantId'] === null
      ? null
      : requireUuid(item['participantId'], `changes[${i}].participantId`);
    let vacancyReason: string | null = null;
    if (item['vacancyReason'] !== undefined && item['vacancyReason'] !== null) {
      if (participantId !== null) {
        throw new ValidationError(`changes[${i}].vacancyReason is allowed only for an empty position`);
      }
      if (typeof item['vacancyReason'] !== 'string' || item['vacancyReason'].trim() === '') {
        throw new ValidationError(`changes[${i}].vacancyReason must be a non-empty string`);
      }
      vacancyReason = item['vacancyReason'].trim();
    }
    return { positionKey: position, participantId, vacancyReason };
  });
}

/** Применяет изменения к текущему составу и возвращает полный новый состав (шесть позиций). */
export function applyRosterChanges(
  current: readonly PositionState[],
  changes: readonly ParsedPositionChange[],
): PositionState[] {
  const byKey = new Map(current.map((p) => [p.positionKey, p]));
  for (const key of POSITION_KEYS) {
    if (!byKey.has(key)) {
      throw new Error(`current roster is missing position ${key}`);
    }
  }
  for (const c of changes) {
    byKey.set(c.positionKey, {
      positionKey: c.positionKey,
      participantId: c.participantId,
      vacancyReason: c.participantId === null ? c.vacancyReason : null,
    });
  }
  const next = POSITION_KEYS.map((k) => byKey.get(k) as PositionState);
  const holder = new Map<string, PositionKey>();
  for (const p of next) {
    if (p.participantId === null) { continue; }
    const other = holder.get(p.participantId);
    if (other !== undefined) {
      throw new ValidationError(
        `participant ${p.participantId} would occupy two positions (${other} and ${p.positionKey}) in one shift`,
      );
    }
    holder.set(p.participantId, p.positionKey);
  }
  return next;
}

/** Что изменилось между версиями (для первой версии prev = пустой ростер). */
export function rosterDiff(prev: readonly PositionState[], next: readonly PositionState[]): RosterChange[] {
  const before = new Map(prev.map((p) => [p.positionKey, p]));
  const out: RosterChange[] = [];
  for (const n of next) {
    const p = before.get(n.positionKey);
    const fromId = p?.participantId ?? null;
    if (fromId !== n.participantId || (p?.vacancyReason ?? null) !== n.vacancyReason) {
      out.push({
        positionKey: n.positionKey,
        fromParticipantId: fromId,
        toParticipantId: n.participantId,
        vacancyReason: n.participantId === null ? n.vacancyReason : null,
      });
    }
  }
  return out;
}

export function hasEffectiveChange(prev: readonly PositionState[], next: readonly PositionState[]): boolean {
  return rosterDiff(prev, next).length > 0;
}

/** Точный состав и дефицит (ТЗ §3.5): сколько позиций занято и какие свободны. */
export function summarizeRoster(positions: readonly PositionState[]): RosterSummary {
  const vacantPositions = POSITION_KEYS.filter(
    (k) => (positions.find((p) => p.positionKey === k)?.participantId ?? null) === null,
  );
  const vacantWorkers = vacantPositions.filter((k) => k !== 'coordinator').length;
  return {
    coordinatorFilled: !vacantPositions.includes('coordinator'),
    filledWorkers: WORKER_POSITION_KEYS.length - vacantWorkers,
    vacantWorkers,
    vacantPositions,
  };
}
