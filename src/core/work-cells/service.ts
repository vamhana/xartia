// Кандидат ID: C.0.04.17 (закрепить в реестре на этапе 7 плана фазы 2).
//
// Сервис рабочих ячеек и смен (Фаза 2, этап 2; миграция 077).
//
// Рабочая ячейка создаётся под задачу и живёт рядом с прежними `cells`
// (они не затрагиваются). Смена это абсолютный интервал [start, end); состав
// смены (слоты, ростер) появится на этапе 3.
//
// Гарантии (на уровне БД, а не только здесь): смены одной ячейки не
// пересекаются; не более 4 неотменённых смен за сутки UTC (защита от гонок:
// advisory-блокировка в триггере); смена не удаляется, отменённая окончательна;
// каждое создание, перенос и отмена сопровождается событием истории в той же
// транзакции (отложенный триггер). Повторный перенос на тот же интервал и
// повторная отмена не создают новых событий.
//
// ВАЖНО: сервис НЕ проверяет права доступа. У него пока нет точки входа (API
// появится позже); будущий потребитель обязан проверять права актёра до вызова
// (в Фазе 3 появятся мандаты) и вести журнал доступа по правилам проекта.
// Автор и основание записываются как факты, не как проверка права.
//
// Все функции принимают необязательный ctx.client: тогда они работают внутри
// уже открытой транзакции вызывающего (смоуки откатывают её); иначе каждая
// операция выполняется в собственной транзакции.

import type { PoolClient, QueryResultRow } from 'pg';

import { query, transaction } from '../../lib/db.js';
import { ConflictError, NotFoundError } from '../errors.js';

import {
  mapShiftDbError,
  parseInstant,
  parseShiftInterval,
  requireText,
  requireUuid,
} from './shift-rules.js';

export interface WorkCellCtx {
  client?: PoolClient;
}

export interface WorkCell {
  id: string;
  taskId: string;
  directionId: string;
  status: 'active' | 'closed';
  createdBy: string;
  createdAt: string;
}

export type ShiftStatus = 'planned' | 'cancelled';

export interface Shift {
  id: string;
  workCellId: string;
  startsAt: string;
  endsAt: string;
  status: ShiftStatus;
  basis: string;
  createdBy: string;
  createdAt: string;
}

export type ShiftEventType = 'created' | 'rescheduled' | 'cancelled';

export interface ShiftEvent {
  id: string;
  seq: number;
  shiftId: string;
  eventType: ShiftEventType;
  actorId: string;
  reason: string;
  oldStartsAt: string | null;
  oldEndsAt: string | null;
  newStartsAt: string | null;
  newEndsAt: string | null;
  createdAt: string;
}

interface WorkCellRow extends QueryResultRow {
  id: string; task_id: string; direction_id: string; status: 'active' | 'closed';
  created_by: string; created_at: Date;
}
interface ShiftRow extends QueryResultRow {
  id: string; work_cell_id: string; starts_at: Date; ends_at: Date; status: ShiftStatus;
  basis: string; created_by: string; created_at: Date;
}
interface ShiftEventRow extends QueryResultRow {
  id: string; seq: string; shift_id: string; event_type: ShiftEventType; actor_id: string;
  reason: string; old_starts_at: Date | null; old_ends_at: Date | null;
  new_starts_at: Date | null; new_ends_at: Date | null; created_at: Date;
}

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

function toWorkCell(r: WorkCellRow): WorkCell {
  return {
    id: r.id, taskId: r.task_id, directionId: r.direction_id, status: r.status,
    createdBy: r.created_by, createdAt: r.created_at.toISOString(),
  };
}

function toShift(r: ShiftRow): Shift {
  return {
    id: r.id, workCellId: r.work_cell_id, startsAt: r.starts_at.toISOString(),
    endsAt: r.ends_at.toISOString(), status: r.status, basis: r.basis,
    createdBy: r.created_by, createdAt: r.created_at.toISOString(),
  };
}

function toEvent(r: ShiftEventRow): ShiftEvent {
  return {
    id: r.id, seq: Number(r.seq), shiftId: r.shift_id, eventType: r.event_type,
    actorId: r.actor_id, reason: r.reason,
    oldStartsAt: iso(r.old_starts_at), oldEndsAt: iso(r.old_ends_at),
    newStartsAt: iso(r.new_starts_at), newEndsAt: iso(r.new_ends_at),
    createdAt: r.created_at.toISOString(),
  };
}

type Run = <T extends QueryResultRow>(sql: string, params?: unknown[]) => Promise<T[]>;

function runner(client?: PoolClient): Run {
  if (client) {
    return async <T extends QueryResultRow>(sql: string, params: unknown[] = []): Promise<T[]> =>
      (await client.query<T>(sql, params)).rows;
  }
  return async <T extends QueryResultRow>(sql: string, params: unknown[] = []): Promise<T[]> =>
    query<T>(sql, params);
}

/** Выполняет операцию в транзакции вызывающего (ctx.client) либо в своей. Ошибки БД переводятся в ConflictError. */
async function inTransaction<T>(ctx: WorkCellCtx | undefined, fn: (run: Run) => Promise<T>): Promise<T> {
  try {
    if (ctx?.client) {
      return await fn(runner(ctx.client));
    }
    return await transaction(async (client) => fn(runner(client)));
  } catch (e) {
    throw mapShiftDbError(e);
  }
}

async function requireParticipant(run: Run, id: string, field: string): Promise<void> {
  const rows = await run<{ id: string }>(
    'SELECT id FROM participants WHERE id = $1 AND deleted_at IS NULL', [id],
  );
  if (rows.length === 0) {
    throw new NotFoundError(`Participant (${field})`, id);
  }
}

// ─────────────────────────────────────────────────────────────────────
// Рабочая ячейка
// ─────────────────────────────────────────────────────────────────────

export async function createWorkCell(
  actorId: string,
  input: { taskId: string },
  ctx?: WorkCellCtx,
): Promise<WorkCell> {
  const actor = requireUuid(actorId, 'actorId');
  const taskId = requireUuid(input?.taskId, 'taskId');
  return inTransaction(ctx, async (run) => {
    await requireParticipant(run, actor, 'actor');
    const task = await run<{ direction_id: string }>('SELECT direction_id FROM tasks WHERE id = $1', [taskId]);
    if (task.length === 0) {
      throw new NotFoundError('Task', taskId);
    }
    const rows = await run<WorkCellRow>(
      `INSERT INTO work_cells (task_id, direction_id, created_by)
       VALUES ($1, $2, $3) RETURNING *`,
      [taskId, task[0]?.direction_id, actor],
    );
    return toWorkCell(rows[0] as WorkCellRow);
  });
}

export async function getWorkCell(workCellId: string, ctx?: WorkCellCtx): Promise<WorkCell> {
  const id = requireUuid(workCellId, 'workCellId');
  const rows = await runner(ctx?.client)<WorkCellRow>('SELECT * FROM work_cells WHERE id = $1', [id]);
  if (rows.length === 0) {
    throw new NotFoundError('Work cell', id);
  }
  return toWorkCell(rows[0] as WorkCellRow);
}

// ─────────────────────────────────────────────────────────────────────
// Смены
// ─────────────────────────────────────────────────────────────────────

export interface CreateShiftInput {
  workCellId: string;
  startsAt: unknown;
  endsAt: unknown;
  /** Основание создания смены (обязательно, хранится в смене и в событии «created»). */
  basis: string;
}

export async function createShift(actorId: string, input: CreateShiftInput, ctx?: WorkCellCtx): Promise<Shift> {
  const actor = requireUuid(actorId, 'actorId');
  const workCellId = requireUuid(input?.workCellId, 'workCellId');
  const { startsAt, endsAt } = parseShiftInterval(input?.startsAt, input?.endsAt);
  const basis = requireText(input?.basis, 'basis');
  return inTransaction(ctx, async (run) => {
    await requireParticipant(run, actor, 'actor');
    const cell = await run<{ status: string }>('SELECT status FROM work_cells WHERE id = $1', [workCellId]);
    if (cell.length === 0) {
      throw new NotFoundError('Work cell', workCellId);
    }
    if (cell[0]?.status !== 'active') {
      throw new ConflictError('work_cell_closed: shifts cannot be added to a closed work cell', {
        reason: 'work_cell_closed',
      });
    }
    const rows = await run<ShiftRow>(
      `INSERT INTO shifts (work_cell_id, starts_at, ends_at, basis, created_by)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [workCellId, startsAt, endsAt, basis, actor],
    );
    const shift = rows[0] as ShiftRow;
    await run(
      `INSERT INTO shift_events (shift_id, event_type, actor_id, reason, new_starts_at, new_ends_at)
       VALUES ($1, 'created', $2, $3, $4, $5)`,
      [shift.id, actor, basis, startsAt, endsAt],
    );
    return toShift(shift);
  });
}

async function lockShift(run: Run, shiftId: string): Promise<ShiftRow> {
  const rows = await run<ShiftRow>('SELECT * FROM shifts WHERE id = $1 FOR UPDATE', [shiftId]);
  if (rows.length === 0) {
    throw new NotFoundError('Shift', shiftId);
  }
  return rows[0] as ShiftRow;
}

export interface RescheduleShiftInput {
  startsAt: unknown;
  endsAt: unknown;
  /** Причина переноса (обязательна, хранится в событии истории). */
  reason: string;
}

/**
 * Переносит смену. Тот же интервал: ничего не меняется и событие не создаётся
 * (повторный запрос безопасен). Отменённую смену перенести нельзя.
 */
export async function rescheduleShift(
  actorId: string,
  shiftId: string,
  input: RescheduleShiftInput,
  ctx?: WorkCellCtx,
): Promise<Shift> {
  const actor = requireUuid(actorId, 'actorId');
  const id = requireUuid(shiftId, 'shiftId');
  const { startsAt, endsAt } = parseShiftInterval(input?.startsAt, input?.endsAt);
  const reason = requireText(input?.reason, 'reason');
  return inTransaction(ctx, async (run) => {
    await requireParticipant(run, actor, 'actor');
    const current = await lockShift(run, id);
    if (current.status === 'cancelled') {
      throw new ConflictError('shift_cancelled_final: a cancelled shift cannot be rescheduled', {
        reason: 'shift_cancelled_final',
      });
    }
    if (current.starts_at.getTime() === startsAt.getTime() && current.ends_at.getTime() === endsAt.getTime()) {
      return toShift(current);
    }
    const rows = await run<ShiftRow>(
      'UPDATE shifts SET starts_at = $2, ends_at = $3 WHERE id = $1 RETURNING *',
      [id, startsAt, endsAt],
    );
    await run(
      `INSERT INTO shift_events
         (shift_id, event_type, actor_id, reason, old_starts_at, old_ends_at, new_starts_at, new_ends_at)
       VALUES ($1, 'rescheduled', $2, $3, $4, $5, $6, $7)`,
      [id, actor, reason, current.starts_at, current.ends_at, startsAt, endsAt],
    );
    return toShift(rows[0] as ShiftRow);
  });
}

/** Отменяет смену. Повторная отмена возвращает уже отменённую смену без нового события. */
export async function cancelShift(
  actorId: string,
  shiftId: string,
  reason: string,
  ctx?: WorkCellCtx,
): Promise<Shift> {
  const actor = requireUuid(actorId, 'actorId');
  const id = requireUuid(shiftId, 'shiftId');
  const why = requireText(reason, 'reason');
  return inTransaction(ctx, async (run) => {
    await requireParticipant(run, actor, 'actor');
    const current = await lockShift(run, id);
    if (current.status === 'cancelled') {
      return toShift(current);
    }
    const rows = await run<ShiftRow>(
      "UPDATE shifts SET status = 'cancelled' WHERE id = $1 RETURNING *", [id],
    );
    await run(
      `INSERT INTO shift_events (shift_id, event_type, actor_id, reason, old_starts_at, old_ends_at)
       VALUES ($1, 'cancelled', $2, $3, $4, $5)`,
      [id, actor, why, current.starts_at, current.ends_at],
    );
    return toShift(rows[0] as ShiftRow);
  });
}

export async function getShift(shiftId: string, ctx?: WorkCellCtx): Promise<Shift> {
  const id = requireUuid(shiftId, 'shiftId');
  const rows = await runner(ctx?.client)<ShiftRow>('SELECT * FROM shifts WHERE id = $1', [id]);
  if (rows.length === 0) {
    throw new NotFoundError('Shift', id);
  }
  return toShift(rows[0] as ShiftRow);
}

export interface ListShiftsOptions {
  /** Показывать смены, пересекающие окно [from, to). Любая граница необязательна. */
  from?: unknown;
  to?: unknown;
  includeCancelled?: boolean;
}

export async function listShifts(
  workCellId: string,
  options: ListShiftsOptions = {},
  ctx?: WorkCellCtx,
): Promise<Shift[]> {
  const id = requireUuid(workCellId, 'workCellId');
  const from = options.from === undefined ? null : parseInstant(options.from, 'from');
  const to = options.to === undefined ? null : parseInstant(options.to, 'to');
  const rows = await runner(ctx?.client)<ShiftRow>(
    `SELECT * FROM shifts
      WHERE work_cell_id = $1
        AND ($2::timestamptz IS NULL OR ends_at > $2)
        AND ($3::timestamptz IS NULL OR starts_at < $3)
        AND ($4::boolean OR status <> 'cancelled')
      ORDER BY starts_at, id`,
    [id, from, to, options.includeCancelled === true],
  );
  return rows.map(toShift);
}

/** Полная история смены от первого события к последнему. */
export async function getShiftHistory(shiftId: string, ctx?: WorkCellCtx): Promise<ShiftEvent[]> {
  const id = requireUuid(shiftId, 'shiftId');
  const rows = await runner(ctx?.client)<ShiftEventRow>(
    'SELECT * FROM shift_events WHERE shift_id = $1 ORDER BY seq', [id],
  );
  return rows.map(toEvent);
}
