// Фаза 4, этап 3 — Smoke: подготовка личного плана по наряду смены и подтверждение участником (086).
// Запуск: pnpm tsx scripts/test-shift-day-plans.ts (миграции до 086, seed-base, Redis).
// Кандидат ID: I.9.09.69.

import 'dotenv/config';

import { confirmDayPlan, getDayPlan, upsertDayPlan } from '../src/core/learning/participant-day-plan.js';
import { changeRoster, getCurrentRoster } from '../src/core/work-cells/roster.js';
import { createShift, createWorkCell } from '../src/core/work-cells/service.js';
import { prepareParticipantPlan, type PreparePlanInput } from '../src/core/work-orders/participant-plan.js';
import { acceptWorkOrder, saveWorkOrder, submitWorkOrder } from '../src/core/work-orders/service.js';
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
  refuseProduction('test-shift-day-plans.ts');
  const arch = (await query<{ id: string }>(`SELECT id FROM participants WHERE external_id = 'А00001-1'`))[0]?.id;
  const direction = (await query<{ id: string }>(`SELECT id FROM directions WHERE status = 'active' ORDER BY number LIMIT 1`))[0]?.id;
  if (!arch || !direction) { throw new Error('нужны архитектор и направление (seed-base)'); }
  const worker = (await insertSmokeParticipant(direction, `smoke-dp-w-${RUN}`)).id;
  const extra = (await insertSmokeParticipant(direction, `smoke-dp-x-${RUN}`)).id;
  const mkTask = async (): Promise<string> => (await query<{ id: string }>(
    `INSERT INTO tasks (external_id, direction_id, description, priority)
     VALUES ($1, $2, 'smoke-dp', (enum_range(NULL::priority_enum))[1]) RETURNING id`,
    [`СМР-2094-${String(1 + rand(12)).padStart(2, '0')}-${String(1 + rand(28)).padStart(2, '0')}-${String(rand(1000)).padStart(3, '0')}`, direction],
  ))[0]?.id as string;
  const task = await mkTask();
  const second = await mkTask();
  const own = await mkTask();

  const cell = await createWorkCell(arch, { taskId: task });
  const day = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const shift = (await createShift(arch, { workCellId: cell.id, startsAt: `${day}T06:00:00Z`, endsAt: `${day}T10:00:00Z`, basis: 'smoke' })).id;
  const roster = await getCurrentRoster(shift);
  await changeRoster(arch, shift, { expectedVersion: roster.version, reason: 'smoke', changes: [{ position: 'worker_1', participantId: worker }] });

  const order = await saveWorkOrder(shift, {
    expectedVersion: 0, reason: 'smoke',
    items: [{ taskId: task, participantId: worker }, { taskId: second, participantId: null }],
  }, arch);
  const input: PreparePlanInput = {
    shiftId: shift, participantId: worker, timezone: 'Europe/Berlin', availableMinutes: 240,
    blocks: [{ taskId: task, plannedMinutes: 120 }],
  };
  eq('1a. по непринятому наряду план не готовится', await outcome(prepareParticipantPlan(input, arch)), 'work_order_not_accepted');
  await submitWorkOrder(shift, order.versionId, arch);
  await acceptWorkOrder(shift, order.versionId, arch);
  eq('1b. чужая задача наряда', await outcome(prepareParticipantPlan({ ...input, blocks: [{ taskId: second, plannedMinutes: 10 }] }, arch)), 'task_not_assigned');
  eq('1c. участник не готовит себе по наряду', await outcome(prepareParticipantPlan(input, worker)), 'work_order_forbidden');

  // Свои блоки участника: учёба и своя задача.
  await upsertDayPlan({
    participantId: worker, date: day, timezone: 'Europe/Berlin', availableMinutes: 240, actorId: worker,
    blocks: [{ kind: 'learning', plannedMinutes: 60 }, { kind: 'production', taskId: own, plannedMinutes: 30 }],
  });
  eq('2a. превышение доступного времени', await outcome(prepareParticipantPlan({ ...input, blocks: [{ taskId: task, plannedMinutes: 200 }] }, arch)), 'day_plan_over_available');
  eq('2b. отказ не портит план', (await getDayPlan(worker, day))?.blocks.length, 2);
  const prepared = await prepareParticipantPlan(input, arch);
  const plan = await getDayPlan(worker, day);
  eq('2c. свои блоки сохранены, добавлен блок смены',
    plan?.blocks.map((b) => [b.kind, b.plannedMinutes, b.shiftId === shift]),
    [['learning', 60, false], ['production', 30, false], ['production', 120, true]]);
  eq('2d. подготовленный план не подтверждён', [prepared.date, plan?.status], [day, 'draft']);
  await prepareParticipantPlan(input, arch);
  eq('2e. повторная подготовка не дублирует', (await getDayPlan(worker, day))?.blocks.length, 3);

  // Участник меняет минуты своим обычным путём: связь со сменой остаётся.
  await upsertDayPlan({
    participantId: worker, date: day, timezone: 'Europe/Berlin', availableMinutes: 240, actorId: worker,
    blocks: [{ kind: 'production', taskId: task, plannedMinutes: 90 }],
  });
  const edited = await getDayPlan(worker, day);
  eq('3a. связь со сменой сохранена', [edited?.blocks[0]?.shiftId, edited?.blocks[0]?.workOrderVersionId], [shift, order.versionId]);
  const confirmed = await confirmDayPlan({ participantId: worker, date: day, actorId: worker });
  eq('3b. участник подтверждает', confirmed.status, 'confirmed');
  const snapshot = (await query<{ snapshot: { blocks: Array<{ workOrderVersionId: string }> } }>(
    'SELECT snapshot FROM participant_day_plan_versions WHERE day_plan_id = $1 ORDER BY version DESC LIMIT 1', [confirmed.id]))[0];
  eq('3c. подтверждение привязано к версии наряда', snapshot?.snapshot.blocks[0]?.workOrderVersionId, order.versionId);

  await prepareParticipantPlan(input, arch);
  eq('4a. новая подготовка снимает подтверждение', (await getDayPlan(worker, day))?.status, 'draft');
  const current = await getCurrentRoster(shift);
  await changeRoster(arch, shift, { expectedVersion: current.version, reason: 'smoke', changes: [{ position: 'worker_2', participantId: extra }] });
  eq('4b. после смены состава подтвердить нельзя', await outcome(confirmDayPlan({ participantId: worker, date: day, actorId: worker })), 'day_plan_sources_changed');
  eq('4c. план остаётся неподтверждённым', (await getDayPlan(worker, day))?.status, 'draft');
  const bad = await outcome(query(
    `UPDATE participant_day_blocks SET work_order_version_id = NULL WHERE day_plan_id = $1 AND shift_id IS NOT NULL`, [confirmed.id]));
  eq('4d. связь без версии наряда запрещена БД', bad.includes('day_block_link_invalid'), true);
}

main()
  .then(() => { console.log(failed === 0 ? '\nOK: 0 failed' : `\n${failed} failed`); })
  .catch((e) => { failed++; console.error(e); })
  .finally(async () => { await gracefulShutdown(); process.exit(failed === 0 ? 0 : 1); });
