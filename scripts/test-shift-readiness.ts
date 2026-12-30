// Фаза 5, этапы 1-2 — Smoke: переходы состояний смены и строгая проверка готовности (миграция 088).
// Положительный вердикт достижим только с подменёнными пригодностью и Matching: утверждённых атомов нет.
// Этап 3: старт, пауза, возобновление, остановка и закрытие через сервис.
// Запуск: pnpm tsx scripts/test-shift-readiness.ts (миграции до 088, seed-base, Redis).
// Кандидат ID: I.9.09.72.

import 'dotenv/config';

import { confirmDayPlan } from '../src/core/learning/participant-day-plan.js';
import { cancelCoordinatorAssignment, createCoordinatorAssignment } from '../src/core/mandates/coordinator-assignments.js';
import type { CoordinatorEligibilityGate } from '../src/core/mandates/coordinator-eligibility-contract.js';
import { acceptCoordinatorMandate, proposeCoordinatorMandate } from '../src/core/mandates/coordinator-mandate.js';
import { closeShift, pauseShift, resumeShift, startShift, stopShift, type ExecutionDeps } from '../src/core/shift-execution/execution.js';
import { checkShiftReadiness, type ReadinessDeps } from '../src/core/shift-execution/readiness.js';
import { changeRoster, confirmRoster, getCurrentRoster } from '../src/core/work-cells/roster.js';
import { cancelShift, createShift, createWorkCell } from '../src/core/work-cells/service.js';
import { prepareParticipantPlan } from '../src/core/work-orders/participant-plan.js';
import { acceptWorkOrder, saveWorkOrder, submitWorkOrder } from '../src/core/work-orders/service.js';
import { query, transaction } from '../src/lib/db.js';
import { gracefulShutdown } from '../src/lib/shutdown.js';

import { refuseProduction } from './lib/refuse-production.js';
import { insertSmokeParticipant } from './lib/smoke-participant.js';

const RUN = Date.now().toString(36);
let failed = 0;
function eq(label: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) === JSON.stringify(expected)) { console.log(`PASS  ${label}`); return; }
  failed++;
  console.log(`FAIL  ${label}  ${JSON.stringify({ actual, expected })}`);
}
async function outcome(p: Promise<unknown>): Promise<string> {
  try { await p; return 'ok'; } catch (e) {
    const details = (e as { details?: { reason?: string } }).details;
    return details?.reason ?? (e instanceof Error ? e.message : String(e));
  }
}
const rand = (n: number): number => Math.floor(Math.random() * n);
const gate: CoordinatorEligibilityGate = {
  evaluate: (r) => Promise.resolve({ status: 'eligible', reasons: [], evaluatedAt: r.at.toISOString(), snapshot: { gate: 'smoke' } }),
};
const deps: ReadinessDeps = { gate, matching: () => Promise.resolve('match') };

async function move(shiftId: string, status: string, event: string, actor: string): Promise<void> {
  await transaction(async (c) => {
    await c.query('UPDATE shifts SET status = $2 WHERE id = $1', [shiftId, status]);
    await c.query(`INSERT INTO shift_events (shift_id, event_type, actor_id, reason) VALUES ($1, $2, $3, 'smoke')`, [shiftId, event, actor]);
  });
}

async function main(): Promise<void> {
  refuseProduction('test-shift-readiness.ts');
  const arch = (await query<{ id: string }>(`SELECT id FROM participants WHERE external_id = 'А00001-1'`))[0]?.id;
  const direction = (await query<{ id: string }>(`SELECT id FROM directions WHERE status = 'active' ORDER BY number LIMIT 1`))[0]?.id;
  if (!arch || !direction) { throw new Error('нужны архитектор и направление (seed-base)'); }
  const coordinator = (await insertSmokeParticipant(direction, `smoke-sr-c-${RUN}`)).id;
  const worker = (await insertSmokeParticipant(direction, `smoke-sr-w-${RUN}`)).id;
  const mkTask = async (): Promise<string> => (await query<{ id: string }>(
    `INSERT INTO tasks (external_id, direction_id, description, priority)
     VALUES ($1, $2, 'smoke-sr', (enum_range(NULL::priority_enum))[1]) RETURNING id`,
    [`СМР-2091-${String(1 + rand(12)).padStart(2, '0')}-${String(1 + rand(28)).padStart(2, '0')}-${String(rand(1000)).padStart(3, '0')}`, direction],
  ))[0]?.id as string;
  const task = await mkTask();
  const blocker = await mkTask();
  const cell = await createWorkCell(arch, { taskId: task });
  const day = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const shift = (await createShift(arch, { workCellId: cell.id, startsAt: `${day}T06:00:00Z`, endsAt: `${day}T10:00:00Z`, basis: 'smoke' })).id;

  const codes = async (d: ReadinessDeps = deps): Promise<string[]> => (await checkShiftReadiness(shift, arch, d)).blockers.map((b) => b.code);
  eq('1a. пустая смена не готова', await codes(), ['roster_not_confirmed', 'coordinator_missing', 'work_order_not_accepted']);

  const scope = { version: 1, directionId: direction, zoneId: `smoke-sr-${RUN}`, cells: { legacyCellIds: [], workCellIds: [cell.id] } };
  const offer = await proposeCoordinatorMandate(
    { holderId: coordinator, scope, offerExpiresAt: new Date(Date.now() + 3_600_000).toISOString() }, arch, { gate });
  const mandate = await acceptCoordinatorMandate(offer.id, coordinator, { gate });
  const roster = await getCurrentRoster(shift);
  const next = await changeRoster(arch, shift, {
    expectedVersion: roster.version, reason: 'smoke',
    changes: [{ position: 'coordinator', participantId: coordinator }, { position: 'worker_1', participantId: worker }],
  });
  await confirmRoster(coordinator, shift, next.version);
  const order = await saveWorkOrder(shift, { expectedVersion: 0, reason: 'smoke', items: [{ taskId: task, participantId: worker }] }, coordinator);
  await submitWorkOrder(shift, order.versionId, coordinator);
  await acceptWorkOrder(shift, order.versionId, coordinator);
  const assignment = await createCoordinatorAssignment({
    mandateId: mandate.id, shiftId: shift, kind: 'shift_preparation',
    startsAt: `${day}T04:00:00Z`, endsAt: `${day}T05:00:00Z`, reason: 'smoke',
  }, arch, { gate });
  eq('2a. без личного плана не готова', await codes(), ['day_plan_not_confirmed']);
  await prepareParticipantPlan({ shiftId: shift, participantId: worker, timezone: 'UTC', availableMinutes: 240, blocks: [{ taskId: task, plannedMinutes: 60 }] }, coordinator);
  eq('2b. черновик плана не считается', await codes(), ['day_plan_not_confirmed']);
  await confirmDayPlan({ participantId: worker, date: day, actorId: worker });
  const ready = await checkShiftReadiness(shift, arch, deps);
  eq('2c. всё выполнено: ready', [ready.verdict, ready.blockers], ['ready', []]);

  const strict = (await checkShiftReadiness(shift, arch)).blockers.map((b) => b.code);
  eq('3a. боевые проверки блокируют: пригодность и Matching', strict, ['coordinator_not_eligible', 'matching_not_passed']);
  await query(`INSERT INTO task_dependencies (task_id, depends_on_task_id, created_by) VALUES ($1, $2, $3)`, [task, blocker, arch]);
  eq('3b. незакрытая зависимость блокирует', await codes(), ['dependency_open']);
  await query('DELETE FROM task_dependencies WHERE task_id = $1', [task]);
  const history = (await query<{ n: number }>('SELECT count(*)::int AS n FROM shift_readiness_checks WHERE shift_id = $1', [shift]))[0]?.n;
  eq('3c. каждая проверка в журнале', history, 6);
  eq('3d. журнал неизменяем', (await outcome(query('DELETE FROM shift_readiness_checks WHERE shift_id = $1', [shift]))).includes('work_append_only'), true);

  await cancelCoordinatorAssignment(assignment.id, arch, 'smoke');
  eq('3e. без назначения координатора не готова', await codes(), ['coordinator_assignment_missing']);
  await createCoordinatorAssignment({
    mandateId: mandate.id, shiftId: shift, kind: 'shift_preparation',
    startsAt: `${day}T04:00:00Z`, endsAt: `${day}T05:00:00Z`, reason: 'smoke',
  }, arch, { gate });

  // --- этап 3: действия со сменой (часы подменяются: интервал смены завтрашний) ---
  const at = (time: string): ExecutionDeps => ({ readiness: deps, now: new Date(`${day}T${time}:00Z`) });
  const events = async (type: string): Promise<number> => (await query<{ n: number }>(
    'SELECT count(*)::int AS n FROM shift_events WHERE shift_id = $1 AND event_type = $2', [shift, type]))[0]?.n ?? 0;
  eq('5a. старт раньше расписания', await outcome(startShift(shift, coordinator, 'smoke', at('05:59'))), 'shift_too_early');
  eq('5b. архитектор не начинает за координатора', await outcome(startShift(shift, arch, 'smoke', at('06:00'))), 'shift_action_forbidden');
  eq('5c. после интервала', await outcome(startShift(shift, coordinator, 'smoke', at('10:00'))), 'shift_interval_over');
  const before = (await query<{ n: number }>('SELECT count(*)::int AS n FROM shift_readiness_checks WHERE shift_id = $1', [shift]))[0]?.n ?? 0;
  eq('5d. боевые проверки не дают начать', await outcome(startShift(shift, coordinator, 'smoke', { readiness: { gate, matching: () => Promise.resolve('unknown') }, now: new Date(`${day}T06:00:00Z`) })), 'shift_not_ready');
  const after = (await query<{ n: number }>('SELECT count(*)::int AS n FROM shift_readiness_checks WHERE shift_id = $1', [shift]))[0]?.n ?? 0;
  eq('5e. отказ записан в журнал проверок', after - before, 1);
  const parallel = await Promise.all([startShift(shift, coordinator, 'smoke', at('08:00')), startShift(shift, coordinator, 'smoke', at('08:00'))]);
  eq('5f. опоздавший и параллельный старт: одно событие', [parallel.map((p) => p.status), await events('started')], [['in_progress', 'in_progress'], 1]);
  eq('6a. посторонний не останавливает', await outcome(stopShift(shift, worker, 'smoke')), 'shift_action_forbidden');
  await pauseShift(shift, arch, 'smoke');
  eq('6b. архитектор приостанавливает', await events('paused'), 1);
  eq('6c. возобновление после интервала', await outcome(resumeShift(shift, coordinator, 'smoke', at('10:00'))), 'shift_interval_over');
  eq('6d. архитектор не возобновляет', await outcome(resumeShift(shift, arch, 'smoke', at('09:00'))), 'shift_action_forbidden');
  await query(`INSERT INTO task_dependencies (task_id, depends_on_task_id, created_by) VALUES ($1, $2, $3)`, [task, blocker, arch]);
  eq('6e. возобновление проверяет готовность заново', await outcome(resumeShift(shift, coordinator, 'smoke', at('09:00'))), 'shift_not_ready');
  await query('DELETE FROM task_dependencies WHERE task_id = $1', [task]);
  eq('6f. после восстановления возобновляется', (await resumeShift(shift, coordinator, 'smoke', at('09:00'))).status, 'in_progress');
  eq('7a. координатор закрывает', (await closeShift(shift, coordinator, 'smoke')).status, 'closed');
  eq('7b. повтор закрытия без второго события', [(await closeShift(shift, coordinator, 'smoke')).status, await events('closed')], ['closed', 1]);
  eq('7c. закрытую не остановить', await outcome(stopShift(shift, coordinator, 'smoke')), 'shift_wrong_state');
  eq('7d. закрытую не отменить', await outcome(cancelShift(arch, shift, 'smoke')), 'shift_already_started');

  // --- ограничения БД на отдельной смене ---
  const raw = (await createShift(arch, { workCellId: cell.id, startsAt: `${day}T12:00:00Z`, endsAt: `${day}T16:00:00Z`, basis: 'smoke' })).id;
  eq('4a. нельзя закрыть не начатую', (await outcome(move(raw, 'closed', 'closed', arch))).includes('shift_transition_forbidden'), true);
  eq('4b. переход без события отклонён', (await outcome(query(`UPDATE shifts SET status = 'in_progress' WHERE id = $1`, [raw]))).includes('shift_history_missing'), true);
  await move(raw, 'in_progress', 'started', arch);
  eq('4c. начатую не отменить', await outcome(cancelShift(arch, raw, 'smoke')), 'shift_already_started');
  eq('4d. интервал начатой смены неизменен', (await outcome(query(`UPDATE shifts SET ends_at = ends_at + interval '1 hour' WHERE id = $1`, [raw]))).includes('shift_'), true);
  await move(raw, 'paused', 'paused', arch);
  await move(raw, 'in_progress', 'resumed', arch);
  await move(raw, 'closed', 'closed', arch);
  eq('4e. закрытая окончательна', (await outcome(move(raw, 'in_progress', 'resumed', arch))).includes('shift_transition_forbidden'), true);
}

main()
  .then(() => { console.log(failed === 0 ? '\nOK: 0 failed' : `\n${failed} failed`); })
  .catch((e) => { failed++; console.error(e); })
  .finally(async () => { await gracefulShutdown(); process.exit(failed === 0 ? 0 : 1); });
