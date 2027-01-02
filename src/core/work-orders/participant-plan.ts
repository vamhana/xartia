// Фаза 4, этап 3 — координатор готовит участнику производственные блоки личного плана по принятому
// наряду смены. Остальные блоки плана не трогаются. Подтверждает только сам участник (confirmDayPlan).
// Кандидат ID: C.0.44.04.

import { newUUID } from '../../lib/id.js';
import { logAction } from '../audit.js';
import { ConflictError, ValidationError } from '../errors.js';
import { hasAnyVersion, writeVersion, type TxClient } from '../learning/participant-day-plan.js';
import type { UUID } from '../types.js';
import { requireUuid } from '../work-cells/shift-rules.js';

import { workOrderState } from './rules.js';
import { latest, open, shadow, tx } from './service.js';

export interface PreparePlanInput {
  shiftId: UUID;
  participantId: UUID;
  /** Применяются только к новому плану: у существующего их задаёт участник. */
  timezone: string;
  availableMinutes: number;
  blocks: Array<{ taskId: UUID; plannedMinutes: number }>;
}

export interface PreparedPlan { planId: UUID; date: string; version: number }

export async function prepareParticipantPlan(input: PreparePlanInput, actorId: UUID): Promise<PreparedPlan> {
  const shiftId = requireUuid(input.shiftId, 'shiftId');
  const participantId = requireUuid(input.participantId, 'participantId');
  if (!Number.isInteger(input.availableMinutes) || input.availableMinutes < 1 || input.availableMinutes > 1440) {
    throw new ValidationError('availableMinutes: целое от 1 до 1440');
  }
  const tasks = input.blocks.map((b) => requireUuid(b.taskId, 'blocks.taskId'));
  if (tasks.length === 0 || new Set(tasks).size !== tasks.length
    || input.blocks.some((b) => !Number.isInteger(b.plannedMinutes) || b.plannedMinutes <= 0)) {
    throw new ValidationError('blocks: разные задачи с положительным числом минут');
  }

  const done = await tx(async (run, client) => {
    const ctx = await open(run, client, shiftId, actorId);
    const order = await latest(run, shiftId);
    if (!order || workOrderState(order.status, order.roster_version_id, ctx.roster.id) !== 'accepted') {
      throw new ConflictError('План готовится по принятому и актуальному наряду смены', { reason: 'work_order_not_accepted' });
    }
    const mine = await run<{ task_id: string }>(
      'SELECT task_id FROM work_order_items WHERE version_id = $1 AND participant_id = $2', [order.id, participantId],
    );
    if (tasks.some((t) => !mine.some((m) => m.task_id === t))) {
      throw new ConflictError('Задача не назначена этому участнику в наряде', { reason: 'task_not_assigned' });
    }
    if ((await run('SELECT 1 FROM pg_timezone_names WHERE name = $1', [input.timezone])).length === 0) {
      throw new ValidationError('timezone: нужен идентификатор IANA');
    }
    // Локальная дата участника берётся из начала смены в часовом поясе его плана.
    const known = (await run<{ timezone: string }>(
      `SELECT p.timezone FROM participant_day_plans p, shifts s
        WHERE s.id = $2 AND p.participant_id = $1 AND p.date = (s.starts_at AT TIME ZONE p.timezone)::date
        ORDER BY p.date LIMIT 1`,
      [participantId, shiftId],
    ))[0];
    const date = (await run<{ d: string }>(
      'SELECT (starts_at AT TIME ZONE $2)::date::text AS d FROM shifts WHERE id = $1',
      [shiftId, known?.timezone ?? input.timezone],
    ))[0]?.d as string;

    await run(
      `INSERT INTO participant_day_plans (id, participant_id, date, timezone, available_minutes, status, version)
       VALUES ($1, $2, $3::date, $4, $5, 'draft', 1) ON CONFLICT (participant_id, date) DO NOTHING`,
      [newUUID(), participantId, date, input.timezone, input.availableMinutes],
    );
    const plan = (await run<{ id: string; status: string; available_minutes: number }>(
      `SELECT id, status, available_minutes FROM participant_day_plans
        WHERE participant_id = $1 AND date = $2::date FOR UPDATE`,
      [participantId, date],
    ))[0] as { id: string; status: string; available_minutes: number };
    if (plan.status === 'closed') { throw new ConflictError('План закрыт', { reason: 'day_plan_closed' }); }
    const txc = client as unknown as TxClient;
    if (!(await hasAnyVersion(txc, plan.id))) {
      await writeVersion(txc, plan.id, 'Исходное состояние', actorId);
    }
    // Заменяются блоки этой смены и непривязанные блоки тех же задач, чтобы время не считалось дважды.
    await run(
      `DELETE FROM participant_day_blocks
        WHERE day_plan_id = $1 AND (shift_id = $2 OR (shift_id IS NULL AND kind = 'production' AND task_id = ANY($3)))`,
      [plan.id, shiftId, tasks],
    );
    const kept = (await run<{ total: number; position: number; same: number }>(
      `SELECT coalesce(sum(planned_minutes), 0)::int AS total, coalesce(max(position), -1)::int AS position,
              count(*) FILTER (WHERE kind = 'production' AND task_id = ANY($2))::int AS same
         FROM participant_day_blocks WHERE day_plan_id = $1`,
      [plan.id, tasks],
    ))[0] as { total: number; position: number; same: number };
    if (kept.same > 0) {
      throw new ConflictError('Задача уже запланирована на этот день из другой смены', { reason: 'task_already_planned' });
    }
    const total = kept.total + input.blocks.reduce((n, b) => n + b.plannedMinutes, 0);
    if (total > plan.available_minutes) {
      throw new ConflictError('План превышает доступное время участника', {
        reason: 'day_plan_over_available', total, availableMinutes: plan.available_minutes,
      });
    }
    for (const [n, b] of input.blocks.entries()) {
      await run(
        `INSERT INTO participant_day_blocks
           (id, day_plan_id, kind, task_id, planned_minutes, position, shift_id, work_order_version_id)
         VALUES ($1, $2, 'production', $3, $4, $5, $6, $7)`,
        [newUUID(), plan.id, b.taskId, b.plannedMinutes, kept.position + 1 + n, shiftId, order.id],
      );
    }
    await run(
      `UPDATE participant_day_plans SET status = 'draft', prepared_by = $2, prepared_at = clock_timestamp(), updated_at = now() WHERE id = $1`,
      [plan.id, actorId],
    );
    // Снимает пометки только по этой смене.
    await run(
      `INSERT INTO day_plan_shift_preparations (day_plan_id, shift_id, prepared_by) VALUES ($1, $2, $3)
       ON CONFLICT (day_plan_id, shift_id) DO UPDATE SET prepared_at = clock_timestamp(), prepared_by = EXCLUDED.prepared_by`,
      [plan.id, shiftId, actorId],
    );
    const version = await writeVersion(txc, plan.id, 'Подготовлено по наряду смены', actorId);
    const note = await shadow(run, ctx, shiftId, actorId, 'prepare_plan', order.id);
    return { result: { planId: plan.id, date, version }, note };
  });
  await done.note();
  await logAction({
    actorId, actorType: 'participant', action: 'day_plan.prepare', entityType: 'day_plan',
    entityId: done.result.planId, newValue: { participant_id: participantId, shift_id: shiftId, version: done.result.version },
  });
  return done.result;
}
