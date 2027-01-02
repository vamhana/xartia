// Фаза 4, этап 4 — после изменения источников помечает затронутые личные планы. Выполняется в той же
// транзакции, что и изменение, под блокировкой ростера смены. Закрытые планы не трогаются.
// Кандидат ID: C.0.44.06.

import { writeVersion, type TxClient } from '../learning/participant-day-plan.js';
import type { UUID } from '../types.js';
import type { Run } from '../work-cells/tx.js';

import type { ReconfirmReason } from './rules.js';
import { planShiftReasons } from './sources.js';

export async function reconcileShiftPlans(
  run: Run, shiftId: string, actorId: string, cause?: ReconfirmReason,
): Promise<void> {
  await run("SELECT pg_advisory_xact_lock(hashtextextended('roster_shift:' || $1::uuid::text, 0))", [shiftId]);
  const plans = await run<{ id: string; status: string; version: number }>(
    `SELECT p.id, p.status, p.version FROM participant_day_plans p
      WHERE p.status <> 'closed'
        AND EXISTS (SELECT 1 FROM participant_day_blocks b WHERE b.day_plan_id = p.id AND b.shift_id = $1)
      ORDER BY p.id FOR UPDATE`,
    [shiftId],
  );
  const client = {
    query: async (sql: string, params?: unknown[]) => ({ rows: await run(sql, params), rowCount: null }),
  } as unknown as TxClient;
  for (const plan of plans) {
    const computed = await planShiftReasons(run, plan.id, shiftId);
    const reasons = [...new Set([...computed, ...(cause ? [cause] : [])])].sort();
    if (reasons.length === 0) { continue; }
    // Уже записанное и не снятое новой подготовкой не повторяется, кроме явного события (cause).
    const recorded = (await run(
      `SELECT 1 FROM day_plan_reconfirmations r
        WHERE r.day_plan_id = $1 AND r.shift_id = $2 AND r.reasons @> $3
          AND r.created_at > coalesce((SELECT s.prepared_at FROM day_plan_shift_preparations s
                        WHERE s.day_plan_id = r.day_plan_id AND s.shift_id = r.shift_id), '-infinity')`,
      [plan.id, shiftId, reasons],
    )).length > 0;
    if (recorded && !cause) { continue; }
    await run(
      `INSERT INTO day_plan_reconfirmations (day_plan_id, shift_id, reasons, plan_version, caused_by)
       VALUES ($1, $2, $3, $4, $5)`,
      [plan.id, shiftId, reasons, plan.version, actorId],
    );
    if (plan.status === 'confirmed') {
      await run(`UPDATE participant_day_plans SET status = 'draft', updated_at = now() WHERE id = $1`, [plan.id]);
      await writeVersion(client, plan.id as UUID, `Нужно подтвердить заново: ${reasons.join(', ')}`, actorId as UUID);
    }
  }
}
