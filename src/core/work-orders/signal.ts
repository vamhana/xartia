// Фаза 4, этап 4 — сигнал участника о противоречии в своём плане (§5.7). Использует общий сервис
// сигналов и хранит точную ссылку на версию плана. План не меняет и полномочий не снимает.
// Кандидат ID: C.0.44.07.

import { query } from '../../lib/db.js';
import { NotFoundError, ValidationError } from '../errors.js';
import { createSignalService } from '../signals/service.js';
import type { UUID, Priority } from '../types.js';
import { requireText, requireUuid } from '../work-cells/shift-rules.js';

export interface DayPlanSignalInput {
  date: string;
  shiftId?: UUID;
  description: string;
  justification: string;
  priority: Priority;
}

/** participantId берётся из сессии: сигнал отправляют только по собственному плану. */
export async function raiseDayPlanSignal(input: DayPlanSignalInput, participantId: UUID): Promise<{ signalId: UUID }> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) { throw new ValidationError('date: формат YYYY-MM-DD'); }
  const shiftId = input.shiftId ? requireUuid(input.shiftId, 'shiftId') : null;
  const description = requireText(input.description, 'description');
  const justification = requireText(input.justification, 'justification');
  const plan = (await query<{ id: string; version: number; work_order_version_id: string | null; direction_id: string | null }>(
    `SELECT p.id, p.version, b.work_order_version_id, c.direction_id
       FROM participant_day_plans p
       LEFT JOIN participant_day_blocks b ON b.day_plan_id = p.id AND b.shift_id = $3
       LEFT JOIN shifts s ON s.id = b.shift_id
       LEFT JOIN work_cells c ON c.id = s.work_cell_id
      WHERE p.participant_id = $1 AND p.date = $2::date LIMIT 1`,
    [participantId, input.date, shiftId],
  ))[0];
  if (!plan) { throw new NotFoundError('План дня на дату', input.date); }
  if (shiftId && !plan.work_order_version_id) { throw new NotFoundError('Блок плана по смене', shiftId); }

  const signal = await createSignalService({
    type: 'problem', description, justification, priority: input.priority,
    ...(plan.direction_id ? { leadDirectionId: plan.direction_id as UUID, directions: [plan.direction_id as UUID] } : {}),
  }, participantId);
  await query(
    `INSERT INTO day_plan_signals (signal_id, day_plan_id, plan_version, participant_id, shift_id, work_order_version_id)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [signal.id, plan.id, plan.version, participantId, shiftId, plan.work_order_version_id],
  );
  return { signalId: signal.id };
}
