// Фаза 5, этап 2 — сбор фактов о смене и проверка готовности. Каждая проверка пишется в журнал.
// Назначением координатора на смену считается действующая подготовка этой смены (shift_preparation).
// Кандидат ID: C.0.48.02.

import { NotFoundError } from '../errors.js';
import type { CoordinatorEligibilityGate } from '../mandates/coordinator-eligibility-contract.js';
import { coordinatorEligibilityGate } from '../mandates/coordinator-eligibility.js';
import { parseCoordinatorMandateScope } from '../mandates/coordinator-mandate-scope.js';
import { findRosterMandate } from '../mandates/roster-mandate.js';
import { matchTask } from '../passport/matching.js';
import { recordAccess } from '../passport/visibility.js';
import type { UUID } from '../types.js';
import { lockShiftRoster, getCurrentRoster } from '../work-cells/roster.js';
import { requireUuid } from '../work-cells/shift-rules.js';
import type { Run } from '../work-cells/tx.js';
import { workOrderState } from '../work-orders/rules.js';
import { latest, tx, type Client } from '../work-orders/service.js';
import { openReasons } from '../work-orders/sources.js';

import { matchingVerdict, readinessBlockers, type Blocker, type ReadinessFacts } from './rules.js';

export interface ReadinessDeps {
  gate: CoordinatorEligibilityGate;
  matching: (taskId: UUID, participantId: UUID, viewerId: UUID) => Promise<ReadinessFacts['items'][number]['matching']>;
}

export const DEFAULT_READINESS_DEPS: ReadinessDeps = {
  gate: coordinatorEligibilityGate,
  async matching(taskId, participantId, viewerId) {
    try {
      const m = await matchTask(taskId, participantId, viewerId);
      return matchingVerdict(m.checkedCount, m.status);
    } catch (e) {
      if (e instanceof NotFoundError) { return 'unknown'; }
      throw e;
    }
  },
};

export interface Readiness {
  checkId: UUID;
  shiftId: UUID;
  verdict: 'ready' | 'not_ready';
  blockers: Blocker[];
  rosterVersionId: UUID;
  workOrderVersionId: UUID | null;
}

/** Проверка под блокировкой ростера. Старт (этап 3) вызывает её в своей транзакции. */
export async function evaluateReadiness(
  run: Run, client: Client, shiftId: string, actorId: string, deps: ReadinessDeps, now: Date = new Date(),
): Promise<Readiness> {
  await lockShiftRoster(run, shiftId);
  const shift = (await run<{ status: string; ends_at: Date }>(
    'SELECT status, ends_at FROM shifts WHERE id = $1 FOR UPDATE', [shiftId],
  ))[0];
  if (!shift) { throw new NotFoundError('Shift', shiftId); }
  const roster = await getCurrentRoster(shiftId, { client });
  const confirmed = (await run('SELECT 1 FROM roster_confirmations WHERE roster_version_id = $1', [roster.id])).length > 0;

  const coordinatorId = roster.positions.find((p) => p.positionKey === 'coordinator')?.participantId ?? null;
  const coordinator: ReadinessFacts['coordinator'] = {
    participantId: coordinatorId, hasMandate: false, eligibility: null, hasAssignment: false,
  };
  if (coordinatorId !== null) {
    const mandate = await findRosterMandate(run, coordinatorId, shiftId as UUID);
    if (mandate?.covers) {
      coordinator.hasMandate = true;
      const decision = await deps.gate.evaluate({
        participantId: coordinatorId, scope: parseCoordinatorMandateScope(mandate.scope), at: now, client,
      });
      await recordAccess(coordinatorId, actorId as UUID, 'task', 'coordinator_eligibility');
      coordinator.eligibility = decision.status;
      coordinator.hasAssignment = (await run(
        `SELECT 1 FROM coordinator_assignments
          WHERE mandate_id = $1 AND shift_id = $2 AND kind = 'shift_preparation' AND status = 'active'`,
        [mandate.id, shiftId],
      )).length > 0;
    }
  }

  const order = await latest(run, shiftId as UUID);
  const orderItems = order ? await run<{ task_id: string; participant_id: string | null; open: number }>(
    `SELECT i.task_id, i.participant_id,
            (SELECT count(*)::int FROM task_dependencies d JOIN tasks t ON t.id = d.depends_on_task_id
              WHERE d.task_id = i.task_id AND d.dependency_type = 'blocks' AND t.status <> 'accepted') AS open
       FROM work_order_items i WHERE i.version_id = $1 ORDER BY i.sort_order`,
    [order.id],
  ) : [];
  const inRoster = new Set(roster.positions.map((p) => p.participantId));
  const items: ReadinessFacts['items'] = [];
  for (const i of orderItems) {
    const item: ReadinessFacts['items'][number] = {
      taskId: i.task_id, participantId: i.participant_id, inRoster: inRoster.has(i.participant_id as UUID),
      matching: 'unknown', openDependencies: i.open, planConfirmed: false, planStale: false,
    };
    if (i.participant_id !== null) {
      item.matching = await deps.matching(i.task_id as UUID, i.participant_id as UUID, actorId as UUID);
      const plan = (await run<{ id: string; status: string }>(
        `SELECT p.id, p.status FROM participant_day_plans p JOIN participant_day_blocks b ON b.day_plan_id = p.id
          WHERE p.participant_id = $1 AND b.shift_id = $2 AND b.task_id = $3 LIMIT 1`,
        [i.participant_id, shiftId, i.task_id],
      ))[0];
      if (plan) {
        item.planConfirmed = plan.status === 'confirmed';
        item.planStale = (await openReasons(run, plan.id, shiftId)).length > 0;
      }
    }
    items.push(item);
  }

  const blockers = readinessBlockers({
    shiftStatus: shift.status, endsAt: shift.ends_at, now, rosterConfirmed: confirmed, coordinator,
    workOrderState: order ? workOrderState(order.status, order.roster_version_id, roster.id) : null, items,
  });
  const verdict = blockers.length === 0 ? 'ready' : 'not_ready';
  const row = (await run<{ id: string }>(
    `INSERT INTO shift_readiness_checks (shift_id, roster_version_id, work_order_version_id, verdict, blockers, checked_by)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [shiftId, roster.id, order?.id ?? null, verdict, JSON.stringify(blockers), actorId],
  ))[0];
  return {
    checkId: row?.id as UUID, shiftId: shiftId as UUID, verdict, blockers,
    rosterVersionId: roster.id as UUID, workOrderVersionId: (order?.id ?? null) as UUID | null,
  };
}

export async function checkShiftReadiness(
  shiftId: UUID, actorId: UUID, deps: ReadinessDeps = DEFAULT_READINESS_DEPS,
): Promise<Readiness> {
  const id = requireUuid(shiftId, 'shiftId');
  return tx((run, client) => evaluateReadiness(run, client, id, actorId, deps));
}
