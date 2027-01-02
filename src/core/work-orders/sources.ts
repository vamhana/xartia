// Фаза 4, этап 4 — сверка блоков личного плана с источниками по одной смене.
// Кандидат ID: C.0.44.05.

import type { Run } from '../work-cells/tx.js';

import { sourceReasons, type ReconfirmReason } from './rules.js';

/**
 * Основа: версия наряда из блоков плана. Сравнивается с текущим ростером и задачами участника
 * в последней принятой версии наряда (черновики чужих изменений подтверждения не сбрасывают).
 */
export async function planShiftReasons(run: Run, planId: string, shiftId: string): Promise<ReconfirmReason[]> {
  const row = (await run<{
    basis_roster: string; current_roster: string; cancelled: boolean; basis_tasks: string[]; current_tasks: string[];
  }>(
    `WITH basis AS (
       SELECT v.id, v.work_order_id, v.roster_version_id, p.participant_id
         FROM participant_day_blocks b
         JOIN participant_day_plans p ON p.id = b.day_plan_id
         JOIN work_order_versions v ON v.id = b.work_order_version_id
        WHERE b.day_plan_id = $1 AND b.shift_id = $2 LIMIT 1
     )
     SELECT basis.roster_version_id AS basis_roster,
            (SELECT id FROM roster_versions WHERE shift_id = $2 ORDER BY version DESC LIMIT 1) AS current_roster,
            (SELECT status = 'cancelled' FROM shifts WHERE id = $2) AS cancelled,
            ARRAY(SELECT task_id::text FROM work_order_items i
                   WHERE i.version_id = basis.id AND i.participant_id = basis.participant_id) AS basis_tasks,
            ARRAY(SELECT task_id::text FROM work_order_items i
                   WHERE i.participant_id = basis.participant_id AND i.version_id = (
                     SELECT a.id FROM work_order_versions a
                      WHERE a.work_order_id = basis.work_order_id AND a.status = 'accepted'
                      ORDER BY a.version DESC LIMIT 1)) AS current_tasks
       FROM basis`,
    [planId, shiftId],
  ))[0];
  if (!row) { return []; }
  return sourceReasons({
    basisRosterId: row.basis_roster, currentRosterId: row.current_roster, shiftCancelled: row.cancelled,
    basisTasks: row.basis_tasks, currentTasks: row.current_tasks,
  });
}

/** Все причины для плана по смене: вычисляемые и записанные после последней подготовки. */
export async function openReasons(run: Run, planId: string, shiftId: string): Promise<ReconfirmReason[]> {
  const recorded = await run<{ reason: ReconfirmReason }>(
    `SELECT DISTINCT unnest(r.reasons) AS reason FROM day_plan_reconfirmations r
      WHERE r.day_plan_id = $1 AND r.shift_id = $2 AND r.created_at > coalesce((SELECT s.prepared_at FROM day_plan_shift_preparations s
                        WHERE s.day_plan_id = r.day_plan_id AND s.shift_id = r.shift_id), '-infinity')`,
    [planId, shiftId],
  );
  const current = await planShiftReasons(run, planId, shiftId);
  return [...new Set([...current, ...recorded.map((r) => r.reason)])].sort();
}
