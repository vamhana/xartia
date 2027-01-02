// Фаза 4, этап 4 — Smoke: пометки «подтвердить заново» только затронутым и сигнал по плану (087).
// Запуск: pnpm tsx scripts/test-day-plan-reconfirm.ts (миграции до 087, seed-base, Redis).
// Кандидат ID: I.9.09.70.

import 'dotenv/config';

import { confirmDayPlan, getDayPlan } from '../src/core/learning/participant-day-plan.js';
import { changeRoster, getCurrentRoster } from '../src/core/work-cells/roster.js';
import { cancelShift, createShift, createWorkCell, rescheduleShift } from '../src/core/work-cells/service.js';
import { prepareParticipantPlan } from '../src/core/work-orders/participant-plan.js';
import { acceptWorkOrder, saveWorkOrder, submitWorkOrder, type WorkOrderItem } from '../src/core/work-orders/service.js';
import { raiseDayPlanSignal } from '../src/core/work-orders/signal.js';
import { query } from '../src/lib/db.js';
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

async function main(): Promise<void> {
  refuseProduction('test-day-plan-reconfirm.ts');
  const arch = (await query<{ id: string }>(`SELECT id FROM participants WHERE external_id = 'А00001-1'`))[0]?.id;
  const direction = (await query<{ id: string }>(`SELECT id FROM directions WHERE status = 'active' ORDER BY number LIMIT 1`))[0]?.id;
  if (!arch || !direction) { throw new Error('нужны архитектор и направление (seed-base)'); }
  const person = async (l: string): Promise<string> => (await insertSmokeParticipant(direction, `smoke-rc-${l}-${RUN}`)).id;
  const a = await person('a');
  const b = await person('b');
  const mkTask = async (): Promise<string> => (await query<{ id: string }>(
    `INSERT INTO tasks (external_id, direction_id, description, priority)
     VALUES ($1, $2, 'smoke-rc', (enum_range(NULL::priority_enum))[1]) RETURNING id`,
    [`СМР-2093-${String(1 + rand(12)).padStart(2, '0')}-${String(1 + rand(28)).padStart(2, '0')}-${String(rand(1000)).padStart(3, '0')}`, direction],
  ))[0]?.id as string;
  const t1 = await mkTask();
  const t2 = await mkTask();
  const t3 = await mkTask();

  const cell = await createWorkCell(arch, { taskId: t1 });
  const day = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const shift = (await createShift(arch, { workCellId: cell.id, startsAt: `${day}T06:00:00Z`, endsAt: `${day}T10:00:00Z`, basis: 'smoke' })).id;
  const roster = await getCurrentRoster(shift);
  await changeRoster(arch, shift, {
    expectedVersion: roster.version, reason: 'smoke',
    changes: [{ position: 'worker_1', participantId: a }, { position: 'worker_2', participantId: b }],
  });

  let version = 0;
  const accept = async (items: WorkOrderItem[]): Promise<void> => {
    const o = await saveWorkOrder(shift, { expectedVersion: version++, reason: 'smoke', items }, arch);
    await submitWorkOrder(shift, o.versionId, arch);
    await acceptWorkOrder(shift, o.versionId, arch);
  };
  const prepare = (who: string, taskId: string): Promise<unknown> => prepareParticipantPlan(
    { shiftId: shift, participantId: who, timezone: 'UTC', availableMinutes: 240, blocks: [{ taskId, plannedMinutes: 60 }] }, arch);
  const confirm = (who: string): Promise<string> => outcome(confirmDayPlan({ participantId: who, date: day, actorId: who }));
  const status = async (who: string): Promise<string | undefined> => (await getDayPlan(who, day))?.status;
  const statuses = async (): Promise<unknown> => [await status(a), await status(b)];
  const reasons = async (who: string): Promise<string[]> => (await query<{ reasons: string[] }>(
    `SELECT r.reasons FROM day_plan_reconfirmations r JOIN participant_day_plans p ON p.id = r.day_plan_id
      WHERE p.participant_id = $1 ORDER BY r.created_at DESC LIMIT 1`, [who]))[0]?.reasons ?? [];
  const reset = async (tasksA: string): Promise<void> => {
    await prepare(a, tasksA); await prepare(b, t2);
    await confirm(a); await confirm(b);
  };

  await accept([{ taskId: t1, participantId: a }, { taskId: t2, participantId: b }]);
  await reset(t1);
  eq('1a. оба подтвердили', await statuses(), ['confirmed', 'confirmed']);

  await prepare(a, t1);
  await saveWorkOrder(shift, { expectedVersion: version++, reason: 'черновик', items: [{ taskId: t3, participantId: a }] }, arch);
  eq('2a. непринятый черновик не мешает подтвердить подготовленный план', await confirm(a), 'ok');
  eq('2a+. и никого не сбрасывает', await statuses(), ['confirmed', 'confirmed']);
  await accept([{ taskId: t3, participantId: a }, { taskId: t2, participantId: b }]);
  eq('2b. сброшен только участник с другой задачей', await statuses(), ['draft', 'confirmed']);
  eq('2c. причина записана', await reasons(a), ['tasks_changed']);
  eq('2d. подтвердить старое нельзя', await confirm(a), 'day_plan_sources_changed');
  eq('2e. незатронутый не получил пометок', await reasons(b), []);

  await reset(t3);
  eq('3a. новая подготовка снимает пометку', await statuses(), ['confirmed', 'confirmed']);
  const current = await getCurrentRoster(shift);
  await changeRoster(arch, shift, { expectedVersion: current.version, reason: 'smoke', changes: [{ position: 'worker_3', participantId: await person('c') }] });
  eq('3b. новая версия ростера требует подтверждения (§17.3)', [await statuses(), await reasons(b)], [['draft', 'draft'], ['roster_changed']]);
  const history = (await query<{ n: number }>(
    `SELECT count(*)::int AS n FROM participant_day_plan_versions v JOIN participant_day_plans p ON p.id = v.day_plan_id
      WHERE p.participant_id = $1 AND v.snapshot->>'status' = 'confirmed'`, [b]))[0]?.n ?? 0;
  eq('3c. прежние подтверждения сохранены в истории', history > 0, true);

  await accept([{ taskId: t3, participantId: a }, { taskId: t2, participantId: b }]);
  await reset(t3);
  await rescheduleShift(arch, shift, { startsAt: `${day}T12:00:00Z`, endsAt: `${day}T16:00:00Z`, reason: 'smoke' });
  eq('4a. перенос смены', [await statuses(), await reasons(a)], [['draft', 'draft'], ['shift_rescheduled']]);
  eq('4b. после переноса подтвердить нельзя', await confirm(a), 'day_plan_sources_changed');
  await reset(t3);
  eq('4c. после новой подготовки можно', await statuses(), ['confirmed', 'confirmed']);

  const before = await getDayPlan(a, day);
  const sig = await raiseDayPlanSignal(
    { date: day, shiftId: shift, description: 'smoke: не хватает времени', justification: 'smoke', priority: 'standard' }, a);
  const link = (await query<{ day_plan_id: string; plan_version: number; has_order: boolean }>(
    'SELECT day_plan_id, plan_version, work_order_version_id IS NOT NULL AS has_order FROM day_plan_signals WHERE signal_id = $1', [sig.signalId]))[0];
  eq('5a. сигнал ссылается на версию плана и наряд', [link?.day_plan_id, link?.plan_version, link?.has_order], [before?.id, before?.version, true]);
  eq('5b. план не изменился', (await getDayPlan(a, day))?.status, 'confirmed');
  const stranger = await person('s');
  eq('5c. без своего плана сигнал не создаётся', (await outcome(raiseDayPlanSignal(
    { date: day, description: 'x', justification: 'x', priority: 'standard' }, stranger))).endsWith('not found'), true);

  // K-122: две смены в одном плане. Подготовка одной не снимает пометку другой.
  const otherCell = await createWorkCell(arch, { taskId: t2 });
  const t4 = await mkTask();
  const other = (await createShift(arch, { workCellId: otherCell.id, startsAt: `${day}T18:00:00Z`, endsAt: `${day}T22:00:00Z`, basis: 'smoke' })).id;
  const otherRoster = await getCurrentRoster(other);
  await changeRoster(arch, other, { expectedVersion: otherRoster.version, reason: 'smoke', changes: [{ position: 'worker_1', participantId: a }] });
  const second = await saveWorkOrder(other, { expectedVersion: 0, reason: 'smoke', items: [{ taskId: t4, participantId: a }] }, arch);
  await submitWorkOrder(other, second.versionId, arch);
  await acceptWorkOrder(other, second.versionId, arch);
  const prepareOther = (): Promise<unknown> => prepareParticipantPlan(
    { shiftId: other, participantId: a, timezone: 'UTC', availableMinutes: 240, blocks: [{ taskId: t4, plannedMinutes: 60 }] }, arch);
  await prepareOther();
  eq('7a. план из двух смен подтверждается', await confirm(a), 'ok');
  await rescheduleShift(arch, other, { startsAt: `${day}T00:00:00Z`, endsAt: `${day}T04:00:00Z`, reason: 'smoke' });
  await prepare(a, t3);
  eq('7b. подготовка первой смены не снимает пометку второй', await confirm(a), 'day_plan_sources_changed');
  await prepareOther();
  eq('7c. подготовка второй снимает', await confirm(a), 'ok');
  eq('7d. пометки не удалить', (await outcome(query(
    `DELETE FROM day_plan_reconfirmations WHERE shift_id = $1`, [other]))).includes('day_plan_history_immutable'), true);

  await cancelShift(arch, shift, 'smoke');
  eq('6a. отмена смены', [await statuses(), await reasons(a)], [['draft', 'draft'], ['shift_cancelled']]);
  eq('6b. пометки неизменяемы', (await outcome(query(`UPDATE day_plan_reconfirmations SET plan_version = 0`))).includes('day_plan_history_immutable'), true);
}

main()
  .then(() => { console.log(failed === 0 ? '\nOK: 0 failed' : `\n${failed} failed`); })
  .catch((e) => { failed++; console.error(e); })
  .finally(async () => { await gracefulShutdown(); process.exit(failed === 0 ? 0 : 1); });
