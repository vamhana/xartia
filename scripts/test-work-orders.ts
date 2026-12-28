// Фаза 4, этапы 1-2 — Smoke: наряд смены (миграция 085). История неизменяема, следы остаются.
// Запуск: pnpm tsx scripts/test-work-orders.ts (миграции до 085, seed-base, Redis).
// Кандидат ID: I.9.09.68.

import 'dotenv/config';

import { flush } from '../src/core/audit.js';
import { changeRoster, getCurrentRoster } from '../src/core/work-cells/roster.js';
import { createShift, createWorkCell } from '../src/core/work-cells/service.js';
import { acceptWorkOrder, getWorkOrder, saveWorkOrder, submitWorkOrder } from '../src/core/work-orders/service.js';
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
  refuseProduction('test-work-orders.ts');
  const arch = (await query<{ id: string }>(`SELECT id FROM participants WHERE external_id = 'А00001-1'`))[0]?.id;
  const dirs = await query<{ id: string }>(`SELECT id FROM directions WHERE status = 'active' ORDER BY number LIMIT 2`);
  const direction = dirs[0]?.id;
  const otherDirection = dirs[1]?.id;
  if (!arch || !direction || !otherDirection) { throw new Error('нужны архитектор и два направления (seed-base)'); }
  const coordinator = (await insertSmokeParticipant(direction, `smoke-wo-c-${RUN}`)).id;
  const worker = (await insertSmokeParticipant(direction, `smoke-wo-w-${RUN}`)).id;
  const outsider = (await insertSmokeParticipant(direction, `smoke-wo-o-${RUN}`)).id;

  const mkTask = async (dir: string): Promise<string> => (await query<{ id: string }>(
    `INSERT INTO tasks (external_id, direction_id, description, priority)
     VALUES ($1, $2, 'smoke-wo', (enum_range(NULL::priority_enum))[1]) RETURNING id`,
    [`СМР-2095-${String(1 + rand(12)).padStart(2, '0')}-${String(1 + rand(28)).padStart(2, '0')}-${String(rand(1000)).padStart(3, '0')}`, dir],
  ))[0]?.id as string;
  const task = await mkTask(direction);
  const second = await mkTask(direction);
  const foreign = await mkTask(otherDirection);

  const cell = await createWorkCell(arch, { taskId: task });
  const day = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const shift = (await createShift(arch, { workCellId: cell.id, startsAt: `${day}T06:00:00Z`, endsAt: `${day}T10:00:00Z`, basis: 'smoke' })).id;
  const roster = await getCurrentRoster(shift);
  await changeRoster(arch, shift, {
    expectedVersion: roster.version, reason: 'smoke',
    changes: [{ position: 'coordinator', participantId: coordinator }, { position: 'worker_1', participantId: worker }],
  });

  const draft = (expectedVersion: number, items = [{ taskId: task, participantId: worker as string | null }], actor = coordinator) =>
    saveWorkOrder(shift, { expectedVersion, reason: 'smoke', items }, actor);

  eq('1a. наряда ещё нет', await getWorkOrder(shift), null);
  eq('1b. посторонний не готовит', await outcome(draft(0, undefined, outsider)), 'work_order_forbidden');
  eq('1c. исполнитель не из ростера', await outcome(draft(0, [{ taskId: task, participantId: outsider }])), 'participant_not_in_roster');
  eq('1d. задача чужого направления', await outcome(draft(0, [{ taskId: foreign, participantId: null }])), 'task_not_allowed');
  const v1 = await draft(0);
  eq('1e. черновик не принят сам собой', [v1.version, v1.state, v1.acceptedBy], [1, 'draft', null]);
  eq('1f. принять черновик нельзя', await outcome(acceptWorkOrder(shift, v1.versionId, coordinator)), 'work_order_wrong_state');
  eq('1g. устаревший номер версии', await outcome(draft(0)), 'work_order_version_conflict');

  await submitWorkOrder(shift, v1.versionId, coordinator);
  eq('2a. посторонний не принимает', await outcome(acceptWorkOrder(shift, v1.versionId, outsider)), 'work_order_forbidden');
  const accepted = await acceptWorkOrder(shift, v1.versionId, coordinator);
  eq('2b. принято координатором', [accepted.state, accepted.acceptedBy], ['accepted', coordinator]);
  const again = await acceptWorkOrder(shift, v1.versionId, arch);
  eq('2c. повторное принятие не переписывает автора', [again.acceptedBy, again.acceptedAt], [coordinator, accepted.acceptedAt]);
  await flush();
  const log = await query<{ new_value: { operation: string; would_allow: boolean } }>(
    `SELECT new_value FROM audit_log WHERE action = 'work_orders.shadow_check' AND entity_id = $1`, [v1.versionId]);
  eq('2d. теневая проверка: три действия, строгая бы отклонила',
    [log.map((l) => l.new_value.operation).sort(), log.every((l) => !l.new_value.would_allow)],
    [['accept', 'prepare', 'submit'], true]);

  const changed = await getCurrentRoster(shift);
  await changeRoster(arch, shift, { expectedVersion: changed.version, reason: 'smoke', changes: [{ position: 'worker_2', participantId: outsider }] });
  eq('3a. смена ростера: нужно подтвердить заново', (await getWorkOrder(shift))?.state, 'needs_reconfirmation');
  eq('3b. старую версию принять нельзя', await outcome(acceptWorkOrder(shift, v1.versionId, coordinator)), 'roster_changed');
  const v2 = await draft(1, [{ taskId: task, participantId: worker }, { taskId: second, participantId: outsider }]);
  eq('3c. новая версия на новом ростере', [v2.version, v2.state, v2.items.length, v2.rosterVersionId !== v1.rosterVersionId], [2, 'draft', 2, true]);
  eq('3d. прежнюю версию не трогают', await outcome(submitWorkOrder(shift, v1.versionId, coordinator)), 'work_order_version_conflict');

  const parallel = await Promise.all([outcome(draft(2)), outcome(draft(2))]);
  eq('4a. из двух параллельных сохранений проходит одно', parallel.sort(), ['ok', 'work_order_version_conflict']);
  for (const [label, sql] of [
    ['4b. принятие нельзя переписать', `UPDATE work_order_versions SET accepted_by = '${arch}' WHERE id = '${v1.versionId}'`],
    ['4c. состав принятой версии не дополнить', `INSERT INTO work_order_items (version_id, task_id, sort_order) VALUES ('${v1.versionId}', '${second}', 9)`],
    ['4d. удаление запрещено', `DELETE FROM work_order_versions WHERE id = '${v1.versionId}'`],
    ['4e. TRUNCATE запрещён', 'TRUNCATE work_order_items'],
  ] as const) {
    eq(label, (await outcome(query(sql))).includes('work_order_immutable'), true);
  }
}

main()
  .then(() => { console.log(failed === 0 ? '\nOK: 0 failed' : `\n${failed} failed`); })
  .catch((e) => { failed++; console.error(e); })
  .finally(async () => { await gracefulShutdown(); process.exit(failed === 0 ? 0 : 1); });
