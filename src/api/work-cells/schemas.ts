// Фаза 2, этап 6′-а — zod-схемы входа API рабочих ячеек. Время только с явным смещением (Z или ±hh:mm):
// «наивное» время отвергается (решение этапа 2: смена это абсолютный интервал).

import { z } from 'zod';

import { uuidSchema } from '../../lib/validators.js';

const instant = z.string().datetime({ offset: true });
const text = z.string().trim().min(1).max(2000);
const bool = z.enum(['true', 'false']);

export const idParams = z.object({ id: uuidSchema });
export const versionParams = z.object({ id: uuidSchema, n: z.coerce.number().int().min(1) });

export const windowQuery = z.object({
  from: instant.optional(),
  to: instant.optional(),
  include_cancelled: bool.optional(),
});
export const taskQuery = z.object({ task_id: uuidSchema });
export const atQuery = z.object({ at: instant });

export const createWorkCellBody = z.object({ task_id: uuidSchema }).strict();
export const createShiftBody = z.object({ starts_at: instant, ends_at: instant, basis: text }).strict();
export const rescheduleShiftBody = z.object({ starts_at: instant, ends_at: instant, reason: text }).strict();
export const cancelShiftBody = z.object({ reason: text }).strict();

export const rosterChangeBody = z.object({
  expected_version: z.number().int().min(1),
  reason: text,
  changes: z.array(z.object({
    position: z.enum(['coordinator', 'worker_1', 'worker_2', 'worker_3', 'worker_4', 'worker_5']),
    participant_id: uuidSchema.nullable(),
    vacancy_reason: text.optional(),
  }).strict()).min(1).max(6),
}).strict();
