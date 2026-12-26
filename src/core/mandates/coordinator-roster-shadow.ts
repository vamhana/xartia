// Фаза 3, этап 4б — теневая проверка назначения на позицию координатора смены (решение D10).
// Ничего не запрещает: пишет в audit_log, прошло бы назначение при включённом запрете.
// В журнал идут только коды причин, без данных паспорта. Ошибка наблюдения не ломает ростер.
// Кандидат ID: C.0.05.13 (закрепить в реестре на этапе 7 плана Фазы 3).

import { query } from '../../lib/db.js';
import { logger } from '../../lib/logger.js';
import { logAction } from '../audit.js';
import { recordAccess } from '../passport/visibility.js';
import type { UUID } from '../types.js';

import { coordinatorEligibilityGate } from './coordinator-eligibility.js';
import { parseCoordinatorMandateScope } from './coordinator-mandate-scope.js';

export interface RosterCoordinatorObservation {
  actorId: UUID;
  participantId: UUID;
  shiftId: UUID;
  rosterVersionId: UUID;
}

export async function observeRosterCoordinator(o: RosterCoordinatorObservation): Promise<void> {
  try {
    // Мандат участника, область которого включает ячейку смены; срок должен покрывать всю смену.
    const mandate = (await query<{ id: string; scope: unknown; covers: boolean }>(
      `SELECT m.id, m.scope, (m.valid_from <= s.starts_at AND m.expires_at >= s.ends_at) AS covers
         FROM shifts s
         JOIN mandates m ON m.holder_id = $2 AND m.function = 'COORDINATOR' AND m.status = 'active'
          AND m.expires_at > now() AND m.scope -> 'cells' -> 'workCellIds' ? s.work_cell_id::text
        WHERE s.id = $1
        LIMIT 1`,
      [o.shiftId, o.participantId],
    ))[0];

    let status: string | null = null;
    let reasons: string[] = ['no_active_coordinator_mandate'];
    if (mandate) {
      const decision = await coordinatorEligibilityGate.evaluate({
        participantId: o.participantId, scope: parseCoordinatorMandateScope(mandate.scope), at: new Date(),
      });
      await recordAccess(o.participantId, o.actorId, 'task', 'coordinator_eligibility');
      status = decision.status;
      reasons = decision.reasons.map((r) => r.code);
      if (!mandate.covers) { reasons.unshift('shift_outside_mandate_term'); }
    }

    await logAction({
      actorId: o.actorId, actorType: 'participant',
      action: 'rosters.coordinator.shadow_check', entityType: 'roster_version', entityId: o.rosterVersionId,
      newValue: {
        shift_id: o.shiftId, participant_id: o.participantId, mandate_id: mandate?.id ?? null,
        would_allow: mandate !== undefined && mandate.covers && status === 'eligible', status, reasons,
      },
    });
  } catch (e) {
    logger.warn({ err: e, shiftId: o.shiftId }, 'coordinator roster shadow check failed');
  }
}
