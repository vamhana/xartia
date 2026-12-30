// Фаза 5, этап 3 — старт, пауза, возобновление, остановка и закрытие смены (§19.2).
// Старт и возобновление это явное действие координатора смены и только при готовности `ready`.
// Пауза не продлевает интервал. Остановка и закрытие окончательны.
// Кандидат ID: C.0.48.04.

import { getEffectiveRoles } from '../../security/rbac.js';
import { logAction } from '../audit.js';
import { ConflictError, ForbiddenError, NotFoundError } from '../errors.js';
import { Role, ROLE_HIERARCHY } from '../roles.js';
import type { UUID } from '../types.js';
import { getCurrentRoster, lockShiftRoster } from '../work-cells/roster.js';
import { requireText, requireUuid } from '../work-cells/shift-rules.js';
import { tx, type Client } from '../work-orders/service.js';

import { DEFAULT_READINESS_DEPS, evaluateReadiness, type Readiness, type ReadinessDeps } from './readiness.js';

export type ShiftAction = 'start' | 'pause' | 'resume' | 'stop' | 'close';
export interface ExecutionDeps { readiness: ReadinessDeps; now?: Date }

const DEFAULT_DEPS: ExecutionDeps = { readiness: DEFAULT_READINESS_DEPS };

const ACTIONS: Record<ShiftAction, { from: readonly string[]; to: string; event: string }> = {
  start: { from: ['planned'], to: 'in_progress', event: 'started' },
  pause: { from: ['in_progress'], to: 'paused', event: 'paused' },
  resume: { from: ['paused'], to: 'in_progress', event: 'resumed' },
  stop: { from: ['in_progress', 'paused'], to: 'stopped', event: 'stopped' },
  close: { from: ['in_progress', 'paused'], to: 'closed', event: 'closed' },
};

export interface ShiftActionResult { shiftId: UUID; status: string; readinessCheckId: UUID | null }

/**
 * Начинает, возобновляет и закрывает только координатор из ростера. Приостановить и остановить могут
 * также архитектор и совет: безопасность не должна зависеть от одного человека.
 */
async function assertActor(client: Client, shiftId: string, actorId: string, action: ShiftAction): Promise<void> {
  const roster = await getCurrentRoster(shiftId, { client });
  if (roster.positions.find((p) => p.positionKey === 'coordinator')?.participantId === actorId) { return; }
  if (action === 'pause' || action === 'stop') {
    const roles = await getEffectiveRoles(actorId);
    if (roles.some((r) => ROLE_HIERARCHY[r]?.includes(Role.COORDINATOR))) { return; }
  }
  throw new ForbiddenError('Это действие выполняет координатор смены', { reason: 'shift_action_forbidden' });
}

async function act(
  shiftId: UUID, actorId: UUID, action: ShiftAction, reason: string, deps: ExecutionDeps,
): Promise<ShiftActionResult> {
  const id = requireUuid(shiftId, 'shiftId');
  const why = requireText(reason, 'reason');
  const rule = ACTIONS[action];
  const now = deps.now ?? new Date();

  const done = await tx(async (run, client) => {
    await lockShiftRoster(run, id);
    const shift = (await run<{ status: string; starts_at: Date; ends_at: Date }>(
      'SELECT status, starts_at, ends_at FROM shifts WHERE id = $1 FOR UPDATE', [id],
    ))[0];
    if (!shift) { throw new NotFoundError('Shift', id); }
    await assertActor(client, id, actorId, action);
    // Повтор уже выполненного действия не пишет второе событие.
    if (shift.status === rule.to && action !== 'resume') {
      return { status: shift.status, readiness: null as Readiness | null, changed: false };
    }
    if (!rule.from.includes(shift.status)) {
      throw new ConflictError('Действие не подходит к состоянию смены', { reason: 'shift_wrong_state', status: shift.status });
    }

    let readiness: Readiness | null = null;
    if (action === 'start' || action === 'resume') {
      if (now.getTime() < shift.starts_at.getTime()) {
        throw new ConflictError('Смена ещё не началась по расписанию', { reason: 'shift_too_early' });
      }
      if (now.getTime() >= shift.ends_at.getTime()) {
        throw new ConflictError('Интервал смены закончился: нужна новая смена', { reason: 'shift_interval_over' });
      }
      readiness = await evaluateReadiness(run, client, id, actorId, deps.readiness, now);
      // Отказ возвращается, а не бросается: запись о проверке должна сохраниться.
      if (readiness.verdict !== 'ready') { return { status: shift.status, readiness, changed: false }; }
    }

    await run('UPDATE shifts SET status = $2 WHERE id = $1', [id, rule.to]);
    await run('INSERT INTO shift_events (shift_id, event_type, actor_id, reason) VALUES ($1, $2, $3, $4)',
      [id, rule.event, actorId, why]);
    return { status: rule.to, readiness, changed: true };
  });

  if (done.readiness && done.readiness.verdict !== 'ready') {
    throw new ConflictError('Смена не готова к старту', {
      reason: 'shift_not_ready', checkId: done.readiness.checkId, blockers: done.readiness.blockers,
    });
  }
  if (done.changed) {
    await logAction({
      actorId, actorType: 'participant', action: `shifts.${action}`, entityType: 'shift', entityId: id as UUID,
      newValue: { status: done.status, readiness_check_id: done.readiness?.checkId ?? null },
    });
  }
  return { shiftId: id as UUID, status: done.status, readinessCheckId: done.readiness?.checkId ?? null };
}

export const startShift = (id: UUID, actor: UUID, reason: string, deps: ExecutionDeps = DEFAULT_DEPS): Promise<ShiftActionResult> =>
  act(id, actor, 'start', reason, deps);
export const pauseShift = (id: UUID, actor: UUID, reason: string, deps: ExecutionDeps = DEFAULT_DEPS): Promise<ShiftActionResult> =>
  act(id, actor, 'pause', reason, deps);
export const resumeShift = (id: UUID, actor: UUID, reason: string, deps: ExecutionDeps = DEFAULT_DEPS): Promise<ShiftActionResult> =>
  act(id, actor, 'resume', reason, deps);
export const stopShift = (id: UUID, actor: UUID, reason: string, deps: ExecutionDeps = DEFAULT_DEPS): Promise<ShiftActionResult> =>
  act(id, actor, 'stop', reason, deps);
export const closeShift = (id: UUID, actor: UUID, reason: string, deps: ExecutionDeps = DEFAULT_DEPS): Promise<ShiftActionResult> =>
  act(id, actor, 'close', reason, deps);
