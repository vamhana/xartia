// Фаза 3, этап 5 — Smoke: мандат в позиции ростера, назначения координатора, обязанности (миграция 084).
// Следы остаются (история неизменяема); на каждый запуск новые участник, ячейка и смены.
// Запуск: pnpm tsx scripts/test-coordinator-assignments.ts (миграции до 084, seed-base, Redis).
// Кандидат ID: I.9.09.66 (закрепить в реестре на этапе 7 плана Фазы 3).

import 'dotenv/config';

import {
  cancelCoordinatorAssignment,
  createCoordinatorAssignment,
  listCoordinatorObligations,
  type CoordinatorAssignmentInput,
} from '../src/core/mandates/coordinator-assignments.js';
import type { CoordinatorEligibilityGate } from '../src/core/mandates/coordinator-eligibility-contract.js';
import { acceptCoordinatorMandate, proposeCoordinatorMandate } from '../src/core/mandates/coordinator-mandate.js';
import { changeRoster, getCurrentRoster } from '../src/core/work-cells/roster.js';
import { createShift, createWorkCell } from '../src/core/work-cells/service.js';
import { query } from '../src/lib/db.js';
import { gracefulShutdown } from '../src/lib/shutdown.js';

import { refuseProduction } from './lib/refuse-production.js';

const RUN = Date.now().toString(36);
let failed = 0;
function eq(label: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) === JSON.stringify(expected)) { console.log(`PASS  ${label}`); return; }
  failed++;
  console.log(`FAIL  ${label}  ${JSON.stringify({ actual, expected })}`);
}
/** Причина отказа (details.reason) или сообщение ошибки; 'ok', если отказа не было. */
async function outcome(p: Promise<unknown>): Promise<string> {
  try { await p; return 'ok'; } catch (e) {
    const details = (e as { details?: { reason?: string } }).details;
    return details?.reason ?? (e instanceof Error ? e.message : String(e));
  }
}
const q = async <T extends Record<string, unknown>>(sql: string, p: unknown[] = []): Promise<T[]> => query<T>(sql, p);
const eligible: CoordinatorEligibilityGate = {
  evaluate: (r) => Promise.resolve({ status: 'eligible', reasons: [], evaluatedAt: r.at.toISOString(), snapshot: { gate: 'smoke' } }),
};

async function main(): Promise<void> {
  refuseProduction('test-coordinator-assignments.ts');
  const arch = (await q<{ id: string }>(`SELECT id FROM participants WHERE external_id = 'А00001-1'`))[0]?.id;
  const direction = (await q<{ id: string }>(`SELECT id FROM directions WHERE status = 'active' ORDER BY number LIMIT 1`))[0]?.id;
  if (!arch || !direction) { throw new Error('нужны архитектор и направление (seed-base)'); }
  const holder = (await q<{ id: string }>(
    `INSERT INTO participants (external_id, direction_id, name, phone, phone_hash, password_hash)
     VALUES ($1, $2, $3, $4, $5, 'x') RETURNING id`,
    [`95${String(Date.now() % 1000).padStart(3, '0')}-1`, direction, `smoke-ca-${RUN}`,
      `+700033${String(Date.now() % 100000).padStart(5, '0')}`, `smk-ca-${RUN}`],
  ))[0]?.id as string;
  const newCell = async (): Promise<string> => {
    const task = (await q<{ id: string }>(
      `INSERT INTO tasks (external_id, direction_id, description, priority)
       VALUES ($1, $2, 'smoke-ca', (enum_range(NULL::priority_enum))[1]) RETURNING id`,
      [`СМР-2096-${String(1 + (Math.random() * 12 | 0)).padStart(2, '0')}-${String(1 + (Math.random() * 28 | 0)).padStart(2, '0')}-${String(Math.random() * 1000 | 0).padStart(3, '0')}`, direction],
    ))[0]?.id as string;
    return (await createWorkCell(arch, { taskId: task })).id;
  };
  const cell = await newCell();
  const otherCell = await newCell();

  const scope = { version: 1, directionId: direction, zoneId: `smoke-ca-${RUN}`, cells: { legacyCellIds: [], workCellIds: [cell] } };
  const offer = await proposeCoordinatorMandate(
    { holderId: holder, scope, offerExpiresAt: new Date(Date.now() + 3_600_000).toISOString() }, arch, { gate: eligible });
  const mandate = await acceptCoordinatorMandate(offer.id, holder, { gate: eligible });

  // Смены внутри недельного срока: часы отсчитываются от начала следующих суток UTC.
  const base = Date.parse(new Date(Date.now() + 86_400_000).toISOString().slice(0, 10));
  const at = (h: number): string => new Date(base + h * 3_600_000).toISOString();
  const mkShift = async (workCellId: string, from: number): Promise<string> =>
    (await createShift(arch, { workCellId, startsAt: at(from), endsAt: at(from + 4), basis: 'smoke' })).id;
  const shift = await mkShift(cell, 6);
  const late = await mkShift(cell, 24 * 20);
  const foreign = await mkShift(otherCell, 30);

  const coordinator = async (shiftId: string): Promise<string | null> => {
    const before = await getCurrentRoster(shiftId);
    const after = await changeRoster(arch, shiftId, {
      expectedVersion: before.version, reason: 'smoke', changes: [{ position: 'coordinator', participantId: holder }],
    });
    return after.positions.find((p) => p.positionKey === 'coordinator')?.mandateId ?? null;
  };
  eq('1a. позиция координатора ссылается на мандат', await coordinator(shift), mandate.id);
  eq('1b. смена вне срока мандата: назначение без ссылки', await coordinator(late), null);
  eq('1c. ячейка вне области: назначение без ссылки', await coordinator(foreign), null);
  const forged = await outcome(q(
    `INSERT INTO roster_positions (roster_version_id, position_key, participant_id, mandate_id)
     SELECT id, 'worker_1', $2, $3 FROM roster_versions WHERE shift_id = $1 LIMIT 1`, [shift, holder, mandate.id]));
  eq('1d. прямой SQL: мандат только на позиции координатора', forged.includes('roster_mandate_invalid'), true);

  const prep: CoordinatorAssignmentInput = {
    mandateId: mandate.id, shiftId: shift, kind: 'shift_preparation', startsAt: at(4), endsAt: at(5), reason: 'smoke',
  };
  const make = (over: Partial<CoordinatorAssignmentInput> = {}): Promise<{ id: string }> =>
    createCoordinatorAssignment({ ...prep, ...over }, arch, { gate: eligible });
  eq('2a. боевая проверка по умолчанию отклоняет', await outcome(createCoordinatorAssignment(prep, arch)), 'coordinator_not_eligible');
  eq('2b. окно поверх смены', await outcome(make({ startsAt: at(5), endsAt: at(7) })), 'assignment_window_overlaps_shift');
  eq('2c. подготовка после смены', await outcome(make({ startsAt: at(11), endsAt: at(12) })), 'preparation_must_end_before_shift');
  eq('2d. чужая ячейка', await outcome(make({ shiftId: foreign, startsAt: at(26), endsAt: at(27) })), 'coordinator_assignment_outside_mandate');
  eq('2e. окно за сроком мандата', await outcome(make({ shiftId: late, startsAt: at(24 * 20 - 2), endsAt: at(24 * 20 - 1) })), 'coordinator_assignment_outside_mandate');

  const parallel = await Promise.all([outcome(make()), outcome(make())]);
  eq('3a. из двух параллельных одинаковых проходит одно', parallel.sort(), ['assignment_interval_overlap', 'ok']);
  const cover = await make({ kind: 'signal_coverage', startsAt: at(11), endsAt: at(12) });
  const duties = await listCoordinatorObligations(holder, at(0), at(24));
  eq('3b. обязанности: подготовка, смена, покрытие', duties.map((d) => d.kind),
    ['shift_preparation', 'roster_position', 'signal_coverage']);

  eq('3c. покрытие во время своей смены разрешено',
    await outcome(make({ kind: 'signal_coverage', startsAt: at(7), endsAt: at(8) })), 'ok');
  const worked = await mkShift(await newCell(), 12);
  const roster = await getCurrentRoster(worked);
  await changeRoster(arch, worked, { expectedVersion: roster.version, reason: 'smoke', changes: [{ position: 'worker_1', participantId: holder }] });
  eq('3d. покрытие поверх рабочей позиции отклонено',
    await outcome(make({ kind: 'signal_coverage', startsAt: at(13), endsAt: at(14) })), 'assignment_interval_overlap');

  await cancelCoordinatorAssignment(cover.id, arch, 'smoke');
  eq('4a. отменённое назначение не занимает время', (await listCoordinatorObligations(holder, at(11), at(12))).length, 0);
  eq('4b. повторная отмена невозможна', (await outcome(cancelCoordinatorAssignment(cover.id, arch, 'smoke'))).endsWith('not found'), true);
  for (const [label, sql] of [
    ['4c. правка окна запрещена', `UPDATE coordinator_assignments SET ends_at = ends_at + interval '1 hour' WHERE id = '${cover.id}'`],
    ['4d. удаление запрещено', `DELETE FROM coordinator_assignments WHERE id = '${cover.id}'`],
    ['4e. TRUNCATE запрещён', 'TRUNCATE coordinator_assignments'],
  ] as const) {
    eq(label, (await outcome(q(sql))).includes('coordinator_assignments_immutable'), true);
  }
}

main()
  .then(() => { console.log(failed === 0 ? '\nOK: 0 failed' : `\n${failed} failed`); })
  .catch((e) => { failed++; console.error(e); })
  .finally(async () => { await gracefulShutdown(); process.exit(failed === 0 ? 0 : 1); });
