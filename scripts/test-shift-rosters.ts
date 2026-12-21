// Фаза 2, этап 3 — Smoke: версионированный ростер смены (миграция 078).
//
// Прямой DB-скрипт (без API). Настоящий код сервиса; параллельные сценарии фиксируются
// (иначе блокировки и ограничения не проверить), поэтому остаются следы: задача, рабочие
// ячейки, смены, версии ростера и участники «smoke-roster-N». Они помечены и удаляются
// best-effort в finally; удаление требует суперпользователя БД (версии, позиции и
// подтверждения неизменяемы триггерами). Без суперпользователя следы остаются, и это
// безопасно: смоук ПЕРЕЗАПУСКАЕМ без очистки. Участники переиспользуются по имени, даты смен
// выбираются из окна, где у этих участников ещё нет смен, а фикстуры паспорта (атомы,
// уровни, профиль задачи) создаются внутри транзакции и откатываются. Разовая уборка
// накопленных следов: scripts/cleanup-work-cells-smoke.sql (под суперпользователем).
//
// Проверяет на реальном Postgres:
//   * у новой смены сразу есть версия 1 с шестью явно пустыми позициями;
//   * каждое изменение состава создаёт НОВУЮ версию, прежние версии неизменны,
//     устаревшая expectedVersion отвергается, пустое изменение версий не плодит;
//   * участник не занимает две позиции версии;
//   * подтверждает только координатор этой версии и только текущую версию;
//     изменение после подтверждения даёт неподтверждённую версию;
//   * участник не состоит в текущих ростерах двух пересекающихся смен (смежные [start, end)
//     разрешены; учитывается только текущая версия; отменённые смены не учитываются), в том
//     числе при параллельных назначениях и при переносе смены;
//   * прямой SQL не обходит гарантии (правка и удаление версий, позиций, подтверждений,
//     неполная версия, лишний номер версии, чужое подтверждение, вторая позиция участника);
//   * справка evaluateRosterAgainstTaskPlan описывает покрытие плана задачи тем же контрактом
//     паспорта (пример «англо-русский словарь»), не принимая решений;
//   * прежние cells, cell_members и participants.cell_id не затронуты.
//
// Запуск: pnpm tsx scripts/test-shift-rosters.ts
// Требует применённые миграции (включая 077 и 078) и хотя бы одного участника и одно направление.

import 'dotenv/config';

import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../src/core/errors.js';
import { evaluateRequiredAtom } from '../src/core/passport/requirement-evaluator.js';
import {
  changeRoster,
  confirmRoster,
  evaluateRosterAgainstTaskPlan,
  getCurrentRoster,
  getParticipantAssignment,
  getRosterAt,
  getRosterHistory,
  getRosterVersion,
  listParticipantAssignments,
} from '../src/core/work-cells/roster.js';
import {
  cancelShift,
  createShift,
  createWorkCell,
  rescheduleShift,
} from '../src/core/work-cells/service.js';
import { query, transaction } from '../src/lib/db.js';
import { gracefulShutdown } from '../src/lib/shutdown.js';

import { refuseProduction } from './lib/refuse-production.js';

const MARKER = 'smoke-roster';

let failed = 0;
function pass(label: string): void { console.log(`PASS  ${label}`); }
function fail(label: string, detail: unknown): void {
  failed++;
  console.log(`FAIL  ${label}  ${JSON.stringify(detail)}`);
}
function eq(label: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) === JSON.stringify(expected)) { pass(label); } else { fail(label, { actual, expected }); }
}
async function outcome(p: Promise<unknown>): Promise<{ ok: true } | { ok: false; error: unknown }> {
  try { await p; return { ok: true }; } catch (error) { return { ok: false, error }; }
}
async function expectConflict(label: string, p: Promise<unknown>, reason: string): Promise<void> {
  const r = await outcome(p);
  if (r.ok) { fail(label, 'no error thrown'); return; }
  const got = r.error instanceof ConflictError ? (r.error.details as { reason?: string } | undefined)?.reason : String(r.error);
  eq(label, got, reason);
}
async function expectClass(label: string, p: Promise<unknown>, cls: new (...a: never[]) => Error): Promise<void> {
  const r = await outcome(p);
  if (r.ok) { fail(label, 'no error thrown'); return; }
  if (r.error instanceof cls) { pass(label); } else { fail(label, String(r.error)); }
}
const reasonOf = (r: PromiseSettledResult<unknown>): string | undefined =>
  r.status === 'rejected' && r.reason instanceof ConflictError ? (r.reason.details as { reason?: string })?.reason : undefined;
async function rawError(sql: string, params: unknown[] = []): Promise<string | null> {
  try { await transaction(async (c) => { await c.query(sql, params); }); return null; }
  catch (e) { return e instanceof Error ? e.message : String(e); }
}
const q = async (sql: string, p: unknown[] = []): Promise<any[]> => query(sql, p);

/** Смещение окна дат этого запуска: подбирается после создания участников (см. сценарий). */
let BASE_DAYS = 0;
const dayN = (n: number): string => new Date(Date.parse('2098-04-01T00:00:00Z') + (BASE_DAYS + n) * 86_400_000).toISOString().slice(0, 10);
const at = (day: string, hhmm: string): string => `${day}T${hhmm}:00Z`;

async function counts(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const [k, sql] of [
    ['cells', 'SELECT count(*)::int AS n FROM cells'],
    ['cell_members', 'SELECT count(*)::int AS n FROM cell_members'],
    ['participants_with_cell', 'SELECT count(*)::int AS n FROM participants WHERE cell_id IS NOT NULL'],
  ] as const) { out[k] = ((await q(sql))[0] as { n: number }).n; }
  return out;
}

async function scenario(): Promise<void> {
  const actor = (await q("SELECT id FROM participants WHERE deleted_at IS NULL AND name NOT LIKE 'smoke-roster-%' ORDER BY created_at LIMIT 1"))[0]?.id as string | undefined;
  const direction = (await q('SELECT id FROM directions LIMIT 1'))[0]?.id as string | undefined;
  if (!actor || !direction) { fail('0. есть участник и направление (seed-base, ensure-architect)', { actor, direction }); return; }

  // ── Подготовка: задача, 14 участников, фикстурные атомы и профиль задачи ──
  let taskId = '';
  for (let i = 0; i < 40 && !taskId; i++) {
    const ext = `СМР-2098-${String(1 + (Math.random() * 12 | 0)).padStart(2, '0')}-${String(1 + (Math.random() * 28 | 0)).padStart(2, '0')}-${String(Math.random() * 1000 | 0).padStart(3, '0')}`;
    try {
      taskId = (await q(`INSERT INTO tasks (external_id, direction_id, description, priority)
        VALUES ($1, $2, $3, (enum_range(NULL::priority_enum))[1]) RETURNING id`, [ext, direction, MARKER]))[0].id as string;
    } catch { /* занятый external_id */ }
  }
  if (!taskId) { fail('0. тестовая задача создана', 'не удалось подобрать external_id'); return; }
  const P: string[] = [];
  for (let i = 0; i < 14; i++) {
    const existing = (await q('SELECT id FROM participants WHERE name = $1 AND deleted_at IS NULL ORDER BY created_at LIMIT 1', [`smoke-roster-${i}`]))[0]?.id as string | undefined;
    if (existing) { P.push(existing); continue; }
    for (let t = 0; t < 40; t++) {
      try {
        const salt = `${Date.now().toString(36)}${t}${i}`;
        P.push((await q(
          `INSERT INTO participants (external_id, direction_id, name, phone, phone_hash, password_hash)
           VALUES ($1, $2, $3, $4, $5, 'x') RETURNING id`,
          [`98${String(Math.random() * 1000 | 0).padStart(3, '0')}-1`, direction, `smoke-roster-${i}`, `+7000044${String(Math.random() * 10000 | 0).padStart(4, '0')}`, `smk-roster-${salt}`],
        ))[0].id as string);
        break;
      } catch { /* коллизия external_id/phone, пробуем ещё */ }
    }
  }
  if (P.length < 14) { fail('0. созданы 14 участников', P.length); return; }
  const [p0, p1, p2, p3, p4, p5, p6, p7, p8, p9, p10, p11, p12, p13] = P as [string, string, string, string, string, string, string, string, string, string, string, string, string, string];
  // Следы прежних запусков (участники, смены) могут остаться, поэтому берём окно дат, где у этих участников смен ещё нет.
  let windowFound = false;
  for (let k = 0; k < 2000 && !windowFound; k++) {
    BASE_DAYS = 20 * (1 + (Math.random() * 2000 | 0));
    const clash = ((await q(
      `SELECT count(*)::int AS n FROM roster_positions rp
         JOIN roster_versions rv ON rv.id = rp.roster_version_id JOIN shifts s ON s.id = rv.shift_id
        WHERE rp.participant_id = ANY($1::uuid[]) AND s.starts_at >= $2 AND s.starts_at < $3`,
      [P, `${dayN(-1)}T00:00:00Z`, `${dayN(16)}T00:00:00Z`],
    ))[0] as { n: number }).n;
    windowFound = clash === 0;
  }
  if (!windowFound) { fail('0. найдено свободное окно дат', 'у участников смоука заняты все окна'); return; }
  const legacyBefore = await counts();
  const runStartedAt = ((await q('SELECT clock_timestamp() AS t'))[0].t as Date);
  pass('0. подготовка: задача, 14 участников и свободное окно дат');

  const mkCell = async (): Promise<string> => (await createWorkCell(actor, { taskId })).id;
  const mkShift = async (cell: string, day: string, from: string, to: string): Promise<string> =>
    (await createShift(actor, { workCellId: cell, startsAt: at(day, from), endsAt: at(day, to), basis: 'смоук ростера' })).id;

  // ── 1. Новая смена: версия 1, шесть явно пустых позиций ─────────────
  const cell1 = await mkCell();
  const s1 = await mkShift(cell1, dayN(0), '00:00', '04:00');
  const r1 = await getCurrentRoster(s1);
  eq('1a. у смены сразу есть версия 1, текущая, без подтверждения', [r1.version, r1.isCurrent, r1.confirmation], [1, true, null]);
  eq('1b. все шесть позиций присутствуют явно и не заполнены', [r1.positions.map((p) => p.positionKey), r1.positions.every((p) => p.participantId === null)],
    [['coordinator', 'worker_1', 'worker_2', 'worker_3', 'worker_4', 'worker_5'], true]);
  eq('1c. точный состав и дефицит: пять свободных рабочих, нет координатора', r1.summary, {
    coordinatorFilled: false, filledWorkers: 0, vacantWorkers: 5,
    vacantPositions: ['coordinator', 'worker_1', 'worker_2', 'worker_3', 'worker_4', 'worker_5'],
  });
  eq('1d. фиктивных участников нет: в БД шесть строк с NULL', ((await q('SELECT count(*)::int AS n FROM roster_positions WHERE roster_version_id = $1 AND participant_id IS NULL', [r1.id]))[0] as { n: number }).n, 6);

  // ── 2. Изменение состава создаёт новую неизменяемую версию ───────────
  const r2 = await changeRoster(actor, s1, { expectedVersion: 1, reason: 'первичный состав', changes: [
    { position: 'coordinator', participantId: p0 }, { position: 'worker_1', participantId: p1 }, { position: 'worker_2', participantId: p2 },
  ] });
  eq('2a. создана версия 2: автор, причина, состав', [r2.version, r2.createdBy === actor, r2.reason, r2.positions.map((p) => p.participantId)], [2, true, 'первичный состав', [p0, p1, p2, null, null, null]]);
  eq('2b. сводка: координатор есть, 2 из 5 рабочих заняты', [r2.summary.coordinatorFilled, r2.summary.filledWorkers, r2.summary.vacantWorkers], [true, 2, 3]);
  const r1again = await getRosterVersion(s1, 1);
  eq('2c. версия 1 не изменилась (неизменяемый снимок)', r1again.positions.map((p) => p.participantId), [null, null, null, null, null, null]);
  eq('2d. версия 1 перестала быть текущей', [r1again.isCurrent, (await getCurrentRoster(s1)).version], [false, 2]);
  await expectConflict('2e. устаревшая expectedVersion отвергается: roster_version_conflict', changeRoster(actor, s1, { expectedVersion: 1, reason: 'поздно', changes: [{ position: 'worker_3', participantId: p3 }] }), 'roster_version_conflict');
  const noop = await changeRoster(actor, s1, { expectedVersion: 2, reason: 'без изменений', changes: [{ position: 'worker_1', participantId: p1 }] });
  eq('2f. изменение без эффекта не создаёт версию', [noop.version, ((await q('SELECT count(*)::int AS n FROM roster_versions WHERE shift_id = $1', [s1]))[0] as { n: number }).n], [2, 2]);
  await expectClass('2g. один участник на двух позициях отвергается (ValidationError)', changeRoster(actor, s1, { expectedVersion: 2, reason: 'x', changes: [{ position: 'worker_3', participantId: p1 }] }), ValidationError);
  await expectClass('2h. неизвестная позиция отвергается', changeRoster(actor, s1, { expectedVersion: 2, reason: 'x', changes: [{ position: 'worker_6', participantId: p3 }] }), ValidationError);
  await expectClass('2i. пустая причина отвергается', changeRoster(actor, s1, { expectedVersion: 2, reason: ' ', changes: [{ position: 'worker_3', participantId: p3 }] }), ValidationError);

  // ── 3. Снятие участника, причина незаполненности ─────────────────────
  const r3 = await changeRoster(actor, s1, { expectedVersion: 2, reason: 'p2 заболел', changes: [{ position: 'worker_2', participantId: null, vacancyReason: 'заболел' }] });
  eq('3a. позиция освобождена явно, причина сохранена, позиция не исчезла', [r3.positions.find((p) => p.positionKey === 'worker_2')?.participantId, r3.positions.find((p) => p.positionKey === 'worker_2')?.vacancyReason, r3.positions.length], [null, 'заболел', 6]);
  const hist = await getRosterHistory(s1);
  eq('3b. история: версии 1, 2, 3 с изменениями относительно предыдущей', hist.map((h) => [h.version, h.changes.map((c) => `${c.positionKey}:${c.fromParticipantId === null ? '-' : 'x'}>${c.toParticipantId === null ? '-' : 'x'}`)]),
    [[1, []], [2, ['coordinator:->x', 'worker_1:->x', 'worker_2:->x']], [3, ['worker_2:x>-']]]);

  // ── 4. Подтверждение координатором ───────────────────────────────────
  await expectClass('4a. подтвердить может только координатор версии: не координатор получает Forbidden', confirmRoster(p1, s1, 3), ForbiddenError);
  const c3 = await confirmRoster(p0, s1, 3);
  eq('4b. координатор подтвердил версию 3', [c3.confirmation?.confirmedBy === p0, c3.isCurrent], [true, true]);
  const c3again = await confirmRoster(p0, s1, 3);
  eq('4c. повторное подтверждение идемпотентно (та же запись)', c3again.confirmation?.id, c3.confirmation?.id);
  const r4 = await changeRoster(actor, s1, { expectedVersion: 3, reason: 'добавили worker_2', changes: [{ position: 'worker_2', participantId: p4 }] });
  eq('4d. изменение после подтверждения даёт новую версию без подтверждения', [r4.version, r4.confirmation], [4, null]);
  eq('4e. подтверждение версии 3 сохранилось', (await getRosterVersion(s1, 3)).confirmation?.confirmedBy === p0, true);
  await expectConflict('4f. неактуальную версию подтвердить нельзя: roster_confirmation_invalid', confirmRoster(p0, s1, 2), 'roster_confirmation_invalid');
  const noCoord = await mkShift(await mkCell(), dayN(1), '00:00', '04:00');
  await expectClass('4g. без координатора подтвердить нельзя (Forbidden)', confirmRoster(p5, noCoord, 1), ForbiddenError);

  // ── 5. Конфликты по времени между сменами ────────────────────────────
  const cellA = await mkCell(); const cellB = await mkCell(); const cellC = await mkCell();
  const sA = await mkShift(cellA, dayN(2), '00:00', '04:00');
  const sB = await mkShift(cellB, dayN(2), '00:00', '04:00');
  const sC = await mkShift(cellC, dayN(2), '06:00', '10:00');
  await changeRoster(actor, sA, { expectedVersion: 1, reason: 'a', changes: [{ position: 'worker_1', participantId: p6 }] });
  await expectConflict('5a. участник из смены A в пересекающейся смене B (другая ячейка): roster_time_conflict', changeRoster(actor, sB, { expectedVersion: 1, reason: 'b', changes: [{ position: 'worker_1', participantId: p6 }] }), 'roster_time_conflict');
  const okC = await changeRoster(actor, sC, { expectedVersion: 1, reason: 'c', changes: [{ position: 'worker_1', participantId: p6 }] });
  eq('5b. соседний слот [06:00,10:00) после [00:00,04:00) не конфликтует (между слотами два часа)', okC.positions[1]?.participantId, p6);
  await changeRoster(actor, sA, { expectedVersion: 2, reason: 'добавили p5', changes: [{ position: 'worker_2', participantId: p5 }] });
  await changeRoster(actor, sA, { expectedVersion: 3, reason: 'сняли p5', changes: [{ position: 'worker_2', participantId: null, vacancyReason: 'перевод' }] });
  const okB = await changeRoster(actor, sB, { expectedVersion: 1, reason: 'b', changes: [{ position: 'worker_1', participantId: p5 }] });
  eq('5c. p5 был в прежней версии A, но не в текущей: в пересекающуюся B его поставить можно (учитывается только текущая версия)', okB.positions[1]?.participantId, p5);
  await expectConflict('5d. координатором пересекающейся смены тот же участник тоже нельзя: roster_time_conflict', changeRoster(actor, sB, { expectedVersion: 2, reason: 'x', changes: [{ position: 'coordinator', participantId: p6 }] }), 'roster_time_conflict');

  const cellD = await mkCell(); const cellE = await mkCell();
  const sD = await mkShift(cellD, dayN(3), '00:00', '04:00');
  const sE = await mkShift(cellE, dayN(3), '00:00', '04:00');
  await changeRoster(actor, sD, { expectedVersion: 1, reason: 'd', changes: [{ position: 'worker_1', participantId: p7 }] });
  await cancelShift(actor, sD, 'смена отменена');
  const okE = await changeRoster(actor, sE, { expectedVersion: 1, reason: 'e', changes: [{ position: 'worker_1', participantId: p7 }] });
  eq('5e. ростер отменённой смены конфликта не создаёт', okE.positions[1]?.participantId, p7);
  await expectConflict('5f. в отменённой смене ростер изменить нельзя: roster_shift_not_planned', changeRoster(actor, sD, { expectedVersion: 2, reason: 'x', changes: [{ position: 'worker_2', participantId: p8 }] }), 'roster_shift_not_planned');
  await expectConflict('5g. в отменённой смене подтвердить нельзя', confirmRoster(p7, sD, 2), 'roster_confirmation_invalid');

  // перенос смены не должен создавать конфликт у участников её ростера
  const cellF = await mkCell(); const cellG = await mkCell();
  const sF = await mkShift(cellF, dayN(4), '00:00', '04:00');
  const sG = await mkShift(cellG, dayN(4), '12:00', '16:00');
  await changeRoster(actor, sF, { expectedVersion: 1, reason: 'f', changes: [{ position: 'worker_1', participantId: p8 }] });
  await changeRoster(actor, sG, { expectedVersion: 1, reason: 'g', changes: [{ position: 'worker_1', participantId: p8 }] });
  await expectConflict('5h. перенос смены в пересечение с другой сменой участника отвергнут: roster_time_conflict', rescheduleShift(actor, sG, { startsAt: at(dayN(4), '00:00'), endsAt: at(dayN(4), '04:00'), reason: 'перенос в слот другой смены участника' }), 'roster_time_conflict');
  const sGnow = await q('SELECT starts_at FROM shifts WHERE id = $1', [sG]);
  eq('5i. после отклонённого переноса смена не изменилась', (sGnow[0].starts_at as Date).toISOString(), at(dayN(4), '12:00').replace('Z', '.000Z'));
  const moved = await rescheduleShift(actor, sG, { startsAt: at(dayN(4), '06:00'), endsAt: at(dayN(4), '10:00'), reason: 'безопасный перенос' });
  eq('5j. перенос в свободный слот проходит', moved.startsAt, at(dayN(4), '06:00').replace('Z', '.000Z'));

  // ── 6. Конкурентность ────────────────────────────────────────────────
  const cells6 = await Promise.all(Array.from({ length: 6 }, () => mkCell()));
  const shifts6 = [];
  for (const c of cells6) { shifts6.push(await mkShift(c, dayN(5), '00:00', '04:00')); }
  const race = await Promise.allSettled(shifts6.map((s, i) => changeRoster(actor, s, { expectedVersion: 1, reason: `гонка ${i}`, changes: [{ position: 'worker_1', participantId: p9 }] })));
  eq('6a. один участник одновременно в 6 пересекающихся сменах: ровно 1 успех, 5 roster_time_conflict',
    [race.filter((r) => r.status === 'fulfilled').length, race.filter((r) => reasonOf(r) === 'roster_time_conflict').length], [1, 5]);
  eq('6b. в БД участник состоит ровно в одном текущем ростере этих смен',
    ((await q(`SELECT count(*)::int AS n FROM roster_positions rp JOIN roster_versions rv ON rv.id = rp.roster_version_id
               WHERE rp.participant_id = $1 AND rv.shift_id = ANY($2::uuid[]) AND rv.version = 2`, [p9, shifts6]))[0] as { n: number }).n, 1);

  const cellH = await mkCell(); const sH = await mkShift(cellH, dayN(6), '00:00', '04:00');
  const two = await Promise.allSettled([
    changeRoster(actor, sH, { expectedVersion: 1, reason: 'A', changes: [{ position: 'worker_1', participantId: p10 }] }),
    changeRoster(actor, sH, { expectedVersion: 1, reason: 'B', changes: [{ position: 'worker_2', participantId: p11 }] }),
  ]);
  eq('6c. два параллельных изменения одной версии: один успех, один roster_version_conflict, версий ровно 2',
    [two.filter((r) => r.status === 'fulfilled').length, two.filter((r) => reasonOf(r) === 'roster_version_conflict').length, ((await q('SELECT count(*)::int AS n FROM roster_versions WHERE shift_id = $1', [sH]))[0] as { n: number }).n], [1, 1, 2]);

  const cellI = await mkCell(); const sI = await mkShift(cellI, dayN(7), '00:00', '04:00');
  await changeRoster(actor, sI, { expectedVersion: 1, reason: 'i', changes: [{ position: 'coordinator', participantId: p12 }, { position: 'worker_1', participantId: p13 }] });
  const confs = await Promise.allSettled(Array.from({ length: 4 }, () => confirmRoster(p12, sI, 2)));
  eq('6d. 4 параллельных подтверждения одной версии: все успешны, запись подтверждения одна',
    [confs.every((r) => r.status === 'fulfilled'), ((await q('SELECT count(*)::int AS n FROM roster_confirmations WHERE roster_version_id = (SELECT id FROM roster_versions WHERE shift_id = $1 AND version = 2)', [sI]))[0] as { n: number }).n], [true, 1]);
  const cellJ = await mkCell(); const sJ = await mkShift(cellJ, dayN(8), '00:00', '04:00');
  await changeRoster(actor, sJ, { expectedVersion: 1, reason: 'j', changes: [{ position: 'coordinator', participantId: p3 }, { position: 'worker_1', participantId: p4 }] });
  const mix = await Promise.allSettled([
    confirmRoster(p3, sJ, 2),
    changeRoster(actor, sJ, { expectedVersion: 2, reason: 'параллельное изменение', changes: [{ position: 'worker_2', participantId: p5 }] }),
  ]);
  const curJ = await getCurrentRoster(sJ);
  const confCountJ = ((await q('SELECT count(*)::int AS n FROM roster_confirmations rc JOIN roster_versions rv ON rv.id = rc.roster_version_id WHERE rv.shift_id = $1', [sJ]))[0] as { n: number }).n;
  eq('6e. подтверждение и изменение одновременно: итоговая текущая версия 3 без подтверждения, подтверждений не больше одной',
    [mix[1]?.status, curJ.version, curJ.confirmation, confCountJ <= 1], ['fulfilled', 3, null, true]);

  // ── 7. Прямой SQL не обходит гарантии ────────────────────────────────
  const v1id = r1.id;
  const posOfV2 = (await q('SELECT id FROM roster_positions WHERE roster_version_id = (SELECT id FROM roster_versions WHERE shift_id = $1 AND version = 2) LIMIT 1', [s1]))[0].id as string;
  const confId = c3.confirmation?.id as string;
  const msg = async (label: string, sql: string, params: unknown[], prefix: string): Promise<void> => {
    const m = await rawError(sql, params);
    if (m?.startsWith(prefix)) { pass(label); } else { fail(label, { получено: m }); }
  };
  await msg('7a. править позицию нельзя: work_append_only', "UPDATE roster_positions SET participant_id = NULL WHERE id = $1", [posOfV2], 'work_append_only');
  await msg('7b. удалять позицию нельзя: work_append_only', 'DELETE FROM roster_positions WHERE id = $1', [posOfV2], 'work_append_only');
  await msg('7c. править версию нельзя: work_append_only', "UPDATE roster_versions SET reason = 'x' WHERE id = $1", [v1id], 'work_append_only');
  await msg('7d. удалять версию нельзя: work_append_only', 'DELETE FROM roster_versions WHERE id = $1', [v1id], 'work_append_only');
  await msg('7e. править подтверждение нельзя: work_append_only', 'UPDATE roster_confirmations SET confirmed_by = $2 WHERE id = $1', [confId, p1], 'work_append_only');
  await msg('7f. удалять подтверждение нельзя: work_append_only', 'DELETE FROM roster_confirmations WHERE id = $1', [confId], 'work_append_only');
  await msg('7g. TRUNCATE позиций нельзя: work_append_only', 'TRUNCATE roster_positions', [], 'work_append_only');
  await msg('7h. TRUNCATE подтверждений нельзя: work_append_only', 'TRUNCATE roster_confirmations', [], 'work_append_only');
  await msg('7i. TRUNCATE версий CASCADE нельзя: work_append_only', 'TRUNCATE roster_versions CASCADE', [], 'work_append_only');
  await msg('7j. версия с пропуском номера: roster_version_conflict',
    "INSERT INTO roster_versions (shift_id, version, created_by, reason) VALUES ($1, 9, $2, 'x')", [s1, actor], 'roster_version_conflict');
  await msg('7k. неполная версия (две позиции) не фиксируется: roster_incomplete',
    `WITH v AS (INSERT INTO roster_versions (shift_id, version, created_by, reason) VALUES ($1, 5, $2, 'x') RETURNING id)
     INSERT INTO roster_positions (roster_version_id, position_key) SELECT id, k FROM v, (VALUES ('coordinator'), ('worker_1')) t(k)`, [s1, actor], 'roster_incomplete');
  await msg('7l. подтверждение не координатором напрямую: roster_confirmation_invalid',
    'INSERT INTO roster_confirmations (roster_version_id, confirmed_by) VALUES ((SELECT id FROM roster_versions WHERE shift_id = $1 AND version = 4), $2)', [s1, p1], 'roster_confirmation_invalid');
  await msg('7m. подтверждение неактуальной версии напрямую: roster_confirmation_invalid',
    'INSERT INTO roster_confirmations (roster_version_id, confirmed_by) VALUES ((SELECT id FROM roster_versions WHERE shift_id = $1 AND version = 1), $2)', [s1, p0], 'roster_confirmation_invalid');
  await msg('7n. новая версия с одним участником на двух позициях: уникальный индекс',
    `WITH v AS (INSERT INTO roster_versions (shift_id, version, created_by, reason) VALUES ($1, 5, $2, 'x') RETURNING id)
     INSERT INTO roster_positions (roster_version_id, position_key, participant_id)
     SELECT id, k, $3::uuid FROM v, (VALUES ('worker_1'), ('worker_2')) t(k)`, [s1, actor, p5], 'duplicate key value violates unique constraint "uq_roster_positions_participant"');
  await msg('7o. неверный ключ позиции отвергнут', "INSERT INTO roster_positions (roster_version_id, position_key) VALUES ($1, 'otk')", [v1id], 'new row for relation "roster_positions" violates check constraint');
  await msg('7p. причина незаполненности у занятой позиции отвергнута (roster_positions_vacancy)',
    "INSERT INTO roster_positions (roster_version_id, position_key, participant_id, vacancy_reason) VALUES ($1, 'worker_5', $2, 'x')", [v1id, p1], 'new row for relation "roster_positions" violates check constraint "roster_positions_vacancy"');
  eq('7q. отклонённые обходы ничего не изменили: версий у смены s1 по-прежнему 4', ((await q('SELECT count(*)::int AS n FROM roster_versions WHERE shift_id = $1', [s1]))[0] as { n: number }).n, 4);

  // ── 8. Интеграция с Фазой 1: покрытие плана задачи (пример «словарь») ─
  // Фикстуры паспорта (атомы, уровни, профиль задачи), смена и ростер создаются ВНУТРИ транзакции
  // и откатываются: в каталоге атомов и в паспортах ничего не остаётся. Сервисы работают на этом же
  // клиенте (ctx.client), поэтому видят непринятые данные.
  class Rollback extends Error {}
  try {
    await transaction(async (client) => {
      const ctx = { client };
      const cq = async (sql: string, params: unknown[] = []): Promise<any[]> => (await client.query(sql, params)).rows;
      const atoms = [['CYB.ATOM.9201', 'английский'], ['CYB.ATOM.9202', 'русский'], ['CYB.ATOM.9203', 'фиксация'], ['CYB.ATOM.9204', 'координация']];
      for (const [id, nm] of atoms) {
        await cq(`INSERT INTO competency_atoms (atom_id, cluster, name, definition, assessment_criteria, dimension_applicability, freshness_policy, status, version)
                  VALUES ($1, 'software_development', $2, 'определение', $3, $4, $5, 'approved', '0.1.0')
                  ON CONFLICT (atom_id) DO UPDATE SET status = 'approved', assessment_criteria = EXCLUDED.assessment_criteria,
                    dimension_applicability = EXCLUDED.dimension_applicability, freshness_policy = EXCLUDED.freshness_policy`,
        [id, `smoke ${nm}`, JSON.stringify({ status: 'approved', P: 'критерий' }), JSON.stringify({ P: { state: 'applicable' } }), JSON.stringify({ content_change_rate: 'medium', practice_review_policy: 'P12M' })]);
      }
      const level = async (who: string, atom: string, lvl: number): Promise<void> => {
        await cq(`INSERT INTO person_atom_states (participant_id, atom_id, dimension, level, status) VALUES ($1, $2, 'P', $3, 'confirmed')
                  ON CONFLICT (participant_id, atom_id, dimension) DO UPDATE SET level = EXCLUDED.level, status = 'confirmed'`, [who, atom, lvl]);
        await cq("INSERT INTO passport_assessments (participant_id, atom_id, dimension, level, method, assessor_id, status) VALUES ($1, $2, 'P', $3, 'smoke', $4, 'active')", [who, atom, lvl, actor]);
      };
      const [EN, RU, REC, CO] = atoms.map((a) => a[0] as string) as [string, string, string, string];
      const pEN = p0; const pRU = p1; const pREC = p2; const pCO = p3;
      await level(pEN, EN, 9); await level(pEN, RU, 5);
      await level(pRU, RU, 9); await level(pRU, EN, 5);
      await level(pREC, REC, 7);
      await level(pCO, EN, 9); await level(pCO, RU, 9); await level(pCO, REC, 7); await level(pCO, CO, 7);
      const required = [
        { atom_id: EN, role: 'executor', min: { P: 9 } }, { atom_id: RU, role: 'executor', min: { P: 5 } },
        { atom_id: REC, role: 'executor', min: { P: 5 } }, { atom_id: CO, role: 'executor', min: { P: 5 } },
      ];
      await cq("INSERT INTO task_profiles (task_id, created_by, required_atoms, permit_ids, status) VALUES ($1, $2, $3::jsonb, '[]'::jsonb, 'active')", [taskId, actor, JSON.stringify(required)]);
      const cellK = (await createWorkCell(actor, { taskId }, ctx)).id;
      const sK = (await createShift(actor, { workCellId: cellK, startsAt: at(dayN(9), '00:00'), endsAt: at(dayN(9), '04:00'), basis: 'смоук ростера' }, ctx)).id;
      await changeRoster(actor, sK, { expectedVersion: 1, reason: 'состав для словаря', changes: [
        { position: 'coordinator', participantId: pCO }, { position: 'worker_1', participantId: pEN },
        { position: 'worker_2', participantId: pRU }, { position: 'worker_3', participantId: pREC },
      ] }, ctx);
      const cov = await evaluateRosterAgainstTaskPlan(sK, ctx);
      const posCov = (k: string) => cov.positions.find((p) => p.positionKey === k);
      eq('8a. профиль задачи найден, справка только описательная', [cov.profile?.requiredAtomIds, cov.advisory, cov.rosterVersion], [[EN, RU, REC, CO], true, 2]);
      eq('8b. координатор покрывает весь план без пробелов', posCov('coordinator')?.atoms.map((a) => a.gap), [null, null, null, null]);
      eq('8c. «английский 9 + русский 5»: покрывает английский и русский, не покрывает фиксацию и координацию',
        posCov('worker_1')?.atoms.map((a) => a.gap === null), [true, true, false, false]);
      eq('8d. «русский 9 + английский 5»: по английскому ниже минимума (P: below_minimum)',
        posCov('worker_2')?.atoms[0]?.gap?.dimensionReasons, { P: 'below_minimum' });
      eq('8e. тот, кто только фиксирует, не покрывает остальные атомы плана (not_assessed)',
        posCov('worker_3')?.atoms.map((a) => a.gap?.dimensionReasons ?? null), [{ P: 'not_assessed' }, { P: 'not_assessed' }, null, { P: 'not_assessed' }]);
      eq('8f. свободные позиции: участника нет, пробелов не придумано', [posCov('worker_4')?.participantId, posCov('worker_4')?.atoms, posCov('worker_5')?.permitGap], [null, [], null]);
      const directGap = evaluateRequiredAtom(required[0] as never, { atom_id: EN, status: 'approved', assessment_criteria: { status: 'approved', P: 'критерий' }, dimension_applicability: { P: { state: 'applicable' } }, freshness_policy: { content_change_rate: 'medium', practice_review_policy: 'P12M' } } as never,
        new Map([['P', { dimension: 'P', level: 5, status: 'confirmed', assessedAt: new Date() }]]) as never, new Date());
      eq('8g. результат совпадает с прямым вызовом evaluateRequiredAtom (один контракт паспорта)', posCov('worker_2')?.atoms[0]?.gap, JSON.parse(JSON.stringify(directGap)));
      const cellL = (await createWorkCell(actor, { taskId }, ctx)).id;
      const sL = (await createShift(actor, { workCellId: cellL, startsAt: at(dayN(10), '00:00'), endsAt: at(dayN(10), '04:00'), basis: 'смоук ростера' }, ctx)).id;
      await cq('DELETE FROM task_profiles WHERE task_id = $1', [taskId]);
      eq('8h. у задачи нет профиля: справка возвращает profile = null без ошибки', (await evaluateRosterAgainstTaskPlan(sL, ctx)).profile, null);
      throw new Rollback();
    });
  } catch (e) {
    if (!(e instanceof Rollback)) { throw e; }
  }
  eq('8i. фикстуры паспорта откатились: в каталоге атомов и в паспортах следов нет',
    [((await q("SELECT count(*)::int AS n FROM task_profiles WHERE task_id = $1", [taskId]))[0] as { n: number }).n,
     ((await q("SELECT count(*)::int AS n FROM passport_assessments WHERE method = 'smoke' AND created_at >= $1", [runStartedAt]))[0] as { n: number }).n], [0, 0]);

  // ── 10. Состав смены на момент времени (ТЗ §3.7, миграция 079) ──────
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  const dbNow = async (): Promise<string> => ((await q('SELECT clock_timestamp() AS t'))[0].t as Date).toISOString();
  const tBefore = await dbNow(); await sleep(15);
  const cellT = await mkCell(); const sT = await mkShift(cellT, dayN(11), '00:00', '04:00');
  await sleep(15); const t0 = await dbNow(); await sleep(15);
  await changeRoster(actor, sT, { expectedVersion: 1, reason: 'v2', changes: [{ position: 'coordinator', participantId: p0 }, { position: 'worker_1', participantId: p1 }] });
  await sleep(15); const t1 = await dbNow(); await sleep(15);
  await changeRoster(actor, sT, { expectedVersion: 2, reason: 'v3', changes: [{ position: 'worker_1', participantId: p2 }] });
  await sleep(15); const t2 = await dbNow(); await sleep(15);
  await confirmRoster(p0, sT, 3);
  await sleep(15); const t3 = await dbNow(); await sleep(15);
  await changeRoster(actor, sT, { expectedVersion: 3, reason: 'v4', changes: [{ position: 'worker_2', participantId: p3 }] });
  await sleep(15); const t4 = await dbNow();
  const ids = (r: { positions: Array<{ participantId: string | null }> } | null): Array<string | null> | null => (r ? r.positions.map((p) => p.participantId) : null);
  eq('10a. до создания смены и первой версии состава не было: null', await getRosterAt(sT, tBefore), null);
  eq('10b. очень давний момент: null', await getRosterAt(sT, '1999-01-01T00:00:00Z'), null);
  const at0 = await getRosterAt(sT, t0);
  eq('10c. на момент t0 действует версия 1: все позиции пусты', [at0?.version, ids(at0)?.every((x) => x === null)], [1, true]);
  const at1 = await getRosterAt(sT, t1);
  eq('10d. на t1 действует версия 2: координатор p0, worker_1 p1, без подтверждения', [at1?.version, ids(at1), at1?.asOf.confirmedAtInstant], [2, [p0, p1, null, null, null, null], false]);
  const at2 = await getRosterAt(sT, t2);
  eq('10e. на t2 версия 3: worker_1 уже p2; подтверждение ещё не случилось', [at2?.version, at2?.positions[1]?.participantId, at2?.asOf.confirmedAtInstant], [3, p2, false]);
  eq('10f. то же состояние версии 3 сейчас подтверждено, но «на t2» оно не было (подтверждение восстанавливается по времени)', (await getRosterVersion(sT, 3)).confirmation !== null, true);
  const at3 = await getRosterAt(sT, t3);
  eq('10g. на t3 версия 3 уже подтверждена', [at3?.version, at3?.asOf.confirmedAtInstant], [3, true]);
  const at4 = await getRosterAt(sT, t4);
  eq('10h. на t4 версия 4 (текущая), validUntil отсутствует', [at4?.version, at4?.isCurrent, at4?.asOf.validUntil], [4, true, null]);
  eq('10i. далёкое будущее: текущая версия', (await getRosterAt(sT, '2999-01-01T00:00:00Z'))?.version, 4);
  const hist10 = await getRosterHistory(sT);
  eq('10j. время версий строго возрастает вместе с номерами', hist10.every((h, i) => i === 0 || new Date(h.createdAt).getTime() > new Date(hist10[i - 1]!.createdAt).getTime()), true);
  eq('10k. validUntil версии 2 равен времени создания версии 3', [at1?.asOf.validUntil, at1?.asOf.validFrom === hist10[1]?.createdAt], [hist10[2]?.createdAt, true]);
  const v3Time = new Date(hist10[2]!.createdAt).getTime();
  eq('10l. вокруг момента создания версии 3: за 5 мс до неё действует версия 2, через 5 мс версия 3',
    [(await getRosterAt(sT, new Date(v3Time - 5).toISOString()))?.version, (await getRosterAt(sT, new Date(v3Time + 5).toISOString()))?.version], [2, 3]);
  await expectClass('10m. момент без смещения отвергнут (ValidationError)', getRosterAt(sT, '2098-05-01T00:00:00'), ValidationError);
  await expectClass('10n. неизвестная смена: NotFound', getRosterAt('00000000-0000-4000-8000-000000000000', t1), NotFoundError);

  const asg = async (pid: string, at?: string): Promise<unknown> => {
    const a = await getParticipantAssignment(sT, pid, at);
    return a ? [a.positionKey, a.rosterVersion, a.rosterConfirmed] : null;
  };
  eq('10o. назначение на момент: p1 на t1 стоял на worker_1 (версия 2)', await asg(p1, t1), ['worker_1', 2, false]);
  eq('10p. p1 на t2 уже не в ростере: null', await asg(p1, t2), null);
  eq('10q. p2 на t2 на worker_1 без подтверждения, на t3 с подтверждением', [await asg(p2, t2), await asg(p2, t3)], [['worker_1', 3, false], ['worker_1', 3, true]]);
  eq('10r. без указания момента берётся текущий состав: p3 на worker_2 (версия 4)', await asg(p3), ['worker_2', 4, false]);
  eq('10s. человек, которого в смене не было, не найден', await asg(p13), null);
  const asgFull = await getParticipantAssignment(sT, p0, t4);
  eq('10t. назначение несёт смену: интервал, ячейку и статус', [asgFull?.workCellId === cellT, asgFull?.shiftStartsAt, asgFull?.shiftStatus], [true, at(dayN(11), '00:00').replace('Z', '.000Z'), 'planned']);

  // текущие назначения участника (окна, отменённые смены, снятые участники)
  const cellU = await mkCell(); const cellV = await mkCell(); const cellW = await mkCell(); const cellX = await mkCell();
  const sU = await mkShift(cellU, dayN(12), '00:00', '04:00');
  const sV = await mkShift(cellV, dayN(13), '00:00', '04:00');
  const sW = await mkShift(cellW, dayN(13), '12:00', '16:00');
  const sX = await mkShift(cellX, dayN(14), '00:00', '04:00');
  await changeRoster(actor, sU, { expectedVersion: 1, reason: 'u', changes: [{ position: 'worker_1', participantId: p13 }] });
  await changeRoster(actor, sV, { expectedVersion: 1, reason: 'v', changes: [{ position: 'worker_1', participantId: p13 }] });
  await cancelShift(actor, sV, 'смена отменена');
  await changeRoster(actor, sW, { expectedVersion: 1, reason: 'w', changes: [{ position: 'worker_1', participantId: p13 }] });
  await changeRoster(actor, sW, { expectedVersion: 2, reason: 'снимаем', changes: [{ position: 'worker_1', participantId: null, vacancyReason: 'ушёл' }] });
  await changeRoster(actor, sX, { expectedVersion: 1, reason: 'x', changes: [{ position: 'coordinator', participantId: p12 }, { position: 'worker_2', participantId: p13 }] });
  await confirmRoster(p12, sX, 2);
  const win = { from: at(dayN(12), '00:00'), to: at(dayN(15), '00:00') };
  const shiftsOf = (l: Array<{ shiftId: string }>): string[] => l.map((a) => a.shiftId);
  const list = await listParticipantAssignments(p13, win);
  eq('10u. текущие назначения в окне: только действующие, по возрастанию начала (отменённая и снятая не показаны)', shiftsOf(list), [sU, sX]);
  eq('10v. позиция, версия и подтверждение у каждого назначения', list.map((a) => [a.positionKey, a.rosterVersion, a.rosterConfirmed]), [['worker_1', 2, false], ['worker_2', 2, true]]);
  eq('10w. includeCancelled показывает отменённую смену', shiftsOf(await listParticipantAssignments(p13, { ...win, includeCancelled: true })), [sU, sV, sX]);
  eq('10x. окно сужает выбор: после конца первой смены остаётся одна', shiftsOf(await listParticipantAssignments(p13, { from: at(dayN(12), '05:00'), to: win.to })), [sX]);
  eq('10y. окно с границей ровно в начале смены не включает её ([from, to))', shiftsOf(await listParticipantAssignments(p13, { from: at(dayN(11), '00:00'), to: at(dayN(12), '00:00') })), []);
  await expectClass('10z. неизвестный участник: NotFound', listParticipantAssignments('00000000-0000-4000-8000-000000000000', win), NotFoundError);

  // время версии назначает БД: явно переданное прошлое значение не может нарушить порядок
  const lastBefore = (await q('SELECT max(created_at) AS t FROM roster_versions WHERE shift_id = $1', [sT]))[0].t as Date;
  const rawVersion = await transaction(async (c) => {
    const v = (await c.query(
      `INSERT INTO roster_versions (shift_id, version, created_by, reason, created_at)
       VALUES ($1, 5, $2, 'сырая вставка с прошлым временем', '2000-01-01T00:00:00Z') RETURNING id, created_at`, [sT, actor])).rows[0] as { id: string; created_at: Date };
    for (const k of ['coordinator', 'worker_1', 'worker_2', 'worker_3', 'worker_4', 'worker_5']) {
      await c.query('INSERT INTO roster_positions (roster_version_id, position_key) VALUES ($1, $2)', [v.id, k]);
    }
    return v.created_at;
  });
  eq('10aa. БД назначает время версии: переданное «в прошлом» значение не принято, время строго позже предыдущей версии', rawVersion.getTime() > lastBefore.getTime(), true);

  // ── 9. Прежняя модель не затронута ───────────────────────────────────
  eq('9. прежние cells, cell_members и participants.cell_id не изменились', await counts(), legacyBefore);
}

/** Удаляет все следы смоука по маркерам (нужны права суперпользователя; без них пропуск). */
async function cleanup(): Promise<void> {
  try {
    await transaction(async (c) => {
      await c.query("SET LOCAL session_replication_role = 'replica'");
      const tasks = (await c.query('SELECT id FROM tasks WHERE description = $1', [MARKER])).rows.map((r: { id: string }) => r.id);
      const cells = (await c.query('SELECT id FROM work_cells WHERE task_id = ANY($1::uuid[])', [tasks])).rows.map((r: { id: string }) => r.id);
      const shifts = (await c.query('SELECT id FROM shifts WHERE work_cell_id = ANY($1::uuid[])', [cells])).rows.map((r: { id: string }) => r.id);
      const versions = (await c.query('SELECT id FROM roster_versions WHERE shift_id = ANY($1::uuid[])', [shifts])).rows.map((r: { id: string }) => r.id);
      const people = (await c.query("SELECT id FROM participants WHERE name LIKE 'smoke-roster-%'")).rows.map((r: { id: string }) => r.id);
      await c.query('DELETE FROM roster_confirmations WHERE roster_version_id = ANY($1::uuid[])', [versions]);
      await c.query('DELETE FROM roster_positions WHERE roster_version_id = ANY($1::uuid[])', [versions]);
      await c.query('DELETE FROM roster_versions WHERE id = ANY($1::uuid[])', [versions]);
      await c.query('DELETE FROM shift_events WHERE shift_id = ANY($1::uuid[])', [shifts]);
      await c.query('DELETE FROM shifts WHERE id = ANY($1::uuid[])', [shifts]);
      await c.query('DELETE FROM work_cells WHERE id = ANY($1::uuid[])', [cells]);
      await c.query('DELETE FROM task_profiles WHERE task_id = ANY($1::uuid[])', [tasks]);
      await c.query('DELETE FROM passport_assessments WHERE participant_id = ANY($1::uuid[])', [people]);
      await c.query('DELETE FROM person_atom_states WHERE participant_id = ANY($1::uuid[])', [people]);
      await c.query("DELETE FROM competency_atoms WHERE atom_id LIKE 'CYB.ATOM.92__'");
      await c.query('DELETE FROM participants WHERE id = ANY($1::uuid[])', [people]);
      await c.query('DELETE FROM tasks WHERE id = ANY($1::uuid[])', [tasks]);
    });
    pass('Z. тестовые данные удалены');
  } catch (e) {
    console.log(`INFO  очистка пропущена (${e instanceof Error ? e.message : String(e)}); следы помечены: задача «${MARKER}», участники «smoke-roster-N»`);
  }
}

async function main(): Promise<void> {
  refuseProduction('test-shift-rosters.ts');
  try {
    await scenario();
  } finally {
    await cleanup();
  }
}

main()
  .catch((error: unknown) => { failed++; console.error(error); })
  .finally(async () => {
    await gracefulShutdown();
    if (failed > 0) { console.error(`FAILED: ${failed}`); process.exit(1); }
    console.log('OK: 0 failed');
  });
