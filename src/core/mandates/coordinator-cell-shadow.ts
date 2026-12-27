// Фаза 3, этап 6а — теневое сравнение метки role_in_cell с мандатом Coordinator (§3.8). Ничего не
// разрешает и не запрещает: пишет только расхождения. Ошибка наблюдения не влияет на решение.
// Кандидат ID: C.0.05.18 (закрепить в реестре на этапе 7 плана Фазы 3).

import { query } from '../../lib/db.js';
import { logger } from '../../lib/logger.js';
import { logAction } from '../audit.js';
import type { UUID } from '../types.js';

export async function observeCellCoordinator(cellId: UUID, participantId: UUID, legacy: boolean): Promise<void> {
  try {
    const rows = await query(
      `SELECT 1 FROM mandates
        WHERE holder_id = $1 AND function = 'COORDINATOR' AND status = 'active'
          AND valid_from <= now() AND expires_at > now()
          AND scope -> 'cells' -> 'legacyCellIds' ? $2::text
        LIMIT 1`,
      [participantId, cellId],
    );
    const mandate = rows.length > 0;
    if (mandate === legacy) { return; }
    await logAction({
      actorId: participantId, actorType: 'participant',
      action: 'cells.coordinator.shadow_mismatch', entityType: 'cell', entityId: cellId,
      newValue: { legacy, mandate },
    });
  } catch (e) {
    logger.warn({ err: e, cellId }, 'cell coordinator shadow check failed');
  }
}
