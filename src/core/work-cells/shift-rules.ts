// Кандидат ID: C.0.04.16 (закрепить в реестре на этапе 7 плана фазы 2).
//
// Чистые (без БД) правила смен рабочей ячейки (Фаза 2, этап 2).
//
// Смена это абсолютный интервал [start, end) (полуоткрытый): смежные смены
// 10:00–12:00 и 12:00–14:00 не пересекаются. Часового пояса на смене нет:
// участники из разных поясов работают одновременно, поэтому время хранится
// как момент (timestamptz). Входные значения обязаны содержать явное смещение
// (Z или ±hh:mm): «наивное» локальное время без смещения не принимается, чтобы
// не нормализовать его молча по поясу сервера (§3.2 ТЗ).
//
// «Сутки» для лимита «не более 4 смен» = календарные сутки UTC по моменту
// НАЧАЛА смены (решение владельца 2026-12-19). В БД это функция shift_utc_day();
// TS-константа и функция ниже обязаны с ней совпадать (проверяется тестом).
//
// Сетка слотов (решение владельца D1, миграция 080, Фаза 2.1): смена занимает один
// из четырёх слотов суток UTC по 4 часа: 00:00–04:00, 06:00–10:00, 12:00–16:00,
// 18:00–22:00. Двухчасовой переход между слотами получается сам. Лимит «4 смены в
// сутки» тем самым структурный. Эти правила зеркалят ограничение БД
// shifts_slot_grid (проверяется тестом).

import { ConflictError, ValidationError } from '../errors.js';

/** Не более стольких неотменённых смен одной ячейки за сутки UTC. Зеркало триггера БД. */
export const MAX_SHIFTS_PER_UTC_DAY = 4;

/** Часы начала четырёх слотов суток UTC. Зеркало ограничения БД shifts_slot_grid (миграция 080). */
export const SHIFT_SLOT_START_HOURS_UTC = [0, 6, 12, 18] as const;

/** Длительность слота, часы. */
export const SHIFT_SLOT_HOURS = 4;

/** Номер слота в сутках UTC: 1 = 00:00–04:00, 2 = 06:00–10:00, 3 = 12:00–16:00, 4 = 18:00–22:00. */
export type ShiftSlot = 1 | 2 | 3 | 4;

export interface ShiftInterval {
  startsAt: Date;
  endsAt: Date;
}

const ISO_WITH_OFFSET =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Разбирает момент времени. Принимает только строку ISO 8601 с явным
 * смещением; Date принимается как есть. Невозможные даты (30 февраля,
 * 25-й час) отвергаются, а не переносятся на соседний день.
 */
export function parseInstant(value: unknown, field: string): Date {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new ValidationError(`${field} must be a valid date`);
    }
    return new Date(value.getTime());
  }
  if (typeof value !== 'string') {
    throw new ValidationError(`${field} must be an ISO 8601 string with explicit UTC offset`);
  }
  const m = ISO_WITH_OFFSET.exec(value);
  if (!m) {
    throw new ValidationError(
      `${field} must be ISO 8601 with explicit offset (Z or ±hh:mm), e.g. 2026-12-01T06:00:00Z`,
    );
  }
  const [, y, mo, d, h, mi, s, off] = m;
  const year = Number(y); const month = Number(mo); const day = Number(d);
  const hour = Number(h); const minute = Number(mi); const second = Number(s ?? '0');
  if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) {
    throw new ValidationError(`${field} is not a valid calendar date-time`);
  }
  // Проверка дня месяца без переноса: собираем в UTC и сверяем компоненты.
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) {
    throw new ValidationError(`${field} is not a valid calendar date-time`);
  }
  const offset = off ?? 'Z';
  if (offset !== 'Z') {
    const oh = Number(offset.slice(1, 3)); const om = Number(offset.slice(4, 6));
    if (oh > 23 || om > 59) {
      throw new ValidationError(`${field} has an invalid UTC offset`);
    }
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new ValidationError(`${field} is not a valid calendar date-time`);
  }
  return parsed;
}

/** Интервал смены: начало строго раньше конца. Длительность намеренно не ограничивается (нужен отдельный DEC). */
export function parseShiftInterval(startsAt: unknown, endsAt: unknown): ShiftInterval {
  const start = parseInstant(startsAt, 'startsAt');
  const end = parseInstant(endsAt, 'endsAt');
  if (start.getTime() >= end.getTime()) {
    throw new ValidationError('startsAt must be earlier than endsAt');
  }
  const interval = { startsAt: start, endsAt: end };
  assertOnSlotGrid(interval);
  return interval;
}

const HOUR_MS = 3_600_000;

/**
 * Номер слота (1–4), в начале которого стоит момент, или null. Момент обязан быть ровно в
 * 00, 06, 12 или 18 часов UTC без минут, секунд и долей секунды.
 */
export function slotOf(startsAt: Date): ShiftSlot | null {
  const t = startsAt.getTime();
  if (Number.isNaN(t) || t % HOUR_MS !== 0) {
    return null;
  }
  const index = (SHIFT_SLOT_START_HOURS_UTC as readonly number[]).indexOf(startsAt.getUTCHours());
  return index < 0 ? null : ((index + 1) as ShiftSlot);
}

/** Интервал слота суток UTC (`day` в виде YYYY-MM-DD). Несуществующая дата отвергается. */
export function slotInterval(day: string, slot: ShiftSlot): ShiftInterval {
  const base = typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(`${day}T00:00:00Z`) : Number.NaN;
  const startHour = SHIFT_SLOT_START_HOURS_UTC[slot - 1];
  if (Number.isNaN(base) || utcDayOf(new Date(base)) !== day || startHour === undefined) {
    throw new ValidationError('day must be a real calendar date (YYYY-MM-DD) and slot one of 1, 2, 3, 4');
  }
  const start = new Date(base + startHour * HOUR_MS);
  return { startsAt: start, endsAt: new Date(start.getTime() + SHIFT_SLOT_HOURS * HOUR_MS) };
}

/** Интервал обязан совпасть ровно с одним слотом суток UTC; возвращает номер слота. */
export function assertOnSlotGrid(interval: ShiftInterval): ShiftSlot {
  const slot = slotOf(interval.startsAt);
  if (slot === null || interval.endsAt.getTime() - interval.startsAt.getTime() !== SHIFT_SLOT_HOURS * HOUR_MS) {
    throw new ValidationError('shift must occupy one of the four fixed UTC slots (00:00-04:00, 06:00-10:00, 12:00-16:00, 18:00-22:00)', [
      { path: 'startsAt', message: 'start must be exactly 00:00, 06:00, 12:00 or 18:00 UTC and the shift must last 4 hours' },
    ]);
  }
  return slot;
}

/** Основание или причина: непустой текст. */
export function requireText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ValidationError(`${field} must be a non-empty string`);
  }
  return value.trim();
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Идентификатор в формате UUID (иначе БД вернёт сырую ошибку приведения типа). */
export function requireUuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    throw new ValidationError(`${field} must be a UUID`);
  }
  return value;
}

/** Пересекаются ли полуоткрытые интервалы [start, end). Смежные не пересекаются. */
export function intervalsOverlap(a: ShiftInterval, b: ShiftInterval): boolean {
  return a.startsAt.getTime() < b.endsAt.getTime() && b.startsAt.getTime() < a.endsAt.getTime();
}

/** Календарные сутки UTC (YYYY-MM-DD) по моменту. Зеркало функции БД shift_utc_day(). */
export function utcDayOf(instant: Date): string {
  return instant.toISOString().slice(0, 10);
}

export type ShiftConflictReason =
  | 'shift_overlap'
  | 'shift_day_limit'
  | 'shift_not_on_slot_grid'
  | 'shift_immutable'
  | 'shift_cancelled_final'
  | 'shift_history_missing'
  | 'roster_shift_not_planned'
  | 'roster_version_conflict'
  | 'roster_incomplete'
  | 'roster_time_conflict'
  | 'roster_confirmation_invalid'
  | 'work_append_only';

const REASON_PREFIX = /^(shift_[a-z_]+|roster_[a-z_]+|work_append_only):/;

/**
 * Преобразует ошибку БД (триггеры и ограничения миграций 077 и 078) в ConflictError
 * с машинной причиной. Прочие ошибки возвращаются без изменений.
 */
export function mapShiftDbError(error: unknown): unknown {
  const e = error as { code?: string; constraint?: string; message?: string } | null;
  if (!e || typeof e !== 'object') {
    return error;
  }
  if (e.code === '23P01' && e.constraint === 'shifts_no_overlap') {
    return new ConflictError('shift_overlap: the interval overlaps another active shift of this work cell', {
      reason: 'shift_overlap' satisfies ShiftConflictReason,
    });
  }
  if (e.code === '23514' && e.constraint === 'shifts_slot_grid') {
    return new ConflictError('shift_not_on_slot_grid: a shift must occupy one of the four fixed UTC slots', {
      reason: 'shift_not_on_slot_grid' satisfies ShiftConflictReason,
    });
  }
  const m = typeof e.message === 'string' ? REASON_PREFIX.exec(e.message) : null;
  if (m) {
    return new ConflictError(e.message as string, { reason: m[1] });
  }
  return error;
}
