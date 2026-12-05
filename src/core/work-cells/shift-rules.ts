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
// НАЧАЛА смены. Это явное допущение, ожидающее подтверждения владельца; в БД
// оно сосредоточено в функции shift_utc_day(). TS-константа и функция ниже
// обязаны с ней совпадать (проверяется тестом).

import { ConflictError, ValidationError } from '../errors.js';

/** Не более стольких неотменённых смен одной ячейки за сутки UTC. Зеркало триггера БД. */
export const MAX_SHIFTS_PER_UTC_DAY = 4;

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
  return { startsAt: start, endsAt: end };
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
  const m = typeof e.message === 'string' ? REASON_PREFIX.exec(e.message) : null;
  if (m) {
    return new ConflictError(e.message as string, { reason: m[1] });
  }
  return error;
}
