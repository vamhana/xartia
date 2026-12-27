// Фаза 3, этап 4б — теневая проверка назначения на позицию координатора смены (решение D10).
// Ничего не запрещает: пишет в audit_log, прошло бы назначение при включённом запрете.
// В журнал идут только коды причин, без данных паспорта. Ошибка наблюдения не ломает ростер.
// Кандидат ID: C.0.05.13 (закрепить в реестре на этапе 7 плана Фазы 3).

import { logger } from '../../lib/logger.js';
import { logAction } from '../audit.js';
import { recordAccess } from '../passport/visibility.js';
import type { UUID } from '../types.js';
import { runner } from '../work-cells/tx.js';

import { coordinatorEligibilityGate } from './coordinator-eligibility.js';
import { parseCoordinatorMandateScope } from './coordinator-mandate-scope.js';
import { findRosterMandate } from './roster-mandate.js';

export interface RosterCoordinatorObservation {
  actorId: UUID;
  participantId: UUID;
  shiftId: UUID;
  rosterVersionId: UUID;
}

export async function observeRosterCoordinator(o: RosterCoordinatorObservation): Promise<void> {
  try {
    const mandate = await findRosterMandate(runner(), o.participantId, o.shiftId);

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
        would_allow: mandate !== null && mandate.covers && status === 'eligible', status, reasons,
      },
    });
  } catch (e) {
    logger.warn({ err: e, shiftId: o.shiftId }, 'coordinator roster shadow check failed');
  }
}
