// Фаза 3, этап 5 — действующий мандат участника для позиции координатора конкретной смены.
// Кандидат ID: C.0.05.15 (закрепить в реестре на этапе 7 плана Фазы 3).

import type { UUID } from '../types.js';
import type { Run } from '../work-cells/tx.js';

export interface RosterMandate {
  id: UUID;
  scope: unknown;
  /** Срок мандата покрывает всю смену. */
  covers: boolean;
}

/** Активный мандат, область которого включает ячейку смены; покрывающий смену предпочтительнее. */
export async function findRosterMandate(run: Run, participantId: UUID, shiftId: UUID): Promise<RosterMandate | null> {
  const rows = await run<{ id: string; scope: unknown; covers: boolean }>(
    `SELECT m.id, m.scope, (m.valid_from <= s.starts_at AND m.expires_at >= s.ends_at) AS covers
       FROM shifts s
       JOIN mandates m ON m.holder_id = $2 AND m.function = 'COORDINATOR' AND m.status = 'active'
        AND m.expires_at > now() AND m.scope -> 'cells' -> 'workCellIds' ? s.work_cell_id::text
      WHERE s.id = $1
      ORDER BY covers DESC, m.expires_at DESC
      LIMIT 1`,
    [shiftId, participantId],
  );
  return rows[0] ?? null;
}
