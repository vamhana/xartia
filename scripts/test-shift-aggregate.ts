// Фаза 5, этап 5 — Smoke: связи дочерних смен и сводный отчёт (миграция 090). Смены переводятся в
// конечные состояния напрямую: готовность проверяет отдельный smoke.
// Запуск: pnpm tsx scripts/test-shift-aggregate.ts (миграции до 090, seed-base, Redis).
// Кандидат ID: I.9.09.73.

import 'dotenv/config';

import { addChildShift, buildAggregateReport } from '../src/core/shift-execution/aggregate.js';
import { buildShiftReport } from '../src/core/shift-execution/report.js';
import { createShift, createWorkCell } from '../src/core/work-cells/service.js';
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

async function main(): Promise<void> {
  refuseProduction('test-shift-aggregate.ts');
  const arch = (await query<{ id: string }>(`SELECT id FROM participants WHERE external_id = 'А00001-1'`))[0]?.id;
  const direction = (await query<{ id: string }>(`SELECT id FROM directions WHERE status = 'active' ORDER BY number LIMIT 1`))[0]?.id;
  if (!arch || !direction) { throw new Error('нужны архитектор и направление (seed-base)'); }
  const outsider = (await insertSmokeParticipant(direction, `smoke-ag-${RUN}`)).id;
  const task = (await query<{ id: string }>(
    `INSERT INTO tasks (external_id, direction_id, description, priority)
     VALUES ($1, $2, 'smoke-ag', (enum_range(NULL::priority_enum))[1]) RETURNING id`,
    [`СМР-2090-${String(1 + rand(12)).padStart(2, '0')}-${String(1 + rand(28)).padStart(2, '0')}-${String(rand(1000)).padStart(3, '0')}`, direction],
  ))[0]?.id as string;
  const day = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const mk = async (): Promise<string> => {
    const cell = await createWorkCell(arch, { taskId: task });
    return (await createShift(arch, { workCellId: cell.id, startsAt: `${day}T06:00:00Z`, endsAt: `${day}T10:00:00Z`, basis: 'smoke' })).id;
  };
  const close = async (shiftId: string): Promise<void> => {
    for (const [status, event] of [['in_progress', 'started'], ['closed', 'closed']]) {
      await transaction(async (c) => {
        await c.query('UPDATE shifts SET status = $2 WHERE id = $1', [shiftId, status]);
        await c.query(`INSERT INTO shift_events (shift_id, event_type, actor_id, reason) VALUES ($1, $2, $3, 'smoke')`, [shiftId, event, arch]);
      });
    }
  };
  const order = async (shiftId: string): Promise<void> => {
    const o = await saveWorkOrder(shiftId, { expectedVersion: 0, reason: 'smoke', items: [{ taskId: task, participantId: null }] }, arch);
    await submitWorkOrder(shiftId, o.versionId, arch);
    await acceptWorkOrder(shiftId, o.versionId, arch);
  };
  const [top, mid, leaf, extra, unrelated] = [await mk(), await mk(), await mk(), await mk(), await mk()];

  eq('1a. посторонний не связывает', await outcome(addChildShift(top, mid, true, outsider)), 'shift_report_forbidden');
  await addChildShift(top, mid, true, arch);
  await addChildShift(mid, leaf, true, arch);
  await addChildShift(top, extra, false, arch);
  eq('1b. цикл', await outcome(addChildShift(leaf, top, true, arch)), 'shift_children_cycle');
  eq('1c. второй родитель', await outcome(addChildShift(unrelated, mid, true, arch)), 'shift_children_pkey');

  await order(top); await order(leaf);
  await close(top); await close(mid);
  eq('1d. после старта набор не меняется', await outcome(addChildShift(top, unrelated, true, arch)), 'shift_children_fixed');
  eq('1e. связь не удалить после старта', (await outcome(query('DELETE FROM shift_children WHERE child_shift_id = $1', [mid]))).includes('shift_children_fixed'), true);
  await buildShiftReport(top, arch);
  await buildShiftReport(mid, arch);
  const partial = await buildAggregateReport(top, arch);
  eq('2a. без отчёта нижнего уровня сводка неполная', [partial.state, partial.snapshot.missing, partial.snapshot.nodes.length], ['partial', [leaf], 4]);
  eq('2b. посторонняя смена той же даты не входит', partial.snapshot.nodes.some((n) => n.shiftId === unrelated), false);
  eq('2c. тот же набор: та же версия', (await buildAggregateReport(top, arch)).id, partial.id);

  await close(leaf);
  await buildShiftReport(leaf, arch);
  eq('3a. новая версия требует причину', (await outcome(buildAggregateReport(top, arch))).includes('причина'), true);
  const full = await buildAggregateReport(top, arch, 'пришёл отчёт нижнего уровня');
  eq('3b. все обязательные учтены', [full.version, full.state], [2, 'complete']);
  eq('3c. задача двух уровней не удвоена', [full.snapshot.tasks.length, full.snapshot.tasks[0]?.shiftIds.length, full.snapshot.tasks[0]?.done], [1, 2, false]);
  const old = (await query<{ state: string }>('SELECT state FROM shift_aggregate_reports WHERE id = $1', [partial.id]))[0];
  eq('3d. прежняя сводка сохранена', old?.state, 'partial');
  eq('3e. сводка неизменяема', (await outcome(query('DELETE FROM shift_aggregate_reports WHERE shift_id = $1', [top]))).includes('work_append_only'), true);
}

main()
  .then(() => { console.log(failed === 0 ? '\nOK: 0 failed' : `\n${failed} failed`); })
  .catch((e) => { failed++; console.error(e); })
  .finally(async () => { await gracefulShutdown(); process.exit(failed === 0 ? 0 : 1); });
