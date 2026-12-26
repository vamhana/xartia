// Фаза 3 — недельный мандат Coordinator: предложение, принятие, отказ (phase-3-domain-decisions.md §3.3, §3.4).
// Мандат не выдаётся общим путём (createMandateService отказывает): только предложением выдающего и явным
// принятием участником. Активным мандат становится в момент принятия и действует ровно 168 часов от него.
// Пригодность проверяет gate, который подаётся как зависимость; боевое значение по умолчанию
// coordinatorEligibilityGate (этап 4б). Права выдающего проверяет слой API, не это ядро.
// Просроченное предложение закрывает processExpired (service.ts) событием lapsed.
// Кандидат ID: C.0.05.06 (закрепить в реестре на этапе 7 плана Фазы 3).

import { transaction } from '../../lib/db.js';
import { newUUID } from '../../lib/id.js';
import { invalidateCache as invalidateRbacCache } from '../../security/rbac.js';
import { logAction } from '../audit.js';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../errors.js';
import { recordAccess } from '../passport/visibility.js';
import { invalidateRightsMatrixCache } from '../rights.js';
import type { UUID } from '../types.js';
import { parseInstant } from '../work-cells/shift-rules.js';

import {
  type CoordinatorEligibilityGate,
  type EligibilityDecision,
} from './coordinator-eligibility-contract.js';
import { coordinatorEligibilityGate } from './coordinator-eligibility.js';
import { COORDINATOR_TERM_HOURS } from './coordinator-mandate-rules.js';
import { parseCoordinatorMandateScope, type CoordinatorMandateScope } from './coordinator-mandate-scope.js';
import type { Mandate } from './entity.js';
import { assertCanHold, lockMandateHolder, recordMandateEvent } from './lifecycle.js';
import { getById } from './service.js';

const FUNCTION = 'COORDINATOR';

export { COORDINATOR_TERM_HOURS, coordinatorTermEnd } from './coordinator-mandate-rules.js';

export interface CoordinatorMandateDeps {
  gate: CoordinatorEligibilityGate;
}

const DEFAULT_DEPS: CoordinatorMandateDeps = { gate: coordinatorEligibilityGate };

interface OfferRow {
  id: string;
  holder_id: string;
  status: string;
  function: string;
  offer_expires_at: Date | null;
  scope: unknown;
}

function notEligible(decision: EligibilityDecision): ConflictError {
  return new ConflictError('Участник не допущен к мандату Coordinator', {
    reason: 'coordinator_not_eligible',
    eligibility: { status: decision.status, reasons: decision.reasons },
  });
}

/** Предложение мандата Coordinator. Мандат остаётся `proposed` и прав не даёт, пока участник его не примет. */
export async function proposeCoordinatorMandate(
  input: { holderId: UUID; scope: unknown; offerExpiresAt: unknown },
  requesterId: UUID,
  deps: CoordinatorMandateDeps = DEFAULT_DEPS,
): Promise<Mandate> {
  const scope = parseCoordinatorMandateScope(input.scope);
  const offerExpiresAt = parseInstant(input.offerExpiresAt, 'offerExpiresAt');
  if (offerExpiresAt.getTime() <= Date.now()) {
    throw new ValidationError('offerExpiresAt должен быть в будущем');
  }
  const id = newUUID();

  try {
    await transaction(async (client) => {
      await lockMandateHolder(client, input.holderId);
      const holder = (await client.query('SELECT 1 FROM participants WHERE id = $1 AND deleted_at IS NULL', [input.holderId])).rows[0];
      if (!holder) { throw new NotFoundError('Участник', input.holderId); }
      await assertCanHold(client, input.holderId, FUNCTION);

      const decision = await deps.gate.evaluate({ participantId: input.holderId, scope, at: new Date(), client });
      // Проверка читает паспорт: доступ фиксируется и при отказе (запись вне этой транзакции).
      await recordAccess(input.holderId, requesterId, 'task', 'coordinator_eligibility');
      if (decision.status !== 'eligible') { throw notEligible(decision); }

      await client.query(
        `INSERT INTO mandates
           (id, function, direction_id, holder_id, granted_by, expires_at, status, conditions, scope, offer_expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'proposed', $7, $8, $6)`,
        [id, FUNCTION, scope.directionId, input.holderId, requesterId, offerExpiresAt.toISOString(),
          JSON.stringify({ version: 1 }), JSON.stringify(scope)],
      );
      await recordMandateEvent(client, {
        mandateId: id, type: 'proposed', actorId: requesterId,
        payload: {
          scope, offer_expires_at: offerExpiresAt.toISOString(),
          eligibility: { status: decision.status, reasons: decision.reasons, evaluated_at: decision.evaluatedAt, snapshot: decision.snapshot },
        },
      });
    });
  } catch (e) {
    if ((e as { code?: string }).code === '23505' && (e as { constraint?: string }).constraint === 'uq_mandates_coordinator_open') {
      throw new ConflictError('У участника уже есть действующий мандат или открытое предложение Coordinator', {
        reason: 'coordinator_mandate_already_open',
      });
    }
    throw e;
  }

  await logAction({
    actorId: requesterId, actorType: 'participant',
    action: 'mandates.coordinator.propose', entityType: 'mandate', entityId: id,
    newValue: { holder_id: input.holderId, zone_id: scope.zoneId },
  });
  return getById(id);
}

async function lockOffer(
  client: import('pg').PoolClient, mandateId: UUID, participantId: UUID,
): Promise<{ row: OfferRow; scope: CoordinatorMandateScope }> {
  const row = (await client.query<OfferRow>(
    `SELECT id, holder_id, status, function, offer_expires_at, scope FROM mandates WHERE id = $1 FOR UPDATE`,
    [mandateId],
  )).rows[0];
  if (!row || row.function !== FUNCTION) { throw new NotFoundError('Предложение мандата Coordinator', mandateId); }
  if (row.holder_id !== participantId) {
    throw new ForbiddenError('Предложение может принять или отклонить только его адресат', { reason: 'offer_not_addressed_to_you' });
  }
  if (row.status !== 'proposed') {
    throw new ConflictError(`Предложение уже не открыто: ${row.status}`, { reason: 'offer_not_open' });
  }
  return { row, scope: parseCoordinatorMandateScope(row.scope) };
}

/** Принятие предложения адресатом: мандат становится действующим на 168 часов от принятия. */
export async function acceptCoordinatorMandate(
  mandateId: UUID,
  participantId: UUID,
  deps: CoordinatorMandateDeps = DEFAULT_DEPS,
): Promise<Mandate> {
  await transaction(async (client) => {
    await lockMandateHolder(client, participantId);
    const { row, scope } = await lockOffer(client, mandateId, participantId);
    if (row.offer_expires_at && row.offer_expires_at.getTime() <= Date.now()) {
      throw new ConflictError('Срок принятия предложения истёк', { reason: 'offer_expired' });
    }
    // Принятие заново проходит те же проверки, что и выдача: с момента предложения многое могло измениться.
    await assertCanHold(client, participantId, FUNCTION);
    const decision = await deps.gate.evaluate({ participantId, scope, at: new Date(), client });
    await recordAccess(participantId, participantId, 'task', 'coordinator_eligibility');
    if (decision.status !== 'eligible') { throw notEligible(decision); }

    // Один момент принятия для всех трёх колонок: DB-ограничение требует valid_from = accepted_at и срок ровно 168 часов.
    const upd = (await client.query<{ accepted_at: Date; expires_at: Date }>(
      `UPDATE mandates m
          SET status = 'active', accepted_at = t.v, valid_from = t.v,
              expires_at = t.v + make_interval(hours => $2)
         FROM (SELECT clock_timestamp() AS v) t
        WHERE m.id = $1 AND m.status = 'proposed' AND m.offer_expires_at > t.v
       RETURNING m.accepted_at, m.expires_at`,
      [mandateId, COORDINATOR_TERM_HOURS],
    )).rows[0];
    if (!upd) { throw new ConflictError('Срок принятия предложения истёк', { reason: 'offer_expired' }); }

    await recordMandateEvent(client, {
      mandateId, type: 'accepted', actorId: participantId,
      payload: {
        valid_from: upd.accepted_at.toISOString(), expires_at: upd.expires_at.toISOString(),
        eligibility: { status: decision.status, reasons: decision.reasons, evaluated_at: decision.evaluatedAt, snapshot: decision.snapshot },
      },
    });
  });

  await invalidateRbacCache(participantId);
  await invalidateRightsMatrixCache();
  await logAction({
    actorId: participantId, actorType: 'participant',
    action: 'mandates.coordinator.accept', entityType: 'mandate', entityId: mandateId,
    newValue: {},
  });
  return getById(mandateId);
}

/** Отказ адресата от предложения: статус `revoked`, событие `declined`, cooldown не создаётся. */
export async function declineCoordinatorMandate(
  mandateId: UUID,
  participantId: UUID,
  reason?: string,
): Promise<Mandate> {
  await transaction(async (client) => {
    await lockMandateHolder(client, participantId);
    await lockOffer(client, mandateId, participantId);
    await client.query(`UPDATE mandates SET status = 'revoked' WHERE id = $1 AND status = 'proposed'`, [mandateId]);
    await recordMandateEvent(client, {
      mandateId, type: 'declined', actorId: participantId, reason: reason?.trim() ? reason.trim() : null,
    });
  });

  await logAction({
    actorId: participantId, actorType: 'participant',
    action: 'mandates.coordinator.decline', entityType: 'mandate', entityId: mandateId,
    newValue: { reason: reason ?? null },
  });
  return getById(mandateId);
}
